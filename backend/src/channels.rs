//! Config snapshots are request scoped. A changed file takes effect on the next
//! request, including a new manifest or media segment.
use super::*;
use media::*;
use serde_json::json as obj;
use upstream::*;

use percent_encoding::percent_decode_str;

#[derive(Clone)]
pub struct Action<'a> {
    pub kind: &'a str,
    pub category: &'a str,
    pub query: &'a str,
    pub page: u64,
    pub size: u64,
    pub id: &'a str,
    pub ep: &'a str,
    pub source: &'a str,
}
fn supported(c: &V) -> bool {
    matches!(
        string(&c["adapter"]),
        "yeguo"
            | "chengguo-api"
            | "static-json"
            | "paginated-api"
            | "maccms-api"
            | "official-link"
            | "aggregate"
            | "youzi"
            | "hkdoll"
            | "curated"
    )
}
pub(super) fn get<'a>(all: &'a [V], id: &str) -> Net<&'a V> {
    all.iter()
        .find(|x| x["id"] == id && supported(x))
        .ok_or((404, "频道不存在或未启用"))
}
fn public(c: &V) -> V {
    let id = string(&c["id"]);
    let mut row = obj!({"id":id,"name":c["name"].as_str().unwrap_or(id),"description":string(&c["description"]),"adapter":c["adapter"],"navGroup":if c["navGroup"]=="more"{"more"}else{"primary"},"proxyMedia":c["proxyMedia"]==true,"proxyCover":c["proxyCover"]==true});
    if c["adapter"] == "official-link"
        && let Ok(site) = parse(string(&c["site"]))
    {
        row["externalUrl"] = obj!(site.as_str())
    }
    row
}
pub(super) fn rewrite(c: &V, row: &mut V, origin: &str) {
    let cover = string(&row["cover"]);
    if cover.is_empty() || cover.starts_with("/api/custom/") {
        return;
    }
    let Ok(url) = parse_media(cover) else {
        row["cover"] = json!("");
        return;
    };
    if c["proxyCover"] == true || c["adapter"] == "yeguo" {
        row["cover"] = if Policy::media(c).and_then(|p| p.check(&url)).is_ok() {
            json!(format!(
                "{origin}{}",
                proxy_path(&format!("/api/custom/{}/proxy", string(&c["id"])), cover)
            ))
        } else {
            json!("")
        }
    }
}
pub fn listing(items: Vec<V>, page: u64, size: u64, total: u64, pages: u64) -> V {
    json!({"items":items,"page":page,"size":size,"total":total,"pagecount":pages})
}
pub fn slice(list: Vec<V>, a: &Action) -> V {
    let total = list.len() as u64;
    let pages = total.div_ceil(a.size).max(1);
    let page = a.page.clamp(1, pages);
    let items = list
        .into_iter()
        .skip(((page - 1) * a.size) as usize)
        .take(a.size as usize)
        .collect();
    listing(items, page, a.size, total, pages)
}
pub fn categories(c: &V) -> V {
    if c["categories"].as_array().is_some_and(|a| !a.is_empty()) {
        c["categories"].clone()
    } else {
        json!([{"id":"all","name":"全部"}])
    }
}
pub fn title_ep(ep: &str) -> V {
    json!({"ep":ep,"title":if ep=="1"{"正片".to_string()}else{format!("第{ep}集")}})
}
pub fn source(c: &V, url: &str) -> V {
    json!({"url":url,"preferProxy":c["proxyMedia"]==true,"duration":0})
}
pub fn metadata(id: &str, title: &str, cover: &str) -> V {
    json!({"id":id,"title":title,"cover":cover,"author":"","tags":[],"duration":"","durationSec":0,"description":""})
}
pub fn matches(row: &V, needle: &str) -> bool {
    let query = norm(needle);
    query.is_empty()
        || ["title", "author", "tags", "description"]
            .iter()
            .any(|k| norm(&row[k].to_string()).contains(&query))
}
pub(super) async fn single(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    match string(&c["adapter"]) {
        "yeguo" => fruit::run(net, c, a).await,
        "chengguo-api" => chengguo::run(net, c, a).await,
        "static-json" | "paginated-api" | "maccms-api" => feeds::run(net, c, a).await,
        "youzi" | "hkdoll" => pages::run(net, c, a).await,
        "official-link" if a.kind == "categories" => Ok(json!([])),
        "curated" | "aggregate" => Err(DENY),
        _ => Err(UNCONFIGURED),
    }
}
pub(super) fn sources<'a>(all: &'a [V], c: &V) -> Vec<&'a V> {
    let ids = c["sources"]
        .as_array()
        .or_else(|| c["sourceIds"].as_array());
    all.iter()
        .filter(|v| {
            supported(v)
                && !matches!(
                    string(&v["adapter"]),
                    "curated" | "aggregate" | "official-link"
                )
                && ids.is_none_or(|i| i.is_empty() || i.contains(&v["id"]))
        })
        .collect()
}
pub(super) fn wrapped(id: &str, item: &str) -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    format!(
        "src_{}",
        URL_SAFE_NO_PAD.encode(json!([id, item]).to_string())
    )
}
pub(super) fn unwrap_id(id: &str) -> Net<[String; 2]> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let bytes = URL_SAFE_NO_PAD
        .decode(id.strip_prefix("src_").ok_or(MISSING)?)
        .map_err(|_| MISSING)?;
    serde_json::from_slice(&bytes).map_err(|_| MISSING)
}
pub(super) fn filter(data: &mut V, c: &V, origin: &str) {
    // Composite adapters already rewrote each cover with its owning child and
    // that child's effective defaults. Never authorize it as the aggregate.
    let composite = matches!(string(&c["adapter"]), "aggregate" | "curated");
    for key in ["items", "related"] {
        if let Some(rows) = data[key].as_array_mut() {
            rows.retain(|row| !blocked(row, c));
            for r in rows {
                if !composite {
                    rewrite(c, r, origin)
                }
            }
        }
    }
    if !composite && data["id"].is_string() {
        rewrite(c, data, origin)
    }
}
async fn aggregate(net: &Transport, all: &[V], cfg: &V, a: &Action<'_>, origin: &str) -> Net<V> {
    if a.kind == "categories" {
        return Ok(categories(cfg));
    }
    let children = sources(all, cfg);
    if a.kind != "list" {
        return composite::restored(net, all, cfg, a, origin, &children).await;
    }
    let cats = categories(cfg);
    let cat = cats
        .as_array()
        .and_then(|xs| xs.iter().find(|v| v["id"] == a.category))
        .unwrap_or(&V::Null);
    let query = if a.query.is_empty() {
        cat["query"]
            .as_str()
            .or(cfg["defaultQuery"].as_str())
            .unwrap_or("")
    } else {
        a.query
    };
    let inner = Action {
        category: cat["category"].as_str().unwrap_or("all"),
        query,
        ..*a
    };
    use futures_util::StreamExt;
    let mut work = futures_util::stream::FuturesOrdered::new();
    let request = &inner;
    for c in children.into_iter().take(12) {
        work.push_back(async move { (c, single(net, c, request).await) });
    }

    futures_util::pin_mut!(work);
    let mut batches = Vec::new();
    let mut entries = Vec::new();
    let mut max = a.page;
    let mut ok = false;
    let mut seen = HashMap::new();
    while let Some((c, result)) = work.next().await {
        let Ok(data) = result else { continue };
        ok = true;
        max = max.max(num(&data["pagecount"], 1));
        if let Some(rows) = data["items"].as_array() {
            batches.push((c, rows.clone()))
        }
    }
    let depth = batches.iter().map(|b| b.1.len()).max().unwrap_or(0);
    for pos in 0..depth {
        for (c, rows) in &batches {
            let Some(row) = rows.get(pos) else { continue };
            if blocked(row, c) || blocked(row, cfg) {
                continue;
            }
            let mut v = row.clone();
            rewrite(c, &mut v, origin);
            composite::merge(cfg, c, v, &mut seen, &mut entries);
        }
    }
    if !ok {
        return Err(BAD);
    }
    let entries = composite::remember(composite::group_key(all, cfg), entries);
    let total = entries.len() as u64;
    Ok(listing(entries, a.page, a.size, total, max))
}
pub(super) fn check_play(p: &V, info: &V) -> Net<()> {
    let url = string(&info["url"]);
    let parsed = parse_media(url)?;
    if matches!(
        string(&p["adapter"]),
        "aggregate" | "curated" | "official-link"
    ) {
        return Err(DENY);
    }
    if p["proxyMedia"] == true || info["preferProxy"] == true {
        Policy::media(p)?.check(&parsed)?
    } else if parsed.port().is_some() {
        return Err(DENY);
    }
    Ok(())
}
pub fn play_response(c: &V, id: &str, ep: &str, info: &V, origin: &str, channels: &[V]) -> Net<V> {
    let channel = string(&c["id"]);
    let target = info["proxyChannelId"].as_str().unwrap_or(channel);
    let p = get(channels, target)?;
    check_play(p, info)?;
    let url = string(&info["url"]);
    let prefix = format!("/api/custom/{target}/proxy");
    Ok(
        obj!({"channel":channel,"id":id,"ep":ep,"url":url,"proxy":format!("{origin}{}",proxy_path(&prefix,url)),"preferProxy":info["preferProxy"]==true,"duration":num(&info["duration"],0),"activeSource":info["activeSource"].as_str().unwrap_or(target),"activeSourceName":info["activeSourceName"].as_str().unwrap_or(string(&p["name"])),"lines":info["lines"].as_array().cloned().unwrap_or_default()}),
    )
}
#[allow(clippy::too_many_arguments)]
pub async fn handle(
    net: &Transport,
    all: &[V],
    path: &str,
    q: &Query,
    h: &HeaderMap,
    origin: &str,
    method: &str,
    meter: &mut Option<Meter>,
) -> ResultHttp {
    let sub = path.trim_start_matches("/api/custom").trim_matches('/');
    if sub == "quality" && method == "POST" {
        return Ok(json(200, json!({"results":null})));
    }
    if !matches!(method, "GET" | "HEAD") {
        return Ok(json(405, json!({})));
    }
    if sub == "health" {
        let mut rows = vec![];
        for c in all.iter().filter(|c| supported(c)) {
            let t = std::time::Instant::now();
            let a = Action {
                kind: "list",
                category: "all",
                query: "",
                page: 1,
                size: 5,
                id: "",
                ep: "1",
                source: "",
            };
            let attempt = async {
                match string(&c["adapter"]) {
                    "aggregate" => aggregate(net, all, c, &a, origin).await,
                    "curated" => composite::curated(net, all, c, &a, origin).await,
                    _ => single(net, c, &a).await,
                }
            };
            let result = tokio::time::timeout(std::time::Duration::from_secs(10), attempt).await;
            let count = result
                .as_ref()
                .ok()
                .and_then(|r| r.as_ref().ok())
                .and_then(|v| v["items"].as_array())
                .map_or(0, Vec::len);
            let ok = count > 0 || c["adapter"] == "official-link";
            rows.push(json!({"id":c["id"],"name":c["name"],"adapter":c["adapter"],"ok":ok,"latencyMs":t.elapsed().as_millis(),"count":count,"detail":if ok{"可访问"}else{"暂无可用内容"}}));
        }
        let ok = rows.iter().all(|r| r["ok"] == true);
        return Ok(json(
            if ok { 200 } else { 502 },
            json!({"ok":ok,"channels":rows}),
        ));
    }
    if sub.is_empty() || sub == "channels" {
        return Ok(json(
            200,
            json!({"channels":all.iter().filter(|v|supported(v)).map(public).collect::<Vec<_>>()}),
        ));
    }
    let mut parts = sub.splitn(3, '/');
    let cid = segment(parts.next().unwrap_or_default())?;
    let kind = parts.next().unwrap_or_default();
    let main = main_config();
    let c = if cid == "main" && kind == "proxy" {
        &main
    } else {
        get(all, cid)?
    };
    if kind == "proxy" {
        return proxy(
            net,
            c,
            param(q, "url", ""),
            &format!("/api/custom/{cid}/proxy"),
            h,
            method == "HEAD",
            meter,
        )
        .await;
    }
    let slug = percent_decode_str(parts.next().unwrap_or_default())
        .decode_utf8()
        .map_err(|_| BAD)?;
    let id = if kind == "detail" && !slug.is_empty() {
        &*slug
    } else {
        param(q, "id", &slug)
    };
    let ep = param(q, "ep", "1");
    let a = Action {
        kind,
        id,
        ep,
        page: positive(param(q, "page", "1"), 1000000),
        size: positive(param(q, "size", "36"), 100),
        category: param(q, "category", "all"),
        query: param(q, "q", ""),
        source: param(q, "source", param(q, "prefer", "")),
    };
    let name = c["name"].as_str().unwrap_or(cid);
    if !matches!(kind, "categories" | "detail" | "play" | "list") {
        return Err(MISSING);
    }
    if matches!(kind, "detail" | "play") && id.is_empty() {
        return Err((400, "缺少条目编号"));
    }
    let result = if kind == "play"
        && supported(c)
        && string(&c["adapter"]) != "curated"
        && string(&c["adapter"]) != "aggregate"
    {
        quality::choose(net, all, c, &a).await
    } else if c["adapter"] == "curated" {
        composite::curated(net, all, c, &a, origin).await
    } else if c["adapter"] == "aggregate" {
        aggregate(net, all, c, &a, origin).await
    } else {
        single(net, c, &a).await
    };
    let mut data = match result {
        Err(MISSING) => return Err(MISSING),
        r => r?,
    };
    match kind {
        "categories" => {
            if let Some(rows) = data.as_array_mut() {
                rows.retain(|v| !blocked(&json!({"title":v["name"],"tags":[v["name"]]}), c))
            }
            Ok(json(
                200,
                json!({"channel":cid,"name":name,"categories":data}),
            ))
        }
        "list" => {
            filter(&mut data, c, origin);
            quality::decorate(cid, &mut data);
            data["channel"] = json!(cid);
            data["name"] = json!(name);
            Ok(json(200, data))
        }
        "detail" => {
            if data.is_null() || blocked(&data, c) {
                return Err(MISSING);
            }
            filter(&mut data, c, origin);
            Ok(json(
                200,
                json!({"channel":cid,"channelName":name,"data":data}),
            ))
        }
        "play" => {
            let mut payload = play_response(c, id, ep, &data, origin, all)?;
            quality::played(net, all, c, id, ep, &data, &mut payload);
            if let Some(m) = meter.as_ref() {
                payload["downloadToken"] = json!(downloads::issue(
                    &m.user,
                    data["proxyChannelId"].as_str().unwrap_or(cid),
                    string(&data["url"])
                ));
            }
            Ok(json(200, payload))
        }
        _ => Err(MISSING),
    }
}
