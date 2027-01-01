# Rust login protection and access logs

Login failures are keyed by the canonical client IP. Five consecutive failures
create a 24-hour ban; the fifth failure returns 401 and subsequent attempts return
429. A successful login clears preceding failures. Expired records are pruned.

- `AUTH_LOGIN_BAN_SEC`: positive duration in seconds; default `86400`.
- `AUTH_LOGIN_BANS_FILE`: optional state path; default `login-bans.json` next to
  `AUTH_USERS_FILE` (normally `/var/lib/huangguo-web/login-bans.json`).

The state contains only IP addresses, failure counters and timestamps. Updates
use an OS file lock, atomic replacement and fsync. The service rereads it on every
login, so restarts retain bans and local CLI changes take effect immediately.
State and lock files are created with mode 0600 on Unix. Invalid/unreadable state
fails closed with 503 rather than silently clearing protection.

Only loopback TCP peers may supply `X-Forwarded-For`; the first value must be a
valid IP address. Other peers use their actual socket IP. Keep the backend bound
to loopback behind Caddy, which normalizes forwarding headers.

Local single-IP unban (no HTTP unban endpoint exists):

```sh
sudo -u www-data /opt/hg-rust/dc55655/web auth-unban <IP> --file /var/lib/huangguo-web/login-bans.json
```

Use the configured state path if overridden. The CLI can run while the service
is active; it does not load service credentials or start another listener.

The Caddy template enables JSON access logs at `/var/log/caddy/access.log`, with
10 MB rotation, three retained archives and a seven-day retention limit. Request
and response headers are omitted, and URL query strings are stripped, preventing
custom sync credentials and signed upstream URLs from being logged. Client IP,
method, path, status, response size and duration remain available for diagnostics.
