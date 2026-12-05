import { launchBrowser, newSiteContext, pageChallenge } from "./browser.js";
import { BacklinkRegistry } from "./registry.js";
import { BacklinkError, logActivity } from "./common.js";

/**
 * Reads the forms on a site's page with the engine's own browser (VPS IP,
 * saved session), so Claude can write the site's form mapping. Read-only:
 * nothing is typed, clicked or submitted. Security challenges are reported,
 * never bypassed.
 */
export async function inspectForm(siteId: number, url: string | undefined, actor: string) {
  const site = await BacklinkRegistry.get(siteId);
  const target = url || site.registration_url || site.url;
  let parsed: URL;
  try { parsed = new URL(target); } catch { throw new BacklinkError("Give a valid page URL."); }
  if (!/^https?:$/.test(parsed.protocol)) throw new BacklinkError("Only http(s) pages can be inspected.");
  const host = parsed.hostname.replace(/^www\./, "");
  if (host !== site.domain && !host.endsWith(`.${site.domain}`)) throw new BacklinkError(`The page must be on ${site.domain}.`);

  const browser = await launchBrowser(true);
  try {
    const context = await newSiteContext(browser, site.id);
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
        const formSel = f.id ? `#${esc(f.id)}` : `form:nth-of-type(${fi + 1})`;
        const fields = Array.from(f.querySelectorAll("input, textarea, select")).slice(0, 80).map((e) => {
          const el = e as HTMLInputElement;
          if (["hidden", "submit", "button", "image", "reset"].includes(el.type) && !(el.type === "hidden" && el.required)) return null;
          const selector = el.id ? `#${esc(el.id)}` : el.name ? `${formSel} [name="${esc(el.name)}"]` : null;
          return {
            selector, tag: el.tagName.toLowerCase(), type: el.type, name: el.name || null, label: labelOf(el), placeholder: el.placeholder || null,
            required: el.required, visible: visible(el), maxlength: el.maxLength > 0 ? el.maxLength : null, accept: el.accept || null,
            options: el.tagName === "SELECT" ? Array.from((el as unknown as HTMLSelectElement).options).slice(0, 40).map((o) => o.text.trim()) : undefined,
          };
        }).filter(Boolean);
        const submit = Array.from(f.querySelectorAll("button, input[type=submit]")).filter((b) => (b as HTMLButtonElement).type === "submit")
          .map((b) => ({ text: (b.textContent || (b as HTMLInputElement).value || "").trim().slice(0, 60), selector: b.id ? `#${esc(b.id)}` : `${formSel} button[type=submit]` }));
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
