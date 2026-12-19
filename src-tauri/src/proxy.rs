//! Global outbound HTTP proxy plumbing.
//!
//! At app launch we read the user-set proxy config out of the same
//! `app-state.json` the frontend's tauri-plugin-store writes, and
//! translate it into HTTP_PROXY / HTTPS_PROXY / NO_PROXY environment
//! variables. reqwest (used by tauri-plugin-http) reads those env
//! vars on client construction and routes every outbound request
//! through the configured proxy.
//!
//! Reading the on-disk JSON directly (rather than going through a
//! Rust binding to plugin-store) keeps this module independent of
//! plugin lifecycle: we only need a stable file path and serde.
//! Cost is one duplicated key name (`proxyConfig`) — see
//! src/lib/project-store.ts for the matching write site.

use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};

const DEFAULT_BYPASS_LIST: &str =
    "localhost,127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,*.local";
static ACCEPT_INVALID_CERTS: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize, Deserialize)]
pub struct ProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub url: String,
    #[serde(default = "default_true", rename = "bypassLocal")]
    pub bypass_local: bool,
    #[serde(default, rename = "acceptInvalidCerts")]
    pub accept_invalid_certs: bool,
}

// Hand-written Default impl so its `bypass_local` matches what
// serde produces for a missing field — `derive(Default)` would
// give `false`, which would silently disagree with the
// "missing-key means bypass on" semantics encoded by the serde
// `default = "default_true"` attribute. No caller invokes
// `ProxyConfig::default()` today, but pinning the two paths to
// the same value avoids a footgun if one ever does.
impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            url: String::new(),
            bypass_local: true,
            accept_invalid_certs: false,
        }
    }
}

fn default_true() -> bool {
    true
}

/// Read `proxyConfig` out of the project's `app-state.json`. Returns
/// None if the file doesn't exist, can't be parsed, or has no proxy
/// section — caller treats those identically to "no proxy".
pub fn read_proxy_config_from_store(store_path: &Path) -> Option<ProxyConfig> {
    let content = std::fs::read_to_string(store_path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    let proxy = json.get("proxyConfig")?;
    serde_json::from_value(proxy.clone()).ok()
}

/// Apply a proxy config by setting the env vars reqwest reads.
/// Returns a short human-readable summary for logging.
///
/// Validates the URL scheme — only `http://` and `https://` are
/// accepted in this version. Anything else (SOCKS5, malformed,
/// missing scheme) is treated as "disabled" so the user doesn't
/// silently trip over a half-working proxy.
///
/// Concurrency note: `std::env::set_var` mutates process-wide
/// state and is racy if any other thread reads env at the same
/// instant. Two callers exist: (1) the Tauri setup hook, which
/// runs before any HTTP client thread starts (safe), and (2)
/// the `set_proxy_env` IPC command, which can race with an
/// in-flight `reqwest::Client::new()` reading HTTP_PROXY. The
/// race window is microseconds and the worst case is one fetch
/// reading the previous value — acceptable for a user-initiated
/// toggle, and matches what every other "global proxy switch"
/// in similar apps does. Documented here so a future Rust
/// edition that hard-fails on this pattern doesn't surprise us.
pub fn apply_proxy_env(config: &ProxyConfig) -> String {
    apply_proxy_env_with_exceptions(config, system_proxy_exceptions())
}

fn apply_proxy_env_with_exceptions(config: &ProxyConfig, exceptions: Option<String>) -> String {
    let url = config.url.trim();
    let parsed_url = reqwest::Url::parse(url).ok();
    let supported_url = parsed_url.as_ref().is_some_and(|parsed| {
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
    });

    let proxy_active = config.enabled && supported_url;
    ACCEPT_INVALID_CERTS.store(
        proxy_active && config.accept_invalid_certs,
        Ordering::Relaxed,
    );

    if !proxy_active {
        clear_proxy_env();
        if let Some(exceptions) = exceptions {
            std::env::set_var("NO_PROXY", exceptions);
        }
        return if !config.enabled {
            "disabled".to_string()
        } else if url.is_empty() {
            "disabled (empty url)".to_string()
        } else if !supported_url {
            // Mask before logging — an invalid URL might still
            // contain a password the user mis-typed.
            format!(
                "disabled (invalid or unsupported proxy url: {})",
                redact_url(url)
            )
        } else {
            "disabled".to_string()
        };
    }

    std::env::set_var("HTTP_PROXY", url);
    std::env::set_var("HTTPS_PROXY", url);
    // 启用代理时也必须叠加系统例外：`ExceptionsList` 是 OS 级路由策略
    // （浏览器同样遵守），内网域名（如 `*.yyrd.com`）只能直连，否则会被
    // 送进外部代理并在 TLS 阶段失败。`bypass_local` 只决定是否再叠加
    // 回环 / RFC1918 白名单，不决定是否保留系统例外。
    let no_proxy = merge_no_proxy(config.bypass_local, exceptions.as_deref());
    match no_proxy {
        Some(value) => std::env::set_var("NO_PROXY", value),
        // 没有任何例外时清掉旧值，避免上一次的配置泄漏。
        None => std::env::remove_var("NO_PROXY"),
    }
    format!(
        "enabled ({}, bypass_local={}, accept_invalid_certs={})",
        redact_url(url),
        config.bypass_local,
        config.accept_invalid_certs,
    )
}

/// 合并 `DEFAULT_BYPASS_LIST`（可选）与系统代理例外，逗号拼接。
/// 顺序固定为「内置白名单在前、系统例外在后」，按大小写不敏感去重，
/// 保证同一主机只出现一次。返回 `None` 表示不应设置 NO_PROXY。
fn merge_no_proxy(include_bypass_local: bool, exceptions: Option<&str>) -> Option<String> {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    if include_bypass_local {
        for entry in DEFAULT_BYPASS_LIST.split(',') {
            push_no_proxy_entry(entry, &mut entries, &mut seen);
        }
    }
    if let Some(exceptions) = exceptions {
        for entry in exceptions.split(',') {
            push_no_proxy_entry(entry, &mut entries, &mut seen);
        }
    }
    (!entries.is_empty()).then(|| entries.join(","))
}

fn push_no_proxy_entry(entry: &str, entries: &mut Vec<String>, seen: &mut Vec<String>) {
    let entry = entry.trim();
    if entry.is_empty() {
        return;
    }
    let key = entry.to_ascii_lowercase();
    if seen.contains(&key) {
        return;
    }
    seen.push(key);
    entries.push(entry.to_string());
}

/// 从 macOS 系统代理设置读出 `ExceptionsList`，转成 reqwest 可用的
/// NO_PROXY 片段。
///
/// 注意：reqwest 的 NO_PROXY 只认主机名、IP、CIDR 与 `*.suffix`，不支持
/// 任意位置的通配。`*yyrd*`、`*yonyou*` 这类条目会被有意丢弃——伪造一个
/// 看似等价的映射（例如退化成 `yyrd`）会让匹配范围失控，宁可让用户在主
/// 机级设置里补一条 `*.yyrd.com` 这样合法的后缀。丢弃是有损的，所以这里
/// 明确记录，而不是悄悄回退。
#[cfg(target_os = "macos")]
fn system_proxy_exceptions() -> Option<String> {
    use system_configuration::{
        core_foundation::{array::CFArray, base::{CFType, TCFType}, string::CFString},
        dynamic_store::SCDynamicStoreBuilder,
    };

    let proxies = SCDynamicStoreBuilder::new("llm-wiki").build()?.get_proxies()?;
    let exceptions = proxies.find(&CFString::new("ExceptionsList"))?
        .downcast::<CFArray<*const std::ffi::c_void>>()?;
    let entries = exceptions.get_all_values().into_iter().filter_map(|value| {
        // The retained CFArray owns each entry while we read it.
        let value = unsafe { CFType::wrap_under_get_rule(value) };
        value.downcast::<CFString>().map(|value| value.to_string())
    }).collect::<Vec<_>>();
    let bypass = entries.iter().map(|entry| entry.trim()).filter_map(|entry| {
        // Reqwest understands domain suffixes, but does not support arbitrary glob patterns.
        let entry = entry.strip_prefix("*.").unwrap_or(entry);
        (!entry.is_empty() && !entry.contains(['<', '>', ',']) &&
            (entry == "*" || !entry.contains('*'))).then_some(entry)
    }).collect::<Vec<_>>().join(",");
    (!bypass.is_empty()).then_some(bypass)
}

#[cfg(not(target_os = "macos"))]
fn system_proxy_exceptions() -> Option<String> {
    None
}

/// Apply the process-wide TLS policy to native reqwest clients. This mirrors
/// the `danger.acceptInvalidCerts` option injected into tauri-plugin-http.
pub fn configure_http_client(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder.danger_accept_invalid_certs(ACCEPT_INVALID_CERTS.load(Ordering::Relaxed))
}

/// Strip embedded basic-auth credentials from a URL before logging.
/// `http://user:pass@host:port` → `http://***@host:port`. URLs
/// without credentials pass through untouched. Used so stderr /
/// Console.app / journalctl output doesn't persist proxy
/// passwords.
fn redact_url(url: &str) -> String {
    // Find `scheme://` then check for `user[:pass]@` between that
    // and the next `/` (or end). If found, replace with `***@`.
    let scheme_end = match url.find("://") {
        Some(i) => i + 3,
        None => return url.to_string(),
    };
    let after_scheme = &url[scheme_end..];
    // The userinfo segment, if present, is up to the first '@'
    // that comes BEFORE the first '/'. A '@' after a '/' is part
    // of the path and must not be matched.
    let path_start = after_scheme.find('/').unwrap_or(after_scheme.len());
    let userinfo_end = match after_scheme[..path_start].find('@') {
        Some(i) => i,
        None => return url.to_string(), // no credentials embedded
    };
    let mut out = String::with_capacity(url.len());
    out.push_str(&url[..scheme_end]);
    out.push_str("***");
    out.push_str(&after_scheme[userinfo_end..]);
    out
}

/// Remove all three proxy env vars. Called whenever the user
/// disables the proxy or supplies an invalid URL — this is what
/// makes "turn off proxy" actually take effect for the next fetch
/// (without it, the previous HTTP_PROXY / HTTPS_PROXY / NO_PROXY
/// stay set in the process env and reqwest keeps using them).
fn clear_proxy_env() {
    std::env::remove_var("HTTP_PROXY");
    std::env::remove_var("HTTPS_PROXY");
    std::env::remove_var("NO_PROXY");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply_proxy_env(config: &ProxyConfig) -> String {
        apply_proxy_env_with_exceptions(config, None)
    }

    #[test]
    fn disabled_proxy_applies_system_exceptions() {
        isolated(|| {
            apply_proxy_env_with_exceptions(&ProxyConfig::default(), Some("yyrd.com".into()));
            assert_eq!(std::env::var("NO_PROXY").unwrap(), "yyrd.com");
            assert!(std::env::var("HTTPS_PROXY").is_err());
        });
    }

    /// Cargo runs tests in parallel by default and these tests all
    /// touch the same process-wide env vars. Without serializing
    /// them, one test's set_var leaks into another test's
    /// assertion. A single mutex shared across the test module
    /// forces them to run one at a time without bringing in a
    /// `serial_test` dependency.
    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Run a closure with the proxy-related env vars cleared (and
    /// serialized via ENV_MUTEX), then restore whatever was there
    /// before — keeps tests from contaminating each other or the
    /// host shell.
    fn isolated<F: FnOnce()>(f: F) {
        // Recover from poison — a panic in one test leaves the
        // mutex poisoned, but we have no shared state inside it
        // so resuming with the inner () is safe.
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let snap = (
            std::env::var("HTTP_PROXY").ok(),
            std::env::var("HTTPS_PROXY").ok(),
            std::env::var("NO_PROXY").ok(),
        );
        std::env::remove_var("HTTP_PROXY");
        std::env::remove_var("HTTPS_PROXY");
        std::env::remove_var("NO_PROXY");

        f();

        match snap.0 {
            Some(v) => std::env::set_var("HTTP_PROXY", v),
            None => std::env::remove_var("HTTP_PROXY"),
        }
        match snap.1 {
            Some(v) => std::env::set_var("HTTPS_PROXY", v),
            None => std::env::remove_var("HTTPS_PROXY"),
        }
        match snap.2 {
            Some(v) => std::env::set_var("NO_PROXY", v),
            None => std::env::remove_var("NO_PROXY"),
        }
    }

    #[test]
    fn disabled_sets_no_env() {
        isolated(|| {
            let s = apply_proxy_env(&ProxyConfig {
                enabled: false,
                url: "http://x:1".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(s.contains("disabled"));
            assert!(std::env::var("HTTP_PROXY").is_err());
            assert!(std::env::var("HTTPS_PROXY").is_err());
        });
    }

    #[test]
    fn enabled_sets_both_proxy_envs() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert_eq!(
                std::env::var("HTTP_PROXY").unwrap(),
                "http://127.0.0.1:7890"
            );
            assert_eq!(
                std::env::var("HTTPS_PROXY").unwrap(),
                "http://127.0.0.1:7890"
            );
            let no_proxy = std::env::var("NO_PROXY").unwrap();
            assert!(no_proxy.contains("localhost"));
            assert!(no_proxy.contains("127.0.0.0/8"));
            assert!(no_proxy.contains("192.168.0.0/16"));
        });
    }

    #[test]
    fn invalid_certificates_are_accepted_only_for_an_active_proxy() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: true,
            });
            assert!(ACCEPT_INVALID_CERTS.load(Ordering::Relaxed));

            apply_proxy_env(&ProxyConfig {
                enabled: false,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: true,
            });
            assert!(!ACCEPT_INVALID_CERTS.load(Ordering::Relaxed));
        });
    }

    #[test]
    fn bypass_local_off_clears_no_proxy() {
        isolated(|| {
            std::env::set_var("NO_PROXY", "stale-value");
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://x:1".into(),
                bypass_local: false,
                accept_invalid_certs: false,
            });
            // Without system exceptions and without bypassLocal there
            // is nothing to bypass; the stale value must be cleared so
            // everything goes through the proxy.
            assert!(std::env::var("NO_PROXY").is_err());
        });
    }

    #[test]
    fn enabled_proxy_merges_system_exceptions() {
        isolated(|| {
            apply_proxy_env_with_exceptions(
                &ProxyConfig {
                    enabled: true,
                    url: "http://127.0.0.1:7890".into(),
                    bypass_local: true,
                    accept_invalid_certs: false,
                },
                Some("*.yyrd.com,localhost,127.0.0.1".into()),
            );
            assert_eq!(
                std::env::var("HTTP_PROXY").unwrap(),
                "http://127.0.0.1:7890"
            );
            assert_eq!(
                std::env::var("HTTPS_PROXY").unwrap(),
                "http://127.0.0.1:7890"
            );
            let no_proxy = std::env::var("NO_PROXY").unwrap();
            let entries: Vec<&str> = no_proxy.split(',').collect();
            // 内网域名必须直连；这是本次修复的核心。
            assert!(entries.contains(&"*.yyrd.com"), "{no_proxy}");
            assert!(entries.contains(&"localhost"), "{no_proxy}");
            assert!(entries.contains(&"192.168.0.0/16"), "{no_proxy}");
            // 系统例外里的 localhost 与内置白名单重复，只应保留一份。
            assert_eq!(
                entries.iter().filter(|entry| **entry == "localhost").count(),
                1,
                "{no_proxy}"
            );
        });
    }

    #[test]
    fn enabled_proxy_without_bypass_still_keeps_system_exceptions() {
        isolated(|| {
            apply_proxy_env_with_exceptions(
                &ProxyConfig {
                    enabled: true,
                    url: "http://127.0.0.1:7890".into(),
                    bypass_local: false,
                    accept_invalid_certs: false,
                },
                Some("*.yyrd.com".into()),
            );
            assert_eq!(std::env::var("NO_PROXY").unwrap(), "*.yyrd.com");
        });
    }

    #[test]
    fn rejects_unsupported_schemes() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "socks5://x:1".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(std::env::var("HTTP_PROXY").is_err());
        });
    }

    #[test]
    fn rejects_empty_url() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "   ".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(std::env::var("HTTP_PROXY").is_err());
        });
    }

    #[test]
    fn rejects_malformed_urls_even_when_the_scheme_prefix_looks_supported() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://".into(),
                bypass_local: true,
                accept_invalid_certs: true,
            });
            assert!(std::env::var("HTTP_PROXY").is_err());
            assert!(!ACCEPT_INVALID_CERTS.load(Ordering::Relaxed));
        });
    }

    #[test]
    fn disable_after_enable_clears_previously_set_env_vars() {
        // Regression: if the user enabled the proxy, then disables
        // it, the next request must NOT keep going through the
        // (now-removed) proxy. apply_proxy_env's "disabled" path
        // must actively unset HTTP_PROXY / HTTPS_PROXY / NO_PROXY,
        // not just return without writing.
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert_eq!(
                std::env::var("HTTP_PROXY").unwrap(),
                "http://127.0.0.1:7890",
            );

            apply_proxy_env(&ProxyConfig {
                enabled: false,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(std::env::var("HTTP_PROXY").is_err());
            assert!(std::env::var("HTTPS_PROXY").is_err());
            assert!(std::env::var("NO_PROXY").is_err());
        });
    }

    #[test]
    fn unsupported_scheme_after_enable_clears_env() {
        // Same regression class for invalid-URL changes — switching
        // the URL to something we won't apply (socks5://) must clear
        // any previously-applied http(s) values, not silently keep
        // them.
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://127.0.0.1:7890".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "socks5://x:1".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(std::env::var("HTTP_PROXY").is_err());
        });
    }

    #[test]
    fn https_proxy_url_is_supported() {
        isolated(|| {
            apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "https://proxy.corp:443".into(),
                bypass_local: false,
                accept_invalid_certs: false,
            });
            assert_eq!(
                std::env::var("HTTPS_PROXY").unwrap(),
                "https://proxy.corp:443"
            );
        });
    }

    #[test]
    fn redacts_basic_auth_credentials_in_url() {
        assert_eq!(
            redact_url("http://user:pass@proxy.corp:8080"),
            "http://***@proxy.corp:8080",
        );
        // URL with path after host: '@' in path must not be matched
        assert_eq!(
            redact_url("http://user:pass@proxy.corp:8080/some@path"),
            "http://***@proxy.corp:8080/some@path",
        );
        // Username only (no password)
        assert_eq!(
            redact_url("http://user@proxy.corp:8080"),
            "http://***@proxy.corp:8080",
        );
        // No credentials — pass through
        assert_eq!(
            redact_url("http://proxy.corp:8080"),
            "http://proxy.corp:8080",
        );
        // No scheme at all (defensive — invalid URL shouldn't crash)
        assert_eq!(redact_url("garbage"), "garbage");
    }

    #[test]
    fn apply_proxy_env_summary_does_not_leak_password() {
        isolated(|| {
            let summary = apply_proxy_env(&ProxyConfig {
                enabled: true,
                url: "http://secretuser:secretpass@proxy.corp:8080".into(),
                bypass_local: true,
                accept_invalid_certs: false,
            });
            assert!(!summary.contains("secretpass"));
            assert!(!summary.contains("secretuser"));
            assert!(summary.contains("***"));
            assert!(summary.contains("proxy.corp:8080"));
        });
    }

    #[test]
    fn default_trait_matches_serde_missing_field_semantics() {
        // Regression: derive(Default) makes bypass_local = false, but
        // serde with `default = "default_true"` makes a missing field
        // = true. The two must agree so a ProxyConfig::default() and
        // a serde-deserialized empty `{}` produce identical values.
        let default_via_trait = ProxyConfig::default();
        let default_via_serde: ProxyConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(default_via_trait.enabled, default_via_serde.enabled);
        assert_eq!(default_via_trait.url, default_via_serde.url);
        assert_eq!(
            default_via_trait.bypass_local, default_via_serde.bypass_local,
            "Default trait and serde-default must agree on bypass_local",
        );
        // And both should be the safe default: bypass on, proxy off.
        assert!(!default_via_trait.enabled);
        assert!(default_via_trait.bypass_local);
    }

    #[test]
    fn parses_camelcase_bypass_local_field() {
        // Frontend writes `bypassLocal` (camelCase). We must accept
        // that exact spelling — verify the serde rename works.
        let json = r#"{"enabled": true, "url": "http://x:1", "bypassLocal": false}"#;
        let cfg: ProxyConfig = serde_json::from_str(json).unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.url, "http://x:1");
        assert!(!cfg.bypass_local);
    }

    #[test]
    fn missing_proxy_config_returns_none() {
        let dir = tempdir_for_test();
        let path = dir.join("missing.json");
        assert!(read_proxy_config_from_store(&path).is_none());
    }

    #[test]
    fn parses_proxy_config_from_store_file() {
        let dir = tempdir_for_test();
        let path = dir.join("app-state.json");
        std::fs::write(
            &path,
            r#"{"proxyConfig": {"enabled": true, "url": "http://x:1", "bypassLocal": true}}"#,
        )
        .unwrap();
        let cfg = read_proxy_config_from_store(&path).unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.url, "http://x:1");
    }

    #[test]
    fn ignores_store_file_with_no_proxy_section() {
        let dir = tempdir_for_test();
        let path = dir.join("app-state.json");
        std::fs::write(&path, r#"{"otherKey": "value"}"#).unwrap();
        assert!(read_proxy_config_from_store(&path).is_none());
    }

    fn tempdir_for_test() -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("llm-wiki-proxy-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
