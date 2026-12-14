import axios from "axios";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { httpOptions } from "./network.js";
import { classifyResponse } from "./probe.js";
import { BacklinkError, logActivity, normalizeUrl, sqlNow, sqlTime } from "./common.js";

export interface FoundLink { href: string; rel: string; anchor: string; classification: "dofollow" | "nofollow" | "redirect" }

const TARGET = /(^|\.)tenderhub\.lk$/i;

function decodeEntities(s: string) {
  return s.replace(/&amp;/g, "&").replace(/&#0*38;/g, "&").replace(/&quot;/g, '"').replace(/&#x2F;/gi, "/").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/**
 * Every <a> on the page that points at tenderhub.lk, directly or through a
 * redirect URL that carries it. rel nofollow/ugc/sponsored = not followed.
 */
export function findTenderHubLinks(html: string, pageUrl: string): FoundLink[] {
  const out: FoundLink[] = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!hrefMatch) continue;
    const rawHref = decodeEntities(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "");
    let resolved: URL;
    try { resolved = new URL(rawHref, pageUrl); } catch { continue; }
    const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase().trim();
    const anchor = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    const direct = TARGET.test(resolved.hostname);
    const viaRedirect = !direct && /tenderhub\.lk/i.test(decodeURIComponent(resolved.search + resolved.hash).toLowerCase());
    if (!direct && !viaRedirect) continue;
    const notFollowed = /\b(nofollow|ugc|sponsored)\b/.test(rel);
    out.push({ href: resolved.toString(), rel, anchor, classification: viaRedirect ? "redirect" : notFollowed ? "nofollow" : "dofollow" });
  }
  // Best first: a followed direct link outranks a nofollow or redirected one.
  const order = { dofollow: 0, nofollow: 1, redirect: 2 } as const;
  return out.sort((a, b) => order[a.classification] - order[b.classification]);
}

/** Visible page text names TenderHub (tenderhub.lk / TenderHub.lk) without a link: scripts, styles and tags are ignored. */
export function hasTextMention(html: string) {
  const text = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  return /\btenderhub(?:\s*\.\s*lk)?\b/i.test(text);
}

export class BacklinkMonitor {
  /** Track a page (published by the engine or an existing listing) that should link to TenderHub. */
  static async track(siteId: number, pageUrl: string, publicationId: number | null, actor: string) {
    const url = normalizeUrl(pageUrl);
    if (!await queryOne("SELECT id FROM backlink_sites WHERE id = ?", [siteId])) throw new BacklinkError(`Site #${siteId} not found.`, 404);
    const existing = await queryOne<{ id: number }>("SELECT id FROM backlink_links WHERE page_url = ?", [url]);
    const id = existing?.id ?? (await execute("INSERT INTO backlink_links (site_id, publication_id, page_url) VALUES (?, ?, ?)", [siteId, publicationId, url])).lastInsertRowid;
    await logActivity("backlink_link", id, "LINK_TRACKED", actor, { siteId, url });
    return this.check(id);
  }

  static async check(linkId: number) {
    const link = await queryOne<any>("SELECT * FROM backlink_links WHERE id = ?", [linkId]);
    if (!link) throw new BacklinkError(`Link #${linkId} not found.`, 404);
    const now = sqlNow();
    let status: string;
    let found: FoundLink | null = null;
    let http = 0;
    let error: string | null = null;
    try {
      const res = await axios.get(link.page_url, httpOptions());
      http = res.status;
      const body = String(res.data || "");
      const cls = classifyResponse({ status: res.status, headers: res.headers as any, body });
      // A listing page that is gone after it was seen is an expired listing, not a lost link.
      if (res.status === 404 || res.status === 410) status = link.first_seen_at ? "EXPIRED" : "NOT_FOUND";
      else if (cls.challenge !== "none" || res.status === 403 || res.status === 429) { status = "UNVERIFIABLE"; error = cls.challenge !== "none" ? cls.reason : `HTTP ${res.status}`; }
      else if (res.status >= 400) { status = "UNVERIFIABLE"; error = `HTTP ${res.status}`; }
      else {
        found = findTenderHubLinks(body, link.page_url)[0] || null;
        // Ad sites that only allow plain text: TenderHub named on the page, no clickable link.
        const mention = !found && hasTextMention(body);
        // Pages built entirely by JavaScript may not show the link to a plain fetch.
        status = found ? "LIVE" : mention ? "MENTION" : /<div id="(root|__next|app)"><\/div>|<noscript>[^<]*javascript/i.test(body) ? "UNVERIFIABLE"
          // "Lost" only for a link that was seen live before; a page that never
          // showed it is simply not (yet) linking.
          : link.first_seen_at ? "LOST" : "NOT_FOUND";
        if (!found && status === "UNVERIFIABLE") error = "Page is rendered by JavaScript; the link cannot be confirmed by a plain fetch.";
      }
    } catch (e) {
      status = "UNVERIFIABLE";
      error = ((e as any).code || (e as Error).message || "request failed").toString().slice(0, 300);
    }

    const wasLive = link.status === "LIVE" || link.status === "MENTION";
    const seen = status === "LIVE" || status === "MENTION";
    await execute(
      `UPDATE backlink_links SET status = ?, rel = ?, classification = ?, anchor_text = ?, target_href = ?, http_status = ?,
         first_seen_at = CASE WHEN ? = 1 AND first_seen_at IS NULL THEN ? ELSE first_seen_at END,
         last_seen_at = CASE WHEN ? = 1 THEN ? ELSE last_seen_at END,
         lost_at = CASE WHEN ? IN ('LOST','EXPIRED') AND status NOT IN ('LOST','EXPIRED') THEN ? WHEN ? = 1 THEN NULL ELSE lost_at END,
         last_checked_at = ?, check_count = check_count + 1, last_error = ? WHERE id = ?`,
      [status, found?.rel ?? link.rel, found?.classification ?? (status === "MENTION" ? "text" : link.classification), found?.anchor ?? link.anchor_text, found?.href ?? link.target_href, http || null,
        seen ? 1 : 0, now, seen ? 1 : 0, now, status, now, seen ? 1 : 0, now, error, linkId]);
    if (found) {
      // A live, fetched link is first-hand evidence of the site's link policy.
      await execute("UPDATE backlink_sites SET link_rel = ?, link_rel_verified = 1, link_rel_evidence = ?, backlink_availability = 'yes', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [found.classification === "dofollow" ? "dofollow" : "nofollow", link.page_url, link.site_id]);
    }
    if (!wasLive && seen) await logActivity("backlink_link", linkId, "LINK_ACTIVE", "SYSTEM", { url: link.page_url, siteId: link.site_id });
    if (wasLive && (status === "LOST" || status === "EXPIRED")) await logActivity("backlink_link", linkId, status === "EXPIRED" ? "LISTING_EXPIRED" : "LINK_LOST", "SYSTEM", { url: link.page_url, siteId: link.site_id, http });
    return queryOne("SELECT * FROM backlink_links WHERE id = ?", [linkId]);
  }

  /** Re-check links not checked in the last `olderThanHours`. */
  static async runDue(limit = 25, olderThanHours = 24) {
    const cutoff = sqlTime(new Date(Date.now() - olderThanHours * 3_600_000));
    const recoveryCutoff = sqlTime(new Date(Date.now() - 3_600_000));
    const due = await queryAll<{ id: number }>(`SELECT id FROM backlink_links
      WHERE last_checked_at IS NULL OR last_checked_at < ?
        OR (first_seen_at IS NOT NULL AND status IN ('LOST','EXPIRED','UNVERIFIABLE') AND last_checked_at < ?)
      ORDER BY last_checked_at LIMIT ?`, [cutoff, recoveryCutoff, Math.min(limit, 200)]);
    const results = [];
    for (const d of due) results.push(await this.check(d.id));
    return { checked: results.length, results };
  }

  static async list() {
    return queryAll("SELECT l.*, s.name AS site_name, s.domain FROM backlink_links l JOIN backlink_sites s ON s.id = l.site_id ORDER BY l.id DESC LIMIT 1000");
  }
}
