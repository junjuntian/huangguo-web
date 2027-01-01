use super::upstream::{BAD, Net, UNCONFIGURED};
use super::{V, config, load, save};
use std::{
    env,
    path::{Path, PathBuf},
    sync::Mutex,
};

static LOCK: Mutex<()> = Mutex::new(());
pub fn path() -> Net<PathBuf> {
    let file = PathBuf::from(config("HG_CURATED_FILE", ""));
    if !file.as_os_str().is_empty() {
        return Ok(file);
    }
    env::var_os("AUTH_USERS_FILE")
        .map(PathBuf::from)
        .map(|p| p.with_file_name("curated.json"))
        .ok_or(UNCONFIGURED)
}
fn read_locked(path: &Path) -> Net<V> {
    let mut doc = load(path, serde_json::json!({"items":[],"actorRules":{}})).map_err(|_| BAD)?;
    if !doc["items"].is_array() {
        return Err(BAD);
    }
    if doc["actorRules"].is_null() {
        doc["actorRules"] = serde_json::json!({});
    }
    if !doc["actorRules"].is_object() {
        return Err(BAD);
    }
    Ok(doc)
}
pub fn read(path: &Path) -> Net<V> {
    let _guard = LOCK.lock().map_err(|_| BAD)?;
    read_locked(path)
}
pub fn update<T>(path: &Path, f: impl FnOnce(&mut V) -> Net<T>) -> Net<T> {
    update_if(path, |doc| f(doc).map(|result| (result, true)))
}
pub fn update_if<T>(path: &Path, f: impl FnOnce(&mut V) -> Net<(T, bool)>) -> Net<T> {
    let _guard = LOCK.lock().map_err(|_| BAD)?;
    let mut doc = read_locked(path)?;
    let (result, dirty) = f(&mut doc)?;
    if dirty {
        save(path, &doc).map_err(|_| (500, "Curated store write failed"))?;
    }
    Ok(result)
}
