import { chromium, type Browser } from "playwright-core";
import { CONFIG } from "../../config/env.js";
import { BacklinkError } from "./common.js";
import { egressProxy } from "./network.js";

export function browserTarget(mode = CONFIG.BACKLINK_MODE) {
  const liveChannel = CONFIG.BACKLINK_LIVE_BROWSER_CHANNEL?.trim();
  if (mode === "live" && liveChannel) return { channel: liveChannel };
  const executablePath = CONFIG.BACKLINK_BROWSER_PATH.trim();
  return executablePath ? { executablePath } : { channel: CONFIG.BACKLINK_BROWSER_CHANNEL || "chromium" };
}

/** One browser selection for interactive and headless work, including human verification. */
export async function launchBrowser(headless = true, mode = CONFIG.BACKLINK_MODE): Promise<Browser> {
  const proxy = egressProxy();
  try {
    return await chromium.launch({
      headless, proxy: proxy || undefined, timeout: 60_000,
      ...browserTarget(mode),
    });
  } catch (error) {
    throw new BacklinkError("Cannot start the configured browser. Check the selected browser channel or executable path. " +
      (error as Error).message.split("\n")[0], 503);
  }
}

// Reuse Chromium across a burst of read-only checks, never a page or a cookie jar.
// Login, registration and human-verification windows use their own browsers.
let reader: Promise<Browser> | undefined;
let idle: NodeJS.Timeout | undefined;
let active = 0;

async function withReader<T>(read: (browser: Browser) => Promise<T>): Promise<T> {
  clearTimeout(idle);
  active++;
  const opening: Promise<Browser> = reader ??= launchBrowser().then(browser => {
    browser.once("disconnected", () => { if (reader === opening) reader = undefined; });
    return browser;
  }).catch(error => { reader = undefined; throw error; });
  try {
    const browser = await opening;
    return await read(browser);
  } finally {
    if (--active === 0) {
      idle = setTimeout(() => {
        reader = undefined;
        void opening.then(browser => browser.close()).catch(() => {});
      }, 2000).unref();
    }
  }
}

/**
 * Anonymous, read-only page checks. Never reuse a login or submit a form.
 * For public discovery, render the already vetted response without a second
 * network request that could bypass DNS, robots, redirect or rate limits.
 */
export async function visitPage(raw: string, checkedHtml?: string) {
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new BacklinkError("Expected an HTTP(S) page without credentials.");
  url.hash = "";
  return withReader(async browser => {
    const context = await browser.newContext({
      acceptDownloads: false, serviceWorkers: "block", javaScriptEnabled: false,
      userAgent: CONFIG.BACKLINK_USER_AGENT,
    });
    try {
      const page = await context.newPage();
      let served = false;
      await context.route("**/*", route => {
        const req = route.request();
        if (served || req.method() !== "GET" || req.resourceType() !== "document" ||
            req.frame() !== page.mainFrame() || req.url() !== url.href) return route.abort();
        served = true;
        return checkedHtml === undefined ? route.continue() :
          route.fulfill({ contentType: "text/html; charset=utf-8", body: checkedHtml });
      });
      const res = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20_000 });
      if (!res) throw new Error("No page response");
      const body = await page.content();
      if (Buffer.byteLength(body) > 5 * 1024 * 1024) throw new Error("Page too large");
      return { status: res.status(), headers: res.headers(), data: body };
    } finally {
      await context.close();
    }
  });
}
