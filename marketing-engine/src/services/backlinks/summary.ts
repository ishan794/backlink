import { queryAll, queryOne } from "../../db/database.js";
import { CONFIG } from "../../config/env.js";
import { BacklinkCredentials } from "./credentials.js";
import { BacklinkNetwork } from "./network.js";

const n = async (sql: string, params: unknown[] = []) => (await queryOne<{ n: number }>(sql, params))?.n || 0;

/** Dashboard figures. Every number is a direct query; empty tables give zeros. */
export async function backlinkSummary() {
  const latestProbe = `(SELECT outcome FROM backlink_verifications v WHERE v.site_id = s.id AND v.kind = 'probe' ORDER BY v.id DESC LIMIT 1)`;
  const lastEgress = await queryOne<any>("SELECT observed_ip, ok, error, created_at FROM backlink_egress_checks ORDER BY id DESC LIMIT 1");
  return {
    mode: CONFIG.BACKLINK_MODE,
    credential_key_configured: CONFIG.BACKLINK_CREDENTIAL_KEY.length >= 32,
    shared_identity: await BacklinkCredentials.sharedStatus(),
    mailboxes: await n("SELECT COUNT(*) AS n FROM backlink_mailboxes WHERE status = 'connected'").then((connected) => ({ connected })),
    network: { ...BacklinkNetwork.describe(), last_check: lastEgress },
    sites: {
      total: await n("SELECT COUNT(*) AS n FROM backlink_sites"),
      enabled: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE enabled = 1"),
      verified: await n(`SELECT COUNT(*) AS n FROM backlink_sites s WHERE ${latestProbe} = 'ok'`),
      unreachable: await n(`SELECT COUNT(*) AS n FROM backlink_sites s WHERE ${latestProbe} IN ('unreachable','error')`),
      cloudflare: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE cloudflare_status = 'protected'"),
      automated: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE automation_policy != 'manual'"),
    },
    logins: {
      success: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE login_status = 'success'"),
      failed: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE login_status IN ('failed','error','blocked')"),
      needs_human: await n(`SELECT COUNT(*) AS n FROM backlink_sites s WHERE login_status IN ('needs_human','reauth_required') OR ${latestProbe} = 'needs_human'`),
      untested: await n("SELECT COUNT(*) AS n FROM backlink_sites WHERE login_status = 'untested'"),
    },
    content: {
      generated: await n("SELECT COUNT(*) AS n FROM backlink_content"),
      pending_approval: await n("SELECT COUNT(*) AS n FROM backlink_content WHERE status = 'PENDING_APPROVAL'"),
      approved: await n("SELECT COUNT(*) AS n FROM backlink_content WHERE status = 'APPROVED'"),
    },
    publications: {
      published: await n("SELECT COUNT(*) AS n FROM backlink_publications WHERE status = 'PUBLISHED' AND mode = 'live'"),
      pending: await n("SELECT COUNT(*) AS n FROM backlink_publications WHERE status IN ('QUEUED','RETRY','PUBLISHING','AWAITING_MANUAL','SUBMITTED_PENDING_REVIEW')"),
      needs_attention: await n("SELECT COUNT(*) AS n FROM backlink_publications WHERE status IN ('NEEDS_HUMAN','NEEDS_REVIEW')"),
      failed: await n("SELECT COUNT(*) AS n FROM backlink_publications WHERE status IN ('FAILED','FAILED_VERIFICATION')"),
      dry_runs: await n("SELECT COUNT(*) AS n FROM backlink_publications WHERE status = 'DRY_RUN'"),
    },
    links: {
      live: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'LIVE'"),
      lost: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'LOST'"),
      unverifiable: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'UNVERIFIABLE'"),
      not_found: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'NOT_FOUND'"),
      dofollow: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'LIVE' AND classification = 'dofollow'"),
      nofollow: await n("SELECT COUNT(*) AS n FROM backlink_links WHERE status = 'LIVE' AND classification IN ('nofollow','redirect')"),
    },
  };
}

export async function backlinkActivity(limit = 100) {
  return queryAll("SELECT * FROM audit_logs WHERE entity_type LIKE 'backlink%' ORDER BY id DESC LIMIT ?", [Math.min(Math.max(limit, 1), 500)]);
}

export async function siteVerifications(siteId: number, limit = 30) {
  return queryAll("SELECT * FROM backlink_verifications WHERE site_id = ? ORDER BY id DESC LIMIT ?", [siteId, Math.min(limit, 200)]);
}
