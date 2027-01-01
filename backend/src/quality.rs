//! Playback-side quality records use the JS row schema. Neither startup nor
//! first paint waits for a playlist or a decode.
use super::*;
use downloads::{attribute, playlist, read, read_part};
use media::*;
use std::{
    collections::HashSet,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use upstream::*;

const MAX_ROWS: usize = 12_000;
static PERMITS: Semaphore = Semaphore::const_new(2);
static QUEUED: Semaphore = Semaphore::const_new(40);
pub(super) async fn slot() -> Net<tokio::sync::SemaphorePermit<'static>> {
    PERMITS.acquire().await.map_err(|_| BAD)
}
pub(super) fn clock() -> i64 {
    Utc::now().timestamp_millis()
}
pub(super) fn id_key(channel: &str, item: &str, ep: &str) -> String {
    json!([channel, item, ep]).to_string()
}
fn pair(row: &V) -> Option<[[u8; 32]; 2]> {
    let h = row["hashes"].as_array()?;
    if h.len() != 2 {
        return None;
    }
    let mut data = [[0; 32]; 2];
    for (i, part) in h.iter().enumerate() {
        hex::decode_to_slice(string(part), &mut data[i]).ok()?;
    }
    Some(data)
}
pub(super) fn equivalent(a: &V, b: &V) -> bool {
    let seconds = |x: &V| x["duration"].as_f64().or_else(|| x["durationSec"].as_f64());
    let (Some(x), Some(y), Some(l), Some(r)) = (pair(a), pair(b), seconds(a), seconds(b)) else {
        return false;
    };
    backend::same(x, y, l - r)
}
fn cache_path() -> Option<PathBuf> {
    let name = config("HG_QUALITY_CACHE", "");
    (!name.is_empty()).then(|| PathBuf::from(name))
}
#[derive(Default)]
struct Table {
    rows: HashMap<String, V>,
    pending: HashSet<String>,
    version: u64,
    saved: u64,
}
impl Table {
    fn prune(&mut self, t: i64) {
        let count = self.rows.len();
        self.rows
            .retain(|_, v| v["until"].as_i64().unwrap_or(0) > t);
        if self.rows.len() > MAX_ROWS {
            let mut keys: Vec<_> = self
                .rows
                .iter()
                .map(|(k, v)| (num(&v["until"], 0), k.clone()))
                .collect();
            keys.sort_unstable();
            for (_, k) in keys.into_iter().take(self.rows.len() - MAX_ROWS) {
                self.rows.remove(&k);
            }
        }
        if self.rows.len() != count {
            self.version += 1;
        }
    }
    fn put(&mut self, mut r: V) {
        self.prune(clock());
        if num(&r["pixels"], 0) > 0 {
            if let Some(other) = self
                .rows
                .values()
                .find(|v| num(&v["pixels"], 0) > 0 && equivalent(v, &r))
            {
                r["group"] = other["group"].clone()
            } else {
                r["group"] = json!(group_id())
            }
        }
        self.rows.insert(string(&r["key"]).to_owned(), r);
        self.version += 1;
        self.prune(clock());
    }
    fn lookup(&self, key: &str) -> Option<&V> {
        self.rows
            .get(key)
            .filter(|r| r["until"].as_i64().unwrap_or_default() > clock())
    }
}
pub(super) fn group_id() -> String {
    let mut x = [0u8; 16];
    getrandom::fill(&mut x).expect("entropy");
    x[6] = x[6] & 15 | 64;
    x[8] = x[8] & 63 | 128;
    let h = hex::encode(x);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
static CACHE: OnceLock<Mutex<Table>> = OnceLock::new();
pub(super) fn init() {
    if CACHE.get().is_some() {
        return;
    }
    let mut state = Table::default();
    if let Some(p) = cache_path() {
        let Ok(v) = load(&p, json!([])) else {
            eprintln!("quality cache unreadable");
            return;
        };
        let Some(rows) = v.as_array() else {
            eprintln!("quality cache invalid");
            return;
        };
        for row in rows {
            let key = string(&row["key"]);
            if !key.is_empty() {
                state.rows.insert(key.into(), row.clone());
            }
        }
        state.prune(clock());
    }
    if CACHE.set(Mutex::new(state)).is_err() {
        return;
    }
    tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            let Some(path) = cache_path() else { break };
            let _ = tokio::task::spawn_blocking(move || {
                let Some(store) = CACHE.get() else { return };
                let (version, records) = {
                    let mut m = store.lock().unwrap();
                    m.prune(clock());
                    if m.version == m.saved {
                        return;
                    }
                    (m.version, V::Array(m.rows.values().cloned().collect()))
                };
                if save(&path, &records).is_ok() {
                    store.lock().unwrap().saved = version;
                }
            })
            .await;
        }
    });
}
pub fn info(channel: &str, id: &str) -> V {
    let key = id_key(channel, id, "1");
    let Some(t) = CACHE.get() else { return V::Null };
    let t = t.lock().unwrap();
    t.lookup(&key)
        .filter(|r| num(&r["pixels"], 0) > 0)
        .map(|r| json!({"group":r["group"],"pixels":r["pixels"]}))
        .unwrap_or_default()
}

fn representations(text: &str, base: &url::Url) -> Net<Vec<(u64, u64, String)>> {
    let mut choices = vec![];
    let mut meta = None;
    for row in text.lines().map(str::trim) {
        if row.starts_with("#EXT-X-STREAM-INF:") {
            meta = Some(row)
        } else if !row.is_empty()
            && !row.starts_with('#')
            && let Some(m) = meta.take()
        {
            let height = attribute(m, "RESOLUTION")
                .ok()
                .and_then(|n| n.split_once('x'))
                .and_then(|(a, b)| Some(a.parse::<u64>().ok()?.min(b.parse().ok()?)))
                .unwrap_or(0);
            let rate = attribute(m, "BANDWIDTH")
                .unwrap_or("0")
                .parse()
                .unwrap_or(0);
            choices.push((height, rate, base.join(row).map_err(|_| BAD)?.to_string()));
        }
    }
    choices.sort_by_key(|(p, b, _)| std::cmp::Reverse((*p, *b)));
    Ok(choices)
}
pub(super) struct Sample {
    pub meta: V,
    pub frames: [Vec<u8>; 2],
}
struct Media {
    chunks: [Vec<u8>; 2],
    duration: f64,
    rate: u64,
    master: bool,
}
async fn fetch(net: &Transport, cfg: &V, target: &str) -> Net<Media> {
    let policy = Policy::media(cfg)?;
    let mut url = target.to_owned();
    let mut master = false;
    for _ in 0..4 {
        let response = read(net, &policy, &url).await?;
        let base = upstream::response_base(&response)?;
        let raw = bounded(response, 2 * 1024 * 1024).await?;
        let body = std::str::from_utf8(&raw).map_err(|_| BAD)?;
        if !body.trim_start().starts_with("#EXTM3U") {
            return Err(BAD);
        }
        if let Some((_, _, link)) = representations(body, &base)?.first() {
            url = link.clone();
            master = true;
            continue;
        }
        let list = playlist(body, &base)?;
        let segments = list.iter().filter(|s| !s.init).collect::<Vec<_>>();
        let times = segments.iter().map(|v| v.duration).collect::<Vec<_>>();
        let duration = times.iter().sum::<f64>();
        if !duration.is_finite() || duration <= 0. || duration > 86400. {
            return Err(BAD);
        }
        let mut key = None;
        let header = if let Some(init) = list.iter().find(|v| v.init) {
            read_part(net, &policy, init, &mut key).await?
        } else {
            vec![]
        };
        let mut chunks = [vec![], vec![]];
        let t = Instant::now();
        let mut total = 0;
        for (k, i) in backend::selected(&times).into_iter().enumerate() {
            let bytes = read_part(net, &policy, segments[i], &mut key).await?;
            if bytes.len() + header.len() > 12 * 1024 * 1024 {
                return Err(BAD);
            }
            total += bytes.len();
            chunks[k].extend(&header);
            chunks[k].extend(bytes);
        }
        return Ok(Media {
            chunks,
            master,
            duration,
            rate: (total as f64 * 8. / (t.elapsed().as_secs_f64() * 1000.).max(1.)).round() as u64,
        });
    }
    Err(BAD)
}
fn worker_path() -> Net<PathBuf> {
    let mut p = env::current_exe().map_err(|_| BAD)?;
    if p.parent().is_some_and(|folder| folder.ends_with("deps")) {
        p.pop();
    }
    p.set_file_name(format!("backend{}", env::consts::EXE_SUFFIX));
    Ok(p)
}
// The probe is the existing Rust executable. It has no network or service
// configuration and never receives an upstream URL in argv or on disk.
fn decode(sample: Media) -> Net<Sample> {
    use std::process::{Command, Stdio};
    let scratch = tempfile::tempdir().map_err(|_| BAD)?;
    let dir = scratch.path();
    let paths = [dir.join("1"), dir.join("2")];
    for (i, path) in paths.iter().enumerate() {
        fs::write(path, &sample.chunks[i]).map_err(|_| BAD)?
    }
    let exe = worker_path()?;
    let start = Instant::now();
    for codec in ["h264", "hevc"] {
        let result = dir.join("output");
        let file = fs::File::create(&result).map_err(|_| BAD)?;
        let mut worker = Command::new(&exe)
            .arg(codec)
            .args(&paths)
            .env_clear()
            .env("SystemRoot", env::var("SystemRoot").unwrap_or_default())
            .stdin(Stdio::null())
            .stdout(file)
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| BAD)?;
        loop {
            if worker.try_wait().map_err(|_| BAD)?.is_some() {
                break;
            }
            #[cfg(target_os = "linux")]
            let over = fs::read_to_string(format!("/proc/{}/status", worker.id()))
                .ok()
                .and_then(|s| {
                    s.lines().find_map(|l| {
                        l.strip_prefix("VmRSS:")?
                            .split_whitespace()
                            .next()?
                            .parse::<usize>()
                            .ok()
                    })
                })
                .is_some_and(|n| n > 240 * 1024);
            #[cfg(not(target_os = "linux"))]
            let over = false;
            if over || start.elapsed() > Duration::from_secs(9) {
                let _ = worker.kill();
                let _ = worker.wait();
                return Err(BAD);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let manifest = fs::read_to_string(result).map_err(|_| BAD)?;
        let mut lines = manifest.lines();
        let mut pixels = u64::MAX;
        let mut hashes = vec![];
        let mut images = vec![];
        for path in &paths {
            let fields = lines
                .next()
                .unwrap_or_default()
                .split_ascii_whitespace()
                .collect::<Vec<_>>();
            if fields.len() != 3 || fields[2].len() != 64 {
                break;
            }
            pixels = pixels.min(
                fields[0]
                    .parse::<u64>()
                    .map_err(|_| BAD)?
                    .min(fields[1].parse().map_err(|_| BAD)?),
            );
            let jpg = fs::read(path.with_extension("jpg")).map_err(|_| BAD)?;
            if !jpg.starts_with(&[255, 216]) || jpg.len() > 4 * 1024 * 1024 {
                return Err(BAD);
            }
            hashes.push(fields[2]);
            images.push(jpg);
        }
        if hashes.len() == 2 && matches!(lines.next(), Some("true" | "false")) {
            return Ok(Sample {
                meta: json!({"hashes":hashes,"pixels":pixels,"speed":sample.rate,"duration":sample.duration,"master":sample.master}),
                frames: images.try_into().map_err(|_| BAD)?,
            });
        }
    }
    Err(BAD)
}
pub(super) async fn inspect(
    net: &Transport,
    cfg: &V,
    url: &str,
    permit: tokio::sync::SemaphorePermit<'static>,
) -> Net<Sample> {
    let segment = tokio::time::timeout(Duration::from_secs(30), fetch(net, cfg, url))
        .await
        .map_err(|_| BAD)??;
    tokio::task::spawn_blocking(move || {
        let _guard = permit;
        decode(segment)
    })
    .await
    .map_err(|_| BAD)?
}
struct Pending(String);
impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(cache) = CACHE.get() {
            cache.lock().unwrap().pending.remove(&self.0);
        }
    }
}
pub fn schedule(net: &Transport, cfg: &V, item: &str, ep: &str, url: &str) {
    let Some(cache) = CACHE.get() else { return };
    if cache_path().is_none() || url.is_empty() {
        return;
    }
    let channel = string(&cfg["id"]);
    let key = id_key(channel, item, ep);
    let Ok(waiting) = QUEUED.try_acquire() else {
        return;
    };
    {
        let mut t = cache.lock().unwrap();
        if t.lookup(&key).is_some() || !t.pending.insert(key.clone()) {
            return;
        }
    }
    let guard = Pending(key.clone());
    let url = url.to_string();
    let cfg = cfg.clone();
    let net = net.clone();
    let mut row = json!({"key":key,"channelId":channel,"itemId":item,"ep":ep,"pixels":0});
    tokio::spawn(async move {
        let _guard = guard;
        let Ok(permit) = slot().await else { return };
        drop(waiting);
        let t = clock();
        match inspect(&net, &cfg, &url, permit).await {
            Ok(result) => {
                row.as_object_mut()
                    .unwrap()
                    .extend(result.meta.as_object().unwrap().clone());
                row["until"] = json!(t + 43200000);
            }
            Err(_) => {
                row["until"] = json!(t + 120000);
                row["error"] = json!("检测失败");
            }
        }
        cache.lock().unwrap().put(row);
    });
}

pub fn decorate(channel: &str, v: &mut V) {
    if v.is_object() && v["id"].is_string() {
        let q = info(channel, string(&v["id"]));
        if !q.is_null() {
            v["quality"] = q
        }
    }

    for k in ["items", "list"] {
        if let Some(entries) = v.get_mut(k).and_then(V::as_array_mut) {
            for r in entries {
                let item = text(&r["id"]);
                let item = if item.is_empty() {
                    text(&r["vod_id"])
                } else {
                    item
                };
                let q = info(channel, &item);
                if !q.is_null() {
                    r["quality"] = q
                }
            }
        }
    }
}
fn siblings(all: &[V], cid: &str, item: &str, ep: &str) -> Vec<V> {
    let Some(lock) = CACHE.get() else {
        return vec![];
    };
    let t = lock.lock().unwrap();
    let Some(origin) = t.lookup(&id_key(cid, item, ep)) else {
        return vec![];
    };
    if origin["group"].is_null() {
        return vec![];
    }
    let mut options = t
        .rows
        .values()
        .filter(|r| {
            r["group"] == origin["group"]
                && r["ep"] == ep
                && r["until"].as_i64().unwrap_or(0) > clock()
                && channels::get(all, string(&r["channelId"])).is_ok()
        })
        .cloned()
        .collect::<Vec<_>>();
    options.sort_by_key(|r| std::cmp::Reverse((num(&r["pixels"], 0), num(&r["speed"], 0))));
    options
}
pub async fn choose(net: &Transport, all: &[V], c: &V, a: &channels::Action<'_>) -> Net<V> {
    let cid = string(&c["id"]);
    let mut rows = siblings(all, cid, a.id, a.ep);
    if !a.source.is_empty() {
        rows.sort_by_key(|v| v["channelId"] != a.source);
    }
    if !rows
        .iter()
        .any(|r| r["channelId"] == cid && r["itemId"] == a.id)
    {
        rows.push(json!({"channelId":cid,"itemId":a.id}))
    }
    let mut last = MISSING;
    for x in &rows {
        let Ok(src) = channels::get(all, string(&x["channelId"])) else {
            continue;
        };
        let id = string(&x["itemId"]);
        let action = channels::Action { id, ..a.clone() };
        let res = channels::single(net, src, &action).await;
        match res {
            Ok(mut v) if !string(&v["url"]).is_empty() => {
                if rows.len() > 1 {
                    let Ok(media) = Policy::media(src) else {
                        continue;
                    };
                    if !upstream::parse_media(string(&v["url"]))
                        .is_ok_and(|u| media.check(&u).is_ok())
                    {
                        continue;
                    }
                    v["proxyChannelId"] = src["id"].clone();
                    v["activeSource"] = src["id"].clone();
                    v["activeSourceName"] = src["name"].clone();
                    v["resolvedId"] = json!(id);
                    let mut seen = HashSet::new();
                    let mut lines = vec![];
                    for r in &rows {
                        let name = string(&r["channelId"]);
                        let Ok(ch) = channels::get(all, name) else {
                            continue;
                        };
                        if seen.insert(name) {
                            let title = string(&ch["name"]);
                            let px = num(&r["pixels"], 0);
                            lines.push(json!({"channelId":name,"channelName":title,"label":if px>0{format!("{title} · {px}P")}else{title.to_owned()}}));
                        }
                    }
                    v["lines"] = json!(lines);
                }
                return Ok(v);
            }
            Err(DENY) => return Err(DENY),
            Err(e) => last = e,
            _ => last = BAD,
        }
    }
    Err(last)
}
pub fn played(net: &Transport, all: &[V], c: &V, id: &str, ep: &str, data: &V, response: &mut V) {
    let cid = data["proxyChannelId"].as_str().unwrap_or(string(&c["id"]));
    let Ok(source) = channels::get(all, cid) else {
        return;
    };
    let item = data["resolvedId"]
        .as_str()
        .or_else(|| data["itemId"].as_str())
        .unwrap_or(id);
    schedule(net, source, item, ep, string(&data["url"]));
    let row = info(cid, item);
    if !row.is_null() {
        response["quality"] = row
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example(name: &str, speed: u64) -> V {
        json!({"key":name,"group":"same","pixels":720,"duration":61,"hashes":["00".repeat(32),"ff".repeat(32)],"speed":speed,"until":clock()+30000})
    }
    #[test]
    fn calibration_and_old_records() {
        for delta in [0., 1.5, 1.51] {
            let a = example("a", 30);
            let mut b = example("b", 40);
            b["duration"] = json!(61. + delta);
            assert_eq!(equivalent(&a, &b), delta <= 1.5);
        }
        assert!(!equivalent(&json!({}), &example("z", 0)));
    }
    #[test]
    fn compatibility_and_ttl() {
        let mut memory = Table::default();
        let a = example("a", 5);
        let mut b = example("b", 6);
        b["duration"] = json!(62.5);
        b["hashes"][1] = json!(format!("0000{}", "ff".repeat(30)));
        assert!(equivalent(&a, &b));
        memory.put(a.clone());
        memory.put(b.clone());
        assert_eq!(memory.rows["a"]["group"], memory.rows["b"]["group"]);
        b["hashes"][1] = json!(format!("000000{}", "ff".repeat(29)));
        assert!(!equivalent(&a, &b));
        b["hashes"][1] = b["hashes"][0].clone();
        assert!(!equivalent(&a, &b));
        memory.prune(clock() + 130000);
        assert!(memory.rows.is_empty());
    }
    #[test]
    fn manifest_order() {
        let choices=representations("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000,RESOLUTION=854x480\nbad.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1920x1080\nok.m3u8",&parse("https://sample.invalid/master.m3u8").unwrap()).unwrap();
        assert_eq!(choices[0].0, 1080);
        assert!(choices[0].2.ends_with("/ok.m3u8"))
    }
    #[tokio::test]
    async fn shared_two_permits() {
        let x = slot().await.unwrap();
        let y = slot().await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(20), slot())
                .await
                .is_err()
        );
        drop(y);
        let z = slot().await.unwrap();
        drop(x);
        drop(z)
    }
    #[tokio::test]
    #[ignore = "requires isolated motion.py --scan-fixtures and matching Rust probe binary"]
    async fn two_real_segments() {
        let mut c = network_tests::allowed();
        c["demoMedia"] = json!(true);
        let net = network_tests::fixture(&c, Arc::default()).await;
        let result = inspect(
            &net,
            &c,
            &format!("{}/probe5.m3u8", network_tests::HOME),
            slot().await.unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(result.meta["pixels"], 288);
        assert_eq!(result.meta["duration"], 66.);
        assert_eq!(result.meta["master"], true);
        assert_eq!(result.meta["hashes"].as_array().unwrap().len(), 2);
        for frame in result.frames {
            assert!(frame.starts_with(&[255, 216, 255]))
        }
    }
}
