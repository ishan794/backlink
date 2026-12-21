import { queryAll, queryOne, execute, atomicBatch } from "../../db/database.js";
import { classifyResponse } from "./probe.js";
import {
  BacklinkError,
  logActivity,
  normalizeUrl,
  sqlNow,
  sqlTime,
} from "./common.js";
import { listingPage } from "./public-web.js";
import {
  inspectHtml,
  resolveOutbound,
  renderListing,
  FoundLink,
} from "./link-evidence.js";
import { brandProfile, brandSignals, BrandSignals } from "./brand-mentions.js";
import { brandFor, DEFAULT_BRAND } from "./brands.js";
import { ensureBrands } from "./brand-store.js";
export {
  findTenderHubLinks,
  hasTextMention,
  FoundLink,
} from "./link-evidence.js";

export async function linkCounts() {
  const rows = await queryAll(
    "SELECT status, classification, count(*) n FROM backlink_links GROUP BY status,classification",
  );
  const c: Record<string, number> = {
    tracked: 0,
    live: 0,
    direct: 0,
    dofollow: 0,
    nofollow: 0,
    ugc: 0,
    sponsored: 0,
    redirect: 0,
    javascript: 0,
    mention: 0,
    pending: 0,
    unverifiable: 0,
    lost: 0,
    expired: 0,
    not_found: 0,
  };
  for (const r of rows) {
    c.tracked += r.n;
    if (r.status === "LIVE") {
      if (
        ![
          "dofollow",
          "nofollow",
          "ugc",
          "sponsored",
          "redirect",
          "javascript",
        ].includes(r.classification)
      ) {
        c.pending += r.n;
        continue;
      }
      c.live += r.n;
      c[r.classification] += r.n;
      if (!["redirect", "javascript"].includes(r.classification))
        c.direct += r.n;
    } else {
      const key = String(r.status).toLowerCase();
      c[Object.hasOwn(c, key) ? key : "pending"] += r.n;
    }
  }
  return c;
}

export function intervalMs(status: string, failures: number) {
  if (status === "UNVERIFIABLE")
    return Math.min(24, 2 ** Math.min(5, Math.max(0, failures - 1))) * 3600000;
  if (["LOST", "EXPIRED", "PENDING"].includes(status)) return 3600000;
  return 24 * 3600000;
}

export class BacklinkMonitor {
  private static inflight = new Map<number, Promise<any>>();
  static async track(
    siteId: number,
    pageUrl: string,
    publicationId: number | null,
    actor: string,
  ) {
    const url = normalizeUrl(pageUrl);
    const site = await queryOne(
      "SELECT domain FROM backlink_sites WHERE id=?",
      [siteId],
    );
    if (!site) throw new BacklinkError("Unknown website.", 404);
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (host !== site.domain && !host.endsWith("." + site.domain))
      throw new BacklinkError("Listing belongs to another website.");
    await execute(
      "INSERT OR IGNORE INTO backlink_links(site_id,publication_id,page_url) VALUES(?,?,?)",
      [siteId, publicationId, url],
    );
    const row = await queryOne(
      "SELECT id,site_id,publication_id FROM backlink_links WHERE page_url=?",
      [url],
    );
    if (
      row.site_id !== siteId ||
      (publicationId &&
        row.publication_id &&
        row.publication_id !== publicationId)
    )
      throw new BacklinkError(
        "Listing already associated with another record.",
        409,
      );
    if (publicationId && !row.publication_id)
      await execute(
        "UPDATE backlink_links SET publication_id=? WHERE id=? AND publication_id IS NULL",
        [publicationId, row.id],
      );
    // The listing belongs to the brand of the post that was published.
    if (publicationId)
      await execute(
        "UPDATE backlink_links SET brand=COALESCE((SELECT c.brand FROM backlink_publications p JOIN backlink_content c ON c.id=p.content_id WHERE p.id=?),brand) WHERE id=? AND publication_id=?",
        [publicationId, row.id, publicationId],
      );
    await logActivity("backlink_link", row.id, "LINK_TRACKED", actor, {
      siteId,
    });
    return this.check(row.id);
  }

  static check(id: number) {
    let run = this.inflight.get(id);
    if (!run) {
      run = this.inspect(id).finally(() => this.inflight.delete(id));
      this.inflight.set(id, run);
    }
    return run;
  }

  private static async inspect(id: number) {
    const old = await queryOne("SELECT * FROM backlink_links WHERE id=?", [id]);
    if (!old) throw new BacklinkError("Link not found.", 404);
    let status = "UNVERIFIABLE",
      http: number | null = null,
      error: string | null = null,
      found: FoundLink | null = null;
    let canonical: string | null = null,
      indexability = "unknown",
      retryAt = 0,
      misses = old.misses;
    const evidence: any = { version: 1 };
    // Brand name, anchor kind and business details seen on the page (null: page not readable this time).
    let brand: BrandSignals | null = null;
    // A second brand's listing is checked for that brand's own website; TenderHub rows are checked as before.
    await ensureBrands();
    const owner = brandFor(old.brand);
    const linkBrand = owner.key === DEFAULT_BRAND ? undefined : owner;
    try {
      const { res, url, chain } = await listingPage(old.page_url);
      http = res.status;
      evidence.page_chain = chain;
      const html = String(res.data || "");
      const challenge = classifyResponse({
        status: res.status,
        headers: (res.headers || {}) as any,
        body: html,
      });
      if (
        challenge.challenge !== "none" ||
        [401, 403, 429].includes(res.status)
      )
        error = "Access restricted. Human verification required.";
      else if (http === 410 || http === 404)
        status = old.first_seen_at ? "EXPIRED" : "NOT_FOUND";
      else if (
        http !== 200 ||
        !html.trim() ||
        (res.headers?.["content-type"] &&
          !/html/i.test(String(res.headers["content-type"])))
      )
        error = "Listing not readable (HTTP " + http + ").";
      else {
        const page = inspectHtml(html, url, linkBrand);
        const robots = String(res.headers?.["x-robots-tag"] || "");
        canonical = page.canonical;
        indexability =
          page.noindex || /\b(noindex|none)\b/i.test(robots)
            ? "noindex"
            : canonical && canonical !== url
              ? "alternate canonical"
              : "no explicit block";
        found = page.direct[0] || null;
        if (
          found?.classification === "dofollow" &&
          /\b(nofollow|none)\b/i.test(robots)
        )
          found.classification = "nofollow";
        let unresolved = false;
        if (!found)
          for (const candidate of page.candidates.slice(0, 3)) {
            try {
              const redirects = await resolveOutbound(candidate.href, url, undefined, linkBrand);
              if (redirects) {
                found = candidate;
                evidence.redirect_chain = redirects;
                break;
              }
            } catch {
              unresolved = true;
              break;
            }
          }
        if (
          !found &&
          (/<div[^>]+id=["'](?:root|__next|app)["'][^>]*>\s*<\/div>|<noscript>[^<]*javascript/i.test(
            html,
          ) ||
            old.classification === "javascript")
        ) {
          const dom = await renderListing(url, html, linkBrand);
          if (dom.direct[0]) {
            evidence.rendered_rel = dom.direct[0].classification;
            found = { ...dom.direct[0], classification: "javascript" };
          } else if (!dom.mention) unresolved = true;
          else page.mention = true;
          if (dom.text) page.text = dom.text;
        }
        if (!linkBrand) brand = brandSignals(page.text, found?.anchor, !!found, await brandProfile());
        if (found) {
          status = "LIVE";
          misses = 0;
          Object.assign(evidence, {
            href: found.href,
            destination: evidence.redirect_chain?.at(-1) || found.href,
            rel: found.rel,
            anchor: found.anchor,
          });
        } else if (unresolved)
          error = "Destination or rendered page could not be confirmed.";
        else if (page.mention) {
          status = "MENTION";
          misses = 0;
        } else if (old.verified_at || old.status === "LIVE" || old.misses > 0) {
          misses++;
          status = misses >= 2 ? "LOST" : "PENDING";
          if (status === "PENDING")
            error = "Link missing once. Awaiting a second readable page.";
        } else status = "NOT_FOUND";
      }
    } catch (e: any) {
      http = e.status || http;
      retryAt = Number(e.until) || 0;
      error =
        /^(Robots policy|HTTP \d{3}|Site rate limit|Non-public URL|Listing moved|Browser check deferred|Site requests)/.test(
          e.message || "",
        )
          ? e.message
          : "Network or browser check failed. Will retry.";
    }
    const now = sqlNow();
    const failures = status === "UNVERIFIABLE" ? old.failures + 1 : 0;
    const next = sqlTime(
      new Date(Math.max(retryAt, Date.now() + intervalMs(status, failures))),
    );
    const seen = status === "LIVE" || status === "MENTION";
    const verified = status === "LIVE" ? now : old.verified_at;
    const first = old.first_verified_at || (status === "LIVE" ? now : null);
    const recovered =
      !!old.verified_at &&
      old.status !== "LIVE" &&
      status === "LIVE" &&
      !!old.evidence_json;
    const lost = ["LOST", "EXPIRED"].includes(status)
      ? old.lost_at || now
      : seen
        ? null
        : old.lost_at;
    const kind =
      found?.classification ?? (status === "MENTION" ? "text" : null);
    Object.assign(evidence, {
      canonical,
      indexability,
      previous_status: old.status,
    });
    if (brand)
      evidence.brand = {
        mentions: brand.mentions,
        anchor_type: brand.anchor_type,
        nap: brand.nap.level,
      };
    const json = JSON.stringify(evidence);
    const statements: Array<[string, any[]]> = [
      [
        "UPDATE backlink_links SET status=?,rel=?,classification=?,anchor_text=?,target_href=?,http_status=?,first_seen_at=?,last_seen_at=?,lost_at=?,last_checked_at=?,check_count=check_count+1,last_error=?,verified_at=?,first_verified_at=?,next_check_at=?,failures=?,misses=?,canonical_url=?,indexability=?,evidence_json=?,brand_mentions=?,anchor_type=?,nap_json=?,brand_context=?,brand_checked_at=? WHERE id=?",
        [
          status,
          found?.rel ?? null,
          kind,
          found?.anchor ?? null,
          found?.href ?? null,
          http,
          old.first_seen_at || (seen ? now : null),
          seen ? now : old.last_seen_at,
          lost,
          now,
          error,
          verified,
          first,
          next,
          failures,
          misses,
          canonical,
          indexability,
          json,
          brand ? brand.mentions : old.brand_mentions,
          brand ? brand.anchor_type : old.anchor_type,
          brand ? JSON.stringify({ ...brand.nap, name_variant: brand.name_variant }) : old.nap_json,
          brand ? brand.context : old.brand_context,
          brand ? now : old.brand_checked_at,
          id,
        ],
      ],
      [
        "INSERT INTO backlink_check_history(link_id,checked_at,status,classification,http_status,evidence_json,error,recovered) VALUES(?,?,?,?,?,?,?,?)",
        [id, now, status, kind, http, json, error, Number(recovered)],
      ],
    ];
    if (found)
      statements.push([
        "UPDATE backlink_sites SET link_rel=?,link_rel_verified=1,link_rel_evidence=?,backlink_availability='yes' WHERE id=?",
        [
          kind === "javascript" ? evidence.rendered_rel : kind,
          old.page_url,
          old.site_id,
        ],
      ]);
    else
      statements.push([
        "UPDATE backlink_sites SET link_rel_verified=0,link_rel='unknown' WHERE id=? AND link_rel_evidence=?",
        [old.site_id, old.page_url],
      ]);
    await atomicBatch(statements);
    if (
      status !== old.status &&
      ["LIVE", "LOST", "EXPIRED", "MENTION"].includes(status)
    )
      await logActivity(
        "backlink_link",
        id,
        status === "LIVE"
          ? "LINK_ACTIVE"
          : status === "EXPIRED"
            ? "LISTING_EXPIRED"
            : status === "LOST"
              ? "LINK_LOST"
              : "TEXT_MENTION",
        "SYSTEM",
        { siteId: old.site_id, http, recovered },
      );
    return queryOne("SELECT * FROM backlink_links WHERE id=?", [id]);
  }

  static async runDue(limit = 25, olderThanHours = 24) {
    const cutoff = sqlTime(
      new Date(Date.now() - Math.max(0, olderThanHours) * 3600000),
    );
    const due = await queryAll(
      "SELECT id FROM backlink_links WHERE last_checked_at IS NULL OR next_check_at<=? OR (last_checked_at<=? AND (next_check_at IS NULL OR status NOT IN ('UNVERIFIABLE','PENDING'))) ORDER BY COALESCE(next_check_at,last_checked_at),id LIMIT ?",
      [sqlNow(), cutoff, Math.min(200, Math.max(1, Math.trunc(limit) || 25))],
    );
    const results = [];
    let errors = 0;
    for (const d of due) {
      try {
        results.push(await this.check(d.id));
      } catch {
        errors++;
        console.error("[Monitor] Check could not be saved for link", d.id);
      }
    }
    return { checked: results.length, errors, results };
  }
  static async list() {
    return queryAll(
      "SELECT l.*,s.name AS site_name,s.domain FROM backlink_links l JOIN backlink_sites s ON s.id=l.site_id ORDER BY l.id DESC LIMIT 1000",
    );
  }
}
