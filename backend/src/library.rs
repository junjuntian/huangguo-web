use super::*;
pub fn identity(u: &V) -> String {
    json!([
        u["role"],
        string(&u["username"]).to_lowercase(),
        string(&u["createdAt"])
    ])
    .to_string()
}
pub fn request(dir: &Path, u: &V, change: Option<V>) -> ResultHttp {
    let account = hex::encode(Sha256::digest(identity(u)));
    let file = dir.join(format!("{account}.json"));
    let mut data = load(&file, json!({"favorites":[],"history":[],"episodes":{}}))
        .map_err(|_| (502, "读取失败"))?;
    if !data["favorites"].is_array() || !data["history"].is_array() || !data["episodes"].is_object()
    {
        return Err((502, "读取失败"));
    }
    let Some(change) = change else {
        let mut view = json!({"account":account});
        view.as_object_mut()
            .unwrap()
            .extend(data.as_object().unwrap().clone());
        return Ok(json(200, view));
    };
    if change["account"] != account {
        return Err((409, "登录账号已切换"));
    }
    if !apply(&mut data, &change) {
        return Err((400, "记录格式无效"));
    }
    save(&file, &data).map_err(|_| (502, "写入失败"))?;
    Ok(json(200, json!({"ok":true})))
}
fn valid(s: &str, max: usize) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= max
}
fn apply(data: &mut V, c: &V) -> bool {
    let action = string(&c["action"]);
    match action {
        "clearHistory" => {
            data["history"] = json!([]);
            data["episodes"] = json!({});
            return true;
        }
        "clearFavorites" => {
            data["favorites"] = json!([]);
            return true;
        }
        _ => {}
    }
    let item = &c["item"];
    let id = string(&item["vod_id"]);
    if !valid(id, 1024) {
        return false;
    }
    let mut meta = json!({"vod_id":id});
    for (k, n) in [
        ("vod_name", 512),
        ("vod_pic", 4096),
        ("vod_remarks", 256),
        ("vod_score", 32),
    ] {
        let mut v = match &item[k] {
            V::Number(num) if num.as_f64() != Some(0.) => num.to_string(),
            other => string(other).to_owned(),
        };
        if v.is_empty() && k == "vod_name" {
            v = id.into()
        }
        meta[k] = json!(String::from_utf16_lossy(
            &v.encode_utf16().take(n).collect::<Vec<_>>()
        ));
    }
    let favorite = matches!(action, "favorite" | "unfavorite");
    let list = data[if favorite { "favorites" } else { "history" }]
        .as_array_mut()
        .unwrap();
    list.retain(|x| x["vod_id"] != id);
    if favorite {
        if action == "favorite" {
            meta["addedAt"] = json!(Utc::now().timestamp_millis());
            list.insert(0, meta);
            list.truncate(300)
        }
        return true;
    }
    if action == "removeHistory" {
        data["episodes"]
            .as_object_mut()
            .unwrap()
            .retain(|_, x| x["vod_id"] != id);
        return true;
    }
    let ep = string(&item["ep"]);
    if action != "progress"
        || !valid(ep, 128)
        || ["time", "duration"]
            .iter()
            .any(|&k| item[k].as_u64().is_none_or(|x| x > 9007199254740991))
    {
        return false;
    }
    let record = json!({"vod_id":id,"ep":ep,"time":item["time"],"duration":item["duration"],"updatedAt":Utc::now().timestamp_millis()});
    meta.as_object_mut()
        .unwrap()
        .extend(record.as_object().unwrap().clone());
    list.insert(0, meta);
    list.truncate(200);
    let eps = data["episodes"].as_object_mut().unwrap();
    let key = json!([id, ep]).to_string();
    eps.shift_remove(&key);
    eps.insert(key, record);
    if eps.len() > 600 {
        let first = eps.keys().next().unwrap().clone();
        eps.shift_remove(&first);
    }
    true
}

#[test]
fn retention_and_episode_order() {
    let mut state = json!({"favorites":[],"history":[],"episodes":{}});
    for i in 0..=600 {
        let item = json!({"vod_id":i.to_string(),"ep":"A","time":12,"duration":80});
        for action in ["favorite", "progress"] {
            assert!(apply(&mut state, &json!({"action":action,"item":item})));
        }
    }
    assert_eq!(state["favorites"].as_array().unwrap().len(), 300);
    assert_eq!(state["history"].as_array().unwrap().len(), 200);
    assert_eq!(state["episodes"].as_object().unwrap().len(), 600);
    assert_eq!(state["favorites"][0]["vod_id"], "600");
    assert!(
        state["episodes"]
            .get(json!(["0", "A"]).to_string())
            .is_none()
    );
}

#[tokio::test]
async fn external_cover_round_trip_and_replay_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let user = json!({"role":"user","username":"fixture","createdAt":"test"});
    let account = hex::encode(Sha256::digest(identity(&user)));
    let picture =
        "https://viewer.invalid/api/custom/sample/proxy?url=https%3A%2F%2Fcdn.invalid%2Fimage.jpg";
    for cover in ["", picture] {
        let change = json!({"account":account,"action":"progress","item":{"vod_id":"custom:sample:one","ep":"1","time":12,"duration":80,"vod_pic":cover}});
        assert_eq!(
            request(dir.path(), &user, Some(change)).unwrap().status(),
            200
        );
        let response = request(dir.path(), &user, None).unwrap();
        let data: V = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(data["history"][0]["vod_pic"], cover);
        assert_eq!(data["history"].as_array().unwrap().len(), 1);
    }
}
