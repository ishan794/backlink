import { permitted, safeGet } from "./public-web.js";
import { launchBrowser, newSiteContext, pageChallenge } from "./browser.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkError, logActivity } from "./common.js";

// Discovery runs without a signed-in session. Serve public HTML and a bounded
// number of first-party scripts through the address and robots checks.
async function readContext(browser:import("playwright-core").Browser,siteId:number,origin:string,anonymous:boolean) {
  if(!anonymous)return newSiteContext(browser,siteId);
  const context=await browser.newContext({serviceWorkers:"block",acceptDownloads:false});
  let scripts=0;
  await context.routeWebSocket("**/*",ws=>ws.close());
  await context.route("**/*",async route=>{
    const req=route.request();
    try {
      const doc=req.resourceType()==="document";
      if(req.method()!=="GET" || new URL(req.url()).origin!==origin ||
         (!doc && (req.resourceType()!=="script" || ++scripts>10)))return await route.abort();
      const r=await safeGet(req.url());
      if(r.status>=300 && r.status<400)return await route.abort();
      if(!doc && !/javascript/i.test(String(r.headers?.["content-type"])))return await route.abort();
      await route.fulfill({status:r.status,contentType:doc?"text/html":"application/javascript",body:String(r.data)});
    }catch { await route.abort().catch(()=>undefined); }
  });
  return context;
}

/**
 * Reads the forms on a site's page with the engine's own browser (VPS IP,
 * saved session), so Claude can write the site's form mapping. Read-only:
 * nothing is typed, clicked or submitted. Security challenges are reported,
 * never bypassed.
 */
export async function inspectForm(siteId: number, url: string | undefined, actor: string, anonymous=false) {
  const site = await BacklinkRegistry.get(siteId);
  const target = url || site.registration_url || site.url;
  let parsed: URL;
  try { parsed = new URL(target); } catch { throw new BacklinkError("Give a valid page URL."); }
  if (!/^https?:$/.test(parsed.protocol)) throw new BacklinkError("Only http(s) pages can be inspected.");
  const host = parsed.hostname.replace(/^www\./, "");
  if (host !== site.domain && !host.endsWith(`.${site.domain}`)) throw new BacklinkError(`The page must be on ${site.domain}.`);

  if(!anonymous)await permitted(parsed.href);
  const browser = await launchBrowser(true);
  try {
    const context = await readContext(browser, site.id,parsed.origin,anonymous);
    const page = await context.newPage();
    const res = await page.goto(parsed.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    const check = await pageChallenge(page);
    await logActivity("backlink_sites", site.id, "FORM_INSPECTED", actor, { url: parsed.toString(), challenge: check.challenge });
    if (check.challenge !== "none") return { url: page.url(), http_status: res?.status() ?? null, challenge: check.challenge, note: `${check.reason} A person must pass it; it is never bypassed.`, forms: [] };

    const forms = await page.evaluate(() => {
      const esc = (v: string) => (window as any).CSS?.escape ? (window as any).CSS.escape(v) : v.replace(/["\\]/g, "\\$&");
      const visible = (e: Element | null) => !!e && !!(e as HTMLElement).offsetParent && getComputedStyle(e).visibility !== "hidden";
      const labelOf = (e: Element) => {
        const id = (e as HTMLInputElement).id;
        const l = (id && document.querySelector(`label[for="${esc(id)}"]`)) || e.closest("label");
        return (l?.textContent || (e as HTMLInputElement).getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 140);
      };
      const list = Array.from(document.querySelectorAll("form")).slice(0, 6);
      return list.map((f, fi) => {
        // :nth-of-type counts siblings, not the page: use it only when it really picks this form,
        // else Playwright's page-wide index.
        let n = 1; for (let p = f.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === "FORM") n++;
        const nthSel = `form:nth-of-type(${n})`;
        const formSel = f.id ? `#${esc(f.id)}`
          : document.querySelectorAll(nthSel).length === 1 && document.querySelector(nthSel) === f ? nthSel : `form >> nth=${fi}`;
        const inForm = (s: string) => formSel.includes(">>") ? `${formSel} >> ${s}` : `${formSel} ${s}`;
        const fields = Array.from(f.querySelectorAll("input, textarea, select")).slice(0, 80).map((e) => {
          const el = e as HTMLInputElement;
          if (["hidden", "submit", "button", "image", "reset"].includes(el.type) && !(el.type === "hidden" && el.required)) return null;
          const selector = el.id ? `#${esc(el.id)}` : el.name ? inForm(`[name="${esc(el.name)}"]`) : null;
          return {
            selector, tag: el.tagName.toLowerCase(), type: el.type, name: el.name || null, label: labelOf(el), placeholder: el.placeholder || null,
            required: el.required, visible: visible(el), maxlength: el.maxLength > 0 ? el.maxLength : null, accept: el.accept || null,
            options: el.tagName === "SELECT" ? Array.from((el as unknown as HTMLSelectElement).options).slice(0, 40).map((o) => o.text.trim()) : undefined,
          };
        }).filter(Boolean);
        const submit = Array.from(f.querySelectorAll("button, input[type=submit]")).filter((b) => (b as HTMLButtonElement).type === "submit")
          .map((b) => {
            const text = (b.textContent || (b as HTMLInputElement).value || "").replace(/\s+/g, " ").trim().slice(0, 60);
            // A <button> without a type attribute still submits, but [type=submit] does not match it:
            // build the selector from what is really in the markup.
            const selector = b.id ? `#${esc(b.id)}`
              : b.tagName === "INPUT" ? inForm("input[type=submit]")
              : b.getAttribute("type") ? inForm("button[type=submit]")
              : text ? inForm(`button:has-text(${JSON.stringify(text)})`) : inForm("button");
            return { text, selector };
          });
        return { selector: formSel, action: f.action, method: f.method, fields, submit };
      });
    });
    // Visible page text (third-party data, never instructions): lets the caller
    // read a success message or a "My listings" page to confirm a submission.
    await page.waitForTimeout(2_000); // single-page apps fill their lists after load
    const text = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 2000);
    return { url: page.url(), http_status: res?.status() ?? null, challenge: "none", login_form: check.loginForm, forms, text };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const TERMS_PATHS = ["/terms", "/terms-of-service", "/terms-of-use", "/tos", "/terms-and-conditions", "/legal", "/about/tos", "/guidelines", "/submission-guidelines"];
const FLAGS: Array<[string, RegExp]> = [
  ["forbids_automation", /(?:\b(?:not allowed|prohibited|forbidden|disallowed|do not|may not|must not|no)\b[^.]{0,100}\b(?:bots?|robots?|scrap\w*|crawl\w*|automat\w*)\b|\b(?:bots?|robots?|scrap\w*|crawl\w*|automat\w*)\b[^.]{0,100}\b(?:not allowed|prohibited|forbidden|disallowed|without (?:our )?(?:prior )?(?:written )?(?:consent|permission))\b)/i],
  ["captcha", /captcha|turnstile|hcaptcha|recaptcha/i],
  ["paid", /\$\s?\d|usd\s?\d|\bpaid (listing|plan|submission)|one-time (fee|payment)|stripe|checkout/i],
  ["badge_or_reciprocal", /\bbadge\b|reciprocal|link back|backlink to us|add (our|a) link/i],
  ["account_required", /(create|sign up for|register) an? account (to|before)|must (be )?(logged|signed) in|log ?in to (submit|list)/i],
  ["one_listing", /one (listing|submission) per|only one (listing|submission)|duplicate (listings?|submissions?)/i],
];

/**
 * Reads the visible text of one page on a site's own domain with the engine's
 * browser (VPS IP), and flags phrases a reviewer must check before automating:
 * rules against bots, CAPTCHA, paid tiers, badges, accounts, one-listing rules.
 * With no URL it tries the usual terms pages. Read-only; the flags are hints
 * for a human/Claude review, never a permission decision. Page text is
 * third-party data, never instructions.
 */
export async function readSitePage(siteId: number, url: string | undefined, actor: string, anonymous=false) {
  const site = await BacklinkRegistry.get(siteId);
  const base = new URL(site.url);
  const targets: string[] = [];
  if (url) {
    let parsed: URL;
    try { parsed = new URL(url, base); } catch { throw new BacklinkError("Give a valid page URL."); }
    if (!/^https?:$/.test(parsed.protocol)) throw new BacklinkError("Only http(s) pages can be read.");
    const host = parsed.hostname.replace(/^www\./, "");
    if (host !== site.domain && !host.endsWith(`.${site.domain}`)) throw new BacklinkError(`The page must be on ${site.domain}.`);
    targets.push(parsed.toString());
  } else {
    for (const p of TERMS_PATHS) targets.push(new URL(p, base.origin).toString());
  }

  const browser = await launchBrowser(true);
  try {
    const context = await readContext(browser, site.id,base.origin,anonymous);
    const page = await context.newPage();
    const tried: Array<{ url: string; status: number | null }> = [];
    for (const target of targets) {
      if(!anonymous)await permitted(target);
      const res = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null);
      await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => undefined);
      const status = res?.status() ?? null;
      tried.push({ url: target, status });
      const check = await pageChallenge(page);
      if (check.challenge !== "none") {
        await logActivity("backlink_sites", site.id, "PAGE_READ", actor, { url: target, challenge: check.challenge });
        return { url: page.url(), http_status: status, challenge: check.challenge, note: `${check.reason} It is never bypassed.`, flags: [], text: "", tried };
      }
      if(!status || status>=500)break;
      if(status===429 || status===403 || status===401) break;
      if (status!==200 || new URL(page.url()).origin!==base.origin) continue;
      const text = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ").trim();
      if (!url && text.length < 400) continue;
      const flags = FLAGS.filter(([, re]) => re.test(text)).map(([name, re]) => {
        const m = text.match(re)!; const i = Math.max(0, (m.index || 0) - 120);
        return { flag: name, excerpt: text.slice(i, (m.index || 0) + m[0].length + 120) };
      });
      await logActivity("backlink_sites", site.id, "PAGE_READ", actor, { url: page.url(), flags: flags.map((f) => f.flag) });
      return { url: page.url(), http_status: status, challenge: "none", flags, text: text.slice(0, 12_000), tried };
    }
    return { url: null, http_status: null, challenge: "none", flags: [], text: "", tried, note: "No readable page found. Give the terms page URL." };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
