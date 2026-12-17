import type { NextFunction, Request, Response } from "express";

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export function createRateLimiter(maxPerMinute: number) {
  const buckets = new Map<string, Bucket>();
  const refillPerMs = maxPerMinute / 60_000;

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket) {
      bucket = { tokens: maxPerMinute, lastRefill: now };
      buckets.set(key, bucket);
    } else {
      const elapsed = now - bucket.lastRefill;
      bucket.tokens = Math.min(maxPerMinute, bucket.tokens + elapsed * refillPerMs);
      bucket.lastRefill = now;
    }

    if (bucket.tokens < 1) {
      res.setHeader("Retry-After", "10");
      res.status(429).json({
        error: "Rate limit exceeded",
        detail: `Maximum ${maxPerMinute} requests per minute per client.`,
      });
      return;
    }

    bucket.tokens -= 1;
    res.setHeader("X-RateLimit-Limit", String(maxPerMinute));
    res.setHeader("X-RateLimit-Remaining", String(Math.floor(bucket.tokens)));
    next();
  };
}
