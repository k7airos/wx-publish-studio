import type { Context, MiddlewareHandler } from "hono";

export interface RateLimitOptions {
  windowMs: number;
  maxPerKey: number;
  maxGlobal: number;
  maxKeys?: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

let globalDisabled = false;
const activeLimiters = new Set<SlidingWindowRateLimiter>();

export function setAuthRateLimitDisabled(disabled: boolean) {
  globalDisabled = disabled;
}

export function isAuthRateLimitDisabled() {
  return globalDisabled || process.env.PUBLISHING_DISABLE_RATE_LIMIT === "1";
}

export function resetAuthRateLimits() {
  for (const limiter of activeLimiters) limiter.reset();
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private globalHits: number[] = [];
  private readonly maxKeys: number;

  constructor(private readonly options: RateLimitOptions) {
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  private prune(hits: number[], cutoff: number): number[] {
    let index = 0;
    while (index < hits.length && hits[index]! <= cutoff) index++;
    return index === 0 ? hits : hits.slice(index);
  }

  private sweep(cutoff: number) {
    for (const [key, hits] of this.buckets) {
      const fresh = this.prune(hits, cutoff);
      if (fresh.length === 0) this.buckets.delete(key);
      else this.buckets.set(key, fresh);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  check(key: string, now = Date.now()): RateLimitDecision {
    const cutoff = now - this.options.windowMs;
    this.globalHits = this.prune(this.globalHits, cutoff);
    const existing = this.buckets.get(key);
    const bucket = existing ? this.prune(existing, cutoff) : [];

    if (bucket.length >= this.options.maxPerKey) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket[0]! + this.options.windowMs - now) / 1000));
      this.buckets.set(key, bucket);
      return { allowed: false, retryAfterSeconds };
    }
    if (this.globalHits.length >= this.options.maxGlobal) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this.globalHits[0]! + this.options.windowMs - now) / 1000));
      if (bucket.length > 0) this.buckets.set(key, bucket);
      return { allowed: false, retryAfterSeconds };
    }

    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) this.sweep(cutoff);
    bucket.push(now);
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    this.globalHits.push(now);
    return { allowed: true };
  }

  reset() {
    this.buckets.clear();
    this.globalHits = [];
  }
}

export function clientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "direct";
}

export function rateLimitMiddleware(limiter: SlidingWindowRateLimiter, options: { disabled?: boolean; now?: () => number } = {}): MiddlewareHandler {
  activeLimiters.add(limiter);
  return async (c, next) => {
    if (options.disabled || isAuthRateLimitDisabled()) {
      await next();
      return;
    }
    const decision = limiter.check(clientIp(c), options.now ? options.now() : Date.now());
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({ error: "rate_limited" }, 429);
    }
    await next();
  };
}
