import { BacklinkBulk } from "./services/backlinks/bulk.js";
import { ChromiumVerification } from "./services/backlinks/chromium-verification.js";
import express from "express";
import { PublicationIdentification } from "./services/backlinks/identification.js";
import { timingSafeEqual } from "crypto";
import helmet from "helmet";
import morgan from "morgan";
import path from "path";
import { CONFIG } from "./config/env.js";
import { getDb } from "./db/database.js";
import apiRoutes from "./routes/api.js";
import { upgradeDraftPosters } from "./services/poster-template-upgrade.js";
import { BenefitsCampaigns } from "./services/benefits-campaigns.js";
import { BacklinkSchedule } from "./services/backlinks/schedule.js";
import { checkCandidates, runDiscoveryIfDue } from "./services/backlinks/discovery.js";

const app = express();

// Security and middleware
app.use(helmet({
  contentSecurityPolicy: false, // allow loading local images & external fonts in dashboard
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(morgan("dev"));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Container/orchestrator probe. It deliberately exposes no configuration,
// account, token, or campaign data. bootstrap() only starts listening after
// the persistent SQLite store has opened and migrated successfully.
app.get("/health", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  res.status(200).json({ status: "ok", service: "marketing" });
});

// Serve rendered posters and pristine notice images only. The storage
// directory also holds the database (with sealed social tokens), which must
// never be reachable over HTTP.
app.use("/storage/posters", (req, res, next) => {
  let filePath: string;
  try { filePath = decodeURIComponent(req.path); }
  catch { return res.status(400).end(); }
  if (!/^\/benefit-\d+\.jpg$/.test(filePath)) return next();
  const expected = CONFIG.MARKETING_API_KEY;
  const supplied = req.header("x-marketing-key") || "";
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  if (!expected || left.length !== right.length || !timingSafeEqual(left, right)) return res.status(403).end();
  next();
}, express.static(CONFIG.POSTERS_DIR));
app.use("/storage/raw_images", express.static(CONFIG.RAW_IMAGES_DIR));

// Backlinks admin panel: its own strict CSP (scripts and styles from this
// origin only, no framing). Reach it through an SSH tunnel; the page needs
// the engine key for every API call.
const ADMIN_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
app.use(["/backlinks-admin", "/backlinks-admin.html", "/backlinks-admin.js", "/backlinks-admin.css", "/backlinks-admin-advanced.html", "/backlinks-admin-advanced.js", "/backlinks-admin-data.js", "/backlinks-admin-run.js", "/backlinks-admin-insights.js", "/backlinks-admin-brands.js"], (_req, res, next) => {
  res.setHeader("Content-Security-Policy", ADMIN_CSP);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});
app.get("/backlinks-admin", (_req, res) => res.sendFile(path.resolve(process.cwd(), "public", "backlinks-admin.html")));

// Serve Admin Dashboard frontend
app.use(express.static(path.resolve(process.cwd(), "public")));

// Mount API routes
import { installDashboardSession } from "./services/dashboard-session.js";
import { AiVisibility } from "./services/backlinks/ai-visibility.js";
installDashboardSession(app);
app.use("/api/v1", (req, res, next) => {
  const expected = CONFIG.MARKETING_API_KEY;
  const supplied = req.header("x-marketing-key") || "";
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  if (!expected || left.length !== right.length || !timingSafeEqual(left, right)) {
    res.status(403).json({ success: false, error: "Forbidden" });
    return;
  }
  next();
}, apiRoutes);
// An unknown API path is an error for the caller, never the dashboard HTML.
app.use("/api", (_req, res) => { res.status(404).json({ success: false, error: "Not found" }); });

// Catch-all route to serve Admin Dashboard
app.get("*", (req, res) => {
  res.sendFile(path.resolve(process.cwd(), "public", "index.html"));
});

// Start Server
async function bootstrap() {
  try {
    // Initialize DB
    await getDb();
    console.log("[Server] Database initialized successfully.");
    // Background migration never publishes externally or blocks the console.
    void upgradeDraftPosters().catch(error => console.error("[PosterTemplate] Upgrade failed:", error.message));

    app.listen(CONFIG.PORT, () => {
      // Recover today's campaign slot on startup; database weekly_slot keeps
      // this safe alongside the existing cron worker. Never approves posts.
      const draftTick = () => void BenefitsCampaigns.runDraftTick().catch(() => console.error('[Campaign] Automatic draft generation failed; inspect Gemini configuration and verified claims.'));
      draftTick();
      setInterval(draftTick, 60_000).unref();
      // Weekly backlink ad schedule: checks every 10 minutes; makes an ad only
      // when a slot is due and the weekly and per-site caps allow it.
      const scheduleTick = () => void BacklinkSchedule.tick().catch((e) => console.error("[Backlinks] Schedule pass failed:", e instanceof Error ? e.message.split("\n")[0] : e));
      setTimeout(scheduleTick, 30_000).unref();
      setInterval(scheduleTick, 10 * 60_000).unref();
      if (CONFIG.BACKLINK_DISCOVERY_ENABLED) {
        const discoveryTick = () => void runDiscoveryIfDue().then((r) => { if (r?.added.length) return checkCandidates(r.added.map((s) => s.id), "SYSTEM_DISCOVERY"); }).catch((error) => console.error("[Backlinks] Free-site discovery failed:", error instanceof Error ? error.message : "Unknown error"));
        setTimeout(discoveryTick, 15_000).unref();
        setInterval(discoveryTick, 60 * 60_000).unref();
      }
      const bulkTick=()=>void BacklinkBulk.tick().catch(()=>console.error("[Backlinks] Bulk run failed; saved items will resume."));
      setTimeout(bulkTick,10000).unref();
      setInterval(bulkTick,5000).unref();
      const verificationTick = () => void ChromiumVerification.runDue().catch(() => console.error("[Backlinks] Verification queue failed."));
      setTimeout(verificationTick,120000).unref();
      setInterval(verificationTick,3600000).unref();
      const identificationTick = () => void PublicationIdentification.runDue().catch(() => console.error("[Backlinks] Identification pass failed."));
      setTimeout(identificationTick, 45000).unref();
      setInterval(identificationTick, 15 * 60000).unref();
      // AI visibility: starts the weekly run when due and continues a run in progress. Off with the autonomy timer (staging, tests).
      if (process.env.NODE_ENV !== "test" && process.env.BACKLINK_AUTONOMY_TIMER !== "off") {
        const aiTick = () => void AiVisibility.tick().catch(() => console.error("[AI visibility] Pass failed; waiting questions continue on the next pass."));
        setTimeout(aiTick, 90_000).unref();
        setInterval(aiTick, 5 * 60_000).unref();
      }
      console.log(`=======================================================`);
      console.log(`🚀 TenderHub.lk Marketing Engine is running!`);
      console.log(`🌐 Admin Dashboard: http://localhost:${CONFIG.PORT}`);
      console.log(`📡 REST API Base:  http://localhost:${CONFIG.PORT}/api/v1`);
      console.log(`=======================================================`);
    });
  } catch (err) {
    console.error("[Server] Fatal error during bootstrap:", err);
    process.exit(1);
  }
}

bootstrap();
