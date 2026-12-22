import fs from "fs";
import path from "path";
import axios from "axios";
import { CONFIG } from "../../config/env.js";
import type { SiteSecret } from "./credentials.js";
import { httpOptions } from "./network.js";
import { launchBrowser, newSiteContext, pageChallenge } from "./browser.js";
import { BacklinkError } from "./common.js";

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
  constructor(message: string, public readonly retryable = false, public readonly ambiguous = false, public readonly needsHuman = false) {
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
  return new PublishError(`${platform} returned HTTP ${status}.`, status === 429 || status >= 500, false, status === 401 || status === 403);
}

// ---------------------------------------------------------------------------
// dev.to — official Forem API (https://developers.forem.com/api/v1)
// ---------------------------------------------------------------------------
const devto: Publisher = {
  name: "devto",
  async preflight({ secret }) {
    if (!secret?.api_token) throw new PublishError("dev.to needs an API key (Settings → Extensions).", false, false, true);
    const res = await axios.get("https://dev.to/api/users/me", httpOptions({ headers: { "api-key": secret.api_token, Accept: "application/vnd.forem.api-v1+json" }, responseType: "json", transformResponse: undefined }));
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
      const res = await axios.post("https://dev.to/api/articles", payload, { ...httpOptions({ responseType: "json", transformResponse: undefined }), validateStatus: (s) => s < 300,
        headers: { "api-key": secret!.api_token!, "Content-Type": "application/json", Accept: "application/vnd.forem.api-v1+json", "User-Agent": CONFIG.BACKLINK_USER_AGENT } });
      return { status: "PUBLISHED", liveUrl: (res.data as any).url, externalId: String((res.data as any).id), detail: "Published through the dev.to API." };
    } catch (e) { throw apiFailure("dev.to", e); }
  },
};

// ---------------------------------------------------------------------------
// Hashnode — official GraphQL API (https://gql.hashnode.com)
// ---------------------------------------------------------------------------
async function hashnodeGql(token: string, query: string, variables: Record<string, unknown>) {
  const res = await axios.post("https://gql.hashnode.com", { query, variables }, { ...httpOptions({ responseType: "json", transformResponse: undefined }),
    headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": CONFIG.BACKLINK_USER_AGENT } });
  if (res.status === 401) throw new PublishError("Hashnode rejected the access token.", false, false, true);
  if (res.status !== 200) throw new PublishError(`Hashnode returned HTTP ${res.status}.`, res.status === 429 || res.status >= 500);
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

// ---------------------------------------------------------------------------
// Browser form — only for sites an admin marked "browser_permitted" after
// confirming the terms allow it. Config-driven, uses the saved session.
// ---------------------------------------------------------------------------
export interface FormConfig {
  url: string;
  /** CSS selector → content field ("title" | "description" | "url" | "keywords" | "anchor" | "body") or "=literal". */
  fields: Record<string, string>;
  file_selector?: string;
  submit_selector: string;
  success_selector?: string;
  /** Selector of an element whose href is the new listing URL. */
  result_link_selector?: string;
}

function fieldValue(content: any, key: string): string {
  if (key.startsWith("=")) return key.slice(1);
  return ({ title: content.title, description: content.description, body: markdownBody(content), url: content.target_url, keywords: content.keywords || "", anchor: content.anchor_text } as Record<string, string>)[key] ?? "";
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
      if (check.loginForm) throw new PublishError("Publishing page shows a login form: the session has expired. Re-authenticate.", false, false, true);
      const missing: string[] = [];
      for (const sel of [...Object.keys(cfg.fields), cfg.submit_selector]) {
        if (!await page.locator(sel).first().isVisible().catch(() => false)) missing.push(sel);
      }
      if (missing.length) throw new PublishError(`Form fields not found: ${missing.join(", ")}. The site may have changed.`);
      return ["Publishing page reachable, signed in, all form fields present."];
    } finally {
      await browser.close().catch(() => undefined);
    }
  },
  async publish({ site, content, mode }) {
    const cfg: FormConfig = JSON.parse(site.publish_config_json);
    const browser = await launchBrowser(true, mode);
    try {
      const context = await newSiteContext(browser, site.id);
      const page = await context.newPage();
      await page.goto(cfg.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      for (const [selector, key] of Object.entries(cfg.fields)) await page.locator(selector).first().fill(fieldValue(content, key));
      if (cfg.file_selector && content.poster_path && fs.existsSync(content.poster_path)) {
        await page.locator(cfg.file_selector).first().setInputFiles(content.poster_path);
      }
      if (mode === "test") {
        const file = artifactFile(site.id, "form-filled.png");
        await page.screenshot({ path: file, fullPage: true });
        return { status: "DRY_RUN", artifactPath: file, detail: "Test mode: form filled and captured; not submitted." };
      }
      const before = await pageChallenge(page);
      if (before.challenge !== "none") throw new PublishError(`Security check on submit: ${before.reason}`, false, false, true);
      await page.locator(cfg.submit_selector).first().click();
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => undefined);
      const after = await pageChallenge(page);
      const file = artifactFile(site.id, "form-submitted.png");
      await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
      if (after.challenge !== "none") throw new PublishError(`A security check appeared after submitting; the submission state is unknown. ${after.reason}`, false, true, true);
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
      throw new PublishError((e as Error).message.split("\n")[0], true);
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
    throw new BacklinkError(`Unknown API publisher "${name}".`, 500);
  }
  if (site.automation_policy === "browser_permitted") return browserForm;
  return null; // manual
}
