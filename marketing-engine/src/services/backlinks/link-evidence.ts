import { parse } from "parse5";
import { publicPage, safeGet } from "./public-web.js";
import { classifyResponse } from "./probe.js";
import { CONFIG } from "../../config/env.js";

export type Kind =
  | "dofollow"
  | "nofollow"
  | "sponsored"
  | "ugc"
  | "redirect"
  | "javascript";
export interface FoundLink {
  href: string;
  rel: string;
  anchor: string;
  classification: Kind;
}
/** Another brand's own website and name (2.3.0). Without it every check is for TenderHub, as before. */
export interface LinkBrand { hosts: string[]; mention: RegExp }
const target = (u: URL, hosts?: string[]) =>
  (hosts
    ? hosts.some((h) => u.hostname.toLowerCase() === h || u.hostname.toLowerCase().endsWith("." + h))
    : /(^|\.)tenderhub\.lk$/i.test(u.hostname)) &&
  !u.port &&
  !u.username &&
  !u.password &&
  /^https?:$/.test(u.protocol);
const privateTags = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "textarea",
  "head",
  "title",
]);
function visible(node: any) {
  return (
    !privateTags.has(node.tagName) &&
    !node.attrs?.some(
      (a: any) =>
        a.name === "hidden" ||
        (a.name === "style" &&
          /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.value)),
    )
  );
}
function words(node: any) {
  const stack = [node],
    parts: string[] = [];
  while (stack.length) {
    const n = stack.pop();
    if (!visible(n)) continue;
    if (n.nodeName === "#text") parts.push(n.value);
    else if (n.childNodes)
      for (let i = n.childNodes.length - 1; i >= 0; i--)
        stack.push(n.childNodes[i]);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}
function urlOf(raw: string, base: string) {
  try {
    const u = new URL(raw, base);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password
      ? u
      : null;
  } catch {
    return null;
  }
}
export function inspectHtml(html: string, pageUrl: string, brand?: LinkBrand) {
  const doc = parse(html);
  const stack: any[] = [doc],
    anchors: any[] = [];
  let base = pageUrl,
    canonical: string | null = null,
    noindex = false,
    nofollow = false;
  while (stack.length) {
    const n = stack.pop();
    if (n.tagName && n.tagName !== "head" && !visible(n)) continue;
    const a = Object.fromEntries(
      (n.attrs || []).map((x: any) => [x.name, x.value]),
    );
    if (n.tagName === "base" && a.href && base === pageUrl)
      base = urlOf(a.href, pageUrl)?.href || base;
    if (n.tagName === "link" && /\bcanonical\b/i.test(a.rel || "") && a.href)
      canonical = urlOf(a.href, base)?.href || null;
    if (n.tagName === "meta" && /^(robots|googlebot)$/i.test(a.name || "")) {
      noindex ||= /\b(noindex|none)\b/i.test(a.content || "");
      nofollow ||= /\b(nofollow|none)\b/i.test(a.content || "");
    }
    if (n.tagName === "a" && a.href) anchors.push({ a, n });
    if (n.childNodes)
      for (let i = n.childNodes.length - 1; i >= 0; i--)
        stack.push(n.childNodes[i]);
  }
  const direct: FoundLink[] = [],
    candidates: FoundLink[] = [];
  for (const { a, n } of anchors) {
    const u = urlOf(a.href, base);
    if (!u || u.href.length > 3000) continue;
    const rel = String(a.rel || "")
      .toLowerCase()
      .trim();
    const flags = new Set(rel.split(/\s+/));
    const anchor =
      words(n).slice(0, 200) || String(a["aria-label"] || "").slice(0, 200);
    if (target(u, brand?.hosts)) {
      direct.push({
        href: u.href,
        rel,
        anchor,
        classification: flags.has("sponsored")
          ? "sponsored"
          : flags.has("ugc")
            ? "ugc"
            : flags.has("nofollow") || nofollow
              ? "nofollow"
              : "dofollow",
      });
    } else if (
      u.origin === new URL(pageUrl).origin &&
      !/share|whatsapp|tweet|intent|login|logout|delete|report|subscribe|bookmark/i.test(
        u.pathname,
      ) &&
      ![...u.searchParams.keys()].some((k) =>
        /token|auth|secret|signature|email|password/i.test(k),
      ) &&
      (/\/(?:go|visit(?:-website)?|out|redirect|redir|external|away|website)(?:\/|$)/i.test(
        u.pathname,
      ) ||
        /^(?:visit (?:site|website)|official (?:site|website)|website)$/i.test(
          anchor,
        ))
    ) {
      candidates.push({
        href: u.href,
        rel,
        anchor,
        classification: "redirect",
      });
    }
  }
  const ranks = ["dofollow", "nofollow", "ugc", "sponsored"];
  direct.sort(
    (a, b) => ranks.indexOf(a.classification) - ranks.indexOf(b.classification),
  );
  const text = words(doc);
  return {
    direct,
    candidates,
    canonical,
    noindex,
    mention: (brand?.mention || /\btenderhub(?:\s*\.\s*lk)?\b/i).test(text),
    text,
  };
}
export function findTenderHubLinks(html: string, pageUrl: string) {
  return inspectHtml(html, pageUrl).direct;
}
export function hasTextMention(html: string) {
  return inspectHtml(html, "https://example.org").mention;
}

// Only follow a small number of same-origin outbound links. Stop at the
// actual destination header. A string inside a query parameter proves nothing.
export async function resolveOutbound(
  href: string,
  listing: string,
  request = safeGet,
  brand?: LinkBrand,
) {
  const chain: string[] = [];
  let u = publicPage(href);
  for (let i = 0; i < 4; i++) {
    if (
      u.origin !== new URL(listing).origin ||
      chain.includes(u.href) ||
      /(?:share|logout|delete|unsubscribe|confirm|activate|token=|password=)/i.test(
        u.pathname + u.search,
      )
    )
      return null;
    chain.push(u.href);
    const r = await request(u.href, 512000);
    if (![301, 302, 303, 307, 308].includes(r.status) || !r.headers?.location)
      return null;
    u = publicPage(new URL(r.headers.location, u).href);
    if (target(u, brand?.hosts)) return [...chain, u.href];
  }
  return null;
}

// An isolated reader. No saved login, form submissions, third-party scripts,
// browser network fallback, websocket connections or service workers.
let rendering = false;
export async function renderListing(url: string, html: string, brand?: LinkBrand) {
  if (rendering || process.env.BACKLINK_RENDER_LINKS === "off")
    throw Error("Browser check deferred");
  rendering = true;
  let browser;
  try {
    const { launchBrowser } = await import("./browser.js");
    browser = await launchBrowser();
    const ctx = await browser.newContext({
      serviceWorkers: "block",
      userAgent: CONFIG.BACKLINK_USER_AGENT,
      acceptDownloads: false,
    });
    let resources = 0,
      served = false;
    await ctx.routeWebSocket("**/*", (ws) => ws.close());
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      try {
        if (!served && req.url() === url && req.resourceType() === "document") {
          served = true;
          return await route.fulfill({
            status: 200,
            body: html,
            contentType: "text/html",
          });
        }
        if (
          req.method() !== "GET" ||
          req.resourceType() !== "script" ||
          new URL(req.url()).origin !== new URL(url).origin ||
          ++resources > 8
        )
          return await route.abort();
        const r = await safeGet(req.url(), 1200000);
        if (
          r.status !== 200 ||
          !/javascript/i.test(String(r.headers?.["content-type"]))
        )
          return await route.abort();
        await route.fulfill({
          status: 200,
          contentType: "application/javascript",
          body: String(r.data),
        });
      } catch {
        await route.abort().catch(() => {});
      }
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 18000 });
    await page.waitForTimeout(1300);
    const rendered = await page.content();
    if (
      classifyResponse({ status: 200, body: rendered, headers: {} })
        .challenge !== "none"
    )
      throw Error("Browser challenge");
    return inspectHtml(rendered, url, brand);
  } finally {
    await browser?.close().catch(() => {});
    rendering = false;
  }
}
