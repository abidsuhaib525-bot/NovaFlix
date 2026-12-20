//! Runtime upstream configuration for MovieBox.
//!
//! Upstream hosts, the request-signing secret and client-build identity change
//! without a release of this app. They live in `config/upstream.json`, can be
//! overridden at runtime by `UPSTREAM_CONFIG_URL` (refreshed hourly),
//! and fall back to the compile-time defaults below.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};
use std::time::Duration;

const REFRESH_INTERVAL: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct MovieBoxUpstream {
    pub mobile_hosts: Vec<String>,
    pub mobile_secret_hex: String,
    pub client_build_cert_sha256: String,
    pub client_build_salt: String,
    pub package_name: String,
    pub version_name: String,
    pub version_codes: Vec<u32>,
    pub cronet_version: String,
    pub h5_api_base: String,
    pub h5_player_fallback_domain: String,
    pub h5_referer: String,
    pub h5_user_agent: String,
}

impl Default for MovieBoxUpstream {
    fn default() -> Self {
        Self {
            mobile_hosts: vec![
                "https://api6.aoneroom.com".to_string(),
                "https://api5.aoneroom.com".to_string(),
                "https://api4.aoneroom.com".to_string(),
                "https://api4sg.aoneroom.com".to_string(),
                "https://api3.aoneroom.com".to_string(),
                "https://api6sg.aoneroom.com".to_string(),
                "https://api.inmoviebox.com".to_string(),
            ],
            mobile_secret_hex: "efa891974eecd3148df63aa611602defd101259ba521022c57ae0566bd8e".to_string(),
            client_build_cert_sha256: "03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410".to_string(),
            client_build_salt: "oneroom".to_string(),
            package_name: "com.community.oneroom".to_string(),
            version_name: "4.0.01.0813.03".to_string(),
            version_codes: vec![50020117, 50020118, 50020119, 50020120, 50020121],
            cronet_version: "135.0.7012.3".to_string(),
            h5_api_base: "https://h5-api.aoneroom.com/wefeed-h5api-bff".to_string(),
            h5_player_fallback_domain: "https://mzfi.me".to_string(),
            h5_referer: "https://moviebox.ph/".to_string(),
            h5_user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36".to_string(),
        }
    }
}

impl MovieBoxUpstream {
    pub fn validate(&self) -> Result<(), String> {
        if self.mobile_hosts.is_empty() {
            return Err("moviebox.mobile_hosts must not be empty".to_string());
        }
        for host in &self.mobile_hosts {
            let trimmed = host.trim();
            if !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
                || trimmed.trim_end_matches('/').len() <= "https://".len()
            {
                return Err(format!(
                    "moviebox.mobile_hosts contains an invalid URL: {host:?}"
                ));
            }
        }
        if hex_to_bytes(&self.mobile_secret_hex).is_empty() {
            return Err("moviebox.mobile_secret_hex must be non-empty hex".to_string());
        }
        if self.client_build_cert_sha256.len() != 64
            || !self
                .client_build_cert_sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit())
        {
            return Err("moviebox.client_build_cert_sha256 must be 64 hex characters".to_string());
        }
        if self.client_build_salt.is_empty() {
            return Err("moviebox.client_build_salt must not be empty".to_string());
        }
        if self.package_name.is_empty() || self.version_name.is_empty() {
            return Err("moviebox.package_name and version_name must not be empty".to_string());
        }
        if self.version_codes.is_empty() {
            return Err("moviebox.version_codes must not be empty".to_string());
        }
        if !self.h5_api_base.starts_with("http://") && !self.h5_api_base.starts_with("https://") {
            return Err("moviebox.h5_api_base must be an http(s) URL".to_string());
        }
        if !self.h5_player_fallback_domain.starts_with("http://")
            && !self.h5_player_fallback_domain.starts_with("https://")
        {
            return Err("moviebox.h5_player_fallback_domain must be an http(s) URL".to_string());
        }
        if self.h5_user_agent.trim().is_empty() {
            return Err("moviebox.h5_user_agent must not be empty".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpstreamConfig {
    pub schema: u32,
    pub updated_at: String,
    pub source: String,
    pub notes: String,
    pub moviebox: MovieBoxUpstream,
}

impl Default for UpstreamConfig {
    fn default() -> Self {
        Self {
            schema: 1,
            updated_at: String::new(),
            source: String::new(),
            notes: String::new(),
            moviebox: MovieBoxUpstream::default(),
        }
    }
}

static CURRENT: LazyLock<RwLock<UpstreamConfig>> =
    LazyLock::new(|| RwLock::new(UpstreamConfig::default()));

/// Decode a hex string to raw bytes. Invalid digits stop decoding at the last
/// complete byte; an empty or malformed input yields an empty vector.
pub fn hex_to_bytes(raw: &str) -> Vec<u8> {
    let bytes = raw.trim().as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i + 1 < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16);
        let lo = (bytes[i + 1] as char).to_digit(16);
        match (hi, lo) {
            (Some(h), Some(l)) => out.push(((h << 4) | l) as u8),
            _ => break,
        }
        i += 2;
    }
    out
}

/// Current upstream configuration (always validated; defaults if never set).
pub fn current() -> UpstreamConfig {
    CURRENT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn moviebox() -> MovieBoxUpstream {
    current().moviebox
}

/// Replace the active configuration after validating it.
pub fn apply(config: UpstreamConfig) -> Result<(), String> {
    config.moviebox.validate()?;
    *CURRENT.write().unwrap_or_else(|e| e.into_inner()) = config;
    Ok(())
}

fn parse_config(raw: &str) -> Result<UpstreamConfig, String> {
    let config: UpstreamConfig =
        serde_json::from_str(raw).map_err(|e| format!("invalid upstream config JSON: {e}"))?;
    config.moviebox.validate()?;
    Ok(config)
}

/// Read, validate, and activate a config file.
pub fn apply_file(path: &Path) -> Result<(), String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("could not read {}: {e}", path.display()))?;
    let config = parse_config(&raw)?;
    apply(config)
}

fn config_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(explicit) = std::env::var("UPSTREAM_CONFIG") {
        if !explicit.trim().is_empty() {
            paths.push(PathBuf::from(explicit));
        }
    }
    paths.push(PathBuf::from("config/upstream.json"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            paths.push(dir.join("config/upstream.json"));
        }
    }
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        paths.push(PathBuf::from(manifest).join("config/upstream.json"));
    }
    paths
}

/// Load local config (first existing file wins) and, when `UPSTREAM_CONFIG_URL`
/// is set, start the periodic remote refresh loop.
pub fn init(http: reqwest::Client) {
    for path in config_paths() {
        if path.is_file() {
            match apply_file(&path) {
                Ok(()) => log::info!("upstream config loaded from {}", path.display()),
                Err(error) => log::warn!("upstream config ignored ({}): {error}", path.display()),
            }
            break;
        }
    }

    if let Ok(url) = std::env::var("UPSTREAM_CONFIG_URL") {
        let url = url.trim().to_string();
        if !url.is_empty() {
            tokio::spawn(async move {
                loop {
                    if let Err(error) = refresh_once(&http, &url).await {
                        log::warn!("upstream config refresh failed ({url}): {error}");
                    }
                    tokio::time::sleep(REFRESH_INTERVAL).await;
                }
            });
        }
    }
}

async fn refresh_once(http: &reqwest::Client, url: &str) -> Result<(), String> {
    let response = http
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let raw = response.text().await.map_err(|e| e.to_string())?;
    let config = parse_config(&raw)?;
    let updated = config.updated_at.clone();
    apply(config)?;
    log::info!("upstream config refreshed from {url} (updated_at: {updated})");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        assert!(MovieBoxUpstream::default().validate().is_ok());
    }

    #[test]
    fn hex_decoding_round_trips() {
        assert_eq!(hex_to_bytes("efA8"), vec![0xef, 0xa8]);
        assert_eq!(hex_to_bytes("zz"), Vec::<u8>::new());
    }

    #[test]
    fn invalid_config_is_rejected() {
        let mut config = UpstreamConfig::default();
        config.moviebox.mobile_hosts.clear();
        assert!(config.moviebox.validate().is_err());
        let mut config = UpstreamConfig::default();
        config.moviebox.client_build_cert_sha256 = "nope".to_string();
        assert!(apply(config).is_err());
    }

    #[test]
    fn partial_json_keeps_defaults() {
        let parsed = parse_config(r#"{"moviebox":{"mobile_secret_hex":"abcd"}}"#).unwrap();
        assert_eq!(parsed.moviebox.mobile_secret_hex, "abcd");
        assert_eq!(
            parsed.moviebox.mobile_hosts,
            MovieBoxUpstream::default().mobile_hosts
        );
    }
}
