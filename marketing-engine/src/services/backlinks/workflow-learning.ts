import type { Page } from "playwright-core";
import { execute, queryAll, queryOne } from "../../db/database.js";
import { BacklinkError, logActivity, sqlNow } from "./common.js";
import { identifyVerification } from "./verification-identification.js";

/**
 * Workflow learning for the human verification browser.
 *
 * While a person signs in or registers, each page they reach is described by
 * its structure: address (origin + path, no query string), the visible form
 * fields (selector, type, label) and buttons. Field values, cookies, query
 * strings and typed text are never read or stored. Pages on another domain
 * (e.g. Google sign-in) are recorded only as "third-party sign-in".
 *
 * A recorded workflow stays "observed" until a person reviews it; selectors
 * without a stable id/name are marked uncertain.
 */
export type StepRole = "login" | "register" | "code_entry" | "email_confirmation" | "security_check" | "third_party_sign_in" | "listing_form" | "signed_in" | "page";
export interface WorkflowField { selector: string; tag: string; type: string; label: string; required: boolean; uncertain: boolean; human_only: boolean }
export interface WorkflowButton { selector: string; text: string; uncertain: boolean }
export interface WorkflowStep {
  at: string; url: string; title: string; role: StepRole; uncertain: boolean;
  fields: WorkflowField[]; buttons: WorkflowButton[]; signature: string;
}

const CAPTCHA_FRAME = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile/i;

export async function observeStep(page: Page, siteDomain: string): Promise<WorkflowStep | null> {
  let u: URL;
  try { u = new URL(page.url()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^www\./, "");
  const url = u.origin + u.pathname;
  const at = sqlNow();
  if (host !== siteDomain && !host.endsWith("." + siteDomain)) {
    // Another site's sign-in page: record where the person went, nothing else.
    return { at, url, title: "", role: "third_party_sign_in", uncertain: false, fields: [], buttons: [], signature: "3p:" + url };
  }
  const captcha = page.frames().some(f => CAPTCHA_FRAME.test(f.url()));
  const verification = await identifyVerification(page).catch(() => null);
  const shape = await page.evaluate(() => {
    const visible = (e: Element) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.display !== "none" && s.visibility !== "hidden"; };
    const esc = (v: string) => (window as any).CSS?.escape ? (window as any).CSS.escape(v) : v.replace(/["\\]/g, "\\$&");
    const unique = (sel: string) => { try { return document.querySelectorAll(sel).length === 1; } catch { return false; } };
    const pick = (e: Element): { selector: string; uncertain: boolean } => {
      const tag = e.tagName.toLowerCase();
      const id = e.getAttribute("id");
      if (id && !/\d{4,}|^:r|^radix|^headlessui/i.test(id) && unique("#" + esc(id))) return { selector: "#" + esc(id), uncertain: false };
      for (const attr of ["name", "data-testid", "aria-label", "placeholder"]) {
        const v = e.getAttribute(attr);
        if (v && v.length < 80) { const sel = `${tag}[${attr}="${v.replace(/"/g, '\\"')}"]`; if (unique(sel)) return { selector: sel, uncertain: attr === "placeholder" || attr === "aria-label" }; }
      }
      if (tag === "button" || tag === "a") {
        const text = (e as HTMLElement).innerText.trim().replace(/\s+/g, " ").slice(0, 40);
        if (text) return { selector: `${tag}:has-text("${text.replace(/"/g, '\\"')}")`, uncertain: true };
      }
      const parent = e.parentElement; const same = parent ? Array.from(parent.children).filter(c => c.tagName === e.tagName) : [];
      return { selector: `${tag}:nth-of-type(${same.indexOf(e) + 1})`, uncertain: true };
    };
    const labelOf = (e: HTMLInputElement) => {
      const l = (e.labels && e.labels[0]?.innerText) || e.getAttribute("aria-label") || e.placeholder || e.name || "";
      return l.replace(/\s+/g, " ").trim().slice(0, 80);
    };
    const inputs = Array.from(document.querySelectorAll("input, select, textarea")).filter(e => visible(e) && !["hidden", "submit", "button", "image", "reset"].includes((e as HTMLInputElement).type)).slice(0, 40);
    const fields = inputs.map(e => {
      const i = e as HTMLInputElement; const p = pick(e);
      // Values are never read: only the field's kind and label.
      return { selector: p.selector, tag: e.tagName.toLowerCase(), type: (i.type || e.tagName).toLowerCase(), label: labelOf(i), required: !!i.required, uncertain: p.uncertain,
        human_only: i.type === "password" || i.autocomplete === "one-time-code" || /otp|code|pin/i.test(i.name + " " + i.id + " " + labelOf(i)) };
    });
    const buttons = Array.from(document.querySelectorAll("button, input[type=submit], [role=button]")).filter(visible).slice(0, 15).map(e => {
      const p = pick(e); const text = ((e as HTMLElement).innerText || (e as HTMLInputElement).value || "").replace(/\s+/g, " ").trim().slice(0, 40);
      return { selector: p.selector, text, uncertain: p.uncertain };
    });
    const pageText = (document.querySelector("main") as HTMLElement || document.body).innerText.slice(0, 4000);
    const signedIn = Array.from(document.querySelectorAll("a, button")).some(e => visible(e) && /^\s*(log ?out|sign ?out)\s*$/i.test((e as HTMLElement).innerText));
    return { title: document.title.slice(0, 120), fields, buttons, signedIn, registerHint: /sign ?up|create (an |your )?account|register/i.test(document.title + " " + pageText.slice(0, 600)) };
  });
  const passwords = shape.fields.filter(f => f.type === "password").length;
  let role: StepRole = "page";
  if (captcha) role = "security_check";
  else if (verification && verification.kind === "email_verification" && verification.method === "link") role = "email_confirmation";
  else if (verification && ["login_otp", "email_verification", "ambiguous"].includes(verification.kind)) role = "code_entry";
  else if (passwords >= 2 || (passwords === 1 && shape.registerHint && shape.fields.length >= 3)) role = "register";
  else if (passwords === 1) role = "login";
  else if (shape.signedIn && shape.fields.length >= 3) role = "listing_form";
  else if (shape.signedIn) role = "signed_in";
  else if (shape.fields.length >= 3) role = "listing_form";
  const uncertain = role === "page" || shape.fields.some(f => f.uncertain);
  const signature = [url, role, ...shape.fields.map(f => f.selector)].join("|");
  return { at, url, title: shape.title, role, uncertain, fields: shape.fields, buttons: shape.buttons, signature };
}

/** Save what was observed. "complete" only when the session really saved. */
export async function saveWorkflow(siteId: number, steps: WorkflowStep[], sessionSaved: boolean, actor: string) {
  if (!steps.length) return;
  const existing = await queryOne<any>("SELECT session_saved, status FROM backlink_workflows WHERE site_id = ?", [siteId]);
  // An unfinished attempt never replaces a workflow that ended in a saved session.
  if (existing?.session_saved && !sessionSaved) return;
  const uncertain = steps.filter(s => s.uncertain).length;
  const clean = steps.map(({ signature, ...s }) => s);
  await execute(
    `INSERT INTO backlink_workflows (site_id, steps_json, step_count, uncertain_count, status, session_saved, observed_by, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(site_id) DO UPDATE SET steps_json = excluded.steps_json, step_count = excluded.step_count, uncertain_count = excluded.uncertain_count,
       status = excluded.status, session_saved = excluded.session_saved, observed_by = excluded.observed_by, observed_at = excluded.observed_at,
       reviewed_by = NULL, reviewed_at = NULL`,
    [siteId, JSON.stringify(clean), steps.length, uncertain, sessionSaved ? "observed" : "incomplete", sessionSaved ? 1 : 0, actor, sqlNow()]);
  await logActivity("backlink_site", siteId, "WORKFLOW_OBSERVED", actor, { steps: steps.length, uncertain, session_saved: sessionSaved });
}

export async function listWorkflows() {
  const rows = await queryAll<any>(`SELECT w.*, s.name, s.domain FROM backlink_workflows w JOIN backlink_sites s ON s.id = w.site_id ORDER BY w.observed_at DESC`);
  return rows.map(r => ({ site_id: r.site_id, name: r.name, domain: r.domain, status: r.status, session_saved: !!r.session_saved, step_count: r.step_count,
    uncertain_count: r.uncertain_count, observed_by: r.observed_by, observed_at: r.observed_at, reviewed_by: r.reviewed_by, reviewed_at: r.reviewed_at,
    steps: JSON.parse(r.steps_json || "[]") }));
}

/** A person checked the recorded steps. Only a workflow that ended in a saved session can be reviewed. */
export async function reviewWorkflow(siteId: number, actor: string) {
  const row = await queryOne<any>("SELECT session_saved FROM backlink_workflows WHERE site_id = ?", [siteId]);
  if (!row) throw new BacklinkError("No workflow was observed for this website.", 404);
  if (!row.session_saved) throw new BacklinkError("This workflow did not end in a saved session. Finish the sign-in in the browser first.", 409);
  await execute("UPDATE backlink_workflows SET status = 'reviewed', reviewed_by = ?, reviewed_at = ? WHERE site_id = ?", [actor, sqlNow(), siteId]);
  await logActivity("backlink_site", siteId, "WORKFLOW_REVIEWED", actor);
  return { site_id: siteId, status: "reviewed" };
}
