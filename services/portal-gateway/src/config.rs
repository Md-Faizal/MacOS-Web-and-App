use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub upstream_api_url: String,
    pub static_dir: PathBuf,
    pub read_rate_per_min: u32,
    pub write_rate_per_min: u32,
    pub fresh_ttl_secs: u64,
    pub stale_ttl_secs: u64,
}

impl Config {
    pub fn from_env() -> Self {
        let port = env::var("PORTAL_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3005);

        let upstream_api_url = env::var("UPSTREAM_API_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:3001".to_string())
            .trim_end_matches('/')
            .to_string();

        let static_dir = env::var("PORTAL_STATIC_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("apps/customer-portal/dist"));

        let read_rate_per_min = env::var("PORTAL_READ_RPM")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(90);

        let write_rate_per_min = env::var("PORTAL_WRITE_RPM")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(15);

        Self {
            port,
            upstream_api_url,
            static_dir,
            read_rate_per_min,
            write_rate_per_min,
            fresh_ttl_secs: 15,
            stale_ttl_secs: 900, // 15 minutes stale-while-error fallback
        }
    }
}
