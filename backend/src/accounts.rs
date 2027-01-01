use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use subtle::ConstantTimeEq;
fn random(n: usize) -> Vec<u8> {
    let mut bytes = vec![0; n];
    getrandom::fill(&mut bytes).expect("OS randomness");
    bytes
}
fn derive(pass: &str, salt: &str) -> [u8; 64] {
    let mut hash = [0; 64];
    scrypt::scrypt(
        pass.as_bytes(),
        salt.as_bytes(),
        &scrypt::Params::new(14, 8, 1, 64).unwrap(),
        &mut hash,
    )
    .unwrap();
    hash
}
fn verify(pass: &str, stored: &str) -> bool {
    let fields: Vec<_> = stored.split('$').collect();
    if let ["scrypt", salt, expected] = fields.as_slice()
        && !salt.is_empty()
        && let Ok(bytes) = hex::decode(expected)
    {
        return bool::from(derive(pass, salt).as_slice().ct_eq(&bytes));
    }
    false
}

fn set_password(u: &mut V, p: &V) -> Result<String, (u16, &'static str)> {
    let mut password = string(p).to_owned();
    if password.is_empty() && (p.is_null() || p == "") {
        let chars = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%!";
        // Reject the short final bucket so each allowed character is equally likely.
        while password.len() < 12 {
            for byte in random(16) {
                if usize::from(byte) < 256 / chars.len() * chars.len() {
                    password.push(chars[usize::from(byte) % chars.len()] as char);
                }
                if password.len() == 12 {
                    break;
                }
            }
        }
    }
    if !(6..=64).contains(&password.encode_utf16().count()) {
        return Err((400, "密码长度须为 6–64 位"));
    }
    if password.trim().is_empty() {
        return Err((400, "密码不能全为空白字符"));
    }
    let salt = hex::encode(random(16));
    u["passwordHash"] = json!(format!(
        "scrypt${salt}${}",
        hex::encode(derive(&password, &salt))
    ));
    Ok(password)
}
fn public(u: &V) -> V {
    user_view(u, false)
}
fn user_view(u: &V, admin: bool) -> V {
    let mut out = json!({"username":u["username"],"role":if admin{"admin"}else{"user"},"managedByEnv":admin,"enabled":u["enabled"]!=false});
    for k in [
        "createdAt",
        "updatedAt",
        "note",
        "lastLoginAt",
        "lastLoginIp",
    ] {
        out[k] = json!(string(&u[k]));
    }
    out
}
fn version(u: &V) -> u64 {
    if u["role"] == "admin" {
        0
    } else {
        u["tokenVersion"]
            .as_u64()
            .or_else(|| string(&u["tokenVersion"]).parse().ok())
            .unwrap_or(1)
            .max(1)
    }
}
fn matches(u: &V, name: &str) -> bool {
    string(&u["username"]).eq_ignore_ascii_case(name)
}
impl Service {
    fn users(&self) -> std::io::Result<V> {
        let mut saved = match fs::read(&self.file) {
            Ok(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => json!({"users":[]}),
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({"users":[]}),
            Err(e) => return Err(e),
        };
        if saved.is_array() {
            saved = json!({"users":saved})
        }
        if !saved["users"].as_array().is_some_and(|rows| {
            rows.iter()
                .all(|u| u.is_object() && !string(&u["username"]).is_empty())
        }) {
            return Err(std::io::Error::other("invalid users"));
        }
        Ok(saved)
    }
    fn sign(&self, data: &str) -> String {
        let mut mac = Hmac::<sha256_old::Sha256>::new_from_slice(self.secret.as_bytes()).unwrap();
        mac.update(data.as_bytes());
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    }
    pub fn session(&self, cookies: &str) -> Option<V> {
        if !self.enabled() {
            return Some(self.admin_record());
        }
        let raw = cookies
            .split(';')
            .filter_map(|p| p.trim().strip_prefix("sid_auth="))
            .next_back()?;
        let token = percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .ok()?;
        let (data, mac) = token.rsplit_once('.')?;
        if !bool::from(self.sign(data).as_bytes().ct_eq(mac.as_bytes())) {
            return None;
        }
        let fields: Vec<_> = data.split('.').collect();
        match fields.as_slice() {
            ["perm", name] if *name == self.admin => Some(self.admin_record()),
            [name, exp]
                if *name == self.admin && exp.parse::<i64>().ok()? > Utc::now().timestamp() =>
            {
                Some(self.admin_record())
            }
            ["v2", name, ver] => {
                if ver.is_empty() || !ver.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let ver = ver.parse::<u64>().ok()?;
                if name.eq_ignore_ascii_case(&self.admin) {
                    return Some(self.admin_record());
                }
                let users = self.users().ok()?;
                let mut u = users["users"]
                    .as_array()?
                    .iter()
                    .find(|u| matches(u, name) && u["enabled"] != false && version(u) == ver)?
                    .clone();
                u["role"] = json!("user");
                Some(u)
            }
            _ => None,
        }
    }
    pub fn cookie(&self, res: &mut Response, user: Option<&V>, secure: bool) {
        let (value, ttl) = if let Some(u) = user {
            let payload = format!("v2.{}.{}", string(&u["username"]), version(u));
            let token = format!("{payload}.{}", self.sign(&payload));
            const COOKIE_ESCAPE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
                .remove(b'.')
                .remove(b'_')
                .remove(b'-')
                .remove(b'~')
                .remove(b'!')
                .remove(b'(')
                .remove(b')')
                .remove(b'*')
                .remove(39);
            (
                percent_encoding::utf8_percent_encode(&token, COOKIE_ESCAPE).to_string(),
                self.ttl,
            )
        } else {
            (String::new(), 0)
        };
        let value = format!(
            "sid_auth={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={ttl}{}",
            if secure { "; Secure" } else { "" }
        );
        res.headers_mut()
            .insert("set-cookie", value.parse().unwrap());
    }
    pub fn login(&mut self, ip: &str, p: &V, size: usize) -> Result<V, (u16, &'static str)> {
        let file = login_guard::path(&self.file);
        let ms = login_guard::duration_ms(&config("AUTH_LOGIN_BAN_SEC", "86400"));
        login_guard::attempt(&file, ip, Utc::now().timestamp_millis(), ms, || {
            self.authenticate(ip, p, size)
        })
    }
    fn authenticate(
        &mut self,
        ip: &str,
        p: &V,
        size: usize,
    ) -> Result<Option<V>, (u16, &'static str)> {
        let name = string(&p["username"]).trim();
        let pass = string(&p["password"]);
        let meta =
            json!({"lastLoginAt":now(),"lastLoginIp":ip.chars().take(64).collect::<String>()});
        let mut found = None;
        if size <= 4096 && !pass.is_empty() && !name.is_empty() {
            if name.eq_ignore_ascii_case(&self.admin) {
                if bool::from(pass.as_bytes().ct_eq(self.pass.as_bytes())) {
                    self.meta = meta;
                    found = Some(self.admin_record())
                }
            } else {
                let mut db = self.users().map_err(|_| (502, "读取失败"))?;
                if let Some(u) = db["users"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|u| matches(u, name))
                    && u["enabled"] != false
                    && verify(pass, string(&u["passwordHash"]))
                {
                    u.as_object_mut()
                        .unwrap()
                        .extend(meta.as_object().unwrap().clone());
                    found = Some(u.clone());
                    save(&self.file, &db).map_err(|_| (502, "写入失败"))?;
                }
            }
        }
        if let Some(mut u) = found {
            if !matches(&u, &self.admin) {
                u["role"] = json!("user")
            }
            return Ok(Some(u));
        }
        Ok(None)
    }
    pub fn manage(&mut self, path: &str, method: &str, p: &V) -> ResultHttp {
        let mut db = self.users().map_err(|_| (500, "读取失败"))?;
        let users = db["users"].as_array_mut().unwrap();
        let base = "/api/admin/users";
        if path == base && method == "GET" {
            let mut list = Vec::new();
            if !self.admin.is_empty() {
                list.push(user_view(&self.admin_record(), true))
            }
            list.extend(users.iter().map(public));
            for u in &mut list {
                u["traffic"] = self.traffic.summary(u)
            }
            return Ok(json(
                200,
                json!({"users":list,"trafficSince":self.traffic.state["since"],"trafficError":self.traffic.error}),
            ));
        }
        let creating = method == "POST" && path == base;
        let target = path.strip_prefix("/api/admin/users/").unwrap_or_default();
        if !creating
            && (target.is_empty() || target.contains('/') || !matches!(method, "PATCH" | "DELETE"))
        {
            return Err((404, "未知的管理接口"));
        }
        let decoded = percent_encoding::percent_decode_str(target).decode_utf8_lossy();
        let name = if creating {
            string(&p["username"])
        } else {
            &decoded
        }
        .trim();
        if creating
            && (!(2..=32).contains(&name.len())
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
        {
            return Err((400, "用户名须为 2–32 位字母、数字、点、下划线或连字符"));
        }
        if name.eq_ignore_ascii_case(&self.admin) {
            return Err((
                400,
                match method {
                    "POST" => "不能创建与管理员重名的账号",
                    "DELETE" => "不能删除管理员账号",
                    _ => "管理员账号由环境变量托管，请通过服务器配置修改",
                },
            ));
        }
        let index = users.iter().position(|u| matches(u, name));
        let stamp = now();
        let u = if creating {
            if index.is_some() {
                return Err((400, "该用户名已存在"));
            }
            users.push(json!({"username":name,"enabled":true,"tokenVersion":1,"createdAt":stamp,"lastLoginAt":"","lastLoginIp":""}));
            users.last_mut().unwrap()
        } else {
            let idx = index.ok_or((404, "账号不存在"))?;
            if method == "DELETE" {
                let old = public(&users.remove(idx));
                save(&self.file, &db).map_err(|_| (500, "写入失败"))?;
                self.traffic.remove(&old);
                return Ok(json(200, json!({"ok":true})));
            }
            &mut users[idx]
        };
        if creating || p.get("note").is_some() {
            u["note"] = json!(
                string(&p["note"])
                    .trim()
                    .chars()
                    .take(80)
                    .collect::<String>()
            )
        }
        if !creating && let Some(enabled) = p.get("enabled") {
            let enabled = match enabled {
                V::Null => false,
                V::Bool(b) => *b,
                V::String(s) => !s.is_empty(),
                V::Number(n) => n.as_f64() != Some(0.),
                _ => true,
            };
            if !enabled && u["enabled"] != false {
                u["tokenVersion"] = json!(version(u).saturating_add(1))
            }
            u["enabled"] = json!(enabled);
        }
        let mut result = json!({});
        if creating || p.get("password").is_some() {
            if !creating && p["password"].is_null() {
                return Err((400, "密码长度须为 6–64 位"));
            }
            result["password"] = json!(set_password(u, &p["password"])?);
            if !creating {
                u["tokenVersion"] = json!(version(u).saturating_add(1))
            }
        }
        u["updatedAt"] = json!(stamp);
        result["user"] = public(u);
        save(&self.file, &db).map_err(|_| (500, "写入失败"))?;
        Ok(json(if creating { 201 } else { 200 }, result))
    }
}

#[cfg(test)]
mod login_tests {
    use super::*;
    #[test]
    fn service_success_clears_persisted_failure_counter() {
        let dir = tempfile::tempdir().unwrap();
        let password = hex::encode(random(16));
        let mut service = Service {
            admin: "fixture-admin".into(),
            pass: password.clone(),
            secret: hex::encode(random(32)),
            ttl: 60,
            file: dir.path().join("users.json"),
            root: dir.path().into(),
            meta: json!({}),
            traffic: traffic::Traffic::new(dir.path().join("traffic.json")),
        };
        let ip = "198.18.0.252";
        for _ in 0..4 {
            assert_eq!(
                service
                    .login(ip, &json!({"username":"fixture-admin","password":""}), 20)
                    .unwrap_err()
                    .0,
                401
            );
        }
        assert_eq!(
            service
                .login(
                    ip,
                    &json!({"username":"fixture-admin","password":password}),
                    20
                )
                .unwrap()["role"],
            "admin"
        );
        assert!(
            load(&login_guard::path(&service.file), V::Null).unwrap()["entries"]
                .as_object()
                .unwrap()
                .is_empty()
        );
    }
}
