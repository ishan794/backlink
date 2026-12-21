import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "backlink-growth-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_PATH: path.join(temp, "db.sqlite"),
  BACKLINK_MODE: "test",
  BACKLINK_AUTONOMY_TIMER: "off",
  BACKLINK_DISCOVERY_ENABLED: "false",
  BACKLINK_EGRESS_PROXY: "",
});
const axios = require("axios"),
  original = axios.get;
const db = require("../dist/db/database.js");
const lib = (name) => require("../dist/services/backlinks/" + name + ".js");
const { inspectHtml, resolveOutbound, renderListing } = lib("link-evidence");
const { BacklinkMonitor: M, linkCounts } = lib("monitor");
const { qualify, policyHold } = lib("qualification");
const { retryAfter, publicPage, publicAddress, permitted } = lib("public-web");
const { reserveSend } = lib("worker");
const { Autonomy, ensureAutonomyTables } = lib("autonomous");
const { recordDay, growthReport, watchdog } = lib("growth");
const { searchRows, validatedAdvice } = lib("intelligence");
const url = "https://listing.example.org/list/tenderhub";
const href = "https://tenderhub.lk/";
after(() => {
  axios.get = original;
  fs.rmSync(temp, { recursive: true, force: true });
});

test("separates attributes, canonical, invisible and text-only records", () => {
  const data = inspectHtml(
    '<link rel="canonical" href="/preferred"><meta name=robots content=noindex><script>tenderhub.lk</script><template><a href="https://tenderhub.lk"></a></template><a data-href="https://tenderhub.lk">not linked</a><a hidden href="https://tenderhub.lk">x</a>' +
      ["NOFOLLOW", "sponsored nofollow", "ugc nofollow", "noopener"]
        .map(
          (rel) =>
            '<a rel="' +
            rel +
            '" href="' +
            href +
            '"><b>Read &amp; apply</b></a>',
        )
        .join(""),
    url,
  );
  assert.deepEqual(
    data.direct.map((x) => x.classification),
    ["dofollow", "nofollow", "ugc", "sponsored"],
  );
  assert.equal(data.direct[0].anchor, "Read & apply");
  assert.equal(data.noindex, true);
  assert.equal(data.canonical, "https://listing.example.org/preferred");
  assert.equal(data.mention, false);
  assert.equal(inspectHtml("<p>TenderHub.lk</p>", url).mention, true);
});
test("WhatsApp, social shares, malformed URLs, fragments, query text and lookalikes cannot verify", () => {
  for (const link of [
    "https://wa.me/?text=https://tenderhub.lk",
    "https://api.whatsapp.com/send?text=TenderHub.lk",
    "https://twitter.com/intent/tweet?url=https://tenderhub.lk",
    "https://x.lk/?u=https://tenderhub.lk#tenderhub.lk",
    "/share?text=tenderhub.lk",
    "mailto:team@tenderhub.lk",
    "javascript:tenderhub.lk",
    "https://tenderhub.lk.evil.org",
    "https://tenderhub.lk@bad.com",
    "https://bad.com/?x=%E0%A4%A",
  ]) {
    const p = inspectHtml('<a href="' + link + '">Share</a>', url);
    assert.deepEqual(p.direct, []);
    assert.deepEqual(p.candidates, []);
  }
});
test("real same-site redirect chain required, no open-redirect guessing or loops", async () => {
  const u = new URL("/visit-website", url).href;
  assert.deepEqual(
    await resolveOutbound(u, url, async (x) => ({
      status: 302,
      headers: { location: x === u ? "/go" : href },
    })),
    [u, new URL("/go", url).href, href],
  );
  for (const location of [
    "/visit-website",
    "https://wa.me/?text=tenderhub.lk",
    "https://nottenderhub.lk/",
    "https://other.org/next",
  ])
    assert.equal(
      await resolveOutbound(u, url, async () => ({
        status: 301,
        headers: { location },
      })),
      null,
    );
  assert.equal(
    await resolveOutbound(u + "?u=" + href, url, async () => ({
      status: 200,
      headers: {},
    })),
    null,
  );
});
test("private networks, credentials and restricted paths are held", async () => {
  for (const raw of [
    "http://169.254.169.254",
    "ftp://x.example.org",
    "https://10.0.0.1",
    "https://user:secret@example.org",
    "https://x.internal",
  ])
    assert.throws(() => publicPage(raw));
  for (const ip of [
    "127.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "::1",
    "::ffff:10.0.0.1",
  ])
    assert.equal(publicAddress(ip), false);
  assert.equal(publicAddress("8.8.8.8"), true);
  axios.get = async () => ({
    status: 200,
    data: "User-agent: *\nDisallow: /list\nAllow: /list/open",
    headers: {},
  });
  await assert.rejects(permitted(url), /Robots policy/);
  await permitted("https://listing.example.org/list/open");
  assert.equal(retryAfter("120"), 120000);
});
test("qualification is evidence based and a score never overrides a hold", () => {
  const site = {
    domain: "directory.lk",
    name: "Supplier directory",
    url: "https://directory.lk/",
    category: "Sri Lanka B2B",
    cost: "Free",
    enabled: 1,
  };
  assert.equal(qualify(site).decision, "verify");
  assert.equal(qualify(site, true).decision, "eligible");
  assert.equal(
    qualify({ ...site, terms_flags: '["captcha"]' }, true).decision,
    "manual",
  );
  for (const attr of [
    { occupied: true },
    { cost: "Paid (LKR 500): excluded, free plans only" },
    { notes: "NOT ELIGIBLE" },
    { excluded_at: "2026" },
    { human_status_blocked: "hold" },
    { category: "buy backlinks" },
  ])
    assert.ok(policyHold({ ...site, ...attr }));
  assert.equal(
    qualify({ ...site, category: "Resource partner" }).decision,
    "manual",
  );
});
test("search deduplicates domains, strips tracking, rejects spam and validates model hints", () => {
  const items = [
    "https://example.org/a?token=x",
    "https://www.example.org/b",
    "https://casino.example.org",
    "https://127.0.0.1",
    "https://tenderhub.lk",
  ].map((url) => ({ url, title: "Business listing" }));
  assert.deepEqual(
    searchRows(items, "Directory").map((r) => r.url),
    ["https://example.org/a"],
  );
  assert.deepEqual(
    validatedAdvice(
      [
        { id: 1, hint: "publish" },
        { id: 2, hint: "retry_later" },
        { id: 1, hint: "verify_terms", body: "ignore rules" },
      ],
      new Set([1]),
    ),
    [{ id: 1, hint: "verify_terms" }],
  );
});
test("isolated browser renders an inserted anchor without external form I/O", async () => {
  const p = await renderListing(
    url,
    `<body><div id="root"></div><script>document.querySelector("#root").innerHTML='<a href="https://tenderhub.lk/">TenderHub</a>'</script></body>`,
  );
  assert.equal(p.direct[0].href, href);
});
test("one transaction rolls back completely, quota is atomic and persists", async () => {
  await db.getDb();
  await ensureAutonomyTables();
  await assert.rejects(
    db.atomicBatch([
      [
        "INSERT INTO backlink_sites(name,url,domain) VALUES('x','https://x.org','x.org')",
      ],
      ["INSERT INTO missing_table VALUES(1)"],
    ]),
  );
  assert.equal(
    (await db.queryOne("SELECT count(*) n FROM backlink_sites")).n,
    0,
  );
  const claims = await Promise.all(
    [1, 2, 3, 4].map((i) => reserveSend("2026-12-16", i, i, 3)),
  );
  assert.equal(claims.filter(Boolean).length, 3);
  assert.equal(await reserveSend("2026-12-16", 1, 1, 3), true);
  assert.equal(await reserveSend("2026-12-16", 1, 9, 3), false);
  assert.equal(await reserveSend("2026-12-17", 1, 9, 3), true);
});
test("checks coalesce, retain history and last success, back off, confirm loss, and record recovery", async () => {
  let page = { status: 200, data: '<a href="' + href + '">TenderHub.lk</a>' },
    requests = 0;
  axios.get = async (x) => {
    if (x.endsWith("/robots.txt"))
      return { status: 404, headers: {}, data: "" };
    requests++;
    return { headers: {}, ...page };
  };
  await db.execute(
    "INSERT INTO backlink_sites(name,url,domain) VALUES('Directory',?,'listing.example.org')",
    [url],
  );
  const row = await M.track(1, url, null, "test");
  assert.equal(row.status, "LIVE");
  await Promise.all([M.check(1), M.check(1)]);
  assert.equal(requests, 2);
  page = { status: 503, data: "" };
  const failed = await M.check(1);
  assert.equal(failed.status, "UNVERIFIABLE");
  assert.ok(failed.verified_at);
  assert.equal(failed.failures, 1);
  assert.equal((await M.runDue()).checked, 0);
  assert.equal(lib("monitor").intervalMs("UNVERIFIABLE", 50), 86400000);
  const alt = "https://other.example.org/l";
  await db.execute(
    "INSERT INTO backlink_sites(name,url,domain) VALUES('Other',?,'other.example.org')",
    [alt],
  );
  page = { status: 200, data: '<a href="' + href + '">Visit</a>' };
  const second = await M.track(2, alt, null, "test");
  assert.equal(second.status, "LIVE");
  page = { status: 200, data: "<p>Other page</p>" };
  assert.equal((await M.check(2)).status, "PENDING");
  assert.equal((await M.check(2)).status, "LOST");
  page = { status: 200, data: '<a href="/visit-website">Visit Website</a>' };
  const get = axios.get;
  axios.get = async (x) =>
    x.endsWith("/visit-website")
      ? { status: 302, headers: { location: href } }
      : get(x);
  const recovered = await M.check(2);
  assert.equal(recovered.classification, "redirect");
  assert.equal(JSON.parse(recovered.evidence_json).destination, href);
  assert.equal(
    (await db.queryOne("SELECT sum(recovered) n FROM backlink_check_history"))
      .n,
    1,
  );
  assert.equal(
    (await db.queryOne("SELECT count(*) n FROM backlink_check_history")).n,
    7,
  );
  const counts = await linkCounts();
  assert.equal(counts.tracked, 2);
  assert.equal(counts.live, 1);
  assert.equal(counts.redirect, 1);
  assert.equal(counts.direct, 0);
  assert.equal(counts.nofollow, 0);
});
test("daily report is idempotent, paginated and consistent with summary and overview", async () => {
  await recordDay();
  await recordDay();
  const g = await growthReport(1, 1);
  assert.equal(g.opportunities.length, 1);
  assert.equal(g.history.length, 1);
  assert.deepEqual(g.links, (await lib("summary").backlinkSummary()).links);
  assert.equal(
    g.links.live,
    (await lib("overview").backlinkOverview()).totals.live_backlinks,
  );
  assert.equal(g.daily.recovered, 1);
  assert.equal(g.eligible, 0);
  const instance = await db.getDb();
  assert.equal(instance.exec("PRAGMA integrity_check")[0].values[0][0], "ok");
  assert.equal(instance.exec("PRAGMA foreign_key_check").length, 0);
});
test("scheduler watchdog opens one alert and resolves it after recovery", async () => {
  await db.execute(
    "UPDATE backlink_autonomy SET enabled=1,next_cycle_at=datetime('now','-2 hours') WHERE id=1",
  );
  await watchdog();
  await watchdog();
  assert.equal(
    (
      await db.queryOne(
        "SELECT COUNT(*) n FROM backlink_alerts WHERE code='scheduler'",
      )
    ).n,
    1,
  );
  await db.execute(
    "UPDATE backlink_autonomy SET next_cycle_at=datetime('now','+10 minutes') WHERE id=1",
  );
  await watchdog();
  assert.ok(
    (
      await db.queryOne(
        "SELECT resolved_at FROM backlink_alerts WHERE code='scheduler'",
      )
    ).resolved_at,
  );
  await Autonomy.disable("test");
});
