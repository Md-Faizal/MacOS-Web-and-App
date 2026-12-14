use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

#[derive(Clone)]
struct WindowBucket {
    count: u32,
    window_start: Instant,
}

/// Lightweight per-IP sliding-window rate limiter with separate read/write tiers.
#[derive(Clone)]
pub struct RateLimiter {
    buckets: Arc<Mutex<HashMap<String, WindowBucket>>>,
    read_rpm: u32,
    write_rpm: u32,
}

impl RateLimiter {
    pub fn new(read_rpm: u32, write_rpm: u32) -> Self {
        Self {
            buckets: Arc::new(Mutex::new(HashMap::with_capacity(512))),
            read_rpm,
            write_rpm,
        }
    }

    pub async fn check(&self, ip: &str, is_mutation: bool) -> Result<(), u64> {
        let limit = if is_mutation { self.write_rpm } else { self.read_rpm };
        let tier = if is_mutation { "w" } else { "r" };
        let key = format!("{tier}:{ip}");
        let now = Instant::now();
        let window = Duration::from_secs(60);

        let mut map = self.buckets.lock().await;
        // Opportunistic cleanup to keep memory bounded under high-cardinality scans
        if map.len() > 10_000 {
            map.retain(|_, b| now.duration_since(b.window_start) < window);
        }

        let entry = map.entry(key).or_insert(WindowBucket {
            count: 0,
            window_start: now,
        });

        let elapsed = now.duration_since(entry.window_start);
        if elapsed >= window {
            entry.count = 0;
            entry.window_start = now;
        }

        if entry.count >= limit {
            let retry_after = window.saturating_sub(elapsed).as_secs().max(1);
            return Err(retry_after);
        }

        entry.count += 1;
        Ok(())
    }
}
