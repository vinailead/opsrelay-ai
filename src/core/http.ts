import { logger } from "./logger.js";

export type CircuitState = "closed" | "open" | "half_open";

export interface ProviderHealth {
  provider: string;
  state: CircuitState;
  consecutiveFailures: number;
  totalRequests: number;
  totalFailures: number;
  cacheHits: number;
  avgLatencyMs: number;
  lastError?: string;
  lastCheckedAt?: string;
}

interface CircuitBucket {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number;
  totalRequests: number;
  totalFailures: number;
  cacheHits: number;
  totalLatencyMs: number;
  lastError?: string;
  lastCheckedAt?: string;
}

interface CacheItem<T> {
  expiresAt: number;
  value: T;
}

export interface ResilientRequestOptions {
  provider: string;
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  cacheTtlMs?: number;
  cacheKey?: string;
}

export interface ResilientResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  latencyMs: number;
  cached: boolean;
  attempts: number;
}

export type FetchLike = typeof fetch;

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 30_000;

export class ResilientHttpClient {
  private readonly circuits = new Map<string, CircuitBucket>();
  private readonly cache = new Map<string, CacheItem<unknown>>();
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options?: { defaultTimeoutMs?: number; fetchImpl?: FetchLike }) {
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 8000;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  registerProvider(provider: string): void {
    if (!this.circuits.has(provider)) {
      this.circuits.set(provider, {
        state: "closed",
        consecutiveFailures: 0,
        openedAt: 0,
        totalRequests: 0,
        totalFailures: 0,
        cacheHits: 0,
        totalLatencyMs: 0,
      });
    }
  }

  private getBucket(provider: string): CircuitBucket {
    this.registerProvider(provider);
    return this.circuits.get(provider)!;
  }

  getHealthSnapshot(): ProviderHealth[] {
    const now = Date.now();
    return Array.from(this.circuits.entries()).map(([provider, b]) => {
      let state = b.state;
      if (state === "open" && now - b.openedAt >= COOLDOWN_MS) {
        state = "half_open";
      }
      return {
        provider,
        state,
        consecutiveFailures: b.consecutiveFailures,
        totalRequests: b.totalRequests,
        totalFailures: b.totalFailures,
        cacheHits: b.cacheHits,
        avgLatencyMs:
          b.totalRequests > 0 ? Math.round(b.totalLatencyMs / b.totalRequests) : 0,
        lastError: b.lastError,
        lastCheckedAt: b.lastCheckedAt,
      };
    });
  }

  resetCircuit(provider: string): void {
    const bucket = this.getBucket(provider);
    bucket.state = "closed";
    bucket.consecutiveFailures = 0;
    bucket.openedAt = 0;
  }

  async requestJson<T>(opts: ResilientRequestOptions): Promise<ResilientResponse<T>> {
    const bucket = this.getBucket(opts.provider);
    const method = opts.method ?? "GET";
    const cacheKey =
      opts.cacheTtlMs && opts.cacheTtlMs > 0
        ? opts.cacheKey ?? `${method}:${opts.url}:${opts.body ?? ""}`
        : undefined;

    if (cacheKey) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        bucket.cacheHits += 1;
        return {
          ok: true,
          status: 200,
          data: hit.value as T,
          latencyMs: 0,
          cached: true,
          attempts: 0,
        };
      }
    }

    // Circuit breaker check
    if (bucket.state === "open") {
      if (Date.now() - bucket.openedAt < COOLDOWN_MS) {
        const err = `Circuit breaker OPEN for provider "${opts.provider}". Skipping upstream call.`;
        logger.warn(err, { provider: opts.provider, url: opts.url });
        return {
          ok: false,
          status: 503,
          error: err,
          latencyMs: 0,
          cached: false,
          attempts: 0,
        };
      }
      bucket.state = "half_open";
    }

    const maxRetries = opts.maxRetries ?? 2;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const start = Date.now();
    let lastStatus = 0;
    let lastError = "Unknown network error";

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await this.fetchImpl(opts.url, {
          method,
          headers: {
            Accept: "application/json",
            "User-Agent": "OpsRelay-AI/1.0 (+https://opsrelay.local)",
            ...opts.headers,
          },
          body: opts.body,
          signal: controller.signal,
        });
        clearTimeout(timer);
        lastStatus = res.status;

        if (res.ok) {
          const text = await res.text();
          const parsed = (text ? JSON.parse(text) : {}) as T;
          const latencyMs = Date.now() - start;

          bucket.state = "closed";
          bucket.consecutiveFailures = 0;
          bucket.totalRequests += 1;
          bucket.totalLatencyMs += latencyMs;
          bucket.lastCheckedAt = new Date().toISOString();
          bucket.lastError = undefined;

          if (cacheKey && opts.cacheTtlMs) {
            this.cache.set(cacheKey, {
              value: parsed,
              expiresAt: Date.now() + opts.cacheTtlMs,
            });
          }

          return {
            ok: true,
            status: res.status,
            data: parsed,
            latencyMs,
            cached: false,
            attempts: attempt,
          };
        }

        // Non-2xx status
        const errText = (await res.text()).slice(0, 300);
        lastError = `HTTP ${res.status}: ${errText || res.statusText}`;

        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempt > maxRetries) {
          // 404/400 are valid upstream responses, do not trip circuit breaker
          const latencyMs = Date.now() - start;
          bucket.totalRequests += 1;
          bucket.totalLatencyMs += latencyMs;
          bucket.lastCheckedAt = new Date().toISOString();
          if (retryable) {
            this.recordFailure(bucket, lastError);
          }
          return {
            ok: false,
            status: res.status,
            error: lastError,
            latencyMs,
            cached: false,
            attempts: attempt,
          };
        }

        const retryAfterHeader = res.headers.get("retry-after");
        const retryAfterMs = retryAfterHeader
          ? Math.min(Number.parseInt(retryAfterHeader, 10) * 1000 || 0, 5000)
          : 0;
        const backoffMs =
          retryAfterMs > 0
            ? retryAfterMs
            : Math.min(250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 120), 4000);
        await new Promise((r) => setTimeout(r, backoffMs));
      } catch (err) {
        clearTimeout(timer);
        lastError =
          err instanceof Error
            ? err.name === "AbortError"
              ? `Request timed out after ${timeoutMs}ms`
              : err.message
            : String(err);

        if (attempt > maxRetries) {
          const latencyMs = Date.now() - start;
          bucket.totalRequests += 1;
          bucket.totalLatencyMs += latencyMs;
          bucket.lastCheckedAt = new Date().toISOString();
          this.recordFailure(bucket, lastError);
          return {
            ok: false,
            status: lastStatus || 504,
            error: lastError,
            latencyMs,
            cached: false,
            attempts: attempt,
          };
        }

        const backoffMs = Math.min(250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 120), 3000);
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }

    return {
      ok: false,
      status: lastStatus || 500,
      error: lastError,
      latencyMs: Date.now() - start,
      cached: false,
      attempts: maxRetries + 1,
    };
  }

  private recordFailure(bucket: CircuitBucket, error: string): void {
    bucket.totalFailures += 1;
    bucket.consecutiveFailures += 1;
    bucket.lastError = error;
    if (bucket.consecutiveFailures >= FAILURE_THRESHOLD) {
      bucket.state = "open";
      bucket.openedAt = Date.now();
    }
  }
}
