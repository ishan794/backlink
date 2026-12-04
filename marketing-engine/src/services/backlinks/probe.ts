import axios from "axios";
import { execute } from "../../db/database.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkNetwork, httpOptions } from "./network.js";
import { logActivity, sqlNow } from "./common.js";

export type ChallengeKind = "none" | "cloudflare_challenge" | "cloudflare_block" | "turnstile" | "recaptcha" | "hcaptcha" | "captcha_other" | "access_denied";

export interface ProbeClassification {
  reachable: boolean;
  cloudflare: boolean;
  challenge: ChallengeKind;
  loginForm: boolean;
  outcome: "ok" | "needs_human" | "blocked" | "unreachable" | "error";
  reason: string;
}

/**
 * Pure classification of one HTTP response. Detection only: when a challenge
 * is present the engine stops and asks a person; it never tries to solve it.
 */
export function classifyResponse(input: { status: number; headers: Record<string, string | string[] | undefined>; body: string }): ProbeClassification {
  const h = (name: string) => String(input.headers[name] ?? input.headers[name.toLowerCase()] ?? "").toLowerCase();
  const body = input.body.slice(0, 400_000);
  const low = body.toLowerCase();

  const cloudflare = Boolean(h("cf-ray")) || h("server").includes("cloudflare") || /cdn-cgi\/challenge-platform|__cf_chl_|cf-browser-verification/i.test(body);
  const cfMitigated = h("cf-mitigated") === "challenge";
  const cfChallengePage = /<title>\s*just a moment\.\.\.\s*<\/title>|challenge-platform\/h\/[bg]\/orchestrate|cf-chl-widget|id="challenge-form"|enable javascript and cookies to continue/i.test(body);
  const cfBlock = cloudflare && /sorry, you have been blocked|error code:?\s*1020|attention required! \| cloudflare/i.test(body);

  let challenge: ChallengeKind = "none";
  if (cfBlock) challenge = "cloudflare_block";
  else if (cfMitigated || (cloudflare && cfChallengePage)) challenge = "cloudflare_challenge";
  else if (/challenges\.cloudflare\.com\/turnstile|class="cf-turnstile"/i.test(body)) challenge = "turnstile";
  else if (/google\.com\/recaptcha|class="g-recaptcha"|grecaptcha\./i.test(body)) challenge = "recaptcha";
  else if (/hcaptcha\.com\/1\/api\.js|class="h-captcha"/i.test(body)) challenge = "hcaptcha";
  else if (/<(input|img|div)[^>]+captcha/i.test(body)) challenge = "captcha_other";
  else if ((input.status === 403 || input.status === 429) && /access denied|forbidden|bot|automated/i.test(low)) challenge = "access_denied";

  const loginForm = /<input[^>]+type=["']?password/i.test(body);
  const reachable = input.status > 0 && input.status < 500;

  let outcome: ProbeClassification["outcome"];
  let reason: string;
  if (!reachable) { outcome = "unreachable"; reason = `HTTP ${input.status}`; }
  else if (challenge === "cloudflare_block" || challenge === "access_denied") { outcome = "blocked"; reason = `Site refused automated access (${challenge}). A person must use the site directly.`; }
  else if (challenge !== "none") {
    // Form CAPTCHAs on a page that otherwise loaded are common on sign-up
    // pages; they still require a person at submit time.
    outcome = "needs_human"; reason = `Security check present (${challenge}). Paused for authorised human verification.`;
  } else if (input.status >= 400) { outcome = "error"; reason = `HTTP ${input.status}`; }
  else { outcome = "ok"; reason = loginForm ? "Page reachable; login form detected." : "Page reachable."; }

  return { reachable, cloudflare, challenge, loginForm, outcome, reason };
}

export class BacklinkProbe {
  /** Inspect availability and security requirements of a site's login (or home) page. */
  static async probeSite(siteId: number, actor = "SYSTEM") {
    const site = await BacklinkRegistry.get(siteId);
    const egressIp = await BacklinkNetwork.assertHealthy();
    const target = site.login_url || site.registration_url || site.url;
    const started = Date.now();
    let status = 0;
    let classification: ProbeClassification;
    try {
      const res = await axios.get(target, httpOptions());
      status = res.status;
      classification = classifyResponse({ status: res.status, headers: res.headers as any, body: String(res.data || "") });
    } catch (e) {
      const err = e as any;
      classification = { reachable: false, cloudflare: false, challenge: "none", loginForm: false, outcome: "unreachable", reason: `${err.code || ""} ${err.message || "request failed"}`.trim().slice(0, 300) };
    }
    const duration = Date.now() - started;

    await execute(
      `INSERT INTO backlink_verifications (site_id, kind, outcome, http_status, cloudflare, challenge, login_form, egress_ip, detail, duration_ms)
       VALUES (?, 'probe', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [siteId, classification.outcome, status || null, classification.cloudflare ? 1 : 0, classification.challenge, classification.loginForm ? 1 : 0, egressIp, `${target} — ${classification.reason}`, duration]);
    await execute(
      `UPDATE backlink_sites SET cloudflare_status = ?, challenge_status = ?, last_verified_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [classification.cloudflare ? "protected" : "not_detected", classification.challenge === "none" ? "none" : classification.challenge,
        sqlNow(), classification.outcome === "ok" ? null : classification.reason, siteId]);
    await logActivity("backlink_site", siteId, "SITE_PROBED", actor, { outcome: classification.outcome, http: status, challenge: classification.challenge });
    return { site_id: siteId, url: target, http_status: status, duration_ms: duration, egress_ip: egressIp, ...classification };
  }
}
