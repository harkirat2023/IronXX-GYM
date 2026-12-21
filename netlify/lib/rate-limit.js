'use strict';

/**
 * Small per-instance fixed-window rate limiter used as defence-in-depth on
 * public and owner-only functions. Netlify may run multiple function
 * instances, so this is not a global quota; critical writes also rely on
 * Firestore transactions and idempotency keys.
 */
function createRateLimiter({ windowMs, max, now = () => Date.now(), maxKeys = 5000 } = {}) {
  const windowLength = Number(windowMs) > 0 ? Number(windowMs) : 60000;
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : 30;
  const buckets = new Map();

  function prune(current) {
    if (buckets.size < maxKeys) return;
    for (const [key, bucket] of buckets) {
      if (!bucket || current < bucket.start || current - bucket.start >= windowLength) buckets.delete(key);
    }
  }

  function check(key) {
    const current = Number(now());
    const normalizedKey = String(key == null ? '' : key);
    let bucket = buckets.get(normalizedKey);
    if (!bucket || current < bucket.start || current - bucket.start >= windowLength) {
      prune(current);
      bucket = { start: current, count: 0 };
      buckets.set(normalizedKey, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((windowLength - (current - bucket.start)) / 1000)),
      };
    }
    return { allowed: true, remaining: limit - bucket.count, retryAfterSec: 0 };
  }

  return { check, reset: () => buckets.clear() };
}

module.exports = { createRateLimiter };
