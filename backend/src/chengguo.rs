//! Only administrator-supplied settings. No embedded site, secret or CDN fallback.
use super::*;
use aes::cipher::{BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
use base64::{Engine, engine::general_purpose::STANDARD};
use md5::{Digest as OldDigest, Md5};
use media::*;
use reqwest::Method;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use upstream::*;
type Cache = HashMap<[u8; 32], (Instant, V)>;
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);

fn field<'a>(cfg: &'a V, k: &str) -> Net<&'a str> {
    cfg[k]
        .as_str()
        .filter(|x| !x.is_empty())
        .ok_or(UNCONFIGURED)
}
pub(super) fn request(cfg: &V, play: bool, stamp: i64) -> Net<Payload> {
    if play {
        return Ok(Payload {
            content_type: "application/json",
            bytes: b"{}".to_vec(),
        });
    }
    let key = field(cfg, "cryptKey")?.as_bytes();
    let iv = field(cfg, "cryptIv")?.as_bytes();
    let version = field(cfg, "cryptVer")?;
    let raw = cbc::Encryptor::<aes::Aes128>::new_from_slices(key, iv)
        .map_err(|_| UNCONFIGURED)?
        .encrypt_padded_vec_mut::<Pkcs7>(b"{}");
    let data = STANDARD.encode(raw);
    let material = format!(
        "client=ios&data={data}&timestamp={stamp}{}",
        field(cfg, "signKey")?
    );
    let digest = hex::encode(Sha256::digest(material));
    let signature = hex::encode(<Md5 as OldDigest>::digest(digest));
    let form = format!(
        "_ver={}&client=ios&data={}&sign={signature}&timestamp={stamp}",
        encoded(version),
        encoded(&data)
    );
    Ok(Payload {
        content_type: "application/x-www-form-urlencoded",
        bytes: form.into_bytes(),
    })
}
async fn call(net: &Transport, c: &V, path: &str, play: bool) -> Net<V> {
    let api = field(c, "apiUrl")?.trim_end_matches('/');
    let mut p = Policy::api(api)?;
    let site = field(c, "siteUrl")?.trim_end_matches('/');
    let origin = parse(site)?.origin().ascii_serialization();
    let site = origin.as_str();
    if p.base.scheme() != "https" && !cfg!(test) {
        return Err(DENY);
    }
    p.referer = format!("{site}/");
    p.ua = c["userAgent"].as_str().unwrap_or(&p.ua).into();
    let url = format!("{api}/api/v1/{path}");
    let cache_key: [u8; 32] = Sha256::digest(format!("{c}\n{url}")).into();
    if !play
        && let Some((until, v)) = CACHE.lock().unwrap().get(&cache_key)
        && *until > Instant::now()
    {
        return Ok(v.clone());
    }
    p.referer = format!("{site}/");
    let mut headers = HeaderMap::new();
    headers.insert("origin", site.parse().map_err(|_| UNCONFIGURED)?);
    headers.insert("accept", "application/json".parse().unwrap());
    let payload = request(c, play, Utc::now().timestamp())?;
    let r = net
        .fetch(&p, &url, Method::POST, headers, Some(payload))
        .await?;
    require_success(&r)?;
    let envelope: V =
        serde_json::from_slice(&bounded(r, 4 * 1024 * 1024).await?).map_err(|_| BAD)?;
    let field_data = STANDARD
        .decode(string(&envelope["data"]).replace(' ', "+"))
        .map_err(|_| BAD)?;
    let plain = unpad(
        field(c, "cryptKey")?.as_bytes(),
        field(c, "cryptIv")?.as_bytes(),
        &field_data,
    )?;
    let decoded: V = serde_json::from_slice(&plain).map_err(|_| BAD)?;
    if decoded["success"] == false || !decoded["data"].is_object() {
        return Err(BAD);
    }
    let result = decoded["data"].clone();
    if !play {
        let ttl = num(&c["cacheTtlSec"], 180).clamp(15, 86400);
        let mut cache = CACHE.lock().unwrap();
        cache.retain(|_, (t, _)| *t > Instant::now());
        if cache.len() >= 120 {
            cache.clear()
        }
        if plain.len() <= 256 * 1024 {
            cache.insert(
                cache_key,
                (Instant::now() + Duration::from_secs(ttl), result.clone()),
            );
        }
    }
    Ok(result)
}
fn safe(policy: &Policy, s: &str) -> String {
    if parse_media(s).is_ok_and(|u| policy.check(&u).is_ok()) {
        s.into()
    } else {
        String::new()
    }
}
fn cover(c: &V, p: &Policy, row: &V) -> String {
    let cover = &row["cover"];
    let (raw, fallback) = if cover.is_string() {
        (string(cover), string(&row["cover_fallback_url"]))
    } else {
        (string(&cover["url"]), string(&cover["fallback_url"]))
    };
    // Validate the source syntax before translating encrypted covers; only the
    // resulting public image host needs a grant in the channel policy.
    if parse_media(raw).is_ok() {
        if cover["encrypted"] == true
            || c["encryptedCover"] == true
            || c["encryptedPicHosts"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|v| parse(raw).is_ok_and(|u| u.domain() == v.as_str()))
            })
        {
            if let Ok(mut u) = parse_media(raw)
                && let Some(host) = c["plainPicHost"].as_str()
                && u.set_host(Some(host)).is_ok()
                && u.set_scheme("https").is_ok()
                && u.set_port(None).is_ok()
            {
                return safe(p, u.as_str());
            }
        } else {
            return safe(p, raw);
        }
    }
    if fallback.is_empty() {
        return String::new();
    }
    safe(
        p,
        &absolute(string(&c["siteUrl"]), fallback).unwrap_or_default(),
    )
}
fn normalize(c: &V, row: &V, detail: bool) -> Option<V> {
    let policy = Policy::media(c).ok()?;
    let id = string(&row["slug"]).trim();
    let title = string(&row["title"]).trim();
    if segment(id).is_err() || title.is_empty() {
        return None;
    }
    let channel = string(&row["channel"]["name"]);
    let author = if channel.is_empty() {
        string(&row["line"]["name"])
    } else {
        channel
    };
    let mut tags = Vec::new();
    if detail && !channel.is_empty() {
        tags.push(channel)
    }
    for entry in row["tags"].as_array().into_iter().flatten() {
        let s = entry.as_str().unwrap_or(string(&entry["name"])).trim();
        if !s.is_empty() && s.encode_utf16().count() <= 30 && !tags.contains(&s) && tags.len() < 20
        {
            tags.push(s)
        }
    }
    let count = num(
        &row["total_episode_count"],
        num(&row["published_episode_count"], 0),
    );
    let duration = if count > 0 {
        format!("全{count}集")
    } else {
        String::new()
    };
    let result = json!({"id":id,"title":title,"cover":cover(c,&policy,row),"author":author.chars().take(12).collect::<String>(),"tags":tags,"duration":duration,"durationSec":0,"description":string(&row["intro"]).trim().chars().take(2000).collect::<String>()});
    (!blocked(&result, c)).then_some(result)
}
fn rows(v: &V) -> &[V] {
    v["items"]
        .as_array()
        .or_else(|| v["dramas"].as_array())
        .or_else(|| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or_default()
}
fn extract(c: &V, v: &V) -> Vec<V> {
    rows(v)
        .iter()
        .filter_map(|row| normalize(c, row, false))
        .collect()
}
pub(super) fn lines(c: &V, data: &V, id: &str, prefer: &str) -> Net<V> {
    let p = Policy::media(c)?;
    let media = &data["media"];
    let mut variants = Vec::new();
    let mut options = Vec::new();
    for (code, name, label, field) in [
        ("h264", "H.264", "H.264", "source_url"),
        ("h265", "HEVC", "HEVC (H.265)", "h265_url"),
    ] {
        let url = safe(&p, string(&media[field]));
        if url.is_empty() {
            continue;
        }
        let n = variants.len();
        variants.push(json!({"index":n,"channelId":code,"channelName":name,"itemId":id,"label":format!("线路 {} · {label}",n+1)}));
        options.push((url, code, name))
    }
    let (url, active, name) = if matches!(prefer, "h265" | "auto-h265") {
        options.last()
    } else {
        options.first()
    }
    .ok_or(MISSING)?;
    Ok(
        json!({"url":url,"activeSource":active,"activeSourceName":name,"preferProxy":c["proxyMedia"]==true,"duration":0,"lines":variants}),
    )
}
pub async fn run(net: &Transport, c: &V, req: &channels::Action<'_>) -> Net<V> {
    let page = req.page;
    let category = req.category;
    let query = req.query.trim();
    match req.kind {
        "categories" => {
            let mut out = vec![
                json!({"id":"all","name":"全部热播"}),
                json!({"id":"featured","name":"首页推荐"}),
                json!({"id":"freshest","name":"最新上架"}),
            ];
            let home = call(net, c, "home", false).await.unwrap_or_default();
            for section in home["channel_sections"].as_array().into_iter().flatten() {
                let pick = |keys: [&str; 3]| {
                    keys.into_iter()
                        .map(|k| text(value(section, k)))
                        .find(|x| !x.is_empty())
                        .unwrap_or_default()
                };
                let id = pick(["code", "slug", "channel.code"]);
                let label = pick(["name", "title", "channel.name"]);
                if segment(&id).is_ok()
                    && !label.is_empty()
                    && !blocked(&json!({"title":label,"tags":[label]}), c)
                {
                    out.push(json!({"id":id,"name":label}))
                }
            }
            Ok(json!(out))
        }
        "list" => {
            if query.is_empty() && matches!(category, "featured" | "freshest") {
                let home = call(net, c, "home", false).await?;
                let mut items = extract(c, &home[category]);
                if category == "featured" {
                    items.extend(extract(c, &home["hot"]));
                    let mut seen = std::collections::HashSet::new();
                    items.retain(|row| seen.insert(text(&row["id"])))
                }
                return Ok(
                    json!({"items":items,"total":items.len(),"page":1,"pagecount":1,"size":items.len().max(1)}),
                );
            }
            let path = if !query.is_empty() {
                format!("search?q={}&page={page}", encoded(query))
            } else if category == "all" {
                format!("dramas?page={page}")
            } else {
                format!("channels/{}?page={page}", segment(category)?)
            };
            let data = match call(net, c, &path, false).await {
                Err(MISSING) if page > 1 => {
                    return Ok(
                        json!({"items":[],"page":page,"pagecount":page-1,"size":30,"total":0}),
                    );
                }
                other => other?,
            };
            let raw = rows(&data).len() as u64;
            let mut items = extract(c, &data);
            let pg = &data["pagination"];
            if !query.is_empty() {
                for item in &mut items {
                    if let Ok(mut u) = parse(string(&item["cover"]))
                        && let Some(host) = c["plainPicHost"].as_str()
                        && u.set_host(Some(host)).is_ok()
                    {
                        item["cover"] = json!(safe(&Policy::media(c)?, u.as_str()))
                    }
                }
                let size = num(&pg["dramas_page_size"], num(&pg["page_size"], 30));
                let more = raw > 0 && pg["dramas_has_more"] == true;
                let total = if more {
                    page.saturating_mul(raw.max(size)).saturating_add(1)
                } else {
                    (page - 1)
                        .saturating_mul(size)
                        .saturating_add(items.len() as u64)
                };
                return Ok(
                    json!({"items":items,"total":total,"page":page,"pagecount":page+u64::from(more),"size":size}),
                );
            }
            let size = num(&pg["page_size"], 30);
            let count = num(&pg["total_pages"], page + u64::from(raw >= size));
            Ok(
                json!({"items":items,"total":num(&pg["total"],(page-1).saturating_mul(size).saturating_add(items.len()as u64)),"page":num(&pg["page"],page),"pagecount":count,"size":size}),
            )
        }
        "detail" => {
            let data = call(net, c, &format!("dramas/{}", segment(req.id)?), false).await?;
            let mut data = data;
            if let Some(obj) = data.as_object_mut()
                && string(obj.get("slug").unwrap_or(&V::Null)).is_empty()
                && obj.contains_key("title")
            {
                obj.insert("slug".into(), json!(req.id));
            }
            let mut item = normalize(c, &data, true).ok_or(MISSING)?;
            let mut eps = Vec::new();
            for row in data["episodes"].as_array().into_iter().flatten() {
                let n = text(&row["number"]);
                if n.parse::<u64>().is_err() {
                    continue;
                }
                let title = string(&row["title"]).trim();
                let label = if title.is_empty() {
                    format!("第{n}集")
                } else {
                    title.to_string()
                };
                eps.push(json!({"ep":n,"title":label,"duration":num(&row["duration_seconds"],0)}))
            }
            item["episodes"] = json!(eps);
            item["related"] = json!(
                extract(c, &data["related"])
                    .into_iter()
                    .take(8)
                    .collect::<Vec<_>>()
            );
            Ok(item)
        }
        "play" => {
            if req.ep.parse::<u32>().is_err() {
                return Err((400, "分集 ID 不合法"));
            }
            let url = format!("dramas/{}/episodes/{}", segment(req.id)?, req.ep);
            let data = match call(net, c, &url, true).await {
                Err((503, _)) => call(net, c, &url, true).await?,
                other => other?,
            };
            lines(c, &data, req.id, req.source)
        }
        _ => Err(MISSING),
    }
}
