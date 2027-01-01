//! Authenticated dispatch shared by the worker-compatible routes and channel adapters.
use super::*;
use upstream::*;

use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;
pub type Query = HashMap<String, String>;
pub fn param<'a>(q: &'a Query, k: &str, default: &'a str) -> &'a str {
    q.get(k)
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}
pub fn positive(s: &str, max: u64) -> u64 {
    s.parse::<u64>().unwrap_or(1).clamp(1, max)
}
pub fn text(v: &V) -> String {
    match v {
        V::Number(n) => n.to_string(),
        V::String(s) => s.trim().to_owned(),
        _ => String::new(),
    }
}
pub fn segment(id: &str) -> Net<&str> {
    if id.is_empty()
        || id == "."
        || id == ".."
        || id.len() > 256
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err((400, "无效编号"));
    }
    Ok(id)
}
pub fn value<'a>(v: &'a V, field: &str) -> &'a V {
    field.split('.').fold(v, |obj, key| &obj[key])
}
pub fn num(v: &V, default: u64) -> u64 {
    v.as_u64()
        .or_else(|| string(v).parse().ok())
        .filter(|x| *x > 0)
        .unwrap_or(default)
}
pub fn norm(s: &str) -> String {
    s.nfkc().collect::<String>().trim().to_lowercase()
}
pub fn blocked(item: &V, cfg: &V) -> bool {
    static TEXT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"男同(?:$|[^事学桌胞])|天菜男同|耽美|壮熊|基佬|男男|同性恋|体育生男友|小伪娘|男寝.{0,8}调教|勾引直男|(?:^|[^a-z0-9])(gay|yaoi|boyslove)(?:$|[^a-z0-9])|(?:^|[\s【\[（(/·-])bl(?:$|[\s】\]）)/·-]|短剧|向|漫)").unwrap()
    });
    let extras = config("BLOCKED_CONTENT_KEYWORDS", "");
    let custom = |s: &str| {
        extras
            .split(',')
            .map(norm)
            .chain(
                cfg["blockedKeywords"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|v| norm(string(v))),
            )
            .any(|kw| !kw.is_empty() && s.contains(&kw))
    };
    for key in ["tags", "vod_tags", "vod_tag"] {
        for tag in item[key].as_array().into_iter().flatten() {
            let t = norm(tag.as_str().unwrap_or(string(&tag["name"])));
            if matches!(t.as_str(), "gay" | "bl" | "boyslove" | "yaoi")
                || ["男同", "耽美", "男男", "同性恋", "基佬", "基情", "同志"]
                    .iter()
                    .any(|k| t.contains(k))
                || custom(&t)
            {
                return true;
            }
        }
    }
    let text = [
        "title",
        "description",
        "vod_name",
        "vod_desc",
        "vod_content",
        "vod_blurb",
    ]
    .map(|k| norm(string(&item[k])))
    .join("\n");
    TEXT.is_match(&text) || custom(&text)
}
pub fn absolute(base: &str, path: &str) -> Net<String> {
    let url = parse(base)?.join(path).map_err(|_| BAD)?;
    Ok(parse(url.as_str())?.into())
}
pub fn host_list(raw: &str) -> V {
    json!(
        raw.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    )
}
// The legacy defaults are provisioned locally, never inferred from a playback URL.
fn primary_hosts(explicit: &str, file: &str) -> V {
    if !explicit.trim().is_empty() || file.is_empty() {
        return host_list(explicit);
    }
    host_list(&std::fs::read_to_string(file).unwrap_or_default())
}

pub fn main_config() -> V {
    let site = config("SITE_URL", "").trim_end_matches('/').to_string();
    json!({"id":"main","name":"黄果","site":site,"allowedMediaHosts":primary_hosts(&config("HG_PRIMARY_HOSTS",""), &config("HG_PRIMARY_HOSTS_FILE","")),"referer":format!("{}/",site.trim_end_matches('/')),"userAgent":config("UPSTREAM_UA","Mozilla/5.0")})
}
fn apply_defaults(row: &mut V, defaults: &V) {
    if !defaults["adapter"].is_string() || defaults["adapter"] != row["adapter"] {
        return;
    }
    for (key, value) in defaults.as_object().into_iter().flatten() {
        if key == "allowedMediaHosts" {
            if row[key].is_null() {
                row[key] = json!([]);
            }
            if let Some(hosts) = row[key].as_array_mut() {
                for host in value.as_array().into_iter().flatten() {
                    if host.is_string() && !hosts.contains(host) {
                        hosts.push(host.clone());
                    }
                }
            }
        } else if matches!(
            key.as_str(),
            "profile" | "cryptKey" | "cryptIv" | "cryptVer" | "signKey" | "plainPicHost"
        ) && row[key].is_null()
        {
            row[key] = value.clone();
        }
    }
}

pub fn candidates() -> Net<Vec<V>> {
    let file = config("CUSTOM_CHANNELS_FILE", "");
    let raw = if !file.is_empty() {
        match fs::read_to_string(file) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => "[]".to_owned(),
            Err(_) => return Err(UNCONFIGURED),
        }
    } else {
        config("CUSTOM_CHANNELS_JSON", "[]")
    };
    let parsed: V = serde_json::from_str(&raw).map_err(|_| UNCONFIGURED)?;
    let defaults = match std::env::var_os("HG_CHANNEL_DEFAULTS_FILE") {
        Some(path) => {
            super::load(std::path::Path::new(&path), V::Null).map_err(|_| UNCONFIGURED)?
        }
        None => V::Null,
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    for c in parsed
        .as_array()
        .or_else(|| parsed["channels"].as_array())
        .ok_or(UNCONFIGURED)?
    {
        let id = string(&c["id"]);
        if c["enabled"] != false
            && id != "main"
            && segment(id).is_ok()
            && !id.contains('.')
            && seen.insert(id.to_owned())
        {
            let mut row = c.clone();
            apply_defaults(&mut row, &defaults[id]);
            out.push(row)
        }
    }
    out.sort_by_key(|c| matches!(string(&c["adapter"]), "aggregate" | "curated"));
    Ok(out)
}
pub fn address(headers: &HeaderMap) -> String {
    let proto = if first(headers, "x-forwarded-proto").eq_ignore_ascii_case("https") {
        "https"
    } else {
        "http"
    };
    let host = first(headers, "x-forwarded-host");
    let host = if host.is_empty() {
        header(headers, "host")
    } else {
        host
    };
    if host.parse::<axum::http::uri::Authority>().is_err() || host.contains('@') {
        return String::new();
    }
    format!("{proto}://{host}")
}
pub fn scope(path: &str) -> bool {
    path == curated_token::ENDPOINT
        || path == "/api/admin/curated/list"
        || path.starts_with("/api/admin/curated/items/")
        || path == "/api/admin/curated/actors"
        || path == "/api/admin/curated/import"
        || (path.starts_with("/api/admin/curated/scan/")
            || path.starts_with("/api/admin/curated/frame/"))
        || matches!(path, "/media" | "/raw" | "/hls.js" | "/api")
        || path == "/api/download"
        || path.starts_with("/api/download/")
        || (path.starts_with("/api/")
            && !["/api/library", "/api/admin", "/api/download"]
                .iter()
                .any(|p| path == *p || path.strip_prefix(p).is_some_and(|s| s.starts_with('/'))))
}
pub async fn authorize(state: &Shared, path: &str, method: &str, h: &HeaderMap) -> Result<V, u16> {
    let admin = path.starts_with("/api/admin/curated/");
    let app = state.clone();
    let cookie = header(h, "cookie").to_owned();
    let headers = h.clone();
    let path = path.to_owned();
    let method = method.to_owned();
    tokio::task::spawn_blocking(move || {
        let user = {
            let ctx = app.lock().map_err(|_| 500u16)?;
            if admin && !ctx.enabled() {
                return Err(401);
            }
            ctx.session(&cookie)
        };
        match user {
            Some(u) if admin && u["role"] != "admin" => Err(403),
            Some(u) => Ok(u),
            None if admin && curated_token::verify(&path, &method, &headers) => {
                Ok(json!({"role":"vision"}))
            }
            None => Err(401),
        }
    })
    .await
    .unwrap_or(Err(500))
}
pub async fn serve(
    state: Shared,
    user: V,
    uri: &axum::http::Uri,
    method: &str,
    h: &HeaderMap,
    body: &[u8],
) -> Response {
    let path = uri.path();
    if path == curated_token::ENDPOINT {
        let m = method.to_owned();
        return tokio::task::spawn_blocking(move || curated_token::change(&m))
            .await
            .unwrap_or(Err((500, "internal error")))
            .unwrap_or_else(|(status, _)| json(status, json!({})));
    }
    if path.starts_with("/api/admin/curated/scan/") || path.starts_with("/api/admin/curated/frame/")
    {
        if path.starts_with("/api/admin/curated/frame/") {
            return scan::preview(path, method)
                .await
                .unwrap_or_else(|(code, _)| json(code, json!({})));
        }
        return scan::handle(path, method, body)
            .await
            .unwrap_or_else(|(status, message)| json(status, json!({"error":message})));
    }
    if let Some(raw) = path.strip_prefix("/api/admin/curated/items/") {
        if raw.is_empty() || raw.contains("/") || method != "PATCH" {
            return json(404, json!({}));
        }
        if body.len() > 16384 {
            return json(413, json!({"error":"请求体过大"}));
        }
        let id = match percent_encoding::percent_decode_str(raw).decode_utf8() {
            Ok(id) => id.into_owned(),
            Err(_) => return json(400, json!({"error":"无效的编码"})),
        };
        let patch: V = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
        return tokio::task::spawn_blocking(move || {
            let file = super::curated_store::path()?;
            super::curated_admin::review_at(&file, &id, &patch)
        })
        .await
        .unwrap_or(Err((500, "internal error")))
        .map(|v| json(200, v))
        .unwrap_or_else(|(code, msg)| json(code, json!({"error":msg})));
    }
    if path == "/api/admin/curated/actors" {
        if method != "POST" {
            return json(404, json!({}));
        }
        if body.len() > 16384 {
            return json(413, json!({"error":"请求体过大"}));
        }
        let patch: V = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
        return tokio::task::spawn_blocking(move || {
            let file = super::curated_store::path()?;
            super::curated_admin::actor_at(&file, &patch)
        })
        .await
        .unwrap_or(Err((500, "internal error")))
        .map(|v| json(200, v))
        .unwrap_or_else(|(code, msg)| json(code, json!({"error":msg})));
    }
    if path == "/api/admin/curated/import" {
        if method != "POST" {
            return json(404, json!({}));
        }
        if body.len() > 8 * 1024 * 1024 {
            return json(413, json!({"error":"请求体过大"}));
        }
        let patch: V = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
        return tokio::task::spawn_blocking(move || {
            let file = super::curated_store::path()?;
            super::curated_admin::import_at(&file, &patch)
        })
        .await
        .unwrap_or(Err((500, "internal error")))
        .map(|v| json(200, v))
        .unwrap_or_else(|(code, msg)| json(code, json!({"error":msg})));
    }
    if path == "/api/admin/curated/list" {
        if method != "GET" {
            return json(405, json!({}));
        }
        let q = uri.query().unwrap_or("").to_owned();
        return tokio::task::spawn_blocking(move || scan::list(&q))
            .await
            .unwrap_or(Err((500, "internal error")))
            .unwrap_or_else(|(code, msg)| json(code, json!({"error":msg})));
    }
    let mut meter = Some(Meter {
        state: state.clone(),
        user: user.clone(),
    });
    let net = Transport::default();
    #[cfg(test)]
    let net = super::BROWSER_NET.get().cloned().unwrap_or(net);
    if path == "/api/download" || path.starts_with("/api/download/") {
        return downloads::handle(net, path, method, h, body, meter.take().unwrap())
            .await
            .unwrap_or_else(|(code, _)| json(code, json!({})));
    }
    let mut response = match dispatch(&net, uri, method, h, &mut meter).await {
        Ok(r) => r,
        Err((code, msg)) => json(code, json!({"error":msg})),
    };
    if let Some(meter) = meter {
        use axum::body::HttpBody;
        let down = if method == "HEAD" {
            0
        } else {
            response.body().size_hint().exact().unwrap_or_default()
        };
        let size = body.len() as u64;
        let _ = tokio::task::spawn_blocking(move || {
            meter
                .state
                .lock()
                .unwrap()
                .traffic
                .record(&meter.user, size, down)
        })
        .await;
    }
    if method == "HEAD" {
        *response.body_mut() = Body::empty()
    }
    if header(response.headers(), "x-frame-options").is_empty() {
        response
            .headers_mut()
            .insert("x-frame-options", "DENY".parse().unwrap());
    }
    let service = state.lock().unwrap();
    if service.enabled() && path.starts_with("/api/") {
        service.cookie(
            &mut response,
            Some(&user),
            first(h, "x-forwarded-proto").eq_ignore_ascii_case("https"),
        );
    }
    response
}
pub async fn dispatch(
    net: &Transport,
    uri: &axum::http::Uri,
    method: &str,
    h: &HeaderMap,
    meter: &mut Option<Meter>,
) -> ResultHttp {
    let q: Query = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let path = uri.path();
    let origin = address(h);
    if method == "OPTIONS" {
        return Ok(reply(204, "", "", Body::empty()));
    }
    if path == "/api/custom" || path.starts_with("/api/custom/") {
        return channels::handle(net, &candidates()?, path, &q, h, &origin, method, meter).await;
    }
    if !matches!(method, "GET" | "HEAD") {
        return Ok(json(405, json!({})));
    }
    let main = main_config();
    let raw = param(&q, "url", "");
    match path {
        "/raw" => proxy(net, &main, raw, "/raw", h, method == "HEAD", meter).await,
        "/media" => cover(net, &main, raw).await,
        "/hls.js" => {
            for target in config("HLS_CDN_URLS", "")
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Ok(js) = net.text(target, "", None).await
                    && !js.trim_start().starts_with('<')
                    && !js.is_empty()
                {
                    return Ok(reply(
                        200,
                        "application/javascript; charset=utf-8",
                        "public, max-age=604800",
                        js,
                    ));
                }
            }
            Err(UNCONFIGURED)
        }
        _ => {
            primary::api(
                net,
                &main,
                uri,
                h,
                &q,
                &origin,
                meter.as_ref().map(|m| &m.user),
            )
            .await
        }
    }
}
pub fn unpad(key: &[u8], iv: &[u8], bytes: &[u8]) -> Net<Vec<u8>> {
    use cbc::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
    macro_rules! decrypt {
        ($a:ty) => {
            cbc::Decryptor::<$a>::new_from_slices(key, iv)
                .map_err(|_| UNCONFIGURED)?
                .decrypt_padded_vec_mut::<Pkcs7>(bytes)
                .map_err(|_| BAD)
        };
    }
    match key.len() {
        16 => decrypt!(aes::Aes128),
        24 => decrypt!(aes::Aes192),
        32 => decrypt!(aes::Aes256),
        _ => Err(UNCONFIGURED),
    }
}
fn image_type(data: &[u8]) -> Option<&'static str> {
    match data {
        [255, 216, 255, ..] => Some("image/jpeg"),
        [137, 80, 78, 71, ..] => Some("image/png"),
        [71, 73, 70, 56, ..] => Some("image/gif"),
        [82, 73, 70, 70, _, _, _, _, 87, 69, 66, 80, ..] => Some("image/webp"),
        _ => None,
    }
}
pub(super) async fn cover(net: &Transport, cfg: &V, target: &str) -> ResultHttp {
    let mut copy = cfg.clone();
    if let Ok(site) = parse(string(&cfg["site"]))
        && let Some(host) = site.domain()
    {
        copy["allowedMediaHosts"]
            .as_array_mut()
            .ok_or(DENY)?
            .push(json!(host))
    }
    let policy = Policy::media(&copy)?;

    let r = net
        .fetch(
            &policy,
            target,
            reqwest::Method::GET,
            HeaderMap::new(),
            None,
        )
        .await?;
    require_success(&r)?;
    let mut data = bounded(r, 8 * 1024 * 1024).await?;
    if cfg["adapter"] == "yeguo" {
        data = fruit::image(cfg, target, data)?;
    } else if image_type(&data).is_none() {
        data = unpad(
            config("IMG_KEY", "").as_bytes(),
            config("IMG_IV", "").as_bytes(),
            &data,
        )?;
    }
    Ok(reply(
        200,
        image_type(&data).ok_or(BAD)?,
        "private, max-age=86400",
        data,
    ))
}

#[cfg(test)]
mod primary_hosts_tests {
    use super::*;

    #[test]
    fn legacy_defaults_are_scoped_and_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts");
        let file = path.to_str().unwrap();
        let policy = |value: &str| {
            Policy::media(&json!({"id":"main","allowedMediaHosts":primary_hosts(value,file)}))
        };
        assert!(policy("").is_err());
        std::fs::write(&path, "a.invalid, b.invalid\n").unwrap();
        let defaults = policy("").unwrap();
        let check = |p: &Policy, url: &str| parse(url).and_then(|u| p.check(&u));
        assert!(check(&defaults, "https://a.invalid/a.mp4").is_ok());
        assert!(check(&defaults, "https://cdn.b.invalid/a.m3u8").is_ok());
        for url in [
            "https://evila.invalid/",
            "https://a.invalid.evil.invalid/",
            "https://a.invalid:8080/",
            "http://127.0.0.1/",
            "http://10.0.0.1/",
            "http://169.254.169.254/",
            "http://[::1]/",
        ] {
            assert!(check(&defaults, url).is_err());
        }
        let override_only = policy("custom.invalid").unwrap();
        assert!(check(&override_only, "https://a.invalid/").is_err());
        assert!(check(&override_only, "https://custom.invalid/").is_ok());
        std::fs::write(&path, "  ").unwrap();
        assert!(policy("").is_err());
    }
}

#[test]
fn defaults_match_adapter_and_preserve_overrides() {
    let mut row =
        json!({"adapter":"sample","cryptVer":"current","allowedMediaHosts":["a.invalid"]});
    let mut extra = json!({"adapter":"other","cryptVer":"old","signKey":"sample","allowedMediaHosts":["b.invalid"],"site":"ignored"});
    apply_defaults(&mut row, &extra);
    assert!(row["signKey"].is_null());
    extra["adapter"] = json!("sample");
    apply_defaults(&mut row, &extra);
    assert_eq!(row["cryptVer"], "current");
    assert_eq!(row["signKey"], "sample");
    assert_eq!(row["allowedMediaHosts"], json!(["a.invalid", "b.invalid"]));
    assert!(row["site"].is_null());
    let mut missing = json!({"adapter":"sample"});
    apply_defaults(&mut missing, &extra);
    assert_eq!(missing["allowedMediaHosts"], json!(["b.invalid"]));
}
