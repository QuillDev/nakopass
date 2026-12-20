use super::*;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    type Manifest;
    #[wasm_bindgen(method, getter)]
    fn version(this: &Manifest) -> String;
    #[wasm_bindgen(js_namespace = ["chrome", "runtime"], js_name = getManifest)]
    fn manifest() -> Manifest;
    #[wasm_bindgen(catch, js_name = nakopassCommand)]
    async fn command(action: &str, value: &str) -> Result<JsValue, JsValue>;
}

pub(super) fn version() -> String {
    manifest().version()
}

pub(super) fn request(handle: AppHandle<State>, action: Action) {
    let (kind, value) = match action {
        Action::Refresh => ("refresh", String::new()),
        Action::Connect(url) => ("connect", url),
        Action::Use(name) => ("use", name),
        Action::Cancel => ("cancel", String::new()),
        Action::Remove(name) => ("remove", name),
        Action::RevealLogin(id) => ("reveal_login", id),
        Action::Totp(id) => ("totp_login", id),
        Action::FillLogin(id) => ("fill_login", id),
        Action::RemoveLogin(id) => ("remove_login", id),
        Action::OpenImport => ("open_import", String::new()),
        Action::Disconnect => ("lock", String::new()),
        Action::Prompt(kind, value) => (kind, value),
    };
    wasm_bindgen_futures::spawn_local(async move {
        let result = match command(kind, &value).await {
            Ok(json) => serde_json::from_str::<Reply>(&json.as_string().unwrap_or_default())
                .map_err(|_| "Unexpected portal response".to_owned()),
            Err(e) => Err(e
                .as_string()
                .unwrap_or_else(|| "Could not reach the extension".to_owned())),
        };
        handle.update(move |s, _| s.finish(result));
    });
}

pub(super) fn check_update(_handle: AppHandle<State>) {}

pub(super) fn install_update(_version: &str) -> Result<(), String> {
    Ok(())
}
