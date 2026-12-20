use crate::providers::moviebox::crypto::build_signed_headers;
use crate::providers::moviebox::session::{
    MovieBoxSession, clear_persisted_session, load_persisted_session, save_session,
};
use reqwest::Response;
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};

const RETRY_STATUS_CODES: &[u16] = &[403, 406, 407, 429, 500, 502, 503, 504];

#[derive(thiserror::Error, Debug)]
pub enum ScraperError {
    #[error("Reqwest error: {0}")]
    Reqwest(#[from] reqwest::Error),
    #[error("API error status: {0}")]
    ApiStatus(u16),
    #[error("All hosts exhausted")]
    HostsExhausted,
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Missing expected token")]
    MissingToken,
}

#[derive(Clone)]
pub struct MovieBoxClient {
    client: reqwest::Client,
    session: Arc<RwLock<Option<MovieBoxSession>>>,
    init_lock: Arc<tokio::sync::Mutex<()>>,
    active_base_idx: Arc<AtomicUsize>,
    user_agent: String,
    client_info: String,
    spoofed_ip: String,
}

impl Default for MovieBoxClient {
    fn default() -> Self {
        Self::new()
    }
}

impl MovieBoxClient {
    pub fn new() -> Self {
        let client = crate::net::http_client_builder()
            .timeout(std::time::Duration::from_secs(12))
            .connect_timeout(std::time::Duration::from_secs(3))
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .pool_idle_timeout(std::time::Duration::from_secs(90))
            .pool_max_idle_per_host(4)
            .build()
            .expect("moviebox http client");

        let (user_agent, client_info) =
            crate::providers::moviebox::crypto::generate_client_info_and_ua();
        let spoofed_ip = crate::providers::moviebox::crypto::random_spoofed_ip();

        Self {
            client,
            session: Arc::new(RwLock::new(None)),
            init_lock: Arc::new(tokio::sync::Mutex::new(())),
            active_base_idx: Arc::new(AtomicUsize::new(0)),
            user_agent,
            client_info,
            spoofed_ip,
        }
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.client
    }

    pub fn user_agent(&self) -> &str {
        &self.user_agent
    }

    pub async fn init(&self) -> Result<(), ScraperError> {
        self.ensure_session().await.map(|_| ())
    }

    pub async fn ensure_session(&self) -> Result<String, ScraperError> {
        if let Some(session) = self
            .session
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            if session.is_valid() {
                return Ok(session.token.clone());
            }
        }

        if let Some(persisted) = load_persisted_session() {
            if persisted.is_valid() {
                let mut write_guard = self.session.write().unwrap_or_else(|e| e.into_inner());
                *write_guard = Some(persisted.clone());
                return Ok(persisted.token);
            }
        }

        let _guard = self.init_lock.lock().await;

        if let Some(session) = self
            .session
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            if session.is_valid() {
                return Ok(session.token.clone());
            }
        }

        let session = self.fetch_fresh_session().await?;
        let token = session.token.clone();

        let mut write_guard = self.session.write().unwrap_or_else(|e| e.into_inner());
        *write_guard = Some(session.clone());
        save_session(&session);

        Ok(token)
    }

    async fn fetch_fresh_session(&self) -> Result<MovieBoxSession, ScraperError> {
        // Upstream automatically issues a fresh x-user token on tab-operating GET requests
        let tab_path = "/wefeed-mobile-bff/tab-operating?page=1&tabId=1";
        if self
            .request_hosts("GET", tab_path, None, None)
            .await
            .is_ok()
        {
            if let Some(session) = self
                .session
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
            {
                if session.is_valid() {
                    return Ok(session.clone());
                }
            }
        }

        let path = "/wefeed-mobile-bff/user-api/visitor-login";
        let body_str = "{}";
        let val = self
            .request_hosts("POST", path, Some(body_str), None)
            .await?;

        let token = val
            .get("token")
            .and_then(|t| t.as_str())
            .filter(|t| !t.trim().is_empty())
            .ok_or(ScraperError::MissingToken)?;

        let explicit_uid = val.get("uid").or_else(|| val.get("userId")).and_then(|v| {
            v.as_str()
                .map(|s| s.to_string())
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        });

        Ok(MovieBoxSession::from_token_and_payload(
            token.to_string(),
            explicit_uid,
        ))
    }

    pub fn invalidate_session(&self) {
        let mut write_guard = self.session.write().unwrap_or_else(|e| e.into_inner());
        *write_guard = None;
        clear_persisted_session();
    }

    /// Drop the session only if it is still the token that failed.
    ///
    /// Two concurrent requests sharing one stale token must not have the second
    /// one clear the fresh session the first one just obtained.
    fn invalidate_if_matches(&self, sent_token: &str) {
        let mut write_guard = self.session.write().unwrap_or_else(|e| e.into_inner());
        let still_current = write_guard
            .as_ref()
            .is_some_and(|session| session.token == sent_token);
        if still_current {
            *write_guard = None;
        }
        drop(write_guard);
        if still_current {
            clear_persisted_session();
        }
    }

    async fn absorb_x_user(&self, headers: &reqwest::header::HeaderMap) {
        let Some(x_user_val) = headers.get("x-user") else {
            return;
        };
        let Ok(x_user_str) = x_user_val.to_str() else {
            return;
        };
        let Ok(json): Result<Value, _> = serde_json::from_str(x_user_str) else {
            return;
        };
        let Some(token) = json.get("token").and_then(|t| t.as_str()) else {
            return;
        };
        if !token.is_empty() {
            let uid = json
                .get("uid")
                .or_else(|| json.get("userId"))
                .and_then(|v| {
                    v.as_str()
                        .map(|s| s.to_string())
                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                });
            let session = MovieBoxSession::from_token_and_payload(token.to_string(), uid);
            let mut write_guard = self.session.write().unwrap_or_else(|e| e.into_inner());
            *write_guard = Some(session.clone());
            save_session(&session);
        }
    }

    pub async fn get(&self, path_and_query: &str) -> Result<Value, ScraperError> {
        self.request("GET", path_and_query, None).await
    }

    pub async fn post(&self, path_and_query: &str, body: &Value) -> Result<Value, ScraperError> {
        let body_str = serde_json::to_string(body)?;
        self.request("POST", path_and_query, Some(&body_str)).await
    }

    async fn request(
        &self,
        method: &str,
        path_and_query: &str,
        body: Option<&str>,
    ) -> Result<Value, ScraperError> {
        let token = self.ensure_session().await?;

        match self
            .request_hosts(method, path_and_query, body, Some(&token))
            .await
        {
            Err(ScraperError::ApiStatus(401 | 403 | 441)) => {
                self.invalidate_if_matches(&token);
                let fresh_token = self.ensure_session().await?;
                self.request_hosts(method, path_and_query, body, Some(&fresh_token))
                    .await
            }
            Err(ScraperError::HostsExhausted) => {
                self.invalidate_if_matches(&token);
                let fresh_token = self.ensure_session().await?;
                self.request_hosts(method, path_and_query, body, Some(&fresh_token))
                    .await
            }
            result => result,
        }
    }

    /// One host attempt. Kept as its own future so hedged requests can race.
    async fn attempt_host(
        &self,
        idx: usize,
        host: &str,
        method: &str,
        path_and_query: &str,
        body: Option<&str>,
        auth_token: Option<&str>,
    ) -> (usize, Result<Value, ScraperError>) {
        let base = host.trim_end_matches('/');
        let url = format!("{}{}", base, path_and_query);

        let headers = build_signed_headers(
            method,
            &url,
            body,
            auth_token,
            &self.user_agent,
            &self.client_info,
            &self.spoofed_ip,
        );

        let mut builder = match method {
            "POST" => self.client.post(&url),
            _ => self.client.get(&url),
        };

        builder = builder.headers(headers);
        if let Some(b) = body {
            builder = builder.body(b.to_string());
        }

        match builder.send().await {
            Ok(resp) => {
                self.absorb_x_user(resp.headers()).await;
                let status = resp.status().as_u16();

                if RETRY_STATUS_CODES.contains(&status) {
                    log::warn!(
                        "moviebox host {idx} returned retryable status {status}: {}",
                        crate::logging::sanitize_url(&url)
                    );
                    self.advance_past(idx);
                    return (idx, Err(ScraperError::ApiStatus(status)));
                }

                match self.parse_response(resp).await {
                    Ok(val) => {
                        self.active_base_idx.store(idx, Ordering::Relaxed);
                        (idx, Ok(val))
                    }
                    Err(error) => {
                        log::warn!(
                            "moviebox host {idx} parse failed: {error} [{}]",
                            crate::logging::sanitize_url(&url)
                        );
                        self.advance_past(idx);
                        (idx, Err(error))
                    }
                }
            }
            Err(error) => {
                log::warn!(
                    "moviebox host {idx} request failed: {error} [{}]",
                    crate::logging::sanitize_url(&url)
                );
                self.advance_past(idx);
                (idx, Err(ScraperError::Reqwest(error)))
            }
        }
    }

    /// Move the preferred host pointer past a failed host.
    fn advance_past(&self, idx: usize) {
        let len = crate::upstream_config::moviebox().mobile_hosts.len();
        if len > 0 {
            let _ = self.active_base_idx.compare_exchange(
                idx,
                (idx + 1) % len,
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
    }

    /// Race the configured hosts with staggered starts.
    ///
    /// One host being slow or returning a bad body used to stall every request
    /// for the full timeout before the next host was even tried. Now the next
    /// host is launched after `HEDGE_DELAY` while the first is still pending,
    /// and immediately when an earlier attempt fails fast. Whichever host
    /// returns a valid response first wins and becomes the preferred host.
    async fn request_hosts(
        &self,
        method: &str,
        path_and_query: &str,
        body: Option<&str>,
        auth_token: Option<&str>,
    ) -> Result<Value, ScraperError> {
        const HEDGE_DELAY: std::time::Duration = std::time::Duration::from_millis(1200);

        let hosts = crate::upstream_config::moviebox().mobile_hosts;
        if hosts.is_empty() {
            return Err(ScraperError::HostsExhausted);
        }
        let start_idx = self.active_base_idx.load(Ordering::Relaxed) % hosts.len();
        let mut pending = futures::stream::FuturesUnordered::new();
        let mut next_host = 0usize;
        let mut launch_at = tokio::time::Instant::now();

        loop {
            let now = tokio::time::Instant::now();
            if next_host < hosts.len() && (pending.is_empty() || now >= launch_at) {
                let idx = (start_idx + next_host) % hosts.len();
                pending.push(self.attempt_host(
                    idx,
                    &hosts[idx],
                    method,
                    path_and_query,
                    body,
                    auth_token,
                ));
                next_host += 1;
                launch_at = tokio::time::Instant::now() + HEDGE_DELAY;
                continue;
            }

            if pending.is_empty() {
                break;
            }

            if next_host >= hosts.len() {
                match futures::StreamExt::next(&mut pending).await {
                    Some((_, Ok(val))) => return Ok(val),
                    Some((_, Err(_))) => continue,
                    None => break,
                }
            } else {
                tokio::select! {
                    maybe = futures::StreamExt::next(&mut pending) => {
                        match maybe {
                            Some((_, Ok(val))) => return Ok(val),
                            Some((_, Err(_))) => {
                                // Fast failure: launch the next host without waiting for the hedge timer.
                                launch_at = tokio::time::Instant::now();
                            }
                            None => break,
                        }
                    }
                    _ = tokio::time::sleep_until(launch_at) => {}
                }
            }
        }

        log::error!("moviebox: all hosts exhausted for [redacted]");
        Err(ScraperError::HostsExhausted)
    }

    async fn parse_response(&self, resp: Response) -> Result<Value, ScraperError> {
        let status = resp.status();
        if !status.is_success() {
            return Err(ScraperError::ApiStatus(status.as_u16()));
        }

        let raw_text = match resp.text().await {
            Ok(t) => t,
            Err(e) => return Err(ScraperError::Reqwest(e)),
        };

        let body_val: Value =
            match tokio::task::spawn_blocking(move || serde_json::from_str(&raw_text)).await {
                Ok(Ok(v)) => v,
                Ok(Err(e)) => return Err(ScraperError::Json(e)),
                Err(_) => {
                    return Err(ScraperError::HostsExhausted);
                }
            };

        if let Some(data) = body_val.get("data") {
            Ok(data.clone())
        } else {
            Ok(body_val)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_client_in_memory_session_reuse() {
        let client = MovieBoxClient::new();
        let session = MovieBoxSession::new(
            "token_123".to_string(),
            Some("u1".to_string()),
            Some(u64::MAX),
        );
        {
            let mut write_guard = client.session.write().unwrap();
            *write_guard = Some(session.clone());
        }

        let token1 = client.ensure_session().await.expect("ensure session 1");
        assert_eq!(token1, "token_123");

        let token2 = client.ensure_session().await.expect("ensure session 2");
        assert_eq!(token2, "token_123");
    }

    #[tokio::test]
    async fn test_client_invalidation_clears_session() {
        let client = MovieBoxClient::new();
        let session = MovieBoxSession::new("token_abc".to_string(), None, Some(u64::MAX));
        {
            let mut write_guard = client.session.write().unwrap();
            *write_guard = Some(session);
        }

        assert!(client.session.read().unwrap().is_some());
        client.invalidate_session();
        assert!(client.session.read().unwrap().is_none());
    }

    #[tokio::test]
    async fn test_client_concurrent_session_reuse() {
        let client = MovieBoxClient::new();
        let session = MovieBoxSession::new("concurrent_token".to_string(), None, Some(u64::MAX));
        {
            let mut write_guard = client.session.write().unwrap();
            *write_guard = Some(session);
        }

        let mut handles = Vec::new();
        for _ in 0..10 {
            let c = client.clone();
            handles.push(tokio::spawn(async move { c.ensure_session().await }));
        }

        for h in handles {
            let res = h.await.expect("task join").expect("token result");
            assert_eq!(res, "concurrent_token");
        }
    }
}
