//! Persistent login failure state. The service and local CLI share an OS lock;
//! no HTTP route can clear bans and no credentials are stored here.
use super::*;
use std::{io, net::IpAddr};

type AuthError = (u16, &'static str);
const LIMIT: usize = 8192;
const DEFAULT_MS: i64 = 86_400_000;

pub fn path(users: &Path) -> PathBuf {
    env::var_os("AUTH_LOGIN_BANS_FILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| users.with_file_name("login-bans.json"))
}
pub fn duration_ms(value: &str) -> i64 {
    value
        .parse::<u64>()
        .ok()
        .filter(|v| *v > 0)
        .and_then(|v| v.checked_mul(1000))
        .and_then(|v| i64::try_from(v).ok())
        .unwrap_or(DEFAULT_MS)
}
pub fn client_ip(peer: SocketAddr, headers: &HeaderMap) -> String {
    let actual = peer.ip().to_canonical();
    if actual.is_loopback()
        && let Ok(ip) = first(headers, "x-forwarded-for").parse::<IpAddr>()
    {
        return ip.to_canonical().to_string();
    }
    actual.to_string()
}
fn transaction<T>(
    file: &Path,
    f: impl FnOnce(&mut serde_json::Map<String, V>) -> T,
) -> io::Result<T> {
    let parent = file.parent().unwrap_or(Path::new("."));
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dirs.mode(0o700);
    }
    if !parent.as_os_str().is_empty() {
        dirs.create(parent)?;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options.open(file.with_added_extension("lock"))?;
    lock.lock()?;
    let mut doc = load(file, json!({"version":1,"entries":{}}))?;
    if doc["version"] != 1 || !doc["entries"].is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid login guard state",
        ));
    }
    if doc["entries"].as_object().unwrap().iter().any(|(ip, r)| {
        ip.parse::<IpAddr>().is_err()
            || !r.is_object()
            || r["failures"].as_u64().is_none_or(|n| !(1..=5).contains(&n))
            || r["banUntil"].as_i64().is_none_or(|n| n < 0)
            || r["lastFailureAt"].as_i64().is_none_or(|n| n < 0)
    }) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid login guard entry",
        ));
    }
    let before = doc.clone();
    let result = f(doc["entries"].as_object_mut().unwrap());
    if doc != before {
        save(file, &doc)?;
        #[cfg(unix)]
        fs::File::open(parent)?.sync_all()?;
    }
    Ok(result)
}
pub fn attempt<T>(
    file: &Path,
    ip: &str,
    now: i64,
    duration: i64,
    authenticate: impl FnOnce() -> Result<Option<T>, AuthError>,
) -> Result<T, AuthError> {
    let ip = ip
        .parse::<IpAddr>()
        .map_err(|_| (400, "Invalid client IP"))?
        .to_canonical()
        .to_string();
    transaction(file,|entries| {
        entries.retain(|_,r| r["banUntil"].as_i64().unwrap_or(0)>now
            || (r["banUntil"]==0 && r["failures"].as_u64().unwrap_or(0)>0 && r["lastFailureAt"].as_i64().unwrap_or(0)>now.saturating_sub(duration)));
        if entries.get(&ip).is_some_and(|r| r["banUntil"].as_i64().unwrap_or(0)>now)
            || (entries.len()>=LIMIT && !entries.contains_key(&ip)) {
            return Err((429,"Too many attempts. Try again later."));
        }
        if let Some(user)=authenticate()? {
            entries.remove(&ip);
            return Ok(user);
        }
        let failures=entries.get(&ip).and_then(|r|r["failures"].as_u64()).unwrap_or(0).saturating_add(1).min(5);
        entries.insert(ip,json!({"failures":failures,"lastFailureAt":now,"banUntil":if failures>=5{now.saturating_add(duration)}else{0}}));
        Err((401,"Invalid credentials"))
    }).map_err(|_| (503,"Login protection state unavailable"))?
}
pub fn unban(file: &Path, ip: &str) -> io::Result<()> {
    let ip = ip
        .parse::<IpAddr>()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid IP"))?
        .to_canonical()
        .to_string();
    transaction(file, |entries| {
        entries.remove(&ip);
    })
}
pub fn cli(args: &[String]) -> Option<i32> {
    if args.len() == 1 {
        return None;
    }
    if args.get(1).map(String::as_str) != Some("auth-unban")
        || !matches!(args.len(), 3 | 5)
        || (args.len() == 5 && args[3] != "--file")
    {
        eprintln!("Usage: web auth-unban <IP> [--file <login-bans.json>]");
        return Some(2);
    }
    let file = if args.len() == 5 {
        PathBuf::from(&args[4])
    } else {
        path(&PathBuf::from(config(
            "AUTH_USERS_FILE",
            "/var/lib/huangguo-web/users.json",
        )))
    };
    match unban(&file, &args[2]) {
        Ok(()) => {
            println!("Login IP entry cleared; effective immediately.");
            Some(0)
        }
        Err(_) => {
            eprintln!("Cannot clear login IP entry; check the IP, state path and permissions.");
            Some(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fail(file: &Path, ip: &str, t: i64, ms: i64) -> u16 {
        attempt::<()>(file, ip, t, ms, || Ok(None)).unwrap_err().0
    }
    #[test]
    fn default_24_hours_persists_and_local_unban_is_immediate() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bans.json");
        let ip = "198.18.0.254";
        let t = 1_800_000_000_000;
        assert_eq!(duration_ms(""), DEFAULT_MS);
        assert_eq!(duration_ms("3600"), 3_600_000);
        assert_eq!(duration_ms("0"), DEFAULT_MS);
        for _ in 0..5 {
            assert_eq!(fail(&file, ip, t, DEFAULT_MS), 401);
        }
        let saved = load(&file, V::Null).unwrap();
        assert_eq!(saved["entries"][ip]["banUntil"], t + DEFAULT_MS);
        // A fresh attempt rereads disk, just as a new service process does.
        assert_eq!(
            attempt(&file, ip, t + 23 * 3_600_000, DEFAULT_MS, || Ok(Some(())))
                .unwrap_err()
                .0,
            429
        );
        assert_eq!(
            cli(&[
                "web".into(),
                "auth-unban".into(),
                ip.into(),
                "--file".into(),
                file.to_string_lossy().into()
            ]),
            Some(0)
        );
        assert!(attempt(&file, ip, t + 1, DEFAULT_MS, || Ok(Some(()))).is_ok());
        assert!(
            load(&file, V::Null).unwrap()["entries"]
                .as_object()
                .unwrap()
                .is_empty()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    #[test]
    fn expiry_override_and_success_reset_failure_count() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bans.json");
        let ip = "198.18.0.253";
        let t = 1_800_000_000_000;
        let ms = duration_ms("2");
        for _ in 0..4 {
            assert_eq!(fail(&file, ip, t, ms), 401);
        }
        assert!(attempt(&file, ip, t, ms, || Ok(Some(()))).is_ok());
        for _ in 0..5 {
            assert_eq!(fail(&file, ip, t, ms), 401);
        }
        assert_eq!(fail(&file, ip, t + 1999, ms), 429);
        assert!(attempt(&file, ip, t + 2000, ms, || Ok(Some(()))).is_ok());
    }
    #[test]
    fn forwarding_headers_only_from_loopback_and_valid_ip() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "203.0.113.8, 192.0.2.1".parse().unwrap());
        assert_eq!(client_ip("127.0.0.1:1".parse().unwrap(), &h), "203.0.113.8");
        assert_eq!(client_ip("[::1]:1".parse().unwrap(), &h), "203.0.113.8");
        assert_eq!(
            client_ip("198.51.100.7:1".parse().unwrap(), &h),
            "198.51.100.7"
        );
        h.insert("x-forwarded-for", "not-an-ip".parse().unwrap());
        assert_eq!(client_ip("127.0.0.1:1".parse().unwrap(), &h), "127.0.0.1");
    }
    #[test]
    fn corrupt_state_is_not_overwritten_and_parallel_updates_are_locked() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bans.json");
        fs::write(&file, b"broken").unwrap();
        assert_eq!(
            fail(&file, "198.18.0.1", 1_800_000_000_000, DEFAULT_MS),
            503
        );
        assert_eq!(fs::read(&file).unwrap(), b"broken");
        fs::write(&file,br#"{"version":1,"entries":{"198.18.0.1":{"failures":5,"banUntil":"bad","lastFailureAt":1}}}"#).unwrap();
        assert_eq!(
            fail(&file, "198.18.0.1", 1_800_000_000_000, DEFAULT_MS),
            503
        );
        fs::remove_file(&file).unwrap();
        std::thread::scope(|s| {
            for _ in 0..8 {
                let f = &file;
                s.spawn(move || {
                    fail(f, "198.18.0.1", 1_800_000_000_000, DEFAULT_MS);
                });
            }
        });
        assert_eq!(
            load(&file, V::Null).unwrap()["entries"]["198.18.0.1"]["failures"],
            5
        );
    }
}
