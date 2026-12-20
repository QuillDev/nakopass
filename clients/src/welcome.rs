use super::*;
use rune::TextStyle;

pub(super) fn view(s: &State, k: &Kit) -> El {
    let mut body = col()
        .grow(1.)
        .min_h(0.)
        .scroll(ScrollSpec::default())
        .pt(if s.advanced { 12. } else { 52. })
        .gap(12.)
        .child(
            text("Your vault on Android")
                .font(TextStyle::new(30., 620.).tracking(-0.9))
                .color(k.c.text_base)
                .wrap(),
        )
        .child(
            text("Access your passwords, passkeys and one-time codes from your phone.")
                .font(TextStyle::new(15., 400.).lh(23.))
                .color(k.c.text_muted)
                .wrap(),
        );
    if !s.advanced {
        let mut rows = col().pt(15.);
        for (i, (glyph, label)) in [
            (&icons::LOCK, "Connect your vault"),
            (&icons::SLIDERS_HORIZONTAL, "Set up autofill"),
            (&icons::KEY_ROUND, "Try a sample login"),
        ]
        .into_iter()
        .enumerate()
        {
            if i != 0 {
                rows = rows.child(el().h(1.).w_full().fill(k.c.border_base));
            }
            rows = rows.child(
                row()
                    .gap(14.)
                    .center_y()
                    .min_h(60.)
                    .child(icon(glyph, 20.).color(k.c.icon_muted))
                    .child(title(k, label)),
            );
        }
        body = body.child(rows);
    }
    let mut steps = row().gap(5.).justify_center().center_y().min_h(20.);
    for i in 0..4 {
        steps = steps.child(
            el().size(if i == 0 { 22. } else { 6. }, 5.)
                .radius(3.)
                .fill(if i == 0 {
                    k.c.bg_accent
                } else {
                    k.c.border_strong
                }),
        );
    }
    let mut page = col().min_h(0.).grow(1.).gap(10.).child(body).child(steps);
    if s.advanced {
        page = page.child(
            TextInput::new("origin", &s.origin)
                .label("Portal URL")
                .width(None)
                .placeholder("https://portal.nako.bot")
                .on_edit(|s: &mut State| &mut s.origin)
                .on_submit(|s, _| s.connect())
                .build(k),
        );
    }
    if !s.advanced && s.origin.text != "https://portal.nako.bot" {
        page = page.child(muted(k, &s.origin.text));
    }
    page.child(
        Button::new("Sign in with Nako")
            .variant(Style::Submit)
            .trailing_with(|c| icon(&icons::ARROW_UP_RIGHT, 18.).color(c))
            .on_press(State::connect)
            .build(k)
            .w_full()
            .h(48.)
            .radius(24.),
    )
    .child(
        Button::new("Advanced")
            .variant(Style::Ghost)
            .icon(if s.advanced {
                &icons::CHEVRON_UP
            } else {
                &icons::CHEVRON_DOWN
            })
            .on_press(|s: &mut State| s.advanced = !s.advanced)
            .build(k)
            .w_full()
            .h(44.),
    )
}
