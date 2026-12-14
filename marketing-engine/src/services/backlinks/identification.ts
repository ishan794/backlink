import axios from "axios";
import { queryAll, execute } from "../../db/database.js";
import { BacklinkMonitor, findTenderHubLinks } from "./monitor.js";
import { httpOptions } from "./network.js";
import { logActivity, sqlNow, sqlTime } from "./common.js";

/** VPS identification worker. Read-only requests; never repeats a submission. */
export class PublicationIdentification {
  private static running = false;

  static async status() {
    return {
      interval_hours: 6,
      recovery_interval_hours: 1,
      notifications: await queryAll(`SELECT a.*, s.name AS site_name FROM audit_logs a
        JOIN backlink_links l ON a.entity_type = 'backlink_link' AND l.id = CAST(a.entity_id AS INTEGER)
        JOIN backlink_sites s ON s.id = l.site_id
        WHERE ((a.action = 'LINK_ACTIVE' AND l.status = 'LIVE')
          OR (a.action = 'LINK_LOST' AND l.status IN ('LOST','UNVERIFIABLE')))
          AND a.id = (SELECT MAX(n.id) FROM audit_logs n WHERE n.entity_type = a.entity_type
            AND n.entity_id = a.entity_id AND n.action IN ('LINK_ACTIVE','LINK_LOST'))
        ORDER BY a.id DESC LIMIT 50`),
      publications: await queryAll(`SELECT p.id, s.name AS site_name, s.domain, p.status, p.live_url,
        l.status AS link_status, l.last_checked_at, l.first_seen_at, l.last_error AS link_error,
        (SELECT payload_json FROM audit_logs WHERE entity_type = 'backlink_identification' AND entity_id = CAST(p.id AS TEXT) ORDER BY id DESC LIMIT 1) AS identification_json
        FROM backlink_publications p JOIN backlink_sites s ON s.id = p.site_id
        LEFT JOIN backlink_links l ON l.id = (SELECT id FROM backlink_links WHERE publication_id = p.id ORDER BY id DESC LIMIT 1)
        WHERE p.mode = 'live' ORDER BY p.id DESC LIMIT 500`),
    };
  }

  static async runDue() {
    if (this.running) return { skipped: true };
    this.running = true;
    let checked = 0, active = 0;
    try {
      const pending = await queryAll<any>(`SELECT p.*, s.url AS site_url, s.domain FROM backlink_publications p
        JOIN backlink_sites s ON s.id = p.site_id
        WHERE p.mode = 'live' AND p.status IN ('SUBMITTED_PENDING_REVIEW','NEEDS_REVIEW')
        AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity_type = 'backlink_identification'
          AND a.entity_id = CAST(p.id AS TEXT) AND a.created_at > ?)
        ORDER BY p.id LIMIT 10`, [sqlTime(new Date(Date.now() - 6 * 3600000))]);
      for (const p of pending) {
        checked++;
        let state = 'WAITING', reason = 'No public listing found in the checked pages. The site may still be reviewing it.';
        try {
          const origin = new URL(p.site_url).origin;
          const sameSite = (value: string) => {
            try { const u = new URL(value, origin); return /^https?:$/.test(u.protocol) && u.hostname.replace(/^www\./, '') === p.domain && !u.username && !u.password ? u.href : null; } catch { return null; }
          };
          // Honor restrictions conservatively across user-agent groups.
          const robots = await axios.get(origin + '/robots.txt', httpOptions({ maxRedirects: 0, timeout: 10000 }));
          if (robots.status !== 404 && robots.status !== 200) {
            throw new Error('Public discovery needs a person: robots policy restricts crawling. Record the listing URL to monitor it.');
          }
          const restrictions = robots.status === 200 ? [...String(robots.data).matchAll(/^\s*Disallow:\s*(\S+)/gim)].map(m => m[1]).filter(p => p.startsWith('/')) : [];
          const blocked = (url: string) => restrictions.some(rule => {
            const pattern = rule.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*').replace(/\\\$$/, '$');
            return new RegExp('^' + pattern).test(new URL(url).pathname + new URL(url).search);
          });
          const candidates = new Set<string>();
          if (p.live_url && sameSite(p.live_url)) candidates.add(sameSite(p.live_url)!);
          for (const seed of [p.site_url, origin + '/sitemap.xml']) {
            if (blocked(seed)) { state = 'UNVERIFIABLE'; reason = 'Public discovery restricted by robots policy. Record the listing URL manually.'; continue; }
            const response = await axios.get(seed, httpOptions({ maxRedirects: 0, timeout: 10000 }));
            if (response.status !== 200 || /cf-turnstile|just a moment|hcaptcha|g-recaptcha/i.test(String(response.data))) {
              state = 'UNVERIFIABLE'; reason = 'Public page unavailable or protected. A person must check the listing.'; continue;
            }
            const html = String(response.data);
            // Never treat a directory homepage or sitemap as the submitted listing.
            for (const m of html.matchAll(/(?:href=["']([^"']+)["']|<loc>\s*([^<]+)<\/loc>)/gi)) {
              const raw = (m[1] || m[2]).replace(/&amp;/g, '&');
              const candidate = sameSite(raw);
              if (candidate && /tenderhub/i.test(new URL(candidate).pathname) && candidates.size < 8) candidates.add(candidate);
            }
          }
          for (const url of candidates) {
            if (blocked(url)) continue;
            const response = await axios.get(url, httpOptions({ maxRedirects: 0, timeout: 10000 }));
            if (response.status !== 200 || !findTenderHubLinks(String(response.data), url).some(l => l.classification !== 'redirect')) continue;
            const link: any = await BacklinkMonitor.track(p.site_id, url, p.id, 'IDENTIFICATION_ENGINE');
            if (link.status !== 'LIVE') continue;
            await execute("UPDATE backlink_publications SET status = 'PUBLISHED', live_url = ?, published_at = COALESCE(published_at, ?), last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [url, sqlNow(), p.id]);
            await execute("UPDATE backlink_content SET status = 'PUBLISHED' WHERE id = ?", [p.content_id]);
            state = 'ACTIVE'; reason = 'Public listing fetched and TenderHub link verified.'; active++; break;
          }
        } catch (error) {
          state = 'UNVERIFIABLE'; reason = error instanceof Error && error.message.startsWith('Public discovery') ? error.message : 'Site could not be checked. The next scheduled check will try again.';
        }
        await logActivity('backlink_identification', p.id, 'LISTING_CHECKED', 'IDENTIFICATION_ENGINE', { state, reason, checked_at: sqlNow() });
      }
      const links = await BacklinkMonitor.runDue(25, 6);
      return { checked, active, links_checked: links.checked };
    } finally { this.running = false; }
  }
}
