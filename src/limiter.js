// Minimal in-memory sliding-window rate limiter. Keeps the project
// dependency-free: no redis, no express-rate-rate packages. Suitable for a
// single-process pairing service; for multi-instance deployments put a real
// proxy-level limiter in front instead.
const buckets = new Map();

// Periodic prune so the Map never grows without bound.
setInterval(() => {
  const now = Date.now();
  for (const [key, hits] of buckets) {
    const alive = hits.filter(t => t > now - 3600 * 1000);
    if (alive.length === 0) buckets.delete(key);
    else buckets.set(key, alive);
  }
}, 10 * 60 * 1000).unref();

export function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter(t => t > now - windowMs);
  if (hits.length >= max) {
    const retryAfterMs = windowMs - (now - hits[0]);
    buckets.set(key, hits);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
  }
  hits.push(now);
  buckets.set(key, hits);
  return { ok: true, retryAfterSec: 0 };
}
