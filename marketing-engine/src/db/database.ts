import fs from "fs";
import path from "path";
import initSqlJs, { Database } from "sql.js";
import { CONFIG } from "../config/env.js";
import { enforceTenderHubBranding } from "../services/marketing-brand.js";
import { migrateBacklinkSchema } from "../services/backlinks/schema.js";

let dbInstance: Database | null = null;
let opening: Promise<Database> | null = null;
let isDirty = false;

/**
 * Save the SQLite in-memory image to disk atomically: write a sibling temp
 * file, fsync it, then rename it over the live file. A crash or full disk
 * mid-write leaves the previous complete database in place, never a torn one.
 */
export function saveDatabase(strict = false) {
  if (!dbInstance) return;
  const target = CONFIG.DB_PATH;
  const temp = `${target}.tmp-${process.pid}`;
  try {
    const buffer = Buffer.from(dbInstance.export());
    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const fd = fs.openSync(temp, "w", 0o600);
    try {
      fs.writeFileSync(fd, buffer);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
    // Persist the rename itself (POSIX); directories cannot be opened on Windows.
    try {
      const dirFd = fs.openSync(dir, "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* best effort */ }
    isDirty = false;
  } catch (err) {
    isDirty = true;
    try { fs.rmSync(temp, { force: true }); } catch { /* nothing to clean up */ }
    console.error("[Database] Failed to save database to disk.");
    if (strict) throw new Error("Database persistence failed. Writes are paused until storage recovers.");
  }
}

/**
 * Open an existing database file, or refuse. A file that exists but cannot be
 * read as SQLite (torn write, disk error, wrong file) must never be replaced by
 * an empty database: that would drop OAuth tokens and the record of published
 * posts, and the next worker pass could repost every tender.
 */
function openExisting(SQL: Awaited<ReturnType<typeof initSqlJs>>, file: string): Database {
  let db: Database | null = null;
  try {
    const fileBuffer = fs.readFileSync(file);
    if (fileBuffer.length === 0) throw new Error("file is empty");
    db = new SQL.Database(fileBuffer);
    const verdict = String(db.exec("PRAGMA quick_check")[0]?.values[0]?.[0] ?? "");
    if (verdict !== "ok") throw new Error(`integrity check failed: ${verdict || "no result"}`);
    return db;
  } catch (e) {
    try { db?.close(); } catch { /* already unusable */ }
    const message = `[Database] FATAL: ${file} exists but is not a readable SQLite database (${(e as Error).message}). `
      + "Refusing to start with an empty database; the file was left untouched. Restore it from backup.";
    console.error(message);
    throw new Error(message);
  }
}

/** Initialize SQLite database with auto-schema creation */
export function getDb(): Promise<Database> {
  if (dbInstance) return Promise.resolve(dbInstance);
  // Concurrent first callers share one load, so a process holds one image.
  opening ??= openDatabase().catch(error => { opening = null; throw error; });
  return opening;
}

async function openDatabase(): Promise<Database> {
  const SQL = await initSqlJs();
  const dir = path.dirname(CONFIG.DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let db: Database;
  if (fs.existsSync(CONFIG.DB_PATH)) {
    db = openExisting(SQL, CONFIG.DB_PATH);
    console.log(`[Database] Loaded existing database from ${CONFIG.DB_PATH}`);
  } else {
    db = new SQL.Database();
    console.log(`[Database] Initialized new database at ${CONFIG.DB_PATH}`);
  }

  db.run("BEGIN IMMEDIATE");
  try {
    migrateSchema(db);
    db.run("COMMIT");
  } catch (e) { db.run("ROLLBACK"); db.close(); throw e; }
  dbInstance = db;
  try { saveDatabase(true); } catch (e) { dbInstance = null; db.close(); throw e; }

  // Periodically persist changes every 5 seconds if dirty
  setInterval(() => {
    if (isDirty) {
      saveDatabase();
    }
  }, 5000).unref();

  return db;
}

/** Database schema migration */
function migrateSchema(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS tenders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id VARCHAR(64) UNIQUE NOT NULL,
      reference VARCHAR(128) NOT NULL,
      slug VARCHAR(255) NOT NULL,
      title TEXT NOT NULL,
      buyer VARCHAR(255),
      category VARCHAR(128),
      sector VARCHAR(64) DEFAULT 'government',
      district VARCHAR(64),
      province VARCHAR(64),
      closing_at DATETIME,
      estimated_value DECIMAL(18,2),
      document_fee DECIMAL(18,2),
      bid_security DECIMAL(18,2),
      raw_image_url TEXT,
      local_image_path TEXT,
      has_image BOOLEAN DEFAULT 0,
      tender_url TEXT NOT NULL,
      ingested_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS marketing_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tender_id INTEGER NOT NULL REFERENCES tenders(id) ON DELETE CASCADE,
      status VARCHAR(32) NOT NULL DEFAULT 'PENDING_APPROVAL',
      active_version_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS post_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES marketing_posts(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      headline VARCHAR(255) NOT NULL,
      caption TEXT NOT NULL,
      hashtags TEXT NOT NULL,
      call_to_action TEXT NOT NULL,
      template_id VARCHAR(64) NOT NULL DEFAULT 'tenderhub-default',
      generated_poster_id INTEGER,
      created_by_type VARCHAR(32) NOT NULL,
      created_by_user VARCHAR(128),
      change_summary TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS generated_posters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tender_id INTEGER NOT NULL REFERENCES tenders(id),
      template_id VARCHAR(64) NOT NULL,
      format VARCHAR(16) DEFAULT 'square',
      width INTEGER NOT NULL DEFAULT 1080,
      height INTEGER NOT NULL DEFAULT 1080,
      file_path TEXT NOT NULL,
      file_url TEXT NOT NULL,
      focal_region_json TEXT,
      blur_level INTEGER DEFAULT 25,
      overlay_tint VARCHAR(32) DEFAULT 'dark',
      render_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS social_publications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES marketing_posts(id),
      version_id INTEGER NOT NULL REFERENCES post_versions(id),
      approved_by VARCHAR(128) NOT NULL,
      approved_at DATETIME NOT NULL,
      channel VARCHAR(32) NOT NULL DEFAULT 'facebook_page',
      target_page_id VARCHAR(128) NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
      idempotency_key VARCHAR(128) UNIQUE NOT NULL,
      fb_post_id VARCHAR(128),
      fb_photo_id VARCHAR(128),
      published_url TEXT,
      published_at DATETIME,
      error_message TEXT,
      retry_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type VARCHAR(64) NOT NULL,
      entity_id VARCHAR(64) NOT NULL,
      action VARCHAR(64) NOT NULL,
      actor VARCHAR(128) NOT NULL,
      payload_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key VARCHAR(64) PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- One connected account per platform. Tokens are sealed (secret-box.ts).
    CREATE TABLE IF NOT EXISTS social_accounts (
      platform VARCHAR(16) PRIMARY KEY,
      account_id VARCHAR(128),
      account_name VARCHAR(255),
      username VARCHAR(255),
      status VARCHAR(32) NOT NULL DEFAULT 'connected',
      token_cipher TEXT,
      refresh_cipher TEXT,
      user_token_cipher TEXT,
      pages_cipher TEXT,
      token_hint VARCHAR(16),
      token_expires_at DATETIME,
      refresh_expires_at DATETIME,
      scopes TEXT,
      settings_json TEXT,
      last_verified_at DATETIME,
      last_publish_at DATETIME,
      last_error TEXT,
      connected_by VARCHAR(128),
      connected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Safe admin diagnostics only. Never contains provider tokens or secrets.
    CREATE TABLE IF NOT EXISTS social_oauth_diagnostics (
      platform VARCHAR(16) PRIMARY KEY,
      diagnostic_json TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- One independent automation/schedule per tender per platform. Keyed by the
    -- TenderHub notice id so a tender can be skipped before it is cached here.
    CREATE TABLE IF NOT EXISTS social_post_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id VARCHAR(64) NOT NULL,
      tender_id INTEGER REFERENCES tenders(id),
      post_id INTEGER REFERENCES marketing_posts(id),
      platform VARCHAR(16) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'disabled',
      automation_enabled INTEGER NOT NULL DEFAULT 0,
      schedule_mode VARCHAR(16),
      scheduled_at DATETIME,
      next_attempt_at DATETIME,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      claimed_at DATETIME,
      remote_publish_id VARCHAR(128),
      external_post_id VARCHAR(128),
      post_url TEXT,
      published_at DATETIME,
      published_version_id INTEGER,
      last_error TEXT,
      last_error_at DATETIME,
      created_by VARCHAR(128),
      updated_by VARCHAR(128),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (source_id, platform)
    );
    CREATE INDEX IF NOT EXISTS social_targets_due_idx ON social_post_targets (status, scheduled_at);

    CREATE TABLE IF NOT EXISTS benefit_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feature_key VARCHAR(100) NOT NULL,
      content_type VARCHAR(32) NOT NULL DEFAULT 'FEATURE_BENEFIT',
      locale VARCHAR(10) NOT NULL DEFAULT 'en-LK',
      claim_text TEXT NOT NULL,
      evidence_ref TEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      verified_by VARCHAR(128),
      verified_at DATETIME,
      expires_at DATETIME,
      created_by VARCHAR(128) NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS benefit_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id INTEGER NOT NULL REFERENCES benefit_claims(id),
      name VARCHAR(160) NOT NULL,
      content_type VARCHAR(32) NOT NULL,
      headline VARCHAR(160) NOT NULL,
      caption TEXT NOT NULL,
      cta_url TEXT NOT NULL,
      cta_label VARCHAR(32) NOT NULL DEFAULT 'Explore TenderHub',
      caption_style VARCHAR(20) NOT NULL DEFAULT 'direct',
      locale VARCHAR(10) NOT NULL,
      template_id VARCHAR(32) NOT NULL DEFAULT 'benefits',
      publish_channels TEXT NOT NULL DEFAULT '[]',
      publish_at DATETIME,
      weekly_slot VARCHAR(16) UNIQUE,
      poster_path TEXT,
      poster_url TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
      created_by VARCHAR(128) NOT NULL,
      approved_by VARCHAR(128),
      approved_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS benefit_publications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES benefit_campaigns(id),
      platform VARCHAR(16) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED',
      scheduled_at DATETIME NOT NULL,
      next_attempt_at DATETIME,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      claimed_at DATETIME,
      external_post_id VARCHAR(128),
      post_url TEXT,
      published_at DATETIME,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (campaign_id, platform)
    );
    CREATE INDEX IF NOT EXISTS benefit_publications_due_idx ON benefit_publications (status, scheduled_at);
    CREATE TABLE IF NOT EXISTS benefit_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(100) NOT NULL,
      file_path TEXT NOT NULL,
      created_by VARCHAR(128) NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Additive column migrations for databases created before these existed.
  const columns = (table: string) => (db.exec(`PRAGMA table_info(${table})`)[0]?.values || []).map((row) => String(row[1]));
  if (!columns("social_post_targets").includes("collection_day")) {
    db.run("ALTER TABLE social_post_targets ADD COLUMN collection_day TEXT");
  }
  if (!columns("benefit_campaigns").includes("template_id")) {
    db.run("ALTER TABLE benefit_campaigns ADD COLUMN template_id VARCHAR(32) NOT NULL DEFAULT 'benefits'");
  }
  if (!columns("benefit_campaigns").includes("publish_channels")) db.run("ALTER TABLE benefit_campaigns ADD COLUMN publish_channels TEXT NOT NULL DEFAULT '[]'");
  if (!columns("benefit_campaigns").includes("publish_at")) db.run("ALTER TABLE benefit_campaigns ADD COLUMN publish_at DATETIME");
  if (!columns("benefit_campaigns").includes("cta_label")) db.run("ALTER TABLE benefit_campaigns ADD COLUMN cta_label VARCHAR(32) NOT NULL DEFAULT 'Explore TenderHub'");
  if (!columns("benefit_campaigns").includes("caption_style")) db.run("ALTER TABLE benefit_campaigns ADD COLUMN caption_style VARCHAR(20) NOT NULL DEFAULT 'direct'");
  if (!columns("benefit_claims").includes("content_type")) {
    db.run("ALTER TABLE benefit_claims ADD COLUMN content_type VARCHAR(32) NOT NULL DEFAULT 'FEATURE_BENEFIT'");
  }
  if (!columns("benefit_campaigns").includes("weekly_slot")) {
    db.run("ALTER TABLE benefit_campaigns ADD COLUMN weekly_slot VARCHAR(16)");
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS benefit_campaigns_weekly_slot_idx ON benefit_campaigns (weekly_slot)");
  }
  if (!columns("social_post_targets").includes("retry_after_reconnect")) {
    db.run("ALTER TABLE social_post_targets ADD COLUMN retry_after_reconnect INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns("social_publications").includes("target_id")) {
    db.run("ALTER TABLE social_publications ADD COLUMN target_id INTEGER");
  }
  if (!columns("social_accounts").includes("last_publish_at")) {
    db.run("ALTER TABLE social_accounts ADD COLUMN last_publish_at DATETIME");
  }

  migrateBacklinkSchema(db);

  // Seed default settings if empty
  const res = db.exec("SELECT count(*) as cnt FROM settings");
  const count = (res[0]?.values[0]?.[0] as number) || 0;
  if (count === 0) {
    const defaults: Record<string, string> = {
      brand_name: "TenderHub.lk",
      brand_tagline: "National Procurement & Tender Network — Sri Lanka",
      website_url: "https://tenderhub.lk",
      default_hashtags: "#TenderHub #SriLankaTenders #ProcurementLK #BusinessOpportunities",
      default_cta: "View complete official bidding documents & details on TenderHub.lk",
      default_template: "tenderhub-default",
      default_blur: "24",
      ai_provider: CONFIG.AI_PROVIDER,
      facebook_page_id: CONFIG.FACEBOOK_PAGE_ID,
      auto_generate_drafts: "true",
    };

    for (const [k, v] of Object.entries(defaults)) {
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [k, v]);
    }
  }

  // Keep existing installations aligned with the permanent TenderHub-only
  // public branding rule, not only newly seeded databases.
  db.run(
    "UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = 'default_hashtags'",
    ["#TenderHub #SriLankaTenders #ProcurementLK #BusinessOpportunities"],
  );

  const versions = db.prepare(
    `SELECT pv.id, pv.headline, pv.caption, pv.hashtags, pv.call_to_action, t.tender_url
     FROM post_versions pv
     JOIN marketing_posts mp ON mp.id = pv.post_id
     JOIN tenders t ON t.id = mp.tender_id`,
  );
  while (versions.step()) {
    const row = versions.getAsObject() as Record<string, string | number | null>;
    const branded = enforceTenderHubBranding({
      headline: String(row.headline || ""),
      caption: String(row.caption || ""),
      hashtags: String(row.hashtags || ""),
      call_to_action: String(row.call_to_action || ""),
    }, String(row.tender_url || ""), { bareNames: false });
    const changed = branded.headline !== row.headline
      || branded.caption !== row.caption
      || branded.hashtags !== row.hashtags
      || branded.call_to_action !== row.call_to_action;
    if (changed) {
      db.run(
        "UPDATE post_versions SET headline = ?, caption = ?, hashtags = ?, call_to_action = ? WHERE id = ?",
        [branded.headline, branded.caption, branded.hashtags, branded.call_to_action, row.id],
      );
      db.run(
        "INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
        ["post_version", String(row.id), "BRAND_SANITIZED", "SYSTEM", JSON.stringify({ policy: "tenderhub_only" })],
      );
    }
  }
  versions.free();

  isDirty = true;
}

/** Execute query returning array of objects */
export async function queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const db = await getDb();
  const stmt = db.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const results: T[] = [];
    while (stmt.step()) results.push(stmt.getAsObject() as T);
    return results;
  } finally { stmt.free(); }
}

/** Execute query returning single object */
export async function queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
  const results = await queryAll<T>(sql, params);
  return results.length > 0 ? results[0] : null;
}

/** Single sql.js writer. No awaits between BEGIN and COMMIT or export inside a transaction. */
export async function atomicBatch(statements: Array<[string, any[]?]>) {
  if (!statements.length) return;
  const db = await getDb();
  if(isDirty)saveDatabase(true);
  db.run("BEGIN IMMEDIATE");
  try {
    for (const [sql, params] of statements) db.run(sql, params || []);
    db.run("COMMIT");
  } catch (e) { db.run("ROLLBACK"); throw e; }
  isDirty = true;
  saveDatabase(true);
}

/** Execute insert/update/delete statement and return lastInsertRowId & changes */
export async function execute(sql: string, params: any[] = []): Promise<{ lastInsertRowid: number; changes: number }> {
  const db = await getDb();
  if (isDirty) saveDatabase(true);
  db.run(sql, params);
  
  // Fetch last insert id and changes
  const lastIdRes = db.exec("SELECT last_insert_rowid() as id");
  const changesRes = db.exec("SELECT changes() as cnt");
  
  const lastInsertRowid = (lastIdRes[0]?.values[0]?.[0] as number) || 0;
  const changes = (changesRes[0]?.values[0]?.[0] as number) || 0;
  
  if (!changes && /^\s*(?:UPDATE|DELETE|INSERT)\b/i.test(sql)) return {lastInsertRowid,changes};
  isDirty = true;
  // A failed durable write must not authorize an external side effect.
  saveDatabase(true);

  return { lastInsertRowid, changes };
}
