use super::*;
use media::*;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::sync::{Semaphore, mpsc};
use upstream::*;

const LIFE: Duration = Duration::from_secs(3600);
static SLOTS: Semaphore = Semaphore::const_new(2);
static WAITING: Semaphore = Semaphore::const_new(100);
struct Ticket {
    owner: String,
    channel: String,
    url: String,
    at: Instant,
}
struct Job {
    owner: String,
    name: String,
    progress: V,
    expires: Option<Instant>,
}
static TICKETS: LazyLock<Mutex<HashMap<String, Ticket>>> = LazyLock::new(Mutex::default);
static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Mutex::default);
fn owner(u: &V) -> String {
    hex::encode(Sha256::digest(
        json!([u["username"], u["role"], u["createdAt"], u["tokenVersion"]]).to_string(),
    ))
}
fn nonce() -> String {
    let mut buf = [0; 24];
    getrandom::fill(&mut buf).expect("random");
    hex::encode(buf)
}
pub fn issue(user: &V, channel: &str, url: &str) -> String {
    if url.is_empty() {
        return String::new();
    }
    let mut store = TICKETS.lock().unwrap();
    store.retain(|_, v| v.at.elapsed() < LIFE);
    if store.len() >= 10000
        && let Some(k) = store
            .iter()
            .min_by_key(|(_, v)| v.at)
            .map(|(k, _)| k.clone())
    {
        store.remove(&k);
    }
    let token = nonce();
    store.insert(
        token.clone(),
        Ticket {
            owner: owner(user),
            channel: channel.to_owned(),
            url: url.to_owned(),
            at: Instant::now(),
        },
    );
    token
}
fn prune(jobs: &mut HashMap<String, Job>) {
    jobs.retain(|_, j| j.expires.is_none_or(|t| t > Instant::now()))
}
fn prepare(user: &V, input: &V) -> Net<Response> {
    let who = owner(user);
    let (channel, url) = {
        let store = TICKETS.lock().unwrap();
        let t = store
            .get(string(&input["token"]))
            .filter(|t| t.owner == who && t.at.elapsed() < LIFE)
            .ok_or(DENY)?;
        (t.channel.clone(), t.url.clone())
    };
    let all = candidates()?;
    let cfg = if channel == "main" {
        main_config()
    } else {
        channels::get(&all, &channel)?.clone()
    };
    Policy::media(&cfg)?.check(&parse(&url)?)?;
    let name = input["name"].as_str().ok_or(BAD)?;
    let id = input["id"].as_str().ok_or(BAD)?;
    let suffix = hex::encode(Sha256::digest(format!("{who}{id}")));
    let title: String = name
        .chars()
        .take(70)
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let filename = format!("{title}-{}", &suffix[..16]);
    let key = nonce();
    let mut jobs = JOBS.lock().unwrap();
    prune(&mut jobs);
    if jobs.len() >= 2000 {
        return Err((429, "任务过多"));
    }
    jobs.insert(
        key.clone(),
        Job {
            owner: who,
            name: filename.clone(),
            progress: json!({"state":"ready","bytes":0,"token":input["token"]}),
            expires: Some(Instant::now() + Duration::from_secs(120)),
        },
    );
    Ok(json(200, json!({"key":key,"filename":filename})))
}

struct Lease(String);
impl Lease {
    fn update(&self, f: impl FnOnce(&mut V)) {
        if let Some(job) = JOBS.lock().unwrap().get_mut(&self.0) {
            f(&mut job.progress)
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut jobs = JOBS.lock().unwrap();
        if let Some(j) = jobs.get_mut(&self.0) {
            if j.progress["state"] != "done" {
                j.progress["state"] = json!("failed");
            }
            j.expires = Some(Instant::now() + Duration::from_secs(3600));
        }
    }
}
type Chunks = mpsc::Sender<Result<axum::body::Bytes, std::io::Error>>;
async fn send(tx: &Chunks, lease: &Lease, bytes: axum::body::Bytes, meter: &Meter) -> Net<()> {
    let size = bytes.len();
    tx.send(Ok(bytes)).await.map_err(|_| BAD)?;
    lease.update(|v| v["bytes"] = json!(v["bytes"].as_u64().unwrap_or_default() + size as u64));
    meter.count(size).await;
    Ok(())
}
pub(super) async fn read(net: &Transport, p: &Policy, url: &str) -> Net<reqwest::Response> {
    let r = net
        .fetch(p, url, reqwest::Method::GET, HeaderMap::new(), None)
        .await?;
    require_success(&r)?;
    Ok(r)
}
pub(super) struct Part {
    pub(super) url: String,
    pub(super) duration: f64,
    pub(super) key: Option<(String, [u8; 16])>,
    pub(super) init: bool,
}
pub(super) fn attribute<'a>(line: &'a str, name: &str) -> Net<&'a str> {
    line.split_once(':')
        .ok_or(BAD)?
        .1
        .split(',')
        .find_map(|v| v.trim().strip_prefix(name)?.strip_prefix('='))
        .map(|v| v.trim_matches('"'))
        .ok_or(BAD)
}
pub(super) fn playlist(text: &str, base: &url::Url) -> Net<Vec<Part>> {
    let mut parts = vec![];
    let mut duration: f64 = 0.;
    if text.lines().map(str::trim).any(|s| {
        s == "#EXT-X-DISCONTINUITY"
            || s.starts_with("#EXT-X-GAP")
            || s.starts_with("#EXT-X-MEDIA:TYPE=AUDIO")
    }) {
        return Err(BAD);
    }
    let mut number = 0u128;
    let mut key = None;
    let join = |s: &str| base.join(s).map(|u| u.to_string()).map_err(|_| BAD);
    for line in text.lines().map(str::trim) {
        if let Some(t) = line.strip_prefix("#EXTINF:") {
            duration = t.split(',').next().ok_or(BAD)?.parse().map_err(|_| BAD)?;
        } else if let Some(n) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if !parts.is_empty() || n.len() > 20 {
                return Err(BAD);
            }
            number = n.parse().map_err(|_| BAD)?;
        } else if line.starts_with("#EXT-X-KEY:") {
            key = match attribute(line, "METHOD")? {
                "NONE" => None,
                "AES-128" if attribute(line, "KEYFORMAT").map_or(true, |s| s == "identity") => {
                    let iv = attribute(line, "IV")
                        .ok()
                        .map(|s| {
                            u128::from_str_radix(s.strip_prefix("0x").unwrap_or(s), 16)
                                .map_err(|_| BAD)
                        })
                        .transpose()?;
                    Some((join(attribute(line, "URI")?)?, iv))
                }
                _ => return Err(BAD),
            };
        } else if line.starts_with("#EXT-X-BYTERANGE") || line.contains("BYTERANGE=") {
            return Err(BAD);
        } else if line.starts_with("#EXT-X-MAP:") || (!line.is_empty() && !line.starts_with('#')) {
            let init = line.starts_with('#');
            if init && !parts.is_empty() {
                return Err(BAD);
            }
            let target = if init { attribute(line, "URI")? } else { line };
            if !init && (!duration.is_finite() || duration <= 0.) {
                return Err(BAD);
            }
            if init && matches!(key, Some((_, None))) {
                return Err(BAD);
            }
            parts.push(Part {
                url: join(target)?,
                duration,
                key: key
                    .as_ref()
                    .map(|(k, iv)| (k.clone(), iv.unwrap_or(number).to_be_bytes())),
                init,
            });
            if parts.len() > 10000 {
                return Err(BAD);
            }
            if !init {
                number = number.checked_add(1).ok_or(BAD)?;
                duration = 0.;
            }
        }
    }
    if !parts.iter().any(|p| !p.init) || !text.lines().any(|v| v.trim() == "#EXT-X-ENDLIST") {
        return Err(BAD);
    }
    Ok(parts)
}

pub(super) async fn read_part(
    net: &Transport,
    p: &Policy,
    part: &Part,
    cached: &mut Option<(String, Vec<u8>)>,
) -> Net<Vec<u8>> {
    let data = bounded(read(net, p, &part.url).await?, 32 * 1024 * 1024).await?;
    let Some((uri, iv)) = &part.key else {
        return Ok(data);
    };
    use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
    if cached.as_ref().is_none_or(|(s, _)| s != uri) {
        *cached = Some((uri.clone(), bounded(read(net, p, uri).await?, 16).await?));
    }
    let secret = &cached.as_ref().ok_or(BAD)?.1;
    cbc::Decryptor::<aes::Aes128>::new_from_slices(secret, iv)
        .map_err(|_| BAD)?
        .decrypt_padded_vec_mut::<Pkcs7>(&data)
        .map_err(|_| BAD)
}
async fn transfer(
    net: &Transport,
    cfg: &V,
    url: &str,
    lease: &Lease,
    tx: &Chunks,
    meter: &Meter,
) -> Net<()> {
    let policy = Policy::media(cfg)?;
    let mut target = url.to_owned();
    for _ in 0..=3 {
        let mut res = read(net, &policy, &target).await?;
        let mut base = res.url().clone();
        base.set_port(None).map_err(|_| BAD)?;
        let total = res.content_length();
        let mut prefix = Vec::new();
        while prefix.len() < 189 {
            let Some(chunk) = res.chunk().await.map_err(|_| BAD)? else {
                break;
            };
            prefix.extend_from_slice(&chunk);
        }
        if !prefix.starts_with(b"#EXTM3U") {
            let fmt = if prefix.first() == Some(&71) && prefix.get(188) == Some(&71) {
                "ts"
            } else if prefix.get(4..8) == Some(b"ftyp") {
                "mp4"
            } else {
                return Err(BAD);
            };
            lease.update(|v| v["format"] = json!(fmt));
            if fmt == "ts" && total.is_some_and(|n| !n.is_multiple_of(188)) {
                return Err(BAD);
            }
            let mut bytes = prefix.len() as u64;
            send(tx, lease, prefix.into(), meter).await?;
            while let Some(chunk) = res.chunk().await.map_err(|_| BAD)? {
                bytes += chunk.len() as u64;
                send(tx, lease, chunk, meter).await?;
                if let Some(n) = total.filter(|n| *n > 0) {
                    lease.update(|v| v["percent"] = json!(bytes * 100 / n));
                }
            }
            if fmt == "ts" && !bytes.is_multiple_of(188) {
                return Err(BAD);
            }
            return Ok(());
        }
        while let Some(chunk) = res.chunk().await.map_err(|_| BAD)? {
            if prefix.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(BAD);
            }
            prefix.extend_from_slice(&chunk)
        }
        if prefix.len() > 2 * 1024 * 1024 {
            return Err(BAD);
        }
        let text = std::str::from_utf8(&prefix).map_err(|_| BAD)?;
        if text.contains("#EXT-X-STREAM-INF:") {
            target = base
                .join(
                    text.lines()
                        .map(str::trim)
                        .find(|s| !s.is_empty() && !s.starts_with('#'))
                        .ok_or(BAD)?,
                )
                .map_err(|_| BAD)?
                .to_string();
            continue;
        }
        let parts = playlist(text, &base)?;
        let mp4 = parts.iter().any(|p| p.init);
        lease.update(|v| v["format"] = json!(if mp4 { "mp4" } else { "ts" }));
        let mut cached = None;
        for (i, part) in parts.iter().enumerate() {
            let bytes = read_part(net, &policy, part, &mut cached).await?;
            let size = bytes.len();
            let tag = bytes.get(4..8);
            let valid = if part.init {
                tag == Some(b"ftyp")
            } else if mp4 {
                matches!(tag, Some(b"styp" | b"moof" | b"sidx" | b"emsg"))
            } else {
                size.is_multiple_of(188)
                    && bytes.first() == Some(&71)
                    && bytes.get(188) == Some(&71)
            };
            if !valid {
                return Err(BAD);
            }
            send(tx, lease, bytes.into(), meter).await?;
            lease.update(|v| {
                if !mp4 {
                    v["segments"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!([size, part.duration]))
                }
                v["percent"] = json!(100 * (i + 1) / parts.len());
            });
        }
        return Ok(());
    }
    Err(BAD)
}
pub async fn handle(
    net: Transport,
    path: &str,
    method: &str,
    h: &HeaderMap,
    body: &[u8],
    meter: Meter,
) -> Net<Response> {
    let who = owner(&meter.user);
    if path == "/api/download" && method == "POST" {
        if header(h, "content-type") != "application/json" {
            return Ok(json(415, json!({})));
        }
        if body.len() > 8192 {
            return Err(BAD);
        }
        return prepare(&meter.user, &serde_json::from_slice(body).map_err(|_| BAD)?);
    }
    let rest = path.strip_prefix("/api/download/").ok_or((404, "未找到"))?;
    let key = rest.strip_suffix("/status").unwrap_or(rest);
    let (token, name, lease) = {
        let mut jobs = JOBS.lock().unwrap();
        prune(&mut jobs);
        let job = jobs
            .get_mut(key)
            .filter(|j| j.owner == who && method == "GET")
            .ok_or((404, "未找到"))?;
        if key != rest {
            let mut p = job.progress.clone();
            p.as_object_mut().unwrap().remove("token");
            return Ok(json(200, p));
        }
        if job.progress["state"] != "ready" {
            return Ok(json(409, json!({})));
        }
        let token = string(&job.progress["token"]).to_owned();
        job.progress = json!({"state":"queued","bytes":0,"segments":[]});
        job.expires = None;
        (token, job.name.clone(), Lease(key.to_owned()))
    };
    let (channel, url) = {
        let store = TICKETS.lock().unwrap();
        let ticket = store
            .get(&token)
            .filter(|t| t.owner == who && t.at.elapsed() < LIFE)
            .ok_or(DENY)?;
        (ticket.channel.clone(), ticket.url.clone())
    };
    let all = candidates()?;
    let cfg = if channel == "main" {
        main_config()
    } else {
        channels::get(&all, &channel)?.clone()
    };
    start_job(net, cfg, url, lease, name, meter).await
}
async fn start_job(
    net: Transport,
    cfg: V,
    url: String,
    lease: Lease,
    name: String,
    meter: Meter,
) -> Net<Response> {
    let key = lease.0.clone();
    let pending = WAITING.try_acquire().map_err(|_| (409, "队列已满"))?;
    let (tx, mut rx) = mpsc::channel(2);

    tokio::spawn(async move {
        let work = async {
            let Ok(_slot) = SLOTS.acquire().await else {
                return;
            };
            drop(pending);
            lease.update(|v| v["state"] = json!("running"));
            let outcome = transfer(&net, &cfg, &url, &lease, &tx, &meter).await;
            if outcome.is_ok() {
                lease.update(|v| v["state"] = json!("done"));
            } else {
                let _ = tx.send(Err(std::io::Error::other("download failed"))).await;
            }
        };
        tokio::select! {_=tx.closed()=>{},_=work=>{}}
    });
    let first = rx
        .recv()
        .await
        .ok_or(BAD)?
        .map_err(|_| (502, "上游下载失败"))?;
    let format = JOBS
        .lock()
        .unwrap()
        .get(&key)
        .and_then(|j| j.progress["format"].as_str())
        .ok_or(BAD)?
        .to_owned();
    let stream = futures_util::stream::unfold((Some(Ok(first)), rx), |(head, mut rx)| async move {
        let data = match head {
            Some(value) => value,
            None => rx.recv().await?,
        };
        Some((data, (None, rx)))
    });
    Response::builder()
        .header(
            "Content-Disposition",
            format!("attachment; filename*=UTF-8''{}.{format}", encoded(&name)),
        )
        .header("Content-Type", "application/octet-stream")
        .header("Cache-Control", "no-store")
        .body(Body::from_stream(stream))
        .map_err(|_| BAD)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn vod_segments() {
        let base = parse("https://mock.invalid/s/index.m3u8").unwrap();
        let body = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:12\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:1,\na.ts\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST";
        let list = playlist(body, &base).unwrap();
        assert_eq!(list[1].key.as_ref().unwrap().1, 13u128.to_be_bytes());
        assert!(playlist(&body.replace("AES-128", "SAMPLE-AES"), &base).is_err());
        assert!(playlist(&body.replace("#EXT-X-ENDLIST", ""), &base).is_err());
        let mp4 = playlist(
            "#EXTM3U\n#EXT-X-MAP:URI=\"start.mp4\"\n#EXTINF:2,\na.m4s\n#EXT-X-ENDLIST",
            &base,
        )
        .unwrap();
        assert!(mp4[0].init && !mp4[1].init);
    }
    #[tokio::test]
    async fn controlled_download() {
        use network_tests::*;
        let closed = Arc::new(std::sync::atomic::AtomicUsize::default());
        let net = fixture(&cfg(), closed.clone()).await;
        let root = std::env::temp_dir().join(nonce());
        std::fs::create_dir(&root).unwrap();
        let meter = Meter {
            user: json!({"username":"foo","role":"user"}),
            state: Arc::new(Mutex::new(Service {
                admin: String::new(),
                pass: String::new(),
                secret: nonce(),
                ttl: 60,
                file: root.join("u"),
                root: root.clone(),
                meta: json!({}),
                attempts: HashMap::new(),
                traffic: traffic::Traffic::new(root.join("test.json")),
            })),
        };
        let input = json!({"token":issue(&meter.user,"demo","https://mock.invalid/demo.mp4"),"id":"1","name":"test"});
        assert!(prepare(&json!({"username":"bar"}), &input).is_err());
        for (path, expected) in [
            ("demo.mp4", 24),
            ("demo.m3u8", 376),
            ("master.m3u8", 376),
            ("split.m3u8", 36),
            ("encrypted.m3u8", 376),
            ("deny", 0),
            ("local", 0),
        ] {
            let key = nonce();
            JOBS.lock().unwrap().insert(
                key.clone(),
                Job {
                    owner: owner(&meter.user),
                    name: "sample".into(),
                    progress: json!({"bytes":0,"segments":[]}),
                    expires: None,
                },
            );
            let lease = Lease(key.clone());
            let (tx, mut rx) = mpsc::channel(8);
            let r = transfer(
                &net,
                &allowed(),
                &format!("{HOME}/{path}"),
                &lease,
                &tx,
                &meter,
            )
            .await;
            assert_eq!(r.is_ok(), expected != 0, "{path}");
            drop(tx);
            let mut n = 0;
            while let Some(b) = rx.recv().await {
                n += b.unwrap().len()
            }
            assert_eq!(n, expected);
            drop(lease);
            assert!(JOBS.lock().unwrap().remove(&key).unwrap().expires.is_some());
        }
        let reserve = || {
            let key = nonce();
            JOBS.lock().unwrap().insert(
                key.clone(),
                Job {
                    owner: owner(&meter.user),
                    name: "sample".into(),
                    progress: json!({"bytes":0,"segments":[]}),
                    expires: None,
                },
            );
            Lease(key)
        };
        let start = |path: &str| {
            start_job(
                net.clone(),
                allowed(),
                format!("{HOME}/{path}"),
                reserve(),
                "sample".into(),
                Meter {
                    user: meter.user.clone(),
                    state: meter.state.clone(),
                },
            )
        };
        let partial = start("partial").await.unwrap();
        assert!(
            axum::body::to_bytes(partial.into_body(), 1024)
                .await
                .is_err()
        );
        let mut inflight = Box::pin(start("live"));
        assert!(
            tokio::time::timeout(Duration::from_millis(80), &mut inflight)
                .await
                .is_err()
        );
        drop(inflight);
        tokio::time::timeout(Duration::from_secs(2), async {
            while closed.load(std::sync::atomic::Ordering::Relaxed) == 0 {
                tokio::task::yield_now().await
            }
        })
        .await
        .unwrap();
        assert!(start("timeout").await.is_err());
        let a = SLOTS.acquire().await.unwrap();
        let b = SLOTS.acquire().await.unwrap();
        let mut waiting = Box::pin(start("demo.mp4"));
        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut waiting)
                .await
                .is_err()
        );
        assert_eq!(WAITING.available_permits(), 99);
        drop(waiting);
        drop(a);
        drop(b);
        tokio::time::timeout(Duration::from_secs(2), async {
            while WAITING.available_permits() < 100 {
                tokio::task::yield_now().await
            }
        })
        .await
        .unwrap();
        let (one, two, three) = tokio::join!(start("demo.mp4"), start("demo.m3u8"), start("deny"));
        assert!(three.is_err());
        assert_eq!(bytes(one.unwrap()).await.len(), 24);
        assert_eq!(bytes(two.unwrap()).await.len(), 376);
        assert_eq!(SLOTS.available_permits(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }
}
