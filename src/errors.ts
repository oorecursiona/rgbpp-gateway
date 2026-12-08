/** Error kinds of §9.1. Every error that leaves the API is one of these. */
export type ErrorKind =
  | "bad_request"
  | "unauthorized"
  | "policy_denied"
  | "not_found"
  | "conflict"
  | "insufficient_asset"
  | "insufficient_btc"
  | "insufficient_capacity"
  | "unsupported_asset"
  | "mismatch"
  | "rate_limited"
  | "indexer_syncing"
  | "sponsor_unavailable"
  | "upstream_unavailable"
  | "internal";

const STATUS: Record<ErrorKind, number> = {
  bad_request: 400,
  unauthorized: 401,
  policy_denied: 403,
  not_found: 404,
  conflict: 409,
  insufficient_asset: 409,
  insufficient_btc: 409,
  insufficient_capacity: 409,
  unsupported_asset: 422,
  mismatch: 422,
  rate_limited: 429,
  indexer_syncing: 503,
  sponsor_unavailable: 503,
  upstream_unavailable: 502,
  internal: 500,
};

const RETRYABLE: Partial<Record<ErrorKind, boolean>> = {
  rate_limited: true,
  indexer_syncing: true,
  sponsor_unavailable: true,
  upstream_unavailable: true,
  internal: true,
};

export class GatewayError extends Error {
  readonly kind: ErrorKind;
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfterSecs: number | undefined;

  constructor(kind: ErrorKind, message: string, details?: Record<string, unknown>, retryAfterSecs?: number) {
    super(message);
    this.kind = kind;
    this.details = details;
    this.retryAfterSecs = retryAfterSecs;
  }

  get status(): number {
    return STATUS[this.kind];
  }

  get retryable(): boolean {
    return RETRYABLE[this.kind] ?? false;
  }
}

export const err = (kind: ErrorKind, message: string, details?: Record<string, unknown>) =>
  new GatewayError(kind, message, details);

/**
 * An upstream answered "I don't know" or did not answer. Distinct from a definite
 * negative: callers must never turn this into "absent" (§2.3, §5.6).
 */
export class UpstreamError extends GatewayError {
  readonly upstream: string;
  constructor(upstream: string, message: string, readonly httpStatus?: number) {
    super("upstream_unavailable", `${upstream}: ${message}`, { upstream });
    this.upstream = upstream;
  }
}

/** The upstream definitively says the object does not exist (e.g. HTTP 404). */
export class NotFoundUpstream extends GatewayError {
  constructor(what: string) {
    super("not_found", `${what} not found`);
  }
}
