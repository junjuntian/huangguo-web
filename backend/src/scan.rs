use std::collections::HashSet;
// A single coordinator owns the on-disk scan cursor. The public pool is
// atomically replaced before advancing the cursor. Replaying a partially
// committed batch is safe because a source/item pair identifies a line.
use super::*;
use channels::*;
use media::*;
use quality::*;
use sha1::Sha1;
use std::sync::{
    LazyLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::task::JoinSet;
use upstream::*;

static STOP: AtomicBool = AtomicBool::new(false);
static REPORT: LazyLock<Mutex<V>> =
    LazyLock::new(|| Mutex::new(json!({"running":false,"phase":"idle"})));

fn report() -> V {
    REPORT.lock().unwrap().clone()
}
fn snapshot(v: &V) {
    *REPORT.lock().unwrap() = v.clone()
}
fn paths() -> Net<(PathBuf, PathBuf, PathBuf)> {
    let file = super::curated_store::path()?;
    let base = file.parent().ok_or(BAD)?;
    let mut images = PathBuf::from(config("HG_CURATED_FRAMES_DIR", ""));
    if images.as_os_str().is_empty() {
        images = base.join("curated-frames");
    }
    let marker = file.with_added_extension("scan.json");
    Ok((file, images, marker))
}
fn channel_config(all: &[V], id: &str) -> Net<V> {
    let c = get(all, id)?;
    if matches!(
        string(&c["adapter"]),
        "curated" | "aggregate" | "official-link"
    ) {
        return Err(DENY);
    }
    Ok(c.clone())
}
fn allowed(c: &V, row: &V) -> bool {
    if string(&row["title"]).is_empty() || text(&row["id"]).is_empty() || blocked(row, c) {
        return false;
    }
    static FILTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:^|[^\p{L}0-9])(?:ai|aigc|deepfake|sora|3d|cg|h漫)(?:$|[^\p{L}0-9])|AI(?:绘画|换脸|创作|生成|合成|动画|视频|写真)|漫剧|动漫|里番|漫画|二次元|虚拟人|卡通|动画|数字人").unwrap()
    });
    !FILTER.is_match(
        &json!([row["title"], row["author"], row["description"], row["tags"]]).to_string(),
    )
}
fn identity(v: &V) -> String {
    json!([v["channelId"], v["itemId"]]).to_string()
}
fn stable(key: &str, row: &V) -> String {
    use sha1::Digest;
    let pre = format!(
        "{key}|{}:{}",
        string(&row["channelId"]),
        string(&row["itemId"])
    );
    format!("cur_{}", &hex::encode(Sha1::digest(pre))[..12])
}
fn merge(rows: &mut Vec<V>, mut candidate: V, actor_rules: &V) -> Net<bool> {
    let title = composite::key(string(&candidate["title"]));
    let id = stable(&title, &candidate);
    let pixels = num(&candidate["pixels"], 0);
    let speed = num(&candidate["speed"], 0);
    let line = json!({"channelId":candidate["channelId"],"channelName":candidate["channelName"],"itemId":candidate["itemId"],"pixels":pixels,"speed":speed,"alive":true});
    let same_origin = |row: &V| {
        identity(row) == identity(&candidate)
            || row["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|l| identity(l) == identity(&candidate))
    };
    let index = rows
        .iter()
        .position(same_origin)
        .or_else(|| rows.iter().position(|r| equivalent(r, &candidate)));
    if let Some(i) = index {
        let row = &mut rows[i];
        if !row["lines"].is_array() {
            row["lines"] = json!([{"channelId":row["channelId"],"itemId":text(&row["itemId"]),"channelName":row["channelName"],"alive":true,"speed":row["speed"],"pixels":row["pixels"]}]);
        }
        let lines = row["lines"].as_array_mut().ok_or(BAD)?;
        if let Some(saved) = lines.iter_mut().find(|l| identity(l) == identity(&line)) {
            saved["alive"] = json!(true);
            saved["speed"] = json!(speed);
            saved["pixels"] = json!(num(&saved["pixels"], 0).max(pixels));
        } else {
            lines.push(line)
        }
        lines.sort_by_key(|l| {
            std::cmp::Reverse((
                l["alive"] != false,
                num(&l["pixels"], 0),
                num(&l["speed"], 0),
            ))
        });
        row["pixels"] = json!(num(&row["pixels"], 0).max(pixels));
        row["speed"] = json!(num(&row["speed"], 0).max(speed));
        if let Some(tags) = candidate["tags"].as_array() {
            let mut merged = Vec::new();
            for tag in row["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(tags.iter())
            {
                if !merged.contains(tag) {
                    merged.push(tag.clone());
                }
            }
            merged.truncate(20);
            row["tags"] = json!(merged);
        }
        if row.get("actor").is_none() && !string(&candidate["actor"]).is_empty() {
            row["actor"] = candidate["actor"].clone();
        }
        if string(&row["cover"]).is_empty() && !string(&candidate["cover"]).is_empty() {
            row["cover"] = candidate["cover"].clone();
            row["coverChannelId"] = candidate["channelId"].clone();
        }
        row["ruleScore"] = json!(super::rule_score::score(row, actor_rules));
        // Preserve the existing review timestamp when merging scan results.
        return Ok(true);
    }
    if rows.iter().any(|r| r["id"] == id) {
        return Err(BAD);
    }
    candidate["id"] = json!(id);
    candidate["lines"] = json!([line]);
    candidate["key"] = json!(title);
    candidate["tier"] = json!("pending");
    candidate["pinned"] = json!(false);
    candidate["manualOrder"] = json!(0);
    candidate["visionScore"] = V::Null;
    candidate["ruleScore"] = json!(super::rule_score::score(&candidate, actor_rules));
    candidate["createdAt"] = json!(now());
    candidate["updatedAt"] = candidate["createdAt"].clone();
    rows.push(candidate);
    Ok(false)
}

fn candidate(c: &V, row: &V) -> Option<V> {
    if !allowed(c, row) {
        return None;
    }
    let id = text(&row["id"]);
    if segment(&id).is_err() {
        return None;
    }
    let mut v = json!({"itemId":id,"channelId":c["id"],"channelName":c["name"],"coverChannelId":c["id"],"title":row["title"],"author":row["author"],"actor":row["author"],"tags":row["tags"],"studio":row["studio"]});
    let pic = string(&row["cover"]);
    v["cover"] = if !pic.is_empty()
        && parse_media(pic).is_ok_and(|u| Policy::media(c).is_ok_and(|p| p.check(&u).is_ok()))
    {
        json!(pic)
    } else {
        json!("")
    };
    Some(v)
}
fn frames_root() -> Net<PathBuf> {
    Ok(paths()?.1)
}
fn write_image(dir: &Path, name: &str, image: &[u8]) -> Net<()> {
    use std::io::Write;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|_| BAD)?;
    let mut f = tempfile::NamedTempFile::new_in(dir).map_err(|_| BAD)?;
    f.write_all(image).map_err(|_| BAD)?;
    f.as_file().sync_all().map_err(|_| BAD)?;
    f.persist(dir.join(name)).map_err(|_| BAD)?;
    Ok(())
}
fn persist(p: &Path, d: &V) -> Net<()> {
    save(p, d).map_err(|_| (500, "扫描保存失败"))
}
fn append_sample(state: &mut V, mut item: V, sample: Sample, folder: &Path) -> Net<&'static str> {
    if num(&sample.meta["pixels"], 0) < 720 || sample.meta["duration"].as_f64().unwrap_or(0.) < 60.
    {
        return Ok("droppedLowRes");
    }
    let id = stable(&composite::key(string(&item["title"])), &item);
    item["durationSec"] = json!(sample.meta["duration"].as_f64().ok_or(BAD)?.round() as u64);
    for field in ["pixels", "speed", "hashes"] {
        item[field] = sample.meta[field].clone()
    }
    let filenames = [format!("{id}_1.jpg"), format!("{id}_2.jpg")];
    item["frames"] = json!(filenames);
    let actor_rules = state["actorRules"].clone();
    let items = state["items"].as_array_mut().ok_or(BAD)?;
    if merge(items, item, &actor_rules)? {
        return Ok("mergedDup");
    }
    for (name, data) in filenames.iter().zip(&sample.frames) {
        write_image(folder, name, data)?;
    }
    Ok("kept")
}
async fn collect_one(net: &Transport, c: &V, category: &str, page: u64) -> Net<V> {
    let _permit = slot().await?;
    let query = Action {
        kind: "list",
        category,
        query: "",
        page,
        size: 36,
        id: "",
        ep: "1",
        source: "",
    };
    tokio::time::timeout(Duration::from_secs(20), single(net, c, &query))
        .await
        .map_err(|_| BAD)?
}
async fn analyze(net: Transport, c: V, v: V) -> Net<Sample> {
    let permit = slot().await?;
    let act = Action {
        kind: "play",
        category: "all",
        page: 1,
        size: 36,
        query: "",
        id: string(&v["itemId"]),
        ep: "1",
        source: "",
    };
    let play = tokio::time::timeout(Duration::from_secs(16), single(&net, &c, &act))
        .await
        .map_err(|_| BAD)??;
    if !play["proxyChannelId"].is_null() && play["proxyChannelId"] != c["id"] {
        return Err(DENY);
    }
    inspect(&net, &c, string(&play["url"]), permit).await
}
fn count(status: &mut V, field: &str) {
    status[field] = json!(num(&status[field], 0) + 1);
}
fn finish_scan(db: &Path, checkpoint: &V) -> Net<V> {
    super::curated_store::update(db, |doc| {
        let scanned = num(&checkpoint["status"]["processed"], 0);
        let bad = num(&checkpoint["status"]["droppedLowRes"], 0)
            + num(&checkpoint["status"]["droppedDead"], 0);
        let n = doc["items"]
            .as_array()
            .ok_or(BAD)?
            .iter()
            .filter(|r| r["tier"] != "rejected")
            .count();
        doc["scanMeta"] = json!({"lastScanAt":now(),"scannedCount":num(&doc["scanMeta"]["scannedCount"],0)+scanned,"keptCount":n,"droppedCount":num(&doc["scanMeta"]["droppedCount"],0)+bad});
        Ok(doc.clone())
    })
}

struct Job {
    sources: Vec<V>,
    doc: V,
    checkpoint: V,
    db: PathBuf,
    frames: PathBuf,
    marker: PathBuf,
}
impl Job {
    fn restore(opts: &V, all: &[V]) -> Net<Self> {
        Self::restore_local(opts, all, paths()?)
    }
    fn restore_local(opts: &V, all: &[V], paths: (PathBuf, PathBuf, PathBuf)) -> Net<Self> {
        let (db, frames, marker) = paths;
        let mut doc = super::curated_store::read(&db)?;
        if !doc["items"].is_array() {
            return Err(BAD);
        }
        let old = load(&marker, V::Null).map_err(|_| BAD)?;
        let pending = matches!(
            string(&old["status"]["phase"]),
            "stopped" | "interrupted" | "collecting" | "probing" | "failed"
        );
        let resume = pending && opts["resume"] != false;
        let options = if resume { &old["options"] } else { opts };
        let max = num(&options["targetCount"], 1500).clamp(10, 3000);
        let subset = options["sources"].as_array().cloned().unwrap_or_default();
        let mut sources = vec![];
        for c in all {
            let id = string(&c["id"]);
            if (!subset.is_empty() && subset.iter().any(|k| k == id)
                || subset.is_empty()
                    && matches!(
                        id,
                        "hkdoll" | "tangxin" | "md91" | "dnz" | "jkun" | "taohua"
                    ))
                && channel_config(all, id).is_ok()
            {
                sources.push(c.clone())
            }
        }
        if sources.is_empty() {
            return Err(UNCONFIGURED);
        }
        let mut normalized = json!({"targetCount":max,"sources":sources.iter().map(|c|c["id"].clone()).collect::<Vec<_>>()});
        if options["maxCandidates"].is_number() {
            normalized["maxCandidates"] = json!(num(&options["maxCandidates"], max).clamp(1, max));
        }
        if options["concurrency"].is_number() {
            normalized["concurrency"] = json!(num(&options["concurrency"], 2).clamp(1, 2));
        }
        let options = normalized;
        let stamp = hex::encode(Sha256::digest(json!(sources).to_string()));
        let mut checkpoint = if resume {
            if old["fingerprint"] != stamp || old["options"] != options || !old["queue"].is_array()
            {
                return Err((409, "来源配置已变化，请重新扫描"));
            }
            old
        } else {
            json!({"options":options,"fingerprint":stamp,"cursor":0,"page":1,"sourceIndex":0,"queue":[],"status":{"running":true,"phase":"collecting","targetCount":max,"collected":0,"processed":0,"kept":0,"droppedDead":0,"droppedLowRes":0,"mergedDup":0,"startedAt":now(),"currentTitle":"","finishedAt":null,"error":""}})
        };
        checkpoint["status"]["running"] = json!(true);
        checkpoint["status"]["finishedAt"] = V::Null;
        checkpoint["status"]["error"] = json!("");
        let collected = num(&checkpoint["sourceIndex"], 0) >= sources.len() as u64
            || checkpoint["queue"].as_array().map_or(0, Vec::len)
                >= num(&options["maxCandidates"], max) as usize;
        checkpoint["status"]["phase"] = json!(if collected { "probing" } else { "collecting" });
        if !doc["actorRules"].is_object() {
            if !doc["actorRules"].is_null() {
                return Err(BAD);
            }
            doc["actorRules"] = json!({})
        }
        Ok(Self {
            sources,
            doc,
            checkpoint,
            db,
            frames,
            marker,
        })
    }
    fn checkpoint(&self) -> Net<()> {
        persist(&self.marker, &self.checkpoint)?;
        snapshot(&self.checkpoint["status"]);
        Ok(())
    }
    async fn gather(&mut self, net: &Transport) -> Net<()> {
        let limit = num(
            &self.checkpoint["options"]["maxCandidates"],
            num(&self.checkpoint["options"]["targetCount"], 0),
        ) as usize;
        let quota = limit.div_ceil(self.sources.len());
        let mut seen: HashSet<String> = self.checkpoint["queue"]
            .as_array()
            .ok_or(BAD)?
            .iter()
            .map(identity)
            .collect();
        while !STOP.load(Ordering::Acquire) && seen.len() < limit {
            let n = num(&self.checkpoint["sourceIndex"], 0) as usize;
            let Some(c) = self.sources.get(n) else { break };
            let page = num(&self.checkpoint["page"], 1);
            let result = collect_one(net, c, "all", page).await;
            let mut added = 0;
            let mut quota_reached = false;
            if let Ok(ref rows) = result {
                let previous = self.checkpoint["queue"]
                    .as_array()
                    .ok_or(BAD)?
                    .iter()
                    .filter(|x| x["channelId"] == c["id"])
                    .count();
                for row in rows["items"].as_array().into_iter().flatten() {
                    if previous + added >= quota || seen.len() >= limit {
                        break;
                    }
                    if let Some(candidate) = candidate(c, row)
                        && seen.insert(identity(&candidate))
                    {
                        self.checkpoint["queue"]
                            .as_array_mut()
                            .ok_or(BAD)?
                            .push(candidate);
                        added += 1
                    }
                }
                quota_reached = previous + added >= quota;
            }
            self.checkpoint["status"]["collected"] = json!(seen.len());
            if result.is_err() {
                count(&mut self.checkpoint["status"], "sourceErrors");
            }
            if quota_reached
                || (added == 0 && page >= 3)
                || page >= 64
                || result
                    .as_ref()
                    .ok()
                    .is_some_and(|v| page >= num(&v["pagecount"], 64))
            {
                self.checkpoint["sourceIndex"] = json!(n + 1);
                self.checkpoint["page"] = json!(1);
            } else {
                self.checkpoint["page"] = json!(page + 1);
            }
            self.checkpoint()?;
        }
        if !STOP.load(Ordering::Acquire) {
            self.checkpoint["status"]["phase"] = json!("probing");
            self.checkpoint()?;
        }
        Ok(())
    }
    async fn execute(&mut self, net: Transport) -> Net<()> {
        self.checkpoint()?;
        if self.checkpoint["status"]["phase"] == "collecting" {
            self.gather(&net).await?;
        }
        while !STOP.load(Ordering::Acquire) {
            let pos = num(&self.checkpoint["cursor"], 0) as usize;
            let input = self.checkpoint["queue"].as_array().ok_or(BAD)?;
            if pos >= input.len() {
                break;
            }
            let mut workers = JoinSet::new();
            let concurrency =
                num(&self.checkpoint["options"]["concurrency"], 2).clamp(1, 2) as usize;
            let batch = input[pos..]
                .iter()
                .take(concurrency)
                .cloned()
                .collect::<Vec<_>>();
            self.checkpoint["status"]["currentTitle"] = batch[0]["title"].clone();
            snapshot(&self.checkpoint["status"]);
            for (index, r) in batch.iter().enumerate() {
                let c = channel_config(&self.sources, string(&r["channelId"]))?.clone();
                let t = net.clone();
                let v = r.clone();
                workers.spawn(async move { (index, analyze(t, c, v).await) });
            }
            let mut outcomes = (0..batch.len())
                .map(|_| Err(BAD))
                .collect::<Vec<Net<Sample>>>();
            while let Some(v) = workers.join_next().await {
                if let Ok((i, r)) = v {
                    outcomes[i] = r
                }
            }
            let db = self.db.clone();
            self.doc = super::curated_store::update(&db, |doc| {
                for (r, res) in batch.into_iter().zip(outcomes) {
                    let field = match res {
                        Ok(sample) => append_sample(doc, r, sample, &self.frames)?,
                        Err(_) => "droppedDead",
                    };
                    count(&mut self.checkpoint["status"], field);
                    count(&mut self.checkpoint["status"], "processed");
                    count(&mut self.checkpoint, "cursor");
                }
                Ok(doc.clone())
            })?;
            self.checkpoint()?;
        }
        if STOP.load(Ordering::Acquire) {
            return Ok(());
        }
        self.doc = finish_scan(&self.db, &self.checkpoint)?;
        Ok(())
    }
}
static RUN: AtomicBool = AtomicBool::new(false);
struct Running;
impl Drop for Running {
    fn drop(&mut self) {
        RUN.store(false, Ordering::Release)
    }
}
pub fn recover() {
    let Ok((_, _, p)) = paths() else { return };
    if let Ok(doc) = load(&p, V::Null)
        && doc["status"].is_object()
    {
        let mut v = doc["status"].clone();
        if v["running"] == true {
            v["running"] = json!(false);
            v["phase"] = json!("interrupted");
        }
        snapshot(&v);
    }
}
async fn frame_data(path: &str) -> Net<Vec<u8>> {
    let name = path.rsplit('/').next().ok_or(DENY)?;
    if name.len() > 112
        || !name.strip_suffix(".jpg").is_some_and(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
    {
        return Err(DENY);
    }
    let root = frames_root()?;
    let f = root.join(name);
    let stat = tokio::fs::symlink_metadata(&f).await.map_err(|_| MISSING)?;
    if !stat.is_file() || stat.len() > 4194304 {
        return Err(DENY);
    }
    let data = tokio::fs::read(f).await.map_err(|_| MISSING)?;
    if !data.starts_with(&[255, 216, 255]) {
        return Err(BAD);
    }
    Ok(data)
}
pub async fn preview(path: &str, method: &str) -> ResultHttp {
    if !matches!(method, "GET" | "HEAD") {
        return Err((405, "方法不允许"));
    }
    let image = frame_data(path).await?;
    Ok(reply(
        200,
        "image/jpeg",
        "private, no-store",
        if method == "HEAD" { Vec::new() } else { image },
    ))
}
pub fn list(raw: &str) -> ResultHttp {
    let (db, _, _) = paths()?;
    let doc = super::curated_store::read(&db)?;
    let result = super::curated_admin::list(&doc, raw, report()).ok_or(BAD)?;
    Ok(json(200, result))
}
pub async fn handle(path: &str, method: &str, body: &[u8]) -> ResultHttp {
    match (path, method) {
        ("/api/admin/curated/scan/status", "GET") => Ok(json(200, report())),
        ("/api/admin/curated/scan/stop", "POST") => {
            STOP.store(true, Ordering::Release);
            Ok(json(200, json!({"status":report()})))
        }
        ("/api/admin/curated/scan/start", "POST") => {
            if RUN
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
                .is_err()
            {
                return Ok(json(200, json!({"started":false,"status":report()})));
            }
            let running = Running;
            STOP.store(false, Ordering::Release);
            let opts: V = if body.is_empty() {
                json!({})
            } else {
                serde_json::from_slice(body).map_err(|_| BAD)?
            };
            let mut job = tokio::task::spawn_blocking(move || Job::restore(&opts, &candidates()?))
                .await
                .map_err(|_| BAD)??;
            let state = job.checkpoint["status"].clone();
            snapshot(&state);
            tokio::spawn(async move {
                let _running = running;
                let net = Transport::default();
                #[cfg(test)]
                let net = BROWSER_NET.get().cloned().unwrap_or(net);
                let result = job.execute(net).await;
                let status = &mut job.checkpoint["status"];
                status["phase"] = json!(if result.is_err() {
                    "failed"
                } else if STOP.load(Ordering::Acquire) {
                    "stopped"
                } else {
                    "finished"
                });
                status["running"] = json!(false);
                status["finishedAt"] = json!(now());
                status["currentTitle"] = json!("");
                if result.is_err() {
                    status["error"] = json!("扫描未完成，检查本地目录和配置后续扫");
                }
                if job.checkpoint().is_err() {
                    job.checkpoint["status"]["error"] = json!("无法保存断点");
                    snapshot(&job.checkpoint["status"])
                }
            });
            Ok(json(200, json!({"started":true,"status":state})))
        }
        _ => Err(MISSING),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_candidate_rule_score_matches_node() {
        let mut rows = Vec::new();
        let mut candidate = line("1");
        candidate["pixels"] = json!(1080);
        merge(&mut rows, candidate, &json!({})).unwrap();
        assert_eq!(rows[0]["ruleScore"], json!(70));
    }

    #[test]
    fn merge_fills_missing_metadata_and_unions_tags() {
        let mut rows = Vec::new();
        let mut first = line("1");
        first["hashes"] = sample(1080, 120.0, 0).meta["hashes"].clone();
        first["duration"] = json!(120.0);
        first["tags"] = json!(["a", "b"]);
        first.as_object_mut().unwrap().remove("actor");
        first["cover"] = json!("");
        merge(&mut rows, first, &json!({})).unwrap();
        let mut second = line("2");
        second["hashes"] = sample(1080, 120.0, 0).meta["hashes"].clone();
        second["duration"] = json!(120.0);
        second["channelId"] = json!("fixture2");
        second["tags"] = json!(["b", "c"]);
        second["actor"] = json!("performer");
        second["cover"] = json!("https://example.invalid/cover.jpg");
        assert!(merge(&mut rows, second, &json!({"boosted":["performer"]})).unwrap());
        assert_eq!(rows[0]["ruleScore"], json!(81));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["tags"], json!(["a", "b", "c"]));
        assert_eq!(rows[0]["actor"], json!("performer"));
        assert_eq!(rows[0]["cover"], json!("https://example.invalid/cover.jpg"));
        assert_eq!(rows[0]["coverChannelId"], json!("fixture2"));
    }
    fn sample(pixels: u64, seconds: f64, flips: usize) -> Sample {
        let mut hash = [255u8; 32];
        for i in 0..flips {
            hash[i / 8] ^= 1 << (i % 8);
        }
        Sample {
            meta: json!({"pixels":pixels,"duration":seconds,"speed":123,"hashes":["00".repeat(32),hex::encode(hash)]}),
            frames: [vec![255, 216, 255, 1], vec![255, 216, 255, 2]],
        }
    }
    fn line(k: &str) -> V {
        json!({"itemId":k,"channelId":"fixture","title":"Sample recording","channelName":"demo","tags":[],"actor":"demo"})
    }
    fn opts() -> V {
        json!({"targetCount":10,"sources":["fixture"]})
    }
    fn source_cfg() -> V {
        json!({"adapter":"static-json","id":"fixture","name":"sample","inlineItems":[["1","Sample recording"]],"mediaBase":"http://mock.invalid","allowedMediaHosts":["mock.invalid"],"playTemplate":"http://mock.invalid/probe5.m3u8"})
    }
    #[tokio::test]
    async fn bounded_micro_scan_preserves_target_and_limits_collection() {
        let root = tempfile::tempdir().unwrap();
        let mut c = source_cfg();
        c["inlineItems"] = json!([
            ["1", "First recording"],
            ["2", "Second recording"],
            ["3", "Third recording"]
        ]);
        let options = json!({"targetCount":2378,"maxCandidates":2,"concurrency":1,"sources":["fixture"],"resume":false});
        let mut job = Job::restore_local(&options, &[c], paths_at(root.path())).unwrap();
        job.gather(&Transport::default()).await.unwrap();
        assert_eq!(job.checkpoint["queue"].as_array().unwrap().len(), 2);
        assert_eq!(job.checkpoint["status"]["targetCount"], 2378);
        assert_eq!(job.checkpoint["status"]["phase"], "probing");
        assert_eq!(job.checkpoint["options"]["concurrency"], 1);
    }
    fn paths_at(p: &Path) -> (PathBuf, PathBuf, PathBuf) {
        (
            p.join("pool.json"),
            p.join("images"),
            p.join("progress.json"),
        )
    }
    #[tokio::test]
    #[ignore = "needs isolated TS fixture and probe"]
    async fn collect_and_sample_real_media() {
        let root = tempfile::tempdir().unwrap();
        let mut c = source_cfg();
        c["demoMedia"] = json!(true);
        let net = network_tests::fixture(&c, Arc::default()).await;
        let mut job =
            Job::restore_local(&opts(), std::slice::from_ref(&c), paths_at(root.path())).unwrap();
        job.execute(net.clone()).await.unwrap();
        assert_eq!(job.checkpoint["status"]["processed"], 1);
        assert_eq!(job.checkpoint["status"]["droppedLowRes"], 1);
        let mut data = quality::inspect(
            &net,
            &c,
            "http://mock.invalid/probe5.m3u8",
            slot().await.unwrap(),
        )
        .await
        .unwrap();
        // The real sample is intentionally low-res. Inject only the admission
        // boundary for this storage test. The end-to-end run above rejects it.
        data.meta["pixels"] = json!(720);
        assert_eq!(
            append_sample(&mut job.doc, line("jpeg"), data, &job.frames).unwrap(),
            "kept"
        );
        for frame in job.doc["items"][0]["frames"].as_array().unwrap() {
            let jpg = fs::read(job.frames.join(string(frame))).unwrap();
            assert!(jpg.starts_with(&[255, 216, 255]) && jpg.ends_with(&[255, 217]));
        }
    }
    #[test]
    fn gates_hash_merge_and_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let mut doc = json!({"items":[],"actorRules":{}});
        for (p, d) in [(719, 60.), (720, 59.99)] {
            assert_eq!(
                append_sample(&mut doc, line("test"), sample(p, d, 0), tmp.path()).unwrap(),
                "droppedLowRes"
            );
        }
        assert_eq!(
            append_sample(&mut doc, line("a"), sample(720, 60., 0), tmp.path()).unwrap(),
            "kept"
        );
        let mut first = doc["items"][0].clone();
        first["tier"] = json!("A");
        first["visionScore"] = json!(83);
        doc["items"][0] = first.clone();
        for _ in 0..2 {
            assert_eq!(
                append_sample(&mut doc, line("b"), sample(1080, 61., 16), tmp.path()).unwrap(),
                "mergedDup"
            );
        }
        assert_eq!(doc["items"][0]["tier"], "A");
        assert_eq!(doc["items"][0]["visionScore"], 83);
        assert_eq!(doc["items"][0]["lines"].as_array().unwrap().len(), 2);
        assert_eq!(doc["items"][0]["pixels"], 1080);
        assert_eq!(doc["items"][0]["lines"][0]["itemId"], "b");
        assert_eq!(
            append_sample(&mut doc, line("c"), sample(720, 60., 17), tmp.path()).unwrap(),
            "kept"
        );
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 4);
        assert_eq!(doc["items"].as_array().unwrap().len(), 2);
        let p = paths_at(tmp.path());
        persist(&p.0, &doc).unwrap();
        assert_eq!(load(&p.0, V::Null).unwrap(), doc);
        assert!(candidate(&source_cfg(), &json!({"id":"a","title":"AI生成动画"})).is_none());
    }
    #[test]
    fn restart_keeps_cursor_and_rejects_changed_sources() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths_at(root.path());
        let config = source_cfg();
        let mut job =
            Job::restore_local(&opts(), std::slice::from_ref(&config), paths.clone()).unwrap();
        job.checkpoint["queue"] = json!([line("a"), line("b")]);
        job.checkpoint["cursor"] = json!(1);
        job.checkpoint["sourceIndex"] = json!(1);
        job.checkpoint["status"]["phase"] = json!("stopped");
        persist(&paths.2, &job.checkpoint).unwrap();
        drop(job);
        let resumed =
            Job::restore_local(&opts(), std::slice::from_ref(&config), paths.clone()).unwrap();
        assert_eq!(resumed.checkpoint["cursor"], 1);
        assert_eq!(resumed.checkpoint["status"]["phase"], "probing");
        assert_eq!(resumed.checkpoint["queue"][1]["itemId"], "b");
        let mut changed = config;
        changed["allowedMediaHosts"] = json!(["different.invalid"]);
        assert!(matches!(
            Job::restore_local(&opts(), &[changed], paths),
            Err((409, _))
        ));
    }
    #[tokio::test]
    async fn offline_adapter_failures_finish() {
        let root = tempfile::tempdir().unwrap();
        let mut c = source_cfg();
        c["playTemplate"] = json!("http://mock.invalid/fail");
        let mut job =
            Job::restore_local(&opts(), std::slice::from_ref(&c), paths_at(root.path())).unwrap();
        let edited = json!({"items":[{"id":"manual","tier":"rejected","ruleScore":42}],"actorRules":{"boosted":["x"]}});
        persist(&job.db, &edited).unwrap();
        let net = network_tests::fixture(&c, Arc::default()).await;
        job.execute(net).await.unwrap();
        assert_eq!(job.checkpoint["status"]["processed"], 1);
        assert_eq!(job.checkpoint["status"]["droppedDead"], 1);
        assert_eq!(job.checkpoint["cursor"], 1);
        let saved = load(&job.db, V::Null).unwrap();
        assert_eq!(saved["items"], edited["items"]);
        assert_eq!(saved["actorRules"], edited["actorRules"]);
    }
    #[tokio::test]
    async fn corrupt_curated_file_is_not_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let mut c = source_cfg();
        c["playTemplate"] = json!("http://mock.invalid/fail");
        let paths = paths_at(root.path());
        let mut job = Job::restore_local(&opts(), std::slice::from_ref(&c), paths.clone()).unwrap();
        let bytes = b"{broken";
        fs::write(&job.db, bytes).unwrap();
        let net = network_tests::fixture(&c, Arc::default()).await;
        assert!(job.execute(net).await.is_err());
        assert_eq!(fs::read(&job.db).unwrap().as_slice(), bytes);
        assert!(Job::restore_local(&opts(), &[c], paths).is_err());
        assert_eq!(fs::read(&job.db).unwrap().as_slice(), bytes);
    }
    #[tokio::test]
    async fn malformed_actor_rules_are_not_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let mut c = source_cfg();
        c["playTemplate"] = json!("http://mock.invalid/fail");
        let paths = paths_at(root.path());
        let mut job = Job::restore_local(&opts(), std::slice::from_ref(&c), paths.clone()).unwrap();
        let bytes = br#"{"items":[],"actorRules":["bad"]}"#;
        fs::write(&job.db, bytes).unwrap();
        assert!(Job::restore_local(&opts(), std::slice::from_ref(&c), paths).is_err());
        let net = network_tests::fixture(&c, Arc::default()).await;
        assert!(job.execute(net).await.is_err());
        assert_eq!(fs::read(&job.db).unwrap().as_slice(), bytes);
    }

    #[test]
    fn final_write_races_review() {
        for i in 0..12 {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("curated.json");
            super::super::curated_store::update(&path, |doc| {
                doc["items"] = json!([{"id":"x","tier":"pending","actor":"before","studio":"before","pinned":false,"manualOrder":0,"pixels":1080}]);
                doc["actorRules"] = json!({"boosted":["keep"],"blocked":[]});
                Ok(())
            }).unwrap();
            let gate = std::sync::Arc::new(std::sync::Barrier::new(3));
            let p1 = path.clone();
            let g1 = gate.clone();
            let scan = std::thread::spawn(move || {
                g1.wait();
                if i % 2 == 0 {
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                finish_scan(
                    &p1,
                    &json!({"status":{"processed":1,"droppedLowRes":0,"droppedDead":0}}),
                )
                .unwrap();
            });
            let p2 = path.clone();
            let g2 = gate.clone();
            let review = std::thread::spawn(move || {
                g2.wait();
                if i % 2 == 1 {
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                super::super::curated_admin::review_at(&p2, "x", &json!({"tier":"rejected","actor":"","studio":"","pinned":true,"manualOrder":8})).unwrap();
            });
            gate.wait();
            scan.join().unwrap();
            review.join().unwrap();
            let saved = super::super::curated_store::read(&path).unwrap();
            assert_eq!(saved["items"][0]["tier"], "rejected");
            assert_eq!(saved["items"][0]["manualReviewed"], true);
            assert_eq!(saved["items"][0]["actor"], "");
            assert_eq!(saved["items"][0]["studio"], "");
            assert_eq!(saved["items"][0]["pinned"], true);
            assert_eq!(saved["items"][0]["manualOrder"], json!(8.0));
            assert_eq!(
                saved["actorRules"],
                json!({"boosted":["keep"],"blocked":[]})
            );
            assert_eq!(saved["scanMeta"]["scannedCount"], 1);
        }
    }
}
