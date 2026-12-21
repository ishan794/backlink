import { permitted, retryAfter } from "./public-web.js";
import fs from "fs";
import path from "path";
import axios from "axios";
import { CONFIG } from "../../config/env.js";
import type { SiteSecret } from "./credentials.js";
import { httpOptions } from "./network.js";
import { launchBrowser, newSiteContext, pageChallenge, settleAfterSubmit } from "./browser.js";
import type { Page } from "playwright-core";
import { BacklinkError } from "./common.js";
import { emergencyStopped } from "./autonomy-stop.js";
import { findTenderHubLinks } from "./monitor.js";
import { classifyResponse } from "./probe.js";

export interface PublishContext {
  site: any;
  content: any;
  secret: SiteSecret | null;
  mode: "test" | "live";
}

export type PublishStatus = "PUBLISHED" | "SUBMITTED_PENDING_REVIEW" | "DRY_RUN";
export interface PublishResult { status: PublishStatus; liveUrl?: string | null; externalId?: string | null; artifactPath?: string | null; detail: string }

/** A failed attempt. `retryable` for transient errors; `ambiguous` when the site may already have accepted the content. */
export class PublishError extends Error {
  constructor(message: string, public readonly retryable = false, public readonly ambiguous = false, public readonly needsHuman = false, public readonly retryMs = 0) {
    super(message);
    this.name = "PublishError";
  }
}

export interface Publisher {
  name: string;
  /** Read-only checks: authentication, page access, field availability. */
  preflight(ctx: PublishContext): Promise<string[]>;
  publish(ctx: PublishContext): Promise<PublishResult>;
}

export function artifactFile(siteId: number, name: string) {
  const dir = path.join(CONFIG.BACKLINK_ARTIFACTS_DIR, `site-${siteId}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${name}`);
}

/** Body text with the backlink placed once, as natural anchor text. */
export function markdownBody(content: any): string {
  return `${content.description}\n\nMore details: [${content.anchor_text}](${content.target_url})`;
}

function tagsOf(content: any, max: number): string[] {
  return String(content.tags || "").split(",").map((t) => t.trim().toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean).slice(0, max);
}

function apiFailure(platform: string, err: any): PublishError {
  const status = err?.response?.status;
  if (!err?.response) {
    // No response to a create call: it may have gone through.
    const notSent = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"].includes(err?.code);
    return new PublishError(`${platform} did not answer (${err?.code || err?.message}).${notSent ? "" : " Check the account before retrying."}`, notSent, !notSent);
  }
  return new PublishError(`${platform} returned HTTP ${status}.`, status === 429, status >= 500, status === 401 || status === 403, retryAfter(err.response.headers?.["retry-after"]));
}

// ---------------------------------------------------------------------------
// dev.to — official Forem API (https://developers.forem.com/api/v1)
// ---------------------------------------------------------------------------
const devto: Publisher = {
  name: "devto",
  async preflight({ secret }) {
    if (!secret?.api_token) throw new PublishError("dev.to needs an API key (Settings → Extensions).", false, false, true);
    const res = await axios.get("https://dev.to/api/users/me", httpOptions({ maxRedirects:0, headers: { "api-key": secret.api_token, Accept: "application/vnd.forem.api-v1+json" }, responseType: "json", transformResponse: undefined }));
    if (res.status === 401) throw new PublishError("dev.to rejected the API key.", false, false, true);
    if (res.status !== 200) throw new PublishError(`dev.to account check returned HTTP ${res.status}.`, res.status >= 500);
    return [`Authenticated to dev.to as @${(res.data as any)?.username}`];
  },
  async publish({ site, content, secret, mode }) {
    const payload = { article: { title: content.title, body_markdown: markdownBody(content), published: true, tags: tagsOf(content, 4) } };
    if (mode === "test") {
      const file = artifactFile(site.id, "devto-payload.json");
      fs.writeFileSync(file, JSON.stringify(payload, null, 2));
      return { status: "DRY_RUN", artifactPath: file, detail: "Test mode: payload prepared, nothing sent to dev.to." };
    }
    try {
      const res = await axios.post("https://dev.to/api/articles", payload, { ...httpOptions({ maxRedirects:0, responseType: "json", transformResponse: undefined }), validateStatus: (s) => s < 300,
        headers: { "api-key": secret!.api_token!, "Content-Type": "application/json", Accept: "application/vnd.forem.api-v1+json", "User-Agent": CONFIG.BACKLINK_USER_AGENT } });
      return { status: "PUBLISHED", liveUrl: (res.data as any).url, externalId: String((res.data as any).id), detail: "Published through the dev.to API." };
    } catch (e) { throw apiFailure("dev.to", e); }
  },
};

// ---------------------------------------------------------------------------
// Hashnode — official GraphQL API (https://gql.hashnode.com)
// ---------------------------------------------------------------------------
async function hashnodeGql(token: string, query: string, variables: Record<string, unknown>) {
  const res = await axios.post("https://gql.hashnode.com", { query, variables }, { ...httpOptions({ maxRedirects:0, responseType: "json", transformResponse: undefined }),
    headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": CONFIG.BACKLINK_USER_AGENT } });
  if (res.status === 401) throw new PublishError("Hashnode rejected the access token.", false, false, true);
  if (res.status !== 200) throw new PublishError(`Hashnode returned HTTP ${res.status}.`, res.status === 429, res.status >= 500, false, retryAfter(res.headers?.["retry-after"]));
  const body = res.data as any;
  if (body.errors?.length) throw new PublishError(`Hashnode: ${body.errors[0].message}`.slice(0, 300));
  return body.data;
}

const hashnode: Publisher = {
  name: "hashnode",
  async preflight({ secret }) {
    if (!secret?.api_token) throw new PublishError("Hashnode needs a personal access token.", false, false, true);
    if (!secret.extra?.publication_id) throw new PublishError("Hashnode needs the publication ID (credential extra.publication_id).");
    const data = await hashnodeGql(secret.api_token, "query { me { username } }", {});
    return [`Authenticated to Hashnode as @${data?.me?.username}`];
  },
  async publish({ site, content, secret, mode }) {
    const input = {
      title: content.title, contentMarkdown: markdownBody(content), publicationId: secret!.extra!.publication_id,
      tags: tagsOf(content, 4).map((slug) => ({ slug, name: slug })),
    };
    if (mode === "test") {
      const file = artifactFile(site.id, "hashnode-payload.json");
      fs.writeFileSync(file, JSON.stringify(input, null, 2));
      return { status: "DRY_RUN", artifactPath: file, detail: "Test mode: payload prepared, nothing sent to Hashnode." };
    }
    try {
      const data = await hashnodeGql(secret!.api_token!, "mutation($input: PublishPostInput!) { publishPost(input: $input) { post { id url } } }", { input });
      return { status: "PUBLISHED", liveUrl: data.publishPost.post.url, externalId: data.publishPost.post.id, detail: "Published through the Hashnode API." };
    } catch (e) { if (e instanceof PublishError) throw e; throw apiFailure("Hashnode", e); }
  },
};

const CURLSHIP_ORIGIN = "https://curlship.com";

function tenderHubUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const target = new URL(value);
    return ["tenderhub.lk", "www.tenderhub.lk"].includes(target.hostname) ? target : null;
  } catch {
    return null;
  }
}

function isTenderHubHome(value: unknown) {
  const target = tenderHubUrl(value);
  return target?.protocol === "https:" && !target.username && !target.password && !target.port && target.pathname === "/";
}

function curlShipPayload({ site, content }: PublishContext) {
  let cfg;
  try {
    cfg = JSON.parse(site.publish_config_json || "null");
  } catch {
    throw new PublishError("CurlShip publication configuration is invalid.");
  }
  const email = typeof cfg?.contact_email === "string" ? cfg.contact_email.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new PublishError("Set publish_config.contact_email to the public TenderHub business contact for CurlShip.");
  }
  if (!isTenderHubHome(content.target_url)) {
    throw new PublishError("CurlShip only accepts the TenderHub homepage for this listing.");
  }
  // CurlShip extracts the public metadata and adds its own referral tag.
  return { url: "https://tenderhub.lk/", email };
}

function curlShipChallenge(res: { status: number; headers: any; data: unknown }, submitted = false) {
  const check = classifyResponse({
    status: res.status,
    headers: res.headers || {},
    body: typeof res.data === "string" ? res.data : "",
  });
  if (check.challenge !== "none") {
    throw new PublishError("CurlShip returned a security check. Check the site before proceeding.", false, submitted, true);
  }
}

// Official API. Omit the tier entirely so this publisher cannot request a paid listing.
const curlship: Publisher = {
  name: "curlship",
  async preflight(ctx) {
    curlShipPayload(ctx);
    let res;
    try {
      res = await axios.get(`${CURLSHIP_ORIGIN}/api/listings`, httpOptions({
        maxRedirects: 0, responseType: "json", transformResponse: undefined,
        headers: { Accept: "application/json" }, params: { q: "tenderhub.lk" },
      }));
    } catch {
      throw new PublishError("CurlShip listing lookup did not answer.");
    }
    curlShipChallenge(res);
    if (res.status !== 200 || res.data?.ok !== true || !Array.isArray(res.data?.listings)) {
      throw new PublishError(`CurlShip listing lookup could not be verified (HTTP ${res.status}).`);
    }
    if (res.data.listings.some((listing: { url?: unknown } | null) => tenderHubUrl(listing?.url))) {
      throw new PublishError("A TenderHub listing already exists on CurlShip. Check the existing listing before submitting.");
    }
    return ["Free CurlShip API available. No TenderHub listing found."];
  },
  async publish(ctx) {
    const payload = curlShipPayload(ctx);
    if (ctx.mode === "test") {
      const file = artifactFile(ctx.site.id, "curlship-payload.json");
      fs.writeFileSync(file, JSON.stringify({ ...payload, email: "[redacted]" }, null, 2));
      return { status: "DRY_RUN", artifactPath: file, detail: "Test mode: free CurlShip payload prepared." };
    }
    if (CONFIG.BACKLINK_MODE !== "live") throw new PublishError("Live publishing is disabled.");

    let res;
    try {
      res = await axios.post(`${CURLSHIP_ORIGIN}/api/submit`, payload, httpOptions({
        maxRedirects: 0, responseType: "json", transformResponse: undefined,
        headers: { Accept: "application/json", "Content-Type": "application/json" },
      }));
    } catch {
      throw new PublishError("CurlShip did not confirm the submission. Check the site before retrying.", false, true);
    }
    curlShipChallenge(res, true);
    if (res.status === 200 || res.status === 409) {
      throw new PublishError("CurlShip did not create a new listing. Check the existing listing before retrying.", false, false, true);
    }
    if (res.status !== 201) {
      if(res.status===429)throw new PublishError("CurlShip rate limit.",true,false,false,retryAfter(res.headers?.["retry-after"]));
      const ambiguous = res.status < 400 || res.status >= 500;
      throw new PublishError(`CurlShip submission returned HTTP ${res.status}.`, false, ambiguous);
    }
    const listing = res.data?.listing;
    const id = listing?.id;
    if (res.data?.ok !== true || !Number.isSafeInteger(id) || id <= 0
      || listing.tier !== "free" || !isTenderHubHome(listing.url)) {
      throw new PublishError("CurlShip returned an unrecognised listing receipt. Check the site before retrying.", false, true);
    }

    // Use the documented URL from the validated ID. Never visit a URL supplied in the receipt.
    const liveUrl = `${CURLSHIP_ORIGIN}/l/${id}`;
    let verified = false;
    try {
      const page = await axios.get(liveUrl, httpOptions({ maxRedirects: 0 }));
      curlShipChallenge(page, true);
      verified = page.status === 200 && findTenderHubLinks(String(page.data), liveUrl).some(link => isTenderHubHome(link.href));
    } catch (error) {
      if (error instanceof PublishError) throw error;
    }
    if (!verified) {
      throw new PublishError("CurlShip accepted the listing, but the public TenderHub link could not be verified. Check the site before retrying.", false, true);
    }
    return { status: "PUBLISHED", liveUrl, externalId: String(id), detail: "Published and verified through the free CurlShip listing path." };
  },
};

// ---------------------------------------------------------------------------
// Browser form — only for sites an admin marked "browser_permitted" after
// confirming the terms allow it. Config-driven, uses the saved session.
// ---------------------------------------------------------------------------
const REFUSAL_TEXT = /(please|kindly) (fix|correct|check|complete) (the )?(highlighted|following|errors?|fields?|form)[^.!]{0,80}|highlighted fields?|fix the (errors?|fields?)|this field is required|(field|fields) (is|are) required/i;

/** Free plans only: detects a payment step (card fields, checkout pages, payment widgets). Nothing is ever paid. */
const PAY_URL = /checkout|\/pay(ment)?s?\b|billing|stripe\.com|paypal\.com|paddle\.com|lemonsqueezy|gumroad\.com\/checkout/i;
async function paymentStep(page: Page): Promise<string | null> {
  if (PAY_URL.test(page.url())) return `payment page (${new URL(page.url()).hostname})`;
  const card = await page.locator('input[autocomplete^="cc-"], input[name*="card" i], input[name*="cvc" i], input[name*="cvv" i]').first().isVisible().catch(() => false);
  if (card) return "card payment fields";
  const widget = await page.locator('iframe[src*="stripe"], iframe[src*="paypal"], iframe[src*="paddle"], iframe[src*="checkout"]').first().isVisible().catch(() => false);
  return widget ? "payment widget" : null;
}

/**
 * After a submit: did the site refuse the form? True when the mapping's
 * failure_selector is visible, or the submit button is still on the page next
 * to a visible validation message. Sites that keep their form after success
 * show no such message, so a plain reset form is not treated as a refusal.
 */
async function formRefusal(page: Page, cfg: FormConfig): Promise<string | null> {
  if (cfg.failure_selector) {
    const el = page.locator(cfg.failure_selector).first();
    if (await el.isVisible().catch(() => false)) return ((await el.innerText().catch(() => "")) || "error message shown").replace(/\s+/g, " ").trim().slice(0, 160);
  }
  if (!await page.locator(cfg.submit_selector).first().isVisible().catch(() => false)) return null;
  const text = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ");
  const m = text.match(REFUSAL_TEXT);
  return m ? m[0].trim().slice(0, 160) : null;
}

/**
 * After submit: if the site's code box appears, wait for the emailed code (up to ~2 minutes) and enter it.
 * A code box with no code, or a code the site did not confirm, leaves the listing unconfirmed (needs review).
 */
async function enterEmailedCode(page: Page, site: any, ic: NonNullable<FormConfig["inline_code"]>, since: Date) {
  const field = page.locator(`${ic.code_selector} >> visible=true`).first();
  if (!await field.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) return;
  // Some sites only email the code after a "send code" button is pressed.
  if (ic.send_selector) {
    const send = page.locator(`${ic.send_selector} >> visible=true`).first();
    if (await send.isVisible().catch(() => false)) { since = new Date(Date.now() - 30_000); await send.click({ timeout: 10_000 }); }
  }
  const { BacklinkMailbox } = await import("./mailbox.js");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(15_000);
    const found = await BacklinkMailbox.findVerification(site.id, since, false, true).catch(() => null);
    if (!found?.found || !found.code) continue;
    await field.fill(found.code);
    await page.locator(`${ic.submit_selector} >> visible=true`).first().click({ timeout: 10_000 });
    await settleAfterSubmit(page);
    await page.waitForTimeout(2_000);
    const confirmed = ic.success_selector
      ? await page.locator(ic.success_selector).first().waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false)
      : !await field.isVisible().catch(() => false);
    if (!confirmed) throw new PublishError("The emailed code was entered, but the site did not confirm it. Check the site before retrying.", false, true);
    return;
  }
  throw new PublishError("The site asked for an emailed code after the form was sent, and no code arrived within 2 minutes. The listing is not confirmed; check the site.", false, true);
}

export interface NextStep {
  /** Element that shows this page is ready (waited for up to 45 s). */
  wait_selector: string;
  /** CSS selector → content key, as in `fields`. Text longer than the input's maxlength is cut at a sentence end. */
  fields?: Record<string, string>;
  logo_selector?: string;
  screenshots_selector?: string;
  screenshots_min?: number;
  screenshots_max?: number;
  submit_selector: string;
  /** Shown when the step was accepted; without it the step counts as accepted once wait_selector is gone (up to 3 min). */
  success_selector?: string;
}

export interface FormConfig {
  url: string;
  /** CSS selector → content field ("title" | "description" | "url" | "keywords" | "anchor" | "body") or "=literal". */
  fields: Record<string, string>;
  file_selector?: string;
  /** Visible proof that an asynchronous file upload has finished. */
  upload_success_selector?: string;
  submit_selector: string;
  success_selector?: string;
  /** The site asks for an emailed code after the form is sent: the engine reads it from the connected
   *  Gmail (only from the site's own domain, sent after the submit) and enters it. Never logged. */
  inline_code?: { code_selector: string; submit_selector: string; success_selector?: string; send_selector?: string };
  /** Selector of the site's validation-error message; visible after submit = the form was refused. */
  failure_selector?: string;
  /** Regex the page URL matches after a successful submit (waited for up to ~25 s). */
  success_url_pattern?: string;
  /** Selector of an element whose href is the new listing URL. */
  result_link_selector?: string;
  /** Extra image inputs that also get the poster (e.g. logo + cover photo). */
  file_selectors?: string[];
  /** Image input that needs a square logo: gets the real TenderHub logo on a square brand-blue tile (not the poster). */
  logo_selector?: string;
  /** Image input for product screenshots: gets the real tenderhub.lk screenshots kept in storage (brand-screenshots/). */
  screenshots_selector?: string;
  screenshots_min?: number;
  screenshots_max?: number;
  /** Pages the site shows after the form (and after an emailed code), e.g. "step 2: upload icon and screenshots".
   *  Live runs only: each step waits for its page, fills it and presses its submit button. */
  next_steps?: NextStep[];
  /** Checkboxes to tick (terms the admin already confirmed for this site). */
  check?: string[];
  /** Widget steps run after the fields, e.g. a category search box: type, then click the first suggestion. */
  steps?: Array<{ action: "type" | "click" | "select" | "check" | "wait"; selector: string; value?: string }>;
  /** Clicks / waits that reveal the form first (e.g. an "Add your company" button opening a modal). Run before the form is checked or filled. */
  open_steps?: Array<{ action: "click" | "wait"; selector: string }>;
  /** Multi-step wizard: the submit button only appears after `steps` ran (e.g. a final "Publish now" page).
   *  The pre-check then skips the submit button, and every run waits for it after the steps instead. */
  submit_after_steps?: boolean;
  /** The listing form itself creates the account (sign-up fields in the same form), so no prior login is expected. */
  creates_account?: boolean;
  /** A public form that needs no account or session (anonymous free listing). One listing per site, like creates_account. */
  no_login?: boolean;
  /** Default true: one listing per site. Set false only where the site's rules allow several posts (e.g. a blog). */
  one_listing?: boolean;
}

/** One listing per business per directory unless the mapping explicitly allows several posts. */
export function oneListing(cfg: Partial<FormConfig> | null | undefined) {
  return cfg?.one_listing !== false;
}

export function requiresSiteCredential(site: any): boolean {
  if (site.automation_policy === "api") return site.publishing_capability !== "api:curlship";
  if (site.automation_policy !== "browser_permitted") return false;
  const cfg: Partial<FormConfig> | null = JSON.parse(site.publish_config_json || "null");
  if (!cfg?.no_login || cfg.creates_account) return true;
  const values = Object.values(cfg.fields || {});
  const typeSteps = Array.isArray(cfg.steps) ? cfg.steps.filter(step => step?.action === "type").map(step => step.value) : [];
  return [...values, ...typeSteps].some(value => typeof value === "string" && /^(?:account|profile)\./.test(value));
}

export function allowsOnlyOneListing(site: any): boolean {
  if (site.automation_policy === "api") return site.publishing_capability === "api:curlship";
  return site.automation_policy === "browser_permitted" && oneListing(JSON.parse(site.publish_config_json || "null"));
}

/**
 * Value for one form field. Content keys ("title", "description", "url", …),
 * "=literal", "account.email" / "account.password" / "account.name" from the
 * site's credential, and "profile.<key>" from the credential's profile details.
 * A missing profile value stops the run: nothing is made up.
 */
/** The saved Sri Lankan phone number in +94 form ("777120156" or "0777120156" → "+94 77 712 0156"); other numbers unchanged. */
export function phoneIntl(phone?: string) {
  if (!phone) return undefined;
  const d = phone.replace(/\D/g, "").replace(/^(94|0)/, "");
  return d.length === 9 ? `+94 ${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5)}` : phone;
}

/** The same number as one unbroken string ("+94777120156"): for forms that allow only "+" and digits. */
export function phoneE164(phone?: string) {
  const v = phoneIntl(phone);
  return v ? v.replace(/[^\d+]/g, "") : undefined;
}

/** The saved Sri Lankan phone number in local form ("777120156" → "0777120156"); other numbers unchanged. */
export function phoneLocal(phone?: string) {
  if (!phone) return undefined;
  const d = phone.replace(/\D/g, "").replace(/^(94|0)/, "");
  return d.length === 9 ? `0${d}` : phone;
}

function fieldValue(content: any, key: string, secret: SiteSecret | null): string {
  if (key.startsWith("=")) return key.slice(1);
  if (key.startsWith("account.") || key.startsWith("profile.")) {
    const extra = (secret?.extra || {}) as Record<string, string>;
    const v = key === "account.email" ? (extra.email || secret?.username)
      : key === "account.password" ? secret?.password
      : key === "account.name" ? (extra.full_name || extra.company)
      : key === "profile.phone_intl" ? phoneIntl(extra.phone)
      : key === "profile.phone_e164" ? phoneE164(extra.phone)
      : key === "profile.phone_local" ? phoneLocal(extra.phone)
      // Same split as sign-up forms (register.ts): the saved full name gives first / last name.
      : key === "profile.first_name" ? (extra.first_name || extra.full_name?.trim().split(/\s+/)[0])
      : key === "profile.last_name" ? (extra.last_name || extra.full_name?.trim().split(/\s+/).slice(1).join(" ") || undefined)
      : extra[key.slice("profile.".length)];
    if (!v) throw new PublishError(key.startsWith("account.")
      ? `The site's credential has no ${key.slice(8)}. Set it in the admin panel.`
      : `Add "${key.slice(8)}" to the credential's profile details in the admin panel (nothing is made up).`);
    return v;
  }
  return ({ title: content.title, description: content.description, body: markdownBody(content), url: content.target_url, keywords: content.keywords || "", anchor: content.anchor_text } as Record<string, string>)[key] ?? "";
}

/**
 * A square 512x512 PNG for forms that require a square logo: the real white
 * TenderHub wordmark (public/templates) centred on the brand blue. Made once
 * and kept in storage; nothing new is drawn or made up.
 */
export async function squareLogo(): Promise<string> {
  const file = path.join(CONFIG.BACKLINK_ARTIFACTS_DIR, "tenderhub-logo-square.png");
  if (fs.existsSync(file)) return file;
  const src = path.resolve(process.cwd(), "public/templates", "tenderhub-logo-white.png");
  if (!fs.existsSync(src)) throw new PublishError("The TenderHub logo asset is missing (public/templates/tenderhub-logo-white.png).");
  const sharp = (await import("sharp")).default;
  const mark = await sharp(src).resize({ width: 420 }).png().toBuffer();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await sharp({ create: { width: 512, height: 512, channels: 4, background: "#0056D2" } })
    .composite([{ input: mark, gravity: "center" }]).png().toFile(file);
  return file;
}

/** Real screenshots of tenderhub.lk kept in storage (brand-screenshots/), in file-name order. Captured from the live site; never generated. */
export function productScreenshots(): string[] {
  const dir = path.join(CONFIG.BACKLINK_ARTIFACTS_DIR, "brand-screenshots");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort().map((f) => path.join(dir, f));
}

async function uploadScreenshots(page: any, selector: string, min = 1, max = 10) {
  const files = productScreenshots();
  if (files.length < min) throw new PublishError(`The form needs at least ${min} product screenshots, but ${files.length} are stored (brand-screenshots/). Nothing was submitted.`);
  await page.locator(selector).first().setInputFiles(files.slice(0, Math.max(min, Math.min(max, files.length))));
}

/** Wait until the page no longer says it is uploading (English or Chinese progress text). */
async function waitForUploads(page: any) {
  await page.waitForTimeout(1_000);
  await page.waitForFunction(() => !/\buploading\b|上传中|上傳中/i.test(document.body.innerText), undefined, { timeout: 120_000, polling: 500 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
}

/** Shorten text to fit an input's maxlength, ending at a sentence break where possible. */
export function fitText(value: string, max: number) {
  if (!max || max <= 0 || value.length <= max) return value;
  const cut = value.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("。"), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (end >= max * 0.5) return cut.slice(0, end + 1).trim();
  const space = cut.lastIndexOf(" ", max - 1);
  return (space > max * 0.5 ? cut.slice(0, space) : cut.slice(0, max - 1)).trim().replace(/[,;:]$/, "") + "…";
}

/** A page shown after the main form (live runs only). Any failure here means the listing is not complete. */
async function runNextStep(page: any, site: any, step: NextStep, index: number, content: any, secret: SiteSecret | null) {
  const label = `step ${index + 2}`;
  const ready = await page.locator(step.wait_selector).first().waitFor({ state: "visible", timeout: 45_000 }).then(() => true, () => false);
  if (!ready) {
    const file = artifactFile(site.id, `${label.replace(" ", "-")}-missing.png`);
    await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
    throw new PublishError(`The site did not show ${label} (${step.wait_selector}); the listing is not complete. Check ${path.basename(file)}.`, false, true);
  }
  for (const [selector, key] of Object.entries(step.fields || {})) {
    const field = page.locator(selector).first();
    const max = await field.evaluate((el: Element) => (el as HTMLInputElement).maxLength).catch(() => -1);
    await field.fill(fitText(fieldValue(content, key, secret), max));
  }
  if (step.logo_selector) { await page.locator(step.logo_selector).first().setInputFiles(await squareLogo()); await waitForUploads(page); }
  if (step.screenshots_selector) { await uploadScreenshots(page, step.screenshots_selector, step.screenshots_min, step.screenshots_max); await waitForUploads(page); }
  const pay = await paymentStep(page);
  if (pay) throw new PublishError(`On ${label} the site asked for payment (${pay}). Only free plans are used, so nothing was paid; the listing is not complete.`, false, true);
  await page.locator(`${step.submit_selector} >> visible=true`).first().click({ timeout: 15_000 });
  await settleAfterSubmit(page);
  const accepted = step.success_selector
    ? await page.locator(step.success_selector).first().waitFor({ state: "visible", timeout: 180_000 }).then(() => true, () => false)
    : await page.locator(step.wait_selector).first().waitFor({ state: "hidden", timeout: 180_000 }).then(() => true, () => false);
  if (!accepted) {
    const file = artifactFile(site.id, `${label.replace(" ", "-")}-not-accepted.png`);
    await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
    const refusal = await page.locator(".error:visible, [role=alert]:visible").first().innerText().catch(() => "");
    throw new PublishError(`The site did not accept ${label}${refusal ? `: ${refusal.slice(0, 200)}` : ""}. The listing is not complete; check ${path.basename(file)}.`, false, true);
  }
}

async function fillForm(page: any, cfg: FormConfig, content: any, secret: SiteSecret | null) {
  for (const [selector, key] of Object.entries(cfg.fields)) {
    const value = fieldValue(content, key, secret);
    const field = page.locator(selector).first();
    const tag = await field.evaluate((el: Element) => el.tagName.toLowerCase()).catch(() => "input");
    // A password is only ever typed into a real password input, so a wrong
    // mapping can never show it on the page or in a screenshot.
    if (key === "account.password" && await field.evaluate((el: Element) => (el as HTMLInputElement).type).catch(() => "") !== "password") {
      throw new PublishError(`Mapping error: ${selector} is not a password field; the password was not entered.`);
    }
    if (tag === "select") await field.selectOption({ label: value }).catch(() => field.selectOption(value));
    else await field.fill(value);
  }
  for (const step of cfg.steps || []) {
    const el = page.locator(step.selector).first();
    if (step.action === "type") { await el.fill(""); await el.pressSequentially(fieldValue(content, step.value || "", secret), { delay: 40 }); }
    else if (step.action === "click") await el.click({ timeout: 10_000 });
    else if (step.action === "select") {
      // Same value keys as a "type" step ("=literal", profile.*), not the raw mapping text.
      const v = fieldValue(content, step.value || "", secret);
      await el.selectOption({ label: v }, { timeout: 10_000 }).catch(() => el.selectOption(v, { timeout: 10_000 }));
    }
    else if (step.action === "check") await el.check();
    else if (step.action === "wait") await el.waitFor({ state: "visible", timeout: 10_000 });
  }
  for (const selector of cfg.check || []) await page.locator(selector).first().check();
  if (cfg.logo_selector) await page.locator(cfg.logo_selector).first().setInputFiles(await squareLogo());
  if (cfg.screenshots_selector) { await uploadScreenshots(page, cfg.screenshots_selector, cfg.screenshots_min, cfg.screenshots_max); await waitForUploads(page); }
  if (content.poster_path && fs.existsSync(content.poster_path)) {
    for (const selector of [cfg.file_selector, ...(cfg.file_selectors || [])].filter(Boolean) as string[]) {
      await page.locator(selector).first().setInputFiles(content.poster_path);
    }
    // Sites that upload the image straight away show "Uploading…": wait for it
    // to finish so the form is submitted with the image, not without it.
    await page.waitForFunction(() => !/\buploading\b/i.test(document.body.innerText), undefined, { timeout: 60_000, polling: 500 }).catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    if (cfg.upload_success_selector) {
      await page.locator(cfg.upload_success_selector).first().waitFor({ state: "visible", timeout: 60_000 })
        .catch(() => { throw new PublishError("Poster upload did not finish; the listing was not submitted.", true); });
    }
  }
}

/** Reveal a form hidden behind a button or modal; only clicks and waits, never typing. */
async function openForm(page: any, cfg: FormConfig) {
  for (const step of cfg.open_steps || []) {
    const el = page.locator(`${step.selector} >> visible=true`).first();
    if (step.action === "click") await el.click({ timeout: 10_000 });
    else await el.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(500);
  }
}

const browserForm: Publisher = {
  name: "browser",
  async preflight({ site }) {
    const cfg: FormConfig = JSON.parse(site.publish_config_json || "null");
    if (!cfg?.url || !cfg.fields || !cfg.submit_selector) throw new PublishError("Browser publishing is not configured for this site.");
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, site.id);
      const page = await context.newPage();
      const res = await page.goto(cfg.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      const check = await pageChallenge(page);
      if (check.challenge !== "none") throw new PublishError(check.reason, false, false, true);
      if (!res || res.status() >= 400) throw new PublishError(`Publishing page returned HTTP ${res?.status() ?? "no response"}.`, (res?.status() || 0) >= 500);
      if (check.loginForm && !cfg.creates_account && !cfg.no_login) throw new PublishError("Publishing page shows a login form: the session has expired. Re-authenticate.", false, false, true);
      await openForm(page, cfg).catch((e: Error) => { throw new PublishError(`Could not open the form: ${e.message.split(/\r?\n/)[0]}`); });
      const missing: string[] = [];
      for (const sel of [...Object.keys(cfg.fields), ...(cfg.submit_after_steps ? [] : [cfg.submit_selector])]) {
        if (!await page.locator(sel).first().isVisible().catch(() => false)) missing.push(sel);
      }
      if (missing.length) throw new PublishError(`Form fields not found: ${missing.join(", ")}. The site may have changed.`);
      return [cfg.no_login ? "Public publishing page reachable (no login needed), all form fields present." : "Publishing page reachable, signed in, all form fields present."];
    } finally {
      await browser.close().catch(() => undefined);
    }
  },
  async publish({ site, content, secret, mode }) {
    const cfg: FormConfig = JSON.parse(site.publish_config_json);
    let attempted=false;
    const browser = await launchBrowser(true);
    try {
      const context = await newSiteContext(browser, site.id);
      const page = await context.newPage();
      if((cfg as any).auto_configured){
        await context.routeWebSocket("**/*",ws=>ws.close());
        await context.route("**/*",async route=>{
          const req=route.request();
          try{
            if(new URL(req.url()).origin!==new URL(cfg.url).origin || (!attempted && req.method()!=="GET"))return await route.abort();
            if(req.isNavigationRequest() || req.method()!=="GET")await permitted(req.url());
            return await route.continue();
          }catch { await route.abort().catch(()=>undefined); }
        });
      }
      const responsePage=await page.goto(cfg.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      if((cfg as any).auto_configured && (responsePage?.status()!==200 || new URL(page.url()).origin!==new URL(cfg.url).origin))
        throw new PublishError("Submission page unavailable or moved.",false,false,true);
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      const first = await pageChallenge(page);
      if (first.challenge !== "none") throw new PublishError(first.reason, false, false, true);
      await openForm(page, cfg);
      await fillForm(page, cfg, content, secret);
      if (cfg.submit_after_steps) {
        // The wizard's last page must show the submit button; tested in test mode too, so a test proves the whole path.
        const ready = await page.locator(cfg.submit_selector).first().waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
        if (!ready) {
          const file = artifactFile(site.id, "form-steps.png");
          await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
          throw new PublishError(`The submit button (${cfg.submit_selector}) did not appear after the form steps. Nothing was submitted; check ${path.basename(file)} and the mapping.`);
        }
      }
      if (mode === "test") {
        const file = artifactFile(site.id, "form-filled.png");
        await page.screenshot({ path: file, fullPage: true });
        return { status: "DRY_RUN", artifactPath: file, detail: "Test mode: form filled and captured; not submitted." };
      }
      const before = await pageChallenge(page);
      if (before.challenge !== "none") throw new PublishError(`Security check on submit: ${before.reason}`, false, false, true);
      const payBefore = await paymentStep(page);
      if (payBefore) throw new PublishError(`The form asks for payment (${payBefore}). Only free plans are used, so nothing was submitted or paid.`, false);
      // Watch the page's own response to the submit: a site that answers with an
      // error page (e.g. HTTP 500) did not save the listing.
      const navigation = page.waitForNavigation({ timeout: 20_000 }).catch(() => null);
      const submittedAt = new Date(Date.now() - 60_000);
      if(await emergencyStopped())throw new PublishError("Emergency stop before submission.",false,false,true);
      if((cfg as any).auto_configured){
        const submit=page.locator(cfg.submit_selector).first();
        const destination=await submit.evaluate((e:any)=>e.getAttribute("formaction")||e.form?.action||location.href);
        if(new URL(destination,page.url()).origin!==new URL(cfg.url).origin || new URL(page.url()).origin!==new URL(cfg.url).origin)
          throw new PublishError("Submission destination changed. Human review required.",false,false,true);
        await permitted(new URL(destination,page.url()).href);
        if(await emergencyStopped())throw new PublishError("Emergency stop before submission.",false,false,true);
      }
      attempted=true;
      await page.locator(cfg.submit_selector).first().click();
      const response = await navigation;
      await settleAfterSubmit(page, cfg.success_url_pattern);
      if (cfg.inline_code) await enterEmailedCode(page, site, cfg.inline_code, submittedAt);
      if (response && response.status() >= 400) {
        const file = artifactFile(site.id, "form-error.png");
        await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
        throw new PublishError(`The site answered the submission with HTTP ${response.status()}. Review the result before retrying.`, false, true);
      }
      for (const [i, step] of (cfg.next_steps || []).entries()) await runNextStep(page, site, step, i, content, secret);
      const after = await pageChallenge(page);
      const file = artifactFile(site.id, "form-submitted.png");
      await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
      if (after.challenge !== "none") throw new PublishError(`A security check appeared after submitting; the submission state is unknown. ${after.reason}`, false, true, true);
      const payAfter = await paymentStep(page);
      if (payAfter) throw new PublishError(`After submitting, the site asked for payment (${payAfter}). Only free plans are used: nothing was paid, and the listing is not counted as submitted. Check the screenshot (${path.basename(file)}).`, false, true);
      // The site refused the form (validation errors): nothing was saved.
      const refusal = await formRefusal(page, cfg);
      if (refusal) {
        throw new PublishError(`The site refused the form: ${refusal}. Nothing was submitted; fix the mapping or content (see ${path.basename(file)}).`, false);
      }
      if (cfg.success_selector && !await page.locator(cfg.success_selector).first().isVisible().catch(() => false)) {
        throw new PublishError("Submitted, but the success message was not found. Check the site before retrying.", false, true);
      }
      const liveUrl = cfg.result_link_selector ? await page.locator(cfg.result_link_selector).first().getAttribute("href").catch(() => null) : null;
      return {
        status: liveUrl ? "PUBLISHED" : "SUBMITTED_PENDING_REVIEW", liveUrl: liveUrl ? new URL(liveUrl, page.url()).toString() : null,
        artifactPath: file, detail: liveUrl ? "Submitted and listing URL captured." : "Submitted; awaiting the site's review. Record the listing URL when it goes live.",
      };
    } catch (e) {
      if (e instanceof PublishError) throw e;
      throw new PublishError((e as Error).message.split("\n")[0], !attempted, attempted);
    } finally {
      await browser.close().catch(() => undefined);
    }
  },
};

export function publisherFor(site: any): Publisher | null {
  if (site.automation_policy === "api") {
    const name = String(site.publishing_capability || "").replace(/^api:/, "");
    if (name === "devto") return devto;
    if (name === "hashnode") return hashnode;
    if (name === "curlship" && site.domain === "curlship.com") return curlship;
    throw new BacklinkError(`Unknown API publisher "${name}".`, 500);
  }
  if (site.automation_policy === "browser_permitted") return browserForm;
  return null; // manual
}
