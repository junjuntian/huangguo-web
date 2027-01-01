mod accounts;
mod channels;
mod chengguo;
mod composite;
mod curated_admin;
mod curated_store;
mod curated_token;
mod downloads;
mod feeds;
mod fruit;
mod library;
mod media;
mod pages;
#[cfg(test)]
mod phase3_tests;
mod playback;
mod primary;
mod quality;
mod rule_score;
mod scan;
mod traffic;
mod upstream;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Request, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use chrono::Utc;
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
type ResultHttp = Result<Response, (u16, &'static str)>;
fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn string(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
fn load(path: &Path, default: V) -> std::io::Result<V> {
    match fs::read(path) {
        Ok(data) => Ok(serde_json::from_slice(&data)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(default),
        Err(e) => Err(e),
    }
}
fn save(path: &Path, data: &V) -> std::io::Result<()> {
    let dir = path.parent().unwrap();
    if !dir.as_os_str().is_empty() {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(dir)?;
    }
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
fn reply(status: u16, mime: &str, cache: &str, data: impl Into<Body>) -> Response {
    let mut b = Response::builder()
        .status(status)
        .header("x-robots-tag", "noindex, nofollow, noarchive")
        .header("x-content-type-options", "nosniff")
        .header("x-frame-options", "DENY")
        .header("referrer-policy", "no-referrer");
    if !mime.is_empty() {
        b = b.header("content-type", mime);
    }
    if !cache.is_empty() {
        b = b.header("cache-control", cache);
    }
    b.body(data.into()).unwrap()
}
fn json(status: u16, data: V) -> Response {
    reply(
        status,
        "application/json; charset=utf-8",
        "no-store",
        data.to_string(),
    )
}
fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
}
fn first<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    header(headers, name)
        .split(',')
        .next()
        .unwrap_or_default()
        .trim()
}
struct Service {
    admin: String,
    pass: String,
    secret: String,
    ttl: u64,
    file: PathBuf,
    root: PathBuf,
    meta: V,
    attempts: HashMap<String, (u32, i64)>,
    traffic: traffic::Traffic,
}
impl Service {
    fn enabled(&self) -> bool {
        !self.admin.is_empty() && !self.pass.is_empty()
    }
    fn admin_record(&self) -> V {
        let mut a = self.meta.clone();
        a["username"] = json!(if self.admin.is_empty() {
            "admin"
        } else {
            &self.admin
        });
        a["role"] = json!("admin");
        a["tokenVersion"] = json!(0);
        a["createdAt"] = json!("");
        a["note"] = json!("管理员（环境变量托管）");
        a
    }
    fn serve(
        &mut self,
        path: &str,
        method: &str,
        headers: &HeaderMap,
        body: &[u8],
        ip: &str,
    ) -> Response {
        // All handlers run in the single blocking critical section, including
        // session verification, JSON read/modify/replace and byte accounting.
        let mut tracked = None;
        let session = if path == "/auth/login" && method == "POST" {
            None
        } else {
            self.session(header(headers, "cookie"))
        };
        let mut res = match self.route(
            path,
            method,
            headers,
            body,
            ip,
            session.as_ref(),
            &mut tracked,
        ) {
            Ok(r) => r,
            Err((code, msg)) => json(code, json!({"error":msg})),
        };
        let secure = first(headers, "x-forwarded-proto").eq_ignore_ascii_case("https");
        if path == "/auth/logout" && method == "POST" {
            self.cookie(&mut res, None, secure);
        } else if self.enabled()
            && let Some(u) = &tracked
            && ((path == "/auth/login" && res.status() == 200)
                || path.starts_with("/api/admin/")
                || path == "/api/admin"
                || (path != "/login"
                    && header(res.headers(), "content-type").starts_with("text/html")))
        {
            self.cookie(&mut res, Some(u), secure);
        }
        if let Some(u) = tracked {
            use axum::body::HttpBody;
            let n = if method == "HEAD" || matches!(res.status().as_u16(), 204 | 304) {
                0
            } else {
                res.body().size_hint().exact().unwrap_or(0)
            };
            let upload = if path == "/auth/logout"
                || path == "/auth/status"
                || (path == "/auth/login" && res.status() != 200)
            {
                0
            } else {
                body.len() as u64
            };
            if upload + n > 0 {
                self.traffic.record(&u, upload, n);
            }
        }
        if method == "HEAD" {
            *res.body_mut() = Body::empty();
        }
        res
    }
    #[allow(clippy::too_many_arguments)]
    fn route(
        &mut self,
        path: &str,
        method: &str,
        h: &HeaderMap,
        body: &[u8],
        ip: &str,
        session: Option<&V>,
        tracked: &mut Option<V>,
    ) -> ResultHttp {
        let login = || {
            reply(
                200,
                "text/html; charset=utf-8",
                "no-store",
                include_str!("login.html"),
            )
        };
        let payload: V = serde_json::from_slice(body).unwrap_or(V::Null);
        match (path, method) {
            ("/login", _) => {
                if session.is_some() {
                    let mut r = reply(302, "", "", Body::empty());
                    r.headers_mut().insert("location", "/".parse().unwrap());
                    return Ok(r);
                }
                return Ok(login());
            }
            ("/auth/login", "POST") => {
                if !self.enabled() {
                    return Ok(json(200, json!({"ok":true})));
                }
                let u = self.login(ip, &payload, body.len())?;
                *tracked = Some(u);
                return Ok(json(200, json!({"ok":true})));
            }
            ("/auth/logout", "POST") => {
                *tracked = session.cloned();
                return Ok(json(200, json!({"ok":true})));
            }
            ("/auth/status", "GET") => {
                *tracked = session.cloned();
                let mut status =
                    json!({"authenticated":session.is_some(),"authEnabled":self.enabled()});
                if let Some(s) = session {
                    status["username"] = s["username"].clone();
                    status["role"] = s["role"].clone();
                }
                return Ok(json(200, status));
            }
            _ => {}
        }
        let Some(u) = session else {
            return Ok(if matches!(path, "/favicon.ico" | "/favicon.svg") {
                reply(204, "", "", Body::empty())
            } else if matches!(path, "/hls.js" | "/media" | "/raw" | "/api")
                || path.starts_with("/api/")
                || [".js", ".css", ".json"].iter().any(|s| path.ends_with(s))
            {
                json(401, json!({}))
            } else {
                login()
            });
        };
        *tracked = Some(u.clone());
        if path == "/api/library" {
            return library::request(
                &self.file.parent().unwrap().join("library"),
                u,
                match method {
                    "GET" => None,
                    "POST"
                        if header(h, "content-type").split(';').next()
                            == Some("application/json") =>
                    {
                        if body.len() > 32768 || serde_json::from_slice::<V>(body).is_err() {
                            return Err((400, "请求格式无效"));
                        }
                        Some(payload)
                    }
                    _ => return Ok(json(405, json!({}))),
                },
            );
        }
        if path == "/api/admin" || path.starts_with("/api/admin/") {
            if u["role"] != "admin" {
                return Err((403, "无权限访问账户管理接口"));
            }
            if body.len() > 16384 {
                return Err((400, "请求过大"));
            }
            return self.manage(path, method, &payload);
        }
        let file = match path {
            "/" => "index.html",
            "/admin" | "/admin.html" | "/curate" | "/curate.html" if u["role"] != "admin" => {
                return Ok(reply(403, "text/plain; charset=utf-8", "", "Forbidden"));
            }
            "/admin" => "admin.html",
            "/curate" => "curate.html",
            "/favicon.ico" => "favicon.svg",
            "/index.html" | "/play.html" | "/ranks.html" | "/topics.html" | "/channels.html"
            | "/channel-play.html" | "/api.html" | "/admin.html" | "/curate.html"
            | "/style.css" | "/play.css" | "/download.js" | "/app.js" | "/config.js"
            | "/favicon.svg" => &path[1..],
            _ => "",
        };
        if !file.is_empty() && matches!(method, "GET" | "HEAD") {
            let (mime, cache) = match file {
                "favicon.svg" => ("image/svg+xml", "public, max-age=86400"),
                "app.js" => (
                    "application/javascript; charset=utf-8",
                    "public, max-age=300",
                ),
                "config.js" | "download.js" => {
                    ("application/javascript; charset=utf-8", "no-store")
                }
                "play.css" | "style.css" => ("text/css; charset=utf-8", "public, max-age=300"),
                _ => ("text/html; charset=utf-8", "no-store"),
            };
            let data = fs::read(self.root.join(file)).map_err(|_| (502, "读取失败"))?;
            let size = data.len();
            let mut r = reply(200, mime, cache, data);
            r.headers_mut().insert("content-length", size.into());
            return Ok(r);
        }
        Ok(reply(404, "text/plain; charset=utf-8", "", "Not Found"))
    }
}
type Shared = Arc<Mutex<Service>>;
async fn handle(
    State(state): State<Shared>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    if media::scope(parts.uri.path()) {
        let user = match media::authorize(
            &state,
            parts.uri.path(),
            parts.method.as_str(),
            &parts.headers,
        )
        .await
        {
            Ok(user) => user,
            Err(status) => return json(status, json!({})),
        };
        let limit = if parts.uri.path() == "/api/admin/curated/import" {
            8 * 1024 * 1024
        } else {
            512 * 1024
        };
        let Ok(data) = to_bytes(body, limit).await else {
            return json(413, json!({}));
        };
        return media::serve(
            state,
            user,
            &parts.uri,
            parts.method.as_str(),
            &parts.headers,
            &data,
        )
        .await;
    }
    let Ok(data) = to_bytes(body, 32769).await else {
        return json(400, json!({"error":"请求格式无效"}));
    };
    // As in the JS service, accept forwarding headers only behind a trusted proxy.
    let ip = first(&parts.headers, "x-forwarded-for");
    let ip = if ip.is_empty() {
        addr.ip().to_string()
    } else {
        ip.to_owned()
    };
    let delay = parts.uri.path() == "/auth/login";
    let response = tokio::task::spawn_blocking(move || {
        state.lock().unwrap().serve(
            parts.uri.path(),
            parts.method.as_str(),
            &parts.headers,
            &data,
            &ip,
        )
    })
    .await
    .unwrap_or_else(|_| axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response());
    if delay && response.status() == 401 {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await
    }
    response
}
fn config(name: &str, default: &str) -> String {
    env::var(name)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_owned())
        .unwrap_or_else(|| default.to_owned())
}
fn main() {
    tokio::runtime::Runtime::new().unwrap().block_on(start())
}
async fn start() {
    let admin = config("AUTH_USER", "");
    let pass = config("AUTH_PASS", "");
    let secret = config(
        "AUTH_SECRET",
        &hex::encode(Sha256::digest(format!("hg-session:{admin}:{pass}"))),
    );
    let file = PathBuf::from(config(
        "AUTH_USERS_FILE",
        "/var/lib/huangguo-web/users.json",
    ));
    // A single writer holds the directory for the lifetime of the service.
    let parent = file.parent().unwrap();
    if !parent.as_os_str().is_empty() && !parent.exists() {
        let mut dirs = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.recursive(true)
            .create(parent)
            .expect("state directory");
    }
    let _writer = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(file.with_added_extension("rust.lock"))
        .expect("state lock");
    _writer.try_lock().expect("another Rust writer");
    let traffic = traffic::Traffic::new(
        env::var_os("AUTH_TRAFFIC_FILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| file.with_file_name("traffic.json")),
    );
    let service = Service {
        admin,
        pass,
        secret,
        ttl: config("AUTH_TTL_SEC", "34560000")
            .parse()
            .expect("AUTH_TTL_SEC"),
        file,
        root: env::current_dir().expect("serve from repository root"),
        meta: json!({}),
        attempts: HashMap::new(),
        traffic,
    };

    let socket = tokio::net::TcpListener::bind((
        config("HOST", "127.0.0.1"),
        config("PORT", "8787").parse::<u16>().expect("PORT"),
    ))
    .await
    .unwrap();

    quality::init();
    scan::recover();
    let app = Router::new()
        .fallback(handle)
        .with_state(Arc::new(Mutex::new(service)));
    axum::serve(
        socket,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .unwrap();
}

#[cfg(test)]
mod network_tests;

#[cfg(test)]
static BROWSER_NET: std::sync::OnceLock<upstream::Transport> = std::sync::OnceLock::new();

#[cfg(test)]
#[tokio::test]
#[ignore = "started by backend/browser.mjs with an isolated session"]
async fn browser_server() {
    assert_eq!(config("HOST", ""), "127.0.0.1");
    let dir = std::fs::canonicalize(
        config("AUTH_USERS_FILE", "")
            .as_str()
            .rsplit_once(std::path::MAIN_SEPARATOR)
            .unwrap()
            .0,
    )
    .unwrap();
    assert!(dir.starts_with(std::fs::canonicalize("backend/target").unwrap()));
    assert!(!config("AUTH_PASS", "").is_empty());
    let mut opts = network_tests::cfg();
    opts["demoMedia"] = json!(true);
    let fixture = network_tests::fixture(&opts, Arc::default()).await;
    assert!(BROWSER_NET.set(fixture).is_ok());
    start().await
}
