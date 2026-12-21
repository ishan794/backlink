import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import ipaddr from "ipaddr.js";
import { CONFIG } from "../../config/env.js";
import { execute } from "../../db/database.js";

/** A request the caller can fix (bad input, wrong state). */
export class BacklinkError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "BacklinkError";
  }
}

// ---------------------------------------------------------------------------
// Sealing: AES-256-GCM under a key derived only from BACKLINK_CREDENTIAL_KEY.
// Same format as secret-box.ts ("v1:" + base64(iv|tag|ciphertext)), separate
// purpose label so a social token key can never open a site password.
// ---------------------------------------------------------------------------
const LABEL = "tenderhub/backlink-credentials/v1";

function key(): Buffer {
  const material = CONFIG.BACKLINK_CREDENTIAL_KEY;
  if (!material || material.length < 32) {
    throw new BacklinkError("Backlink credential key is not configured (BACKLINK_CREDENTIAL_KEY, 32+ characters).", 503);
  }
  return createHmac("sha256", material).update(LABEL).digest();
}

export function sealSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return "v1:" + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function openSecret(sealed: string): string {
  if (!sealed.startsWith("v1:")) throw new BacklinkError("Unrecognised sealed credential format.", 500);
  const raw = Buffer.from(sealed.slice(3), "base64");
  if (raw.length < 29) throw new BacklinkError("Sealed credential is truncated.", 500);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof BacklinkError) throw error;
    throw new BacklinkError("Stored credential cannot be decrypted with the current key. Re-enter it.", 409);
  }
}

/** "jo…@tenderhub.lk": enough to recognise an account, never the secret. */
export function emailHint(value: string): string {
  const [user, domain] = value.split("@");
  if (!domain) return value.length > 4 ? `${value.slice(0, 2)}…` : "…";
  return `${user.slice(0, 2)}…@${domain}`;
}

/** Remove anything that looks like a credential before text is stored or logged. */
export function redact(text: string, secrets: string[] = []): string {
  let out = String(text || "");
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join("[redacted]");
  return out
    .replace(/(password|passwd|pwd|token|api[_-]?key|secret|authorization)(["'\s:=]+)[^\s"'&,}]+/gi, "$1$2[redacted]")
    .slice(0, 1000);
}

export async function logActivity(entity: string, entityId: string | number, action: string, actor: string, payload: Record<string, unknown> = {}) {
  await execute(
    "INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
    [entity, String(entityId), action, actor || "SYSTEM", JSON.stringify(payload)],
  );
}

export const sqlNow = () => new Date().toISOString().slice(0, 19).replace("T", " ");
export const sqlTime = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
export const fromSql = (v: string | null | undefined) => (v ? Date.parse(v.replace(" ", "T") + (v.includes("Z") ? "" : "Z")) : NaN);

export function domainOf(url: string): string {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    throw new BacklinkError(`Invalid URL: ${url}`);
  }
}

export function normalizeUrl(url: string): string {
  const value = String(url || "").trim();
  if (!value) return "";
  const shown = value.slice(0, 80);
  if (value.length > 2000) throw new BacklinkError("The web address is too long (2000 characters at most).");
  // "ftp://host" or "javascript:..." must not be turned into "https://ftp://host".
  if ((/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^https?:\/\//i.test(value)) || /^(?:javascript|data|file|mailto|tel|blob|about|vbscript):/i.test(value)) {
    throw new BacklinkError(`Only http(s) web addresses are allowed: ${shown}`);
  }
  let parsed: URL;
  try { parsed = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`); }
  catch { throw new BacklinkError(`Enter a valid web address, for example https://example.lk (got: ${shown}).`); }
  if (!/^https?:$/.test(parsed.protocol)) throw new BacklinkError(`Only http(s) web addresses are allowed: ${shown}`);
  if (parsed.username || parsed.password) throw new BacklinkError("A web address must not contain a user name or password.");
  return parsed.toString();
}

/**
 * A website the engine may visit must be a public host: never this server,
 * a private network address or a single-label intranet name. Local fixtures
 * are allowed only by the automated test suite (NODE_ENV=test).
 */
export function assertPublicSiteUrl(url: string): string {
  if (!url) return url;
  const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Only the automated test suite may use loopback fixtures and short fixture names.
  const testing = process.env.NODE_ENV === "test";
  const refuse = () => { throw new BacklinkError(`${host} is not a public website address.`); };
  if (ipaddr.isValid(host)) {
    const range = ipaddr.process(host).range();
    if (range !== "unicast" && !(testing && range === "loopback")) refuse();
    return url;
  }
  if (testing && /^[a-z0-9-]+$/.test(host)) return url;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) refuse();
  if (!testing && /\.(?:local|internal|localhost|lan|home|corp|onion|arpa|invalid|test|example)$/.test(host)) refuse();
  return url;
}

export const isTestMode = () => CONFIG.BACKLINK_MODE !== "live";

/**
 * Free plans only: true when a site's recorded cost shows no free option at all
 * (e.g. "Paid", "Paid submissions only", "Likely Paid ..."). Such sites never get posters.
 */
export function isPaidOnly(cost: string | null | undefined): boolean {
  const v = String(cost || "").toLowerCase();
  if (!v.trim()) return false;
  // A free account or an existing-listing claim is not a free new backlink.
  if (/^paid\b.*(?:excluded|free plans only)|\bonly paid\b/.test(v) || /free basic \(no link\).*website link\s*=\s*paid/.test(v)
    || /new listing.*(?:usd|\$|lkr).*existing claims free/.test(v)
    || /^paid(?: membership)?;.*free to pitch/.test(v)) return true;
  if (/\bfree\b|lkr\s?0\b|\$\s?0\b|no fee/.test(v)) return false;
  return /\bpaid\b|\bfee\b|usd|\$|lkr|pricing|price|membership|checkout/.test(v);
}
