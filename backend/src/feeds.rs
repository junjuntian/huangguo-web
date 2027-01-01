//! JSON adapters. Never send an item's hidden URL or request headers in a listing.
use super::*;
use channels::*;
use media::*;
use regex::Regex;
use reqwest::Method;
use std::collections::HashSet;
use std::sync::LazyLock;
use upstream::*;

fn render(tpl: &str, c: &V, a: &Action) -> String {
    let mut out = tpl.to_string();
    for (k, v) in [
        ("id", encoded(a.id)),
        ("ep", encoded(a.ep)),
        ("page", a.page.to_string()),
        ("size", a.size.to_string()),
        ("q", encoded(a.query)),
        ("category", encoded(a.category)),
        (
            "mediaBase",
            string(&c["mediaBase"]).trim_end_matches('/').to_owned(),
        ),
        ("site", string(&c["site"]).trim_end_matches('/').to_owned()),
    ] {
        out = out.replace(&format!("{{{k}}}"), &v)
    }
    out
}
async fn get(net: &Transport, c: &V, target: &str) -> Net<V> {
    let mut policy = Policy::api(target)?;
    policy.referer = string(&c["referer"]).into();
    if let Some(ua) = c["userAgent"].as_str() {
        policy.ua = ua.to_owned()
    }
    let mut hdr = HeaderMap::new();
    if c["adapter"] == "maccms-api" {
        hdr.insert("accept", "application/json".parse().unwrap());
    }
    for (field, v) in c["headers"].as_object().into_iter().flatten() {
        let k = field.to_ascii_lowercase();
        if matches!(
            k.as_str(),
            "host"
                | "connection"
                | "upgrade"
                | "transfer-encoding"
                | "content-length"
                | "proxy-authorization"
                | "range"
                | "accept-encoding"
        ) {
            return Err(DENY);
        }
        hdr.insert(
            k.parse::<axum::http::HeaderName>()
                .map_err(|_| UNCONFIGURED)?,
            string(v).parse().map_err(|_| UNCONFIGURED)?,
        );
    }
    let r = net.fetch(&policy, target, Method::GET, hdr, None).await?;
    require_success(&r)?;
    serde_json::from_slice(&bounded(r, 16 * 1024 * 1024).await?).map_err(|_| BAD)
}
fn normalize(v: &V, c: &V, static_feed: bool) -> Option<V> {
    let get = |k: &str, default: &str| {
        let path = c["mapping"][k].as_str().unwrap_or(default);
        text(value(v, path))
    };
    let (id, title) = if v.is_array() {
        (text(&v[0]), text(&v[1]))
    } else {
        (get("idField", "id"), get("titleField", "title"))
    };
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let mut item = metadata(&id, &title, "");
    if v.is_array() {
        for (i, k) in ["author", "tags", "duration", "description"]
            .iter()
            .enumerate()
        {
            if !v[i + 2].is_null() {
                item[*k] = v[i + 2].clone()
            }
        }
    } else {
        for (k, field) in [
            ("author", "authorField"),
            ("cover", "coverField"),
            ("description", "descField"),
            ("playUrl", "playUrlField"),
            ("category", "categoryField"),
            ("duration", "durationField"),
        ] {
            item[k] = json!(get(field, k))
        }
        let tags = value(v, c["mapping"]["tagsField"].as_str().unwrap_or("tags"));
        item["tags"] = json!(tags.as_array().cloned().unwrap_or_default());
        if static_feed {
            for (k, aliases) in [
                ("title", &["name"][..]),
                ("cover", &["pic"]),
                ("author", &["creator"]),
                ("playUrl", &["url", "stream"]),
                ("description", &["desc"]),
            ] {
                if item[k] == ""
                    && let Some(s) = aliases.iter().find_map(|key| v[*key].as_str())
                {
                    item[k] = json!(s)
                }
            }
        }
    }
    if static_feed {
        let a = Action {
            kind: "",
            id: &id,
            ep: "1",
            query: "",
            category: "all",
            page: 1,
            size: 36,
            source: "",
        };
        for (k, template, default) in [
            ("cover", "coverTemplate", "{mediaBase}/{id}/cover.jpg"),
            ("playUrl", "playTemplate", "{mediaBase}/{id}/index.m3u8"),
        ] {
            if string(&item[k]).is_empty() {
                item[k] = json!(render(c[template].as_str().unwrap_or(default), c, &a))
            }
        }
    }
    let stamp = text(&item["duration"]);
    let seconds = stamp
        .split(':')
        .try_fold(0u64, |t, s| t.checked_mul(60)?.checked_add(s.parse().ok()?))
        .unwrap_or(0);
    item["durationSec"] = json!(num(&v["durationSec"], seconds));
    if v.is_array() && v[4].is_number() && seconds > 0 {
        item["duration"] = json!(format!("{}:{:02}", seconds / 60, seconds % 60));
    }
    if let Some(eps) = v["episodes"].as_array() {
        item["episodes"] = json!(eps)
    }
    Some(item)
}
fn allowed(c: &V, v: &V, a: &Action) -> bool {
    if blocked(v, c) {
        return false;
    }
    if !a.query.trim().is_empty() {
        return matches(v, a.query);
    }
    a.category == "all"
        || ["author", "category"]
            .iter()
            .any(|k| norm(string(&v[k])) == norm(a.category))
        || v["tags"]
            .as_array()
            .is_some_and(|tags| tags.iter().any(|t| norm(string(t)) == norm(a.category)))
}
fn sanitize(item: &mut V) {
    if let Some(o) = item.as_object_mut() {
        for key in ["playUrl", "category"] {
            o.remove(key);
        }
    }
    if let Some(eps) = item["episodes"].as_array_mut() {
        for entry in eps {
            if let Some(o) = entry.as_object_mut() {
                o.remove("url");
            }
        }
    }
}
fn single(c: &V, mut row: V, a: &Action) -> Net<V> {
    if blocked(&row, c) {
        return Err(MISSING);
    }
    if a.kind == "play" {
        let link = row["episodes"]
            .as_array()
            .and_then(|eps| eps.iter().find(|x| text(&x["ep"]) == a.ep))
            .and_then(|e| e["url"].as_str())
            .unwrap_or(string(&row["playUrl"]));
        if link.is_empty() {
            return Err(MISSING);
        }
        return Ok(source(c, link));
    }
    sanitize(&mut row);
    if !row["episodes"].is_array() {
        row["episodes"] = json!([title_ep("1")]);
        row["episodes"][0]["duration"] = row["durationSec"].clone()
    }
    row["related"] = json!([]);
    Ok(row)
}
async fn index(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    let raw = if c["inlineItems"].is_array() {
        c["inlineItems"].clone()
    } else {
        get(net, c, string(&c["indexUrl"])).await?
    };
    let mut seen = HashSet::new();
    let mut rows: Vec<_> = raw
        .as_array()
        .or_else(|| raw["items"].as_array())
        .ok_or(BAD)?
        .iter()
        .filter_map(|v| normalize(v, c, true))
        .filter(|r| !blocked(r, c) && seen.insert(text(&r["id"])))
        .collect();
    if a.kind == "categories" {
        if c["categories"].is_array() {
            return Ok(categories(c));
        }
        let mut tags = HashMap::<String, u32>::new();
        for r in &rows {
            for t in r["tags"].as_array().into_iter().flatten() {
                *tags.entry(text(t)).or_default() += 1
            }
        }
        let mut cats: Vec<_> = tags.into_iter().collect();
        cats.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let mut out = categories(c);
        for (id, n) in cats.into_iter().take(60) {
            out.as_array_mut()
                .unwrap()
                .push(json!({"id":id,"name":id,"count":n}))
        }
        return Ok(out);
    }
    if a.kind == "list" {
        rows.retain(|v| allowed(c, v, a));
        for r in &mut rows {
            sanitize(r)
        }
        return Ok(slice(rows, a));
    }
    let match_row = rows.iter().find(|e| e["id"] == a.id).ok_or(MISSING)?;
    let mut found = single(c, match_row.clone(), a)?;
    if a.kind == "detail" {
        let mut related = Vec::new();
        for mut row in rows.into_iter().filter(|r| r["id"] != a.id).take(8) {
            sanitize(&mut row);
            related.push(row)
        }
        found["related"] = json!(related)
    }
    Ok(found)
}
type Memo = HashMap<([u8; 32], String), (std::time::Instant, V)>;
static RECENT: LazyLock<Mutex<Memo>> = LazyLock::new(Mutex::default);
async fn paged(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    if a.kind == "categories" {
        return Ok(categories(c));
    }
    let map = &c["mapping"];
    let hash: [u8; 32] = Sha256::digest(c.to_string()).into();
    let (name, key, default) = match a.kind {
        "list" if !a.query.is_empty() && c["searchUrlTemplate"].is_string() => {
            ("searchUrlTemplate", "itemsPath", "items")
        }
        "list" => ("listUrlTemplate", "itemsPath", "items"),
        "play" if c["playUrlTemplate"].is_string() => {
            ("playUrlTemplate", "playUrlField", "playUrl")
        }
        _ => ("detailUrlTemplate", "detailPath", "data"),
    };
    if !c[name].is_string() {
        let guard = RECENT.lock().unwrap();
        let (at, v) = guard.get(&(hash, a.id.into())).ok_or(MISSING)?;
        if at.elapsed().as_secs() > num(&c["cacheTtlSec"], 120) {
            return Err(MISSING);
        }
        return single(c, v.clone(), a);
    }
    let target = render(string(&c[name]), c, a);
    let data = get(net, c, &target).await?;
    let read = |k: &str, d: &str| value(&data, map[k].as_str().unwrap_or(d));
    let raw = read(key, default);
    if name == "playUrlTemplate" {
        let url = raw
            .as_str()
            .or(data["url"].as_str())
            .or(data["data"]["url"].as_str())
            .ok_or(MISSING)?;
        return Ok(source(c, url));
    }
    if a.kind != "list" {
        return single(
            c,
            normalize(if raw.is_null() { &data } else { raw }, c, false).ok_or(MISSING)?,
            a,
        );
    }
    let rows = raw.as_array().or_else(|| data.as_array()).ok_or(BAD)?;
    let mut items = Vec::new();
    let mut memo = RECENT.lock().unwrap();
    for raw in rows {
        if let Some(mut row) = normalize(raw, c, false)
            && !blocked(&row, c)
        {
            if memo.len() >= 1024 {
                memo.clear()
            }
            memo.insert(
                (hash, text(&row["id"])),
                (std::time::Instant::now(), row.clone()),
            );
            sanitize(&mut row);
            items.push(row)
        }
    }
    let total = num(read("totalPath", "total"), items.len() as u64);
    let count = num(
        read("pagesPath", "pagecount"),
        total.div_ceil(a.size).max(1),
    );
    Ok(listing(items, a.page, a.size, total, count))
}
fn episodes(row: &V) -> Vec<V> {
    let names = string(&row["vod_play_from"])
        .split("$$$")
        .collect::<Vec<_>>();
    let tracks = string(&row["vod_play_url"])
        .split("$$$")
        .collect::<Vec<_>>();
    let m3u8 = names.iter().any(|n| n.to_lowercase().contains("m3u8"));
    let mut eps = vec![];
    for (index, track) in tracks.iter().enumerate() {
        let name = names.get(index).copied().unwrap_or_default();
        if m3u8 && !name.to_lowercase().contains("m3u8") {
            continue;
        }
        for s in track.split('#') {
            let s = s.trim();
            let (label, url) = if s
                .get(..8)
                .is_some_and(|v| v.eq_ignore_ascii_case("https://"))
                || s.get(..7)
                    .is_some_and(|v| v.eq_ignore_ascii_case("http://"))
            {
                ("正片", s)
            } else {
                s.split_once('$').unwrap_or(("正片", s))
            };
            if parse_media(url.trim()).is_err() {
                continue;
            }
            let title = if tracks.len() > 1 {
                format!("{name} · {label}")
            } else {
                label.into()
            };
            eps.push(json!({"ep":(eps.len()+1).to_string(),"title":title,"url":url.trim()}))
        }
    }
    eps
}
async fn cms(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    let mut url = parse(string(&c["apiUrl"]))?;
    if a.kind == "categories" && c["categories"].is_array() {
        return Ok(categories(c));
    }
    if a.kind != "categories" {
        let mut args = url.query_pairs_mut();
        args.append_pair("ac", "detail");
        if a.kind == "list" {
            args.append_pair("pg", &a.page.to_string());
            if !a.query.is_empty() {
                args.append_pair("wd", a.query);
            } else if a.category != "all" {
                args.append_pair("t", a.category);
            } else if !c["defaultCategory"].is_null() {
                args.append_pair("t", &text(&c["defaultCategory"]));
            }
        } else {
            args.append_pair("ids", segment(a.id)?);
        }
    }
    static CMS_ROWS: LazyLock<Mutex<Memo>> = LazyLock::new(Mutex::default);
    let stamp: [u8; 32] = Sha256::digest(c.to_string()).into();
    let cache = c["cacheRows"] == true;
    let cached = if cache && !matches!(a.kind, "list" | "categories") {
        let guard = CMS_ROWS.lock().unwrap();
        guard
            .get(&(stamp, a.id.to_owned()))
            .filter(|(at, _)| at.elapsed().as_secs() < 90)
            .map(|(_, v)| json!({"list":[v]}))
    } else {
        None
    };
    let data = match cached {
        Some(data) => data,
        None => get(net, c, url.as_str()).await?,
    };
    if a.kind == "categories" {
        let mut entries = vec![json!({"id":"all","name":"全部"})];
        for t in data["class"].as_array().into_iter().flatten() {
            entries.push(json!({"id":text(&t["type_id"]),"name":t["type_name"]}))
        }
        return Ok(json!(entries));
    }
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[^>]+>").unwrap());
    let rows = data["list"].as_array().ok_or(BAD)?;
    let mut items = vec![];
    for row in rows {
        let mut v = metadata(
            &text(&row["vod_id"]),
            string(&row["vod_name"]),
            string(&row["vod_pic"]),
        );
        v["tags"] = json!(
            row["vod_tag"]
                .as_str()
                .unwrap_or(string(&row["type_name"]))
                .split([',', '，'])
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
        );
        v["duration"] = json!(string(&row["vod_duration"]));
        v["author"] = json!(string(&row["vod_actor"]));
        v["description"] = json!(
            TAG.replace_all(
                row["vod_blurb"]
                    .as_str()
                    .unwrap_or(string(&row["vod_content"])),
                ""
            )
        );
        if blocked(&v, c) {
            continue;
        }
        if a.kind != "list" {
            if v["id"] != a.id {
                continue;
            }
            v["episodes"] = json!(episodes(row));
            if a.kind == "play"
                && !v["episodes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["ep"] == a.ep)
            {
                return Err(MISSING);
            }
            return single(c, v, a);
        }
        if cache {
            let mut rows = CMS_ROWS.lock().unwrap();
            if rows.len() >= 800 {
                rows.clear();
            }
            rows.insert(
                (stamp, text(&v["id"])),
                (std::time::Instant::now(), row.clone()),
            );
        }
        items.push(v)
    }
    if a.kind != "list" {
        return Err(MISSING);
    }
    let page = num(&data["page"], a.page);
    let size = num(&data["limit"], (rows.len() as u64).max(1));
    let short = (rows.len() as u64) < size;
    let total = if short {
        (page - 1)
            .saturating_mul(size)
            .saturating_add(rows.len() as u64)
    } else {
        num(&data["total"], rows.len() as u64)
    };
    Ok(listing(
        items,
        page,
        size,
        total,
        if short {
            page
        } else {
            num(&data["pagecount"], 1)
        },
    ))
}
pub async fn run(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    match string(&c["adapter"]) {
        "static-json" => index(net, c, a).await,
        "paginated-api" => paged(net, c, a).await,
        "maccms-api" => cms(net, c, a).await,
        _ => Err(UNCONFIGURED),
    }
}

#[test]
fn cms_keeps_signed_urls_and_prefers_hls_tracks() {
    let row = json!({"vod_play_from":"player$$$hls-m3u8","vod_play_url":"other$https://ignored.invalid/embed$$$https://edge.invalid:8443/x.m3u8?q=a$b#second$https://cdn.invalid/y.m3u8"});
    let eps = episodes(&row);
    assert_eq!(eps.len(), 2);
    assert_eq!(eps[0]["url"], "https://edge.invalid:8443/x.m3u8?q=a$b");
    assert_eq!(eps[1]["ep"], "2");
}
