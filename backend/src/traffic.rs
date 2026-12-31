use super::*;
use chrono::{DateTime, Duration};
pub struct Traffic {
    pub state: V,
    pub error: bool,
    file: Option<PathBuf>,
}
fn day(t: DateTime<Utc>) -> String {
    (t + Duration::hours(8)).format("%Y-%m-%d").to_string()
}
fn valid(state: &V) -> bool {
    DateTime::parse_from_rfc3339(string(&state["since"])).is_ok()
        && state["accounts"].as_object().is_some_and(|accounts| {
            accounts.values().all(|r| {
                r["day"].is_string()
                    && ["download", "upload", "today", "month"].iter().all(|&k| {
                        r[k].as_i64()
                            .is_some_and(|x| x.unsigned_abs() <= 9007199254740991)
                    })
            })
        })
}
impl Traffic {
    pub fn new(file: PathBuf) -> Self {
        let initial = json!({"since":now(),"accounts":{}});
        match load(&file, initial.clone()) {
            Ok(state) if valid(&state) => {
                let error = !file.exists() && save(&file, &state).is_err();
                Self {
                    state,
                    error,
                    file: Some(file),
                }
            }
            _ => Self {
                state: initial,
                error: true,
                file: None,
            },
        }
    }
    pub fn summary(&self, u: &V) -> V {
        let row = &self.state["accounts"][library::identity(u)];
        let today = day(Utc::now());
        let download = row["download"].as_u64().unwrap_or_default();
        let upload = row["upload"].as_u64().unwrap_or_default();
        json!({"download":download,"upload":upload,"total":download+upload,"today":if row["day"]==today{row["today"].as_u64().unwrap_or_default()}else{0},"month":if string(&row["day"]).starts_with(&today[..7]){row["month"].as_u64().unwrap_or_default()}else{0}})
    }
    fn flush(&mut self) {
        if let Some(path) = &self.file {
            self.error = save(path, &self.state).is_err()
        }
    }
    pub fn remove(&mut self, u: &V) {
        self.state["accounts"]
            .as_object_mut()
            .unwrap()
            .remove(&library::identity(u));
        self.flush()
    }
    pub fn record(&mut self, u: &V, upload: u64, download: u64) {
        let row = &mut self.state["accounts"][library::identity(u)];
        if row.is_null() {
            *row = json!({"day":"","download":0,"upload":0,"today":0,"month":0})
        }
        update(row, &day(Utc::now()), upload, download);
        self.flush()
    }
}
fn update(row: &mut V, today: &str, upload: u64, download: u64) {
    if upload + download == 0 {
        return;
    }
    if row["day"] != today {
        if !string(&row["day"]).starts_with(&today[..7]) {
            row["month"] = json!(0)
        }
        row["today"] = json!(0);
        row["day"] = json!(today)
    }
    for (field, n) in [
        ("upload", upload),
        ("download", download),
        ("today", upload + download),
        ("month", upload + download),
    ] {
        row[field] = json!(row[field].as_u64().unwrap_or_default().saturating_add(n))
    }
}
#[test]
fn invalid_store_is_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("traffic.json");
    fs::write(&file, b"invalid").unwrap();
    let mut db = Traffic::new(file.clone());
    db.record(&json!({"username":"test","role":"user"}), 3, 7);
    assert!(db.error);
    assert_eq!(fs::read(file).unwrap(), b"invalid");
}
#[test]
fn rollover() {
    let mut r = json!({});
    for (t, d, m) in [
        ("2026-12-30T15:59:59Z", 10, 10),
        ("2026-12-30T16:00:00Z", 10, 20),
        ("2026-12-31T16:00:00Z", 10, 10),
    ] {
        update(&mut r, &day(t.parse().unwrap()), 3, 7);
        assert_eq!(r["today"], d);
        assert_eq!(r["month"], m);
    }
    assert_eq!(r["download"], 21);
}
