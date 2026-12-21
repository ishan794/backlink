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

  // Additive upgrade. Never purge evidence or publications on startup.
  const columns = new Set((db.exec("PRAGMA table_info(backlink_links)")[0]?.values || []).map(r => r[1]));
  for (const [name, type] of Object.entries({
    verified_at: "DATETIME", first_verified_at: "DATETIME", next_check_at: "DATETIME",
    failures: "INTEGER NOT NULL DEFAULT 0", misses: "INTEGER NOT NULL DEFAULT 0",
    canonical_url: "TEXT", evidence_json: "TEXT", indexability: "TEXT"
  })) if (!columns.has(name)) db.run("ALTER TABLE backlink_links ADD COLUMN " + name + " " + type);
  db.run(`
    CREATE TABLE IF NOT EXISTS backlink_check_history (
      id INTEGER PRIMARY KEY, link_id INTEGER NOT NULL, checked_at DATETIME NOT NULL,
      status TEXT NOT NULL, classification TEXT, http_status INTEGER, evidence_json TEXT,
      error TEXT, recovered INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_check_history_link ON backlink_check_history(link_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_check_time ON backlink_check_history(checked_at);
    CREATE INDEX IF NOT EXISTS idx_check_due ON backlink_links(next_check_at,last_checked_at);
    CREATE INDEX IF NOT EXISTS idx_links_site ON backlink_links(site_id,status);
    CREATE INDEX IF NOT EXISTS idx_publications_site ON backlink_publications(site_id,mode,status);
    CREATE INDEX IF NOT EXISTS idx_audit_entity_time ON audit_logs(entity_type,entity_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_discovery_stage ON backlink_discovery_candidates(stage,checked_at);
    CREATE TABLE IF NOT EXISTS backlink_send_budget (
      day TEXT NOT NULL, site_id INTEGER NOT NULL,publication_id INTEGER NOT NULL,
      reserved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(day,site_id), UNIQUE(day,publication_id));
    CREATE TABLE IF NOT EXISTS backlink_qualification (
      site_id INTEGER PRIMARY KEY, domain TEXT NOT NULL, score INTEGER NOT NULL, decision TEXT NOT NULL,
      reason TEXT NOT NULL, signals_json TEXT NOT NULL, source TEXT, checked_at DATETIME NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_qualification_queue ON backlink_qualification(decision,score DESC,site_id);
    CREATE TABLE IF NOT EXISTS backlink_daily_metrics (
      day TEXT PRIMARY KEY, metrics_json TEXT NOT NULL, updated_at DATETIME NOT NULL);
    CREATE TABLE IF NOT EXISTS backlink_catalog_reviews (
      domain TEXT PRIMARY KEY, source TEXT NOT NULL, url TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL,
      first_seen DATETIME DEFAULT CURRENT_TIMESTAMP, evaluated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS idx_catalog_date ON backlink_catalog_reviews(evaluated_at);
    CREATE TABLE IF NOT EXISTS backlink_source_runs (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, bucket TEXT NOT NULL, started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME, status TEXT NOT NULL, scanned INTEGER DEFAULT 0, added INTEGER DEFAULT 0, error TEXT, result_json TEXT,
      UNIQUE(source,bucket));
    CREATE TABLE IF NOT EXISTS backlink_alerts (
      code TEXT PRIMARY KEY, message TEXT NOT NULL, opened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME, last_sent_at DATETIME);
    CREATE TABLE IF NOT EXISTS backlink_outreach (
      site_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, draft TEXT NOT NULL, status TEXT DEFAULT 'review',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  if (!columns.has("verified_at")) {
    db.run(`INSERT INTO backlink_check_history(link_id,checked_at,status,classification,http_status,evidence_json,error)
      SELECT id,COALESCE(last_checked_at,created_at,CURRENT_TIMESTAMP),status,classification,http_status,
        json_object('legacy',1,'href',target_href,'anchor',anchor_text,'rel',rel),last_error FROM backlink_links`);
    db.run("UPDATE backlink_links SET first_verified_at=first_seen_at,verified_at=last_seen_at WHERE status='LIVE' AND classification IN ('dofollow','nofollow') AND (target_href LIKE 'https://tenderhub.lk/%' OR target_href LIKE 'https://www.tenderhub.lk/%')");
    // Carry forward today's sends when upgrading mid-day, before enforcing the cap.
    db.run(`INSERT OR IGNORE INTO backlink_send_budget(day,site_id,publication_id,reserved_at)
      SELECT date(a.created_at,'+330 minutes'),p.site_id,p.id,a.created_at FROM audit_logs a
      JOIN backlink_publications p ON p.id=CAST(a.entity_id AS INTEGER)
      WHERE a.entity_type='backlink_publication' AND a.action='PUBLICATION_SUBMITTED' AND p.mode='live'
      AND date(a.created_at,'+330 minutes')=date('now','+330 minutes')`);
    db.run("UPDATE backlink_links SET status='PENDING', next_check_at=CURRENT_TIMESTAMP WHERE status='LIVE'");
  }

  // 2.2.0 brand mention tracker: what each listing page shows about the brand (yes / no only).
  const linkCols = new Set((db.exec("PRAGMA table_info(backlink_links)")[0]?.values || []).map(r => r[1]));
  for (const [name, type] of Object.entries({
    brand_mentions: "INTEGER", anchor_type: "TEXT", nap_json: "TEXT", brand_context: "TEXT", brand_checked_at: "DATETIME"
  })) if (!linkCols.has(name)) db.run("ALTER TABLE backlink_links ADD COLUMN " + name + " " + type);

  // 2.2.0 AI visibility tracker: questions, engines (API key sealed), runs and every answer.
  db.run(`
    CREATE TABLE IF NOT EXISTS backlink_ai_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 0, weekday VARCHAR(3) NOT NULL DEFAULT 'mon',
      hour INTEGER NOT NULL DEFAULT 9, monthly_call_cap INTEGER NOT NULL DEFAULT 400, competitors_json TEXT NOT NULL DEFAULT '[]',
      updated_by VARCHAR(128), updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    INSERT OR IGNORE INTO backlink_ai_settings (id) VALUES (1);
    CREATE TABLE IF NOT EXISTS backlink_ai_engines (
      engine VARCHAR(16) PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, model VARCHAR(80), secret_cipher TEXT, key_hint VARCHAR(16),
      status VARCHAR(16) NOT NULL DEFAULT 'not_set', last_error TEXT, last_ok_at DATETIME, updated_by VARCHAR(128), updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS backlink_ai_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL UNIQUE, lang VARCHAR(4) NOT NULL DEFAULT 'en', topic VARCHAR(40),
      enabled INTEGER NOT NULL DEFAULT 1, created_by VARCHAR(128), created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS backlink_ai_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, week_key VARCHAR(10), source VARCHAR(12) NOT NULL, actor VARCHAR(128),
      status VARCHAR(12) NOT NULL DEFAULT 'running', total INTEGER NOT NULL DEFAULT 0, started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME, summary_json TEXT);
    CREATE TABLE IF NOT EXISTS backlink_ai_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, prompt_id INTEGER NOT NULL, engine VARCHAR(16) NOT NULL, model VARCHAR(80),
      status VARCHAR(12) NOT NULL DEFAULT 'queued', mentioned INTEGER, cited INTEGER, mention_offset INTEGER, citation_rank INTEGER,
      citations_json TEXT, competitors_json TEXT, excerpt TEXT, answer_text TEXT, error TEXT, latency_ms INTEGER, asked_at DATETIME,
      UNIQUE (run_id, prompt_id, engine));
    CREATE INDEX IF NOT EXISTS idx_ai_answers_run ON backlink_ai_answers(run_id, status);
    CREATE INDEX IF NOT EXISTS idx_ai_answers_asked ON backlink_ai_answers(asked_at);
  `);

  // 2.3.0 second brand beside TenderHub. Rows without a brand are TenderHub, so nothing existing changes.
  const contentCols = new Set((db.exec("PRAGMA table_info(backlink_content)")[0]?.values || []).map(r => r[1]));
  if (!contentCols.has("brand")) db.run("ALTER TABLE backlink_content ADD COLUMN brand VARCHAR(24) NOT NULL DEFAULT 'tenderhub'");
  if (!linkCols.has("brand")) db.run("ALTER TABLE backlink_links ADD COLUMN brand VARCHAR(24) NOT NULL DEFAULT 'tenderhub'");
  db.run(`
    CREATE TABLE IF NOT EXISTS backlink_brand_settings (
      brand VARCHAR(24) PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, daily_limit INTEGER NOT NULL DEFAULT 1, contact_email VARCHAR(200),
      updated_by VARCHAR(128), updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS backlink_brand_sites (
      brand VARCHAR(24) NOT NULL, site_id INTEGER NOT NULL, state VARCHAR(20) NOT NULL DEFAULT 'waiting', reason TEXT,
      publish_config_json TEXT, custom_mapping INTEGER NOT NULL DEFAULT 0, content_id INTEGER, publication_id INTEGER,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (brand, site_id));
    CREATE INDEX IF NOT EXISTS idx_content_brand ON backlink_content(brand, site_id);
    CREATE TABLE IF NOT EXISTS backlink_brands (
      brand VARCHAR(24) PRIMARY KEY, name VARCHAR(80) NOT NULL, home VARCHAR(255) NOT NULL, host VARCHAR(255) NOT NULL UNIQUE,
      profile_json TEXT, facts_json TEXT, keywords_json TEXT, source_json TEXT, status VARCHAR(12) NOT NULL DEFAULT 'draft',
      created_by VARCHAR(128), confirmed_by VARCHAR(128), updated_by VARCHAR(128),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);

}
