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
  const add: Array<[string, string]> = [["register_config_json", "TEXT"], ["auto_register_confirmed_by", "VARCHAR(128)"], ["auto_register_confirmed_at", "DATETIME"], ["dashboard_url", "TEXT"],
    // Human-in-the-loop: the person step a site needs, and the staff approval of its first live post.
    ["human_step", "VARCHAR(32)"], ["human_step_note", "TEXT"], ["first_live_approved_by", "VARCHAR(128)"], ["first_live_approved_at", "DATETIME"],
    // Persistent human-workflow status (derived from verified facts; BLOCKED can be set by staff).
    ["human_status", "VARCHAR(24)"], ["human_status_note", "TEXT"], ["human_status_at", "DATETIME"], ["human_status_blocked", "TEXT"]];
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

  // Weekly ad schedule (one row) and every scheduled ad it made.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_schedule (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    weekly_limit INTEGER NOT NULL DEFAULT 5,
    per_site_weekly_limit INTEGER NOT NULL DEFAULT 1,
    auto_approve INTEGER NOT NULL DEFAULT 0,
    slot_days VARCHAR(40) NOT NULL DEFAULT 'mon,tue,wed,thu,fri',
    slot_hour INTEGER NOT NULL DEFAULT 10,
    last_run_at DATETIME,
    last_result TEXT,
    updated_by VARCHAR(128),
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run("INSERT OR IGNORE INTO backlink_schedule (id) VALUES (1)");
  db.run(`CREATE TABLE IF NOT EXISTS backlink_schedule_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_key VARCHAR(10) NOT NULL,
    site_id INTEGER NOT NULL,
    content_id INTEGER,
    publication_id INTEGER,
    status VARCHAR(24) NOT NULL,
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_backlink_schedule_runs_week ON backlink_schedule_runs (week_key, site_id)");

  // Daily batch: N posters a day (default 3), one website each. Kept forever,
  // so the rotation and the no-repeat poster rule survive redeploys.
  const schedCols = (db.exec("PRAGMA table_info(backlink_schedule)")[0]?.values || []).map((r) => String(r[1]));
  if (!schedCols.includes("daily_posters")) db.run("ALTER TABLE backlink_schedule ADD COLUMN daily_posters INTEGER NOT NULL DEFAULT 3");
  db.run(`CREATE TABLE IF NOT EXISTS backlink_daily_posters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_key VARCHAR(10) NOT NULL,
    slot INTEGER NOT NULL,
    design_key VARCHAR(32),
    image_hash VARCHAR(64),
    poster_path TEXT,
    site_id INTEGER,
    content_id INTEGER,
    run_id INTEGER,
    status VARCHAR(24) NOT NULL DEFAULT 'generating',
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (day_key, slot)
  )`);
  // One poster per website per day, and a design or image is never used twice.
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_daily_site ON backlink_daily_posters (day_key, site_id) WHERE site_id IS NOT NULL");
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_daily_design ON backlink_daily_posters (design_key) WHERE design_key IS NOT NULL");
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_daily_image ON backlink_daily_posters (image_hash) WHERE image_hash IS NOT NULL");

  // Free-site finder: every catalog run and every candidate it added, with the
  // automatic read-only check (form + terms) so the dashboard can show the process.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_discovery_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor VARCHAR(120),
    source TEXT,
    status VARCHAR(16) NOT NULL DEFAULT 'running',
    scanned INTEGER NOT NULL DEFAULT 0,
    matched INTEGER NOT NULL DEFAULT 0,
    already_known INTEGER NOT NULL DEFAULT 0,
    added INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS backlink_discovery_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER,
    site_id INTEGER NOT NULL UNIQUE,
    evidence TEXT,
    stage VARCHAR(16) NOT NULL DEFAULT 'added',
    page_challenge VARCHAR(40),
    form_count INTEGER,
    field_count INTEGER,
    terms_url TEXT,
    terms_flags TEXT,
    verdict VARCHAR(24),
    verdict_reason TEXT,
    checked_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  // Page structure observed while a person signed in or registered in the
  // verification browser: selectors and navigation only, never field values.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_workflows (
    site_id INTEGER PRIMARY KEY REFERENCES backlink_sites(id) ON DELETE CASCADE,
    steps_json TEXT NOT NULL,
    step_count INTEGER NOT NULL DEFAULT 0,
    uncertain_count INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL DEFAULT 'observed',
    session_saved INTEGER NOT NULL DEFAULT 0,
    observed_by VARCHAR(128),
    observed_at DATETIME,
    reviewed_by VARCHAR(128),
    reviewed_at DATETIME
  )`);
  // 1.0.64 poster library: every rendered poster saved once (unique image, and
  // unique design per format) and reused; a poster never goes twice to one site.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_posters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    design_key VARCHAR(32),
    image_hash VARCHAR(64) NOT NULL UNIQUE,
    poster_path TEXT NOT NULL,
    format VARCHAR(16) NOT NULL DEFAULT 'portrait',
    title TEXT,
    description TEXT,
    source VARCHAR(24),
    status VARCHAR(16) NOT NULL DEFAULT 'available',
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_posters_design ON backlink_posters (design_key, format) WHERE design_key IS NOT NULL");
  db.run(`CREATE TABLE IF NOT EXISTS backlink_poster_uses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    poster_id INTEGER NOT NULL,
    site_id INTEGER NOT NULL,
    content_id INTEGER,
    publication_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (poster_id, site_id)
  )`);
  const dailyCols = (db.exec("PRAGMA table_info(backlink_daily_posters)")[0]?.values || []).map((r) => String(r[1]));
  if (!dailyCols.includes("poster_id")) db.run("ALTER TABLE backlink_daily_posters ADD COLUMN poster_id INTEGER");

  // Duplicate protection: one active live listing per one-listing website (the
  // lock row is held while the publication is queued, in progress, submitted or
  // live, and released when it fails or is cancelled), and a listing URL is
  // recorded once.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_site_locks (
    site_id INTEGER PRIMARY KEY,
    publication_id INTEGER NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  try {
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_pub_live_url ON backlink_publications (live_url) WHERE live_url IS NOT NULL");
  } catch (e) {
    console.error("[Backlinks] Unique live_url index not created (duplicate URLs exist):", e instanceof Error ? e.message : e);
  }

  // Daily job: a stored report per day and a lease so one run happens at a time.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_daily_reports (
    day_key VARCHAR(10) PRIMARY KEY,
    status VARCHAR(16) NOT NULL DEFAULT 'running',
    report_json TEXT,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS backlink_job_locks (
    name VARCHAR(40) PRIMARY KEY,
    holder VARCHAR(80) NOT NULL,
    expires_at DATETIME NOT NULL
  )`);

  // Excluded websites are marked, never deleted (history stays), and their
  // domains are remembered so discovery never adds them again.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_excluded_domains (
    domain TEXT PRIMARY KEY, reason TEXT NOT NULL, excluded_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  const siteCols = (db.exec("PRAGMA table_info(backlink_sites)")[0]?.values || []).map((r) => String(r[1]));
  for (const [col, def] of [["excluded_at", "DATETIME"], ["excluded_reason", "TEXT"]] as const) {
    if (!siteCols.includes(col)) db.run(`ALTER TABLE backlink_sites ADD COLUMN ${col} ${def}`);
  }
  // Staff-managed discovery sources: single website URLs to check, or a URL of
  // a plain list (one website per line, or JSON array) the staff may use.
  db.run(`CREATE TABLE IF NOT EXISTS backlink_discovery_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind VARCHAR(12) NOT NULL,
    url TEXT NOT NULL UNIQUE,
    label TEXT,
    region VARCHAR(8),
    status VARCHAR(16) NOT NULL DEFAULT 'new',
    result TEXT,
    site_id INTEGER,
    added_by VARCHAR(128),
    checked_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Remove rows left behind by site deletions before cascades were explicit.
  for (const table of ["backlink_links", "backlink_publications", "backlink_content", "backlink_verifications", "backlink_sessions", "backlink_schedule_runs", "backlink_discovery_candidates", "backlink_workflows"]) {
    db.run(`DELETE FROM ${table} WHERE site_id NOT IN (SELECT id FROM backlink_sites)`);
  }
  db.run("DELETE FROM backlink_credentials WHERE site_id IS NOT NULL AND site_id NOT IN (SELECT id FROM backlink_sites)");
}
