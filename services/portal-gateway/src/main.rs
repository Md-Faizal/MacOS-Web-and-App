mod cache;
mod config;
mod rate_limit;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Json, Response},
    routing::{get, post},
    Router,
};
use cache::{CachedPayload, PortalCache};
use config::Config;
use rate_limit::RateLimiter;
use reqwest::Client;
use serde_json::json;
use std::net::SocketAddr;
use std::time::Duration;
use tower_http::{
    compression::CompressionLayer,
    cors::{Any, CorsLayer},
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};
use tracing::{info, warn};

#[derive(Clone)]
struct AppState {
    config: Config,
    client: Client,
    cache: PortalCache,
    limiter: RateLimiter,
}

fn client_ip(headers: &HeaderMap) -> String {
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = xff.split(',').next() {
            let trimmed = first.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if let Some(xri) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
        let trimmed = xri.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "127.0.0.1".to_string()
}

fn build_response(payload: CachedPayload, stale: bool) -> Response {
    let status = StatusCode::from_u16(payload.status).unwrap_or(StatusCode::OK);
    let mut res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, payload.content_type)
        .body(Body::from(payload.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());

    if stale {
        res.headers_mut()
            .insert("X-Portal-Stale", HeaderValue::from_static("1"));
    }
    res
}

async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let upstream_url = format!("{}/health", state.config.upstream_api_url);
    let upstream_ok = state
        .client
        .get(&upstream_url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false);

    let static_ok = state.config.static_dir.join("index.html").is_file();
    (
        StatusCode::OK,
        Json(json!({
            "status": if static_ok { "ok" } else { "degraded" },
            "service": "portal-gateway",
            "upstream_ok": upstream_ok,
            "static_ok": static_ok
        })),
    )
}

async fn cached_get_proxy(
    state: &AppState,
    headers: &HeaderMap,
    upstream_path: &str,
    cache_key: Option<&str>,
) -> Response {
    let ip = client_ip(headers);
    if let Err(retry_after) = state.limiter.check(&ip, false).await {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [("Retry-After", retry_after.to_string())],
            Json(json!({ "error": "Rate limit exceeded. Please wait a moment." })),
        )
            .into_response();
    }

    if let Some(key) = cache_key {
        if let Some(hit) = state.cache.get_fresh(key).await {
            return build_response(hit, false);
        }
    }

    let url = format!("{}{}", state.config.upstream_api_url, upstream_path);
    match state.client.get(&url).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json")
                .to_string();

            if status >= 500 {
                if let Some(key) = cache_key {
                    if let Some(stale) = state.cache.get_stale(key).await {
                        warn!("Upstream 5xx for {upstream_path}; serving stale fallback");
                        return build_response(stale, true);
                    }
                }
            }

            match resp.bytes().await {
                Ok(bytes) => {
                    let payload = CachedPayload {
                        status,
                        content_type,
                        body: bytes.to_vec(),
                    };
                    if status == 200 {
                        if let Some(key) = cache_key {
                            state.cache.insert(key.to_string(), payload.clone()).await;
                        }
                    }
                    build_response(payload, false)
                }
                Err(_) => StatusCode::BAD_GATEWAY.into_response(),
            }
        }
        Err(err) => {
            warn!("Upstream unreachable for {upstream_path}: {err}");
            if let Some(key) = cache_key {
                if let Some(stale) = state.cache.get_stale(key).await {
                    return build_response(stale, true);
                }
            }
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "Backend service temporarily unavailable" })),
            )
                .into_response()
        }
    }
}

async fn mutation_post_proxy(
    state: &AppState,
    headers: &HeaderMap,
    upstream_path: &str,
    body: axum::body::Bytes,
    invalidate_key: Option<&str>,
) -> Response {
    let ip = client_ip(headers);
    if let Err(retry_after) = state.limiter.check(&ip, true).await {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [("Retry-After", retry_after.to_string())],
            Json(json!({ "error": "Too many requests. Please wait before retrying." })),
        )
            .into_response();
    }

    let url = format!("{}{}", state.config.upstream_api_url, upstream_path);
    match state
        .client
        .post(&url)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json")
                .to_string();

            if status < 400 {
                if let Some(key) = invalidate_key {
                    state.cache.invalidate_prefix(key).await;
                }
            }

            let bytes = resp.bytes().await.unwrap_or_default();
            build_response(
                CachedPayload {
                    status,
                    content_type,
                    body: bytes.to_vec(),
                },
                false,
            )
        }
        Err(err) => {
            warn!("Upstream POST error for {upstream_path}: {err}");
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "Backend service temporarily unavailable" })),
            )
                .into_response()
        }
    }
}

// ─── Route Handlers ──────────────────────────────────────────────────────────

async fn get_ledger(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/api/billing/public/ledger/{token}");
    let key = format!("ledger:{token}");
    cached_get_proxy(&state, &headers, &path, Some(&key)).await
}

async fn get_items(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/api/billing/public/customer-items/{token}");
    let key = format!("items:{token}");
    cached_get_proxy(&state, &headers, &path, Some(&key)).await
}

async fn get_pay(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/api/billing/public/pay/{code}");
    let key = format!("pay:{code}");
    cached_get_proxy(&state, &headers, &path, Some(&key)).await
}

async fn get_pay_receipt(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/api/billing/public/pay/{code}/receipt.pdf");
    cached_get_proxy(&state, &headers, &path, None).await
}

async fn get_ledger_pdf(
    State(state): State<AppState>,
    Path(token): Path<String>,
    req: Request,
) -> Response {
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let path = format!("/api/billing/public/ledger/{token}/export-pdf{query}");
    cached_get_proxy(&state, req.headers(), &path, None).await
}

async fn get_invoice_pdf(
    State(state): State<AppState>,
    Path((token, invoice_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/api/billing/public/ledger/{token}/invoice/{invoice_id}.pdf");
    cached_get_proxy(&state, &headers, &path, None).await
}

async fn post_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let token = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("token").and_then(|t| t.as_str()).map(String::from));

    mutation_post_proxy(
        &state,
        &headers,
        "/api/billing/public/kiosk-order",
        body,
        token.as_deref(),
    )
    .await
}

async fn post_pay_confirm(
    State(state): State<AppState>,
    Path(code): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let path = format!("/api/billing/public/pay/{code}/confirm");
    mutation_post_proxy(&state, &headers, &path, body, Some(&code)).await
}

async fn post_track(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    mutation_post_proxy(
        &state,
        &headers,
        "/api/billing/public/track-event",
        body,
        None,
    )
    .await
}

async fn post_razorpay_create_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    mutation_post_proxy(
        &state,
        &headers,
        "/api/billing/public/razorpay/create-order",
        body,
        None,
    )
    .await
}

async fn post_razorpay_verify_payment(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let code = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("link_code").and_then(|c| c.as_str()).map(String::from));

    mutation_post_proxy(
        &state,
        &headers,
        "/api/billing/public/razorpay/verify-payment",
        body,
        code.as_deref(),
    )
    .await
}

fn build_router(state: AppState) -> Router {
    let index_html = state.config.static_dir.join("index.html");
    let serve_spa = ServeDir::new(&state.config.static_dir)
        .fallback(ServeFile::new(index_html));

    let api_routes = Router::new()
        .route("/ledger/:token", get(get_ledger))
        .route("/ledger/:token/export-pdf", get(get_ledger_pdf))
        .route("/ledger/:token/invoice/:invoice_id", get(get_invoice_pdf))
        .route("/items/:token", get(get_items))
        .route("/order", post(post_order))
        .route("/pay/:code", get(get_pay))
        .route("/pay/:code/confirm", post(post_pay_confirm))
        .route("/pay/:code/receipt.pdf", get(get_pay_receipt))
        .route("/razorpay/create-order", post(post_razorpay_create_order))
        .route("/razorpay/verify-payment", post(post_razorpay_verify_payment))
        .route("/track", post(post_track));

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any);

    Router::new()
        .route("/health", get(health_handler))
        .nest("/api/portal", api_routes)
        .fallback_service(serve_spa)
        .layer(SetResponseHeaderLayer::if_not_present(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(CompressionLayer::new())
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "portal_gateway=info,tower_http=info".into()),
        )
        .init();

    let config = Config::from_env();
    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));

    let client = Client::builder()
        .pool_max_idle_per_host(16)
        .timeout(Duration::from_secs(20))
        .build()
        .expect("Failed to build HTTP client");

    let state = AppState {
        cache: PortalCache::new(config.fresh_ttl_secs, config.stale_ttl_secs),
        limiter: RateLimiter::new(config.read_rate_per_min, config.write_rate_per_min),
        config,
        client,
    };

    let app = build_router(state);
    info!("UCA Portal Gateway listening on http://{addr}");

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind portal-gateway port");

    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
            info!("Shutting down portal-gateway gracefully...");
        })
        .await
        .expect("Server error");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    fn test_state(read_rpm: u32, write_rpm: u32) -> AppState {
        AppState {
            config: Config {
                port: 0,
                upstream_api_url: "http://127.0.0.1:59999".to_string(),
                static_dir: std::path::PathBuf::from("nonexistent"),
                read_rate_per_min: read_rpm,
                write_rate_per_min: write_rpm,
                fresh_ttl_secs: 15,
                stale_ttl_secs: 900,
            },
            client: Client::new(),
            cache: PortalCache::new(15, 900),
            limiter: RateLimiter::new(read_rpm, write_rpm),
        }
    }

    #[tokio::test]
    async fn health_endpoint_returns_ok_even_when_upstream_down() {
        let app = build_router(test_state(60, 10));
        let res = app
            .oneshot(HttpRequest::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn rate_limiter_enforces_429_on_burst() {
        let app = build_router(test_state(2, 2));
        for _ in 0..2 {
            let res = app
                .clone()
                .oneshot(
                    HttpRequest::builder()
                        .uri("/api/portal/ledger/demo")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_ne!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        }
        let blocked = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/portal/ledger/demo")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn stale_cache_fallback_serves_when_upstream_unavailable() {
        let state = test_state(60, 10);
        state
            .cache
            .insert(
                "ledger:demo".to_string(),
                CachedPayload {
                    status: 200,
                    content_type: "application/json".to_string(),
                    body: br#"{"customer":{"name":"Demo"}}"#.to_vec(),
                },
            )
            .await;
        // Invalidate only fresh cache to simulate expired fresh TTL while stale remains
        state.cache.invalidate_fresh("ledger:demo").await;

        let app = build_router(state);
        let res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/portal/ledger/demo")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get("X-Portal-Stale").and_then(|v| v.to_str().ok()),
            Some("1")
        );
    }
}
