use super::*;
use rune::{Icon, TextStyle};
use rune_kit::{ControlSize, ListRow};

fn nav(k: &Kit, glyph: &'static Icon, label: &str, press: fn(&mut State)) -> El {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::ExtraLarge)
        .label(label)
        .on_press(press)
        .build(k)
}

fn search(s: &State, k: &Kit) -> El {
    let mut field = TextInput::new("search", &s.query)
        .width(None)
        .large()
        .leading_icon(&icons::SEARCH)
        .label("Search vault")
        .placeholder("Search vault")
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
    row()
        .center_y()
        .gap(8.)
        .child(el().grow(1.).min_w(0.).child(field.build(k)))
        .child(nav(k, &icons::SETTINGS, "Settings", |s| {
            s.error.clear();
            s.page = Page::Settings;
        }))
}

fn item(k: &Kit, glyph: &'static Icon, label: &str) -> ListRow {
    ListRow::new(label)
        .control_size(ControlSize::Large)
        .leading(icon(glyph, 18.).color(k.c.icon_muted))
}

fn passkey(k: &Kit, p: &Passkey) -> El {
    let detail = match p.account.as_deref() {
        Some(a) if p.label != p.rp_id => format!("{a} · {}", p.rp_id),
        Some(a) => a.to_owned(),
        None => p.rp_id.clone(),
    };
    let mut entry = item(k, &icons::KEY_ROUND, &p.label)
        .key(format!("key-{}", p.name))
        .description(&detail);
    if p.here {
        let name = p.name.clone();
        entry = entry.trailing(action(k, "Sign in", Style::Neutral, move |s| {
            s.run(Action::Use(name.clone()))
        }));
    }
    let id = p.name.clone();
    entry
        .trailing(
            IconButton::new(&icons::MORE)
                .variant(IconButtonVariant::Ghost)
                .label(format!("Manage {} ({detail})", p.label))
                .on_press(move |s: &mut State| s.page = Page::Remove(id.clone()))
                .build(k),
        )
        .build(k)
}

fn login(k: &Kit, login: &Login) -> El {
    let glyph = if login.has_password || !login.has_totp {
        &icons::LOCK
    } else {
        &icons::CLOCK
    };
    let mut details = Vec::new();
    if let Some(user) = login.username.as_deref() {
        details.push(user);
    }
    if let Some(site) = login.primary_site()
        && (!login.here || details.is_empty())
        && login.label != site
    {
        details.push(site);
    }
    if login.has_totp {
        details.push("OTP");
    }
    let id = login.id.clone();
    let entry = item(k, glyph, &login.label)
        .key(format!("login-{id}"))
        .description(details.join(" · "))
        .on_press(move |s: &mut State| s.open_login(id.clone()));
    #[cfg(target_arch = "wasm32")]
    if login.here {
        let id = login.id.clone();
        return entry
            .trailing(action(k, "Fill", Style::Neutral, move |s| {
                s.run(Action::FillLogin(id.clone()))
            }))
            .build(k);
    }
    entry.chevron().build(k).role("button")
}

pub(super) fn list(s: &State, k: &Kit) -> El {
    let v = &s.vault;
    let query = s.query.text.trim().to_lowercase();
    let mut results = col()
        .key("results")
        .grow(1.)
        .min_h(0.)
        .gap(4.)
        .scroll(ScrollSpec::default());
    if !s.error.is_empty() {
        results = results.child(error(k, &s.error));
    } else if !v.message.is_empty() && query.is_empty() {
        results = results.child(muted(k, &v.message));
    }
    let mut empty = true;
    for here in [true, false] {
        for p in v
            .keys
            .iter()
            .filter(|p| p.here == here && p.matches(&query))
        {
            results = results.child(passkey(k, p));
            empty = false;
        }
        for l in v
            .logins
            .iter()
            .filter(|l| l.here == here && l.matches(&query))
        {
            results = results.child(login(k, l));
            empty = false;
        }
    }
    if empty {
        results = results.child(muted(
            k,
            if query.is_empty() {
                "No saved logins or passkeys"
            } else {
                "No matching items"
            },
        ));
    }
    col()
        .key("vault-list")
        .grow(1.)
        .min_h(0.)
        .gap(12.)
        .child(search(s, k))
        .child(results)
}

fn settings_actions(s: &State, k: &Kit) -> El {
    let mut actions = col()
        .key("settings-actions")
        .grow(1.)
        .min_h(0.)
        .gap(4.)
        .scroll(ScrollSpec::default());
    if s.busy {
        return actions.child(muted(k, "Connecting to portal…"));
    }
    if !s.error.is_empty() {
        actions = actions.child(error(k, &s.error));
    }
    #[cfg(target_arch = "wasm32")]
    let setup = item(k, &icons::ARROW_DOWN_TO_LINE, "Import Bitwarden JSON")
        .on_press(|s: &mut State| s.run(Action::OpenImport));
    #[cfg(target_os = "android")]
    let setup = item(k, &icons::SLIDERS_HORIZONTAL, "Set up autofill")
        .on_press(|s: &mut State| platform::setup(s, "manual"));
    actions = actions
        .child(
            item(k, &icons::LOCK, "Lock vault")
                .on_press(|s: &mut State| s.run(Action::Disconnect))
                .build(k)
                .role("button"),
        )
        .child(
            item(k, &icons::REFRESH, "Refresh vault")
                .on_press(|s: &mut State| {
                    s.run(Action::Refresh);
                    if s.update_ready.is_none() {
                        platform::check_update(s.handle.clone());
                    }
                })
                .build(k)
                .role("button"),
        )
        .child(setup.chevron().build(k).role("button"))
        .child(el().w_full().h(1.).fill(k.c.border_base))
        .child(
            item(k, &icons::PLUG, "Change portal")
                .description(s.vault.origin.trim_start_matches("https://"))
                .chevron()
                .on_press(|s: &mut State| {
                    s.origin = TextEdit::new(&s.vault.origin);
                    s.error.clear();
                    s.page = Page::Connect;
                })
                .build(k)
                .role("button"),
        );
    if let Some(version) = s.update_ready.clone() {
        actions = actions.child(
            item(k, &icons::ARROW_DOWN_TO_LINE, "Install update")
                .chevron()
                .on_press(move |s: &mut State| {
                    if let Err(err) = platform::install_update(&version) {
                        s.error = err;
                    }
                })
                .build(k)
                .role("button"),
        );
    }
    actions
}

fn version(s: &State, k: &Kit) -> El {
    let short = s
        .version
        .split_once('-')
        .map_or(s.version.as_str(), |(base, _)| base);
    let copied = s.copied == "Copied version";
    let label = if s.copied.is_empty() || copied {
        format!("v{short}")
    } else {
        s.copied.clone()
    };
    ListRow::new("nakopass")
        .control_size(ControlSize::Large)
        .leading(
            el().size(18., 18.)
                .clip_rounded(4.5)
                .pixels_fit(&s.logo, SurfaceFit::Fit),
        )
        .trailing_accessory(text(label).font(k.ty.text_small).color(k.c.text_muted))
        .trailing_accessory(
            icon(if copied { &icons::CHECK } else { &icons::COPY }, 16.).color(k.c.icon_muted),
        )
        .on_press(|s: &mut State| s.copy_plain(s.version.clone(), "Copied version"))
        .build(k)
        .role("button")
        .label(format!("Copy nakopass version {}", s.version))
}

pub(super) fn settings(s: &State, k: &Kit) -> El {
    let header = row()
        .center_y()
        .gap(6.)
        .child(nav(k, &icons::ARROW_LEFT, "Back", State::back))
        .child(
            text("Settings")
                .font(TextStyle::new(17., 600.).tracking(-0.35))
                .color(k.c.text_base),
        );
    col()
        .key("vault-settings")
        .grow(1.)
        .min_h(0.)
        .gap(14.)
        .on_escape(|s: &mut State, _| s.back())
        .child(header)
        .child(settings_actions(s, k))
        .child(version(s, k))
}
