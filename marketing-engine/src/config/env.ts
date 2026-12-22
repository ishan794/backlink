import path from "path";
import dotenv from "dotenv";

// Load .env file
dotenv.config();

export const CONFIG = {
  PORT: parseInt(process.env.PORT || "4000", 10),
  // Where the runner scripts reach the engine API. Same container by default;
  // automation containers set it to the engine service (http://marketing:4000).
  ENGINE_URL: (process.env.MARKETING_ENGINE_URL || `http://127.0.0.1:${parseInt(process.env.PORT || "4000", 10)}`).replace(/\/+$/, ""),
  NODE_ENV: process.env.NODE_ENV || "development",
  
  // Storage paths
  DB_PATH: process.env.DATABASE_PATH || path.resolve(process.cwd(), "storage", "marketing_engine.db"),
  STORAGE_DIR: path.resolve(process.cwd(), "storage"),
  RAW_IMAGES_DIR: path.resolve(process.cwd(), "storage", "raw_images"),
  POSTERS_DIR: path.resolve(process.cwd(), "storage", "posters"),
  AUTOMATION_INTEGRITY_DIR: process.env.AUTOMATION_INTEGRITY_DIR || "/app/integrity",
  
  // Core TenderHub.lk API
  TENDERHUB_BASE_URL: process.env.TENDERHUB_BASE_URL || "https://tenderhub.lk",
  TENDERHUB_API_URL: process.env.TENDERHUB_API_URL || "https://tenderhub.lk/api/v1",
  TENDERHUB_INTERNAL_SECRET: process.env.TENDERHUB_INTERNAL_SECRET || "",
  
  // AI Keys
  AI_PROVIDER: (process.env.AI_PROVIDER || "gemini") as "gemini" | "openai" | "anthropic" | "fallback",
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",
  
  // Meta / Facebook Graph API
  FACEBOOK_PAGE_ID: process.env.FACEBOOK_PAGE_ID || "",
  FACEBOOK_BUSINESS_ID: process.env.FACEBOOK_BUSINESS_ID || "",
  FACEBOOK_PAGE_NAME: process.env.FACEBOOK_PAGE_NAME || "",
  FACEBOOK_PAGE_ACCESS_TOKEN: process.env.FACEBOOK_PAGE_ACCESS_TOKEN || "",
  FACEBOOK_APP_ID: process.env.FACEBOOK_APP_ID || "",
  FACEBOOK_APP_SECRET: process.env.FACEBOOK_APP_SECRET || "",
  FACEBOOK_API_VERSION: process.env.FACEBOOK_API_VERSION || "v21.0",

  // Instagram API with Instagram Login (the Instagram product of the Meta app)
  INSTAGRAM_APP_ID: process.env.INSTAGRAM_APP_ID || "",
  INSTAGRAM_APP_SECRET: process.env.INSTAGRAM_APP_SECRET || "",
  // Optional server-side continuity credential. For Facebook Login based
  // publishing this is the linked professional IG user id and a Page/System
  // User token supplied only through the deployment secret store.
  INSTAGRAM_ACCOUNT_ID: process.env.INSTAGRAM_ACCOUNT_ID || "",
  INSTAGRAM_PAGE_ACCESS_TOKEN: process.env.INSTAGRAM_PAGE_ACCESS_TOKEN || "",

  // TikTok Login Kit + Content Posting API (developers.tiktok.com app)
  TIKTOK_CLIENT_KEY: process.env.TIKTOK_CLIENT_KEY || "",
  TIKTOK_CLIENT_SECRET: process.env.TIKTOK_CLIENT_SECRET || "",

  // Public HTTPS prefix TikTok pulls approved post images from. It must be a
  // URL prefix verified for the TikTok app (PULL_FROM_URL).
  SOCIAL_MEDIA_PUBLIC_BASE: (process.env.SOCIAL_MEDIA_PUBLIC_BASE
    || `${process.env.TENDERHUB_BASE_URL || "https://tenderhub.lk"}/social-media`).replace(/\/+$/, ""),

  // Dedicated key material for sealing connected-account tokens at rest.
  // There is intentionally no fallback to another application secret.
  SOCIAL_TOKEN_KEY: process.env.SOCIAL_TOKEN_KEY || "",

  // Backlink distribution engine. "test" (default) runs probes, login checks
  // and monitoring for real but never submits content; "live" may submit.
  BACKLINK_MODE: (process.env.BACKLINK_MODE === "live" ? "live" : "test") as "test" | "live",
  // Dedicated key (32+ chars) sealing third-party site credentials and
  // browser sessions. No fallback to any other secret.
  BACKLINK_CREDENTIAL_KEY: process.env.BACKLINK_CREDENTIAL_KEY || "",
  // One static egress route for every outbound backlink connection. Optional
  // single HTTP(S) proxy (never a rotating pool) and the IP it must present.
  BACKLINK_EGRESS_PROXY: process.env.BACKLINK_EGRESS_PROXY || "",
  BACKLINK_EXPECTED_EGRESS_IP: process.env.BACKLINK_EXPECTED_EGRESS_IP || "",
  BACKLINK_EGRESS_CHECK_URL: process.env.BACKLINK_EGRESS_CHECK_URL || "https://api.ipify.org?format=json",
  // Playwright Chromium for every browser workflow. An explicit executable takes priority.
  BACKLINK_LIVE_BROWSER_CHANNEL: process.env.BACKLINK_LIVE_BROWSER_CHANNEL || "",
  BACKLINK_REGISTRATION_EMAIL: process.env.BACKLINK_REGISTRATION_EMAIL?.trim() || "",
  BACKLINK_BROWSER_CHANNEL: process.env.BACKLINK_BROWSER_CHANNEL || "chromium",
  BACKLINK_BROWSER_PATH: process.env.BACKLINK_BROWSER_PATH || "",
  BACKLINK_USER_AGENT: process.env.BACKLINK_USER_AGENT
    || "Mozilla/5.0 (compatible; TenderHubBacklinkEngine/1.0; +https://tenderhub.lk)",
  BACKLINK_ARTIFACTS_DIR: path.resolve(process.cwd(), "storage", "backlinks"),

  // Security
  MARKETING_API_KEY: process.env.MARKETING_API_KEY || "",
};
