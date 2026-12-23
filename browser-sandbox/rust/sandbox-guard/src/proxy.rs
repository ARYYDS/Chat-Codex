use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderValue, PROXY_AUTHENTICATE, PROXY_AUTHORIZATION};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::json;
use tokio::net::{TcpListener, TcpStream, lookup_host};

#[derive(Debug, Clone)]
pub struct IpNet {
    addr: IpAddr,
    prefix: u8,
}

impl IpNet {
    pub fn parse(s: &str) -> Result<Self, String> {
        let (ip_str, pref_str) = s
            .split_once('/')
            .ok_or_else(|| format!("invalid CIDR '{s}': missing '/'"))?;
        let addr = IpAddr::from_str(ip_str.trim())
            .map_err(|e| format!("invalid CIDR IP '{ip_str}': {e}"))?;
        let prefix: u8 = pref_str
            .trim()
            .parse()
            .map_err(|e| format!("invalid CIDR prefix '{pref_str}': {e}"))?;
        let max_bits = match addr {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        if prefix > max_bits {
            return Err(format!("CIDR prefix {prefix} exceeds {max_bits}"));
        }
        Ok(Self { addr, prefix })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.addr, ip) {
            (IpAddr::V4(net), IpAddr::V4(cand)) => {
                if self.prefix == 0 {
                    return true;
                }
                let mask = u32::MAX.checked_shl(32 - u32::from(self.prefix)).unwrap_or(0);
                (u32::from(net) & mask) == (u32::from(cand) & mask)
            }
            (IpAddr::V6(net), IpAddr::V6(cand)) => {
                if self.prefix == 0 {
                    return true;
                }
                let mask = u128::MAX.checked_shl(128 - u32::from(self.prefix)).unwrap_or(0);
                (u128::from(net) & mask) == (u128::from(cand) & mask)
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawAllowFile {
    #[serde(default)]
    allow_hosts: Vec<String>,
    #[serde(default)]
    allow_ips: Vec<String>,
    #[serde(default)]
    allow_cidrs: Vec<String>,
    #[serde(default)]
    allow_ports: Vec<u16>,
    #[serde(default)]
    deny_ports: Vec<u16>,
    #[serde(default)]
    allow_private: bool,
}

#[derive(Debug, Clone, Default)]
pub struct AllowPolicy {
    pub allow_hosts: Vec<String>,
    pub allow_ips: Vec<IpAddr>,
    pub allow_cidrs: Vec<IpNet>,
    pub allow_ports: Vec<u16>,
    pub deny_ports: Vec<u16>,
    pub allow_private: bool,
}

impl AllowPolicy {
    pub fn from_file(path: &Path) -> Result<Self, String> {
        let raw_text = std::fs::read_to_string(path)
            .map_err(|e| format!("failed to read allow-file '{}': {e}", path.display()))?;
        Self::from_json_str(&raw_text)
    }

    pub fn from_json_str(json_str: &str) -> Result<Self, String> {
        let raw: RawAllowFile = serde_json::from_str(json_str)
            .map_err(|e| format!("invalid allow-file JSON: {e}"))?;
        let mut allow_hosts = Vec::new();
        for h in raw.allow_hosts {
            let norm = h.trim().to_ascii_lowercase();
            if norm == "*" || norm == "*." {
                return Err("wildcard '*' is prohibited in allowHosts".to_string());
            }
            if !norm.is_empty() {
                allow_hosts.push(norm);
            }
        }
        let mut allow_ips = Vec::new();
        for ip_s in raw.allow_ips {
            let ip = IpAddr::from_str(ip_s.trim())
                .map_err(|e| format!("invalid IP in allowIps '{ip_s}': {e}"))?;
            allow_ips.push(canonicalize_ip(ip));
        }
        let mut allow_cidrs = Vec::new();
        for c in raw.allow_cidrs {
            allow_cidrs.push(IpNet::parse(&c)?);
        }
        Ok(Self {
            allow_hosts,
            allow_ips,
            allow_cidrs,
            allow_ports: raw.allow_ports,
            deny_ports: raw.deny_ports,
            allow_private: raw.allow_private,
        })
    }

    pub fn host_allowed(&self, host_lower: &str) -> bool {
        if self.allow_hosts.is_empty() {
            return true;
        }
        self.allow_hosts.iter().any(|pat| {
            if let Some(suffix) = pat.strip_prefix("*.") {
                host_lower.len() > suffix.len()
                    && host_lower.ends_with(suffix)
                    && host_lower.as_bytes()[host_lower.len() - suffix.len() - 1] == b'.'
            } else {
                host_lower == pat
            }
        })
    }

    pub fn port_allowed(&self, port: u16) -> bool {
        if port == 0 {
            return false;
        }
        if self.deny_ports.contains(&port) {
            return false;
        }
        if !self.allow_ports.is_empty() && !self.allow_ports.contains(&port) {
            return false;
        }
        true
    }

    pub fn ip_explicitly_allowed(&self, ip: IpAddr) -> bool {
        if self.allow_private {
            return true;
        }
        let canon = canonicalize_ip(ip);
        if self.allow_ips.contains(&canon) {
            return true;
        }
        self.allow_cidrs.iter().any(|net| net.contains(canon))
    }
}

/// Normalize IPv4-mapped IPv6 (`::ffff:a.b.c.d`), deprecated IPv4-compatible (`::a.b.c.d`),
/// and NAT64 well-known prefix (`64:ff9b::/96`) down to canonical IPv4 so CIDR checks cannot be bypassed.
pub fn canonicalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return IpAddr::V4(v4);
            }
            let segs = v6.segments();
            // NAT64 well-known prefix 64:ff9b::/96
            if segs[0] == 0x0064
                && segs[1] == 0xff9b
                && segs[2] == 0
                && segs[3] == 0
                && segs[4] == 0
                && segs[5] == 0
            {
                let b = v6.octets();
                return IpAddr::V4(Ipv4Addr::new(b[12], b[13], b[14], b[15]));
            }
            // Deprecated IPv4-compatible ::a.b.c.d (excluding :: and ::1)
            if !v6.is_unspecified()
                && !v6.is_loopback()
                && segs[0] == 0
                && segs[1] == 0
                && segs[2] == 0
                && segs[3] == 0
                && segs[4] == 0
                && segs[5] == 0
            {
                let b = v6.octets();
                return IpAddr::V4(Ipv4Addr::new(b[12], b[13], b[14], b[15]));
            }
            IpAddr::V6(v6)
        }
    }
}

/// Check if an IP falls into any denied local/private/metadata/CGNAT/multicast/reserved CIDR.
pub fn denied_ip_reason(ip: IpAddr) -> Option<&'static str> {
    match canonicalize_ip(ip) {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if o[0] == 0 {
                Some("DENY_0_0_0_0_8")
            } else if o[0] == 127 {
                Some("DENY_127_0_0_0_8")
            } else if o[0] == 169 && o[1] == 254 {
                Some("DENY_169_254_0_0_16")
            } else if o[0] == 10 {
                Some("DENY_10_0_0_0_8")
            } else if o[0] == 172 && (16..=31).contains(&o[1]) {
                Some("DENY_172_16_0_0_12")
            } else if o[0] == 192 && o[1] == 168 {
                Some("DENY_192_168_0_0_16")
            } else if o[0] == 100 && (64..=127).contains(&o[1]) {
                Some("DENY_100_64_0_0_10")
            } else if v4.is_multicast() {
                Some("DENY_MULTICAST_V4")
            } else if o[0] >= 240 {
                Some("DENY_RESERVED_V4")
            } else {
                None
            }
        }
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            if v6.is_unspecified() {
                Some("DENY_UNSPECIFIED_V6")
            } else if v6.is_loopback() {
                Some("DENY_LOOPBACK_V6")
            } else if (seg0 & 0xffc0) == 0xfe80 {
                Some("DENY_FE80_10")
            } else if (seg0 & 0xfe00) == 0xfc00 {
                Some("DENY_FC00_7")
            } else if v6.is_multicast() {
                Some("DENY_MULTICAST_V6")
            } else {
                None
            }
        }
    }
}

#[derive(Debug, Clone)]
pub enum ParsedHost {
    Ip(IpAddr),
    Domain(String),
}

#[derive(Debug, Clone)]
pub struct ProxyDeny {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl ProxyDeny {
    fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code,
            message: message.into(),
        }
    }
    fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code,
            message: message.into(),
        }
    }
    fn bad_gateway(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code,
            message: message.into(),
        }
    }
}

/// Detect obscure numeric IPv4 encodings (`2130706433`, `0x7f000001`, `0177.0.0.1`, `127.1`, `0`).
fn looks_like_numeric_ipv4_trick(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return false;
    }
    let all_numeric = parts.iter().all(|p| {
        if p.is_empty() {
            return false;
        }
        if let Some(hex) = p.strip_prefix("0x").or_else(|| p.strip_prefix("0X")) {
            !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())
        } else {
            p.bytes().all(|b| b.is_ascii_digit())
        }
    });
    if !all_numeric {
        return false;
    }
    // Canonical 4-octet decimal without leading zeroes is NOT a trick.
    let is_canonical = parts.len() == 4
        && parts.iter().all(|p| {
            !(p.len() > 1 && p.starts_with('0'))
                && !p.starts_with("0x")
                && !p.starts_with("0X")
                && p.parse::<u8>().is_ok()
        });
    !is_canonical
}

pub fn parse_and_validate_host(raw_host: &str) -> Result<ParsedHost, ProxyDeny> {
    let trimmed = raw_host.trim();
    if trimmed.is_empty() {
        return Err(ProxyDeny::bad_request("EMPTY_HOST", "empty target host"));
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == b'@' || b == b'%' || b == b'\\' || b == b'/') {
        return Err(ProxyDeny::forbidden(
            "INVALID_HOST_CHARS",
            format!("forbidden characters in host: {trimmed}"),
        ));
    }
    if trimmed.ends_with('.') {
        return Err(ProxyDeny::forbidden(
            "TRAILING_DOT_FORBIDDEN",
            format!("trailing dot rejected: {trimmed}"),
        ));
    }

    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let v6 = Ipv6Addr::from_str(inner)
            .map_err(|_| ProxyDeny::bad_request("INVALID_IPV6", format!("invalid IPv6: {trimmed}")))?;
        return Ok(ParsedHost::Ip(IpAddr::V6(v6)));
    }
    if trimmed.contains('[') || trimmed.contains(']') {
        return Err(ProxyDeny::bad_request("INVALID_BRACKETS", format!("malformed host: {trimmed}")));
    }
    if trimmed.contains(':') {
        let v6 = Ipv6Addr::from_str(trimmed)
            .map_err(|_| ProxyDeny::bad_request("INVALID_IPV6", format!("invalid IPv6: {trimmed}")))?;
        return Ok(ParsedHost::Ip(IpAddr::V6(v6)));
    }

    if looks_like_numeric_ipv4_trick(trimmed) {
        return Err(ProxyDeny::forbidden(
            "NON_CANONICAL_IP_FORBIDDEN",
            format!("non-canonical IPv4 literal rejected: {trimmed}"),
        ));
    }
    if let Ok(v4) = Ipv4Addr::from_str(trimmed) {
        return Ok(ParsedHost::Ip(IpAddr::V4(v4)));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        // Still allow only if policy explicitly allows 127.0.0.1!
        return Ok(ParsedHost::Domain(lower));
    }
    Ok(ParsedHost::Domain(lower))
}

/// Resolve DNS ONCE and verify EVERY returned address against CIDR denylist + allowlist.
pub async fn authorize_and_resolve(
    raw_host: &str,
    port: u16,
    policy: &AllowPolicy,
) -> Result<(SocketAddr, String), ProxyDeny> {
    if !policy.port_allowed(port) {
        return Err(ProxyDeny::forbidden(
            "PORT_DENIED",
            format!("destination port {port} is denied by policy"),
        ));
    }
    let parsed = parse_and_validate_host(raw_host)?;
    let display_host = match &parsed {
        ParsedHost::Ip(ip) => canonicalize_ip(*ip).to_string(),
        ParsedHost::Domain(d) => d.clone(),
    };
    if !policy.host_allowed(&display_host) {
        return Err(ProxyDeny::forbidden(
            "HOST_NOT_IN_ALLOWLIST",
            format!("host '{display_host}' is not in --allow-file allowHosts"),
        ));
    }

    let addrs: Vec<SocketAddr> = match parsed {
        ParsedHost::Ip(ip) => vec![SocketAddr::new(canonicalize_ip(ip), port)],
        ParsedHost::Domain(ref domain) => {
            let resolved = tokio::time::timeout(
                Duration::from_secs(5),
                lookup_host((domain.as_str(), port)),
            )
            .await
            .map_err(|_| ProxyDeny::bad_gateway("DNS_TIMEOUT", format!("DNS timeout for {domain}")))?
            .map_err(|e| ProxyDeny::bad_gateway("DNS_FAILED", format!("DNS lookup failed for {domain}: {e}")))?;
            let list: Vec<SocketAddr> = resolved.collect();
            if list.is_empty() {
                return Err(ProxyDeny::bad_gateway(
                    "DNS_EMPTY",
                    format!("DNS returned no addresses for {domain}"),
                ));
            }
            list
        }
    };

    // Inspect EVERY resolved address: if ANY resolves to a denied private/loopback/metadata IP
    // (and is not explicitly allowed by --allow-file), reject the whole request.
    let mut pinned: Option<SocketAddr> = None;
    for addr in addrs {
        let canon = canonicalize_ip(addr.ip());
        if let Some(reason) = denied_ip_reason(canon)
            && !policy.ip_explicitly_allowed(canon)
        {
            return Err(ProxyDeny::forbidden(
                reason,
                format!("SSRF blocked: {display_host} resolved to {canon} ({reason})"),
            ));
        }
        if pinned.is_none() {
            pinned = Some(SocketAddr::new(canon, port));
        }
    }

    let chosen = pinned.ok_or_else(|| ProxyDeny::bad_gateway("DNS_EMPTY", "no resolved address"))?;
    Ok((chosen, display_host))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let (chunks, _) = bytes.as_chunks::<4>();
    for chunk in chunks {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

pub fn check_proxy_auth(req: &Request<Incoming>, expected_token: Option<&str>) -> bool {
    let Some(expected) = expected_token else {
        return true;
    };
    let Some(hdr) = req.headers().get(PROXY_AUTHORIZATION) else {
        return false;
    };
    let Ok(raw) = hdr.to_str() else {
        return false;
    };
    let trimmed = raw.trim();
    if let Some(bearer) = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
    {
        return constant_time_eq(bearer.trim().as_bytes(), expected.as_bytes());
    }
    if let Some(basic) = trimmed
        .strip_prefix("Basic ")
        .or_else(|| trimmed.strip_prefix("basic "))
        && let Some(decoded) = decode_base64(basic.trim())
        && let Ok(creds) = std::str::from_utf8(&decoded)
    {
        if constant_time_eq(creds.as_bytes(), expected.as_bytes()) {
            return true;
        }
        if let Some((user, pass)) = creds.split_once(':') {
            return constant_time_eq(pass.as_bytes(), expected.as_bytes())
                || constant_time_eq(user.as_bytes(), expected.as_bytes());
        }
    }
    false
}

pub struct ProxyConfig {
    pub listen: SocketAddr,
    pub policy: AllowPolicy,
    pub auth_token: Option<String>,
}

struct ProxyState {
    policy: AllowPolicy,
    auth_token: Option<String>,
}

type BoxBody = http_body_util::combinators::BoxBody<Bytes, hyper::Error>;

fn empty_body() -> BoxBody {
    use http_body_util::BodyExt;
    Full::new(Bytes::new()).map_err(|never| match never {}).boxed()
}

fn json_response(status: StatusCode, payload: serde_json::Value) -> Response<BoxBody> {
    use http_body_util::BodyExt;
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::new(Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed());
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        hyper::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp
}

fn log_proxy_event(action: &str, method: &str, target: &str, pinned: Option<SocketAddr>, reason: Option<&str>) {
    let line = json!({
        "event": "proxy_access",
        "action": action,
        "method": method,
        "target": target,
        "pinnedAddr": pinned.map(|s| s.to_string()),
        "reason": reason,
    });
    eprintln!("{line}");
}

fn split_host_port(authority: &str, default_port: u16) -> Result<(String, u16), ProxyDeny> {
    let s = authority.trim();
    if let Some(rest) = s.strip_prefix('[') {
        let (ip_part, after) = rest
            .split_once(']')
            .ok_or_else(|| ProxyDeny::bad_request("INVALID_AUTHORITY", "missing closing ']'"))?;
        let port = if let Some(p_str) = after.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| ProxyDeny::bad_request("INVALID_PORT", format!("bad port: {p_str}")))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err(ProxyDeny::bad_request("INVALID_AUTHORITY", "unexpected suffix after ']'"));
        };
        Ok((format!("[{ip_part}]"), port))
    } else if let Some((h, p_str)) = s.rsplit_once(':') {
        if h.contains(':') {
            return Err(ProxyDeny::bad_request("INVALID_AUTHORITY", "unbracketed IPv6 authority"));
        }
        let port = p_str
            .parse::<u16>()
            .map_err(|_| ProxyDeny::bad_request("INVALID_PORT", format!("bad port: {p_str}")))?;
        Ok((h.to_string(), port))
    } else {
        Ok((s.to_string(), default_port))
    }
}

async fn handle_request(
    req: Request<Incoming>,
    state: Arc<ProxyState>,
) -> Result<Response<BoxBody>, hyper::Error> {
    let method_str = req.method().as_str().to_string();
    if !check_proxy_auth(&req, state.auth_token.as_deref()) {
        log_proxy_event("deny", &method_str, &req.uri().to_string(), None, Some("AUTH_REQUIRED"));
        let mut resp = json_response(
            StatusCode::PROXY_AUTHENTICATION_REQUIRED,
            json!({"error": "PROXY_AUTH_REQUIRED"}),
        );
        resp.headers_mut().insert(
            PROXY_AUTHENTICATE,
            HeaderValue::from_static("Basic realm=\"sandbox-guard\""),
        );
        return Ok(resp);
    }

    if req.method() == Method::CONNECT {
        let authority = req
            .uri()
            .authority()
            .map(|a| a.as_str().to_string())
            .unwrap_or_else(|| req.uri().to_string());
        let (host, port) = match split_host_port(&authority, 443) {
            Ok(v) => v,
            Err(deny) => {
                log_proxy_event("deny", "CONNECT", &authority, None, Some(deny.code));
                return Ok(json_response(
                    deny.status,
                    json!({"error": deny.code, "message": deny.message}),
                ));
            }
        };

        let (pinned, _) = match authorize_and_resolve(&host, port, &state.policy).await {
            Ok(v) => v,
            Err(deny) => {
                log_proxy_event("deny", "CONNECT", &authority, None, Some(deny.code));
                return Ok(json_response(
                    deny.status,
                    json!({"error": deny.code, "message": deny.message}),
                ));
            }
        };

        // Dial the single pinned SocketAddr directly (zero DNS rebinding TOCTOU, zero TLS MITM).
        let mut upstream = match tokio::time::timeout(
            Duration::from_secs(10),
            TcpStream::connect(pinned),
        )
        .await
        {
            Ok(Ok(stream)) => stream,
            Ok(Err(e)) => {
                log_proxy_event("error", "CONNECT", &authority, Some(pinned), Some("CONNECT_FAILED"));
                return Ok(json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({"error": "UPSTREAM_CONNECT_FAILED", "message": e.to_string()}),
                ));
            }
            Err(_) => {
                log_proxy_event("error", "CONNECT", &authority, Some(pinned), Some("CONNECT_TIMEOUT"));
                return Ok(json_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    json!({"error": "UPSTREAM_CONNECT_TIMEOUT"}),
                ));
            }
        };

        log_proxy_event("allow", "CONNECT", &authority, Some(pinned), None);
        tokio::spawn(async move {
            if let Ok(upgraded) = hyper::upgrade::on(req).await {
                let mut client_io = TokioIo::new(upgraded);
                let _ = tokio::io::copy_bidirectional(&mut client_io, &mut upstream).await;
            }
        });
        return Ok(Response::new(empty_body()));
    }

    // Plain HTTP proxy request (e.g. Chrome HTTP navigation or SW fetch over --proxy-server).
    let uri = req.uri().clone();
    let authority = match uri.authority() {
        Some(a) => a.as_str().to_string(),
        None => {
            log_proxy_event("deny", &method_str, &uri.to_string(), None, Some("MISSING_AUTHORITY"));
            return Ok(json_response(
                StatusCode::BAD_REQUEST,
                json!({"error": "MISSING_AUTHORITY", "message": "absolute URI required"}),
            ));
        }
    };
    let (host, port) = match split_host_port(&authority, 80) {
        Ok(v) => v,
        Err(deny) => {
            log_proxy_event("deny", &method_str, &authority, None, Some(deny.code));
            return Ok(json_response(
                deny.status,
                json!({"error": deny.code, "message": deny.message}),
            ));
        }
    };

    let (pinned, _) = match authorize_and_resolve(&host, port, &state.policy).await {
        Ok(v) => v,
        Err(deny) => {
            log_proxy_event("deny", &method_str, &authority, None, Some(deny.code));
            return Ok(json_response(
                deny.status,
                json!({"error": deny.code, "message": deny.message}),
            ));
        }
    };

    let upstream = match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(pinned))
        .await
    {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            log_proxy_event("error", &method_str, &authority, Some(pinned), Some("CONNECT_FAILED"));
            return Ok(json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": "UPSTREAM_CONNECT_FAILED", "message": e.to_string()}),
            ));
        }
        Err(_) => {
            log_proxy_event("error", &method_str, &authority, Some(pinned), Some("CONNECT_TIMEOUT"));
            return Ok(json_response(
                StatusCode::GATEWAY_TIMEOUT,
                json!({"error": "UPSTREAM_CONNECT_TIMEOUT"}),
            ));
        }
    };

    let io = TokioIo::new(upstream);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake(io).await {
        Ok(pair) => pair,
        Err(e) => {
            return Ok(json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": "UPSTREAM_HANDSHAKE_FAILED", "message": e.to_string()}),
            ));
        }
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut fwd_req = req;
    let pq = fwd_req
        .uri()
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or("/");
    if let Ok(rel_uri) = pq.parse() {
        *fwd_req.uri_mut() = rel_uri;
    }
    fwd_req.headers_mut().remove(PROXY_AUTHORIZATION);
    fwd_req.headers_mut().remove("proxy-connection");

    log_proxy_event("allow", &method_str, &authority, Some(pinned), None);
    match sender.send_request(fwd_req).await {
        Ok(resp) => {
            use http_body_util::BodyExt;
            Ok(resp.map(|b| b.boxed()))
        }
        Err(e) => Ok(json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": "UPSTREAM_REQUEST_FAILED", "message": e.to_string()}),
        )),
    }
}

pub async fn run_proxy(cfg: ProxyConfig) -> Result<(), String> {
    if cfg.listen.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST) {
        return Err(format!(
            "proxy listen address must strictly bind to 127.0.0.1:<port>, got {}",
            cfg.listen
        ));
    }
    let listener = TcpListener::bind(cfg.listen)
        .await
        .map_err(|e| format!("failed to bind {}: {e}", cfg.listen))?;
    let local = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?;

    println!(
        "{}",
        json!({"event": "proxy_ready", "listen": local.to_string()})
    );

    let state = Arc::new(ProxyState {
        policy: cfg.policy,
        auth_token: cfg.auth_token,
    });

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                break;
            }
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("[sandbox-guard] proxy accept error: {e}");
                        continue;
                    }
                };
                let state_clone = Arc::clone(&state);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| handle_request(req, Arc::clone(&state_clone)));
                    let _ = http1::Builder::new()
                        .preserve_header_case(true)
                        .title_case_headers(true)
                        .serve_connection(io, svc)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_ipv4_mapped_and_blocks_private_cidrs() {
        let mapped: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        assert_eq!(canonicalize_ip(mapped), IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
        assert_eq!(denied_ip_reason(mapped), Some("DENY_127_0_0_0_8"));

        for blocked in [
            "0.0.0.0",
            "0.1.2.3",
            "127.0.0.1",
            "127.255.255.254",
            "::1",
            "169.254.169.254",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "100.64.0.1",
            "100.127.255.254",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "224.0.0.1",
            "ff02::1",
            "::ffff:169.254.169.254",
            "64:ff9b::127.0.0.1",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(denied_ip_reason(ip).is_some(), "expected {blocked} to be denied");
        }
        assert_eq!(denied_ip_reason("93.184.216.34".parse().unwrap()), None);
        assert_eq!(denied_ip_reason("172.32.0.1".parse().unwrap()), None);
    }

    #[test]
    fn rejects_non_canonical_ip_tricks_and_trailing_dots() {
        for tricky in ["2130706433", "0x7f000001", "0177.0.0.1", "127.1", "0", "example.com."] {
            assert!(
                parse_and_validate_host(tricky).is_err(),
                "expected tricky host '{tricky}' to be rejected"
            );
        }
        assert!(parse_and_validate_host("[::ffff:127.0.0.1]").is_ok());
        assert!(parse_and_validate_host("127.0.0.1").is_ok());
    }

    #[tokio::test]
    async fn authorize_denies_loopback_unless_allowlisted() {
        let default_pol = AllowPolicy::default();
        assert!(authorize_and_resolve("127.0.0.1", 80, &default_pol).await.is_err());
        assert!(authorize_and_resolve("[::ffff:127.0.0.1]", 80, &default_pol).await.is_err());
        assert!(authorize_and_resolve("169.254.169.254", 80, &default_pol).await.is_err());
        assert!(authorize_and_resolve("localhost", 80, &default_pol).await.is_err());

        let allow_pol = AllowPolicy::from_json_str(r#"{"allowIps":["127.0.0.1"]}"#).unwrap();
        let (pinned, _) = authorize_and_resolve("[::ffff:127.0.0.1]", 8080, &allow_pol)
            .await
            .expect("allowlisted IP should pass");
        assert_eq!(pinned, "127.0.0.1:8080".parse().unwrap());
    }

    #[tokio::test]
    async fn live_proxy_enforces_auth_ssrf_and_connect_tunnel() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Start a tiny local echo target server.
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                let mut buf = [0u8; 64];
                if let Ok(n) = s.read(&mut buf).await {
                    let _ = s.write_all(&buf[..n]).await;
                }
            }
        });

        // 1. Default strict proxy with auth token (blocks loopback/IMDS/mapped IPv6).
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let state = Arc::new(ProxyState {
            policy: AllowPolicy::default(),
            auth_token: Some("secret-tok-123".to_string()),
        });
        let proxy_task = tokio::spawn(async move {
            for _ in 0..5 {
                let Ok((stream, _)) = proxy_listener.accept().await else {
                    break;
                };
                let st = Arc::clone(&state);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| handle_request(req, Arc::clone(&st)));
                    let _ = http1::Builder::new()
                        .serve_connection(io, svc)
                        .with_upgrades()
                        .await;
                });
            }
        });

        async fn send_raw(addr: SocketAddr, req: &str) -> String {
            let mut s = TcpStream::connect(addr).await.unwrap();
            s.write_all(req.as_bytes()).await.unwrap();
            let mut buf = vec![0u8; 1024];
            let n = s.read(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf[..n]).into_owned()
        }

        // Unauthenticated -> 407
        let r407 = send_raw(proxy_addr, "CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n\r\n").await;
        assert!(r407.starts_with("HTTP/1.1 407"), "expected 407, got: {r407}");

        // Authenticated SSRF attempts -> 403
        for target in [
            "127.0.0.1:80",
            "169.254.169.254:80",
            "[::ffff:127.0.0.1]:80",
        ] {
            let req = format!(
                "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Authorization: Bearer secret-tok-123\r\n\r\n"
            );
            let resp = send_raw(proxy_addr, &req).await;
            assert!(resp.starts_with("HTTP/1.1 403"), "expected 403 for {target}, got: {resp}");
        }

        // Plain HTTP SSRF attempt -> 403
        let r_http = send_raw(
            proxy_addr,
            "GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\nProxy-Authorization: Bearer secret-tok-123\r\n\r\n",
        )
        .await;
        assert!(r_http.starts_with("HTTP/1.1 403"), "expected 403 for plain HTTP IMDS, got: {r_http}");
        proxy_task.abort();

        // 2. Allowlisted loopback proxy -> CONNECT tunnel succeeds and echoes raw bytes (no MITM).
        let allow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let allow_addr = allow_listener.local_addr().unwrap();
        let allow_state = Arc::new(ProxyState {
            policy: AllowPolicy::from_json_str(r#"{"allowIps":["127.0.0.1"]}"#).unwrap(),
            auth_token: None,
        });
        let allow_task = tokio::spawn(async move {
            if let Ok((stream, _)) = allow_listener.accept().await {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| handle_request(req, Arc::clone(&allow_state)));
                let _ = http1::Builder::new()
                    .serve_connection(io, svc)
                    .with_upgrades()
                    .await;
            }
        });

        let mut client = TcpStream::connect(allow_addr).await.unwrap();
        let connect_req = format!("CONNECT {echo_addr} HTTP/1.1\r\nHost: {echo_addr}\r\n\r\n");
        client.write_all(connect_req.as_bytes()).await.unwrap();
        let mut hdr = vec![0u8; 256];
        let n = client.read(&mut hdr).await.unwrap();
        let hdr_str = String::from_utf8_lossy(&hdr[..n]);
        assert!(hdr_str.starts_with("HTTP/1.1 200"), "expected 200, got: {hdr_str}");
        client.write_all(b"RAW_NON_MITM_BYTES").await.unwrap();
        let mut echo_buf = [0u8; 64];
        let en = client.read(&mut echo_buf).await.unwrap();
        assert_eq!(&echo_buf[..en], b"RAW_NON_MITM_BYTES");

        let _ = echo_task.await;
        allow_task.abort();
    }
}
