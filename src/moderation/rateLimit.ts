export interface TokenBucketOptions {
  /** Maximum burst size (tokens). Default: 5 */
  capacity?: number;
  /** Time window in ms to refill `capacity` tokens. Default: 3000ms (5 msgs / 3s) */
  refillWindowMs?: number;
  /** Injectable clock for deterministic unit tests */
  nowFn?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
}

interface BucketState {
  tokens: number;
  lastRefillAt: number;
}

/**
 * Per-key in-memory Token Bucket rate limiter.
 * Call `remove(key)` on socket disconnect so memory never leaks.
 */
export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: TokenBucketOptions = {}) {
    this.capacity = options.capacity ?? 5;
    const refillWindowMs = options.refillWindowMs ?? 3_000;
    this.refillRatePerMs = this.capacity / refillWindowMs;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  consume(key: string, cost = 1): RateLimitDecision {
    const now = this.nowFn();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      const refilled = elapsed * this.refillRatePerMs;
      bucket.tokens = Math.min(this.capacity, bucket.tokens + refilled);
      bucket.lastRefillAt = now;
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, retryAfterMs: 0 };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterMs = Math.ceil(deficit / this.refillRatePerMs);
    return { allowed: false, retryAfterMs };
  }

  remove(key: string): void {
    this.buckets.delete(key);
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Caps concurrent WebSocket connections per salted IP hash.
 * Always stores only hashed IP keys — never raw IPs.
 */
export class IpConnectionLimiter {
  private readonly maxPerIp: number;
  private readonly counts = new Map<string, number>();

  constructor(maxPerIp = 5) {
    this.maxPerIp = maxPerIp;
  }

  tryAcquire(ipHash: string): boolean {
    const current = this.counts.get(ipHash) ?? 0;
    if (current >= this.maxPerIp) {
      return false;
    }
    this.counts.set(ipHash, current + 1);
    return true;
  }

  release(ipHash: string): void {
    const current = this.counts.get(ipHash);
    if (!current) return;
    if (current <= 1) {
      this.counts.delete(ipHash);
    } else {
      this.counts.set(ipHash, current - 1);
    }
  }

  getCount(ipHash: string): number {
    return this.counts.get(ipHash) ?? 0;
  }

  get trackedIps(): number {
    return this.counts.size;
  }
}
