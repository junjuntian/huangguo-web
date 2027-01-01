//! A sync credential is a capability for the local vision client, not a session.
use super::*;
use subtle::ConstantTimeEq;
use upstream::{BAD, Net};

pub const ENDPOINT: &str = "/api/admin/curated/sync-token";
static STATE: Mutex<()> = Mutex::new(());
fn path() -> Net<PathBuf> {
    Ok(curated_store::path()?.with_file_name("curate-sync-token.json"))
}
fn permits(method: &str, path: &str) -> bool {
    match method {
        "POST" => path == "/api/admin/curated/import",
        "GET" => path == "/api/admin/curated/list" || path.starts_with("/api/admin/curated/frame/"),
        "HEAD" => path.starts_with("/api/admin/curated/frame/"),
        _ => false,
    }
}
pub fn verify(path: &str, method: &str, h: &HeaderMap) -> bool {
    if !permits(method, path) {
        return false;
    }
    let value = header(h, "x-curate-token").trim();
    if !(32..=256).contains(&value.len()) {
        return false;
    }
    let Ok(file) = self::path() else { return false };
    let Ok(_guard) = STATE.lock() else {
        return false;
    };
    let Ok(data) = load(&file, V::Null) else {
        return false;
    };
    if data["expiresAt"].as_i64().unwrap_or_default() <= Utc::now().timestamp_millis() {
        return false;
    }
    let check = hex::encode(Sha256::digest(value));
    bool::from(
        check
            .as_bytes()
            .ct_eq(string(&data["tokenHash"]).as_bytes()),
    )
}
pub fn change(method: &str) -> Net<Response> {
    let file = path()?;
    let _guard = STATE.lock().map_err(|_| BAD)?;
    match method {
        "POST" => {
            let mut random = [0; 32];
            getrandom::fill(&mut random).map_err(|_| BAD)?;
            let token = hex::encode(random);
            let expiry = Utc::now().timestamp_millis() + 7_200_000;
            let record = json!({"createdAt":now(),"expiresAt":expiry,"tokenHash":hex::encode(Sha256::digest(&token))});
            save(&file, &record).map_err(|_| (500, "无法保存临时令牌"))?;
            Ok(json(200, json!({"token":token,"expiresAt":expiry})))
        }
        "DELETE" => {
            if let Err(e) = fs::remove_file(file)
                && e.kind() != std::io::ErrorKind::NotFound
            {
                return Err((500, "吊销临时令牌失败"));
            }
            Ok(json(200, json!({"ok":true})))
        }
        _ => Ok(json(405, json!({}))),
    }
}
