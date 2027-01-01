use super::*;

fn stats(items: &[V]) -> V {
    let mut s = json!({"total": items.len(), "pending":0, "S":0, "A":0, "B":0, "rejected":0, "uhdCount":0, "hdCount":0});
    for item in items {
        let tier = item["tier"]
            .as_str()
            .filter(|x| !x.is_empty())
            .unwrap_or("pending");
        if let Some(n) = s.get(tier).and_then(V::as_u64) {
            s[tier] = json!(n + 1);
        }
        if tier != "rejected" {
            let pixels = item["pixels"].as_f64().unwrap_or(0.0);
            let k = if pixels >= 1080.0 {
                Some("uhdCount")
            } else if pixels >= 720.0 {
                Some("hdCount")
            } else {
                None
            };
            if let Some(k) = k {
                s[k] = json!(s[k].as_u64().unwrap() + 1);
            }
        }
    }
    s
}

pub fn list(doc: &V, raw: &str, scan_status: V) -> Option<V> {
    let items = doc["items"].as_array()?;
    if items.iter().any(|v| !v.is_object()) {
        return None;
    }
    let rules = if doc["actorRules"].is_null() {
        json!({"boosted":[],"blocked":[]})
    } else if doc["actorRules"].is_object() {
        doc["actorRules"].clone()
    } else {
        return None;
    };
    let mut q = std::collections::HashMap::new();
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()).into_owned() {
        q.entry(k).or_insert(v);
    }
    let filter = q
        .get("filter")
        .filter(|s| !s.is_empty())
        .map(String::as_str)
        .unwrap_or("pending");
    let source = q.get("source").map(String::as_str).unwrap_or("");
    let needle = q
        .get("q")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let number = |key: &str, default: i64| {
        q.get(key)
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| *n != 0)
            .unwrap_or(default)
    };
    let page = number("page", 1).max(1) as usize;
    let size = number("size", 30).clamp(1, 100) as usize;
    let min_pixels = number("minPixels", 0);
    let mut rows: Vec<&V> = items
        .iter()
        .filter(|it| {
            let tier = it["tier"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("pending");
            if filter != "all" && tier != filter {
                return false;
            }
            if min_pixels > 0 && it["pixels"].as_f64().unwrap_or(0.0) < min_pixels as f64 {
                return false;
            }
            if !source.is_empty()
                && !it["lines"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|l| l["channelId"].as_str() == Some(source)))
            {
                return false;
            }
            if !needle.is_empty() {
                let tags = it["tags"]
                    .as_array()
                    .map(|a| a.iter().filter_map(V::as_str).collect::<Vec<_>>().join(" "))
                    .unwrap_or_default();
                let hay = format!(
                    "{}\n{}\n{}\n{}\n{}",
                    string(&it["title"]),
                    string(&it["actor"]),
                    string(&it["studio"]),
                    string(&it["code"]),
                    tags
                )
                .to_lowercase();
                if !hay.contains(&needle) {
                    return false;
                }
            }
            true
        })
        .collect();
    rows.sort_by(|a, b| {
        composite::score(b, &rules)
            .partial_cmp(&composite::score(a, &rules))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let total = rows.len();
    let pagecount = (total.saturating_add(size - 1) / size).max(1);
    let start = page.saturating_sub(1).saturating_mul(size);
    let output: Vec<V> = rows
        .into_iter()
        .skip(start)
        .take(size)
        .map(|it| {
            let mut row = (*it).clone();
            row["effectiveScore"] = json!(composite::score(it, &rules));
            row
        })
        .collect();
    Some(json!({
        "items": output, "total": total, "page": page, "pagecount": pagecount, "size": size,
        "stats": stats(items), "actorRules": rules, "scanMeta": doc["scanMeta"].clone(), "scanStatus": scan_status
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_and_pages() {
        let d = json!({"items":[
            {"id":"one","title":"Alpha","pixels":1080,"ruleScore":0,"lines":[{"channelId":"x"}]},
            {"id":"two","title":"Alpha","tier":"A","pixels":720,"ruleScore":0,"lines":[{"channelId":"x"}]},
            {"id":"three","title":"Beta","tier":"rejected","pixels":1080}
        ],"actorRules":{"boosted":[],"blocked":[]}});
        let r = list(
            &d,
            "filter=all&source=x&minPixels=720&q=alpha&size=1&page=2",
            json!({}),
        )
        .unwrap();
        assert_eq!(r["total"], 2);
        assert_eq!(r["pagecount"], 2);
        assert_eq!(r["items"][0]["id"], "one");
        assert_eq!(r["stats"]["uhdCount"], 1);
        assert_eq!(r["stats"]["hdCount"], 1);
        let pending = list(&d, "", json!({})).unwrap();
        assert_eq!(pending["total"], 1);
        assert!(list(&json!({"items":[],"actorRules":[]}), "", json!({})).is_none());
    }
}

use super::upstream::{BAD, Net};
use std::path::Path;

fn js_truthy(v: &V) -> bool {
    match v {
        V::Null => false,
        V::Bool(b) => *b,
        V::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
        V::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn js_string(v: &V) -> String {
    match v {
        V::Null => "null".into(),
        V::String(s) => s.clone(),
        V::Bool(b) => b.to_string(),
        V::Number(n) => n.to_string(),
        V::Object(_) => "[object Object]".into(),
        V::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
    }
}
fn js_text(v: &V) -> String {
    if js_truthy(v) {
        js_string(v)
    } else {
        String::new()
    }
}
fn js_number(v: &V) -> f64 {
    let n = match v {
        V::Null => 0.0,
        V::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        V::Number(n) => n.as_f64().unwrap_or(0.0),
        V::String(_) | V::Array(_) => {
            let s = js_string(v);
            let s = s.trim();
            if s.is_empty() {
                0.0
            } else if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                u64::from_str_radix(hex, 16)
                    .map(|n| n as f64)
                    .unwrap_or(0.0)
            } else if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
                u64::from_str_radix(bin, 2).map(|n| n as f64).unwrap_or(0.0)
            } else if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
                u64::from_str_radix(oct, 8).map(|n| n as f64).unwrap_or(0.0)
            } else if s == "Infinity" || s == "+Infinity" {
                f64::INFINITY
            } else if s == "-Infinity" {
                f64::NEG_INFINITY
            } else if s.to_ascii_lowercase().contains("inf") {
                0.0
            } else {
                s.parse::<f64>().unwrap_or(0.0)
            }
        }
        _ => 0.0,
    };
    if n.is_nan() { 0.0 } else { n }
}

pub fn review_at(path: &Path, id: &str, patch: &V) -> Net<V> {
    super::curated_store::update(path, |doc| {
        let rules = doc["actorRules"].clone();
        let items = doc["items"].as_array_mut().ok_or(BAD)?;
        let row = items
            .iter_mut()
            .find(|r| r["id"].as_str() == Some(id))
            .ok_or((404, "未找到该精选条目"))?;
        if patch.is_null() {
            return Err((400, "Cannot read properties of null (reading 'tier')"));
        }
        let mut prev = json!({"tier":row["tier"], "pinned":js_truthy(&row["pinned"]), "actor":row["actor"], "studio":row["studio"], "manualOrder":if js_truthy(&row["manualOrder"]) { row["manualOrder"].clone() } else { json!(0) }});
        for key in ["tier", "actor", "studio"] {
            if row.get(key).is_none() {
                prev.as_object_mut().unwrap().remove(key);
            }
        }
        if let Some(tier) = patch.get("tier") {
            if !["S", "A", "B", "pending", "rejected"]
                .iter()
                .any(|x| tier.as_str() == Some(*x))
            {
                return Err((400, "无效的档位"));
            }
            row["tier"] = tier.clone();
            row["manualReviewed"] = json!(true);
        }
        if let Some(v) = patch.get("pinned") {
            row["pinned"] = json!(js_truthy(v));
        }
        for key in ["actor", "studio"] {
            if let Some(v) = patch.get(key) {
                row[key] = json!(
                    js_text(v)
                        .trim()
                        .chars()
                        .scan(0, |n, ch| {
                            *n += ch.len_utf16();
                            if *n <= 60 { Some(ch) } else { None }
                        })
                        .collect::<String>()
                );
            }
        }
        if let Some(v) = patch.get("manualOrder") {
            row["manualOrder"] = json!(js_number(v));
        }
        row["ruleScore"] = json!(super::rule_score::score(row, &rules));
        row["updatedAt"] = json!(now());
        let item = row.clone();
        Ok(json!({"item":item,"prev":prev,"stats":stats(items)}))
    })
}

pub fn actor_at(path: &Path, body: &V) -> Net<V> {
    if body.is_null() {
        return Err((
            400,
            "Cannot destructure property 'actor' of 'object null' as it is null.",
        ));
    }
    let name = if js_truthy(&body["actor"]) {
        js_text(&body["actor"])
    } else {
        String::new()
    };
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err((400, "演员名不能为空"));
    }
    let action = body["action"].as_str().unwrap_or("");
    if !["boost", "block", "clear"].contains(&action) {
        return Err((400, "无效的演员规则操作"));
    }
    super::curated_store::update(path, |doc| {
        let rules = &mut doc["actorRules"];
        for key in ["boosted", "blocked"] {
            let mut values = if rules[key].is_null() {
                Vec::new()
            } else {
                rules[key].as_array().ok_or(BAD)?.clone()
            };
            values.retain(|v| js_text(v).trim().to_lowercase() != name.to_lowercase());
            if (key == "boosted" && action == "boost") || (key == "blocked" && action == "block") {
                values.push(json!(name));
            }
            rules[key] = json!(values);
        }
        let rules = rules.clone();
        let items = doc["items"].as_array_mut().ok_or(BAD)?;
        for item in items.iter_mut() {
            item["ruleScore"] = json!(super::rule_score::score(item, &rules));
        }
        Ok(json!({"actorRules":rules, "stats":stats(items)}))
    })
}
fn import_nonreal(row: &V) -> bool {
    let actor = if js_truthy(&row["actor"]) {
        js_text(&row["actor"])
    } else {
        js_text(&row["author"])
    };
    let studio = js_text(&row["studio"]);
    let title = js_text(&row["title"]);
    let tags = row["tags"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|v| {
                    if v.is_null() {
                        String::new()
                    } else {
                        js_string(v)
                    }
                })
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    let labels = format!("{} {} {} {}", title, tags, actor, studio);
    let probe =
        json!({"title":title,"tags":row["tags"],"description":format!("{} {}", actor, studio)});
    super::media::blocked(&probe, &V::Null) || super::composite::non_real_text(&labels)
}

pub fn import_at(path: &Path, body: &V) -> Net<V> {
    if body.is_null() {
        return Err((400, "Cannot read properties of null (reading 'records')"));
    }
    let records = body
        .as_array()
        .or_else(|| body["records"].as_array())
        .cloned()
        .unwrap_or_default();
    super::curated_store::update_if(path, |doc| {
        let items = doc["items"].as_array_mut().ok_or(BAD)?;
        let (mut updated, mut skipped) = (0, 0);
        for rec in &records {
            if !rec.is_object() && !rec.is_array() {
                skipped += 1;
                continue;
            }
            let idx = (if js_truthy(&rec["id"]) {
                let id = js_text(&rec["id"]);
                items.iter().position(|x| x["id"].as_str() == Some(&id))
            } else {
                None
            })
            .or_else(|| {
                if js_truthy(&rec["code"]) {
                    let code = js_text(&rec["code"]).to_uppercase();
                    items
                        .iter()
                        .position(|x| js_truthy(&x["code"]) && x["code"].as_str() == Some(&code))
                } else {
                    None
                }
            })
            .or_else(|| {
                if js_truthy(&rec["normKey"]) {
                    items.iter().position(|x| x["normKey"] == rec["normKey"])
                } else {
                    None
                }
            });
            let Some(idx) = idx else {
                skipped += 1;
                continue;
            };
            let item = &mut items[idx];
            if js_truthy(&item["manualReviewed"]) {
                skipped += 1;
                continue;
            }
            if import_nonreal(item) {
                if item["tier"] != "rejected" {
                    item["tier"] = json!("rejected");
                    item["updatedAt"] = json!(now());
                    updated += 1;
                } else {
                    skipped += 1;
                }
                continue;
            }
            let face = js_number(&rec["faceScore"]).clamp(0.0, 10.0);
            let body_score = js_number(&rec["bodyScore"]).clamp(0.0, 10.0);
            let sharp = js_number(&rec["sharpnessScore"]).clamp(0.0, 10.0);
            let visible = js_truthy(&rec["faceVisible"]);
            let real = rec["isRealPerson"] != json!(false);
            let model = if js_truthy(&rec["model"]) {
                js_text(&rec["model"])
            } else {
                String::new()
            };
            item["visionScore"] = json!({"faceScore":face,"bodyScore":body_score,"sharpnessScore":sharp,"faceVisible":visible,"isRealPerson":real,"model":model,"scoredAt":now()});
            let suggested = rec["suggestedTier"]
                .as_str()
                .filter(|s| ["S", "A", "B", "rejected", "pending"].contains(s));
            let pixels = js_number(&item["pixels"]);
            if let Some(tier) = suggested {
                item["tier"] = json!(tier);
            } else if !real || sharp <= 3.0 || (!visible && body_score < 7.0) {
                item["tier"] = json!("rejected");
            } else if visible && face >= 8.0 && sharp >= 6.0 && pixels >= 720.0 {
                item["tier"] = json!("S");
            } else if body_score >= 8.0 && sharp >= 6.0 && pixels >= 720.0 {
                item["tier"] = json!("A");
            } else if (face >= 6.0 || body_score >= 6.0) && sharp >= 5.0 {
                item["tier"] = json!("B");
            }
            item["updatedAt"] = json!(now());
            updated += 1;
        }
        Ok((
            json!({"updated":updated,"skipped":skipped,"stats":stats(items)}),
            updated > 0,
        ))
    })
}
