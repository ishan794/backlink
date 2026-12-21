import { isIP } from "node:net";
import axios from "axios";
import { atomicBatch, execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, domainOf, logActivity, sqlTime } from "./common.js";
import { listingPage } from "./public-web.js";
import { httpOptions } from "./network.js";
import { BacklinkRegistry } from "./registry.js";
import { inspectForm, readSitePage } from "./form-inspect.js";

// Where to Submit Your Startup. MIT, Copyright (c) 2026 mmmmingos.
const CATALOG = "https://submitmystartup.com/api/v1/directories.json";
const DAY = 24 * 60 * 60 * 1000;
const FORMATS = ["directory", "profile", "launch"];
const PRODUCTS = ["saas", "software", "web-apps", "websites"];
const BLOCKED_REQUIREMENTS = ["badge", "engagement", "phone", "invitation", "revenueProof"];
const MAX_ADDITIONS = Math.max(1, Math.min(25, Number(process.env.BACKLINK_DISCOVERY_MAX || 10)));

type CatalogRow = {
  id?: string;
  name?: string;
  url?: string;
  facts?: {
    state?: string;
    format?: string;
    cost?: { free?: string };
    accepts?: { products?: string[] | string; audience?: string; stage?: string; region?: { scope?: string; areas?: string[] } };
    requirements?: Record<string, unknown>;
    wait?: { minDays?: number };
    lastChecked?: string;
  };
  myAttempt?: { status?: string };
};

function publicUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.port || url.username || url.password || isIP(host)
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)
      || /\.(?:local|localhost|internal|invalid|example|test|onion|arpa)$/.test(host)
      || /(?:^|\.)tenderhub\.lk$/.test(host)) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/** GET with up to two retries on network errors and 5xx answers (temporary failures). */
export async function fetchWithRetry(url: string, extra: Parameters<typeof httpOptions>[0] = {}, tries = 3) {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await axios.get(url, httpOptions({...extra,maxRedirects:0}));
      if (res.headers?.["retry-after"] || res.status < 500 || i === tries - 1) return res;
      last = new Error(`HTTP ${res.status}`);
    } catch (e) { last = e; }
    if(i+1<tries)await new Promise((r) => setTimeout(r, 1000 * 2**i + Math.floor(Math.random()*500)));
  }
  throw last instanceof Error ? last : new Error("request failed");
}

const PARKED = /(?:this domain (?:is|may be) for sale|buy this domain|domain (?:name )?is parked|parked (?:free|domain)|hugedomains|sedo(?:parking)?\.com|dan\.com\/buy|afternic)/i;

/**
 * Admission requires a readable public page without a parked-domain signal.
 */
export async function siteIsActive(url: string): Promise<{ active: boolean; reason: string }> {
  try {
    const {res} = await listingPage(url);
    if (res.status!==200) return {active:false, reason:"HTTP "+res.status};

    if (typeof res.data === "string" && PARKED.test(res.data.slice(0, 200_000))) return { active: false, reason: "parked or for-sale domain" };
    return { active: true, reason: `HTTP ${res.status}` };
  } catch (e) {
    return { active: false, reason: e instanceof Error ? e.message.slice(0, 120) : "unreachable" };
  }
}

function candidate(row: CatalogRow, now: number) {
  const facts = row?.facts;
  const rules = facts?.requirements;
  const accepts = facts?.accepts;
  const cost = facts?.cost?.free;
  const format = facts?.format;
  if (facts?.state !== "live" || !format || !FORMATS.includes(format)
    || cost !== "free" || rules?.captcha !== "no"
    || BLOCKED_REQUIREMENTS.some(key => ["required", "alternative"].includes(String(rules[key])))
    || !["no", "optional"].includes(String(rules.badge))
    || typeof rules.domainRatingAbove === "number"
    || !accepts || !["any", "b2b"].includes(accepts.audience ?? "")
    || !["any", "released"].includes(accepts.stage ?? "")
    || !(accepts.products === "any" || (Array.isArray(accepts.products) && accepts.products.some(product => PRODUCTS.includes(product))))
    || ["blocked", "rejected"].includes(row.myAttempt?.status ?? "")) return null;

  const sriLanka = accepts.region?.scope === "limited" && Array.isArray(accepts.region.areas) && accepts.region.areas.includes("LK");
  if (!sriLanka && accepts.region?.scope !== "global") return null;
  const checked = Date.parse(facts.lastChecked ?? "");
  if (!Number.isFinite(checked) || checked > now || now - checked > 90 * DAY || (facts.wait?.minDays ?? 0) > 45) return null;
  const url = publicUrl(row.url);
  const name = typeof row.name === "string" ? row.name.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 160) : "";
  if (!url || !name || typeof row.id !== "string" || !/^[a-z0-9-]{1,160}$/.test(row.id)) return null;
  return {
    name, url, domain: domainOf(url), format, freeWithConditions: false, sriLanka, checked,
    account: ["required", "alternative"].includes(String(rules.account)),
    observedPublished: row.myAttempt?.status === "published",
    evidence: `https://submitmystartup.com/#site-${row.id}`,
  };
}

async function importCandidates(actor: string, now: Date) {
  const run = await execute("INSERT INTO backlink_discovery_runs (actor, source, status) VALUES (?, ?, 'running')", [actor, CATALOG]);
  try {
    return await importInto(run.lastInsertRowid, actor, now);
  } catch (error) {
    await execute("UPDATE backlink_discovery_runs SET status = 'failed', error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?",
      [error instanceof Error ? error.message.slice(0, 300) : "Unknown error", run.lastInsertRowid]);
    throw error;
  }
}

async function importInto(runId: number, actor: string, now: Date) {
  const response = await fetchWithRetry(CATALOG, { maxRedirects: 0, headers: { Accept: "application/json" } })
    .catch(() => { throw new BacklinkError("The free-site catalog is unreachable.", 502); });
  if (response.status !== 200) throw new BacklinkError(`Free-site catalog returned HTTP ${response.status}.`, 502);
  let data;
  try { data = JSON.parse(response.data); } catch { throw new BacklinkError("The free-site catalog returned invalid JSON.", 502); }
  if (data?.schema !== "submitmystartup-api/v1" || !Array.isArray(data.directories) || data.directories.length > 10_000) {
    throw new BacklinkError("The free-site catalog did not return the expected data.", 502);
  }
  // Count distinct domains separately from raw catalog rows and admissions.
  const reviews=new Map<string,[string,any[]]>();
  for(const row of data.directories as CatalogRow[]){
    const url=publicUrl(row?.url);
    if(!url)continue;
    const domain=domainOf(url);
    if(reviews.has(domain))continue;
    const facts=row.facts;
    const pass=!!candidate(row,now.getTime());
    const reason=pass?"Meets catalog filters. Check website policies next.":
      facts?.state!=="live"?"Not marked active":facts.cost?.free!=="free"?"No unconditional free plan":
      facts.requirements?.captcha!=="no"?"CAPTCHA or access unclear":"Format, region, recency, audience or other requirements";
    reviews.set(domain,[`INSERT INTO backlink_catalog_reviews(domain,source,url,decision,reason) VALUES(?,?,?,?,?)
      ON CONFLICT(domain) DO UPDATE SET url=excluded.url,decision=excluded.decision,reason=excluded.reason,evaluated_at=CURRENT_TIMESTAMP`,
      [domain,CATALOG,url,pass?"verify":"held",reason]]);
  }
  await atomicBatch([...reviews.values()]);
  const candidates = (data.directories as CatalogRow[]).map(row => candidate(row, now.getTime())).filter(row => row !== null)
    .sort((a, b) => Number(b.sriLanka) - Number(a.sriLanka) || Number(a.account) - Number(b.account)
      || Number(b.observedPublished) - Number(a.observedPublished) || Number(a.freeWithConditions) - Number(b.freeWithConditions)
      || b.checked - a.checked || a.domain.localeCompare(b.domain));
  const known = new Set((await queryAll("SELECT domain FROM backlink_sites")).map(site => site.domain));
  const added: { id: number; name: string; domain: string; url: string; evidence: string }[] = [];
  const excluded = new Set((await queryAll<{ domain: string }>("SELECT domain FROM backlink_excluded_domains")).map((r) => r.domain));
  let alreadyKnown = 0, inactive = 0;
  for (const entry of candidates) {
    if (added.length >= MAX_ADDITIONS) break;
    if (known.has(entry.domain) || excluded.has(entry.domain)) { alreadyKnown++; continue; }
    known.add(entry.domain);
    const alive = await siteIsActive(entry.url);
    if (!alive.active) { inactive++; continue; }
    try {
      const created = await BacklinkRegistry.create({
        name: entry.name, url: entry.url, category: `Startup ${entry.format}`, priority: "C",
        cost: entry.freeWithConditions ? "Free option with conditions (verify)" : "Free option (verify)",
        requirements: entry.account ? "Catalog reports account required. Verify current rules." : "Verify current site rules and submission form.",
        notes: `Free-site candidate from Where to Submit Your Startup (MIT). Source: ${entry.evidence}. Catalog checked ${new Date(entry.checked).toISOString().slice(0, 10)}. Staff review required before enabling publishing.`,
        requires_approval: true,
      }, actor);
      added.push({ id: created.id, name: entry.name, domain: entry.domain, url: entry.url, evidence: entry.evidence });
      await execute("INSERT OR IGNORE INTO backlink_discovery_candidates (run_id, site_id, evidence, stage) VALUES (?, ?, ?, 'added')", [runId, created.id, entry.evidence]);
    } catch (error) {
      if (!(error instanceof BacklinkError) || error.status !== 409) throw error;
    }
  }
  const result = { run_id: runId, source: CATALOG, scanned: data.directories.length, matched: candidates.length, already_known: alreadyKnown, inactive, added };
  await execute("UPDATE backlink_discovery_runs SET status = 'done', scanned = ?, matched = ?, already_known = ?, added = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?",
    [result.scanned, result.matched, alreadyKnown, added.length, runId]);
  await logActivity("backlink_discovery", 1, "FREE_SITES_DISCOVERED", actor, { scanned: result.scanned, matched: result.matched, inactive, added: added.length });
  return result;
}

let running: ReturnType<typeof importCandidates> | undefined;

export function discoverFreeSites(actor: string, now = new Date()) {
  running ??= importCandidates(actor, now).finally(() => { running = undefined; });
  return running;
}

export async function runDiscoveryIfDue(now = new Date()) {
  const recent = await queryOne("SELECT id FROM audit_logs WHERE entity_type = 'backlink_discovery' AND action = 'FREE_SITES_DISCOVERED' AND created_at > ? LIMIT 1",
    [sqlTime(new Date(now.getTime() - DAY))]);
  if (!recent) {
    const last=await queryOne("SELECT started_at,status FROM backlink_discovery_runs WHERE source=? ORDER BY id DESC LIMIT 1",[CATALOG]);
    if(last && ["running","failed"].includes(last.status) && last.started_at>sqlTime(new Date(now.getTime()-3600000)))return;
    return discoverFreeSites("SYSTEM_DISCOVERY", now);
  }
}

// ---- automatic read-only check of new candidates ------------------------
// Opens each candidate's main page and terms page with the engine browser
// (nothing typed, clicked or submitted) and writes a verdict hint. A verdict
// never enables publishing: switching a site to automated posting stays with staff.
type Verdict = "ready_to_map" | "needs_review" | "blocked";
const FREE_PLAN = /(?<!no )\bfree (listing|submission|plan|tier|option|launch|basic|forever|to (list|submit))|submit (for|it for) free|list (for|it for) free|\$\s?0\b|100% free|always free|free, always/i;
const PAID_ONLY = /\b(?:paid only|no free (?:plan|listing|submission|tier)|(?:listing|submission|launch) (?:requires?|costs?) (?:a )?(?:payment|fee)|payment (?:is )?required (?:to|for) (?:submit|list|launch))\b/i;
let checking: Promise<{ checked: number }> | undefined;
let checkingSite: number | null = null;

export function verdictFor(form: any, terms: any): { verdict: Verdict; reason: string } {
  const challenge = form?.challenge !== "none" ? form?.challenge : terms?.challenge !== "none" ? terms?.challenge : null;
  if (challenge) return { verdict: "blocked", reason: `Security check (${challenge}) on the site. It is never bypassed, so the site is not automated.` };
  // Arithmetic prompts and honeypots are anti-spam controls even when the
  // browser challenge detector does not classify them as CAPTCHA widgets.
  if (/(?:quick|security|spam|human) (?:check|question)|what is \d+\s*[+×x*\-]\s*\d+|helps? us block spam/i.test(form?.text || "")) {
    return { verdict: "blocked", reason: "The submit page has an anti-spam question. It requires a person and is not automated." };
  }
  const flags: string[] = (terms?.flags || []).map((f: any) => f.flag);
  if (flags.includes("forbids_automation")) return { verdict: "blocked", reason: "The terms forbid bots or automated submissions." };
  const freePlan = FREE_PLAN.test(`${form?.text || ""} ${terms?.text || ""}`);
  if (flags.includes("paid") && !freePlan) {
    if (PAID_ONLY.test(`${form?.text || ""} ${terms?.text || ""}`)) return { verdict: "blocked", reason: "Only paid plans were found. Free plans only, so the site is not used." };
    return { verdict: "needs_review", reason: "Payment or paid upgrades were mentioned. A person must confirm whether a free listing exists." };
  }
  if (flags.includes("badge_or_reciprocal")) return { verdict: "needs_review", reason: "The terms mention a badge or link back." };
  if (flags.includes("captcha")) return { verdict: "needs_review", reason: "CAPTCHA mentioned on the site. Automation stops if it appears." };
  if (flags.includes("account_required")) return { verdict: "needs_review", reason: "An account is needed. Sign-up needs staff OK." };
  const forms = ((form?.forms || []) as any[]).filter((f) => {
    const fields = (f.fields || []).filter((x: any) => x.visible);
    const names = fields.map((x: any) => [x.name, x.label, x.placeholder].filter(Boolean).join(" ")).join(" ");
    const action = String(f.action || "");
    const buttons = (f.submit || []).map((x: any) => x.text || "").join(" ");
    return fields.length >= 3 && !/^mailto:/i.test(action)
      && /(?:url|website|site link|product link)/i.test(names)
      && /(?:name|title)/i.test(names)
      && /(?:description|about|summary|tagline)/i.test(names)
      && !/(?:sign ?up|register|log ?in|contact|subscribe)/i.test(buttons);
  });
  if (forms.length) {
    const fields = Math.max(...forms.map((f) => f.fields.filter((x: any) => x.visible).length));
    if(!terms?.text?.trim())return {verdict:"needs_review",reason:"No readable terms. Confirm submission and automation permissions."};
    return { verdict: "ready_to_map", reason: `Website submission form with ${fields} fields and no explicit prohibition detected${flags.includes("paid") ? "; paid upgrades exist, so map the free plan only" : ""}. Map the form; staff then decides on automation.` };
  }
  return { verdict: "needs_review", reason: "No usable website submission form found. Locate the actual submit page and check its rules." };
}

async function checkOne(siteId: number, actor: string) {
  checkingSite = siteId;
  await execute("INSERT OR IGNORE INTO backlink_discovery_candidates (site_id, stage) VALUES (?, 'added')", [siteId]);
  const previous = await queryOne<{ verdict: Verdict | null }>("SELECT verdict FROM backlink_discovery_candidates WHERE site_id = ?", [siteId]);
  await execute("UPDATE backlink_discovery_candidates SET stage = 'checking' WHERE site_id = ?", [siteId]);
  let form: any = null, terms: any = null, outcome: { verdict: Verdict; reason: string };
  try {
    form = await inspectForm(siteId, undefined, actor,true);
    if(form.http_status!==200)throw Error("No readable public submission page");
    terms = form.challenge === "none" ? await readSitePage(siteId, undefined, actor,true) : { challenge: "none", flags: [] };
    outcome = verdictFor(form, terms);
  } catch (error) {
    if (previous?.verdict) {
      await execute("UPDATE backlink_discovery_candidates SET stage = 'checked' WHERE site_id = ?", [siteId]);
      await logActivity("backlink_sites", siteId, "FREE_SITE_RECHECK_FAILED", actor, { reason: error instanceof Error ? error.message.slice(0, 160) : "unknown error" });
      return;
    }
    outcome = { verdict: "needs_review", reason: `Automatic check failed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}` };
  }
  const fields = Math.max(0, ...((form?.forms || []) as any[]).map((f) => (f.fields || []).filter((x: any) => x.visible).length));
  await execute(`UPDATE backlink_discovery_candidates SET stage = 'checked', page_challenge = ?, form_count = ?, field_count = ?, terms_url = ?, terms_flags = ?,
    verdict = ?, verdict_reason = ?, checked_at = CURRENT_TIMESTAMP WHERE site_id = ?`,
  [form?.challenge ?? null, form?.forms?.length ?? null, form ? fields : null, terms?.url ?? null,
    JSON.stringify((terms?.flags || []).map((f: any) => f.flag)), outcome.verdict, outcome.reason, siteId]);
  const site = await BacklinkRegistry.get(siteId).catch(() => null);
  if (site) {
    const line = `Auto-check ${new Date().toISOString().slice(0, 10)}: ${outcome.verdict.replace(/_/g, " ")}. ${outcome.reason}`;
    await BacklinkRegistry.update(siteId, { notes: `${line}\n${(site.notes || "").replace(/^Auto-check \d{4}-\d{2}-\d{2}:[^\n]*\n?/, "")}` }, actor, false);
  }
  await logActivity("backlink_sites", siteId, "FREE_SITE_CHECKED", actor, { verdict: outcome.verdict });
  // Paid-only sites are excluded for good (free plans only). Other blocked sites
  // (security check, terms) stay recorded as manual-action sites, never deleted.
  if (outcome.verdict === "blocked" && /only paid plans/i.test(outcome.reason)) {
    await BacklinkRegistry.exclude(siteId, outcome.reason, actor);
  }
}

/** True while a candidate check holds the engine browser. */
export function discoveryBusy() { return !!checking; }

/** Checks the given candidates, or every finder candidate not checked yet (up to 10). One check at a time. */
export function checkCandidates(siteIds: number[] | undefined, actor: string) {
  checking ??= (async () => {
    let ids = siteIds?.filter((n) => Number.isInteger(n) && n > 0).slice(0, 10);
    if (!ids?.length) {
      ids = (await queryAll<{ id: number }>(`SELECT s.id FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id = s.id
        WHERE s.notes LIKE '%Free-site candidate%' AND (c.id IS NULL OR c.stage != 'checked') ORDER BY s.id DESC LIMIT 10`)).map((r) => r.id);
    }
    for (const id of ids) await execute("INSERT OR IGNORE INTO backlink_discovery_candidates (site_id, stage) VALUES (?, 'added')", [id]);
    let checked=0,failed=0;
    for(const id of ids) {
      try{await checkOne(id,actor);checked++;}
      catch{failed++;await logActivity("backlink_site",id,"DISCOVERY_CHECK_FAILED",actor,{});}
    }
    return {checked,failed};
  })().finally(() => { checking = undefined; checkingSite = null; });
  return checking;
}

/** Finder runs and candidates with their check results, for the dashboard and MCP. */
export async function discoveryStatus() {
  // Sites the finder added before runs were recorded still show as candidates.
  await execute(`INSERT OR IGNORE INTO backlink_discovery_candidates (site_id, stage, created_at)
    SELECT id, 'added', created_at FROM backlink_sites WHERE notes LIKE '%Free-site candidate%'`);
  const runs = await queryAll("SELECT id, actor, status, scanned, matched, already_known, added, error, started_at, finished_at FROM backlink_discovery_runs ORDER BY id DESC LIMIT 10");
  const candidates = (await queryAll<any>(`SELECT c.*, s.name, s.domain, s.url, s.automation_policy, s.publish_config_json IS NOT NULL AND s.publish_config_json != '' AS has_form_mapping,
    EXISTS(SELECT 1 FROM backlink_publications p WHERE p.site_id=s.id AND p.mode='live' AND p.status IN ('PUBLISHED','SUBMITTED_PENDING_REVIEW')) AS has_live_submission
    FROM backlink_discovery_candidates c JOIN backlink_sites s ON s.id = c.site_id ORDER BY c.id DESC LIMIT 60`))
    .map((c) => ({ ...c, terms_flags: c.terms_flags ? JSON.parse(c.terms_flags) : [], has_form_mapping: !!c.has_form_mapping, has_live_submission: !!c.has_live_submission,
      automated: c.automation_policy && c.automation_policy !== "manual" && c.verdict === "ready_to_map",
      automation_suspended: c.automation_policy && c.automation_policy !== "manual" && c.verdict !== "ready_to_map" }));
  const totals=await queryOne(`SELECT COUNT(*) candidates, COALESCE(SUM(c.stage!='checked'),0) waiting_check,
    COALESCE(SUM(c.verdict='ready_to_map'),0) ready_to_map,COALESCE(SUM(c.verdict='needs_review'),0) needs_review,
    COALESCE(SUM(c.verdict='blocked'),0) blocked,COALESCE(SUM(s.automation_policy!='manual' AND c.verdict='ready_to_map'),0) automated
    FROM backlink_discovery_candidates c JOIN backlink_sites s ON s.id=c.site_id`);
  return {
    source: CATALOG, finding: !!running, checking: !!checking, checking_site_id: checkingSite,
    summary: totals,
    rules: ["Live in the catalog and checked in the last 90 days", "Free plan only (no paid or free-with-conditions listings)", "No CAPTCHA, badge, phone, invitation or revenue proof",
      "Accepts SaaS or web apps, any audience or B2B", "Global or Sri Lanka", "Website must answer and not be parked", `New domains only, ${MAX_ADDITIONS} per run`, "Staff source lists are checked the same way"],
    runs, candidates,
  };
}
