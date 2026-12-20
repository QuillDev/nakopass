#![forbid(unsafe_code)]

use nako_rune_ui::{
    TextInput, icons, input_app, nako_kit,
    rune_kit::{self, Button, ButtonVariant as Style, IconButton, IconButtonVariant, Kit},
};
use rune::{
    AppHandle, AppSpec, Cx, El, Pixels, ScrollSpec, SurfaceFit, TextEdit, col, el, icon, row, text,
};
use serde::Deserialize;

#[cfg(target_arch = "wasm32")]
#[path = "chrome.rs"]
mod platform;
#[cfg(target_os = "android")]
#[path = "android.rs"]
mod platform;

#[derive(Deserialize)]
struct Passkey {
    name: String,
    label: String,
    account: Option<String>,
    rp_id: String,
    #[serde(default)]
    here: bool,
}
impl Passkey {
    fn matches(&self, query: &str) -> bool {
        [
            &self.label[..],
            self.account.as_deref().unwrap_or_default(),
            &self.rp_id,
        ]
        .iter()
        .any(|v| v.to_lowercase().contains(query))
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Vault {
    origin: String,
    connected: bool,
    site: Option<String>,
    keys: Vec<Passkey>,
    label: String,
    message: String,
    armed: Option<String>,
    needs_login: bool,
}

#[derive(Default)]
enum Page {
    #[default]
    List,
    Connect,
    Add,
    Remove(String),
}

#[allow(dead_code)]
enum Action {
    Refresh,
    Connect(String),
    Disconnect,
    Remove(String),
    Save(String),
    Use(String),
    Cancel,
    Login(String),
}

struct State {
    handle: AppHandle<Self>,
    logo: Pixels,
    vault: Vault,
    page: Page,
    query: TextEdit,
    origin: TextEdit,
    label: TextEdit,
    all: bool,
    busy: bool,
    error: String,
}

impl State {
    fn new(handle: AppHandle<Self>) -> Self {
        let (w, h, rgba) =
            rune::image::png_rgba_bytes(include_bytes!("../../extension/icons/icon-128.png"))
                .expect("bundled logo");
        Self {
            handle,
            logo: Pixels::from_rgba(w, h, rgba),
            vault: Vault::default(),
            page: Page::List,
            query: TextEdit::default(),
            origin: TextEdit::new("https://portal.nako.bot"),
            label: TextEdit::default(),
            all: false,
            busy: false,
            error: String::new(),
        }
    }
    fn run(&mut self, action: Action) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.error.clear();
        platform::request(self.handle.clone(), action);
    }
    fn finish(&mut self, result: Result<Vault, String>) {
        self.busy = false;
        match result {
            Ok(vault) => {
                if self.vault.origin != vault.origin || !vault.connected {
                    self.query = TextEdit::default();
                    self.all = false;
                }
                if !vault.origin.is_empty() {
                    self.origin = TextEdit::new(&vault.origin);
                }
                self.label = TextEdit::new(&vault.label);
                self.page = Page::List;
                self.vault = vault;
            }
            Err(err) => {
                self.error = err;
                self.page = Page::List;
            }
        }
    }
    fn connect(&mut self) {
        self.run(Action::Connect(self.origin.text.trim().to_owned()));
    }
    fn back(&mut self) {
        self.error.clear();
        self.page = Page::List;
    }
}

fn action(k: &Kit, title: &str, style: Style, handler: impl Fn(&mut State) + 'static) -> El {
    Button::new(title).variant(style).on_press(handler).build(k)
}
fn muted(k: &Kit, label: &str) -> El {
    text(label)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .wrap()
}
fn title(k: &Kit, label: &str) -> El {
    text(label)
        .font(k.ty.body_medium)
        .color(k.c.text_base)
        .wrap()
}
fn back(k: &Kit) -> El {
    action(k, "Cancel", Style::Ghost, State::back)
}
fn details(k: &Kit, p: &Passkey, show_site: bool) -> El {
    let detail = match p.account.as_deref() {
        Some(a) if show_site => format!("{a} · {}", p.rp_id),
        Some(a) => a.to_owned(),
        None => p.rp_id.clone(),
    };
    col()
        .min_w(0.)
        .grow(1.)
        .gap(3.)
        .child(
            text(&p.label)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .truncate(),
        )
        .child(
            text(detail)
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .truncate(),
        )
}
fn list(s: &State, k: &Kit) -> El {
    let v = &s.vault;
    let query = s.query.text.trim().to_lowercase();
    let global = s.all || v.site.is_none() || !query.is_empty();
    let mut field = TextInput::new("search", &s.query)
        .width(None)
        .leading_icon(&icons::SEARCH)
        .label("Search all passkeys")
        .placeholder("Search all passkeys")
        .on_edit(|s: &mut State| &mut s.query);
    if !s.query.text.is_empty() {
        field = field.trailing(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Clear search")
                .on_press(|s: &mut State| s.query = TextEdit::default())
                .build(k),
        );
    }
    let mut heading = row()
        .center_y()
        .min_h(32.)
        .child(muted(
            k,
            if global {
                "All passkeys"
            } else {
                v.site.as_deref().unwrap_or_default()
            },
        ))
        .child(el().grow(1.));
    if v.site.is_some() && query.is_empty() && (s.all || v.keys.iter().any(|p| !p.here)) {
        heading = heading.child(action(
            k,
            if s.all { "This site" } else { "All passkeys" },
            Style::Ghost,
            |s| s.all = !s.all,
        ));
    }
    let mut results = col()
        .key("results")
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec::default());
    let mut empty = true;
    for p in v
        .keys
        .iter()
        .filter(|p| (global || p.here) && p.matches(&query))
    {
        empty = false;
        let id = p.name.clone();
        let mut item = row()
            .key(format!("key-{id}"))
            .w_full()
            .min_h(62.)
            .gap(9.)
            .center_y()
            .child(icon(&icons::KEY_ROUND, 18.).color(k.c.icon_muted))
            .child(details(k, p, global));
        if p.here {
            let name = id.clone();
            item = item.child(action(k, "Sign in", Style::Neutral, move |s| {
                s.run(Action::Use(name.clone()))
            }));
        }
        results = results.child(
            item.child(
                IconButton::new(&icons::MORE)
                    .variant(IconButtonVariant::Ghost)
                    .label(format!("Manage {}", p.label))
                    .on_press(move |s: &mut State| s.page = Page::Remove(id.clone()))
                    .build(k),
            ),
        );
    }
    if empty {
        results = results.child(muted(
            k,
            if !query.is_empty() {
                "No matching passkeys"
            } else if global {
                "No saved passkeys"
            } else {
                "No passkeys for this site"
            },
        ));
    }
    col()
        .grow(1.)
        .min_h(0.)
        .gap(6.)
        .child(field.build(k))
        .child(heading)
        .child(results)
}
fn view(s: &State, cx: &mut Cx<State>) -> El {
    let k = &nako_kit(cx.env().system_dark);
    let [top, right, bottom, left] = cx.safe_area();
    let mut page = col()
        .key("root")
        .on_mount(|s: &mut State, _| s.run(Action::Refresh))
        .w_full()
        .h_full()
        .pt(top + 16.)
        .pb(bottom.max(cx.keyboard_inset()) + 12.)
        .pl(left + 18.)
        .pr(right + 18.)
        .gap(14.)
        .fill(k.c.page);
    let mut header = row()
        .gap(10.)
        .center_y()
        .child(
            el().size(34., 34.)
                .clip_rounded(9.)
                .pixels_fit(&s.logo, SurfaceFit::Fit),
        )
        .child(title(k, "nakopass"))
        .child(el().grow(1.));
    let v = &s.vault;
    let browsing = !s.busy && v.connected && v.armed.is_none() && matches!(s.page, Page::List);
    if browsing {
        header = header.child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh")
                .on_press(|s: &mut State| s.run(Action::Refresh))
                .build(k),
        );
        if v.site.is_some() {
            header = header.child(
                Button::new("New")
                    .icon(&icons::PLUS)
                    .variant(Style::Submit)
                    .on_press(|s: &mut State| s.page = Page::Add)
                    .build(k),
            );
        }
    }
    page = page.child(header);
    if !s.error.is_empty() {
        page = page.child(
            text(&s.error)
                .font(k.ty.text_small)
                .color(k.c.danger.fg)
                .wrap(),
        );
    }
    let content = if s.busy {
        muted(k, "Connecting to portal…")
    } else if v.origin.is_empty() || matches!(s.page, Page::Connect) {
        let mut buttons = row().justify_end().gap(8.);
        if !v.origin.is_empty() {
            buttons = buttons.child(back(k));
        }
        col()
            .gap(12.)
            .child(title(k, "Connect to Nako Portal"))
            .child(
                TextInput::new("origin", &s.origin)
                    .label("Portal URL")
                    .width(None)
                    .placeholder("https://portal.nako.bot")
                    .on_edit(|s: &mut State| &mut s.origin)
                    .on_submit(|s, _| s.connect())
                    .build(k),
            )
            .child(buttons.child(action(k, "Connect", Style::Submit, State::connect)))
    } else if !v.connected {
        let mut buttons = row().gap(8.).child(action(k, "Retry", Style::Neutral, |s| {
            s.run(Action::Refresh)
        }));
        if v.needs_login {
            buttons = buttons.child(action(k, "Sign in", Style::Submit, |s| {
                s.run(Action::Login(s.vault.origin.clone()))
            }));
        }
        col().gap(12.).child(muted(k, &v.message)).child(buttons)
    } else if let Some(note) = &v.armed {
        col()
            .gap(16.)
            .child(title(k, v.site.as_deref().unwrap_or_default()))
            .child(muted(k, note))
            .child(action(k, "Cancel", Style::Neutral, |s| {
                s.run(Action::Cancel)
            }))
    } else if let Page::Remove(id) = &s.page {
        let id = id.clone();
        let p = v.keys.iter().find(|p| p.name == id).expect("selected key");
        col()
            .gap(10.)
            .child(title(k, &p.label))
            .child(muted(k, &p.rp_id))
            .child(muted(k, p.account.as_deref().unwrap_or_default()))
            .child(muted(
                k,
                "Deleting this passkey removes it from your portal on every device.",
            ))
            .child(row().justify_end().gap(8.).child(back(k)).child(action(
                k,
                "Delete passkey",
                Style::Danger,
                move |s| s.run(Action::Remove(id.clone())),
            )))
    } else if matches!(s.page, Page::Add) {
        col()
            .gap(12.)
            .child(title(k, v.site.as_deref().unwrap_or_default()))
            .child(
                TextInput::new("label", &s.label)
                    .label("Passkey label")
                    .placeholder("Passkey label")
                    .width(None)
                    .on_edit(|s: &mut State| &mut s.label)
                    .build(k),
            )
            .child(row().justify_end().gap(8.).child(back(k)).child(action(
                k,
                "Save next passkey",
                Style::Submit,
                |s| s.run(Action::Save(s.label.text.clone())),
            )))
    } else {
        if !v.message.is_empty() && s.query.text.is_empty() {
            page = page.child(muted(k, &v.message));
        }
        list(s, k)
    };
    page = page.child(content);
    if !s.busy && !v.origin.is_empty() && v.armed.is_none() && matches!(s.page, Page::List) {
        page = page.child(
            row()
                .center_y()
                .gap(8.)
                .child(
                    text(v.origin.trim_start_matches("https://"))
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .min_w(0.)
                        .grow(1.)
                        .truncate(),
                )
                .child(if cfg!(target_os = "android") {
                    action(k, "Disconnect", Style::Ghost, |s| s.run(Action::Disconnect))
                } else {
                    action(k, "Change portal", Style::Ghost, |s| s.page = Page::Connect)
                }),
        );
    }
    rune_kit::root(page, vec![])
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen(start))]
pub fn start() {
    let app = input_app(AppSpec::without_init("nakopass", (390., 490.), view));
    let handle = app.handle();
    app.init(move || State::new(handle)).run();
}
rune::android_main!(start);
