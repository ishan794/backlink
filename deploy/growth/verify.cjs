// Mount at /app/verify.cjs in a read-only, network-disabled container. Supply the snapshot over stdin.
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  crypto = require("node:crypto");
const file = "/tmp/rehearsal.db";
Object.assign(process.env, {
  NODE_ENV: "test",
  BACKLINK_MODE: "test",
  BACKLINK_DISCOVERY_ENABLED: "false",
  BACKLINK_AUTONOMY_TIMER: "off",
  DATABASE_PATH: file,
  AI_PROVIDER: "fallback",
  MARKETING_API_KEY: crypto.randomBytes(32).toString("hex"),
  BACKLINK_CREDENTIAL_KEY: crypto.randomBytes(32).toString("hex"),
});
(async () => {
  const bytes = fs.readFileSync(0);
  assert(bytes.length > 4096);
  const SQL = await require("sql.js")(),
    old = new SQL.Database(bytes);
  const rows = (db, sql) => db.exec(sql)[0]?.values || [];
  const check = (db) => {
    assert.equal(rows(db, "PRAGMA integrity_check")[0][0], "ok");
    assert.equal(rows(db, "PRAGMA foreign_key_check").length, 0);
  };
  check(old);
  fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  const store = require("./dist/db/database.js");
  const db = await store.getDb();
  const {
    ensureAutonomyTables,
  } = require("./dist/services/backlinks/autonomous.js");
  const {
    recordDay,
    growthReport,
  } = require("./dist/services/backlinks/growth.js");
  await ensureAutonomyTables();
  const day = await recordDay();
  const report = await growthReport();
  const hist = "SELECT COUNT(*) FROM backlink_check_history";
  const initial = rows(db, hist)[0][0];
  require("./dist/services/backlinks/schema.js").migrateBacklinkSchema(db);
  assert.equal(rows(db, hist)[0][0], initial);
  store.saveDatabase(true);
  const saved = new SQL.Database(fs.readFileSync(file));
  check(saved);
  const counts = {};
  for (const table of [
    "backlink_sites",
    "backlink_links",
    "backlink_content",
    "backlink_publications",
    "backlink_posters",
    "backlink_site_locks",
    "backlink_discovery_candidates",
    "backlink_autonomy_runs",
  ]) {
    const sql = "SELECT rowid FROM " + table + " ORDER BY rowid";
    const original = rows(old, sql);
    assert.deepEqual(rows(saved, sql), original);
    counts[table] = original.length;
  }
  assert.equal(report.links.tracked, counts.backlink_links);
  assert(initial >= report.links.tracked);
  assert.equal(report.registered, counts.backlink_sites);
  assert.equal(
    Object.values(day.counts).reduce((a, b) => a + b, 0),
    report.registered,
  );
  console.log(
    JSON.stringify({
      integrity: "ok",
      foreignKeyErrors: 0,
      counts,
      checks: initial,
      eligible: report.eligible,
      qualified: day.counts,
      limit: report.daily_limit,
    }),
  );
  process.exit(0);
})().catch((e) => {
  console.error(e.name, e.message.slice(0, 160));
  process.exit(1);
});
