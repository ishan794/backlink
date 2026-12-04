/**
 * A platform call that did not succeed. `retryable` marks transient failures
 * (network, rate limit, 5xx) the worker may try again; `authInvalid` marks a
 * revoked or expired connection the admin has to reconnect.
 */
export class PlatformError extends Error {
  constructor(message: string, public readonly retryable = false, public readonly authInvalid = false,
    public readonly diagnostic: Record<string, unknown> | null = null) {
    super(message);
    this.name = "PlatformError";
  }
}

/** Network failure or an HTTP status without a platform error body. */
export function transportError(platform: string, err: any): PlatformError {
  const status = err?.response?.status;
  if (!status) return new PlatformError(`${platform} could not be reached: ${err?.message || "network error"}`, true);
  return new PlatformError(`${platform} returned HTTP ${status}.`, status === 429 || status >= 500, status === 401);
}

// Failures raised before any byte reached the platform: always safe to retry.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

/**
 * For a call that CREATES a post: no response (timeout, reset) is ambiguous —
 * the platform may have published it. Such a failure is never retried
 * automatically, so a post can not be duplicated by the worker.
 */
export function publishError(platform: string, err: any, parse: (err: any) => PlatformError): PlatformError {
  if (err?.response) return parse(err);
  if (NOT_SENT.has(err?.code)) return new PlatformError(`${platform} could not be reached: ${err?.message || err.code}`, true);
  return new PlatformError(`${platform} did not answer (${err?.code || err?.message || "no response"}). `
    + `The post may or may not have been published — check the ${platform} account before retrying.`);
}
