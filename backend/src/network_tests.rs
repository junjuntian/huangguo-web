//! A real loopback HTTP server, reached solely through the cfg(test) DNS pin.
use super::*;
use aes::cipher::{BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
use axum::{body::to_bytes, http::Uri};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::{Duration, timeout},
};
use upstream::*;

pub(super) const HOME: &str = "http://mock.invalid";
pub(super) fn allowed() -> V {
    json!({"id":"demo","name":"示例","site":HOME,"adapter":"static-json","allowedMediaHosts":["mock.invalid"],"proxyMedia":true,"proxyCover":true})
}
#[test]
fn reserved_and_confused_authorities() {
    for bad in [
        "127.0.0.1",
        "127.1",
        "0x7f000001",
        "2130706433",
        "10.0.3.5",
        "[::ffff:127.0.0.1]",
        "localhost",
        "metadata.internal",
        "x.mock.invalid.",
        "name@mock.invalid",
        "mock.invalid:22",
        "mock.invalid:444",
    ] {
        assert!(parse(&format!("http://{bad}/file")).is_err(), "{bad}")
    }
    let p = Policy::media(&allowed()).unwrap();
    for host in [
        "evilmock.invalid",
        "mock.invalid.bad.invalid",
        "bad.invalid",
    ] {
        assert!(
            p.check(&parse(&format!("https://{host}/")).unwrap())
                .is_ok()
        )
    }
    for kind in ["aggregate", "curated", "official-link"] {
        let mut cfg = allowed();
        cfg["adapter"] = json!(kind);
        assert!(Policy::media(&cfg).is_ok())
    }
}
fn packed(key: &[u8], iv: &[u8], v: V) -> String {
    let bytes = cbc::Encryptor::<aes::Aes128>::new_from_slices(key, iv)
        .unwrap()
        .encrypt_padded_vec_mut::<Pkcs7>(json!({"success":true,"data":v}).to_string().as_bytes());
    json!({"data":STANDARD.encode(bytes)}).to_string()
}
pub(super) fn cfg() -> V {
    let mut c = allowed();
    c.as_object_mut().unwrap().extend(json!({"id":"demo","adapter":"chengguo-api","siteUrl":HOME,"apiUrl":HOME,"cryptKey":hex::encode(rand_bytes::<8>()),"cryptIv":hex::encode(rand_bytes::<8>()),"cryptVer":"mock","signKey":hex::encode(rand_bytes::<12>()),"plainPicHost":"pics.mock.invalid"}).as_object().unwrap().clone());
    c
}
pub(super) fn rand_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).unwrap();
    b
}
fn fixtures(path: &str) -> V {
    let card = json!({"title":"晨光","slug":"demo","cover":{"encrypted":true,"url":"http://encrypted.other.invalid/pic.jpg"},"published_episode_count":2,"channel":{"name":"随拍"}});
    match path {
        "/api/v1/home" => {
            json!({"channel_sections":[{"code":"outdoor","name":"户外"}],"featured":{"items":[card]},"hot":{"items":[card]}})
        }
        "/api/v1/search?q=demo&page=1" => {
            json!({"dramas":[card,{"slug":"omit","title":"blocked","tags":["BL"]}],"pagination":{"dramas_has_more":true,"dramas_page_size":2}})
        }
        "/api/v1/dramas?page=1" | "/api/v1/channels/outdoor?page=1" => {
            json!({"items":[card],"pagination":{"page":1,"page_size":12,"total_pages":3,"total":29}})
        }
        "/api/v1/dramas/demo" => {
            let mut detail = card;
            detail["episodes"] = json!([{"number":1,"title":"第一集","duration_seconds":9},{"number":2,"title":"第二集","duration_seconds":13}]);
            detail["related"] = json!([{"slug":"side","title":"下集预告"}]);
            detail
        }
        "/api/v1/dramas/demo/episodes/2" => {
            json!({"media":{"source_url":format!("{HOME}/clip.mp4"),"h265_url":format!("{HOME}/alt.m3u8")}})
        }
        _ => V::Null,
    }
}
pub(super) async fn fixture(c: &V, closed: Arc<AtomicUsize>) -> Transport {
    let srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = srv.local_addr().unwrap();
    let c = c.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = srv.accept().await {
            let closed = closed.clone();
            let c = c.clone();
            tokio::spawn(async move {
                let mut buf = vec![0; 16384];
                let mut n = 0;
                loop {
                    let Ok(size) = sock.read(&mut buf[n..]).await else {
                        return;
                    };
                    if size == 0 {
                        return;
                    }
                    n += size;
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let Some((head, body)) = req.split_once("\r\n\r\n") else {
                        continue;
                    };
                    let size = head
                        .lines()
                        .find_map(|l| {
                            l.to_lowercase()
                                .strip_prefix("content-length:")?
                                .trim()
                                .parse::<usize>()
                                .ok()
                        })
                        .unwrap_or_default();
                    if body.len() < size {
                        continue;
                    }
                    let first_line = head.lines().next().unwrap();
                    let target = first_line.split_whitespace().nth(1).unwrap();
                    if target == "/fruit-cover" {
                        let body = cbc::Encryptor::<aes::Aes128>::new(
                            &[b'k'; 16].into(),
                            &[b'i'; 16].into(),
                        )
                        .encrypt_padded_vec_mut::<Pkcs7>(b"\x89PNG\r\n\x1a\nsynthetic-image");
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(head.as_bytes()).await;
                        let _ = sock.write_all(&body).await;
                        return;
                    }
                    if target == "/1/clip.mp4" && BROWSER_NET.get().is_some() {
                        let Ok(bytes) = std::fs::read("backend/target/demo4.mp4") else {
                            return;
                        };
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&bytes).await;
                        return;
                    }
                    let mut mime = "application/json";
                    let mut status = "200 OK";
                    let mut more = "";
                    let mut content = String::new();
                    if target == "/test.cbc" {
                        use aes::cipher::{BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
                        let data = [b'G'; 376];
                        let body = cbc::Encryptor::<aes::Aes128>::new(
                            &[b'k'; 16].into(),
                            &12u128.to_be_bytes().into(),
                        )
                        .encrypt_padded_vec_mut::<Pkcs7>(&data);
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(head.as_bytes()).await;
                        let _ = sock.write_all(&body).await;
                        return;
                    }
                    if target.starts_with("/probe-sample/") && c["demoMedia"] == true {
                        let filename = match target {
                            "/probe-sample/high1.ts" => "sample5-hi1.ts",
                            "/probe-sample/high2.ts" => "sample5-hi2.ts",
                            "/probe-sample/1.ts" => "sample5-1.ts",
                            "/probe-sample/2.ts" => "sample5-2.ts",
                            _ => return,
                        };
                        let Ok(data) = fs::read(
                            Path::new(env!("CARGO_MANIFEST_DIR"))
                                .join("target")
                                .join(filename),
                        ) else {
                            return;
                        };
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = sock.write_all(head.as_bytes()).await;
                        let _ = sock.write_all(&data).await;
                        return;
                    }
                    match target{
 "/voice5.m3u8"=>content="#EXTM3U\n#EXTINF:10,\nprobe-sample/1.ts\n#EXT-X-ENDLIST".into(),
 "/grade5.m3u8"=>{tokio::time::sleep(Duration::from_millis(500)).await;content="#EXTM3U\n#EXTINF:33,\nprobe-sample/high1.ts\n#EXTINF:33,\nprobe-sample/high2.ts\n#EXT-X-ENDLIST".into()},
"/probe5.m3u8"=>content="#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nbroken.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=999,RESOLUTION=1280x720\nfeature.m3u8\n".into(),
 "/feature.m3u8"=>content="#EXTM3U\n#EXTINF:33,\nprobe-sample/1.ts\n#EXTINF:33,\nprobe-sample/2.ts\n#EXT-X-ENDLIST".into(),

 p if p.starts_with("/api.php/api/")=>{
 let route=p.rsplit('/').next().unwrap();
 let form:HashMap<_,_>=url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
 let token=match route{
 "play" if form.get("episode_id").map(String::as_str)!=Some("72")=> "deny",
 "result" if !form.contains_key("keyword")=>"deny",
 "detail" if form.get("video_id").map(String::as_str)!=Some("7")=>"deny",
 _=>route
 };
 content=c["responses"][token].to_string()
 }

 "/vodkey"=>content="k".repeat(16),
 "/encrypted.m3u8"=>content="#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:12\n#EXT-X-KEY:METHOD=AES-128,URI=\"vodkey\"\n#EXTINF:1,\ntest.cbc\n#EXT-X-ENDLIST".into(),
 "/split.m3u8"=>content="#EXTM3U\n#EXT-X-MAP:URI=\"demo.mp4\"\n#EXTINF:1,\ninit.m4s\n#EXT-X-ENDLIST".into(),
 "/init.m4s"=>content="0000moofpart".into(),
 "/master.m3u8"=>content="#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=10000\ndemo.m3u8".into(),
 "/partial"=>{let _=sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\n\r\n0000ftyp").await;let _=sock.write_all(&[1;300]).await;return;}

 "/video/12.html"=>content=string(&c["offlinePage"]).into(),
 "/dramas/cover-fixture/"=>content=r#"<title>Fixture</title><meta content="/poster.jpg" property="og:image"><a href="/dramas/cover-fixture/season-1/episode-1/">Episode</a>"#.into(),
 "/granted.mp4"=>{mime="video/mp4";content="0000ftypoffline".into()}
 "/granted-next"=>{status="302 Found";more="Location: https://granted.invalid/granted.mp4\r\n"}
 "/other-hop"=>{status="302 Found";more="Location: https://other.invalid/granted.mp4\r\n"}
 "/redirect"=>{status="302 Found";more="Location: /next\r\n";}
 "/next"=>{status="307 Temporary Redirect";more="Location: http://no.invalid/clip.mp4\r\n";}
 "/loop"=>{status="301 Moved Permanently";more="Location: /loop\r\n";}
 "/demo.mp4"=>content="0000ftypdemo000000000000".into(),
 "/demo.m3u8"=>content="#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST".into(),
 "/part.ts"=>content=format!("G{}","a".repeat(187)).repeat(2),
 "/local"=>{status="302 Found";more="Location: http://127.0.0.1/\r\n";}
 "/deny"=>{status="403 Forbidden";content="private upstream details".into()}
 "/fail"=>{status="503 Service Unavailable";content="private error".into()}
 "/clip.mp4"=>{
 mime="video/mp4";
 if head.to_lowercase().contains("range: bytes=2-4"){
 status="206 Partial Content";more="Content-Range: bytes 2-4/10\r\nAccept-Ranges: bytes\r\n";content="234".into()
 }else{content="0123456789".into()}
 }
 "/list"=>{status="302 Found";more="Location: /v/base.m3u8\r\n";}
 "/v/base.m3u8"=>{mime="application/vnd.apple.mpegurl";content="#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"../key\"\n#EXTINF:5,\nfilm.ts?x=2&y=3\n#EXT-X-ENDLIST".into()}
 "/unsafe"=>{content="#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"http://169.254.169.254/key\"\n".into()}
 "/public-hls"=>{content="#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"http://new.invalid:8080/key\"\n#EXTINF:1,\nhttps://cdn.new.invalid:9443/chunk.ts\n".into()}
 "/timeout"=>{tokio::time::sleep(Duration::from_secs(1)).await;return;}
"/live"|"/interrupt"=>{
 let _=sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 900000000\r\n\r\n12345678").await;

 if matches!(timeout(Duration::from_secs(3),sock.read(&mut [0u8;1])).await,Ok(Ok(0)|Err(_))){closed.fetch_add(1,Ordering::Relaxed);}
 return
 }
 "/api/videos/22"=>content=json!({"data":{"id":22,"title":"日出","episodes":[{"ep_num":1,"duration":10},{"ep_num":2,"duration":4}]}}).to_string(),
 p if p.starts_with("/api/topics?page=2&size=")=>content=json!({"data":{"items":[{"title":"第二页","slug":"page-two","video_count":2}],"pagination":{"page":2,"pages":2}}}).to_string(),
 p if p.starts_with("/api/topics?page=1&size=")=>content=json!({"data":{"items":[{"title":"户外","slug":"outside","video_count":2}]}}).to_string(),
 p if p.starts_with("/api/ranks/hot?page=3&size=")=>content=json!({"data":{"items":[{"video_id":4,"title":"Third batch"},{"id":5,"title":"hidden","tags":["BL"]}]}}).to_string(),
 p if p.starts_with("/api/ranks/hot?page=4&size=")=>content=json!({"data":{"items":[]}}).to_string(),
 p if p.starts_with("/api/ranks/fixed?")=>content=json!({"data":{"type":"fixed","items":[{"video_id":1,"title":"First"},{"video_id":2,"title":"Second"}]}}).to_string(),
 p if p.starts_with("/api/ranks/hot?page=1&size=")=>content=json!({"data":{"items":[{"video_id":2,"id":2,"title":"Demo Sky","rank":1}],"pagination":{"pages":1,"page":1,"total":1,"size":12}}}).to_string(),
 p if p.starts_with("/api/search?keyword=")=>content=json!({"data":{"items":[{"id":2,"title":"蓝天"}]}}).to_string(),
p if p.starts_with("/api/videos/category/")=>{
 content=json!({"data":{"items":[{"title":"Demo Sky","video_id":2,"id":2,"rank":1},{"title":"hide","id":3,"tags":["BL"]}],"pagination":{"pages":6,"page":1,"total":12,"size":12}}}).to_string()
 }
 "/feed"=>content=json!({"items":[{"id":"s","title":"日出","playUrl":format!("{HOME}/clip.mp4")}],"pagecount":2,"total":3}).to_string(),
 "/api/v1/dramas/demo/episodes/2" if body!="{}"=>status="400 Bad Request",
 p if p.starts_with("/api/v1/")=>{
 let v=fixtures(p);
 if v.is_null(){status="404 Not Found"}
 else if !p.contains("/episodes/")&&!body.contains("sign="){status="400 Bad Request"}
 else{content=packed(string(&c["cryptKey"]).as_bytes(),string(&c["cryptIv"]).as_bytes(),v)}
 }
 _=>status="404 Not Found"
 }
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: {mime}\r\nConnection: close\r\n{more}\r\n{content}",
                        content.len()
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                    return;
                }
            });
        }
    });
    Transport { local: Some(addr) }
}
pub(super) async fn bytes(response: Response) -> Vec<u8> {
    to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap()
        .to_vec()
}
async fn media_response(net: &Transport, path: &str, range: &str, head: bool) -> ResultHttp {
    let mut headers = HeaderMap::new();
    if !range.is_empty() {
        headers.insert("range", range.parse().unwrap());
    }
    let cfg = allowed();
    proxy(
        net,
        &cfg,
        &format!("{HOME}{path}"),
        "/raw",
        &headers,
        head,
        &mut None,
    )
    .await
}
#[tokio::test]
async fn streaming() {
    let ended = Arc::new(AtomicUsize::new(0));
    let net = fixture(&cfg(), ended.clone()).await;
    for (p, code) in [("/local", 403), ("/loop", 502), ("/unsafe", 403)] {
        assert_eq!(
            media_response(&net, p, "", false).await.unwrap_err().0,
            code
        )
    }
    let redirected = media_response(&net, "/redirect", "", false).await.unwrap();
    assert_eq!(redirected.status(), 200);
    assert_eq!(bytes(redirected).await, b"0123456789");
    let manifest = media_response(&net, "/public-hls", "", false)
        .await
        .unwrap();
    assert_eq!(manifest.status(), 200);
    let body = String::from_utf8(bytes(manifest).await).unwrap();
    assert!(body.contains(&proxy_path("/raw", "http://new.invalid:8080/key")));
    assert!(body.contains(&proxy_path("/raw", "https://cdn.new.invalid:9443/chunk.ts")));
    let res = media_response(&net, "/clip.mp4", "bytes=2-4", false)
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers()["content-range"], "bytes 2-4/10");
    assert_eq!(bytes(res).await, b"234");
    let head = media_response(&net, "/clip.mp4", "", true).await.unwrap();
    assert_eq!(head.headers()["content-length"], "10");
    assert!(bytes(head).await.is_empty());
    let full = media_response(&net, "/clip.mp4", "", false).await.unwrap();
    assert_eq!(bytes(full).await, b"0123456789");
    for (path, status) in [("/fail", 503), ("/deny", 403), ("/missing", 404)] {
        let res = media_response(&net, path, "", false).await.unwrap();
        assert_eq!(res.status(), status);
        assert!(bytes(res).await.is_empty());
    }
    let res = media_response(&net, "/list", "", false).await.unwrap();
    let data = String::from_utf8(bytes(res).await).unwrap();
    for file in ["/v/init.mp4", "/key", "/v/film.ts?x=2&y=3"] {
        assert!(data.contains(&proxy_path("/raw", &format!("{HOME}{file}"))));
    }
    assert_eq!(
        media_response(&net, "/clip.mp4", "bytes=1-2,4-6", false)
            .await
            .unwrap_err()
            .0,
        416
    );
    let r = timeout(
        Duration::from_secs(2),
        media_response(&net, "/live", "", false),
    )
    .await
    .unwrap()
    .unwrap();
    use futures_util::StreamExt;
    let mut stream = r.into_body().into_data_stream();
    assert_eq!(stream.next().await.unwrap().unwrap().as_ref(), b"12345678");
    drop(stream);
    timeout(Duration::from_secs(3), async {
        while ended.load(Ordering::Relaxed) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await
        }
    })
    .await
    .unwrap();
}
pub(super) async fn channel(net: &Transport, all: &[V], tail: &str, args: &str) -> Net<V> {
    channel_origin(net, all, tail, args, "").await
}
#[tokio::test]
async fn youzi_detail_returns_cover_for_history_refresh() {
    let cfg = json!({"id":"youzi-cover","adapter":"youzi","site":HOME,"proxyCover":true});
    let net = fixture(&cfg, Arc::default()).await;
    let result = channel_origin(
        &net,
        &[cfg],
        "youzi-cover/detail/cover-fixture",
        "",
        "https://viewer.invalid",
    )
    .await
    .unwrap();
    assert!(
        string(&result["data"]["cover"])
            .starts_with("https://viewer.invalid/api/custom/youzi-cover/proxy?url=")
    );
    assert_eq!(result["data"]["episodes"][0]["ep"], "1");
}
async fn channel_origin(
    net: &Transport,
    all: &[V],
    tail: &str,
    args: &str,
    origin: &str,
) -> Net<V> {
    let query = url::form_urlencoded::parse(args.as_bytes())
        .into_owned()
        .collect();
    let r = channels::handle(
        net,
        all,
        &format!("/api/custom/{tail}"),
        &query,
        &HeaderMap::new(),
        origin,
        "GET",
        &mut None,
    )
    .await?;
    serde_json::from_slice(&bytes(r).await).map_err(|_| BAD)
}
#[tokio::test]
async fn composite_preserves_child_covers_and_retries_denied_child() {
    let net = Transport::default();
    let all = [
        json!({"id":"first","adapter":"static-json","proxyCover":true,"proxyMedia":true,"allowedMediaHosts":["pics.invalid"],"inlineItems":[{"id":"a","title":"Shared","cover":"https://pics.invalid/cover.jpg","playUrl":"http://127.0.0.1/main.m3u8"}]}),
        json!({"id":"second","adapter":"static-json","proxyCover":true,"proxyMedia":true,"allowedMediaHosts":["mock.invalid"],"inlineItems":[{"id":"b","title":"Shared","cover":"http://mock.invalid/other.jpg","playUrl":"http://mock.invalid/main.m3u8"}]}),
        json!({"id":"mix-ownership","adapter":"aggregate","sources":["first","second"],"allowedMediaHosts":["ungranted.invalid"]}),
    ];
    let origin = "https://viewer.invalid";
    let entries = channel_origin(&net, &all, "mix-ownership/list", "", origin)
        .await
        .unwrap();
    let row = &entries["items"][0];
    assert!(
        string(&row["cover"]).starts_with("https://viewer.invalid/api/custom/first/proxy?url=")
    );
    let id = string(&row["id"]);
    let detail = channel_origin(
        &net,
        &all,
        &format!("mix-ownership/detail/{id}"),
        "",
        origin,
    )
    .await
    .unwrap();
    assert_eq!(detail["data"]["cover"], row["cover"]);
    let play = channel_origin(
        &net,
        &all,
        "mix-ownership/play",
        &format!("id={id}"),
        origin,
    )
    .await
    .unwrap();
    assert_eq!(play["activeSource"], "second");
    assert!(
        string(&play["proxy"]).starts_with("https://viewer.invalid/api/custom/second/proxy?url=")
    );
    assert_eq!(
        channel(
            &net,
            &all,
            "mix-ownership/proxy",
            "url=http%3A%2F%2F127.0.0.1%2Fmain.m3u8"
        )
        .await
        .unwrap_err(),
        DENY
    );
}
#[tokio::test]
async fn series() {
    let c = cfg();
    let net = fixture(&c, Arc::default()).await;
    let list = [c];
    let nav = channel(&net, &list, "channels", "").await.unwrap();
    assert!(!nav.to_string().contains("signKey"));
    assert_eq!(nav["channels"][0]["id"], "demo");
    let categories = channel(&net, &list, "demo/categories", "").await.unwrap();
    assert!(
        categories["categories"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["id"] == "outdoor")
    );
    for q in [
        "q=demo",
        "category=all",
        "category=featured",
        "category=outdoor",
    ] {
        let data = channel(&net, &list, "demo/list", q).await.unwrap();
        assert_eq!(data["items"].as_array().unwrap().len(), 1);
        assert_eq!(data["items"][0]["id"], "demo");
        assert!(string(&data["items"][0]["cover"]).contains("/api/custom/demo/proxy?url="));
        if q == "q=demo" {
            assert_eq!(data["pagecount"], 2)
        }
    }
    let data = channel(&net, &list, "demo/detail/demo", "").await.unwrap();
    assert_eq!(data["data"]["episodes"][1]["ep"], "2");
    assert_eq!(data["data"]["episodes"][1]["duration"], 13);
    assert_eq!(data["data"]["related"][0]["id"], "side");
    for (hint, active) in [("h265", "h265"), ("auto-h265", "h265"), ("h264", "h264")] {
        let data = channel(
            &net,
            &list,
            "demo/play",
            &format!("id=demo&ep=2&source={hint}"),
        )
        .await
        .unwrap();
        assert_eq!(data["activeSource"], active);
        assert_eq!(data["lines"].as_array().unwrap().len(), 2);
    }
    let fallback = chengguo::lines(
        &list[0],
        &json!({"media":{"source_url":format!("{HOME}/clip.mp4")}}),
        "demo",
        "auto-h265",
    )
    .unwrap();
    assert_eq!(fallback["activeSource"], "h264");
}
#[tokio::test]
async fn feeds_and_composite() {
    let mut c = allowed();
    let net = fixture(&c, Arc::default()).await;
    c["inlineItems"] = json!([
        ["1", "测试", "作者", ["正常"], 60, "说明"],
        ["x", "隐藏", "", ["BL"]],
        ["2", "男同事"]
    ]);
    c["mediaBase"] = json!(HOME);
    c["id"] = json!("local");
    let mut page = allowed();
    page["id"] = json!("page");
    page["adapter"] = json!("paginated-api");
    page["listUrlTemplate"] = json!(format!("{HOME}/feed"));
    let all = [
        c,
        page,
        json!({"adapter":"aggregate","id":"mix","sources":["local","page"]}),
    ];
    let list = channel(&net, &all, "local/list", "q=测试").await.unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        channel(&net, &all, "page/list", "").await.unwrap()["total"],
        3
    );
    let entries = channel(&net, &all, "mix/list", "").await.unwrap();
    assert_eq!(entries["items"].as_array().unwrap().len(), 3);
    let id = media::text(&entries["items"][0]["id"]);
    let data = channel(&net, &all, "mix/play", &format!("id={id}"))
        .await
        .unwrap();
    assert!(string(&data["proxy"]).contains("/local/proxy?"));
    assert_eq!(
        channel(&net, &all, "mix/proxy", "url=s")
            .await
            .unwrap_err()
            .0,
        403
    );
}
#[tokio::test]
async fn worker_calls() {
    let net = fixture(&cfg(), Arc::default()).await;
    let c = json!({"site":HOME,"allowedMediaHosts":["mock.invalid"]});
    let query = HashMap::new();
    let run = |path: &'static str| {
        let svc = &net;
        let cfg = &c;
        let q = &query;
        async move {
            let uri: Uri = path.parse().unwrap();
            let r = primary::api(svc, cfg, &uri, &HeaderMap::new(), q, "", None)
                .await
                .unwrap();
            serde_json::from_slice::<V>(&bytes(r).await).unwrap()
        }
    };
    let home = run("/api/all").await;
    assert_eq!(
        home["sections"]["recommend"]["list"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        home["sections"]["topics"]["list"].as_array().unwrap().len(),
        1
    );
    let detail = run("/api/detail/22").await;
    assert_eq!(detail["list"][0]["episodes"][1]["ep"], "2");
    assert_eq!(run("/api/search/demo").await["list"][0]["vod_name"], "蓝天");
    for (page, id) in [(1, "1"), (2, "2"), (3, "")] {
        let q = HashMap::from([
            ("page".into(), page.to_string()),
            ("size".into(), "1".into()),
        ]);
        let response = primary::api(
            &net,
            &c,
            &"/api/ranks/fixed".parse().unwrap(),
            &HeaderMap::new(),
            &q,
            "",
            None,
        )
        .await
        .unwrap();
        let data: V = serde_json::from_slice(&bytes(response).await).unwrap();
        assert_eq!(data["pagecount"], 2);
        assert_eq!(data["total"], 2);
        assert_eq!(string(&data["list"][0]["vod_id"]), id);
    }
    for (path, page, pages) in [
        ("/api/ranks/hot", 3, 4),
        ("/api/ranks/hot", 4, 4),
        ("/api/topics", 2, 2),
    ] {
        let q = HashMap::from([
            ("page".into(), page.to_string()),
            ("size".into(), "50".into()),
        ]);
        let response = primary::api(
            &net,
            &c,
            &path.parse().unwrap(),
            &HeaderMap::new(),
            &q,
            "",
            None,
        )
        .await
        .unwrap();
        let data: V = serde_json::from_slice(&bytes(response).await).unwrap();
        assert_eq!(data["page"], page);
        assert_eq!(data["pagecount"], pages);
        assert_eq!(
            data["list"].as_array().unwrap().len(),
            usize::from(page != 4)
        );
        if path == "/api/topics" {
            assert_eq!(data["list"][0]["vod_id"], "topic_page-two");
        }
    }
    let mut direct = media::Query::new();
    direct.insert("url".to_owned(), format!("{HOME}/clip.mp4"));
    let reply = primary::api(
        &net,
        &c,
        &"/api/play".parse().unwrap(),
        &HeaderMap::new(),
        &direct,
        "",
        None,
    )
    .await
    .unwrap();
    let data: V = serde_json::from_slice(&bytes(reply).await).unwrap();
    assert_eq!(data["preferDirect"], true);
    direct.insert(
        "url".into(),
        "http://new.invalid:8443/video/77/clip.mp4".into(),
    );
    let reply = primary::api(
        &net,
        &c,
        &"/api/play".parse().unwrap(),
        &HeaderMap::new(),
        &direct,
        "",
        None,
    )
    .await
    .unwrap();
    let data: V = serde_json::from_slice(&bytes(reply).await).unwrap();
    assert_eq!(data["id"], "");
    assert_eq!(data["url"], "http://new.invalid:8443/video/77/clip.mp4");
}
