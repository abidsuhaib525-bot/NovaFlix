//! In-memory cache for DASH media segments.
//!
//! Ported from the TUI's sidecar. The web case is identical in spirit: CDNs cap
//! how fast a single `.m4s` can be pulled, so segments are fetched once,
//! de-duplicated across concurrent viewers, and served from memory afterwards.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use tokio::sync::Notify;

/// Cached segment: (url, content_type, bytes).
///
/// Bytes is a ref-counted view over the fetched buffer: cloning it into and out
/// of the cache is a pointer bump, and handing it to an HTTP response body needs
/// no copy at all.
type CachedSegment = (String, String, Bytes);

/// Upper bound on cached segments per playback session. Each is capped at
/// [`MAX_SEGMENT_BYTES`]; the process-wide budget below is the real guard,
/// this just keeps one busy session from monopolising it.
pub const MAX_CACHED_SEGMENTS: usize = 10;
/// Reject rather than cache anything larger than this.
pub const MAX_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
/// Total bytes all sessions' segment caches may hold at once. Blitz's free
/// plan gives the whole process 512 MB, so segment caching gets a hard slice of
/// that rather than a per-session promise that multiplies by session count.
pub const GLOBAL_CACHE_BUDGET_BYTES: usize = 128 * 1024 * 1024;
/// Size of each parallel range request when assembling a large segment.
pub const DASH_RANGE_CHUNK_BYTES: usize = 95 * 1024;

// Compile-time guardrails for the memory budgets above.
const _: () = assert!(MAX_CACHED_SEGMENTS <= 12);
const _: () = assert!(GLOBAL_CACHE_BUDGET_BYTES <= 128 * 1024 * 1024);

/// Bytes currently held by every live [`SegmentCache`] in the process.
static GLOBAL_CACHED_BYTES: AtomicUsize = AtomicUsize::new(0);

/// Add `n` bytes to the global tally, refusing if it would cross the budget.
fn try_reserve_global(n: usize) -> bool {
    let mut current = GLOBAL_CACHED_BYTES.load(Ordering::Relaxed);
    loop {
        let Some(next) = current.checked_add(n) else {
            return false;
        };
        if next > GLOBAL_CACHE_BUDGET_BYTES {
            return false;
        }
        match GLOBAL_CACHED_BYTES.compare_exchange_weak(
            current,
            next,
            Ordering::AcqRel,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
}

/// Return `n` bytes to the global tally, saturating at zero.
fn release_global(n: usize) {
    let mut current = GLOBAL_CACHED_BYTES.load(Ordering::Relaxed);
    loop {
        let next = current.saturating_sub(n);
        match GLOBAL_CACHED_BYTES.compare_exchange_weak(
            current,
            next,
            Ordering::AcqRel,
            Ordering::Relaxed,
        ) {
            Ok(_) => return,
            Err(observed) => current = observed,
        }
    }
}

/// Snapshot of the process-wide segment cache usage, for health reporting.
pub fn global_cached_bytes() -> usize {
    GLOBAL_CACHED_BYTES.load(Ordering::Relaxed)
}

#[derive(Default)]
pub struct SegmentCache {
    completed: Mutex<VecDeque<CachedSegment>>,
    /// Segments currently being fetched, so a burst of concurrent requests for
    /// the same segment results in one upstream fetch, not N.
    in_flight: Mutex<HashMap<String, Arc<Notify>>>,
}

impl std::fmt::Debug for SegmentCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let completed = self.completed.lock().map(|c| c.len()).unwrap_or(0);
        let in_flight = self.in_flight.lock().map(|c| c.len()).unwrap_or(0);
        f.debug_struct("SegmentCache")
            .field("completed", &completed)
            .field("in_flight", &in_flight)
            .finish()
    }
}

impl Drop for SegmentCache {
    fn drop(&mut self) {
        if let Ok(lock) = self.completed.lock() {
            let bytes: usize = lock.iter().map(|(_, _, data)| data.len()).sum();
            release_global(bytes);
        }
    }
}

impl SegmentCache {
    pub fn get(&self, url: &str) -> Option<(String, Bytes)> {
        let lock = self.completed.lock().ok()?;
        lock.iter()
            .find(|(u, _, _)| u == url)
            .map(|(_, ct, b)| (ct.clone(), b.clone()))
    }

    /// True if the segment is cached or already being fetched.
    pub fn contains_or_in_flight(&self, url: &str) -> bool {
        if let Ok(lock) = self.completed.lock()
            && lock.iter().any(|(u, _, _)| u == url)
        {
            return true;
        }
        if let Ok(lock) = self.in_flight.lock() {
            return lock.contains_key(url);
        }
        false
    }

    pub fn insert(&self, url: String, content_type: String, data: Bytes) {
        let Ok(mut lock) = self.completed.lock() else {
            return;
        };
        // Never store a duplicate; the first copy wins.
        if lock.iter().any(|(u, _, _)| u == &url) {
            return;
        }
        // Reserve against the process-wide budget before touching the local
        // deque, so a full process cache simply declines to cache this segment
        // (it is still served) instead of evicting other sessions' data.
        let incoming = data.len();
        if incoming == 0 || !try_reserve_global(incoming) {
            return;
        }
        while lock.len() >= MAX_CACHED_SEGMENTS {
            if let Some((_, _, evicted)) = lock.pop_front() {
                release_global(evicted.len());
            }
        }
        lock.push_back((url, content_type, data));
    }

    /// Number of segments currently cached by this session.
    pub fn len(&self) -> usize {
        self.completed.lock().map(|c| c.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Claim the right to fetch `url`.
    ///
    /// Returns [`FetchClaim::Owner`] to whichever caller won the race — it
    /// must perform the fetch, insert the result, and drop its
    /// [`InFlightGuard`]. Everyone else gets [`FetchClaim::Waiter`] and should
    /// await the notifier, then re-check [`SegmentCache::get`].
    pub fn begin_fetch(&self, url: &str) -> Option<FetchClaim> {
        let mut lock = self.in_flight.lock().ok()?;
        if let Some(existing) = lock.get(url) {
            return Some(FetchClaim::Waiter(Arc::clone(existing)));
        }
        let notify = Arc::new(Notify::new());
        lock.insert(url.to_string(), Arc::clone(&notify));
        Some(FetchClaim::Owner(notify))
    }

    /// Wait on a `notify` handed out by a *previous* `begin_fetch` call.
    pub fn notifier_for(&self, url: &str) -> Option<Arc<Notify>> {
        self.in_flight.lock().ok()?.get(url).map(Arc::clone)
    }

    pub fn end_fetch(&self, url: &str, notify: &Notify) {
        if let Ok(mut lock) = self.in_flight.lock() {
            lock.remove(url);
        }
        notify.notify_waiters();
    }
}

/// Outcome of trying to claim a segment fetch.
#[derive(Debug)]
pub enum FetchClaim {
    /// This caller won the race and must do the upstream fetch.
    Owner(Arc<Notify>),
    /// Another caller is already fetching; wait on this, then re-check cache.
    Waiter(Arc<Notify>),
}

/// RAII helper that clears the in-flight entry even if the fetch task panics or
/// is cancelled mid-flight. Without it, a cancelled fetch would poison the URL
/// forever and every later request would wait on a `Notify` nobody fires.
pub struct InFlightGuard {
    cache: Arc<SegmentCache>,
    url: String,
    notify: Arc<Notify>,
}

impl InFlightGuard {
    pub fn new(cache: Arc<SegmentCache>, url: String, notify: Arc<Notify>) -> Self {
        Self { cache, url, notify }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.cache.end_fetch(&self.url, &self.notify);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Serialises the tests in this module that assert on the process-wide
    /// tally, so their deltas are not disturbed by each other.
    static GLOBAL_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn global_guard() -> std::sync::MutexGuard<'static, ()> {
        GLOBAL_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn bytes(n: usize) -> Bytes {
        Bytes::from(vec![7u8; n])
    }

    #[test]
    fn insert_and_get_round_trips() {
        let _guard = global_guard();
        let cache = SegmentCache::default();
        cache.insert("u1".into(), "video/iso.segment".into(), bytes(10));
        let (ct, data) = cache.get("u1").expect("cached");
        assert_eq!(ct, "video/iso.segment");
        assert_eq!(data.len(), 10);
        assert!(cache.get("missing").is_none());
    }

    #[test]
    fn insert_does_not_duplicate() {
        let _guard = global_guard();
        let cache = SegmentCache::default();
        cache.insert("u1".into(), "a".into(), bytes(1));
        cache.insert("u1".into(), "b".into(), bytes(2));
        let (ct, _) = cache.get("u1").unwrap();
        assert_eq!(ct, "a", "first insert wins");
    }

    #[test]
    fn evicts_oldest_past_capacity() {
        let _guard = global_guard();
        let cache = SegmentCache::default();
        for i in 0..(MAX_CACHED_SEGMENTS + 5) {
            cache.insert(format!("u{i}"), "ct".into(), bytes(1));
        }
        assert_eq!(cache.completed.lock().unwrap().len(), MAX_CACHED_SEGMENTS);
        // Oldest entries were dropped.
        assert!(cache.get("u0").is_none());
        assert!(
            cache
                .get(&format!("u{}", MAX_CACHED_SEGMENTS + 4))
                .is_some()
        );
    }

    /// Other tests in this binary touch the process-wide tally concurrently,
    /// so delta assertions leave room for a few small in-flight caches.
    const CONCURRENT_NOISE_BYTES: usize = 2 * 1024 * 1024;

    #[test]
    fn global_budget_refuses_oversized_reservations() {
        assert!(!try_reserve_global(GLOBAL_CACHE_BUDGET_BYTES + 1));
        assert!(!try_reserve_global(usize::MAX));
    }

    #[test]
    fn global_budget_is_shared_across_sessions() {
        let _guard = global_guard();
        let before = global_cached_bytes();
        let a = SegmentCache::default();
        let b = SegmentCache::default();
        // 8 MB from each of two separate sessions must land in one tally.
        let chunk = GLOBAL_CACHE_BUDGET_BYTES / 16;
        a.insert("a".into(), "ct".into(), Bytes::from(vec![1u8; chunk]));
        b.insert("b".into(), "ct".into(), Bytes::from(vec![2u8; chunk]));
        assert!(a.len() == 1 && b.len() == 1);
        assert!(
            global_cached_bytes() >= before + 2 * chunk - CONCURRENT_NOISE_BYTES,
            "both sessions must count against the shared budget"
        );
        drop(a);
        drop(b);
    }

    #[test]
    fn drop_returns_bytes_to_the_global_budget() {
        let _guard = global_guard();
        let before = global_cached_bytes();
        let chunk = GLOBAL_CACHE_BUDGET_BYTES / 8;
        {
            let cache = SegmentCache::default();
            cache.insert("u".into(), "ct".into(), Bytes::from(vec![3u8; chunk]));
            assert!(global_cached_bytes() >= before + chunk - CONCURRENT_NOISE_BYTES);
        }
        assert!(
            global_cached_bytes() <= before + CONCURRENT_NOISE_BYTES,
            "dropping a session must release its whole cache to the shared budget"
        );
    }

    #[test]
    fn eviction_returns_bytes_to_the_global_budget() {
        let _guard = global_guard();
        let before = global_cached_bytes();
        let chunk = 256 * 1024;
        let cache = SegmentCache::default();
        for i in 0..(MAX_CACHED_SEGMENTS + 3) {
            cache.insert(format!("u{i}"), "ct".into(), Bytes::from(vec![4u8; chunk]));
        }
        assert_eq!(cache.len(), MAX_CACHED_SEGMENTS);
        // Evicted entries give their bytes back: only a full cache's worth is
        // held, not every insert.
        let held = global_cached_bytes().saturating_sub(before);
        assert!(
            held <= MAX_CACHED_SEGMENTS * chunk + CONCURRENT_NOISE_BYTES,
            "evicted segments leaked into the global tally (held {held})"
        );
    }

    #[tokio::test]
    async fn only_one_fetcher_wins_the_same_url() {
        let cache = Arc::new(SegmentCache::default());
        let first = cache.begin_fetch("seg").expect("first caller gets a claim");
        assert!(
            matches!(first, FetchClaim::Owner(_)),
            "first caller must win the fetch"
        );

        let second = cache
            .begin_fetch("seg")
            .expect("second caller gets a claim");
        assert!(
            matches!(second, FetchClaim::Waiter(_)),
            "second caller must wait, not fetch"
        );
        assert!(cache.contains_or_in_flight("seg"));

        if let FetchClaim::Owner(notify) = first {
            cache.end_fetch("seg", &notify);
        }
        assert!(!cache.contains_or_in_flight("seg"));
        // Once the owner finishes, a new caller can win again.
        assert!(matches!(
            cache.begin_fetch("seg"),
            Some(FetchClaim::Owner(_))
        ));
    }

    #[tokio::test]
    async fn waiter_is_woken_when_owner_finishes() {
        let cache = Arc::new(SegmentCache::default());
        let claim = cache.begin_fetch("seg").unwrap();
        let FetchClaim::Owner(notify) = claim else {
            panic!("expected owner")
        };

        let waiter_cache = Arc::clone(&cache);
        let waiter = tokio::spawn(async move {
            let waiter_notify = waiter_cache.notifier_for("seg").expect("notifier present");
            waiter_notify.notified().await;
            true
        });

        // Small delay so the waiter task is actually parked on `notified`.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        cache.end_fetch("seg", &notify);

        assert!(waiter.await.unwrap(), "waiter must be woken");
    }

    #[tokio::test]
    async fn guard_clears_in_flight_on_drop() {
        let cache = Arc::new(SegmentCache::default());
        let FetchClaim::Owner(notify) = cache.begin_fetch("seg").unwrap() else {
            panic!("expected owner")
        };
        {
            let _guard = InFlightGuard::new(Arc::clone(&cache), "seg".into(), notify);
            assert!(cache.contains_or_in_flight("seg"));
        }
        // Dropped -> entry cleared, so the URL is fetchable again.
        assert!(!cache.contains_or_in_flight("seg"));
        assert!(matches!(
            cache.begin_fetch("seg"),
            Some(FetchClaim::Owner(_))
        ));
    }
}
