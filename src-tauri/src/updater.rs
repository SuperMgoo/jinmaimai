use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter};

const REPO_API_LATEST: &str = "https://api.github.com/repos/SuperMgoo/jinmaimai/releases/latest";
const REPO_RELEASES_PAGE: &str = "https://github.com/SuperMgoo/jinmaimai/releases/latest";
/// 静态更新清单：CI 在发版时挂到 release 上的 `latest.json` 资产。
/// 走 `releases/latest/download/...` 这条非 API 路径，不消耗 GitHub 匿名 API 配额，
/// 也不会被共享出口 IP 的 60 次/小时限流连坐；资产缺失时自动退回 api.github.com。
const REPO_LATEST_JSON: &str =
    "https://github.com/SuperMgoo/jinmaimai/releases/latest/download/latest.json";
/// 直连下载失败时的镜像前缀（后面直接拼接原始 GitHub 资产地址）。
/// 只有在能核对 SHA-256 时才会启用，避免第三方镜像把安装包换掉。
const DOWNLOAD_MIRROR_PREFIXES: &[&str] = &["https://ghfast.top/", "https://ghproxy.net/"];
const MAX_DOWNLOAD_ATTEMPTS: usize = 4; // 直连 2 次 + 镜像 2 次

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub download_url: Option<String>,
    pub asset_sha256: Option<String>,
    pub asset_size: Option<u64>,
    pub install_kind: String,
    pub notes_summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String,
    pub message: String,
    pub info: Option<UpdateInfo>,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: Option<String>,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: Option<u64>,
    digest: Option<String>,
}

pub fn parse_semver(raw: &str) -> (u64, u64, u64) {
    let clean = raw.trim().trim_start_matches(['v', 'V']);
    let main = clean.split('-').next().unwrap_or(clean);
    let mut parts = main.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    parse_semver(latest) > parse_semver(current)
}

fn extract_sha256(digest: &Option<String>) -> Option<String> {
    let raw = digest.as_deref()?.trim();
    let hex = raw.strip_prefix("sha256:").unwrap_or(raw).trim().to_ascii_lowercase();
    if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(hex)
    } else {
        None
    }
}

/// 只取更新源的主机名，错误提示里够用，也不至于把一长串 URL 塞进气泡。
fn url_host(url: &str) -> String {
    url.split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .map(|host| host.to_string())
        .unwrap_or_else(|| url.to_string())
}

/// GitHub 匿名接口的 403/429 基本都是限流，提示里说清楚，免得用户以为断网。
fn describe_check_error(err: &str) -> String {
    if err.contains("HTTP 403") || err.contains("HTTP 429") {
        format!("{}（GitHub 接口限流，稍后会自动重试）", err)
    } else {
        err.to_string()
    }
}

fn detect_install_kind() -> &'static str {
    #[cfg(all(windows, feature = "win7"))]
    {
        return "windows-win7";
    }
    #[cfg(all(windows, not(feature = "win7")))]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                if dir.join("uninstall.exe").exists() {
                    return "windows-nsis";
                }
            }
        }
        return "windows-portable";
    }
    #[cfg(target_os = "macos")]
    {
        return "macos-app";
    }
    #[cfg(target_os = "linux")]
    {
        if cfg!(target_arch = "aarch64") {
            return "linux-deb-arm64";
        }
        return "linux-deb-amd64";
    }
    #[cfg(all(not(windows), not(target_os = "macos"), not(target_os = "linux")))]
    {
        return "manual";
    }
}

fn select_asset<'a>(assets: &'a [GhAsset], install_kind: &str) -> Option<&'a GhAsset> {
    let want_108 = cfg!(feature = "layout-108");
    match install_kind {
        "windows-nsis" => assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with("-setup.exe") && n.contains("x64") && (n.contains("108key") == want_108)
            })
            .or_else(|| {
                assets.iter().find(|a| {
                    let n = a.name.to_ascii_lowercase();
                    n.ends_with("-setup.exe") && n.contains("x64")
                })
            })
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("-windows-x64.exe"))
            }),
        "windows-portable" => assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with("-windows-x64.exe") && (n.contains("108key") == want_108)
            })
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("-windows-x64.exe"))
            })
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("-setup.exe"))
            }),
        "windows-win7" => assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.contains("win7") && n.ends_with(".exe")
            })
            .or_else(|| {
                // 老版本只认 win7 的 zip 整包（解压后手动覆盖），保留作兜底。
                assets.iter().find(|a| {
                    let n = a.name.to_ascii_lowercase();
                    n.contains("win7") && n.ends_with(".zip")
                })
            }),
        "macos-app" => assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with("-macos-universal.app.tar.gz"))
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("-macos-universal.dmg"))
            }),
        "linux-deb-arm64" => assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with(".deb") && (n.contains("arm64") || n.contains("aarch64"))
            })
            .or_else(|| {
                assets.iter().find(|a| {
                    let n = a.name.to_ascii_lowercase();
                    n.ends_with(".appimage") && (n.contains("arm64") || n.contains("aarch64"))
                })
            }),
        "linux-deb-amd64" => assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with(".deb") && (n.contains("amd64") || n.contains("x86_64"))
            })
            .or_else(|| {
                assets.iter().find(|a| {
                    let n = a.name.to_ascii_lowercase();
                    n.ends_with(".appimage") && (n.contains("amd64") || n.contains("x86_64"))
                })
            }),
        _ => None,
    }
}

fn summarize_notes(body: Option<&str>) -> String {
    let Some(raw) = body else {
        return String::new();
    };
    raw.lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(180)
        .collect()
}

#[cfg(any(windows, test))]
fn parse_http_url(url: &str) -> Result<(bool, String, u16, String), String> {
    let (is_https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(format!("不支持的更新地址协议: {}", url));
    };

    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("更新地址缺少主机名".to_string());
    }

    let default_port = if is_https { 443 } else { 80 };
    let (host, port) = if let Some(colon) = authority.rfind(':') {
        let port_str = &authority[colon + 1..];
        if let Ok(p) = port_str.parse::<u16>() {
            (&authority[..colon], p)
        } else {
            (authority, default_port)
        }
    } else {
        (authority, default_port)
    };

    Ok((
        is_https,
        host.to_string(),
        port,
        path_and_query.to_string(),
    ))
}

/// Compact pure-Rust FIPS 180-4 SHA-256 hasher (zero external crate overhead, zero PowerShell).
#[cfg(any(windows, test))]
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

#[cfg(any(windows, test))]
impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            Self::compress(&mut self.state, &block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finish_hex(mut self) -> String {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut out, "{:08x}", word);
        }
        out
    }
}

#[cfg(windows)]
mod winhttp_client {
    use super::parse_http_url;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_FLAG_SECURE,
        WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2, WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3,
        WINHTTP_OPTION_SECURE_PROTOCOLS, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    struct Handle(*mut c_void);

    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Performs a native WinHTTP GET request (no PowerShell / curl child process),
    /// streaming response chunks into `on_chunk`. Supports Win7 SP1 through Win11
    /// and honors system / PAC proxies automatically.
    /// `connect_timeout_ms` 控制建连/发送阶段的最长等待：国内访问 github.com 常见
    /// 「TCP 连得上但一直不返回」的情况，检查更新源时给它更短的预算，好快速换源。
    pub fn get_stream(
        url: &str,
        user_agent: &str,
        extra_headers: Option<&str>,
        connect_timeout_ms: i32,
        receive_timeout_ms: i32,
        mut on_chunk: impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        let (is_https, host, port, path) = parse_http_url(url)?;
        let ua_w = to_wide(user_agent);

        // Win8.1/10/11: AUTOMATIC_PROXY reads user IE/system proxy & PAC automatically.
        // Win7 SP1 fallback: DEFAULT_PROXY.
        let session_raw = unsafe {
            let h = WinHttpOpen(
                ua_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                null(),
                null(),
                0,
            );
            if !h.is_null() {
                h
            } else {
                WinHttpOpen(
                    ua_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    null(),
                    null(),
                    0,
                )
            }
        };
        if session_raw.is_null() {
            let err = unsafe { GetLastError() };
            return Err(format!("初始化 WinHTTP 会话失败 (错误码 {})", err));
        }
        let session = Handle(session_raw);

        unsafe {
            let _ = WinHttpSetTimeouts(
                session.0,
                connect_timeout_ms,
                connect_timeout_ms,
                30_000,
                receive_timeout_ms,
            );
            let mut protocols =
                WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2 | WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3;
            if WinHttpSetOption(
                session.0,
                WINHTTP_OPTION_SECURE_PROTOCOLS,
                &protocols as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            ) == 0
            {
                protocols = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2;
                let _ = WinHttpSetOption(
                    session.0,
                    WINHTTP_OPTION_SECURE_PROTOCOLS,
                    &protocols as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                );
            }
        }

        let host_w = to_wide(&host);
        let connect_raw = unsafe { WinHttpConnect(session.0, host_w.as_ptr(), port, 0) };
        if connect_raw.is_null() {
            let err = unsafe { GetLastError() };
            return Err(format!("连接更新服务器失败 (错误码 {})", err));
        }
        let connect = Handle(connect_raw);

        let verb_w = to_wide("GET");
        let path_w = to_wide(&path);
        let flags = if is_https { WINHTTP_FLAG_SECURE } else { 0 };
        let req_raw = unsafe {
            WinHttpOpenRequest(
                connect.0,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                null(),
                null(),
                null(),
                flags,
            )
        };
        if req_raw.is_null() {
            let err = unsafe { GetLastError() };
            return Err(format!("创建更新请求失败 (错误码 {})", err));
        }
        let request = Handle(req_raw);

        let headers_w = extra_headers.map(to_wide);
        let (hdr_ptr, hdr_len) = match &headers_w {
            Some(buf) => (buf.as_ptr(), (buf.len().saturating_sub(1)) as u32),
            None => (null(), 0),
        };

        let sent = unsafe {
            WinHttpSendRequest(request.0, hdr_ptr, hdr_len, null(), 0, 0, 0)
        };
        if sent == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("连接 GitHub 检查更新失败，请检查网络或代理 (错误码 {})", err));
        }

        let received = unsafe { WinHttpReceiveResponse(request.0, null_mut()) };
        if received == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("等待 GitHub 响应失败，请检查网络或代理 (错误码 {})", err));
        }

        let mut status_code: u32 = 0;
        let mut status_size = std::mem::size_of::<u32>() as u32;
        let got_status = unsafe {
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                &mut status_code as *mut u32 as *mut c_void,
                &mut status_size,
                null_mut(),
            )
        };
        if got_status == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("读取 HTTP 状态码失败 (错误码 {})", err));
        }
        if !(200..=299).contains(&status_code) {
            return Err(format!("服务器返回 HTTP {}", status_code));
        }

        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let mut available: u32 = 0;
            if unsafe { WinHttpQueryDataAvailable(request.0, &mut available) } == 0 {
                let err = unsafe { GetLastError() };
                return Err(format!("读取网络数据流失败 (错误码 {})", err));
            }
            if available == 0 {
                break;
            }
            let mut remaining = available as usize;
            while remaining > 0 {
                let to_read = remaining.min(buf.len()) as u32;
                let mut bytes_read: u32 = 0;
                if unsafe {
                    WinHttpReadData(
                        request.0,
                        buf.as_mut_ptr() as *mut c_void,
                        to_read,
                        &mut bytes_read,
                    )
                } == 0
                {
                    let err = unsafe { GetLastError() };
                    return Err(format!("读取响应内容失败 (错误码 {})", err));
                }
                if bytes_read == 0 {
                    break;
                }
                on_chunk(&buf[..bytes_read as usize])?;
                remaining = remaining.saturating_sub(bytes_read as usize);
            }
        }

        Ok(())
    }
}

#[cfg(windows)]
fn fetch_latest_release_json() -> Result<String, String> {
    let ua = format!("JinMaiMai/{}", CURRENT_VERSION);
    // 国内网络下 api.github.com 通常稳定可达，而 github.com 的资产/静态路径经常被卡住，
    // 所以先用 API（配额单机 6 小时一次，够用），失败再用 release 上的静态 latest.json。
    // 清单只走官方域名，不经过第三方镜像，避免清单本身被替换。
    let sources: [(&str, &str); 2] = [
        (
            REPO_API_LATEST,
            "Accept: application/vnd.github+json\r\nCache-Control: no-cache\r\n",
        ),
        (REPO_LATEST_JSON, "Cache-Control: no-cache\r\n"),
    ];
    let mut failures: Vec<String> = Vec::new();

    for (url, headers) in sources {
        let mut body = Vec::with_capacity(8192);
        let label = url_host(url);
        let fetch_res = winhttp_client::get_stream(url, &ua, Some(headers), 8_000, 20_000, |chunk| {
            if body.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("更新接口响应过大".to_string());
            }
            body.extend_from_slice(chunk);
            Ok(())
        });

        match fetch_res {
            Ok(()) => {
                let text = String::from_utf8_lossy(&body).trim().to_string();
                if text.is_empty() {
                    failures.push(format!("{}: 空响应", label));
                    continue;
                }
                // 代理门户页可能用 200 回一段 HTML，确认能解析才采信。
                if serde_json::from_str::<GhRelease>(&text).is_ok() {
                    return Ok(text);
                }
                failures.push(format!("{}: 返回内容不是有效的版本清单", label));
            }
            Err(err) => failures.push(format!("{}: {}", label, describe_check_error(&err))),
        }
    }

    Err(format!(
        "检查新版本失败（已尝试 {} 个更新源）：{}",
        sources.len(),
        failures.join("；")
    ))
}

#[cfg(not(windows))]
fn fetch_latest_release_json() -> Result<String, String> {
    use std::process::Command;

    let curl_bin = if cfg!(target_os = "macos") {
        "/usr/bin/curl"
    } else {
        "curl"
    };
    let ua = format!("User-Agent: JinMaiMai/{}", CURRENT_VERSION);
    // 与 Windows 侧同序：官方 API 优先，静态 latest.json 兜底。
    let sources: [(&str, &str); 2] = [
        (REPO_API_LATEST, "Accept: application/vnd.github+json"),
        (REPO_LATEST_JSON, "Cache-Control: no-cache"),
    ];
    let mut failures: Vec<String> = Vec::new();

    for (url, accept) in sources {
        let label = url_host(url);
        let output = Command::new(curl_bin)
            .args([
                "-fsSL",
                "--connect-timeout",
                "10",
                "--max-time",
                "20",
                "-H",
                &ua,
                "-H",
                accept,
                url,
            ])
            .output()
            .map_err(|e| format!("无法调用 curl 检查更新: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            failures.push(if stderr.is_empty() {
                format!("{}: 连接失败", label)
            } else {
                format!("{}: {}", label, describe_check_error(&stderr))
            });
            continue;
        }

        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() {
            failures.push(format!("{}: 空响应", label));
            continue;
        }
        if serde_json::from_str::<GhRelease>(&text).is_ok() {
            return Ok(text);
        }
        failures.push(format!("{}: 返回内容不是有效的版本清单", label));
    }

    Err(format!(
        "检查新版本失败（已尝试 {} 个更新源）：{}",
        sources.len(),
        failures.join("；")
    ))
}

pub fn check_latest_update() -> Result<UpdateInfo, String> {
    let raw_json = fetch_latest_release_json()?;
    let rel: GhRelease = serde_json::from_str(&raw_json)
        .map_err(|e| format!("解析最新版本信息失败: {}", e))?;

    let latest_clean = rel
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = is_newer_version(&latest_clean, CURRENT_VERSION);
    let install_kind = detect_install_kind();
    let asset = select_asset(&rel.assets, install_kind);

    Ok(UpdateInfo {
        current_version: CURRENT_VERSION.to_string(),
        latest_version: latest_clean,
        has_update,
        release_url: rel
            .html_url
            .unwrap_or_else(|| REPO_RELEASES_PAGE.to_string()),
        asset_name: asset.map(|a| a.name.clone()),
        download_url: asset.map(|a| a.browser_download_url.clone()),
        asset_sha256: asset.and_then(|a| extract_sha256(&a.digest)),
        asset_size: asset.and_then(|a| a.size),
        install_kind: install_kind.to_string(),
        notes_summary: summarize_notes(rel.body.as_deref()),
    })
}

pub fn emit_progress(app: &AppHandle, stage: &str, message: impl Into<String>, info: Option<UpdateInfo>) {
    let _ = app.emit(
        "kuro-update-status",
        UpdateProgressEvent {
            stage: stage.to_string(),
            message: message.into(),
            info,
        },
    );
}

/// 手动检查更新时把「有新版本」推给主窗口，让气泡里的「立即更新」负责下载安装，
/// 而不是像旧版本那样直接开浏览器跳发布页。
pub fn emit_available(app: &AppHandle, info: UpdateInfo) {
    let latest = info.latest_version.clone();
    emit_progress(app, "available", format!("发现新版本 v{}", latest), Some(info));
}

pub fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            ShellExecuteW(
                null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("/usr/bin/open").arg(url).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

#[cfg(windows)]
const RESTART_MARKER: &str = "\u{1}restart:";
/// 服务器不认 `Range` 直接回整包时的错误片段：同一地址立刻重下一次即可，不必等下一轮。
#[cfg(windows)]
const RESUME_IGNORED_FRAGMENT: &str = "断点续传范围";

#[cfg(windows)]
enum DownloadAttemptError {
    /// 网络或读写问题：保留 .part 文件，下一次尝试可以断点续传。
    Transient(String),
    /// 本次拿到的字节不可信（尺寸不符 / SHA 不符 / 服务器忽略 Range）：丢弃 .part 重下。
    Discard(String),
}

#[cfg(windows)]
fn human_bytes(bytes: u64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    if bytes as f64 >= MB {
        format!("{:.1} MB", bytes as f64 / MB)
    } else {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    }
}

#[cfg(windows)]
fn format_download_progress(info: &UpdateInfo, received_total: u64, speed_bps: f64) -> String {
    let speed = if speed_bps >= 1024.0 * 1024.0 {
        format!("{:.1} MB/s", speed_bps / (1024.0 * 1024.0))
    } else if speed_bps >= 1024.0 {
        format!("{:.0} KB/s", speed_bps / 1024.0)
    } else {
        format!("{:.0} B/s", speed_bps)
    };
    match info.asset_size.filter(|n| *n > 0) {
        Some(total) => {
            let pct = ((received_total as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
            format!(
                "正在下载 v{}… {:.0}%（{} / {}，{}）",
                info.latest_version,
                pct,
                human_bytes(received_total),
                human_bytes(total),
                speed
            )
        }
        None => format!(
            "正在下载 v{}… {}（{}）",
            info.latest_version,
            human_bytes(received_total),
            speed
        ),
    }
}

/// 单次下载尝试：已有 .part 就从断点续传，成功后 rename 成目标文件。
#[cfg(windows)]
fn download_attempt(
    info: &UpdateInfo,
    url: &str,
    dest: &PathBuf,
    part_path: &PathBuf,
    expected_sha256: Option<&str>,
    on_progress: &mut impl FnMut(&UpdateInfo, u64, f64),
) -> Result<(), DownloadAttemptError> {
    use std::io::{Read, Write};

    let expected_size = info.asset_size.filter(|n| *n > 0);
    let mut resume_len = std::fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
    if let Some(total) = expected_size {
        if resume_len > total {
            let _ = std::fs::remove_file(part_path);
            resume_len = 0;
        }
    }

    let mut hasher = Sha256::new();
    if resume_len > 0 {
        // 续传前先把已有片段重新喂给 SHA-256，否则最终哈希只覆盖后半段。
        let mut existing = std::fs::File::open(part_path)
            .map_err(|e| DownloadAttemptError::Transient(format!("读取断点文件失败: {}", e)))?;
        let mut buf = vec![0u8; 64 * 1024];
        let mut fed: u64 = 0;
        loop {
            let n = existing
                .read(&mut buf)
                .map_err(|e| DownloadAttemptError::Transient(format!("读取断点文件失败: {}", e)))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            fed += n as u64;
        }
        if fed != resume_len {
            let _ = std::fs::remove_file(part_path);
            resume_len = 0;
            hasher = Sha256::new();
        }
    }

    let mut file = if resume_len > 0 {
        std::fs::OpenOptions::new()
            .append(true)
            .open(part_path)
            .map_err(|e| DownloadAttemptError::Transient(format!("打开断点文件失败: {}", e)))?
    } else {
        std::fs::File::create(part_path)
            .map_err(|e| DownloadAttemptError::Transient(format!("无法创建下载临时文件: {}", e)))?
    };

    let ua = format!("JinMaiMai/{}", CURRENT_VERSION);
    let range_header = if resume_len > 0 {
        Some(format!("Range: bytes={}-\r\n", resume_len))
    } else {
        None
    };
    let mut downloaded: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    let mut sample_at = std::time::Instant::now();
    let mut sample_bytes: u64 = resume_len;

    let download_res =
        winhttp_client::get_stream(url, &ua, range_header.as_deref(), 12_000, 180_000, |chunk| {
            let combined = resume_len + downloaded + chunk.len() as u64;
            if let Some(total) = expected_size {
                // 服务器忽略 Range 直接回整包时，追加会越过总长度；立刻停手并丢弃重下。
                if combined > total {
                    return Err(format!("{}服务器未按断点续传范围返回数据", RESTART_MARKER));
                }
            }
            file.write_all(chunk)
                .map_err(|e| format!("写入安装包失败: {}", e))?;
            hasher.update(chunk);
            downloaded += chunk.len() as u64;

            if last_emit.elapsed().as_millis() >= 400 {
                last_emit = std::time::Instant::now();
                let now = std::time::Instant::now();
                let elapsed = now.duration_since(sample_at).as_secs_f64().max(0.001);
                let speed = (resume_len + downloaded - sample_bytes) as f64 / elapsed;
                sample_at = now;
                sample_bytes = resume_len + downloaded;
                on_progress(info, resume_len + downloaded, speed);
            }
            Ok(())
        });

    drop(file);
    if let Err(err) = download_res {
        if let Some(rest) = err.strip_prefix(RESTART_MARKER) {
            let _ = std::fs::remove_file(part_path);
            return Err(DownloadAttemptError::Discard(rest.to_string()));
        }
        // 断点文件失效（例如镜像换了文件、服务器不认这个范围）时直接丢弃重下，
        // 否则会在同一段坏数据上反复重试。
        if resume_len > 0 && (err.contains("HTTP 416") || err.contains("HTTP 400")) {
            let _ = std::fs::remove_file(part_path);
            return Err(DownloadAttemptError::Discard(format!(
                "断点已失效，重新下载（{}）",
                err
            )));
        }
        return Err(DownloadAttemptError::Transient(err));
    }

    let total_now = resume_len + downloaded;
    if let Some(expected) = expected_size {
        if total_now != expected {
            let _ = std::fs::remove_file(part_path);
            return Err(DownloadAttemptError::Discard(format!(
                "下载文件大小不符：期望 {}，实际 {}",
                expected, total_now
            )));
        }
    } else if total_now < 500_000 {
        let _ = std::fs::remove_file(part_path);
        return Err(DownloadAttemptError::Discard("下载文件不完整".to_string()));
    }

    if let Some(expected) = expected_sha256 {
        let clean = expected.trim().to_ascii_lowercase();
        if !clean.is_empty() {
            let actual = hasher.finish_hex();
            if actual != clean {
                let _ = std::fs::remove_file(part_path);
                return Err(DownloadAttemptError::Discard(format!(
                    "SHA-256 校验失败: {}",
                    actual
                )));
            }
        }
    }

    let _ = std::fs::remove_file(dest);
    std::fs::rename(part_path, dest).map_err(|e| {
        let _ = std::fs::remove_file(part_path);
        DownloadAttemptError::Discard(format!("保存安装包失败: {}", e))
    })?;
    Ok(())
}

#[cfg(windows)]
fn download_and_verify_windows(
    app: &AppHandle,
    info: &UpdateInfo,
    dest: &PathBuf,
) -> Result<(), String> {
    let url = info
        .download_url
        .as_deref()
        .ok_or_else(|| "未找到匹配的 Windows 更新包".to_string())?;
    let part_path = dest.with_extension("part");
    let expected_sha = info
        .asset_sha256
        .as_deref()
        .filter(|s| !s.trim().is_empty());

    // 国内直连 github.com 常见「连得上但长时间不回包」，所以直连只试一次就换镜像，
    // 最后再给直连一次机会。只有能核对 SHA-256 时才启用第三方镜像，避免被换包。
    let mut candidates: Vec<(String, String)> = vec![("直连".to_string(), url.to_string())];
    if expected_sha.is_some() {
        for (idx, prefix) in DOWNLOAD_MIRROR_PREFIXES.iter().enumerate() {
            if candidates.len() + 1 >= MAX_DOWNLOAD_ATTEMPTS {
                break;
            }
            candidates.push((format!("镜像 {}", idx + 1), format!("{}{}", prefix, url)));
        }
    }
    if candidates.len() < MAX_DOWNLOAD_ATTEMPTS {
        candidates.push(("直连重试".to_string(), url.to_string()));
    }

    let mut last_error = String::new();
    let mut on_progress = |info: &UpdateInfo, total: u64, speed: f64| {
        emit_progress(
            app,
            "downloading",
            format_download_progress(info, total, speed),
            Some(info.clone()),
        );
    };
    for (idx, (label, candidate_url)) in candidates.iter().enumerate() {
        if idx > 0 {
            emit_progress(
                app,
                "downloading",
                format!(
                    "{}下载未完成，正在重试（第 {}/{} 次）…",
                    label,
                    idx + 1,
                    candidates.len()
                ),
                Some(info.clone()),
            );
        }
        // 一个地址最多试两次：第二次只为「镜像不认 Range」这种不必换源的情况重来。
        let mut tries_for_candidate = 0;
        loop {
            tries_for_candidate += 1;
            match download_attempt(
                info,
                candidate_url,
                dest,
                &part_path,
                expected_sha,
                &mut on_progress,
            ) {
                Ok(()) => return Ok(()),
                Err(DownloadAttemptError::Transient(msg)) => {
                    last_error = format!("{}：{}", label, msg);
                    break;
                }
                Err(DownloadAttemptError::Discard(msg)) => {
                    last_error = format!("{}：{}", label, msg);
                    if msg.contains(RESUME_IGNORED_FRAGMENT) && tries_for_candidate == 1 {
                        // .part 已被丢掉，同一地址立刻从头下，不白占一个候选名额。
                        emit_progress(
                            app,
                            "downloading",
                            format!("{}不支持断点续传，正在重新下载…", label),
                            Some(info.clone()),
                        );
                        continue;
                    }
                    break;
                }
            }
        }
    }

    Err(format!(
        "{}（已尝试 {} 个下载地址，可改用浏览器下载）",
        last_error,
        candidates.len()
    ))
}

#[cfg(windows)]
fn install_windows_update(app: &AppHandle, info: &UpdateInfo) -> Result<(), String> {
    use std::process::Command;

    // 兼容老的 win7 整包（zip）：只能开浏览器，用户解压后手动覆盖 JinMaiMai.exe。
    // 新版本发布的是 win7 裸 exe，会走下面的原子替换，跟便携版一样自动更新。
    if info
        .asset_name
        .as_deref()
        .map(|n| n.to_ascii_lowercase().ends_with(".zip"))
        .unwrap_or(false)
    {
        let target_url = info.download_url.as_deref().unwrap_or(&info.release_url);
        open_url_in_browser(target_url);
        emit_progress(
            app,
            "up_to_date",
            format!(
                "已在浏览器打开 v{} Win7 整合包下载页，解压后覆盖 JinMaiMai.exe",
                info.latest_version
            ),
            Some(info.clone()),
        );
        return Ok(());
    }

    let asset_name = info
        .asset_name
        .as_deref()
        .unwrap_or("JinMaiMai-update.exe");

    emit_progress(
        app,
        "downloading",
        match info.asset_size.filter(|n| *n > 0) {
            Some(size) => format!(
                "正在下载 v{}（{}）…",
                info.latest_version,
                human_bytes(size)
            ),
            None => format!("正在下载 v{}…", info.latest_version),
        },
        Some(info.clone()),
    );

    let temp_dir = std::env::temp_dir().join("jinmaimai-updates");
    let _ = std::fs::create_dir_all(&temp_dir);
    let safe_name = asset_name.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    let target_file = temp_dir.join(safe_name);

    download_and_verify_windows(app, info, &target_file)
        .map_err(|e| format!("下载更新包失败：{}", e))?;

    emit_progress(
        app,
        "installing",
        format!("校验通过，正在安装 v{} 并重启…", info.latest_version),
        Some(info.clone()),
    );

    let is_setup_installer = asset_name.to_ascii_lowercase().ends_with("-setup.exe");

    if is_setup_installer {
        // Launch Tauri NSIS installer in passive auto-relaunch update mode (/P /R /UPDATE)
        Command::new(&target_file)
            .args(["/P", "/R", "/UPDATE"])
            .spawn()
            .map_err(|e| format!("安装更新失败：启动安装程序失败: {}", e))?;
    } else {
        // Zero-PowerShell portable atomic swap: Windows allows renaming a running .exe in place,
        // so we move the running binary aside, copy the verified new binary into place, and launch
        // the new process with --wait-pid + --cleanup-old-exe to remove the old binary once we exit.
        let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let pid = std::process::id();
        let old_exe = current_exe.with_extension("exe.old");
        let _ = std::fs::remove_file(&old_exe);

        std::fs::rename(&current_exe, &old_exe)
            .map_err(|e| format!("安装更新失败：备份旧版本程序失败: {}", e))?;

        if let Err(e) = std::fs::copy(&target_file, &current_exe) {
            let _ = std::fs::rename(&old_exe, &current_exe);
            return Err(format!("安装更新失败：替换新版本程序失败: {}", e));
        }
        let _ = std::fs::remove_file(&target_file);

        if let Err(e) = Command::new(&current_exe)
            .args([
                "--wait-pid",
                &pid.to_string(),
                "--cleanup-old-exe",
                &old_exe.to_string_lossy(),
            ])
            .spawn()
        {
            let _ = std::fs::remove_file(&current_exe);
            let _ = std::fs::rename(&old_exe, &current_exe);
            return Err(format!("安装更新失败：启动新版本程序失败: {}", e));
        }
    }

    let app_clone = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(450));
        app_clone.exit(0);
    });

    Ok(())
}

#[cfg(target_os = "macos")]
fn find_current_macos_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.extension().and_then(|s| s.to_str()) == Some("app") {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn install_macos_update(app: &AppHandle, info: &UpdateInfo) -> Result<(), String> {
    use std::process::Command;

    let url = info
        .download_url
        .as_deref()
        .ok_or_else(|| "未找到匹配的 macOS 更新包".to_string())?;
    let asset_name = info
        .asset_name
        .as_deref()
        .unwrap_or("JinMaiMai-macos-universal.app.tar.gz");

    if !asset_name.to_ascii_lowercase().ends_with(".tar.gz") {
        open_url_in_browser(url);
        return Ok(());
    }

    let app_bundle = find_current_macos_app_bundle()
        .unwrap_or_else(|| PathBuf::from("/Applications/金麦麦.app"));

    emit_progress(
        app,
        "downloading",
        format!("正在下载 macOS v{}...", info.latest_version),
        Some(info.clone()),
    );

    let temp_dir = std::env::temp_dir().join(format!("jinmaimai-update-{}", info.latest_version));
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
    let archive_path = temp_dir.join("JinMaiMai-update.app.tar.gz");

    let dl = Command::new("/usr/bin/curl")
        .args([
            "-fsSL",
            "--connect-timeout",
            "15",
            "--max-time",
            "240",
            "-H",
            &format!("User-Agent: JinMaiMai/{}", CURRENT_VERSION),
            "-o",
            archive_path.to_str().unwrap_or("/tmp/JinMaiMai-update.app.tar.gz"),
            url,
        ])
        .output()
        .map_err(|e| format!("下载失败: {}", e))?;

    if !dl.status.success() {
        return Err("下载 macOS 更新包失败".to_string());
    }

    // Verify SHA-256 if GitHub Release provided a digest
    if let Some(expected_sha) = info.asset_sha256.as_deref() {
        emit_progress(
            app,
            "verifying",
            "正在校验安装包完整性...",
            Some(info.clone()),
        );
        let shasum = Command::new("/usr/bin/shasum")
            .args(["-a", "256", archive_path.to_str().unwrap_or("")])
            .output()
            .map_err(|e| format!("校验失败: {}", e))?;
        let out_str = String::from_utf8_lossy(&shasum.stdout);
        let actual = out_str.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
        if actual != expected_sha.to_ascii_lowercase() {
            return Err("安装包 SHA-256 校验未通过".to_string());
        }
    }

    let extract_dir = temp_dir.join("extracted");
    std::fs::create_dir_all(&extract_dir).map_err(|e| e.to_string())?;
    let untar = Command::new("/usr/bin/tar")
        .args([
            "-xzf",
            archive_path.to_str().unwrap_or(""),
            "-C",
            extract_dir.to_str().unwrap_or(""),
        ])
        .output()
        .map_err(|e| format!("解压失败: {}", e))?;
    if !untar.status.success() {
        return Err("解压更新包失败".to_string());
    }

    // Find extracted .app (金麦麦.app)
    let new_app = std::fs::read_dir(&extract_dir)
        .ok()
        .and_then(|mut it| {
            it.find_map(|entry| {
                let p = entry.ok()?.path();
                if p.extension().and_then(|s| s.to_str()) == Some("app") {
                    Some(p)
                } else {
                    None
                }
            })
        })
        .ok_or_else(|| "更新包内未找到 .app 程序".to_string())?;

    // Clear quarantine flag so macOS Gatekeeper won't block the freshly updated open-source app
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine", new_app.to_str().unwrap_or("")])
        .status();

    emit_progress(
        app,
        "installing",
        format!("正在安装 v{} 并重启...", info.latest_version),
        Some(info.clone()),
    );

    let pid = std::process::id();
    let dst_str = app_bundle.to_string_lossy().replace('\'', "'\\''");
    let src_str = new_app.to_string_lossy().replace('\'', "'\\''");
    let tmp_str = temp_dir.to_string_lossy().replace('\'', "'\\''");
    let swap_sh = format!(
        "for i in $(seq 1 40); do kill -0 {pid} 2>/dev/null || break; sleep 0.2; done; \
         sleep 0.25; \
         rm -rf '{dst}.bak'; \
         if [ -d '{dst}' ]; then mv '{dst}' '{dst}.bak'; fi; \
         if mv '{src}' '{dst}'; then \
           rm -rf '{dst}.bak' '{tmp}'; \
           /usr/bin/xattr -dr com.apple.quarantine '{dst}' 2>/dev/null || true; \
           /usr/bin/open -n '{dst}'; \
         else \
           if [ -d '{dst}.bak' ]; then mv '{dst}.bak' '{dst}'; fi; \
           /usr/bin/open '{url}'; \
         fi",
        pid = pid,
        dst = dst_str,
        src = src_str,
        tmp = tmp_str,
        url = info.release_url.replace('\'', "'\\''"),
    );

    Command::new("/bin/sh")
        .args(["-c", &swap_sh])
        .spawn()
        .map_err(|e| format!("启动更新脚本失败: {}", e))?;

    let app_clone = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(450));
        app_clone.exit(0);
    });

    Ok(())
}

pub fn perform_update_install(app: &AppHandle, info: UpdateInfo) -> Result<(), String> {
    if !info.has_update {
        emit_progress(
            app,
            "up_to_date",
            format!("已是最新版本 v{}", info.current_version),
            Some(info),
        );
        return Ok(());
    }

    #[cfg(windows)]
    {
        return install_windows_update(app, &info);
    }

    #[cfg(target_os = "macos")]
    {
        return install_macos_update(app, &info);
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let target_url = info.download_url.as_deref().unwrap_or(&info.release_url);
        open_url_in_browser(target_url);
        emit_progress(
            app,
            "up_to_date",
            format!("已在浏览器打开 v{} 安装包下载页", info.latest_version),
            Some(info),
        );
        Ok(())
    }
}

pub fn start_background_update_checker(app: AppHandle) {
    std::thread::spawn(move || {
        // Gentle initial delay after launch so startup stays instant & quiet
        std::thread::sleep(std::time::Duration::from_secs(8));
        loop {
            if let Ok(info) = check_latest_update() {
                if info.has_update {
                    let skipped = crate::config::load_settings()
                        .skipped_update_version
                        .map(|v| v.trim().to_string())
                        .unwrap_or_default();
                    if skipped == info.latest_version {
                        // 用户主动「跳过此版本」：本轮不再打扰，等下一个版本再提示，
                        // 并把托盘 tooltip 恢复成普通文案，避免一直挂着旧提示。
                        if let Some(tray) = app.tray_by_id("kuro-tray") {
                            let _ = tray.set_tooltip(Some(crate::tray::default_tray_tooltip()));
                        }
                    } else {
                        let latest = info.latest_version.clone();
                        emit_progress(
                            &app,
                            "available",
                            format!("发现新版本 v{}", latest),
                            Some(info),
                        );
                        if let Some(tray) = app.tray_by_id("kuro-tray") {
                            let _ = tray.set_tooltip(Some(format!(
                                "金麦麦 · 有新版本 v{}",
                                latest
                            )));
                        }
                    }
                }
            }
            // Re-check every 6 hours while running
            std::thread::sleep(std::time::Duration::from_secs(6 * 3600));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_works() {
        assert!(is_newer_version("4.4.0", "4.3.0"));
        assert!(is_newer_version("v4.10.0", "4.4.0"));
        assert!(is_newer_version("5.0.0", "4.9.9"));
        assert!(!is_newer_version("4.4.0", "4.4.0"));
        assert!(!is_newer_version("v4.3.9", "4.4.0"));
    }

    #[test]
    fn sha256_extraction_validates_hex() {
        let valid = Some("sha256:05c1be2c444f5303770f6d59e216bc0ed7b69321fc44368e4ec231405570f950".to_string());
        assert_eq!(
            extract_sha256(&valid).as_deref(),
            Some("05c1be2c444f5303770f6d59e216bc0ed7b69321fc44368e4ec231405570f950")
        );
        assert_eq!(extract_sha256(&Some("sha256:short".to_string())), None);
    }

    #[test]
    fn pure_rust_sha256_matches_nist_vectors() {
        let h_empty = Sha256::new();
        assert_eq!(
            h_empty.finish_hex(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let mut h_abc = Sha256::new();
        h_abc.update(b"abc");
        assert_eq!(
            h_abc.finish_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut h_long = Sha256::new();
        h_long.update(b"abcdbcdecdefdefgefghfghighijhijk");
        h_long.update(b"ijkljklmklmnlmnomnopnopq");
        assert_eq!(
            h_long.finish_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn http_url_parser_handles_github_endpoints() {
        let (https, host, port, path) =
            parse_http_url("https://api.github.com/repos/SuperMgoo/jinmaimai/releases/latest").unwrap();
        assert!(https);
        assert_eq!(host, "api.github.com");
        assert_eq!(port, 443);
        assert_eq!(path, "/repos/SuperMgoo/jinmaimai/releases/latest");

        let (https2, host2, port2, path2) =
            parse_http_url("http://127.0.0.1:8080/dl?v=1").unwrap();
        assert!(!https2);
        assert_eq!(host2, "127.0.0.1");
        assert_eq!(port2, 8080);
        assert_eq!(path2, "/dl?v=1");
    }

    #[test]
    fn static_latest_json_parses_like_api_release() {
        // 形状取自 CI 上传的 latest.json（GitHub API release 对象子集），
        // 客户端不需要额外的 JSON schema。
        let raw = r##"
        {
          "tag_name": "v1.0.3",
          "html_url": "https://github.com/SuperMgoo/jinmaimai/releases/tag/v1.0.3",
          "body": "更新内容：\n- 检查更新支持静态清单",
          "assets": [
            {
              "name": "JinMaiMai_1.0.3_x64-setup.exe",
              "browser_download_url": "https://github.com/SuperMgoo/jinmaimai/releases/download/v1.0.3/JinMaiMai_1.0.3_x64-setup.exe",
              "size": 12345678,
              "digest": "sha256:05c1be2c444f5303770f6d59e216bc0ed7b69321fc44368e4ec231405570f950"
            },
            {
              "name": "latest.json",
              "browser_download_url": "https://github.com/SuperMgoo/jinmaimai/releases/download/v1.0.3/latest.json",
              "size": 4096
            }
          ]
        }"##;
        let release: GhRelease =
            serde_json::from_str(raw).expect("latest.json 应能按 release 形状解析");
        assert_eq!(release.tag_name, "v1.0.3");
        assert_eq!(release.html_url.as_deref().unwrap(), raw_html_url());
        assert_eq!(release.assets.len(), 2);

        let asset = select_asset(&release.assets, "windows-nsis").expect("应选中 x64 安装包");
        assert_eq!(asset.name, "JinMaiMai_1.0.3_x64-setup.exe");
        assert_eq!(
            extract_sha256(&asset.digest).as_deref(),
            Some("05c1be2c444f5303770f6d59e216bc0ed7b69321fc44368e4ec231405570f950")
        );
        assert!(is_newer_version(&release.tag_name, "1.0.2"));
    }

    fn raw_html_url() -> &'static str {
        "https://github.com/SuperMgoo/jinmaimai/releases/tag/v1.0.3"
    }

    #[test]
    fn url_host_extracts_domain_for_error_messages() {
        assert_eq!(
            url_host("https://github.com/SuperMgoo/jinmaimai/releases/latest/download/latest.json"),
            "github.com"
        );
        assert_eq!(
            url_host("https://api.github.com/repos/SuperMgoo/jinmaimai/releases/latest"),
            "api.github.com"
        );
        assert_eq!(
            url_host("https://ghfast.top/https://github.com/x/y.exe"),
            "ghfast.top"
        );
    }

    #[test]
    fn rate_limit_errors_are_labelled() {
        assert!(describe_check_error("服务器返回 HTTP 403").contains("限流"));
        assert!(describe_check_error("服务器返回 HTTP 429").contains("限流"));
        assert!(!describe_check_error("连接超时").contains("限流"));
    }

    #[test]
    fn win7_prefers_bare_exe_for_auto_update() {
        fn asset(name: &str, size: Option<u64>) -> GhAsset {
            GhAsset {
                name: name.to_string(),
                browser_download_url: format!("https://github.com/SuperMgoo/jinmaimai/releases/download/v1.0.4/{}", name),
                size,
                digest: None,
            }
        }

        let assets = vec![
            asset("JinMaiMai_1.0.4_win7_x64.zip", None),
            asset("JinMaiMai_1.0.4_win7_x64.exe", Some(4_342_272)),
        ];
        let picked = select_asset(&assets, "windows-win7").expect("应选中 win7 裸 exe");
        assert!(
            picked.name.ends_with(".exe"),
            "同时有裸 exe 与 zip 时应优先裸 exe，才能走原子替换自动更新"
        );

        let only_zip = vec![asset("JinMaiMai_1.0.4_win7_x64.zip", None)];
        let fallback = select_asset(&only_zip, "windows-win7").expect("应退回 zip 整包");
        assert!(fallback.name.ends_with(".zip"));
    }

    #[test]
    #[cfg(windows)]
    #[ignore = "下载 GitHub 上真实的 v1.0.2 安装包（约 2 MB，需联网）"]
    fn download_resumes_from_partial_file() {
        use std::io::Write;

        let url = "https://github.com/SuperMgoo/jinmaimai/releases/download/v1.0.2/JinMaiMai_1.0.2_x64-setup.exe";
        let digest = "sha256:2cc50102b18be65babab175a6c24514907bbf95a692bbe681a59cdcd1e8aa49a";
        let size = 1_980_259u64;
        let info = UpdateInfo {
            current_version: "1.0.2".to_string(),
            latest_version: "1.0.3".to_string(),
            has_update: true,
            release_url: REPO_RELEASES_PAGE.to_string(),
            asset_name: Some("JinMaiMai_1.0.2_x64-setup.exe".to_string()),
            download_url: Some(url.to_string()),
            asset_sha256: extract_sha256(&Some(digest.to_string())),
            asset_size: Some(size),
            install_kind: "windows-nsis".to_string(),
            notes_summary: String::new(),
        };

        let dir = std::env::temp_dir().join("jinmaimai-update-resume-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let dest = dir.join("installer.exe");
        let part = dest.with_extension("part");

        // 先只拿前 200KB，模拟上次下载中断留下的 .part。
        let resume_bytes = 200_000u64;
        {
            let mut f = std::fs::File::create(&part).expect("create part");
            winhttp_client::get_stream(
                url,
                "JinMaiMai-update-test",
                Some(&format!("Range: bytes=0-{}\r\n", resume_bytes - 1)),
                15_000,
                60_000,
                |chunk| f.write_all(chunk).map_err(|e| e.to_string()),
            )
            .expect("partial fetch with Range");
        }
        assert_eq!(
            std::fs::metadata(&part).expect("part metadata").len(),
            resume_bytes,
            "GitHub 资产链应支持 Range 请求"
        );

        let mut noop = |_: &UpdateInfo, _: u64, _: f64| {};
        let result = download_attempt(
            &info,
            url,
            &dest,
            &part,
            info.asset_sha256.as_deref(),
            &mut noop,
        )
        .map_err(|e| match e {
            DownloadAttemptError::Transient(m) | DownloadAttemptError::Discard(m) => m,
        });
        result.expect("断点续传应把剩余字节补齐");

        assert_eq!(std::fs::metadata(&dest).expect("dest metadata").len(), size);
        assert!(!part.exists(), "续传完成后不应留下 .part");

        let mut hasher = Sha256::new();
        hasher.update(&std::fs::read(&dest).expect("read installer"));
        assert_eq!(hasher.finish_hex(), extract_sha256(&Some(digest.to_string())).unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "requires live internet access to GitHub API"]
    fn live_check_latest_update_uses_native_http() {
        let info = check_latest_update().expect("native WinHTTP release check should succeed");
        assert!(!info.latest_version.is_empty());
        assert!(info.download_url.is_some());
    }
}
