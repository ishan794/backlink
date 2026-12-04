import type { Database } from "sql.js";

/**
 * Backlink distribution engine tables. Additive only: existing marketing,
 * social and benefits tables are never altered here.
 */
export function migrateBacklinkSchema(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS backlink_sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(160) NOT NULL,
      url TEXT NOT NULL,
      domain VARCHAR(160) NOT NULL UNIQUE,
      login_url TEXT,
      registration_url TEXT,
      category VARCHAR(64),
      priority VARCHAR(4),
      relevance VARCHAR(32),
      cost VARCHAR(160),
      requirements TEXT,
      notes TEXT,
      accepts_lk VARCHAR(64),
      account_email VARCHAR(255),
      account_status VARCHAR(24) NOT NULL DEFAULT 'none',
      backlink_availability VARCHAR(24) NOT NULL DEFAULT 'unknown',
      link_rel VARCHAR(16) NOT NULL DEFAULT 'unknown',
      link_rel_verified INTEGER NOT NULL DEFAULT 0,
      link_rel_evidence TEXT,
      cloudflare_status VARCHAR(24) NOT NULL DEFAULT 'unknown',
      challenge_status VARCHAR(24) NOT NULL DEFAULT 'unknown',
      login_status VARCHAR(24) NOT NULL DEFAULT 'untested',
      publishing_capability VARCHAR(24) NOT NULL DEFAULT 'manual',
      automation_policy VARCHAR(24) NOT NULL DEFAULT 'manual',
      automation_confirmed_by VARCHAR(128),
      automation_confirmed_at DATETIME,
      requires_approval INTEGER NOT NULL DEFAULT 1,
      login_config_json TEXT,
      publish_config_json TEXT,
      content_rules_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_verified_at DATETIME,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Sealed secrets. site_id NULL = the shared identity, which a site may
    -- reference but is never assumed to work anywhere until tested.
    CREATE TABLE IF NOT EXISTS backlink_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER UNIQUE REFERENCES backlink_sites(id) ON DELETE CASCADE,
      label VARCHAR(64) NOT NULL DEFAULT 'site',
      username_hint VARCHAR(64),
      secret_cipher TEXT NOT NULL,
      use_shared INTEGER NOT NULL DEFAULT 0,
      updated_by VARCHAR(128),
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS backlink_shared_identity_idx
      ON backlink_credentials (label) WHERE site_id IS NULL;

    CREATE TABLE IF NOT EXISTS backlink_sessions (
      site_id INTEGER PRIMARY KEY REFERENCES backlink_sites(id) ON DELETE CASCADE,
      state_cipher TEXT NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'active',
      established_by VARCHAR(16) NOT NULL DEFAULT 'automation',
      established_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_checked_at DATETIME,
      expires_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS backlink_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES backlink_sites(id) ON DELETE CASCADE,
      kind VARCHAR(16) NOT NULL,
      outcome VARCHAR(32) NOT NULL,
      http_status INTEGER,
      cloudflare INTEGER NOT NULL DEFAULT 0,
      challenge VARCHAR(32),
      login_form INTEGER NOT NULL DEFAULT 0,
      egress_ip VARCHAR(64),
      detail TEXT,
      duration_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS backlink_verifications_site_idx ON backlink_verifications (site_id, created_at);

    CREATE TABLE IF NOT EXISTS backlink_egress_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observed_ip VARCHAR(64),
      expected_ip VARCHAR(64),
      via_proxy INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL,
      latency_ms INTEGER,
      error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS backlink_content (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES backlink_sites(id) ON DELETE CASCADE,
      tender_id INTEGER REFERENCES tenders(id),
      kind VARCHAR(24) NOT NULL DEFAULT 'tender_promo',
      title VARCHAR(255) NOT NULL,
      description TEXT NOT NULL,
      keywords TEXT,
      tags TEXT,
      anchor_text VARCHAR(160) NOT NULL,
      target_url TEXT NOT NULL,
      poster_id INTEGER,
      poster_path TEXT,
      content_hash VARCHAR(64) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'PENDING_APPROVAL',
      approved_by VARCHAR(128),
      approved_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, content_hash)
    );

    CREATE TABLE IF NOT EXISTS backlink_publications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES backlink_sites(id) ON DELETE CASCADE,
      content_id INTEGER NOT NULL REFERENCES backlink_content(id) ON DELETE CASCADE,
      mode VARCHAR(8) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'QUEUED',
      idempotency_key VARCHAR(128) NOT NULL UNIQUE,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at DATETIME,
      claimed_at DATETIME,
      live_url TEXT,
      external_id VARCHAR(160),
      artifact_path TEXT,
      last_error TEXT,
      requested_by VARCHAR(128),
      published_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS backlink_publications_due_idx ON backlink_publications (status, next_attempt_at);

    CREATE TABLE IF NOT EXISTS backlink_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES backlink_sites(id) ON DELETE CASCADE,
      publication_id INTEGER REFERENCES backlink_publications(id) ON DELETE SET NULL,
      page_url TEXT NOT NULL UNIQUE,
      status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      rel VARCHAR(64),
      classification VARCHAR(16),
      anchor_text TEXT,
      target_href TEXT,
      http_status INTEGER,
      first_seen_at DATETIME,
      last_seen_at DATETIME,
      lost_at DATETIME,
      last_checked_at DATETIME,
      check_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Additive columns for account registration (added after the first release).
  const cols = (db.exec("PRAGMA table_info(backlink_sites)")[0]?.values || []).map((r) => String(r[1]));
  const add: Array<[string, string]> = [["register_config_json", "TEXT"], ["auto_register_confirmed_by", "VARCHAR(128)"], ["auto_register_confirmed_at", "DATETIME"]];
  for (const [col, def] of add) if (!cols.includes(col)) db.run(`ALTER TABLE backlink_sites ADD COLUMN ${col} ${def}`);

  // Gmail mailboxes that receive account verification emails (app password sealed).
  db.run(`CREATE TABLE IF NOT EXISTS backlink_mailboxes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email VARCHAR(255) NOT NULL UNIQUE,
    host VARCHAR(128) NOT NULL,
    port INTEGER NOT NULL,
    secret_cipher TEXT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'untested',
    last_checked_at DATETIME,
    last_error TEXT,
    updated_by VARCHAR(128),
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Remove rows left behind by site deletions before cascades were explicit.
  for (const table of ["backlink_links", "backlink_publications", "backlink_content", "backlink_verifications", "backlink_sessions"]) {
    db.run(`DELETE FROM ${table} WHERE site_id NOT IN (SELECT id FROM backlink_sites)`);
  }
  db.run("DELETE FROM backlink_credentials WHERE site_id IS NOT NULL AND site_id NOT IN (SELECT id FROM backlink_sites)");
}
