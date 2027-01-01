//! Network boundary. Never let an incoming request select a DNS resolver, client
//! headers, arbitrary port, credentials, or an unvalidated redirect destination.
use super::*;
use axum::http::header as hd;
use futures_util::stream;
use reqwest::{Client, Method, StatusCode, Url};
use std::sync::LazyLock;
use std::{net::IpAddr, time::Duration};

pub type Error = (u16, &'static str);
pub type Net<T> = Result<T, Error>;
pub const BAD: Error = (502, "上游响应无效");
pub const DENY: Error = (403, "禁止访问该地址");
pub const MISSING: Error = (404, "未找到该条内容");
pub const UNCONFIGURED: Error = (503, "上游未配置");
pub fn encoded(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~')
        .remove(b'!')
        .remove(b'*')
        .remove(b'(')
        .remove(b')')
        .remove(39);
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}
pub fn proxy_path(prefix: &str, url: &str) -> String {
    format!("{prefix}?url={}", encoded(url))
}
pub fn parse(s: &str) -> Net<Url> {
    let url = parse_media(s)?;
    if url.port().is_some() || url.domain().is_none() {
        return Err(DENY);
    }
    Ok(url)
}

// Every use of this parser must also pass the channel policy before fetching.
pub fn parse_media(s: &str) -> Net<Url> {
    if s.len() > 8192 || s.contains(['\\', '\r', '\n', '\0']) {
        return Err(DENY);
    }
    let u = Url::parse(s).map_err(|_| DENY)?;
    if !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || !matches!(u.scheme(), "https" | "http")
    {
        return Err(DENY);
    }
    let host = u.host_str().ok_or(DENY)?;
    let literal = match u.host() {
        Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
        _ => None,
    };
    if let Some(ip) = literal {
        if !public(ip) {
            return Err(DENY);
        }
    } else if !host.contains('.')
        || host.ends_with('.')
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err(DENY);
    }
    Ok(u)
}
pub(super) fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => !matches!(
            a.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, ..]
                | [192, 88, 99, ..]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, ..]
                | [203, 0, 113, ..]
        ),
        IpAddr::V6(a) => {
            let [a, b, ..] = a.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && a != 0x3fff
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}
#[derive(Clone, Default)]
pub struct Transport {
    #[cfg(test)]
    pub local: Option<SocketAddr>,
}
pub struct Policy {
    pub session_cfg: V,
    pub base: Url,
    pub hosts: Vec<String>,
    pub referer: String,
    pub ua: String,
}
impl Policy {
    pub fn api(raw: &str) -> Net<Self> {
        let base = parse(raw)?;
        Ok(Self {
            session_cfg: V::Null,
            base,
            hosts: vec![],
            referer: String::new(),
            ua: config("UPSTREAM_UA", "Mozilla/5.0"),
        })
    }
    pub fn media(cfg: &V) -> Net<Self> {
        if matches!(string(&cfg["adapter"]), "aggregate" | "curated") {
            return Err(DENY);
        }
        let hosts = cfg["allowedMediaHosts"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter_map(|h| h.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect::<Vec<_>>();
        let granted = if cfg["adapter"] == "hkdoll" {
            pages::issued(cfg)
        } else {
            vec![]
        };
        if cfg["adapter"] == "official-link" {
            return Err(DENY);
        }
        let base = hosts
            .iter()
            .chain(granted.iter())
            .find_map(|h| parse_media(&format!("https://{h}/")).ok())
            .ok_or(DENY)?;
        Ok(Self {
            session_cfg: if matches!(string(&cfg["adapter"]), "youzi" | "hkdoll") {
                cfg.clone()
            } else {
                V::Null
            },
            base,
            hosts,
            referer: string(&cfg["referer"]).to_owned(),
            ua: cfg["userAgent"]
                .as_str()
                .unwrap_or("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36")
                .to_owned(),
        })
    }
    pub fn check(&self, u: &Url) -> Net<()> {
        let host = u.host_str().ok_or(DENY)?;
        if u.domain().is_none() {
            // Literal addresses require an exact grant, never a suffix match.
            parse_media(u.as_str())?;
            if self.session_cfg["adapter"] == "hkdoll" && u.scheme() != "https" {
                return Err(DENY);
            }
            let authority = if let Some(port) = u.port() {
                if u.scheme() != "https" || port < 1024 {
                    return Err(DENY);
                }
                format!("{host}:{port}")
            } else {
                host.to_string()
            };
            return self
                .hosts
                .iter()
                .any(|h| h == &authority)
                .then_some(())
                .ok_or(DENY);
        }
        if let Some(port) = u.port() {
            if u.scheme() == "https"
                && port >= 1024
                && self.hosts.iter().any(|v| v == &format!("{host}:{port}"))
            {
                return Ok(());
            }
            return Err(DENY);
        }
        if self.session_cfg["adapter"] == "hkdoll" {
            if u.scheme() != "https" {
                return Err(DENY);
            }
            if pages::issued(&self.session_cfg)
                .iter()
                .any(|name| name == host)
            {
                return Ok(());
            }
            if self.hosts.is_empty() {
                return Err(DENY);
            }
        }
        if self.hosts.is_empty() {
            if u.origin() != self.base.origin() {
                return Err(DENY);
            }
        } else if !self
            .hosts
            .iter()
            .any(|h| host == h || host.strip_suffix(h).is_some_and(|s| s.ends_with('.')))
        {
            return Err(DENY);
        }
        Ok(())
    }
}
pub struct Payload {
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
}
impl Transport {
    async fn client(&self, url: &Url) -> Net<Client> {
        let host = url.host_str().ok_or(DENY)?;
        let port = url.port_or_known_default().ok_or(DENY)?;
        #[cfg(test)]
        if self.local.is_some() && !host.ends_with(".invalid") {
            return Err(DENY);
        }
        #[cfg(test)]
        let test_addr = self.local.filter(|_| host.ends_with(".invalid"));
        #[cfg(not(test))]
        let test_addr: Option<SocketAddr> = None;
        let literal = match url.host() {
            Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
            Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
            _ => None,
        };
        let addrs: Vec<SocketAddr> = if let Some(addr) = test_addr {
            vec![addr]
        } else if let Some(ip) = literal {
            vec![SocketAddr::new(ip, port)]
        } else {
            tokio::time::timeout(
                Duration::from_secs(4),
                tokio::net::lookup_host((host, port)),
            )
            .await
            .map_err(|_| BAD)?
            .map_err(|_| BAD)?
            .collect()
        };
        if addrs.is_empty()
            || addrs
                .iter()
                .any(|addr| !public(addr.ip()) && !self.test_address(*addr))
        {
            return Err(DENY);
        }
        let addrs = &addrs[..addrs.len().min(8)];
        static TLS: std::sync::Once = std::sync::Once::new();
        TLS.call_once(|| {
            let _ = rustls_rustcrypto::provider().install_default();
        });
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        if literal.is_none() {
            builder = builder.resolve_to_addrs(host, addrs);
        }
        builder
            .connect_timeout(Duration::from_secs(6))
            .read_timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| BAD)
    }
    fn test_address(&self, _addr: SocketAddr) -> bool {
        #[cfg(test)]
        {
            self.local == Some(_addr)
        }
        #[cfg(not(test))]
        {
            false
        }
    }
    pub async fn fetch(
        &self,
        p: &Policy,
        target: &str,
        method: Method,
        headers: HeaderMap,
        body: Option<Payload>,
    ) -> Net<reqwest::Response> {
        let mut url = parse_media(target)?;
        for _ in 0..=4 {
            p.check(&url)?;

            let client = self.client(&url).await?;
            #[cfg(test)]
            let endpoint = if let Some(local) = self.local
                && url.domain().is_some_and(|h| h.ends_with(".invalid"))
            {
                let mut copy = url.clone();
                // The pinned in-process test listener speaks plain HTTP only.
                copy.set_scheme("http").map_err(|_| DENY)?;
                copy.set_port(Some(local.port())).map_err(|_| DENY)?;
                copy
            } else {
                url.clone()
            };
            #[cfg(not(test))]
            let endpoint = url.clone();
            let mut req = client
                .request(method.clone(), endpoint)
                .header(hd::USER_AGENT, &p.ua)
                .headers(headers.clone());
            #[cfg(test)]
            if self.local.is_some() && url.path() == "/timeout" {
                req = req.timeout(Duration::from_millis(120));
            }
            if let Some(cookie) = pages::session_header(&p.session_cfg, &url) {
                req = req.header(hd::COOKIE, cookie);
            }
            if !p.referer.is_empty() {
                req = req.header(hd::REFERER, &p.referer);
            }
            if let Some(payload) = body {
                req = req
                    .header(hd::CONTENT_TYPE, payload.content_type)
                    .body(payload.bytes);
                return req.send().await.map_err(|_| BAD);
            }
            let res = req.send().await.map_err(|_| BAD)?;
            if !matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(res);
            }
            if headers.contains_key(hd::COOKIE) || headers.contains_key(hd::AUTHORIZATION) {
                return Err(DENY);
            }
            let dest = url
                .join(header(res.headers(), "location"))
                .map_err(|_| DENY)?;
            if url.scheme() == "https" && dest.scheme() != "https" {
                return Err(DENY);
            }
            url = parse_media(dest.as_str())?;
        }
        Err(BAD)
    }
    pub async fn text(&self, target: &str, referer: &str, body: Option<Payload>) -> Net<String> {
        let mut policy = Policy::api(target)?;
        policy.referer = referer.into();
        let method = if body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let r = self
            .fetch(&policy, target, method, HeaderMap::new(), body)
            .await?;
        require_success(&r)?;
        String::from_utf8(bounded(r, 4 * 1024 * 1024).await?).map_err(|_| BAD)
    }
    pub async fn data(&self, target: &str, referer: &str, body: Option<Payload>) -> Net<V> {
        serde_json::from_str(&self.text(target, referer, body).await?).map_err(|_| BAD)
    }
}
pub fn require_success(r: &reqwest::Response) -> Net<()> {
    match r.status().as_u16() {
        200..=299 => Ok(()),
        404 => Err(MISSING),
        503 => Err((503, "上游繁忙")),
        401 | 403 => Err((r.status().as_u16(), "上游拒绝访问")),
        _ => Err(BAD),
    }
}
pub async fn bounded(mut r: reqwest::Response, max: usize) -> Net<Vec<u8>> {
    if r.content_length().is_some_and(|n| n > max as u64) {
        return Err(BAD);
    }
    let mut out = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(|_| BAD)? {
        if out.len() + chunk.len() > max {
            return Err(BAD);
        }
        out.extend_from_slice(&chunk)
    }
    Ok(out)
}
pub fn response_base(response: &reqwest::Response) -> Net<Url> {
    let base = response.url().clone();
    #[cfg(test)]
    if base.domain().is_some_and(|h| h.ends_with(".invalid")) {
        let mut local = base;
        local.set_port(None).map_err(|_| BAD)?;
        return Ok(local);
    }
    Ok(base)
}

fn manifest(text: &str, url: &Url, prefix: &str, policy: &Policy) -> Net<String> {
    static ATTR: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r#"(?i)URI="([^"]+)""#).unwrap());
    let rewrite = |v: &str| -> Net<String> {
        let abs = url.join(v).map_err(|_| DENY)?;
        let u = parse_media(abs.as_str())?;
        policy.check(&u)?;
        Ok(proxy_path(prefix, u.as_str()))
    };
    let mut out = Vec::new();
    for line in text.split('\n') {
        let s = line.trim();
        if s.starts_with('#') {
            let mut offset = 0;
            let mut next = String::new();
            for cap in ATTR.captures_iter(line) {
                let m = cap.get(1).unwrap();
                next.push_str(&line[offset..m.start()]);
                next.push_str(&rewrite(m.as_str())?);
                offset = m.end();
            }
            next.push_str(&line[offset..]);
            out.push(next)
        } else if s.is_empty() {
            out.push(String::new())
        } else {
            out.push(rewrite(s)?)
        }
    }
    Ok(out.join("\n"))
}
pub struct Meter {
    pub state: Shared,
    pub user: V,
}
impl Meter {
    pub async fn count(&self, n: usize) {
        if n > 0 {
            let state = self.state.clone();
            let user = self.user.clone();
            let _ = tokio::task::spawn_blocking(move || {
                state.lock().unwrap().traffic.record(&user, 0, n as u64)
            })
            .await;
        }
    }
}
pub async fn proxy(
    net: &Transport,
    cfg: &V,
    url: &str,
    prefix: &str,
    headers: &HeaderMap,
    head: bool,
    meter: &mut Option<Meter>,
) -> ResultHttp {
    if fruit::is_cover(cfg, url) {
        let mut response = media::cover(net, cfg, url).await?;
        if head {
            *response.body_mut() = Body::empty();
        }
        return Ok(response);
    }
    let policy = Policy::media(cfg)?;
    let mut extra = HeaderMap::new();
    if let Some(v) = headers.get(hd::IF_RANGE) {
        extra.insert(hd::IF_RANGE, v.clone());
    }
    if let Some(range) = headers.get(hd::RANGE)
        && !url
            .split('?')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .ends_with(".m3u8")
    {
        static RANGE: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r"^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$").unwrap());
        if !RANGE.is_match(range.to_str().unwrap_or_default()) {
            return Err((416, "无效范围"));
        }
        extra.insert(hd::RANGE, range.clone());
    }
    let mut upstream = net
        .fetch(
            &policy,
            url,
            if head { Method::HEAD } else { Method::GET },
            extra,
            None,
        )
        .await?;
    let status = upstream.status();
    let mime = header(upstream.headers(), "content-type").to_ascii_lowercase();
    let mut builder = Response::builder()
        .status(status)
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, no-store")
        .header("content-security-policy", "default-src 'none'; sandbox");
    for k in [
        hd::ACCEPT_RANGES,
        hd::CONTENT_RANGE,
        hd::ETAG,
        hd::LAST_MODIFIED,
        hd::CONTENT_LENGTH,
    ] {
        if let Some(v) = upstream.headers().get(&k) {
            builder = builder.header(k, v)
        }
    }
    if !status.is_success() {
        return builder
            .body(Body::empty())
            .map(|mut res| {
                res.headers_mut().remove(hd::CONTENT_LENGTH);
                res
            })
            .map_err(|_| BAD);
    }
    let safe_type = if mime.starts_with("image/") && !mime.contains("svg")
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime.contains("mpegurl")
    {
        &mime
    } else {
        "application/octet-stream"
    };
    builder = builder.header(hd::CONTENT_TYPE, safe_type);
    if head {
        return builder.body(Body::empty()).map_err(|_| BAD);
    }
    let mut initial = Vec::new();
    if status != StatusCode::PARTIAL_CONTENT {
        while initial.len() < 7 {
            let Some(chunk) = upstream.chunk().await.map_err(|_| BAD)? else {
                break;
            };
            initial.extend_from_slice(&chunk);
            if !b"#EXTM3U".starts_with(&initial) {
                break;
            }
        }
        if initial.starts_with(b"#EXTM3U") || mime.contains("mpegurl") {
            let base = response_base(&upstream)?;
            let cap = 2 * 1024 * 1024;
            if initial.len() > cap {
                return Err(BAD);
            }
            initial.extend(bounded(upstream, cap - initial.len()).await?);
            let text = std::str::from_utf8(&initial).map_err(|_| BAD)?;
            if !text.starts_with("#EXTM3U") {
                return Err(BAD);
            }
            return Ok(reply(
                200,
                "application/vnd.apple.mpegurl",
                "no-store",
                manifest(text, &base, prefix, &policy)?,
            ));
        }
    }
    // Body owns the upstream response. Dropping the downstream body cancels reads.
    let first = (!initial.is_empty()).then(|| axum::body::Bytes::from(initial));
    let chunks = stream::unfold(
        (upstream, first, meter.take()),
        |(mut r, initial, account)| async move {
            let part = match initial {
                Some(bytes) => Ok(bytes),
                None => r.chunk().await.transpose()?,
            };
            if let (Some(m), Ok(bytes)) = (&account, &part) {
                m.count(bytes.len()).await;
            }
            Some((part, (r, None, account)))
        },
    );
    builder.body(Body::from_stream(chunks)).map_err(|_| BAD)
}

#[test]
fn scoped_media_ports_and_mixed_hosts() {
    let cfg = json!({"allowedMediaHosts":["127.0.0.1","cdn.invalid","edge.invalid:8443"]});
    let p = Policy::media(&cfg).unwrap();
    let ok = |s: &str| parse_media(s).is_ok_and(|u| p.check(&u).is_ok());
    assert!(ok("https://cdn.invalid/video.m3u8"));
    assert!(ok("https://edge.invalid:8443/video.m3u8"));
    assert!(parse("https://edge.invalid:8443/").is_err());
    for url in [
        "https://127.0.0.1/",
        "https://cdn.invalid:8443/",
        "https://edge.invalid:9443/",
        "https://other.edge.invalid:8443/",
        "http://edge.invalid:8443/",
        "https://169.254.169.254:8443/",
    ] {
        assert!(!ok(url));
    }
    let base = parse_media("https://edge.invalid:8443/a/main.m3u8").unwrap();
    assert!(manifest("#EXTM3U\n../b.ts", &base, "/proxy", &p).is_ok());
    assert!(
        manifest(
            "#EXTM3U\nhttps://edge.invalid:9443/b.ts",
            &base,
            "/proxy",
            &p
        )
        .is_err()
    );
}

#[tokio::test]
async fn literal_media_needs_exact_public_authority() {
    let cfg = json!({"allowedMediaHosts":["8.8.8.8:8443","127.0.0.1:8443","169.254.169.254:8443","[2606:4700:4700::1111]:8443"]});
    let p = Policy::media(&cfg).unwrap();
    let ok = |s: &str| parse_media(s).is_ok_and(|u| p.check(&u).is_ok());
    assert!(ok("https://8.8.8.8:8443/cover.jpg"));
    assert!(ok("https://[2606:4700:4700::1111]:8443/cover.jpg"));
    for s in [
        "http://8.8.8.8:8443/",
        "https://8.8.8.8/",
        "https://8.8.8.8:9443/",
        "https://8.8.4.4:8443/",
        "https://127.0.0.1:8443/",
        "https://2130706433:8443/",
        "https://0x7f000001:8443/",
        "https://169.254.169.254:8443/",
        "https://[::ffff:127.0.0.1]:8443/",
    ] {
        assert!(!ok(s), "{s}");
    }
    assert!(parse("https://8.8.8.8/").is_err());
    let base = parse_media("https://8.8.8.8:8443/main.m3u8").unwrap();
    assert!(manifest("#EXTM3U\nsegment.ts", &base, "/proxy", &p).is_ok());
    let net = Transport::default();
    // Building a literal-address client performs no DNS or network request.
    assert!(net.client(&base).await.is_ok());
    assert!(
        net.client(&Url::parse("https://127.0.0.1:8443/").unwrap())
            .await
            .is_err()
    );
}
