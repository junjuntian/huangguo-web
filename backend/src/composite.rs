//! Composite entries only select a configured child. They never authorize a URL.
use super::*;
use std::collections::HashMap;

use channels::*;
use media::*;
use std::sync::LazyLock;
use upstream::*;

use regex::Regex;
use sha1::Sha1;

type EntryKey = ([u8; 32], String);
static GROUPS: LazyLock<Mutex<HashMap<EntryKey, V>>> = LazyLock::new(Mutex::default);
pub(super) fn key(title: &str) -> String {
    static DROP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[\[(【（][^\])】）]{1,16}[\])】）]|(?-u:\b(?:4k|2k|1080p|720p|480p|hd|fhd|uhd|ts|mp4|m3u8|h264|h265|hevc)\b)|高清|超清|蓝光|完整版|未删减|中文字幕|中字|国语|原画").unwrap()
    });
    DROP.replace_all(&norm(title), " ")
        .chars()
        .filter(|x| x.is_alphanumeric())
        .collect()
}
fn hash_id(k: &str) -> String {
    use sha1::Digest as Legacy;
    format!(
        "agg_{}",
        &hex::encode(<Sha1 as Legacy>::digest(k.as_bytes()))[..12]
    )
}
pub fn group_key(all: &[V], cfg: &V) -> [u8; 32] {
    Sha256::digest(json!([all, cfg["id"]]).to_string()).into()
}
pub fn merge(cfg: &V, c: &V, mut v: V, index: &mut HashMap<String, usize>, output: &mut Vec<V>) {
    let original = text(&v["id"]);
    if original.is_empty() || string(&v["title"]).trim().is_empty() {
        return;
    }
    let child = string(&c["id"]);
    let verify = cfg["verifyContent"] == true;
    let mut k = if verify {
        String::new()
    } else {
        key(string(&v["title"]))
    };
    if k.is_empty() {
        k = format!("{child}:{original}")
    }
    let line = json!({"channelId":child,"channelName":c["name"],"itemId":original,"proxyMedia":c["proxyMedia"]==true});
    if let Some(&idx) = index.get(&k) {
        let item = &mut output[idx];
        if let Some(lines) = item["lines"].as_array_mut()
            && !lines.contains(&line)
        {
            lines.push(line)
        }
        if string(&item["cover"]).is_empty() && !string(&v["cover"]).is_empty() {
            item["cover"] = v["cover"].clone();
            item["coverChannelId"] = json!(child)
        }
        for field in ["author", "duration", "description"] {
            if string(&item[field]).is_empty() {
                item[field] = v[field].clone()
            }
        }
        if let Some(tags) = item["tags"].as_array_mut() {
            for tag in v["tags"].as_array().into_iter().flatten() {
                if !tags.contains(tag) {
                    tags.push(tag.clone())
                }
            }
        }
        return;
    }
    let id = if verify {
        super::channels::wrapped(child, &original)
    } else {
        hash_id(&k)
    };
    v["id"] = json!(id);
    v["coverChannelId"] = json!(child);
    v["lines"] = json!([line]);
    index.insert(k, output.len());
    output.push(v);
}
fn list_item(v: &V) -> V {
    let mut out = json!({});
    for k in [
        "id",
        "title",
        "author",
        "tags",
        "duration",
        "durationSec",
        "description",
        "cover",
        "coverChannelId",
        "tier",
        "pinned",
        "pixels",
        "badge",
        "studio",
        "visionSummary",
    ] {
        if let Some(f) = v.get(k) {
            out[k] = f.clone()
        }
    }
    let ls = v["lines"].as_array().cloned().unwrap_or_default();
    out["lineCount"] = json!(ls.len());
    out["sources"] = json!(
        ls.iter()
            .map(|s| s["channelName"].as_str().unwrap_or(string(&s["channelId"])))
            .collect::<Vec<_>>()
    );
    out
}
pub fn remember(hash: [u8; 32], entries: Vec<V>) -> Vec<V> {
    let mut guard = GROUPS.lock().unwrap();
    let mut out = vec![];
    for item in entries {
        if guard.len() >= 4000 {
            guard.clear()
        }
        out.push(list_item(&item));
        guard.insert((hash, text(&item["id"])), item);
    }
    out
}
fn valid_lines(channels: &[V], item: &V) -> Vec<V> {
    item["lines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|l| l["alive"] != false && channels.iter().any(|c| c["id"] == l["channelId"]))
        .cloned()
        .collect()
}
fn public_lines(lines: &[V]) -> Vec<V> {
    lines.iter().enumerate().map(|(i,l)|{
 let name=l["channelName"].as_str().unwrap_or(string(&l["channelId"]));
 let label=if num(&l["pixels"],0)>0{format!("{name} · {}P",l["pixels"])}else{name.to_owned()};
 json!({"index":i,"channelId":l["channelId"],"channelName":name,"itemId":l["itemId"],"label":label})
 }).collect()
}
pub async fn resolve(
    net: &Transport,
    children: &[&V],
    cfg: &V,
    row: V,
    a: &Action<'_>,
    origin: &str,
) -> Net<V> {
    let mut lines = row["lines"].as_array().cloned().ok_or(MISSING)?;
    if !a.source.is_empty() {
        lines.sort_by_key(|line| line["channelId"] != a.source)
    }
    let mut last = MISSING;
    for candidate in &lines {
        let child = string(&candidate["channelId"]);
        let Some(c) = children.iter().find(|c| c["id"] == child) else {
            continue;
        };
        let target = text(&candidate["itemId"]);
        let q = Action { id: &target, ..*a };
        let mut v = match single(net, c, &q).await {
            Ok(data) => data,
            Err(e) => {
                last = e;
                continue;
            }
        };
        if blocked(&v, c) || blocked(&v, cfg) {
            continue;
        }
        if a.kind == "play" {
            if let Err(e) = check_play(c, &v) {
                last = e;
                continue;
            }
            v["proxyChannelId"] = json!(child);
            v["activeSource"] = json!(child);
            v["activeSourceName"] = c["name"].clone();
            v["lines"] = json!(public_lines(&lines));
        } else {
            filter(&mut v, c, origin);
            v["id"] = json!(a.id);
            if let Some(rows) = v["related"].as_array_mut() {
                for r in rows {
                    r["id"] = json!(wrapped(child, string(&r["id"])))
                }
            }
            v["lines"] = json!(public_lines(&lines));
        }
        return Ok(v);
    }
    Err(last)
}
pub async fn restored(
    net: &Transport,
    all: &[V],
    cfg: &V,
    a: &Action<'_>,
    origin: &str,
    children: &[&V],
) -> Net<V> {
    let hit = GROUPS
        .lock()
        .unwrap()
        .get(&(group_key(all, cfg), a.id.to_string()))
        .cloned();
    let row = if let Some(row) = hit {
        row
    } else {
        let [child, item] = unwrap_id(a.id)?;
        let c = children.iter().find(|c| c["id"] == child).ok_or(DENY)?;
        json!({"lines":[{"channelId":child,"itemId":item,"channelName":c["name"]}]})
    };
    resolve(net, children, cfg, row, a, origin).await
}
fn number(v: &V) -> f64 {
    v.as_f64()
        .or_else(|| string(v).parse().ok())
        .filter(|x| x.is_finite())
        .unwrap_or(0.)
}
pub(super) fn score(v: &V, rules: &V) -> f64 {
    let pinned = if v["pinned"] == true { 100000. } else { 0. };
    let tier = match string(&v["tier"]) {
        "S" => 30000.,
        "A" => 20000.,
        "B" => 10000.,
        _ => 0.,
    };
    let s = &v["visionScore"];
    let visual = if s.is_object() {
        number(&s["faceScore"]) * 120.
            + number(&s["bodyScore"]) * 70.
            + number(&s["sharpnessScore"]) * 30.
            + if s["faceVisible"] == true { 150. } else { 0. }
    } else {
        (if v["ruleScore"].is_null() {
            super::rule_score::score(v, rules) as f64
        } else {
            number(&v["ruleScore"])
        }) * 10.
    };
    let pixels = match num(&v["pixels"], 0) {
        1080.. => 200.,
        720.. => 100.,
        _ => 0.,
    };
    let actor = norm(if string(&v["actor"]).is_empty() {
        string(&v["author"])
    } else {
        string(&v["actor"])
    });
    let title = norm(string(&v["title"]));
    let boost = rules["boosted"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|w| norm(string(w)))
        .any(|s| !s.is_empty() && (actor == s || title.contains(&s)));
    pinned
        + tier
        + visual
        + pixels
        + (number(&v["speed"]) / 500.).round().min(80.)
        + number(&v["manualOrder"])
        + if boost { 250. } else { 0. }
}
pub(super) fn non_real_text(s: &str) -> bool {
    static NON_REAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:^|[^a-z0-9])(?:ai|aigc|deepfake|sora)(?:$|[^a-z0-9])|AI\s*(?:创意|短剧|漫剧|换脸|魔改|生成|原创|动画|视频|合成|去衣|写真|制作|绘图)|糖心短剧|漫剧|动漫|里番|3D动画|H漫|黄漫|漫画|CG动画|二次元|韩漫|日漫|换脸|数字人"#).unwrap()
    });
    NON_REAL.is_match(s)
}

pub(super) fn pool(doc: &V, all: &[V], c: &V, origin: &str) -> Net<Vec<V>> {
    let rules = &doc["actorRules"];
    let mut entries = vec![];
    for row in doc["items"].as_array().ok_or(BAD)? {
        let who = norm(string(&row["actor"]));
        if row["tier"] == "rejected"
            || num(&row["pixels"], 0) < 720
            || blocked(row, c)
            || (!who.is_empty()
                && rules["blocked"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|n| norm(string(n)) == who))
        {
            continue;
        }
        let labels =
            norm(&json!([row["title"], row["tags"], row["actor"], row["studio"]]).to_string());
        if non_real_text(&labels) {
            continue;
        }
        let mut lines = valid_lines(all, row);
        lines.sort_by(|a, b| {
            num(&b["pixels"], 0)
                .cmp(&num(&a["pixels"], 0))
                .then_with(|| number(&b["speed"]).total_cmp(&number(&a["speed"])))
        });
        if lines.is_empty() {
            continue;
        }
        let mut clean = json!({});
        for k in [
            "title",
            "id",
            "studio",
            "tags",
            "duration",
            "durationSec",
            "cover",
            "pinned",
            "pixels",
        ] {
            clean[k] = row[k].clone()
        }
        if !clean["tags"].is_array() {
            clean["tags"] = json!([])
        }
        clean["author"] = json!(
            row["actor"]
                .as_str()
                .filter(|w| !w.is_empty())
                .unwrap_or(string(&row["studio"]))
        );
        clean["tier"] = json!(row["tier"].as_str().unwrap_or("pending"));
        clean["pinned"] = json!(row["pinned"] == true);
        let pic = row["coverChannelId"]
            .as_str()
            .filter(|h| !h.is_empty())
            .unwrap_or(string(&lines[0]["channelId"]));
        clean["coverChannelId"] = json!(pic);
        if let Ok(c) = get(all, pic) {
            rewrite(c, &mut clean, origin)
        }
        let label = if row["pinned"] == true {
            "置顶".into()
        } else {
            match string(&row["tier"]) {
                "S" | "A" | "B" => format!("{}级", string(&row["tier"])),
                _ => String::new(),
            }
        };
        let quality = if num(&row["pixels"], 0) >= 1080 {
            "1080P"
        } else {
            "720P"
        };
        clean["badge"] = json!(
            [&label, quality]
                .into_iter()
                .filter(|v| !v.is_empty())
                .collect::<Vec<&str>>()
                .join(" · ")
        );
        if row["visionScore"].is_object() {
            let mut info = json!({});
            for key in ["faceScore", "bodyScore", "sharpnessScore", "faceVisible"] {
                info[key] = row["visionScore"][key].clone()
            }
            clean["visionSummary"] = info
        }
        clean["lines"] = json!(lines);
        entries.push((score(row, rules), clean))
    }
    entries.sort_by(|a, b| b.0.total_cmp(&a.0));
    Ok(entries.into_iter().map(|(_, row)| row).collect())
}
pub async fn curated(net: &Transport, all: &[V], cfg: &V, a: &Action<'_>, origin: &str) -> Net<V> {
    let file = super::curated_store::path()?;
    let doc = tokio::task::spawn_blocking(move || super::curated_store::read(&file))
        .await
        .map_err(|_| BAD)??;
    let children = sources(all, cfg);
    let active = children.iter().copied().cloned().collect::<Vec<_>>();
    let data = pool(&doc, &active, cfg, origin)?;
    if a.kind == "categories" {
        let mut counts = std::collections::BTreeMap::<String, u64>::new();
        for v in &data {
            let s = string(&v["studio"]);
            if !s.is_empty() {
                *counts.entry(s.to_string()).or_default() += 1;
            }
        }
        let mut cats = vec![];
        for (id, title) in [
            ("all", "全部精选"),
            ("tier_s", "S级 · 颜值露脸"),
            ("tier_a", "A级 · 极致身材"),
            ("uhd", "1080P 超清"),
        ] {
            let count = data.iter().filter(|x| curated_category(x, id)).count();
            cats.push(json!({"id":id,"name":title,"count":count}));
        }
        for (name, count) in counts {
            cats.push(json!({"name":name,"count":count,"id":format!("studio:{name}")}))
        }
        return Ok(json!(cats));
    }
    if a.kind == "list" {
        let filtered = data
            .iter()
            .filter(|v| curated_category(v, a.category) && matches(v, a.query))
            .map(list_item)
            .collect();
        return Ok(slice(filtered, a));
    }
    let row = data.iter().find(|row| row["id"] == a.id).ok_or(MISSING)?;
    if a.kind == "play" {
        return resolve(net, &children, cfg, row.clone(), a, origin).await;
    }
    let mut detail = list_item(row);
    detail["episodes"] = json!([{"ep":"1","title":"正片"}]);
    detail["lines"] = json!(public_lines(row["lines"].as_array().unwrap()));
    detail["related"] = json!(
        data.iter()
            .filter(|v| v["id"] != a.id)
            .take(12)
            .map(list_item)
            .collect::<Vec<_>>()
    );
    Ok(detail)
}
fn curated_category(v: &V, category: &str) -> bool {
    match category {
        "tier_s" => v["tier"] == "S",
        "tier_a" => v["tier"] == "A",
        "uhd" => num(&v["pixels"], 0) >= 1080,
        _ => category
            .strip_prefix("studio:")
            .is_none_or(|s| v["studio"] == s),
    }
}
#[cfg(test)]
mod score_tests {
    use super::*;
    #[test]
    fn score_uses_author_and_fallback_rule_score() {
        let rules = json!({"boosted":["Alice"],"blocked":[]});
        let item = json!({"title":"Sample recording","author":"Alice","pixels":1080,"lines":[{"alive":true}]});
        assert_eq!(score(&item, &rules), 1400.0);
        let explicit = json!({"author":"Alice","ruleScore":0});
        assert_eq!(score(&explicit, &rules), 250.0);
    }
}
