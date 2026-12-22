import { CONFIG } from "../../config/env.js";
import { queryOne, execute } from "../../db/database.js";
import { BacklinkError, emailHint, logActivity, openSecret, sealSecret } from "./common.js";

export interface SiteSecret {
  username: string;
  password?: string;
  /** Optional official API token (dev.to api-key, Hashnode PAT). */
  api_token?: string;
  /** Extra non-secret identifiers some APIs need (e.g. Hashnode publication id). */
  extra?: Record<string, string>;
}

/** A mailbox address can fill a missing email, never a site's password. */
export function registrationEmail(secret: SiteSecret | null): string {
  if (!secret) return "";
  return secret.extra?.email?.trim() || (secret.username.includes("@") ? secret.username : CONFIG.BACKLINK_REGISTRATION_EMAIL);
}

const SHARED_LABEL = "shared";

/**
 * Write-only credential vault. Nothing here ever returns a password to the
 * API layer; `resolve` is for the in-process login/publish step only.
 */
export class BacklinkCredentials {
  /** The one authorised identity that sites may opt into. Never assumed valid. */
  static async setShared(secret: SiteSecret, actor: string) {
    validate(secret);
    const cipher = sealSecret(JSON.stringify(secret));
    const existing = await queryOne<{ id: number }>("SELECT id FROM backlink_credentials WHERE site_id IS NULL AND label = ?", [SHARED_LABEL]);
    if (existing) {
      await execute("UPDATE backlink_credentials SET secret_cipher = ?, username_hint = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [cipher, emailHint(secret.username), actor, existing.id]);
    } else {
      await execute("INSERT INTO backlink_credentials (site_id, label, username_hint, secret_cipher, updated_by) VALUES (NULL, ?, ?, ?, ?)",
        [SHARED_LABEL, emailHint(secret.username), cipher, actor]);
    }
    // A changed shared identity invalidates every login result that used it.
    await execute(`UPDATE backlink_sites SET login_status = 'untested' WHERE id IN (SELECT site_id FROM backlink_credentials WHERE use_shared = 1)`);
    await logActivity("backlink_credentials", "shared", "SHARED_IDENTITY_SET", actor, { username: emailHint(secret.username) });
    return this.sharedStatus();
  }

  static async sharedStatus() {
    const row = await queryOne<any>("SELECT username_hint, updated_at, updated_by FROM backlink_credentials WHERE site_id IS NULL AND label = ?", [SHARED_LABEL]);
    return row ? { configured: true, username: row.username_hint, updated_at: row.updated_at, updated_by: row.updated_by } : { configured: false };
  }

  /** Per-site credentials, or `useShared` to reference the shared identity. */
  static async setForSite(siteId: number, input: { useShared?: boolean; secret?: SiteSecret }, actor: string) {
    const site = await queryOne<any>("SELECT id FROM backlink_sites WHERE id = ?", [siteId]);
    if (!site) throw new BacklinkError(`Site #${siteId} not found.`, 404);
    let cipher: string;
    let hintText: string;
    if (input.useShared) {
      const shared = await queryOne<any>("SELECT username_hint FROM backlink_credentials WHERE site_id IS NULL AND label = ?", [SHARED_LABEL]);
      if (!shared) throw new BacklinkError("Set the shared identity first.");
      cipher = sealSecret(JSON.stringify({ ref: SHARED_LABEL }));
      hintText = shared.username_hint;
    } else {
      if (!input.secret) throw new BacklinkError("Provide credentials or choose the shared identity.");
      validate(input.secret);
      cipher = sealSecret(JSON.stringify(input.secret));
      hintText = emailHint(input.secret.username);
    }
    await execute(
      `INSERT INTO backlink_credentials (site_id, label, username_hint, secret_cipher, use_shared, updated_by)
       VALUES (?, 'site', ?, ?, ?, ?)
       ON CONFLICT(site_id) DO UPDATE SET username_hint = excluded.username_hint, secret_cipher = excluded.secret_cipher,
         use_shared = excluded.use_shared, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`,
      [siteId, hintText, cipher, input.useShared ? 1 : 0, actor]);
    await execute("UPDATE backlink_sites SET login_status = 'untested', account_email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [hintText, siteId]);
    await execute("DELETE FROM backlink_sessions WHERE site_id = ?", [siteId]);
    await logActivity("backlink_site", siteId, "CREDENTIAL_SET", actor, { shared: Boolean(input.useShared), username: hintText });
    return { site_id: siteId, configured: true, uses_shared_identity: Boolean(input.useShared), username: hintText };
  }

  static async clearForSite(siteId: number, actor: string) {
    await execute("DELETE FROM backlink_credentials WHERE site_id = ?", [siteId]);
    await execute("DELETE FROM backlink_sessions WHERE site_id = ?", [siteId]);
    await execute("UPDATE backlink_sites SET login_status = 'untested', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [siteId]);
    await logActivity("backlink_site", siteId, "CREDENTIAL_CLEARED", actor);
  }

  /** In-process only. Returns null when the site has no credential. */
  static async resolve(siteId: number): Promise<SiteSecret | null> {
    const row = await queryOne<any>("SELECT secret_cipher FROM backlink_credentials WHERE site_id = ?", [siteId]);
    if (!row) return null;
    const value = JSON.parse(openSecret(row.secret_cipher));
    if (value?.ref === SHARED_LABEL) {
      const shared = await queryOne<any>("SELECT secret_cipher FROM backlink_credentials WHERE site_id IS NULL AND label = ?", [SHARED_LABEL]);
      if (!shared) throw new BacklinkError("This site uses the shared identity, but it is not configured.", 409);
      return JSON.parse(openSecret(shared.secret_cipher));
    }
    return value as SiteSecret;
  }
}

function validate(secret: SiteSecret) {
  if (!secret || typeof secret.username !== "string" || !secret.username.trim()) {
    throw new BacklinkError("A username or email is required.");
  }
  if (!secret.password && !secret.api_token) throw new BacklinkError("A password or an API token is required.");
  if (secret.username.length > 255 || (secret.password?.length || 0) > 512 || (secret.api_token?.length || 0) > 2048) {
    throw new BacklinkError("Credential value is too long.");
  }
  if (secret.extra !== undefined) {
    const entries = Object.entries(secret.extra ?? {});
    if (typeof secret.extra !== "object" || entries.length > 20 || entries.some(([k, v]) => typeof v !== "string" || k.length > 40 || v.length > 1000)) {
      throw new BacklinkError("Profile details must be up to 20 short text values.");
    }
  }
}
