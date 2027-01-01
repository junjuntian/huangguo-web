//! Native adapter for the reviewed release. Read only deployment-supplied
//! protocol settings; no plugin loader or implicit alternative origins.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use channels::*;
use md5::{Digest as OldDigest, Md5};
use media::*;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use upstream::*;

fn profile(c: &V) -> Net<V> {
    let p = if c["profile"].is_object() {
        c["profile"].clone()
    } else if let Some(path) = env::var_os("HG_YEGUO_PROFILE_FILE") {
        let f = fs::File::open(path).map_err(|_| UNCONFIGURED)?;
        serde_json::from_reader(std::io::Read::take(f, 65536)).map_err(|_| UNCONFIGURED)?
    } else {
        serde_json::from_str(&config("HG_YEGUO_PROFILE", "")).map_err(|_| UNCONFIGURED)?
    };
    if !p["appParams"].is_object()
        || ["signKey", "apiKey", "apiIv"]
            .iter()
            .any(|k| string(&p[*k]).is_empty())
    {
        return Err(UNCONFIGURED);
    }
    Ok(p)
}
fn signature(b: &V, secret: &str) -> Net<String> {
    let mut pairs = vec![];
    for (name, v) in b.as_object().ok_or(BAD)? {
        if name == "sign" || name == "_ver" || v.is_null() {
            continue;
        }
        let mut value = if v.is_boolean() {
            v.to_string()
        } else {
            text(v)
        };
        if name == "data" {
            value = value.replace(' ', "+");
        }
        pairs.push(format!("{name}={value}"));
    }
    pairs.sort_by(|x, y| x.split('=').next().cmp(&y.split('=').next()));
    let raw = pairs.join("&") + secret;
    Ok(hex::encode(Md5::digest(hex::encode(Sha256::digest(raw)))))
}
fn envelope(p: &V, v: V) -> Net<V> {
    if text(&v["errcode"]) != "0" {
        return Err(BAD);
    }
    if v["sign"].as_str().is_some_and(|s| s.is_empty()) {
        return Err(BAD);
    }
    if !v["sign"].is_null() && signature(&v, string(&p["signKey"]))? != v["sign"] {
        return Err(BAD);
    }
    let cipher = STANDARD
        .decode(string(&v["data"]).replace(' ', "+"))
        .map_err(|_| BAD)?;
    let plain = unpad(
        string(&p["apiKey"]).as_bytes(),
        string(&p["apiIv"]).as_bytes(),
        &cipher,
    )?;
    let decoded: V = serde_json::from_slice(&plain).map_err(|_| BAD)?;
    if text(&decoded["status"]) != "1" {
        return Err(DENY);
    }
    let data = &decoded["data"];
    if !data.is_object() {
        return Err(BAD);
    }
    Ok(data.clone())
}
async fn call(net: &Transport, c: &V, path: &str, params: V) -> Net<V> {
    let p = profile(c)?;

    let mut fields = p["appParams"].clone();
    fields
        .as_object_mut()
        .ok_or(BAD)?
        .extend(params.as_object().ok_or(BAD)?.clone());
    let body = {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in fields.as_object().ok_or(BAD)? {
            if !v.is_null() {
                form.append_pair(k, &text(v));
            }
        }
        form.finish().into_bytes()
    };
    let primary = c["site"]
        .as_str()
        .or_else(|| p["sites"][0].as_str())
        .ok_or(UNCONFIGURED)?;
    let mut sites = vec![primary];
    if let Some(mirror) = c["backupSite"].as_str().or_else(|| p["sites"][1].as_str()) {
        sites.push(mirror)
    }
    for site in sites {
        let addr = absolute(site, &format!("/api.php{path}"))?;
        let get = async {
            let policy = Policy::api(&addr)?;
            let mut headers = HeaderMap::new();
            if let Some(ua) = p["userAgent"].as_str() {
                headers.insert("user-agent", ua.parse().map_err(|_| BAD)?);
            }
            let r = net
                .fetch(
                    &policy,
                    &addr,
                    reqwest::Method::POST,
                    headers,
                    Some(Payload {
                        content_type: "application/x-www-form-urlencoded",
                        bytes: body.clone(),
                    }),
                )
                .await?;
            require_success(&r)?;
            let value =
                serde_json::from_slice(&bounded(r, 4 * 1024 * 1024).await?).map_err(|_| BAD)?;
            envelope(&p, value)
        };
        match get.await {
            Err(BAD) => continue,
            r => return r,
        }
    }
    Err(BAD)
}

static COVERS: LazyLock<Mutex<HashMap<[u8; 32], Instant>>> = LazyLock::new(Mutex::default);
fn cover_id(c: &V, url: &str) -> [u8; 32] {
    Sha256::digest(format!("{c}\n{url}")).into()
}
pub fn is_cover(c: &V, url: &str) -> bool {
    c["adapter"] == "yeguo"
        && COVERS
            .lock()
            .unwrap()
            .get(&cover_id(c, url))
            .is_some_and(|v| v.elapsed() < Duration::from_secs(3600))
}
pub fn image(c: &V, url: &str, bytes: Vec<u8>) -> Net<Vec<u8>> {
    if !is_cover(c, url) {
        return Err(DENY);
    }
    let p = profile(c)?;
    let decode = |key: &str| STANDARD.decode(string(&p[key])).map_err(|_| BAD);
    unpad(&decode("imageKey")?, &decode("imageIv")?, &bytes)
}
fn normalize(c: &V, row: &V) -> Option<V> {
    let id = text(if row["video_id"].is_null() {
        &row["id"]
    } else {
        &row["video_id"]
    });
    let title = string(&row["title"])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() || segment(&id).is_err() {
        return None;
    }
    let link = string(&row["cover"]);
    let cover = if link.is_empty() {
        row["social_cover"]
            .as_str()
            .unwrap_or(string(&row["share_cover"]))
    } else {
        link
    };
    let mut out = metadata(&id, &title, "");
    if let Ok(u) = parse(cover)
        && Policy::media(c).and_then(|p| p.check(&u)).is_ok()
    {
        let mut known = COVERS.lock().unwrap();
        if known.len() >= 4096
            && let Some(old) = known.iter().min_by_key(|r| r.1).map(|r| *r.0)
        {
            known.remove(&old);
        }
        known.insert(cover_id(c, cover), Instant::now());
        out["cover"] = json!(cover);
    }
    let mut tags = vec![];
    for t in row["tags"].as_array().into_iter().flatten() {
        let name = if t.is_string() {
            string(t)
        } else {
            ["name", "title", "tag"]
                .iter()
                .map(|k| string(&t[*k]))
                .find(|s| !s.is_empty())
                .unwrap_or("")
        };
        if !name.is_empty() && !tags.contains(&name) {
            tags.push(name)
        }
    }
    out["tags"] = json!(tags);
    out["description"] = json!(row["description"].as_str().unwrap_or(string(&row["intro"])));
    let n = num(&row["episode_count"], num(&row["episodes"], 0));
    if n > 0 {
        out["duration"] = json!(format!("{n} 集"))
    }
    Some(out)
}
fn rows(c: &V, v: &V) -> Vec<V> {
    let mut ids = std::collections::HashSet::new();
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| normalize(c, v))
        .filter(|v| ids.insert(v["id"].clone()))
        .take(100)
        .collect()
}
fn unlocked(d: &V) -> Vec<&V> {
    let mut eps: Vec<_> = d["episodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| !text(&e["id"]).is_empty() && e["access"]["can_play"] != false)
        .collect();
    eps.sort_by_key(|e| num(&e["sort"], 0));
    eps
}
pub async fn run(net: &Transport, c: &V, a: &Action<'_>) -> Net<V> {
    Policy::media(c)?;
    if a.kind == "categories" {
        return Ok(
            json!([{"id":"all","name":"探索"},{"id":"rank","name":"排行榜"},{"id":"original","name":"原创"}]),
        );
    }
    if a.kind == "list" {
        let page = a.page.max(1);
        let mut fields = json!({"page":page,"limit":20});
        let path = if !a.query.trim().is_empty() {
            fields["keyword"] = json!(a.query.trim());
            fields["tab"] = json!("video");
            "/api/search/result"
        } else {
            match a.category {
                "all" | "explore" | "" => "/api/theater/exploreList",
                "rank" => {
                    fields["rank"] = json!("week");
                    "/api/theater/videoRank"
                }
                "original" => "/api/theater/originalList",
                _ => return Err(MISSING),
            }
        };
        let d = call(net, c, path, fields).await?;
        let data = rows(c, &d["list"]);
        let n = num(&d["total"], 0);
        let more = d["has_more"].as_bool().unwrap_or_else(|| {
            if n > 0 {
                page.saturating_mul(20) < n
            } else {
                data.len() >= 20
            }
        });
        let pages = if more {
            page.saturating_add(1).max(n.div_ceil(20))
        } else {
            page
        };
        return Ok(listing(
            data,
            page,
            20,
            if n > 0 {
                n
            } else {
                d["list"].as_array().map_or(0, Vec::len) as u64
            },
            pages,
        ));
    }
    let id = segment(a.id)?;
    let d = call(
        net,
        c,
        "/api/playlet/detail",
        json!({"video_id":id,"episode_id":0,"related_limit":10}),
    )
    .await?;
    let eps = unlocked(&d);
    if a.kind == "detail" {
        let mut row = normalize(c, &d).ok_or(MISSING)?;
        row["episodes"]=json!(eps.iter().enumerate().map(|(i,e)|json!({"ep":(i+1).to_string(),"title":e["title"].as_str().filter(|s|!s.is_empty()).map(str::to_owned).unwrap_or_else(||format!("第{}集",num(&e["sort"],(i+1)as u64)))})).collect::<Vec<_>>());
        row["related"] = json!(rows(c, &d["related_list"]));
        return Ok(row);
    }
    if a.kind != "play" {
        return Err(MISSING);
    }
    let n =
        a.ep.parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .ok_or(DENY)?;
    let target = eps.get(n).ok_or(DENY)?;
    let data = call(
        net,
        c,
        "/api/playlet/play",
        json!({"playlet_id":id,"video_id":id,"episode_id":text(&target["id"])}),
    )
    .await?;
    if data["access"]["can_play"] == false {
        return Err(DENY);
    }
    let stream = data["video_lines"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| string(&v["url"]))
        .find(|s| parse(s).is_ok())
        .unwrap_or(string(&data["video_url"]));
    let policy = Policy::media(c)?;
    for link in [stream, string(&data["video_url_h265"])] {
        if !link.starts_with("https://")
            || !link
                .split(['?', '#'])
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .ends_with(".m3u8")
        {
            continue;
        }
        policy.check(&parse(link)?)?;
        return Ok(json!({"url":link,"preferProxy":true}));
    }
    Err(DENY)
}
#[cfg(test)]
mod tests {
    use super::*;
    use network_tests::{HOME, fixture};
    #[tokio::test]
    async fn issued_cover_proxy_decrypts_instead_of_streaming_ciphertext() {
        let c = json!({"id":"fruit-image","adapter":"yeguo","allowedMediaHosts":["mock.invalid"],"profile":{"appParams":{},"signKey":"test","apiKey":"test","apiIv":"test","imageKey":STANDARD.encode([b'k';16]),"imageIv":STANDARD.encode([b'i';16])}});
        let url = format!("{HOME}/fruit-cover");
        assert!(!is_cover(&c, &url));
        normalize(&c, &json!({"id":1,"title":"Cover","cover":url})).unwrap();
        let net = fixture(&c, Arc::default()).await;
        let response = proxy(
            &net,
            &c,
            &url,
            "/proxy",
            &HeaderMap::new(),
            false,
            &mut None,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(
            network_tests::bytes(response).await,
            b"\x89PNG\r\n\x1a\nsynthetic-image"
        );
        assert!(!is_cover(&c, "https://other.invalid/image"));
        assert!(image(&c, "https://other.invalid/image", vec![]).is_err());
    }
    async fn verify(v: V) {
        let net = fixture(&v, Arc::default()).await;
        let c = json!({"id":"fruit","name":"sample","adapter":"yeguo","site":HOME,"allowedMediaHosts":["cdn.invalid"],"profile":v["profile"]});
        let mut a = Action {
            kind: "list",
            category: "all",
            query: "",
            page: 1,
            size: 20,
            id: "7",
            ep: "1",
            source: "",
        };
        let result = run(&net, &c, &a).await.unwrap();
        assert_eq!(result["items"][0]["title"], "Demo");
        assert_eq!(result["pagecount"], 2);
        a.query = "Demo";
        assert_eq!(run(&net, &c, &a).await.unwrap()["items"][0]["id"], "7");
        a.kind = "detail";
        let info = run(&net, &c, &a).await.unwrap();
        assert_eq!(info["episodes"].as_array().unwrap().len(), 1);
        assert_eq!(info["episodes"][0]["title"], "Open");
        a.kind = "play";
        let out = run(&net, &c, &a).await.unwrap();
        assert_eq!(out["url"], "https://cdn.invalid/demo.m3u8");
        assert!(out["preferProxy"] == true);
        a.ep = "2";
        assert_eq!(run(&net, &c, &a).await.unwrap_err(), DENY);
        let mut b = v["responses"]["play"].clone();
        b["sign"] = json!("incorrect");
        assert!(envelope(&v["profile"], b).is_err());
    }
    #[tokio::test]
    async fn synthetic_release() {
        use aes::cipher::{BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
        use network_tests::rand_bytes;
        let key = hex::encode(rand_bytes::<8>());
        let iv = hex::encode(rand_bytes::<8>());
        let p = json!({"appParams":{},"apiKey":key,"apiIv":iv,"signKey":hex::encode(rand_bytes::<16>())});
        let mut v = json!({"profile":p,"responses":{}});
        let row = json!({"video_id":7,"title":"Demo","episodes":[{"id":72,"sort":2,"title":"Open","access":{"can_play":true}},{"id":71,"sort":1,"access":{"can_play":false}}]});
        let list = json!({"list":[row],"has_more":true,"total":40});
        for (route, body) in [
            ("exploreList", list.clone()),
            ("result", list),
            ("detail", row),
            ("play", json!({"video_url":"https://cdn.invalid/demo.m3u8"})),
        ] {
            let bytes =
                cbc::Encryptor::<aes::Aes128>::new_from_slices(key.as_bytes(), iv.as_bytes())
                    .unwrap()
                    .encrypt_padded_vec_mut::<Pkcs7>(
                        json!({"status":1,"data":body}).to_string().as_bytes(),
                    );
            let mut reply = json!({"errcode":0,"data":STANDARD.encode(bytes)});
            reply["sign"] = json!(signature(&reply, string(&p["signKey"])).unwrap());
            v["responses"][route] = reply;
        }
        verify(v).await
    }
    #[tokio::test]
    #[ignore = "driven by backend/compare-fruit.mjs using an isolated fixture"]
    async fn pinned_adapter_contract() {
        let path = env::var("PHASE5_FIXTURE").unwrap();
        let v: V = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        verify(v).await
    }
}
