//! Pages are parsed as inert text. No script evaluation or challenge emulation.
use super::*;
use channels::*;
use media::*;
use regex::Regex;
use reqwest::Method;
use std::sync::LazyLock;
use std::time::Instant;
use upstream::*;
struct Session {
    expires: Instant,
    cookie: String,
}
static SESSIONS: LazyLock<Mutex<HashMap<[u8; 32], Session>>> = LazyLock::new(Mutex::default);

fn key(c: &V, target: &url::Url) -> Net<[u8; 32]> {
    let root = parse(string(&c["site"]))?;
    if root.origin() != target.origin() {
        return Err(DENY);
    }
    let resource = target
        .path()
        .strip_prefix("/media/")
        .and_then(|p| p.split('/').next())
        .ok_or(DENY)?;
    segment(resource)?;
    Ok(Sha256::digest(format!("{c}\n{resource}")).into())
}
pub fn session_header(c: &V, url: &url::Url) -> Option<axum::http::HeaderValue> {
    if c["adapter"] != "youzi" {
        return None;
    }
    let guard = SESSIONS.lock().ok()?;
    let active = guard.get(&key(c, url).ok()?)?;
    if active.expires <= Instant::now() {
        return None;
    }
    let mut h = active.cookie.parse::<axum::http::HeaderValue>().ok()?;
    h.set_sensitive(true);
    Some(h)
}
fn cookies(r: &reqwest::Response) -> String {
    r.headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|h| h.to_str().ok()?.split(';').next())
        .filter(|x| x.contains('='))
        .collect::<Vec<_>>()
        .join("; ")
}
async fn session_play(net: &Transport, c: &V, base: &str, path: &str, html: &str) -> Net<V> {
    let id = Regex::new(r#"data-video=["']([a-zA-Z0-9-]{8,})["']"#)
        .unwrap()
        .captures(html)
        .ok_or(MISSING)?;
    let mut policy = Policy::api(base)?;
    policy.referer = format!("{base}{path}");
    let mut headers = HeaderMap::new();
    headers.insert("origin", base.parse().map_err(|_| BAD)?);
    let payload = || {
        Some(Payload {
            content_type: "application/json",
            bytes: b"{}".to_vec(),
        })
    };
    let open = net
        .fetch(
            &policy,
            &format!("{base}/api/account/bootstrap"),
            Method::POST,
            headers.clone(),
            payload(),
        )
        .await?;
    require_success(&open)?;
    let account = cookies(&open);
    if account.is_empty() {
        return Err(DENY);
    }
    let mut cookie = account
        .parse::<axum::http::HeaderValue>()
        .map_err(|_| BAD)?;
    cookie.set_sensitive(true);
    headers.insert("cookie", cookie);
    let play = net
        .fetch(
            &policy,
            &format!("{base}/api/playback/{}?mode=native", &id[1]),
            Method::POST,
            headers,
            payload(),
        )
        .await?;
    require_success(&play)?;
    let auth = format!("{account}; {}", cookies(&play));
    let parsed: V = serde_json::from_slice(&bounded(play, 1024 * 1024).await?).map_err(|_| BAD)?;
    let stream = absolute(base, string(&parsed["url"]))?;
    let u = parse(&stream)?;
    let scope = key(c, &u)?;
    let mut records = SESSIONS.lock().unwrap();
    let now = Instant::now();
    records.retain(|_, v| v.expires > now);
    if records.len() >= 512 {
        records.clear()
    }
    records.insert(
        scope,
        Session {
            expires: now + std::time::Duration::from_secs(890),
            cookie: auth,
        },
    );
    Ok(json!({"url":stream,"preferProxy":true}))
}
fn group(re: &str, input: &str) -> String {
    Regex::new(re)
        .unwrap()
        .captures(input)
        .and_then(|m| m.get(1))
        .map(|m| m.as_str().replace("&amp;", "&").trim().to_owned())
        .unwrap_or_default()
}
fn card_image(block: &str, base: &str) -> String {
    static IMAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<img\b[^>]*>").unwrap());
    static URL_ATTR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)\s(data-src|data-original|src)\s*=\s*["']([^"']+)["']"#).unwrap()
    });
    for img in IMAGE.find_iter(block) {
        let mut choices = [None, None, None];
        for cap in URL_ATTR.captures_iter(img.as_str()) {
            let raw = cap[2].trim().replace("&amp;", "&");
            if raw.is_empty() || raw.to_ascii_lowercase().starts_with("data:") {
                continue;
            }
            let index = match cap[1].to_ascii_lowercase().as_str() {
                "data-src" => 0,
                "data-original" => 1,
                _ => 2,
            };
            choices[index] = absolute(base, &raw).ok();
        }
        if let Some(link) = choices.into_iter().flatten().next() {
            return link;
        }
    }
    String::new()
}
fn detail_image(html: &str, base: &str) -> String {
    let attr =
        |tag: &str, name: &str| group(&format!(r#"(?i)\b{}\s*=\s*["']([^"']+)["']"#, name), tag);
    for m in Regex::new(r"(?is)<meta\b[^>]*>").unwrap().find_iter(html) {
        let tag = m.as_str();
        let name = attr(tag, "property");
        let name = if name.is_empty() {
            attr(tag, "name")
        } else {
            name
        };
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "og:image" | "twitter:image" | "twitter:image:src"
        ) && !attr(tag, "content").is_empty()
            && let Ok(url) = absolute(base, &attr(tag, "content"))
        {
            return url;
        }
    }
    for m in Regex::new(r"(?is)<img\b[^>]*>").unwrap().find_iter(html) {
        if attr(m.as_str(), "class")
            .split_whitespace()
            .any(|x| matches!(x, "series-poster-image" | "drama-poster-image"))
        {
            let url = card_image(m.as_str(), base);
            if !url.is_empty() {
                return url;
            }
        }
    }
    for m in Regex::new(r"(?is)<video\b[^>]*>").unwrap().find_iter(html) {
        let raw = attr(m.as_str(), "poster");
        if !raw.is_empty()
            && let Ok(url) = absolute(base, &raw)
        {
            return url;
        }
    }
    String::new()
}
#[test]
fn detail_cover_uses_metadata_then_series_poster() {
    let base = "https://site.invalid/";
    assert_eq!(
        detail_image(
            r#"<meta property="og:image:width" content="1200"><meta content="/poster.jpg?a=1&amp;b=2" property="og:image">"#,
            base
        ),
        "https://site.invalid/poster.jpg?a=1&b=2"
    );
    assert_eq!(
        detail_image(
            r#"<img src="/logo.png"><img class="series-poster-image" src="/series.webp">"#,
            base
        ),
        "https://site.invalid/series.webp"
    );
    assert_eq!(
        detail_image(
            r#"<meta property="og:image" content="http://127.0.0.1/x"><video poster="/fallback.jpg">"#,
            base
        ),
        "https://site.invalid/fallback.jpg"
    );
    assert_eq!(detail_image("<img src='/logo.png'>", base), "");
}
#[test]
fn lazy_image_before_placeholder() {
    let base = "https://site.invalid/";
    assert_eq!(
        card_image(
            r#"<img src="data:image/gif;base64,AA" data-src="/real.jpg?a=1&amp;b=2">"#,
            base
        ),
        "https://site.invalid/real.jpg?a=1&b=2"
    );
    assert_eq!(
        card_image("<img src='/small' data-original='/big'>", base),
        "https://site.invalid/big"
    );
    assert_eq!(
        card_image("<img data-src='data:,' src='/plain'>", base),
        "https://site.invalid/plain"
    );
    assert_eq!(card_image("<img src='data:,'>", base), "");
}
fn cards(html: &str, base: &str, short: bool, c: &V) -> Vec<V> {
    static CARD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)<a\s[^>]*>.*?</a>"#).unwrap());
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)href=["'][^"']*/(dramas|video)/([a-z0-9_-]+)(/|\.html)["']"#).unwrap()
    });
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)(?:drama-card-title|video-title)[^>]*title=["']([^"']+)"#).unwrap()
    });
    let mut seen = std::collections::HashSet::new();
    let mut rows = vec![];
    for e in CARD.find_iter(html) {
        let block = e.as_str();
        let Some(m) = LINK.captures(block) else {
            continue;
        };
        if short != (&m[1] == "dramas") {
            continue;
        }
        let id = &m[2];
        if !seen.insert(id.to_owned()) {
            continue;
        }
        let title = TITLE
            .captures(block)
            .map(|c| c[1].to_string())
            .unwrap_or_else(|| group(r#"(?i)title=["']([^"']+)"#, block));
        let cover = card_image(block, base);
        if title.is_empty() {
            continue;
        }
        let row = metadata(id, &title, &cover);
        if !blocked(&row, c) {
            rows.push(row)
        }
    }
    rows
}
async fn detail(net: &Transport, base: &str, c: &V, id: &str, short: bool) -> Net<V> {
    segment(id)?;
    let path = if short {
        format!("/dramas/{id}/")
    } else {
        format!("/video/{id}.html")
    };
    let html = net
        .text(&format!("{base}{path}"), &format!("{base}/"), None)
        .await?;
    let title = group(r"(?is)<(?:h1|title)[^>]*>([^<]+)", &html);
    let title = title.split('｜').next().unwrap_or(id).trim();
    let mut row = metadata(
        id,
        if title.is_empty() { id } else { title },
        &detail_image(&html, base),
    );
    if blocked(&row, c) {
        return Err(MISSING);
    }
    let mut eps = vec![];
    if short {
        let mut seen = std::collections::HashSet::new();
        for m in Regex::new(r#"href=["']([^"']+/episode-(\d+)/)["']"#)
            .unwrap()
            .captures_iter(&html)
        {
            let url = parse(&absolute(base, &m[1])?)?;
            if url.origin() != parse(base)?.origin()
                || !url.path().starts_with(&path)
                || !seen.insert(url.path().to_owned())
            {
                continue;
            }
            let season = group(r"season-(\d+)", url.path());
            eps.push(json!({"ep":(eps.len()+1).to_string(),"title":format!("{season}季 · 第{}集",&m[2]),"path":url.path()}))
        }
    } else {
        eps.push(title_ep("1"))
    }
    row["episodes"] = json!(eps);
    row["related"] = json!([]);
    Ok(row)
}
pub async fn run(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    let root = if c["site"].is_string() {
        string(&c["site"])
    } else {
        string(&c["siteUrl"])
    };
    let base = parse(root)?.origin().ascii_serialization();
    let short = c["adapter"] == "youzi";
    match a.kind {
        "categories" if short => Ok(json!([{"id":"all","name":"短剧"}])),
        "categories" if c["categories"].is_array() => Ok(categories(c)),
        "categories" => {
            let html = net.text(&format!("{base}/"), "", None).await?;
            let mut result = categories(c);
            for m in Regex::new(r#"(?i)href=["']/([a-z0-9_-]+)/["'][^>]*>([^<]{1,30})</a>"#)
                .unwrap()
                .captures_iter(&html)
            {
                if !blocked(&json!({"title":&m[2]}), c) {
                    result
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"id":&m[1],"name":&m[2]}))
                }
            }
            Ok(result)
        }
        "list" => {
            let page = a.page;
            let path = if short {
                if !a.query.is_empty() {
                    format!(
                        "/search/?q={}{}",
                        encoded(a.query),
                        if page > 1 {
                            format!("&page={page}")
                        } else {
                            String::new()
                        }
                    )
                } else if page > 1 {
                    format!("/dramas/page/{page}/")
                } else {
                    "/dramas/".into()
                }
            } else {
                let section = if !a.query.is_empty() {
                    format!("search/{}", encoded(a.query))
                } else if a.category == "all" {
                    "latest".to_string()
                } else {
                    segment(a.category)?.to_owned()
                };
                format!(
                    "/{section}/{}",
                    if page > 1 {
                        format!("{page}.html")
                    } else {
                        String::new()
                    }
                )
            };
            let html = net
                .text(&format!("{base}{path}"), &format!("{base}/"), None)
                .await?;
            let out = cards(&html, &base, short, c);
            let pages = Regex::new(r#"(?:/page/|[?&]page=|/)(\d+)(?:\.html|/|")"#)
                .unwrap()
                .captures_iter(&html)
                .filter_map(|m| m[1].parse::<u64>().ok())
                .max()
                .unwrap_or(page)
                .max(page);
            let count = out.len() as u64;
            Ok(listing(
                out,
                page,
                if short { count } else { a.size },
                count,
                pages,
            ))
        }
        "detail" => detail(net, &base, c, a.id, short).await,
        "play" if short => {
            let data = detail(net, &base, c, a.id, true).await?;
            let row = data["episodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["ep"] == a.ep)
                .ok_or(MISSING)?;
            let path = string(&row["path"]);
            let html = net
                .text(&format!("{base}{path}"), base.as_str(), None)
                .await?;
            session_play(net, c, &base, path, &html).await
        }
        "play" => {
            segment(a.id)?;
            let html = net
                .text(
                    &format!("{base}/video/{}.html", a.id),
                    &format!("{base}/"),
                    None,
                )
                .await?;
            authorized_stream(c, &html)
        }
        _ => Err(MISSING),
    }
}

fn unpack(value: &str, width: usize, embed: bool) -> Net<V> {
    use md5::{Digest, Md5};
    if !value.is_ascii() || value.len() <= width {
        return Err(BAD);
    }
    let (data, tail) = value.split_at(value.len() - width);
    let key = if embed {
        hex::encode(Md5::digest(tail.as_bytes()))[8..24]
            .chars()
            .rev()
            .collect::<String>()
    } else {
        tail.to_owned()
    };
    let mut bytes = hex::decode(data).map_err(|_| BAD)?;
    for (b, k) in bytes.iter_mut().zip(key.bytes().cycle()) {
        *b ^= k
    }
    serde_json::from_slice(&bytes).map_err(|_| BAD)
}

fn authorized_stream(cfg: &V, html: &str) -> Net<V> {
    let params = group(r#"var\s+__PAGE__PARAMS__\s*=\s*"([^"]+)""#, html);
    let loader = unpack(&params, 32, false)?;
    let token = string(&loader["player"]["embedUrl"])
        .split_once("?token=")
        .ok_or(BAD)?
        .1
        .split('&')
        .next()
        .ok_or(BAD)?;
    let data = unpack(token, 10, true)?;
    let stream = string(&data["stream"]).trim();
    let target = parse_media(stream)?;
    Policy::media(cfg)?.check(&target)?;
    Ok(json!({"url":stream,"preferProxy":false}))
}

#[cfg(test)]
#[tokio::test]
async fn decoded_streams_use_public_media_policy() {
    use md5::{Digest, Md5};
    fn pack(v: V, suffix: &str, key: &str) -> String {
        let encoded: Vec<_> = v
            .to_string()
            .bytes()
            .zip(key.bytes().cycle())
            .map(|(b, k)| b ^ k)
            .collect();
        format!("{}{suffix}", hex::encode(encoded))
    }
    let mut cfg = json!({"adapter":"hkdoll","id":"fixture","allowedMediaHosts":["static.invalid"]});
    let url = "https://granted.invalid/granted.mp4";
    let tail = "0123456789";
    let key = hex::encode(Md5::digest(tail.as_bytes()))[8..24]
        .chars()
        .rev()
        .collect::<String>();
    let token = pack(json!({"stream":url}), tail, &key);
    let pad = "x".repeat(32);
    let params = pack(
        json!({"player":{"embedUrl":format!("/?token={token}")}}),
        &pad,
        &pad,
    );
    let page = format!("var __PAGE__PARAMS__ = \"{params}\"");
    cfg["site"] = json!("https://site.invalid");
    let mut stub = cfg.clone();
    stub["offlinePage"] = json!(page);
    let upstream = network_tests::fixture(&stub, Arc::default()).await;
    let a = Action {
        kind: "play",
        category: "all",
        query: "",
        page: 1,
        size: 1,
        id: "12",
        ep: "1",
        source: "",
    };
    let target = parse(url).unwrap();
    assert!(Policy::media(&cfg).unwrap().check(&target).is_ok());
    assert_eq!(
        run(&upstream, &cfg, &a).await.unwrap()["preferProxy"],
        false
    );
    let p = Policy::media(&cfg).unwrap();
    p.check(&target).unwrap();
    assert!(
        p.check(&parse("http://granted.invalid/test").unwrap())
            .is_ok()
    );
    assert!(
        p.check(&parse("https://unused.granted.invalid/test").unwrap())
            .is_ok()
    );
    let headers = HeaderMap::new();
    let direct = upstream
        .fetch(&p, url, Method::GET, headers.clone(), None)
        .await
        .unwrap();
    assert_eq!(direct.status(), 200);
    for (path, want) in [("granted-next", 200), ("other-hop", 200), ("loop", 502)] {
        let result = proxy(
            &upstream,
            &cfg,
            &format!("https://granted.invalid/{path}"),
            "/proxy",
            &headers,
            false,
            &mut None,
        )
        .await;
        assert_eq!(
            result
                .map(|r| r.status().as_u16())
                .unwrap_or_else(|(code, _)| code),
            want
        );
    }
    assert!(
        p.check(&parse("https://other.invalid/media").unwrap())
            .is_ok()
    );
    assert!(authorized_stream(&cfg, "").is_err());
    cfg["id"] = json!("unrelated");
    assert!(Policy::media(&cfg).unwrap().check(&target).is_ok());
}
