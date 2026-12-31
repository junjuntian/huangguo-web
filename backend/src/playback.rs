//! Single-use client for the configured, authorized playback protocol.
//! No alternate transport or access fallback if an upstream denies the request.
use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload as Message},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64},
};
use p256::{PublicKey, ecdh::EphemeralSecret, elliptic_curve::sec1::ToEncodedPoint};
use rand_core::OsRng;
use upstream::*;
fn packet(body: V) -> Payload {
    Payload {
        content_type: "application/json",
        bytes: body.to_string().into_bytes(),
    }
}
pub async fn request(net: &Transport, site: &str, episode: &str, id: &str) -> Net<V> {
    if ![episode, id]
        .iter()
        .all(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err((400, "无效剧集"));
    }
    let path = config("DX_PLAYBACK_ENDPOINT", "/api/playback/request");
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return Err(UNCONFIGURED);
    }
    let target = format!("{site}{path}");
    let referer = format!("{site}/");
    let secret = EphemeralSecret::random(&mut OsRng);
    let public = B64.encode(secret.public_key().to_encoded_point(false));
    let hello = net
        .data(
            &target,
            &referer,
            Some(packet(json!({"v":1,"type":"hello","client_pub":public}))),
        )
        .await?;
    if hello["v"] != 1 || hello["type"] != "hello" {
        return Err(BAD);
    }
    let unbase = |key: &str| B64.decode(string(&hello[key])).map_err(|_| BAD);
    let peer = PublicKey::from_sec1_bytes(&unbase("server_pub")?).map_err(|_| BAD)?;
    let shared = secret.diffie_hellman(&peer);
    let time = hello["server_time"].as_i64().ok_or(BAD)?;
    if hello["expires_at"].as_i64().ok_or(BAD)? <= time.saturating_add(5) {
        return Err(BAD);
    }
    let protocol = config("DX_PROTOCOL", "dx150-edge-v1");
    let info = [
        &protocol,
        "playback",
        string(&hello["site"]),
        string(&hello["kid"]),
        string(&hello["sid"]),
    ]
    .join("\n");
    let schedule =
        hkdf::Hkdf::<sha256_old::Sha256>::new(Some(&unbase("salt")?), shared.raw_secret_bytes());
    let cipher = |d: &str| -> Net<Aes256Gcm> {
        let mut key = [0u8; 32];
        schedule
            .expand(format!("{info}\n{d}").as_bytes(), &mut key)
            .map_err(|_| BAD)?;
        Aes256Gcm::new_from_slice(&key).map_err(|_| BAD)
    };
    // This client opens a fresh session and submits exactly one request.
    let mut nonce = Nonce::default();
    nonce[11] = 1;
    let aad = |dir: &str| format!("{info}\n{dir}\n1\n{time}");
    let inner = json!({"request":{"method":"POST","path":format!("/api/videos/{id}/episodes/{episode}/playback"),"body":STANDARD.encode(b"{}"),"content_type":"application/json","visitor_id":""}});
    let encrypted = cipher("req")?
        .encrypt(
            &nonce,
            Message {
                msg: inner.to_string().as_bytes(),
                aad: aad("req").as_bytes(),
            },
        )
        .map_err(|_| BAD)?;
    let call = json!({"v":1,"type":"call","kid":hello["kid"],"sid":hello["sid"],"seq":1,"ts":time,"ciphertext":B64.encode(encrypted)});
    let answer = net.data(&target, &referer, Some(packet(call))).await?;
    let bytes = B64.decode(string(&answer["ciphertext"])).map_err(|_| BAD)?;
    let plain = cipher("res")?
        .decrypt(
            &nonce,
            Message {
                msg: &bytes,
                aad: aad("res").as_bytes(),
            },
        )
        .map_err(|_| BAD)?;
    let inner: V = serde_json::from_slice(&plain).map_err(|_| BAD)?;
    if inner["status"] != 200 {
        return Err(BAD);
    }
    let data = STANDARD.decode(string(&inner["body"])).map_err(|_| BAD)?;
    let parsed: V = serde_json::from_slice(&data).map_err(|_| BAD)?;
    Ok(parsed["data"].clone())
}
