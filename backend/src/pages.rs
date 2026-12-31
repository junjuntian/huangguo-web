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
fn cards(html: &str, base: &str, short: bool, c: &V) -> Vec<V> {
    static CARD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)<a\s[^>]*>.*?</a>"#).unwrap());
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)href=["'][^"']*/(dramas|video)/([a-z0-9_-]+)(/|\.html)["']"#).unwrap()
    });
    static IMG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)<img\s[^>]*?(?:data-src|src)=["']([^"']+)"#).unwrap());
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
        let cover = IMG
            .captures(block)
            .and_then(|c| absolute(base, &c[1]).ok())
            .unwrap_or_default();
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
    let mut row = metadata(id, if title.is_empty() { id } else { title }, "");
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
        "play" => Err((501, "该播放适配器尚未完成审核")),
        _ => Err(MISSING),
    }
}
