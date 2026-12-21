import { atomicBatch, queryAll } from "../../db/database.js";
import { isPaidOnly, sqlNow } from "./common.js";

export type Decision = "eligible" | "verify" | "manual" | "rejected";
const unsafe =
  /\b(casino|gambling|payday loans?|buy backlinks?|link farm|adult dating|domain for sale|link exchange|guest post packages?)\b/i;
const mismatch =
  /NOT ELIGIBLE|NO FITTING CATEGORY|NOT WORKABLE|DO NOT (?:POST|SUBMIT)|posted by hand|already submitted|not a listing|no public API|contact form|automation prohibited|prohibits using|SUBMISSION UNCERTAIN|not used\.|already listed|anti-spam question/i;

// A score orders the queue. It never grants permission.
export function policyHold(s: any): string | null {
  if (s.excluded_at || !s.enabled) return "Excluded or disabled";
  if (isPaidOnly(s.cost) || s.backlink_availability === "no")
    return "Paid-only or no website links";
  if (s.occupied) return "Existing listing or active submission";
  if (unsafe.test([s.domain, s.name, s.category].join(" ")))
    return "Spam or unsuitable subject";
  if (
    s.human_status_blocked ||
    ["needs_human", "blocked"].includes(s.login_status)
  )
    return "Account or human verification required";
  if (
    s.verdict === "blocked" ||
    /forbids_automation|captcha|badge_or_reciprocal|account_required/i.test(
      s.terms_flags || "",
    )
  )
    return "Platform restrictions or verification required";
  if (mismatch.test(String(s.notes || "")))
    return "Existing staff check rules out automatic submission";
  if (
    s.challenge_status &&
    !["unknown", "none", "clear"].includes(s.challenge_status)
  )
    return "Security challenge requires a person";
  return null;
}

export function qualify(s: any, eligible = false) {
  const signals: Record<string, number> = {};
  const subject = [s.name, s.category, s.domain].join(" ");
  if (/\.lk$/i.test(s.domain)) signals.local = 15;
  if (/procurement|b2b|supplier|tenders?|business|software|saas/i.test(subject))
    signals.topical = 20;
  if (
    /directory|listing|classified|launch|startup|marketplace|resource|partners?/i.test(
      subject,
    )
  )
    signals.placement = 15;
  if (/^https:\/\//.test(s.url)) signals.https = 5;
  if (
    /\bfree\b/i.test(s.cost || "") &&
    !isPaidOnly(s.cost) &&
    !/verify|unknown/i.test(s.cost)
  )
    signals.free = 10;
  if (s.verdict === "ready_to_map" && s.field_count >= 3) signals.form = 10;
  if (
    s.terms_url &&
    !/forbids_automation|account_required|badge_or_reciprocal|captcha/.test(
      s.terms_flags || "",
    )
  )
    signals.terms = 10;
  if (s.automation_confirmed_at && s.first_live_approved_at)
    signals.approval = 15;
  if (s.indexability === "noindex") signals.noindex = -25;
  const score = Math.min(
    100,
    Math.max(
      0,
      Object.values(signals).reduce((a, b) => a + b, 0),
    ),
  );
  const hold = policyHold(s);
  let decision: Decision = "verify",
    reason = "Confirm a public listing form, free terms and site permission";
  if (hold) {
    decision = /account|human|verification|security|staff/i.test(hold)
      ? "manual"
      : "rejected";
    reason = hold;
  } else if (/partner|resource|outreach/i.test(s.category || "")) {
    decision = "manual";
    reason = "Editorial review and consent required before outreach";
  } else if (eligible) {
    decision = "eligible";
    reason = "Schedule and publication checks passed for selection";
  } else if (s.indexability === "noindex") {
    decision = "manual";
    reason = "Page explicitly disallows indexing";
  } else if (s.verdict_reason || s.review_reason)
    reason = String(s.review_reason || s.verdict_reason).slice(0, 320);
  else if (!signals.placement && !signals.topical) {
    decision = "manual";
    reason = "No clear topical or placement evidence";
  }
  return { score, signals, decision, reason };
}

export async function refreshQualifications(eligibleIds: number[]) {
  const ids = new Set(eligibleIds);
  const rows =
    await queryAll(`SELECT s.id,s.domain,s.name,s.category,s.url,s.notes,s.enabled,s.excluded_at,s.login_status,
      s.human_status_blocked,s.challenge_status,s.backlink_availability,s.cost,s.automation_confirmed_at,s.first_live_approved_at,
      c.verdict,c.verdict_reason,c.terms_flags,c.terms_url,c.evidence,c.field_count,r.reason review_reason,
      EXISTS(SELECT 1 FROM backlink_links l WHERE l.site_id=s.id AND l.status IN ('LOST','EXPIRED')) needs_update,
      (SELECT indexability FROM backlink_links l WHERE l.site_id=s.id ORDER BY id DESC LIMIT 1) indexability,
      EXISTS(SELECT 1 FROM backlink_links l WHERE l.site_id=s.id) OR EXISTS(SELECT 1 FROM backlink_publications p
        WHERE p.site_id=s.id AND p.mode='live' AND p.status IN ('QUEUED','PUBLISHING','RETRY','SUBMITTED_PENDING_REVIEW','PUBLISHED','NEEDS_REVIEW','NEEDS_HUMAN','AWAITING_MANUAL')) occupied
    FROM backlink_sites s LEFT JOIN backlink_discovery_candidates c ON c.site_id=s.id
    LEFT JOIN backlink_autonomy_reviews r ON r.site_id=s.id`);
  const batch: Array<[string, any[]]> = [];
  const counts: Record<Decision, number> = {
    eligible: 0,
    manual: 0,
    verify: 0,
    rejected: 0,
  };
  const at = sqlNow();
  for (const s of rows) {
    const q = qualify(s, ids.has(s.id));
    counts[q.decision]++;
    batch.push([
      `INSERT INTO backlink_qualification(site_id,domain,score,decision,reason,signals_json,source,checked_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET domain=excluded.domain,score=excluded.score,
      decision=excluded.decision,reason=excluded.reason,signals_json=excluded.signals_json,source=excluded.source,checked_at=excluded.checked_at`,
      [
        s.id,
        s.domain,
        q.score,
        q.decision,
        q.reason,
        JSON.stringify({
          ...q.signals,
          indexability: s.indexability || "unknown",
        }),
        s.evidence || "registry",
        at,
      ],
    ]);
    if (
      !policyHold(s) &&
      !s.occupied &&
      /partner|resource|outreach/i.test(s.category || "")
    ) {
      batch.push([
        "INSERT OR IGNORE INTO backlink_outreach(site_id,kind,draft) VALUES(?,?,?)",
        [
          s.id,
          "resource suggestion",
          "Hello, would TenderHub.lk be useful to visitors of " +
            s.domain +
            " who need to find public and private tender notices in Sri Lanka? You can review the service at https://tenderhub.lk/. Please include it only if it fits your editorial guidelines.",
        ],
      ]);
    } else if (s.occupied && s.enabled && !s.excluded_at && s.needs_update) {
      batch.push([
        "INSERT OR IGNORE INTO backlink_outreach(site_id,kind,draft) VALUES(?,?,?)",
        [
          s.id,
          "listing update",
          "Review the existing TenderHub.lk listing and correct its website field to https://tenderhub.lk/ only with the listing owner's permission. Do not create a duplicate.",
        ],
      ]);
    }
  }
  await atomicBatch(batch);
  return counts;
}
