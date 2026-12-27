#![forbid(unsafe_code)]

use nako_rune_ui::{
    TextInput, icons, input_app, nako_kit,
    rune_kit::{self, Button, ButtonVariant as Style, IconButton, IconButtonVariant, Kit},
};
use rune::{
    AppHandle, AppSpec, Cx, El, Pixels, ScrollSpec, SurfaceFit, TextEdit, col, el, icon, row, text,
};
use serde::Deserialize;
#[cfg(target_os = "android")]
use std::time::Duration;

#[cfg(target_arch = "wasm32")]
#[path = "chrome.rs"]
mod platform;
#[cfg(target_os = "android")]
#[path = "android.rs"]
mod platform;

#[cfg(target_os = "android")]
mod welcome;

mod unlock;
mod vault;

#[cfg(target_os = "android")]
const SECRET_CLIPBOARD_TTL: Duration = Duration::from_secs(30);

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

#[derive(Deserialize)]
struct Login {
    id: String,
    label: String,
    username: Option<String>,
    #[serde(default)]
    uris: Vec<String>,
    folder: Option<String>,
    #[serde(default)]
    has_password: bool,
    #[serde(default)]
    has_totp: bool,
    #[serde(default)]
    here: bool,
}
impl Login {
    fn matches(&self, query: &str) -> bool {
        self.label.to_lowercase().contains(query)
            || self
                .username
                .as_deref()
                .is_some_and(|v| v.to_lowercase().contains(query))
            || self
                .folder
                .as_deref()
                .is_some_and(|v| v.to_lowercase().contains(query))
            || self.uris.iter().any(|u| u.to_lowercase().contains(query))
    }
    fn primary_site(&self) -> Option<&str> {
        self.uris.first().map(|raw| {
            raw.strip_prefix("https://")
                .or_else(|| raw.strip_prefix("http://"))
                .unwrap_or(raw)
                .split('/')
                .next()
                .unwrap_or(raw)
        })
    }
}

#[derive(Clone, Deserialize)]
struct TotpCode {
    code: String,
    remaining_ms: i64,
}

#[derive(Clone, Deserialize)]
struct RevealedLogin {
    id: String,
    username: Option<String>,
    password: Option<String>,
    notes: Option<String>,
    #[serde(default)]
    has_totp: bool,
    totp: Option<TotpCode>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Vault {
    origin: String,
    connected: bool,
    site: Option<String>,
    keys: Vec<Passkey>,
    logins: Vec<Login>,
    message: String,
    armed: Option<String>,
    prompt: Option<unlock::Prompt>,
    #[cfg(target_os = "android")]
    expires: u64,
    /// A fingerprint can open the vault.
    #[cfg(target_os = "android")]
    kept: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Reply {
    Vault { vault: Vault },
    Secret { secret: RevealedLogin },
    Totp { id: String, totp: TotpCode },
}

#[derive(Default)]
enum Page {
    #[default]
    List,
    Settings,
    Connect,
    Login(String),
    Remove(String),
    RemoveLogin(String),
}

#[allow(dead_code)]
enum Action {
    Refresh,
    #[cfg(target_os = "android")]
    Unlock(String, String),
    #[cfg(target_arch = "wasm32")]
    Prompt(&'static str, String),
    Connect(String),
    #[cfg(target_os = "android")]
    ChangePortal(String),
    Disconnect,
    Remove(String),
    Use(String),
    Cancel,
    RevealLogin(String),
    #[cfg(target_arch = "wasm32")]
    FillLogin(String),
    Totp(String),
    RemoveLogin(String),
    OpenImport,
}

struct State {
    handle: AppHandle<Self>,
    form: unlock::Form,
    logo: Pixels,
    vault: Vault,
    version: String,
    page: Page,
    revealed: Option<RevealedLogin>,
    show_password: bool,
    copied: String,
    #[cfg(target_arch = "wasm32")]
    copy_generation: u64,
    query: TextEdit,
    origin: TextEdit,
    busy: bool,
    error: String,
    update_ready: Option<String>,
    #[cfg(target_os = "android")]
    advanced: bool,
}

impl State {
    fn new(handle: AppHandle<Self>) -> Self {
        let (w, h, rgba) =
            rune::image::png_rgba_bytes(include_bytes!("../../extension/icons/icon-128.png"))
                .expect("bundled logo");
        Self {
            handle,
            form: unlock::Form::default(),
            logo: Pixels::from_rgba(w, h, rgba),
            vault: Vault::default(),
            version: platform::version(),
            page: Page::List,
            revealed: None,
            show_password: false,
            copied: String::new(),
            #[cfg(target_arch = "wasm32")]
            copy_generation: 0,
            query: TextEdit::default(),
            origin: TextEdit::new("https://portal.nako.bot"),
            busy: false,
            error: String::new(),
            update_ready: None,
            #[cfg(target_os = "android")]
            advanced: false,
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
    fn open_login(&mut self, id: String) {
        self.clear_secret();
        self.page = Page::Login(id.clone());
        self.run(Action::RevealLogin(id));
    }
    fn finish(&mut self, result: Result<Reply, String>) {
        self.busy = false;
        match result {
            Ok(Reply::Vault { vault }) => {
                if self.vault.origin != vault.origin || !vault.connected {
                    self.query = TextEdit::default();
                }
                if !vault.origin.is_empty() {
                    self.origin = TextEdit::new(&vault.origin);
                }
                self.clear_secret();
                self.page = Page::List;
                #[cfg(target_os = "android")]
                if vault.connected && !self.vault.connected {
                    self.advanced = false;
                    platform::setup(self, "auto");
                }
                #[cfg(target_os = "android")]
                if vault.origin.is_empty() && !self.vault.origin.is_empty() {
                    self.origin = TextEdit::new("https://portal.nako.bot");
                }
                self.form = unlock::Form::default();
                self.vault = vault;
            }
            Ok(Reply::Secret { secret }) => {
                self.page = Page::Login(secret.id.clone());
                self.revealed = Some(secret);
                self.show_password = false;
                self.clear_copy();
            }
            Ok(Reply::Totp { id, totp }) => {
                if let Some(rev) = &mut self.revealed
                    && rev.id == id
                {
                    rev.totp = Some(totp);
                    self.clear_copy();
                }
            }
            Err(err) => {
                self.error = err;
                if matches!(self.page, Page::Login(_)) && self.revealed.is_none() {
                    self.page = Page::List;
                }
            }
        }
    }
    fn clear_secret(&mut self) {
        self.revealed = None;
        self.show_password = false;
        self.clear_copy();
    }
    fn connect(&mut self) {
        let origin = self.origin.text.trim().to_owned();
        #[cfg(target_os = "android")]
        if self.vault.connected {
            return self.run(Action::ChangePortal(origin));
        }
        self.run(Action::Connect(origin));
    }
    fn back(&mut self) {
        self.error.clear();
        self.clear_secret();
        self.page = if matches!(self.page, Page::Connect) && self.vault.connected {
            Page::Settings
        } else {
            Page::List
        };
    }
    fn clear_copy(&mut self) {
        self.copied.clear();
        #[cfg(target_arch = "wasm32")]
        {
            self.copy_generation += 1;
        }
    }
    #[cfg(target_arch = "wasm32")]
    fn copy_plain(&mut self, value: String, label: &'static str) {
        self.clear_copy();
        let generation = self.copy_generation;
        self.handle.clone().update(move |_, tx| {
            tx.copy_then(value, move |s: &mut State, result, _| {
                if s.copy_generation == generation {
                    s.copied = match result {
                        Ok(()) => label,
                        Err(_) => "Could not copy. Try again.",
                    }
                    .to_owned();
                }
            });
        });
    }
    #[cfg(target_arch = "wasm32")]
    fn copy_sensitive(&mut self, value: String, label: &'static str) {
        self.copy_plain(value, label);
    }
    #[cfg(target_os = "android")]
    fn copy_plain(&mut self, value: String, label: &'static str) {
        self.copied = label.to_owned();
        let handle = self.handle.clone();
        handle.update(move |_, tx| tx.copy(value));
    }
    #[cfg(target_os = "android")]
    fn copy_sensitive(&mut self, value: String, label: &'static str) {
        self.copied = label.to_owned();
        let handle = self.handle.clone();
        handle.update(move |_, tx| {
            let _ = tx.copy_secret(value, SECRET_CLIPBOARD_TTL);
        });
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
fn error(k: &Kit, message: &str) -> El {
    text(message)
        .font(k.ty.text_small)
        .color(k.c.danger.fg)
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
fn format_otp(code: &str) -> String {
    if code.len() == 6 {
        format!("{} {}", &code[..3], &code[3..])
    } else {
        code.to_owned()
    }
}
fn field_row(k: &Kit, label: &str, value: String, buttons: El) -> El {
    row()
        .w_full()
        .center_y()
        .gap(8.)
        .child(
            col()
                .min_w(0.)
                .grow(1.)
                .gap(2.)
                .child(muted(k, label))
                .child(
                    text(value)
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .truncate(),
                ),
        )
        .child(buttons)
}
fn login_detail(s: &State, k: &Kit, id: &str) -> El {
    let Some(meta) = s.vault.logins.iter().find(|l| l.id == id) else {
        return col()
            .gap(12.)
            .child(muted(k, "Login not found"))
            .child(action(k, "Back", Style::Ghost, State::back));
    };
    let mut body = col()
        .key(format!("detail-{id}"))
        .grow(1.)
        .min_h(0.)
        .gap(12.)
        .scroll(ScrollSpec::default())
        .child(
            row()
                .center_y()
                .gap(8.)
                .child(
                    IconButton::new(&icons::ARROW_LEFT)
                        .variant(IconButtonVariant::Ghost)
                        .label("Back")
                        .on_press(State::back)
                        .build(k),
                )
                .child(
                    col()
                        .min_w(0.)
                        .grow(1.)
                        .gap(2.)
                        .child(title(k, &meta.label))
                        .child(muted(
                            k,
                            meta.primary_site()
                                .or(meta.folder.as_deref())
                                .unwrap_or_default(),
                        )),
                ),
        );
    if let Some(rev) = s.revealed.as_ref().filter(|r| r.id == id) {
        if let Some(user) = rev.username.as_deref() {
            let copy_val = user.to_owned();
            body = body.child(field_row(
                k,
                "Username",
                user.to_owned(),
                IconButton::new(&icons::COPY)
                    .variant(IconButtonVariant::Ghost)
                    .label("Copy username")
                    .on_press(move |s: &mut State| {
                        s.copy_plain(copy_val.clone(), "Copied username")
                    })
                    .build(k),
            ));
        }
        if let Some(pw) = rev.password.as_deref() {
            let shown = if s.show_password {
                pw.to_owned()
            } else {
                "••••••••••••".to_owned()
            };
            let copy_val = pw.to_owned();
            let eye = if s.show_password {
                &icons::EYE_OFF
            } else {
                &icons::EYE
            };
            let btns = row()
                .gap(4.)
                .child(
                    IconButton::new(eye)
                        .variant(IconButtonVariant::Ghost)
                        .label(if s.show_password {
                            "Hide password"
                        } else {
                            "Show password"
                        })
                        .on_press(|s: &mut State| s.show_password = !s.show_password)
                        .build(k),
                )
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::Ghost)
                        .label("Copy password")
                        .on_press(move |s: &mut State| {
                            s.copy_sensitive(copy_val.clone(), "Copied password")
                        })
                        .build(k),
                );
            body = body.child(field_row(k, "Password", shown, btns));
        }
        if let Some(totp) = &rev.totp {
            let secs = ((totp.remaining_ms.max(0) + 999) / 1000).max(1);
            let copy_val = totp.code.clone();
            let refresh_id = id.to_owned();
            let btns = row()
                .gap(4.)
                .child(
                    IconButton::new(&icons::REFRESH)
                        .variant(IconButtonVariant::Ghost)
                        .label("Refresh OTP")
                        .on_press(move |s: &mut State| s.run(Action::Totp(refresh_id.clone())))
                        .build(k),
                )
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::Ghost)
                        .label("Copy OTP")
                        .on_press(move |s: &mut State| {
                            s.copy_sensitive(copy_val.clone(), "Copied OTP")
                        })
                        .build(k),
                );
            body = body.child(field_row(
                k,
                &format!("One-time code · {secs}s"),
                format_otp(&totp.code),
                btns,
            ));
        } else if rev.has_totp {
            let refresh_id = id.to_owned();
            body = body.child(field_row(
                k,
                "One-time code",
                "Tap refresh".to_owned(),
                IconButton::new(&icons::REFRESH)
                    .variant(IconButtonVariant::Ghost)
                    .label("Refresh OTP")
                    .on_press(move |s: &mut State| s.run(Action::Totp(refresh_id.clone())))
                    .build(k),
            ));
        }
        if let Some(notes) = rev.notes.as_deref() {
            let copy_val = notes.to_owned();
            body = body.child(
                col()
                    .gap(4.)
                    .child(
                        row()
                            .center_y()
                            .child(muted(k, "Notes"))
                            .child(el().grow(1.))
                            .child(
                                IconButton::new(&icons::COPY)
                                    .variant(IconButtonVariant::Ghost)
                                    .label("Copy notes")
                                    .on_press(move |s: &mut State| {
                                        s.copy_sensitive(copy_val.clone(), "Copied notes")
                                    })
                                    .build(k),
                            ),
                    )
                    .child(muted(k, notes)),
            );
        }
        if !s.copied.is_empty() {
            body = body.child(muted(k, &s.copied));
        }
    } else if s.busy {
        body = body.child(muted(k, "Loading login…"));
    }
    let del_id = id.to_owned();
    col()
        .grow(1.)
        .min_h(0.)
        .gap(10.)
        .child(body)
        .child(
            row()
                .justify_end()
                .gap(8.)
                .child(action(k, "Back", Style::Ghost, State::back))
                .child(action(k, "Delete", Style::Danger, move |s| {
                    s.page = Page::RemoveLogin(del_id.clone())
                })),
        )
}
fn view(s: &State, cx: &mut Cx<State>) -> El {
    let k = &nako_kit(cx.env().system_dark);
    let [top, right, bottom, left] = cx.safe_area();
    let v = &s.vault;
    let browsing = v.connected
        && v.prompt.is_none()
        && v.armed.is_none()
        && matches!(s.page, Page::List | Page::Settings);
    let margin = if browsing { 16. } else { 18. };
    let mut page = col()
        .key("root")
        .on_mount(|s: &mut State, _| {
            s.run(Action::Refresh);
            platform::check_update(s.handle.clone());
        })
        .w_full()
        .h_full()
        .pt(top + 16.)
        .pb(bottom.max(cx.keyboard_inset()) + 12.)
        .pl(left + margin)
        .pr(right + margin)
        .gap(14.)
        .fill(k.c.page);
    if browsing {
        let content = if matches!(s.page, Page::Settings) {
            vault::settings(s, k)
        } else if s.busy {
            muted(k, "Connecting to portal…")
        } else {
            vault::list(s, k)
        };
        return rune_kit::root(page.child(content), vec![]);
    }
    let header = row()
        .gap(10.)
        .center_y()
        .child(
            el().size(34., 34.)
                .clip_rounded(9.)
                .pixels_fit(&s.logo, SurfaceFit::Fit),
        )
        .child(title(k, "nakopass"))
        .child(el().grow(1.));
    if let Some(prompt) = &s.vault.prompt && !matches!(s.page, Page::Connect) {
        return unlock::view(s, k, page, header, prompt);
    }
    page = page.child(header);
    if !s.error.is_empty() {
        page = page.child(error(k, &s.error));
    }
    #[cfg(target_os = "android")]
    if v.origin.is_empty() && !s.busy {
        return rune_kit::root(page.child(welcome::view(s, k)), vec![]);
    }
    let content = if s.busy && !matches!(s.page, Page::Login(_)) {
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
    } else if let Some(note) = &v.armed {
        col()
            .gap(16.)
            .child(title(k, v.site.as_deref().unwrap_or_default()))
            .child(muted(k, note))
            .child(action(k, "Cancel", Style::Neutral, |s| {
                s.run(Action::Cancel)
            }))
    } else if let Page::Login(id) = &s.page {
        login_detail(s, k, id)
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
    } else if let Page::RemoveLogin(id) = &s.page {
        let id = id.clone();
        let l = v
            .logins
            .iter()
            .find(|l| l.id == id)
            .expect("selected login");
        col()
            .gap(10.)
            .child(title(k, &l.label))
            .child(muted(k, l.username.as_deref().unwrap_or_default()))
            .child(muted(
                k,
                "Deleting this login removes it from your portal on every device.",
            ))
            .child(row().justify_end().gap(8.).child(back(k)).child(action(
                k,
                "Delete login",
                Style::Danger,
                move |s| s.run(Action::RemoveLogin(id.clone())),
            )))
    } else {
        muted(k, &v.message)
    };
    rune_kit::root(page.child(content), vec![])
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen(start))]
pub fn start() {
    let spec = AppSpec::without_init("nakopass", (390., 490.), view);
    #[cfg(target_os = "android")]
    let spec = AppSpec { poll: Some(platform::expire), ..spec };
    let app = input_app(spec);
    let handle = app.handle();
    app.init(move || State::new(handle)).run();
}
rune::android_main!(start);
