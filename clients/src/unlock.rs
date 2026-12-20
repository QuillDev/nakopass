use super::*;
use rune::TextStyle;
use rune_kit::ControlSize;

#[derive(Deserialize)]
struct Account {
    #[cfg(target_arch = "wasm32")]
    name: String,
    label: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Prompt {
    sign_in: bool,
    host: String,
    account: Option<String>,
    accounts: Vec<Account>,
    password: bool,
}

#[derive(Default)]
pub(super) struct Form {
    password: TextEdit,
    reveal: bool,
    selected: usize,
}

fn submit(s: &mut State) {
    if s.busy {
        return;
    }
    let password = std::mem::take(&mut s.form.password.text);
    s.form.password = TextEdit::default();
    s.form.reveal = false;
    #[cfg(target_os = "android")]
    s.run(Action::Unlock(s.vault.origin.clone(), password));
    #[cfg(target_arch = "wasm32")]
    if let Some(prompt) = &s.vault.prompt {
        let value = serde_json::json!({
            "password": password,
            "selected": prompt.accounts.get(s.form.selected).map(|a| &a.name),
        });
        s.run(Action::Prompt("submit", value.to_string()));
    }
}

#[cfg(target_os = "android")]
pub(super) fn locked(origin: String) -> Vault {
    let host = origin.trim_start_matches("https://").to_owned();
    Vault {
        origin,
        prompt: Some(Prompt {
            host,
            password: true,
            ..Default::default()
        }),
        ..Default::default()
    }
}

pub(super) fn view(s: &State, k: &Kit, page: El, header: El, prompt: &Prompt) -> El {
    let offer = prompt.sign_in || prompt.account.is_some();
    let (heading, action) = if prompt.sign_in {
        ("Sign in with a passkey?", "Sign in")
    } else if offer {
        ("Save passkey?", "Save passkey")
    } else {
        ("Unlock nakopass", "Unlock")
    };
    #[cfg(target_os = "android")]
    let head = header;
    #[cfg(target_arch = "wasm32")]
    let head = header.child(
        IconButton::new(&icons::CLOSE)
            .variant(IconButtonVariant::Ghost)
            .label("Cancel")
            .on_press(|s: &mut State| s.run(Action::Prompt("close", String::new())))
            .build(k),
    );
    let mut intro = col().gap(7.).child(
        text(heading)
            .font(TextStyle::new(20., 600.).tracking(-0.5))
            .color(k.c.text_base),
    );
    if offer {
        let mut identity = col()
            .gap(2.)
            .grow(1.)
            .min_w(0.)
            .child(title(k, &prompt.host));
        if let Some(label) = prompt
            .account
            .as_ref()
            .or_else(|| prompt.accounts.get(s.form.selected).map(|a| &a.label))
        {
            identity = identity.child(
                text(label)
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .truncate(),
            );
        }
        let mut site = row()
            .pt(6.)
            .gap(10.)
            .center_y()
            .child(
                el().size(36., 36.)
                    .radius(18.)
                    .fill(k.c.layer_02)
                    .center()
                    .child(icon(&icons::KEY_ROUND, 18.).color(k.c.icon_muted)),
            )
            .child(identity);
        if prompt.accounts.len() > 1 {
            let count = prompt.accounts.len();
            site = site.child(
                Button::new("Next account")
                    .variant(Style::Neutral)
                    .on_press(move |s: &mut State| s.form.selected = (s.form.selected + 1) % count)
                    .build(k),
            );
        }
        intro = intro.child(site);
    } else {
        intro = intro.child(muted(k, &prompt.host));
    }
    let mut content = col()
        .w_full()
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec::default())
        .gap(16.)
        .child(intro);
    if prompt.password {
        let input = TextInput::new("master-password", &s.form.password)
            .width(None)
            .label("Master password")
            .placeholder("Enter your master password")
            .large()
            .secure()
            .revealed(s.form.reveal)
            .disabled(s.busy)
            .on_edit(|s: &mut State| &mut s.form.password)
            .on_submit(|s, _| submit(s))
            .trailing(
                IconButton::new(if s.form.reveal {
                    &icons::EYE_OFF
                } else {
                    &icons::EYE
                })
                .variant(IconButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .label("Toggle password visibility")
                .on_press(|s: &mut State| s.form.reveal = !s.form.reveal)
                .build(k),
            );
        let mut label = row().gap(8.).child(
            text("Master password")
                .font(k.ty.text_small)
                .color(k.c.text_base),
        );
        let portal = s.vault.origin.trim_start_matches("https://");
        if offer && portal != prompt.host {
            label = label.child(el().grow(1.)).child(muted(k, portal));
        }
        content = content.child(col().gap(6.).child(label).child(input.build(k)));
    }
    if !s.error.is_empty() {
        content = content.child(
            text(&s.error)
                .font(k.ty.text_small)
                .color(k.c.danger.fg)
                .wrap(),
        );
    }
    let buttons = row().gap(10.).w_full();
    let button = |label: &'static str, style, handler: fn(&mut State)| {
        Button::new(label)
            .variant(style)
            .control_size(ControlSize::Large)
            .disabled(s.busy)
            .on_press(handler)
            .build(k)
            .grow(1.)
            .flex_basis(0.)
    };
    #[cfg(target_arch = "wasm32")]
    let buttons = if offer {
        buttons.child(button("Use browser", Style::Neutral, |s| {
            s.run(Action::Prompt("browser", String::new()))
        }))
    } else {
        buttons
    };
    content = content.child(buttons.child(button(
        if s.busy { "Please wait…" } else { action },
        Style::Submit,
        submit,
    )));
    if !offer {
        content = content.child(row().justify_end().child(super::action(
            k,
            "Change portal",
            Style::Ghost,
            |s| {
                s.form = Form::default();
                s.error.clear();
                s.page = Page::Connect;
            },
        )));
    }
    rune_kit::root(page.child(head).child(content), vec![])
}
