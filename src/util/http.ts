import { UpstreamError } from "../errors.js";

export interface HttpResult {
  status: number;
  text: string;
}

/**
 * One HTTP request with a hard timeout. Network failures and timeouts become
 * `UpstreamError`, which callers treat as "no answer" — never as "absent".
 */
export async function httpRequest(
  upstream: string,
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs: number },
): Promise<HttpResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs);
  try {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      body: init.body,
      headers: init.headers,
      signal: ctrl.signal,
    });
    return { status: res.status, text: await res.text() };
  } catch (e) {
    const msg = e instanceof Error ? (e.name === "AbortError" ? "timeout" : e.message) : String(e);
    throw new UpstreamError(upstream, msg);
  } finally {
    clearTimeout(timer);
  }
}

export function parseJson<T>(upstream: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(upstream, `invalid JSON: ${text.slice(0, 120)}`);
  }
}

/**
 * A web page where an API answer was expected: usually the base URL points at the
 * wrong kind of service (an explorer UI, Blockbook for Esplora or the reverse).
 */
export function rejectHtml(upstream: string, path: string, text: string, expected: string): void {
  if (/^\s*</.test(text)) {
    throw new UpstreamError(upstream, `${path} returned an HTML page, not the ${expected} API; check btc.source and btc.base_url`);
  }
}

/** Collapse concurrent identical calls into one upstream request (§8). */
export class SingleFlight {
  private inflight = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

/** Small TTL cache. Assembly and submit validation bypass it (§8). */
export class TtlCache {
  private entries = new Map<string, { at: number; value: unknown }>();
  constructor(private readonly maxEntries = 5000) {}

  get<T>(key: string, ttlMs: number): T | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (Date.now() - e.at > ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return e.value as T;
  }

  set(key: string, value: unknown): void {
    if (this.entries.size >= this.maxEntries) {
      const first = this.entries.keys().next().value;
      if (first !== undefined) this.entries.delete(first);
    }
    this.entries.set(key, { at: Date.now(), value });
  }

  delete(prefix: string): void {
    for (const k of this.entries.keys()) if (k.startsWith(prefix)) this.entries.delete(k);
  }
}

/** Global concurrency cap towards one upstream (§8). */
export class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}
