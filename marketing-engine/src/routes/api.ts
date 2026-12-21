import { Router } from "express";
import { TendersController } from "../controllers/tenders-controller.js";
import { PostsController } from "../controllers/posts-controller.js";
import { StatsController } from "../controllers/stats-controller.js";
import { SettingsController } from "../controllers/settings-controller.js";
import { SocialController } from "../controllers/social-controller.js";
import { BenefitsController } from "../controllers/benefits-controller.js";
import { BacklinksController } from "../controllers/backlinks-controller.js";

const router = Router();

// Separate TenderHub benefits campaigns; existing tender routes remain intact.
router.get('/benefits/config', BenefitsController.config);
router.get('/benefits/claims', BenefitsController.claims);
router.post('/benefits/claims', BenefitsController.createClaim);
router.post('/benefits/claims/:id/verify', BenefitsController.verifyClaim);
router.get('/benefits/campaigns', BenefitsController.campaigns);
router.post('/benefits/generate', BenefitsController.generate);
router.get('/benefits/publications', BenefitsController.publications);
router.get('/benefits/templates', BenefitsController.templates);
router.post('/benefits/templates', BenefitsController.addTemplate);
router.post('/benefits/campaigns', BenefitsController.create);
router.post('/benefits/campaigns/:id/approve', BenefitsController.approve);
router.post('/benefits/campaigns/:id/publish', BenefitsController.queueApproved);
router.post('/benefits/campaigns/:id/regenerate', BenefitsController.regenerate);
router.post('/benefits/campaigns/:id/reject', BenefitsController.reject);
router.post('/benefits/worker/run', BenefitsController.worker);
router.post('/benefits/worker/publish', BenefitsController.publishWorker);

// Backlink distribution engine (separate module; reuses tenders, AI copy,
// branding and posters but never the social publishing queue).
router.get("/backlinks/identification", BacklinksController.identification);
router.post("/backlinks/identification/run", BacklinksController.identify);
router.post("/backlinks/sites/:id/verification/check", BacklinksController.chromiumCheck);
router.post("/backlinks/sites/:id/verification/open", BacklinksController.chromiumOpen);
router.get("/backlinks/verification/sessions/:sessionId", BacklinksController.chromiumStatus);
router.get("/backlinks/verification/sessions/:sessionId/frame", BacklinksController.chromiumFrame);
router.post("/backlinks/verification/sessions/:sessionId/input", BacklinksController.chromiumInput);
router.post("/backlinks/verification/sessions/:sessionId/complete", BacklinksController.chromiumComplete);
router.delete("/backlinks/verification/sessions/:sessionId", BacklinksController.chromiumClose);
router.get("/backlinks/human/overview", BacklinksController.humanOverview);
router.post("/backlinks/human/queue", BacklinksController.humanQueueStart);
router.delete("/backlinks/human/queue", BacklinksController.humanQueueStop);
router.put("/backlinks/sites/:id/human-step", BacklinksController.humanStep);
router.get("/backlinks/human/statuses", BacklinksController.humanStatuses);
router.put("/backlinks/sites/:id/human-status", BacklinksController.humanStatus);
router.post("/backlinks/sites/:id/session/check", BacklinksController.sessionCheck);
router.delete("/backlinks/sites/:id/session", BacklinksController.sessionForget);
router.post("/backlinks/sites/:id/workflow/review", BacklinksController.workflowReview);
router.post("/backlinks/sites/:id/first-live/approve", BacklinksController.approveFirstLive);
router.post("/backlinks/sites/:id/test-fill", BacklinksController.testFill);
router.post("/backlinks/bulk/start", BacklinksController.bulkStart);
router.get("/backlinks/bulk/status", BacklinksController.bulkStatus);
router.get("/backlinks/bulk/targets", BacklinksController.bulkTargets);
router.post("/backlinks/bulk/:id/promote", BacklinksController.bulkPromote);
router.get("/backlinks/summary", BacklinksController.summary);
router.get("/backlinks/activity", BacklinksController.activity);
router.get("/backlinks/sites", BacklinksController.sites);
router.post("/backlinks/sites", BacklinksController.createSite);
router.post("/backlinks/sites/import", BacklinksController.importSites);
router.post("/backlinks/sites/import-additional", BacklinksController.importAdditionalSites);
router.post("/backlinks/sites/discover", BacklinksController.discoverSites);
router.get("/backlinks/discovery", BacklinksController.discovery);
router.get("/backlinks/published-links", BacklinksController.publishedLinks);
router.get("/backlinks/connector", BacklinksController.connector);
router.post("/backlinks/connector/reveal", BacklinksController.connectorReveal);
router.get("/backlinks/published-links/export.xlsx", BacklinksController.publishedExport);
// Autonomous operation (2.0.0)
router.get("/backlinks/autonomy", BacklinksController.autonomy);
router.post("/backlinks/autonomy/authorize", BacklinksController.autonomyAuthorize);
router.post("/backlinks/autonomy/disable", BacklinksController.autonomyDisable);
router.put("/backlinks/autonomy/settings", BacklinksController.autonomySettings);
router.post("/backlinks/autonomy/stop", BacklinksController.autonomyStop);
router.post("/backlinks/autonomy/resume", BacklinksController.autonomyResume);
router.post("/backlinks/autonomy/run", BacklinksController.autonomyRun);
router.post("/backlinks/autonomy/review", BacklinksController.autonomyReview);
router.post("/backlinks/autonomy/configure/:id", BacklinksController.autonomyConfigure);
router.get("/backlinks/backups", BacklinksController.backups);
router.post("/backlinks/backups", BacklinksController.backupNow);
router.post("/backlinks/sites/:id/exclude", BacklinksController.excludeSite);
router.post("/backlinks/sites/:id/reactivate", BacklinksController.reactivateSite);
router.get("/backlinks/sheets/poster-ads", BacklinksController.sheetPosterAds);
router.get("/backlinks/sheets/live-links", BacklinksController.sheetLiveLinks);
router.get("/backlinks/sheets/:list/export.xlsx", BacklinksController.sheetExport);
router.post("/backlinks/discovery/check", BacklinksController.checkFreeSites);
router.post("/backlinks/sites/probe-all", BacklinksController.probeAll);
router.put("/backlinks/sites/:id", BacklinksController.updateSite);
router.delete("/backlinks/sites/:id", BacklinksController.deleteSite);
router.put("/backlinks/sites/:id/automation", BacklinksController.automationPolicy);
router.get("/backlinks/sites/:id/verifications", BacklinksController.verifications);
router.put("/backlinks/sites/:id/credential", BacklinksController.setSiteCredential);
router.delete("/backlinks/sites/:id/credential", BacklinksController.clearSiteCredential);
router.post("/backlinks/sites/:id/probe", BacklinksController.probe);
router.post("/backlinks/sites/:id/test-login", BacklinksController.testLogin);
router.post("/backlinks/sites/:id/check-session", BacklinksController.checkSession);
router.put("/backlinks/sites/:id/auto-register", BacklinksController.autoRegister);
router.post("/backlinks/sites/:id/register", BacklinksController.register);
router.post("/backlinks/sites/:id/ensure-account", BacklinksController.ensureAccount);
router.post("/backlinks/accounts/run", BacklinksController.runAccounts);
router.get("/backlinks/mailboxes", BacklinksController.mailboxes);
router.put("/backlinks/mailboxes", BacklinksController.setMailbox);
router.post("/backlinks/mailboxes/test", BacklinksController.testMailbox);
router.post("/backlinks/mailboxes/remove", BacklinksController.removeMailbox);
router.post("/backlinks/sites/:id/verification-email", BacklinksController.findVerificationEmail);
router.post("/backlinks/sites/:id/verify-email", BacklinksController.completeEmailVerification);
router.post("/backlinks/sites/:id/human-session", BacklinksController.humanSession);
router.post("/backlinks/sites/:id/generate", BacklinksController.generate);
router.post("/backlinks/sites/:id/links", BacklinksController.trackLink);
router.get("/backlinks/identity", BacklinksController.sharedIdentity);
router.put("/backlinks/identity", BacklinksController.setSharedIdentity);
router.get("/backlinks/network", BacklinksController.network);
router.post("/backlinks/network/check", BacklinksController.networkCheck);
router.get("/backlinks/tenders/ranked", BacklinksController.rankedTenders);
router.get("/backlinks/content", BacklinksController.content);
router.get("/backlinks/content/:id/poster", BacklinksController.contentPoster);
router.get("/backlinks/poster/preview", BacklinksController.posterPreview);
router.get("/backlinks/schedule", BacklinksController.schedule);
router.post("/backlinks/sites/:id/inspect-form", BacklinksController.inspectForm);
router.post("/backlinks/sites/:id/read-page", BacklinksController.readPage);
router.get("/backlinks/publications/:id/artifact", BacklinksController.publicationArtifact);
router.put("/backlinks/schedule", BacklinksController.setSchedule);
router.post("/backlinks/schedule/run", BacklinksController.runSchedule);
router.post("/backlinks/schedule/approve-pending", BacklinksController.approvePending);
router.get("/backlinks/growth", BacklinksController.growth);
router.get("/backlinks/links/:id/history", BacklinksController.history);
router.get("/backlinks/overview", BacklinksController.overview);
router.get("/backlinks/reports", BacklinksController.reports);
router.get("/backlinks/posters", BacklinksController.posterLibrary);
router.get("/backlinks/posters/:id/image", BacklinksController.libraryPosterImage);
router.get("/backlinks/discovery/sources", BacklinksController.discoverySources);
router.post("/backlinks/discovery/sources", BacklinksController.addDiscoverySources);
router.put("/backlinks/content/:id", BacklinksController.editContent);
router.post("/backlinks/content/:id/approve", BacklinksController.approveContent);
router.post("/backlinks/content/:id/reject", BacklinksController.rejectContent);
router.post("/backlinks/content/:id/verify", BacklinksController.verifyContent);
router.post("/backlinks/content/:id/publish", BacklinksController.queue);
router.get("/backlinks/publications", BacklinksController.publications);
router.post("/backlinks/publications/:id/manual-url", BacklinksController.recordManual);
router.post("/backlinks/publications/:id/cancel", BacklinksController.cancel);
router.post("/backlinks/publications/:id/retry", BacklinksController.retry);
router.post("/backlinks/publications/:id/not-listed", BacklinksController.notListed);
router.post("/backlinks/worker/run", BacklinksController.runWorker);
router.get("/backlinks/links", BacklinksController.links);
router.post("/backlinks/links/:id/check", BacklinksController.checkLink);
router.post("/backlinks/monitor/run", BacklinksController.runMonitor);
// Brand mentions and AI visibility (2.2.0)
router.get("/backlinks/mentions", BacklinksController.mentions);
router.get("/backlinks/brands", BacklinksController.brands);
router.post("/backlinks/brands", BacklinksController.brandAdd);
router.put("/backlinks/brands/:brand", BacklinksController.brandUpdate);
router.post("/backlinks/brands/:brand/archive", BacklinksController.brandArchive);
router.put("/backlinks/brands/:brand/settings", BacklinksController.brandSettings);
router.put("/backlinks/brands/:brand/sites/:id/mapping", BacklinksController.brandMapping);
router.post("/backlinks/brands/:brand/sites/:id/preview", BacklinksController.brandPreview);
router.get("/backlinks/ai-visibility", BacklinksController.aiVisibility);
router.put("/backlinks/ai-visibility/settings", BacklinksController.aiSettings);
router.put("/backlinks/ai-visibility/engines/:engine", BacklinksController.aiEngine);
router.post("/backlinks/ai-visibility/engines/:engine/test", BacklinksController.aiEngineTest);
router.post("/backlinks/ai-visibility/prompts", BacklinksController.aiPromptAdd);
router.put("/backlinks/ai-visibility/prompts/:id", BacklinksController.aiPromptSet);
router.post("/backlinks/ai-visibility/run", BacklinksController.aiRun);
router.get("/backlinks/ai-visibility/answers/:id", BacklinksController.aiAnswer);

// Stats
router.get("/stats", StatsController.getStats);

// Tenders Ingestion & Sync
router.get("/tenders", TendersController.getTenders);
router.post("/ingest/tender", TendersController.ingestTender);
router.post("/ingest/sync-existing", TendersController.syncFromTenderHub);
router.post("/tenders/:id/generate-draft", TendersController.generateDraft);
router.post("/posts/generate-active", TendersController.generateActiveDrafts);

// Marketing Posts Workflow
router.get("/marketing-posts", PostsController.getPosts);
router.get("/marketing-posts/:id", PostsController.getPostById);
router.delete("/marketing-posts/:id", PostsController.deleteDraft);
router.put("/marketing-posts/:id", PostsController.updatePost);
router.post("/marketing-posts/:id/regenerate-poster", PostsController.regeneratePoster);
router.post("/marketing-posts/:id/approve-and-publish", PostsController.approveAndPublish);
router.post("/marketing-posts/:id/reject", PostsController.rejectPost);

// Settings
router.get("/settings", SettingsController.getSettings);
router.put("/settings", SettingsController.updateSettings);

// Social automation: connections (Facebook / TikTok)
router.get("/social/accounts", SocialController.accounts);
router.get("/social/integrity", SocialController.integrity);
router.get("/social/accounts/facebook/diagnostic", SocialController.facebookDiagnostic);
router.get("/social/accounts/instagram/diagnostic", SocialController.instagramDiagnostic);
router.post("/social/oauth/:platform/authorize-url", SocialController.authorizeUrl);
router.post("/social/oauth/:platform/exchange", SocialController.exchange);
router.post("/social/accounts/facebook/page", SocialController.selectPage);
router.post("/social/accounts/instagram/account", SocialController.selectInstagramAccount);
router.put("/social/accounts/tiktok/settings", SocialController.tiktokSettings);
router.put("/social/accounts/:platform/settings", SocialController.settings);
router.post("/social/accounts/:platform/verify", SocialController.verify);
router.post("/social/accounts/instagram/resume-publishing", SocialController.resumeInstagram);
router.delete("/social/accounts/:platform", SocialController.disconnect);

// Social automation: per-tender, per-platform posts
router.get("/social/summary", SocialController.summary);
router.get("/social/targets", SocialController.targets);
router.post("/social/tenders/:sourceId/decision", SocialController.decide);
router.post("/social/bulk/facebook", SocialController.bulkEnableFacebook);
router.post("/social/bulk/instagram", SocialController.bulkEnableInstagram);
router.post("/social/bulk/all", SocialController.bulkEnableAll);
router.post("/social/bulk/:platform", SocialController.bulkEnablePlatform);
router.post("/social/bulk/facebook-6am", SocialController.bulkScheduleFacebookAtSix);
router.post("/social/worker/daily-facebook", SocialController.dailyAutoPublishFacebook);
router.get("/social/tenders/:sourceId/preview", SocialController.preview);
router.post("/social/tenders/:sourceId/preview", SocialController.preview);
router.post("/social/targets/:id/:action", SocialController.act);
router.post("/social/worker/run", SocialController.runWorker);
router.post("/social/worker/health", SocialController.health);
router.get("/social/media/:file", SocialController.media);

export default router;
