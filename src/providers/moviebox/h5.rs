use crate::providers::models::{ProviderKind, Release, SourceMirror};
use crate::providers::moviebox::client::ScraperError;
use crate::upstream_config::{self, MovieBoxUpstream};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ORIGIN, REFERER, USER_AGENT};
use serde_json::Value;

fn insert_str(headers: &mut HeaderMap, name: reqwest::header::HeaderName, value: &str) {
    if let Ok(parsed) = HeaderValue::from_str(value) {
        headers.insert(name, parsed);
    }
}

fn build_h5_headers_for(cfg: &MovieBoxUpstream) -> HeaderMap {
    let mut headers = HeaderMap::new();
    insert_str(&mut headers, USER_AGENT, &cfg.h5_user_agent);
    insert_str(&mut headers, REFERER, &cfg.h5_referer);
    let origin = cfg.h5_referer.trim_end_matches('/');
    insert_str(&mut headers, ORIGIN, origin);
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(
        "X-Client-Info",
        HeaderValue::from_static(r#"{"timezone":"Asia/Dhaka"}"#),
    );
    headers.insert("X-Request-Lang", HeaderValue::from_static("en"));
    headers
}

pub fn build_h5_headers() -> HeaderMap {
    build_h5_headers_for(&upstream_config::moviebox())
}

fn build_player_headers_for(
    cfg: &MovieBoxUpstream,
    domain: &str,
    detail_path: &str,
    subject_id: &str,
    season: usize,
    episode: usize,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    insert_str(&mut headers, USER_AGENT, &cfg.h5_user_agent);
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(
        "Accept-Language",
        HeaderValue::from_static("en-US,en;q=0.9"),
    );
    headers.insert(
        "X-Client-Info",
        HeaderValue::from_static(r#"{"timezone":"Asia/Dhaka"}"#),
    );

    let referer = format!(
        "{}/spa/videoPlayPage/movies/{}?id={}&type=/movie/detail&detailSe={}&detailEp={}&lang=en",
        domain, detail_path, subject_id, season, episode
    );
    insert_str(&mut headers, REFERER, &referer);
    headers
}

pub fn build_player_headers(
    domain: &str,
    detail_path: &str,
    subject_id: &str,
    season: usize,
    episode: usize,
) -> HeaderMap {
    build_player_headers_for(
        &upstream_config::moviebox(),
        domain,
        detail_path,
        subject_id,
        season,
        episode,
    )
}

/// Dynamically resolves the active media player gateway domain.
pub async fn fetch_player_domain(client: &reqwest::Client) -> String {
    let cfg = upstream_config::moviebox();
    let base = cfg.h5_api_base.trim_end_matches('/');
    let url = format!("{}/media-player/get-domain", base);
    let resp = client
        .get(&url)
        .headers(build_h5_headers_for(&cfg))
        .send()
        .await;

    if let Ok(r) = resp {
        if let Ok(json) = r.json::<Value>().await {
            if let Some(domain) = json.get("data").and_then(|d| d.as_str()) {
                let trimmed = domain.trim().trim_end_matches('/');
                if !trimmed.is_empty() && trimmed.starts_with("http") {
                    return trimmed.to_string();
                }
            }
        }
    }

    cfg.h5_player_fallback_domain
        .trim_end_matches('/')
        .to_string()
}

/// Fetches detailPath and title for a given subjectId from the H5 API.
pub async fn fetch_h5_detail(
    client: &reqwest::Client,
    subject_id: &str,
) -> Result<Option<(String, String)>, ScraperError> {
    let cfg = upstream_config::moviebox();
    let base = cfg.h5_api_base.trim_end_matches('/');
    let url = format!("{}/detail?subjectId={}", base, subject_id);
    let resp = client
        .get(&url)
        .headers(build_h5_headers_for(&cfg))
        .send()
        .await
        .map_err(ScraperError::Reqwest)?;

    let json: Value = resp.json().await.map_err(ScraperError::Reqwest)?;
    let subject = json.get("data").and_then(|d| d.get("subject"));

    let detail_path = subject
        .and_then(|s| s.get("detailPath"))
        .and_then(|p| p.as_str())
        .unwrap_or("")
        .to_string();

    let title = subject
        .and_then(|s| s.get("title"))
        .and_then(|t| t.as_str())
        .unwrap_or("Movie")
        .to_string();

    if detail_path.is_empty() {
        Ok(None)
    } else {
        Ok(Some((detail_path, title)))
    }
}

/// Resolves direct CDN streams using the official Web H5 API gateway.
///
/// The gateway may hand back per-stream signing fields (`signCookie` and the
/// header name `signHeaderKey`); when present they are attached to the mirror
/// so the proxy forwards them to the CDN. The player domain itself is always
/// resolved live first, with the configured fallback only as a last resort.
pub async fn fetch_h5_streams(
    client: &reqwest::Client,
    subject_id: &str,
    season: usize,
    episode: usize,
) -> Result<Vec<Release>, ScraperError> {
    let detail_opt = fetch_h5_detail(client, subject_id).await?;
    let Some((detail_path, title)) = detail_opt else {
        return Ok(Vec::new());
    };

    let cfg = upstream_config::moviebox();
    let domain = fetch_player_domain(client).await;
    let play_url = format!(
        "{}/wefeed-h5api-bff/subject/play?subjectId={}&se={}&ep={}&detailPath={}",
        domain, subject_id, season, episode, detail_path
    );

    let headers = build_player_headers_for(
        &cfg,
        &domain,
        &detail_path,
        subject_id,
        season,
        episode,
    );
    let resp = client
        .get(&play_url)
        .headers(headers)
        .send()
        .await
        .map_err(ScraperError::Reqwest)?;

    let json: Value = resp.json().await.map_err(ScraperError::Reqwest)?;
    let data = json.get("data").unwrap_or(&json);
    let streams = data.get("streams").and_then(|s| s.as_array());

    let mut releases = Vec::new();
    let user_agent = cfg.h5_user_agent.clone();

    if let Some(stream_arr) = streams {
        for s in stream_arr {
            let url = s
                .get("url")
                .and_then(|u| u.as_str())
                .unwrap_or("")
                .trim();
            if url.is_empty() || !url.starts_with("http") {
                continue;
            }

            let resolutions = s
                .get("resolutions")
                .and_then(|r| {
                    if let Some(n) = r.as_u64() {
                        Some(n.to_string())
                    } else {
                        r.as_str().map(|str_val| str_val.to_string())
                    }
                })
                .unwrap_or_else(|| "1080".to_string());

            let quality = format!("{}p", resolutions.trim_end_matches(['p', 'P']));
            let codec = s
                .get("codecName")
                .or_else(|| s.get("codec"))
                .and_then(|c| c.as_str())
                .unwrap_or("h264")
                .to_string();

            let size_bytes = s.get("size").and_then(|sz| {
                if let Some(n) = sz.as_u64() {
                    Some(n)
                } else if let Some(n) = sz.as_i64() {
                    Some(n as u64)
                } else {
                    sz.as_str().and_then(|str_val| str_val.parse::<u64>().ok())
                }
            });

            let stream_id = s.get("id").and_then(|id| {
                if let Some(n) = id.as_i64() {
                    Some(n.to_string())
                } else if let Some(n) = id.as_u64() {
                    Some(n.to_string())
                } else {
                    id.as_str().map(|str_val| str_val.to_string())
                }
            });

            let sign_cookie = s
                .get("signCookie")
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .trim();
            let sign_header_key = s
                .get("signHeaderKey")
                .and_then(|h| h.as_str())
                .unwrap_or("")
                .trim();

            let mut mirror_headers = vec![
                ("Referer".to_string(), format!("{}/", domain)),
                ("User-Agent".to_string(), user_agent.clone()),
            ];
            if !sign_header_key.is_empty() && !sign_cookie.is_empty() {
                mirror_headers.push((sign_header_key.to_string(), sign_cookie.to_string()));
            }

            let mirror = SourceMirror {
                label: format!("MovieBox H5 ({quality})"),
                resolver_url: url.to_string(),
                headers: mirror_headers,
                direct_file: true,
            };

            releases.push(Release {
                provider: ProviderKind::MovieBox,
                filename: format!("{title} {quality} {codec}"),
                quality: Some(quality),
                codec: Some(codec),
                language: None,
                size_bytes,
                season: if season > 0 { Some(season) } else { None },
                episode: if episode > 0 { Some(episode) } else { None },
                mirrors: vec![mirror],
                resource_id: stream_id,
            });
        }
    }

    Ok(releases)
}
