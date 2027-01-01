use super::*;
use axum::http::Uri;
use hmac::{Hmac, Mac};
use media::*;
use regex::Regex;
use reqwest::Method;
use sha256_old::Sha256 as Sha;
use std::sync::LazyLock;
use upstream::*;

fn verify(uri: &Uri, h: &HeaderMap) -> Result<(), &'static str> {
    let secret = config("HG_SIG_SECRET", "");
    if secret.is_empty() {
        return Ok(());
    }
    let ts = header(h, "x-hg-ts");
    let signature = header(h, "x-hg-sig");
    if ts.is_empty() || signature.is_empty() {
        return Err("sig:missing");
    }
    let window = ts.parse::<i64>().map_err(|_| "sig:bad_ts")?.div_euclid(300);
    if window.abs_diff(Utc::now().timestamp() / 300) > 1 {
        return Err("sig:expired");
    }
    let mut mac = Hmac::<Sha>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{window}\n{}", uri.path_and_query().unwrap()).as_bytes());
    mac.verify_slice(&hex::decode(signature).map_err(|_| "sig:mismatch")?)
        .map_err(|_| "sig:mismatch")
}
fn clean(s: &str) -> String {
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<script.*?</script>|<style.*?</style>|<[^>]+>|全集在线观看|[-–—|]\s*黄果短剧(?:吃瓜社区|社区)?\s*$|吃瓜社区").unwrap()
    });
    TAG.replace_all(s, " ")
        .replace("&amp;", "&")
        .replace("&nbsp;", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn image(site: &str, cover: &str) -> String {
    let target = cover.replace("&amp;", "&");
    let lower = target.split('?').next().unwrap_or_default().to_lowercase();
    if ![".jpg", ".jpeg", ".webp", ".png"]
        .iter()
        .any(|s| lower.ends_with(s))
        || ["placeholder", "logo-", "/icons/", "pixel", "tracker"]
            .iter()
            .any(|s| lower.contains(s))
    {
        return String::new();
    }
    absolute(site, &target)
        .map(|p| proxy_path("/media", &p))
        .unwrap_or_default()
}
fn item(v: &V, site: &str, rank: bool) -> V {
    let mut tags = v["tags"].clone();
    if !tags.is_array() {
        tags = json!([])
    }
    let count = num(&v["episode_count"], 0);
    let score = v["score"].as_f64().unwrap_or(0.);
    let mut parts = vec![];
    if rank && v.get("rank").is_some() {
        parts.push(
            format!(
                "#{} {}{}",
                text(&v["rank"]),
                text(&v["metric_label"]),
                text(&v["metric_value"])
            )
            .trim()
            .to_owned(),
        );
    }
    if v["is_finished"] == true {
        let n = num(&v["total_episodes"], count);
        parts.push(if n == 0 {
            "已完结".into()
        } else {
            format!("全{n}集")
        })
    } else if count > 0 {
        parts.push(format!("更新至{count}集"))
    }
    if score > 0. {
        parts.push(format!("{}分", text(&v["score"])))
    }
    let labels = tags
        .as_array()
        .unwrap()
        .iter()
        .take(3)
        .map(text)
        .collect::<Vec<_>>()
        .join("·");
    if !labels.is_empty() {
        parts.push(labels)
    }
    let mut id = text(&v["id"]);
    if id.is_empty() || rank && !v["video_id"].is_null() {
        id = text(&v["video_id"])
    }
    json!({"vod_id":id,"vod_name":clean(string(&v["title"])),"vod_pic":image(site,string(&v["cover"])),"vod_remarks":parts.join(" · "),"vod_score":v.get("score").cloned().unwrap_or(json!(0)),"vod_hot":num(&v["hot"],0),"vod_tags":tags,"vod_desc":string(&v["description"]),"vod_episode_count":count,"vod_finished":v["is_finished"]==true,"vod_original":v["is_original"]==true,"vod_created":string(&v["created_at"])})
}
fn attr(html: &str, key: &str) -> String {
    let expr = format!(
        r#"(?is)(?:^|[\s<]){}\s*=\s*["']([^"']*)["']"#,
        regex::escape(key)
    );
    Regex::new(&expr)
        .unwrap()
        .captures(html)
        .map(|c| c[1].replace("&amp;", "&"))
        .unwrap_or_default()
}
fn cards(html: &str, site: &str, rank: bool) -> Vec<V> {
    static LINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"/(?:video|detail)/(\d+)/"#).unwrap());
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)(?:hg-drama-card|hg-rank-item)__title[^>]*>(.*?)</a>").unwrap()
    });
    let mut seen = std::collections::HashSet::new();
    let marker = if rank {
        "hg-rank-item"
    } else {
        "hg-drama-card"
    };
    let start = format!("class=\"{marker}\"");
    html.split(&start).skip(1).filter_map(|chunk|{
 let id=&LINK.captures(chunk)?[1];
 let name=TITLE.captures(chunk).map(|c|clean(&c[1])).unwrap_or_else(||attr(chunk,"alt"));
 if name.is_empty()||!seen.insert(id.to_owned()){return None}
 let pic=["data-src","data-original","src"].iter().map(|k|image(site,&attr(chunk,k))).find(|s|!s.is_empty()).unwrap_or_default();
 Some(json!({"vod_name":name,"vod_id":id,"vod_pic":pic,"vod_remarks":"","vod_tags":[],"vod_desc":""}))
 }).collect()
}
async fn page(net: &Transport, site: &str, path: &str) -> Net<String> {
    net.text(&format!("{site}{path}"), &format!("{site}/"), None)
        .await
}
fn ep(site: &str, id: &str, n: &str) -> V {
    let suffix = if n == "1" {
        String::new()
    } else {
        format!("ep-{n}/")
    };
    json!({"ep":n,"title":format!("第{n}集"),"url":format!("{site}/video/{id}/{suffix}")})
}
pub(super) async fn detail(net: &Transport, site: &str, id: &str) -> Net<V> {
    let id = segment(id)?;
    let api = net
        .data(
            &format!("{site}/api/videos/{id}"),
            &format!("{site}/"),
            None,
        )
        .await
        .unwrap_or_default();
    let d = &api["data"];
    let mut out = item(d, site, false);
    let mut episodes = vec![];
    if !d["id"].is_null() {
        for row in d["episodes"].as_array().into_iter().flatten() {
            let n = text(&row["ep_num"]);
            if !n.bytes().all(|x| x.is_ascii_digit()) || n.is_empty() {
                continue;
            }
            let mut entry = ep(site, id, &n);
            entry["duration"] = json!(num(&row["duration"], 0));
            episodes.push(entry)
        }
        out["source"] = json!("api");
        out["vod_author"] = json!(string(&d["author"]["name"]));
        out["vod_year"] = json!(string(&d["created_at"]).chars().take(4).collect::<String>());
        for (key, name) in [
            ("hot", "vod_hot"),
            ("play", "vod_play_count"),
            ("like", "vod_like"),
            ("collect", "vod_collect"),
        ] {
            out[name] = json!(num(&d["counts"][key], num(&out[name], 0)))
        }
    }
    if blocked(&out, &V::Null) {
        return Ok(json!({"list":[],"blocked":true}));
    }
    if episodes.is_empty() {
        let html = page(net, site, &format!("/video/{id}/")).await?;
        if d["id"].is_null() {
            let title = Regex::new("(?is)<h1[^>]*>(.*?)</h1>")
                .unwrap()
                .captures(&html)
                .map(|c| clean(&c[1]))
                .unwrap_or_else(|| id.to_string());
            out = json!({"vod_id":id,"vod_name":title,"vod_pic":image(site,&attr(&html,"content")),"vod_remarks":"","vod_desc":"","vod_tags":[],"source":"html"});
        }
        episodes.push(ep(site, id, "1"));
        let re = Regex::new(&format!(r"/video/{}/ep-(\d+)/", regex::escape(id))).unwrap();
        for cap in re.captures_iter(&html) {
            if !episodes.iter().any(|e| e["ep"] == cap[1]) {
                episodes.push(ep(site, id, &cap[1]))
            }
        }
    }
    if blocked(&out, &V::Null) {
        return Ok(json!({"list":[],"blocked":true}));
    }
    out["vod_episode_count"] = json!(num(&d["episode_count"], episodes.len() as u64));
    out["episodes"] = json!(episodes);
    Ok(json!({"list":[out]}))
}
async fn listing(
    net: &Transport,
    site: &str,
    kind: &str,
    key: &str,
    page_no: u64,
    size: u64,
    sort: &str,
) -> Net<V> {
    let name = encoded(key);
    let page_args = format!("page={page_no}&size={size}");
    let (api, fallback) = match kind {
        "ranks" => (
            format!("/api/ranks/{name}?{page_args}"),
            format!("/ranks/{name}/"),
        ),
        "topics" if key.is_empty() => (format!("/api/topics?{page_args}"), String::new()),
        "topics" => (String::new(), format!("/topics/{name}/")),
        "search" => (
            format!("/api/search?keyword={name}&{page_args}"),
            format!("/search/video/{name}/"),
        ),
        _ => {
            segment(key)?;
            (
                format!(
                    "/api/videos/category/{name}?{page_args}&sort={}",
                    encoded(sort)
                ),
                format!("/{name}/"),
            )
        }
    };
    if !api.is_empty() {
        let res = net
            .data(&format!("{site}{api}"), &format!("{site}/"), None)
            .await;
        if let Err(e) = res
            && matches!(e.0, 401 | 403)
        {
            return Err(e);
        }
        let doc = res.unwrap_or_default();
        if let Some(rows) = doc["data"]["items"].as_array() {
            let mut items = vec![];
            for row in rows {
                let mut entry = item(row, site, kind == "ranks");
                if kind == "topics" {
                    entry = json!({"vod_id":format!("topic_{}",text(&row["slug"])),"vod_name":clean(string(&row["title"])),"vod_pic":image(site,string(&row["cover"])),"vod_remarks":format!("{}部",num(&row["video_count"],0)),"vod_tags":[],"vod_desc":string(&row["intro"])})
                }
                if !blocked(&entry, &V::Null) {
                    items.push(entry)
                }
            }
            let p = &doc["data"]["pagination"];
            // The fixed Top-N rank response exposes a type but no pagination;
            // it ignores page/size. Slice that complete snapshot locally.
            if kind == "ranks" && p.is_null() && doc["data"].get("type").is_some() {
                let total = items.len() as u64;
                let pages = total.div_ceil(size).max(1);
                let list: Vec<_> = items
                    .into_iter()
                    .skip(((page_no - 1).saturating_mul(size)).min(usize::MAX as u64) as usize)
                    .take(size as usize)
                    .collect();
                return Ok(
                    json!({"list":list,"page":page_no,"pagecount":pages,"total":total,"limit":size,"source":"api"}),
                );
            }
            // Some rank feeds cap the batch below the requested size and omit
            // pagination entirely. Filtering must not turn that into EOF.
            let pages = num(
                &p["pages"],
                if rows.is_empty() {
                    page_no
                } else {
                    page_no.saturating_add(1)
                },
            );
            return Ok(
                json!({"list":items,"page":num(&p["page"],page_no),"pagecount":pages,"total":num(&p["total"],rows.len()as u64),"limit":num(&p["size"],size),"source":"api"}),
            );
        }
    }
    if fallback.is_empty() {
        return Err(BAD);
    }
    let mut path = fallback;
    if page_no > 1 {
        if kind == "topics" {
            path.push_str(&format!("?page={page_no}"))
        } else if kind != "search" {
            path.push_str(&format!("{page_no}/"))
        }
    }
    let html = page(net, site, &path).await?;
    let mut list = cards(&html, site, kind == "ranks");
    let raw_count = list.len() as u64;
    list.retain(|r| !blocked(r, &V::Null));
    let total = num(&json!(attr(&html, "data-panel-total")), raw_count);
    let count = num(
        &json!(attr(&html, "data-pages")),
        if raw_count == 0 {
            page_no
        } else {
            page_no.saturating_add(1).max(total.div_ceil(size))
        },
    );
    list.truncate(size as usize);
    Ok(
        json!({"list":list,"page":page_no,"pagecount":count,"total":total,"limit":size,"source":"html"}),
    )
}

fn raw(origin: &str, url: &str) -> String {
    if url.is_empty() {
        return String::new();
    }
    format!("{origin}{}", proxy_path("/raw", url))
}
pub(super) async fn play(net: &Transport, cfg: &V, q: &Query, origin: &str) -> Net<V> {
    let site = string(&cfg["site"]).trim_end_matches('/');
    let input = param(q, "url", "");
    if input.is_empty() {
        return Ok(json!({"error":"缺少 url 参数","code":"play:missing_url"}));
    }
    let n = param(q, "ep", "1");
    let direct = parse_media(input)
        .ok()
        .filter(|u| matches!(u.path().rsplit('.').next(), Some("mp4" | "m3u8")));
    if direct.is_none()
        && !input.starts_with("/video/")
        && !input.bytes().all(|b| b.is_ascii_digit())
        && input.contains("/video/")
    {
        let url = parse(input)?;
        Policy::api(site)?.check(&url)?;
    }
    let id = if direct.is_some() {
        ""
    } else {
        Regex::new(r"/video/(\d+)|^(\d+)$")
            .unwrap()
            .captures(input)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str())
            .unwrap_or_default()
    };
    let policy = Policy::media(cfg)?;
    let mut data = json!({});
    let (link, source) = if !id.is_empty() {
        data = playback::request(net, site, n, id).await?;
        let streams = &data["streams"];
        let primary = string(&streams["main"]);
        (
            if primary.is_empty() {
                string(&streams["preview"])
            } else {
                primary
            }
            .to_string(),
            "dx150",
        )
    } else {
        let u = parse_media(input)?;
        if matches!(u.path().rsplit('.').next(), Some("mp4" | "m3u8")) {
            (u.to_string(), "direct")
        } else {
            Policy::api(site)?.check(&u)?;
            let html = net.text(input, site, None).await?;
            let addr = Regex::new(r#"https?://[^\s"'<>]+\.(?:m3u8|mp4)(?:\?[^\s"'<>]*)?"#)
                .unwrap()
                .find(&html)
                .ok_or(MISSING)?
                .as_str()
                .replace("&amp;", "&");
            (addr, "page")
        }
    };
    let hevc = string(&data["streams"]["hevc"]);
    if link.is_empty() {
        return Err(MISSING);
    }
    policy.check(&parse_media(&link)?)?;
    let alt = if !hevc.is_empty() && policy.check(&parse_media(hevc)?).is_ok() {
        hevc
    } else {
        ""
    };
    let mut probe = V::Null;
    let mut auth = HeaderMap::new();
    if let Some(name) = data["cdn"]["authKey"].as_str()
        && let Ok(key) = name.parse::<axum::http::HeaderName>()
        && !matches!(
            key.as_str(),
            "cookie"
                | "host"
                | "connection"
                | "content-length"
                | "transfer-encoding"
                | "proxy-authorization"
                | "referer"
        )
        && let Ok(v) = string(&data["cdn"]["authValue"]).parse()
    {
        auth.insert(key, v);
    }
    if !id.is_empty()
        && let Ok(response) = net.fetch(&policy, &link, Method::GET, auth, None).await
        && response.status().is_success()
        && let Ok(bytes) = bounded(response, 512 * 1024).await
        && bytes.starts_with(b"#EXTM3U")
    {
        let text = String::from_utf8_lossy(&bytes);
        let lengths: Vec<f64> = text
            .lines()
            .filter_map(|l| l.strip_prefix("#EXTINF:")?.split(',').next()?.parse().ok())
            .collect();
        let key = text
            .split("#EXT-X-KEY:METHOD=")
            .nth(1)
            .unwrap_or("")
            .split([',', '\n'])
            .next()
            .unwrap_or("");
        probe = json!({"duration":(lengths.iter().sum::<f64>()*10.).round()/10.,"segments":lengths.len(),"key":key,"master":text.contains("#EXT-X-STREAM-INF")})
    }
    let proxy = raw(origin, &link);
    Ok(
        json!({"url":link,"proxy":proxy,"preferDirect":true,"id":id,"ep":n,"hevc":alt,"hevcProxy":raw(origin,alt),"streamType":if data["streams"]["main"].is_string(){"main"}else{"preview"},"source":source,"declaredDuration":num(&data["duration"],num(&probe["duration"],0)),"workerProbe":probe}),
    )
}
#[allow(clippy::too_many_arguments)]
pub async fn api(
    net: &Transport,
    cfg: &V,
    uri: &Uri,
    h: &HeaderMap,
    q: &Query,
    origin: &str,
    user: Option<&V>,
) -> ResultHttp {
    let path = uri.path().strip_prefix("/api").ok_or(MISSING)?;
    let site = string(&cfg["site"]).trim_end_matches('/');
    let mut nav: V = serde_json::from_str(include_str!("navigation.json")).unwrap();
    if path == "/" || path.is_empty() {
        nav["status"] = json!("ok");
        nav["dxProtocol"] = json!(config("DX_PROTOCOL", "dx150-edge-v1"));
        nav["sigRequired"] = json!(!config("HG_SIG_SECRET", "").is_empty());
        return Ok(json(200, nav));
    }
    if path == "/categories" {
        return Ok(json(200, nav));
    }
    if let Err(code) = verify(uri, h) {
        return Ok(json(403, json!({"error":code})));
    }
    let page = positive(param(q, "page", "1"), 1000000);
    let size = positive(param(q, "size", "24"), 60);
    let sort = param(q, "sort", "latest");
    let (group, id) = path
        .trim_start_matches('/')
        .split_once('/')
        .unwrap_or((path.trim_start_matches('/'), ""));
    let slug = percent_encoding::percent_decode_str(id)
        .decode_utf8()
        .map_err(|_| BAD)?;
    let out = match group {
        "all" => {
            let (a, b, c) = tokio::join!(
                listing(net, site, "category", "ai-duanju", 1, 12, "latest"),
                listing(net, site, "ranks", "hot", 1, 10, ""),
                listing(net, site, "topics", "", 1, 9, "")
            );
            let section = |r: Net<V>| r.unwrap_or_else(|_| json!({"error":"暂不可用"}));
            nav["sections"] =
                json!({"recommend":section(a),"ranksHot":section(b),"topics":section(c)});
            nav
        }
        "topics" => listing(net, site, group, param(q, "slug", ""), page, size, sort).await?,
        "detail" => detail(net, site, &slug).await?,
        "search" | "ranks" | "category" => {
            listing(net, site, group, &slug, page, size, sort).await?
        }
        "recommend" => listing(net, site, "category", "ai-duanju", 1, 20, "latest").await?,
        "play" => {
            let mut data = play(net, cfg, q, origin).await?;
            quality::schedule(
                net,
                cfg,
                &text(&data["id"]),
                &text(&data["ep"]),
                string(&data["url"]),
            );
            if let Some(u) = user
                && data["url"].is_string()
            {
                data["downloadToken"] = json!(downloads::issue(u, "main", string(&data["url"])));
                if data["hevc"].as_str().is_some_and(|s| !s.is_empty()) {
                    data["hevcToken"] = json!(downloads::issue(u, "main", string(&data["hevc"])));
                }
            }
            return Ok(json(if data["code"].is_string() { 400 } else { 200 }, data));
        }
        other => listing(net, site, "category", other, page, size, sort).await?,
    };
    let mut out = out;
    quality::decorate("main", &mut out);
    Ok(json(200, out))
}
