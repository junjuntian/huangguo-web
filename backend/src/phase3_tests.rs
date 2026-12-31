use super::network_tests::*;
use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload as Packet},
};
use axum::http::Uri;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64};
use hkdf::Hkdf;
use p256::{PublicKey, ecdh::EphemeralSecret, elliptic_curve::sec1::ToEncodedPoint};
use rand_core::OsRng;
use serde_json::json as j;
use sha256_old::Sha256 as Sha;
use upstream::*;

#[test]
fn authenticated_envelope() {
    let c = cfg();
    let req = chengguo::request(&c, false, 1800000000).unwrap();
    let pairs: HashMap<_, _> = url::form_urlencoded::parse(&req.bytes)
        .into_owned()
        .collect();
    assert_eq!(pairs.len(), 5);
    let data = &pairs["data"];
    let clear = media::unpad(
        string(&c["cryptKey"]).as_bytes(),
        string(&c["cryptIv"]).as_bytes(),
        &STANDARD.decode(data).unwrap(),
    )
    .unwrap();
    assert_eq!(clear, b"{}");
    let msg = ["client", "data", "timestamp"]
        .map(|key| format!("{key}={}", pairs[key]))
        .join("&");
    let expected = hex::encode(Sha256::digest(msg + string(&c["signKey"])));
    use md5::{Digest as Old, Md5};
    assert!(pairs["sign"] == hex::encode(<Md5 as Old>::digest(expected)));
    assert_eq!(chengguo::request(&c, true, 0).unwrap().bytes, b"{}")
}
#[test]
fn untrusted_id_and_composites() {
    let c = allowed();
    let mut bad = c.clone();
    bad["adapter"] = j!("aggregate");
    assert!(
        channels::play_response(
            &bad,
            "x",
            "1",
            &json!({"url":"http://mock.invalid/"}),
            "",
            &[bad.clone()]
        )
        .is_err()
    );
    for u in [
        "file:///tmp/x",
        "http://x.invalid:9000/",
        "http://x@mock.invalid/a",
        "http://[::1]/",
        "http://169.254.169.254/",
        "http://user:pass@mock.invalid/",
    ] {
        assert!(parse(u).is_err())
    }
    let uri: Uri = "/api/custom/disabled/proxy?url=bad".parse().unwrap();
    assert!(media::scope(uri.path()));
    assert!(!media::scope("/api/library"));
    assert!(!media::scope("/api/admin/users"));
    assert!(media::blocked(
        &j!({"title":"动画","tags":["ＢＬ"]}),
        &V::Null
    ));
    assert!(!media::blocked(
        &j!({"title":"同事聚会","tags":["BLG"]}),
        &V::Null
    ));
}
#[tokio::test]
async fn synthetic_dns_and_redirect_rejections() {
    let c = cfg();
    let net = fixture(&c, Arc::default()).await;
    for x in [
        "http://notmock.invalid/file",
        "http://mock.invalid.evil.invalid/file",
        "http://localhost/",
        "http://127.0.0.1/",
        "file:///etc/hosts",
    ] {
        let r = proxy(&net, &c, x, "/p", &HeaderMap::new(), false, &mut None).await;
        assert_eq!(r.unwrap_err().0, 403);
    }
    for host in [
        "0.0.0.0",
        "100.64.0.1",
        "127.0.0.1",
        "172.20.0.1",
        "192.168.1.1",
        "192.0.2.1",
        "198.18.0.1",
        "198.51.100.1",
        "::1",
        "::ffff:10.0.0.1",
        "fc00::2",
        "fe80::1",
        "2001:db8::1",
        "2002:7f00:1::1",
    ] {
        assert!(!upstream::public(host.parse().unwrap()));
    }
    let mut cfg = allowed();
    for a in ["curated", "aggregate", "official-link"] {
        cfg["adapter"] = j!(a);
        assert_eq!(
            proxy(
                &net,
                &cfg,
                "http://mock.invalid/clip.mp4",
                "/p",
                &HeaderMap::new(),
                false,
                &mut None
            )
            .await
            .unwrap_err()
            .0,
            403
        )
    }
}
#[test]
fn curated_pool_does_not_publish_raw_state() {
    let cfg = j!({"id":"c","adapter":"curated"});
    let views = j!({"items":[
 {"id":"x","title":"日出","tier":"A","pixels":1080,"lines":[{"channelId":"demo","itemId":"1","alive":true}],"internalNote":"internal-only"},
 {"id":"dead","title":"失效","pixels":720,"lines":[{"channelId":"demo","alive":false}]},
 {"id":"hidden","title":"不展示","tier":"rejected","pixels":720,"lines":[{"channelId":"demo","alive":true}]},
 {"id":"small","title":"小图","pixels":360,"lines":[{"channelId":"demo","alive":true}]},
 {"id":"generated","title":"AI 作品","pixels":1080,"lines":[{"channelId":"demo","alive":true}]},
 {"id":"missing","title":"无源","pixels":1080,"lines":[{"channelId":"gone"}]},
 {"id":"pin","title":"置顶","pinned":true,"pixels":720,"lines":[{"channelId":"demo","itemId":"3"}]}]});
    let rows = composite::pool(&views, &[allowed()], &cfg, "").unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "pin");
    assert!(!rows[1].to_string().contains("internal-only"));
}

// A fresh peer per test. No live handshake, imported browser token or third-party JS.
#[tokio::test]
async fn playback_exchange() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let net = Transport { local: Some(addr) };
    let fake = tokio::spawn(async move {
        let mut keys = vec![];
        let t = Utc::now().timestamp();
        let parts = ["server", "1", "session"];
        let context = [
            &config("DX_PROTOCOL", "dx150-edge-v1"),
            "playback",
            parts[0],
            parts[1],
            parts[2],
        ]
        .join("\n");
        let salt = rand_bytes::<16>();
        for step in 0..2 {
            let (mut conn, _) = listener.accept().await.unwrap();
            let mut data = Vec::new();
            let req: V = loop {
                let mut chunk = [0u8; 2048];
                let n = conn.read(&mut chunk).await.unwrap();
                assert_ne!(n, 0);
                data.extend_from_slice(&chunk[..n]);
                let raw = std::str::from_utf8(&data).unwrap();
                if let Some((_, body)) = raw.split_once("\r\n\r\n")
                    && let Ok(v) = serde_json::from_str(body)
                {
                    break v;
                }
            };
            let resp = if step == 0 {
                let peer =
                    PublicKey::from_sec1_bytes(&B64.decode(string(&req["client_pub"])).unwrap())
                        .unwrap();
                let local = EphemeralSecret::random(&mut OsRng);
                let shared = local.diffie_hellman(&peer);
                let schedule = Hkdf::<Sha>::new(Some(&salt), shared.raw_secret_bytes());
                for dir in ["req", "res"] {
                    let mut bytes = [0u8; 32];
                    schedule
                        .expand(format!("{context}\n{dir}").as_bytes(), &mut bytes)
                        .unwrap();
                    keys.push(Aes256Gcm::new_from_slice(&bytes).unwrap());
                }
                j!({"v":1,"type":"hello","site":parts[0],"kid":parts[1],"sid":parts[2],"server_time":t,"expires_at":t+60,"server_pub":B64.encode(local.public_key().to_encoded_point(false)),"salt":B64.encode(salt)})
            } else {
                let mut iv = Nonce::default();
                iv[11] = 1;
                let aad = |d: &str| format!("{context}\n{d}\n1\n{t}");
                let bytes = B64.decode(string(&req["ciphertext"])).unwrap();
                let clear = keys[0]
                    .decrypt(
                        &iv,
                        Packet {
                            msg: &bytes,
                            aad: aad("req").as_bytes(),
                        },
                    )
                    .unwrap();
                let p: V = serde_json::from_slice(&clear).unwrap();
                assert_eq!(p["request"]["path"], "/api/videos/22/episodes/2/playback");
                let payload = j!({"data":{"streams":{"main":format!("{HOME}/clip.mp4"),"hevc":format!("{HOME}/alt.m3u8")},"duration":50}});
                let inner = j!({"status":200,"body":STANDARD.encode(payload.to_string())});
                let bytes = keys[1]
                    .encrypt(
                        &iv,
                        Packet {
                            msg: inner.to_string().as_bytes(),
                            aad: aad("res").as_bytes(),
                        },
                    )
                    .unwrap();
                j!({"ciphertext":B64.encode(bytes)})
            };
            let text = resp.to_string();
            conn.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{text}",text.len()).as_bytes()).await.unwrap();
        }
    });
    let body = playback::request(&net, HOME, "2", "22").await.unwrap();
    assert_eq!(body["duration"], 50);
    fake.await.unwrap()
}
