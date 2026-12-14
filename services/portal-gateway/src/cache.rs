use moka::future::Cache;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct CachedPayload {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

/// Two-tier Moka cache:
/// - `fresh`: short-lived (10-30s) response cache to shield Node.js from burst reads.
/// - `stale`: longer-lived (15m) fallback cache served with `X-Portal-Stale: 1`
///   if the MacOS Node.js backend is temporarily restarting or overloaded.
#[derive(Clone)]
pub struct PortalCache {
    fresh: Cache<String, CachedPayload>,
    stale: Cache<String, CachedPayload>,
}

impl PortalCache {
    pub fn new(fresh_ttl_secs: u64, stale_ttl_secs: u64) -> Self {
        let fresh = Cache::builder()
            .max_capacity(2_000)
            .time_to_live(Duration::from_secs(fresh_ttl_secs))
            .build();

        let stale = Cache::builder()
            .max_capacity(2_000)
            .time_to_live(Duration::from_secs(stale_ttl_secs))
            .build();

        Self { fresh, stale }
    }

    pub async fn get_fresh(&self, key: &str) -> Option<CachedPayload> {
        self.fresh.get(key).await
    }

    pub async fn get_stale(&self, key: &str) -> Option<CachedPayload> {
        self.stale.get(key).await
    }

    #[cfg(test)]
    pub async fn invalidate_fresh(&self, key: &str) {
        self.fresh.invalidate(key).await;
    }

    pub async fn insert(&self, key: String, payload: CachedPayload) {
        self.fresh.insert(key.clone(), payload.clone()).await;
        self.stale.insert(key, payload).await;
    }

    pub async fn invalidate_prefix(&self, token_or_code: &str) {
        if token_or_code.is_empty() {
            return;
        }
        let needle = token_or_code.to_string();
        let keys_fresh: Vec<String> = self
            .fresh
            .iter()
            .filter_map(|(k, _)| if k.contains(&needle) { Some(k.to_string()) } else { None })
            .collect();
        for k in keys_fresh {
            self.fresh.invalidate(&k).await;
        }

        let keys_stale: Vec<String> = self
            .stale
            .iter()
            .filter_map(|(k, _)| if k.contains(&needle) { Some(k.to_string()) } else { None })
            .collect();
        for k in keys_stale {
            self.stale.invalidate(&k).await;
        }
    }
}
