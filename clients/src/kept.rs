//! The unlock Android keeps behind a fingerprint. UnlockHost.kt answers these requests.
use super::*;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;

const HANDOFF: &str = "bot.nako.pass.handoff";
static NEXT: AtomicU64 = AtomicU64::new(1);
static OPEN: Mutex<Option<Open>> = Mutex::new(None);

/// An opened unlock. It lives only in memory.
#[derive(Clone)]
pub(super) struct Open {
    pub origin: String,
    pub token: String,
    pub expires: u64,
}

pub(super) fn current() -> Option<Open> {
    let open = OPEN.lock().ok()?.clone()?;
    (open.expires > now()).then_some(open)
}

pub(super) fn close() {
    if let Ok(mut open) = OPEN.lock() {
        *open = None;
    }
}

fn hold(origin: String, token: String) -> Open {
    let open = Open {
        origin,
        token,
        expires: now() + 900,
    };
    if let Ok(mut held) = OPEN.lock() {
        *held = Some(open.clone());
    }
    open
}

/// Whether the app was left since the last look. The unlock closes then.
pub(super) fn left() -> bool {
    std::fs::remove_file(std::env::temp_dir().join("unlock.away")).is_ok()
        && OPEN.lock().is_ok_and(|mut open| open.take().is_some())
}

async fn ask(action: &str, seconds: u64) -> String {
    let id = format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let dir = std::env::temp_dir();
    if std::fs::write(dir.join("unlock.request"), format!("{id} {action}")).is_err() {
        return String::new();
    }
    let reply = dir.join("unlock.reply");
    for _ in 0..seconds * 20 {
        if let Ok(text) = std::fs::read_to_string(&reply)
            && let Some((to, answer)) = text.split_once(' ')
            && to == id
        {
            let _ = std::fs::remove_file(&reply);
            return answer.to_owned();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    String::new()
}

pub(super) async fn available() -> bool {
    ask("available", 5).await == "yes"
}

pub(super) async fn exists() -> bool {
    ask("kept", 5).await == "yes"
}

pub(super) async fn clear() {
    close();
    ask("clear", 5).await;
}

/// Seals a new unlock behind the fingerprint.
pub(super) async fn seal(store: &Credentials, origin: &str, token: &str) -> Option<Open> {
    let secret = format!("{}:{token}", now() + 30);
    store.write(HANDOFF, origin, secret.as_bytes()).ok()?;
    let sealed = ask("seal", 10).await == "yes";
    let _ = store.delete(HANDOFF);
    sealed.then(|| hold(origin.to_owned(), token.to_owned()))
}

/// Asks for a fingerprint. None when it was refused or can't work any more.
pub(super) async fn open(store: &Credentials) -> Option<Open> {
    if ask("open", 180).await != "yes" {
        return None;
    }
    let entry = store.read(HANDOFF).ok()??;
    let _ = store.delete(HANDOFF);
    let (_, token) = std::str::from_utf8(entry.secret()).ok()?.split_once(':')?;
    Some(hold(entry.account().to_owned(), token.to_owned()))
}
