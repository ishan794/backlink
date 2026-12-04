import assert from "node:assert/strict";
import test from "node:test";
import { enforceTenderHubBranding } from "../dist/services/marketing-brand.js";

test("replaces upstream and competitor brands in every marketing field", () => {
  const result = enforceTenderHubBranding({
    headline: "New notice from tendernotices.lk",
    summary: "Also listed on SmartTenders and Tenderlive.lk",
    caption: "Read https://tenders.lk/item/1 and promise.lk today",
    hashtags: "#TendersLK #eTenders #Tenderlive #TenderliveLK #ProcurementLK",
    call_to_action: "Apply at https://example.com/tender",
  }, "https://tenderhub.lk/tenders/example");

  const combined = Object.values(result).join(" ").toLowerCase();
  for (const forbidden of ["tenderlive", "tendernotices.lk", "promise.lk", "tenders.lk", "smarttenders", "etenders", "example.com"]) {
    assert.equal(combined.includes(forbidden), false, forbidden);
  }
  assert.match(result.caption, /TenderHub\.lk/i);
  assert.match(result.hashtags, /#TenderHub\b/);
  assert.match(result.call_to_action, /https:\/\/tenderhub\.lk\/tenders\/example/);
});

test("replaces bare upstream source names without a domain", () => {
  const result = enforceTenderHubBranding({
    headline: "Fresh from TenderNotices",
    summary: "Listed on Tender Live and the national e-GP system",
    caption: "Submit through PROMISE or the Promise portal (eGP).",
    hashtags: "#TenderNotices #eGP #Promise #TenderLive #Procurement",
    call_to_action: "See the e-GP listing on TenderHub.lk",
  }, "https://tenderhub.lk/tenders/example");

  const combined = Object.values(result).join(" ");
  assert.doesNotMatch(combined, /tendernotices|tender\s*live|promise|\be-?gp\b/i);
  assert.match(result.summary, /TenderHub e-Procurement/);
  assert.match(result.caption, /TenderHub e-Procurement/);
  assert.equal(result.hashtags, "#TenderHub #Procurement");
});

test("the stored-record policy keeps the original rule set so existing versions are not rewritten", () => {
  const stored = { headline: "National e-GP notice", caption: "Seen on TenderNotices. TenderHub.lk", hashtags: "#TenderHub #eGP", call_to_action: "Apply on TenderHub.lk" };
  assert.deepEqual(enforceTenderHubBranding(stored, null, { bareNames: false }), { ...stored, summary: "" });
});

test("leaves ordinary words that resemble source names untouched", () => {
  const caption = "We promise timely updates on new tender notices. Promises kept: tender lives on, compromise none. GPS-tagged sites.";
  const result = enforceTenderHubBranding({ caption: `${caption} TenderHub.lk` });
  assert.equal(result.caption, `${caption} TenderHub.lk`);
});

test("preserves factual authority names and official TenderHub links", () => {
  const result = enforceTenderHubBranding({
    caption: "Ministry of Finance procurement notice: https://tenderhub.lk/tenders/abc",
    hashtags: "#TenderHub #GovernmentProcurement",
  }, "https://tenderhub.lk/tenders/abc");

  assert.match(result.caption, /Ministry of Finance/);
  assert.match(result.caption, /https:\/\/tenderhub\.lk\/tenders\/abc/);
});
