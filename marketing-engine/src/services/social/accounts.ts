import { CONFIG } from "../../config/env.js";
import { execute, queryOne } from "../../db/database.js";
import { hint, open, seal } from "../secret-box.js";
import { FacebookApi, canPublishToPage, type FacebookPage, type InstagramPageAccount } from "./facebook-api.js";
import { InstagramApi, type InstagramAuthMode } from "./instagram-api.js";
import { PlatformError } from "./platform-error.js";
import { TikTokApi, type TikTokCreator } from "./tiktok-api.js";

export type Platform = "facebook" | "instagram" | "tiktok";
export const PLATFORMS: Platform[] = ["facebook", "instagram", "tiktok"];
export const isPlatform = (value: unknown): value is Platform => value === "facebook" || value === "instagram" || value === "tiktok";

const LABEL: Record<Platform, string> = { facebook: "Facebook", instagram: "Instagram", tiktok: "TikTok" };
export const platformLabel = (platform: Platform) => LABEL[platform];

interface AccountRow {
  platform: Platform;
  account_id: string | null;
  account_name: string | null;
  username: string | null;
  status: string;
  token_cipher: string | null;
  refresh_cipher: string | null;
  user_token_cipher: string | null;
  pages_cipher: string | null;
  token_hint: string | null;
  token_expires_at: string | null;
  refresh_expires_at: string | null;
  scopes: string | null;
  settings_json: string | null;
  last_verified_at: string | null;
  last_publish_at: string | null;
  last_error: string | null;
  connected_by: string | null;
  connected_at: string | null;
  updated_at: string | null;
}

export interface FacebookCredentials { pageId: string; pageToken: string; source: "oauth" | "environment" }
export interface TikTokCredentials { accessToken: string; username: string | null; privacyLevel: string }
export interface InstagramCredentials { userId: string; token: string; username: string | null; authMode: InstagramAuthMode; source: "oauth" | "environment" }
export interface ProviderPause { until: string | null; reason: string; requires_manual_resume?: boolean; paused_at?: string }

const settingsOf = (row: AccountRow | null): Record<string, any> => {
  try { return row?.settings_json ? JSON.parse(row.settings_json) : {}; } catch { return {}; }
};

/** Redirect URIs are fixed per platform: the TenderHub BFF callback route only. */
export function validRedirectUri(platform: Platform, candidate: unknown): string | null {
  if (typeof candidate !== "string") return null;
  let url: URL;
  try { url = new URL(candidate); } catch { return null; }
  if (url.pathname !== `/api/admin/social-oauth/${platform}/callback` || url.search || url.hash) return null;
  const official = new URL(CONFIG.TENDERHUB_BASE_URL);
  const local = CONFIG.NODE_ENV !== "production" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  return url.origin === official.origin || local ? url.toString() : null;
}

export class SocialAccounts {
  static async row(platform: Platform): Promise<AccountRow | null> {
    return queryOne<AccountRow>("SELECT * FROM social_accounts WHERE platform = ?", [platform]);
  }

  static async facebookDiagnostic(): Promise<Record<string, unknown> | null> {
    return this.diagnostic("facebook");
  }

  static async instagramDiagnostic(): Promise<Record<string, unknown> | null> {
    return this.diagnostic("instagram");
  }

  private static async diagnostic(platform: Platform): Promise<Record<string, unknown> | null> {
    const row = await queryOne<{ diagnostic_json: string; updated_at: string }>(
      "SELECT diagnostic_json, updated_at FROM social_oauth_diagnostics WHERE platform = ?", [platform],
    );
    if (!row) return null;
    try { return { ...JSON.parse(row.diagnostic_json), updated_at: row.updated_at }; } catch { return null; }
  }

  private static async saveDiagnostic(platform: Platform, diagnostic: Record<string, unknown>): Promise<void> {
    await execute(
      `INSERT OR REPLACE INTO social_oauth_diagnostics (platform, diagnostic_json, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)`,
      [platform, JSON.stringify(diagnostic)],
    );
  }

  static appConfigured(platform: Platform): boolean {
    return platform === "facebook" ? FacebookApi.configured() : platform === "instagram" ? (FacebookApi.configured() || InstagramApi.configured()) : TikTokApi.configured();
  }

  static hasEnvironmentFallback(platform: Platform): boolean {
    if (platform === "facebook") return Boolean(CONFIG.FACEBOOK_PAGE_ID && CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN);
    if (platform === "instagram") return Boolean(CONFIG.INSTAGRAM_ACCOUNT_ID
      && (CONFIG.INSTAGRAM_PAGE_ACCESS_TOKEN || CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN));
    return false;
  }

  /** Console view of both connections. Never includes a token. */
  static async status() {
    const out: Record<Platform, unknown> = {} as any;
    for (const platform of PLATFORMS) {
      let row = await this.row(platform);
      if (platform === "instagram" && row?.status === "error" && /2207051|restrict certain activity|activity restriction/i.test(row.last_error || "")) {
        await this.pauseInstagramActivity(row.last_error || "Instagram publishing was temporarily limited by Meta.");
        row = await this.row(platform);
      }
      const settings = settingsOf(row);
      if ((platform === "facebook" || platform === "instagram") && row?.status === "connected" && settings.publishing_enabled === false) {
        settings.publishing_enabled = true;
        await execute("UPDATE social_accounts SET settings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = ?", [JSON.stringify(settings), platform]);
        await audit(platform, "SOCIAL_PUBLISHING_AUTO_ENABLED", "SYSTEM_CONTINUITY", { reason: "Protected TenderHub Meta connection" });
      }
      const providerPause = await this.providerPause(platform);
      let oauthConnected = Boolean(row && row.status === "connected");
      if (row && (row.status === "connected" || (row.status === "error" && /decrypt|current key/i.test(row.last_error || ""))) && row.token_cipher) {
        try {
          const decrypted = open(row.token_cipher);
          if (decrypted) {
            if (row.status === "error") {
              await execute(
                `UPDATE social_accounts SET status = 'connected', last_error = NULL, token_cipher = ?, token_hint = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = ?`,
                [seal(decrypted), hint(decrypted), platform],
              );
              row.status = "connected";
              row.last_error = null;
            }
            oauthConnected = true;
          } else {
            oauthConnected = false;
          }
        } catch {
          oauthConnected = false;
        }
      }
      const envFallback = !oauthConnected && this.hasEnvironmentFallback(platform);
      let pages: Array<{ id: string; name: string; can_publish: boolean }> = [];
      let instagramAccounts: Array<{ id: string; username: string | null; name: string | null; account_type: string | null; page_name: string }> = [];
      if (platform === "facebook" && row?.pages_cipher) {
        try { pages = (JSON.parse(open(row.pages_cipher) || "[]") as FacebookPage[]).map(({ id, name, tasks, publishing_access }) => ({ id, name, can_publish: canPublishToPage({ tasks, publishing_access }) })); }
        catch { pages = []; }
      }
      if (platform === "instagram" && row?.status === "needs_account" && row.pages_cipher) {
        try { instagramAccounts = (JSON.parse(open(row.pages_cipher) || "[]") as InstagramPageAccount[]).map((item) => ({ id: item.accountId, username: item.username, name: item.name, account_type: item.accountType, page_name: item.pageName })); }
        catch { instagramAccounts = []; }
      }
      out[platform] = {
        platform,
        label: LABEL[platform],
        app_configured: this.appConfigured(platform),
        direct_login_available: platform === "instagram" && InstagramApi.configured(),
        connected: oauthConnected || envFallback,
        source: oauthConnected ? "oauth" : envFallback ? "environment" : row ? "oauth" : null,
        status: oauthConnected || envFallback ? "connected" : row?.status === "connected" ? "error" : row?.status ?? "not_connected",
        oauth_status: row?.status === "connected" && !oauthConnected ? "error" : row?.status ?? "not_connected",
        fallback_active: envFallback,
        account_id: oauthConnected ? row?.account_id : envFallback
          ? (platform === "facebook" ? CONFIG.FACEBOOK_PAGE_ID : CONFIG.INSTAGRAM_ACCOUNT_ID) : row?.account_id ?? null,
        account_name: row?.account_name ?? null,
        username: row?.username ?? null,
        token_expires_at: row?.token_expires_at ?? null,
        refresh_expires_at: row?.refresh_expires_at ?? null,
        scopes: row?.scopes ?? null,
        last_verified_at: row?.last_verified_at ?? null,
        last_publish_at: row?.last_publish_at ?? null,
        last_error: row?.last_error ?? (row?.status === "connected" && !oauthConnected ? "Stored social token cannot be decrypted with the current key. Reconnect the account." : null),
        connected_by: row?.connected_by ?? null,
        connected_at: row?.connected_at ?? null,
        publishing_enabled: settings.publishing_enabled !== false,
        temporarily_paused: Boolean(providerPause),
        provider_pause_until: providerPause?.until ?? null,
        provider_pause_reason: providerPause?.reason ?? null,
        provider_pause_requires_manual_resume: providerPause?.requires_manual_resume === true,
        capabilities: this.capabilities(platform, row, settings, oauthConnected || envFallback),
        pages,
        instagram_accounts: instagramAccounts,
        privacy_level: platform === "tiktok" ? settings.privacy_level ?? null : undefined,
        privacy_level_options: platform === "tiktok" ? settings.privacy_level_options ?? [] : undefined,
      };
    }
    return out;
  }

  private static capabilities(platform: Platform, row: AccountRow | null, settings: Record<string, any>, connected: boolean) {
    if (platform === "instagram") {
      const professional = ["BUSINESS", "CREATOR", "MEDIA_CREATOR"].includes(String(settings.account_type || "").toUpperCase());
      return { can_publish: connected && professional, can_publish_images: connected && professional, can_publish_video: false, can_schedule: connected && professional, requires_manual_completion: false, publishing_available: professional };
    }
    if (platform === "tiktok") {
      const scopes = String(row?.scopes || "").split(/[ ,]+/).filter(Boolean);
      const canPublish = connected && scopes.includes("video.publish");
      return { can_publish: canPublish, can_publish_images: canPublish, can_publish_video: canPublish, can_schedule: canPublish, requires_manual_completion: false, publishing_available: canPublish };
    }
    return { can_publish: connected, can_publish_images: connected, can_publish_video: false, can_schedule: connected, requires_manual_completion: false, publishing_available: connected };
  }

  static authorizeUrl(platform: Platform, redirectUri: string, state: string, mode?: unknown): string {
    if (!this.appConfigured(platform)) {
      throw new PlatformError(platform === "facebook"
        ? "Facebook app is not configured on the server (FACEBOOK_APP_ID / FACEBOOK_APP_SECRET)."
        : platform === "instagram"
          ? "Instagram app is not configured on the server (INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET)."
          : "TikTok app is not configured on the server (TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET).");
    }
    const directInstagram = platform === "instagram" && mode === "direct";
    if (directInstagram && !InstagramApi.configured()) throw new PlatformError("Direct Instagram Login is not configured on the server (INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET).");
    return platform === "facebook" ? FacebookApi.authorizeUrl(redirectUri, state)
      : platform === "instagram" ? (!directInstagram && FacebookApi.configured() ? FacebookApi.authorizeInstagramUrl(redirectUri, state) : InstagramApi.authorizeUrl(redirectUri, state))
        : TikTokApi.authorizeUrl(redirectUri, state);
  }

  private static async save(platform: Platform, fields: Partial<AccountRow>, actor: string): Promise<void> {
    await execute("DELETE FROM social_accounts WHERE platform = ?", [platform]);
    const row = { platform, ...fields, connected_by: actor };
    const keys = Object.keys(row);
    await execute(
      `INSERT INTO social_accounts (${keys.join(", ")}, connected_at, updated_at) VALUES (${keys.map(() => "?").join(", ")}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      Object.values(row).map((value) => value ?? null),
    );
    await audit(platform, "SOCIAL_ACCOUNT_CONNECTED", actor, { account_id: fields.account_id, status: fields.status });
  }

  static async connect(platform: Platform, code: string, redirectUri: string, actor: string, mode?: unknown) {
    if (!this.appConfigured(platform)) throw new PlatformError(`${LABEL[platform]} app is not configured on the server.`);
    if (platform === "facebook") {
      const diagnostic: Record<string, unknown> = {
        checked_at: new Date().toISOString(), outcome: "started", expected_page_name: CONFIG.FACEBOOK_PAGE_NAME || "Tenderhub.lk", expected_page_id: CONFIG.FACEBOOK_PAGE_ID || null,
        authenticated_user_name: null, authenticated_user_id: null, token_type: null, token_valid: null,
        app_matches: null, identity_matches: null, granted_permissions: [], pages_returned: null,
        connectable_pages: null, expected_page_found: null, meta_error: null,
      };
      try {
      const { userToken, expiresAt } = await FacebookApi.exchangeCode(code, redirectUri);
      const identity = await FacebookApi.identity(userToken);
      Object.assign(diagnostic, {
        authenticated_user_name: identity.name, authenticated_user_id: identity.userId,
        token_type: identity.tokenType, token_valid: identity.tokenValid,
        app_matches: identity.appMatches, identity_matches: identity.identityMatches,
      });
      if (!identity.tokenValid) throw new PlatformError("Meta returned an invalid or expired Facebook access token. Log out of Facebook, sign in with the personal account that manages Tenderhub.lk, and reconnect.", false, true);
      if (!identity.appMatches) throw new PlatformError("Facebook returned an access token for a different Meta app. Restart the connection from TenderHub.", false, true);
      if (identity.tokenType !== "USER") throw new PlatformError(`Facebook authenticated “${identity.name}” with a ${identity.tokenType} token instead of a personal USER token. Log out of Facebook, sign in with the personal account that manages Tenderhub.lk, and reconnect.`, false, true);
      if (!identity.identityMatches) throw new PlatformError("Facebook token diagnostics did not match the authenticated profile. Log out of Facebook and restart the connection from TenderHub.", false, true);
      diagnostic.granted_permissions = await FacebookApi.assertPermissions(userToken);
      const discovery = await FacebookApi.discoverPages(userToken);
      const pages = discovery.pages;
      const expectedName = String(CONFIG.FACEBOOK_PAGE_NAME || "Tenderhub.lk").trim().toLocaleLowerCase();
      Object.assign(diagnostic, {
        pages_returned: discovery.rawCount,
        connectable_pages: pages.length,
        discovery_method: discovery.method,
        businesses_returned: discovery.businessesReturned,
        business_matched: discovery.businessMatched,
        expected_page_found: discovery.returned.some((page) => CONFIG.FACEBOOK_PAGE_ID ? page.id === CONFIG.FACEBOOK_PAGE_ID : page.name.trim().toLocaleLowerCase() === expectedName),
        returned_pages: discovery.returned.map((page) => ({ name: page.name, id: page.id, has_page_token: page.hasAccessToken, tasks: page.tasks })),
      });
      if (discovery.rawCount === 0) throw new PlatformError(`Meta authenticated Facebook profile “${identity.name}” with a valid USER token, but neither /me/accounts nor the configured Business Portfolio returned the expected Page. Nothing was stored.`);
      if (pages.length === 0) throw new PlatformError(`Meta returned ${discovery.rawCount} Page record(s) for Facebook profile “${identity.name}”, but ${discovery.missingCredentialsCount} lacked a Page ID or Page access token. Check pages_manage_posts access for Tenderhub.lk and reconnect. Nothing was stored.`);
      // When production pins an exact Page ID there is no ambiguous choice for
      // an administrator to make. Persist that Page immediately so a routine
      // reconnect cannot leave the worker in a misleading "connected, no Page
      // selected" state. Name-only configurations still require an explicit
      // selection because two Pages can share the same display name.
      const pinnedPage = CONFIG.FACEBOOK_PAGE_ID
        ? pages.find((page) => page.id === CONFIG.FACEBOOK_PAGE_ID && canPublishToPage(page))
        : undefined;
      if (CONFIG.FACEBOOK_PAGE_ID && !pinnedPage) {
        throw new PlatformError(`The configured TenderHub Page ID (${CONFIG.FACEBOOK_PAGE_ID}) was not returned with publishing access. Nothing was stored.`);
      }
      if (pinnedPage) await FacebookApi.assertPageAccess(pinnedPage.id, pinnedPage.access_token);
      await this.save("facebook", {
        status: pinnedPage ? "connected" : "needs_page",
        account_id: pinnedPage?.id ?? null,
        account_name: pinnedPage?.name ?? null,
        token_cipher: pinnedPage ? seal(pinnedPage.access_token) : null,
        token_hint: pinnedPage ? hint(pinnedPage.access_token) : null,
        user_token_cipher: seal(userToken),
        // Store Page metadata only. The selected Page token is fetched again
        // after explicit selection; other Pages' tokens are never retained.
        pages_cipher: seal(JSON.stringify(pages.map(({ id, name, tasks, publishing_access }) => ({ id, name, tasks, publishing_access })))),
        token_expires_at: null, // page tokens from a long-lived user token do not expire
        refresh_expires_at: expiresAt,
        scopes: "pages_show_list,pages_read_engagement,pages_manage_posts,business_management",
        settings_json: pinnedPage ? JSON.stringify({ publishing_enabled: true }) : null,
        last_verified_at: pinnedPage ? new Date().toISOString() : null,
      }, actor);
      diagnostic.outcome = pinnedPage ? "connected" : "page_selection_required";
      if (pinnedPage) {
        diagnostic.selected_page_id = pinnedPage.id;
        diagnostic.selected_page_name = pinnedPage.name;
      }
      await this.saveDiagnostic("facebook", diagnostic);
      } catch (error) {
        diagnostic.outcome = "failed";
        diagnostic.error = error instanceof Error ? error.message : "Facebook connection failed.";
        if (error instanceof PlatformError && error.diagnostic) Object.assign(diagnostic, error.diagnostic);
        await this.saveDiagnostic("facebook", diagnostic);
        throw error;
      }
    } else if (platform === "instagram" && FacebookApi.configured() && mode !== "direct") {
      const diagnostic: Record<string, unknown> = {
        checked_at: new Date().toISOString(),
        outcome: "started",
        graph_endpoint: "GET /{page_id}?fields=id,name,instagram_business_account{id,username}",
        meta_object_type: "page -> instagram_business_account (IG User)",
        requested_fields: "id,name,instagram_business_account{id,username}",
        authenticated_user_name: null,
        authenticated_user_id: null,
        token_valid: null,
        granted_permissions: [],
        pages_returned: null,
        instagram_accounts_returned: null,
        discovered_accounts: [],
        publishing_eligible: false,
        verification_status: "in_progress",
        expected_page_id: CONFIG.FACEBOOK_PAGE_ID || null,
        meta_error: null,
      };
      try {
        const { userToken, expiresAt } = await FacebookApi.exchangeCode(code, redirectUri);
        const identity = await FacebookApi.identity(userToken);
        Object.assign(diagnostic, { authenticated_user_name: identity.name, authenticated_user_id: identity.userId, token_valid: identity.tokenValid });
        if (!identity.tokenValid || identity.tokenType !== "USER" || !identity.appMatches || !identity.identityMatches) throw new PlatformError("Instagram must be authorized with a valid personal Facebook USER token for the TenderHub Meta app. Log in with the Page manager and try again.", false, true);
        diagnostic.granted_permissions = await FacebookApi.assertInstagramPermissions(userToken);
        const accounts = await FacebookApi.discoverInstagramAccounts(userToken);
        diagnostic.instagram_accounts_returned = accounts.length;
        const discovered = accounts.map((item) => ({
          id: item.accountId,
          username: item.username,
          account_type: item.accountType || "BUSINESS",
          page_id: item.pageId,
          page_name: item.pageName,
          publishing_eligible: true,
        }));
        diagnostic.discovered_accounts = discovered;
        diagnostic.returned_accounts = discovered;
        diagnostic.publishing_eligible = accounts.length > 0;
        diagnostic.verification_status = accounts.length > 0 ? "account_selection_required" : "no_linked_account";
        if (!accounts.length) throw new PlatformError("Meta returned no Instagram professional account linked to an accessible Facebook Page. Confirm @tenderhub.lk is linked to Tenderhub.lk and grant Instagram permissions, then reconnect.", false, true);
        await this.save("instagram", {
          status: "needs_account", account_id: null, account_name: null, username: null, token_cipher: null, token_hint: null,
          user_token_cipher: seal(userToken), pages_cipher: seal(JSON.stringify(accounts)), token_expires_at: expiresAt,
          scopes: "pages_show_list,pages_read_engagement,instagram_basic,instagram_content_publish,business_management",
          settings_json: JSON.stringify({ auth_mode: "facebook_login", publishing_enabled: false }), last_verified_at: null,
        }, actor);
        diagnostic.outcome = "account_selection_required";
        await this.saveDiagnostic("instagram", diagnostic);
      } catch (error) {
        diagnostic.outcome = "failed";
        diagnostic.verification_status = "failed";
        diagnostic.error = error instanceof Error ? error.message : "Instagram connection failed.";
        if (error instanceof PlatformError && error.diagnostic) Object.assign(diagnostic, error.diagnostic);
        await this.saveDiagnostic("instagram", diagnostic);
        throw error;
      }
    } else if (platform === "instagram") {
      const { token, userId, expiresAt } = await InstagramApi.exchangeCode(code, redirectUri);
      const profile = await InstagramApi.profile(token);
      const igUserId = String(profile.user_id || profile.id || userId);
      if (!igUserId) throw new PlatformError("Instagram did not identify the account. Nothing was connected.");
      const accountType = String(profile.account_type || "").toUpperCase();
      if (!["BUSINESS", "CREATOR", "MEDIA_CREATOR"].includes(accountType)) throw new PlatformError("Publishing unavailable for this account. Instagram API publishing requires a professional Business or Creator account.");
      await this.save("instagram", {
        status: "connected",
        account_id: igUserId,
        account_name: profile.name ?? null,
        username: profile.username ?? null,
        token_cipher: seal(token),
        token_hint: hint(token),
        token_expires_at: expiresAt,
        scopes: "instagram_business_basic,instagram_business_content_publish",
        settings_json: JSON.stringify({ auth_mode: "instagram_login", account_type: profile.account_type ?? null, publishing_enabled: true }),
        last_verified_at: new Date().toISOString(),
      }, actor);
    } else {
      const tokens = await TikTokApi.exchangeCode(code, redirectUri);
      if (!tokens.scope.split(",").includes("video.publish")) {
        throw new PlatformError("TikTok did not grant the video.publish permission. Nothing was connected.");
      }
      const creator = await TikTokApi.creatorInfo(tokens.accessToken);
      await this.save("tiktok", {
        status: "connected",
        account_id: tokens.openId,
        account_name: creator.creator_nickname ?? null,
        username: creator.creator_username ?? null,
        token_cipher: seal(tokens.accessToken),
        refresh_cipher: seal(tokens.refreshToken),
        token_hint: hint(tokens.accessToken),
        token_expires_at: tokens.expiresAt,
        refresh_expires_at: tokens.refreshExpiresAt,
        scopes: tokens.scope,
        settings_json: JSON.stringify(tiktokSettings(creator, null)),
        last_verified_at: new Date().toISOString(),
      }, actor);
    }
    return (await this.status())[platform];
  }

  /** Choose which managed Facebook Page receives posts. */
  static async selectFacebookPage(pageId: unknown, actor: string) {
    const row = await this.row("facebook");
    if (!row?.pages_cipher) throw new PlatformError("Connect Facebook before choosing a Page.");
    const page = (JSON.parse(open(row.pages_cipher) || "[]") as FacebookPage[]).find((item) => item.id === String(pageId));
    if (!page) throw new PlatformError("That Page is not managed by the connected Facebook login.");
    const expectedName = CONFIG.FACEBOOK_PAGE_NAME.trim();
    if (CONFIG.FACEBOOK_PAGE_ID && page.id !== CONFIG.FACEBOOK_PAGE_ID) {
      throw new PlatformError(`Only the configured TenderHub Page ID (${CONFIG.FACEBOOK_PAGE_ID}) can be connected.`);
    }
    if (!CONFIG.FACEBOOK_PAGE_ID && expectedName && page.name.trim().toLocaleLowerCase() !== expectedName.toLocaleLowerCase()) {
      throw new PlatformError(`Only the configured TenderHub Page (${expectedName}) can be connected.`);
    }
    if (!canPublishToPage(page)) throw new PlatformError("This Facebook account has no content creation task on that Page. Grant Page publishing access in Meta Business Suite.");
    if (!row.user_token_cipher) throw new PlatformError("Facebook login has expired. Reconnect Facebook.", false, true);
    const userToken = open(row.user_token_cipher)!;
    await FacebookApi.assertPermissions(userToken);
    const livePage = (await FacebookApi.pages(userToken)).find((item) => item.id === page.id);
    if (!livePage || !canPublishToPage(livePage)) throw new PlatformError("Facebook Page publishing access is unavailable. Reconnect Facebook.", false, true);
    const verified = await FacebookApi.assertPageAccess(page.id, livePage.access_token);
    await execute(
      `UPDATE social_accounts SET status = 'connected', account_id = ?, account_name = ?, token_cipher = ?, token_hint = ?,
        last_verified_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = 'facebook'`,
      [page.id, verified.name, seal(livePage.access_token), hint(livePage.access_token), new Date().toISOString()],
    );
    await audit("facebook", "SOCIAL_PAGE_SELECTED", actor, { page_id: page.id });
    return (await this.status()).facebook;
  }

  /** Select an Instagram professional account discovered through Facebook Login. */
  static async selectInstagramAccount(accountId: unknown, actor: string) {
    const row = await this.row("instagram");
    if (!row?.pages_cipher || !row.user_token_cipher || row.status !== "needs_account") throw new PlatformError("Connect Instagram before choosing an account.");
    const candidate = (JSON.parse(open(row.pages_cipher) || "[]") as InstagramPageAccount[]).find((item) => item.accountId === String(accountId));
    if (!candidate) throw new PlatformError("That Instagram account was not returned by Meta for this Facebook login.");
    if (CONFIG.FACEBOOK_PAGE_ID && candidate.pageId !== CONFIG.FACEBOOK_PAGE_ID) throw new PlatformError("Only the Instagram account linked to the configured TenderHub Facebook Page can be connected.");
    const userToken = open(row.user_token_cipher)!;
    await FacebookApi.assertInstagramPermissions(userToken);
    const live = await FacebookApi.instagramAccountForPage(userToken, candidate.pageId);
    if (live.accountId !== candidate.accountId) throw new PlatformError("Meta returned a different Instagram account. Reconnect and select the account again.", false, true);
    const accountType = String(live.accountType || "BUSINESS").toUpperCase();
    if (!["BUSINESS", "CREATOR", "MEDIA_CREATOR"].includes(accountType)) throw new PlatformError("Publishing unavailable for this account. Instagram API publishing requires a professional Business or Creator account.");
    const profile = await InstagramApi.profile(live.pageToken, "facebook_login", live.accountId);
    const actualId = String(profile.id || profile.user_id || live.accountId);
    if (actualId !== live.accountId) throw new PlatformError("Instagram token validation returned a different account. Reconnect Instagram.", false, true);
    await this.save("instagram", {
      status: "connected", account_id: live.accountId, account_name: profile.name ?? live.name, username: profile.username ?? live.username,
      token_cipher: seal(live.pageToken), token_hint: hint(live.pageToken), token_expires_at: null,
      // Keep the sealed long-lived USER token only as a bounded recovery path
      // for replacing a rejected Page token. Publishing never depends on it.
      user_token_cipher: row.user_token_cipher, refresh_expires_at: row.token_expires_at,
      scopes: row.scopes, settings_json: JSON.stringify({ auth_mode: "facebook_login", page_id: live.pageId, page_name: live.pageName, account_type: profile.account_type ?? live.accountType ?? "BUSINESS", publishing_enabled: true }),
      last_verified_at: new Date().toISOString(),
    }, actor);
    await this.saveDiagnostic("instagram", {
      checked_at: new Date().toISOString(),
      outcome: "connected",
      verification_status: "verified",
      graph_endpoint: `GET /${live.accountId}?fields=id,username,name`,
      meta_object_type: "IG User",
      requested_fields: "id,username,name",
      selected_account_id: live.accountId,
      selected_username: profile.username ?? live.username,
      page_id: live.pageId,
      page_name: live.pageName,
      publishing_eligible: true,
      account_type: profile.account_type ?? live.accountType ?? "BUSINESS",
      meta_error: null,
    });
    await audit("instagram", "SOCIAL_INSTAGRAM_ACCOUNT_SELECTED", actor, { account_id: live.accountId, page_id: live.pageId });
    return (await this.status()).instagram;
  }

  /** Privacy level for TikTok posts; must be one the account currently offers. */
  static async setTikTokPrivacy(level: unknown, actor: string) {
    const { accessToken } = await this.tiktokToken();
    const creator = await TikTokApi.creatorInfo(accessToken);
    const options = creator.privacy_level_options || [];
    if (typeof level !== "string" || !options.includes(level)) {
      throw new PlatformError(`Privacy level must be one of: ${options.join(", ") || "(none offered by TikTok)"}.`);
    }
    await execute("UPDATE social_accounts SET settings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = 'tiktok'",
      [JSON.stringify(tiktokSettings(creator, level))]);
    await audit("tiktok", "SOCIAL_PRIVACY_SET", actor, { privacy_level: level });
    return (await this.status()).tiktok;
  }

  /** Live check against the platform; records the outcome on the connection. */
  static async verify(platform: Platform) {
    try {
      if (platform === "facebook") {
        let creds = await this.facebookCredentials();
        const row = await this.row("facebook");
        let page: { id: string; name: string };
        try {
          page = await FacebookApi.assertPageAccess(creds.pageId, creds.pageToken);
          const canPublish = await FacebookApi.hasPagePublishingPermissions(creds.pageId, creds.pageToken);
          if (!canPublish) throw new PlatformError("Facebook denied Page publishing permissions. Reconnect Facebook.", false, true);
        } catch (pageError) {
          // A selected Page token normally has no scheduled expiry. If Meta
          // rotates it while the user's long-lived token is still usable,
          // recover without interrupting publishing or asking for a login.
          if (creds.source !== "oauth" || !row?.user_token_cipher) throw pageError;
          try {
            creds = await this.recoverFacebookCredentials(creds.pageId);
            page = await FacebookApi.assertPageAccess(creds.pageId, creds.pageToken);
          } catch {
            throw pageError;
          }
        }
        if (creds.source === "oauth") {
          await execute("UPDATE social_accounts SET account_name = ?, status = 'connected', last_verified_at = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = 'facebook'",
            [page.name, new Date().toISOString()]);
        }
      } else if (platform === "instagram") {
        let creds = await this.instagramCredentials();
        let profile;
        try {
          profile = await InstagramApi.profile(creds.token, creds.authMode, creds.userId);
        } catch (error) {
          if (!(error instanceof PlatformError) || !error.authInvalid || creds.source !== "oauth" || creds.authMode !== "facebook_login") throw error;
          creds = await this.recoverInstagramCredentials();
          profile = await InstagramApi.profile(creds.token, creds.authMode, creds.userId);
        }
        const { authMode, userId, source } = creds;
        const accountType = String(profile.account_type || "BUSINESS").toUpperCase();
        if (!["BUSINESS", "CREATOR", "MEDIA_CREATOR"].includes(accountType)) throw new PlatformError("Publishing unavailable for this account. Instagram API publishing requires a professional Business or Creator account.");
        if (source === "oauth") {
          await execute(
            `UPDATE social_accounts SET account_name = ?, username = ?, status = 'connected', last_verified_at = ?, last_error = NULL,
              updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram'`,
            [profile.name ?? null, profile.username ?? null, new Date().toISOString()]);
        }
        await this.saveDiagnostic("instagram", {
          checked_at: new Date().toISOString(),
          outcome: "verified",
          verification_status: "verified",
          graph_endpoint: authMode === "facebook_login" ? `GET /${userId}?fields=id,username,name` : "GET /me?fields=id,user_id,username,name,account_type",
          meta_object_type: "IG User",
          requested_fields: authMode === "facebook_login" ? "id,username,name" : "id,user_id,username,name,account_type",
          account_id: userId,
          username: profile.username ?? null,
          account_type: accountType,
          publishing_eligible: true,
          meta_error: null,
        });
      } else {
        const { accessToken } = await this.tiktokToken();
        const creator = await TikTokApi.creatorInfo(accessToken);
        const row = await this.row("tiktok");
        await execute(
          `UPDATE social_accounts SET account_name = ?, username = ?, settings_json = ?, status = 'connected', last_verified_at = ?,
            last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = 'tiktok'`,
          [creator.creator_nickname ?? null, creator.creator_username ?? null,
            JSON.stringify(tiktokSettings(creator, settingsOf(row).privacy_level ?? null)), new Date().toISOString()],
        );
      }
      return { ok: true, account: (await this.status())[platform] };
    } catch (error) {
      await this.recordError(platform, (error as Error).message, error instanceof PlatformError && error.authInvalid);
      if (platform === "instagram") {
        await this.saveDiagnostic("instagram", {
          checked_at: new Date().toISOString(),
          outcome: "failed",
          verification_status: "failed",
          error: (error as Error).message,
          ...(error instanceof PlatformError && error.diagnostic ? error.diagnostic : {}),
        });
      }
      return { ok: false, error: (error as Error).message, account: (await this.status())[platform] };
    }
  }

  static async disconnect(platform: Platform, actor: string): Promise<void> {
    if (platform === "facebook" || platform === "instagram") {
      throw new PlatformError(`${platformLabel(platform)} is a protected TenderHub production connection. Use Reconnect to rotate its authorization without removing it.`);
    }
    const row = await this.row(platform);
    if (platform === "tiktok" && row?.token_cipher) {
      // Best effort: the local token is removed whether or not TikTok answers.
      try { await TikTokApi.revoke(open(row.token_cipher) || ""); } catch { /* recorded below */ }
    }
    await execute("UPDATE social_post_targets SET status = 'cancelled', automation_enabled = 0, next_attempt_at = NULL, last_error = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = ? AND status IN ('pending','approved','scheduled')", [`${platformLabel(platform)} disconnected by an administrator.`, actor, platform]);
    await execute("DELETE FROM social_accounts WHERE platform = ?", [platform]);
    await audit(platform, "SOCIAL_ACCOUNT_DISCONNECTED", actor, { account_id: row?.account_id ?? null });
  }

  static async setSettings(platform: Platform, input: { publishing_enabled?: unknown; privacy_level?: unknown }, actor: string) {
    const row = await this.row(platform);
    if (!row || row.status !== "connected") throw new PlatformError(`${platformLabel(platform)} is not connected.`);
    const settings = settingsOf(row);
    if (input.publishing_enabled !== undefined) {
      if (typeof input.publishing_enabled !== "boolean") throw new PlatformError("publishing_enabled must be a boolean.");
      if ((platform === "facebook" || platform === "instagram") && input.publishing_enabled === false) {
        throw new PlatformError(`${platformLabel(platform)} publishing is always enabled for the protected TenderHub production connection.`);
      }
      if (input.publishing_enabled && !this.capabilities(platform, row, settings, Boolean(row.token_cipher && open(row.token_cipher))).can_publish) throw new PlatformError("Publishing is unavailable for this connection.");
      settings.publishing_enabled = input.publishing_enabled;
      await audit(platform, input.publishing_enabled ? "SOCIAL_PUBLISHING_ENABLED" : "SOCIAL_PUBLISHING_DISABLED", actor, {});
    }
    if (platform === "tiktok" && input.privacy_level !== undefined) {
      const creator = await TikTokApi.creatorInfo(await this.tiktokToken().then((value) => value.accessToken));
      if (typeof input.privacy_level !== "string" || !creator.privacy_level_options?.includes(input.privacy_level)) throw new PlatformError(`Privacy level must be one of: ${(creator.privacy_level_options || []).join(", ") || "(none offered by TikTok)"}.`);
      settings.privacy_level = input.privacy_level;
      settings.privacy_level_options = creator.privacy_level_options || [];
    }
    await execute("UPDATE social_accounts SET settings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = ?", [JSON.stringify(settings), platform]);
    return (await this.status())[platform];
  }

  static async publishingEnabled(platform: Platform): Promise<boolean> {
    const row = await this.row(platform);
    // A missing connection is distinct from a connected-but-disabled account;
    // let the credential guard return the more useful CONNECTION_REQUIRED error.
    if (!row) return true;
    const settings = settingsOf(row);
    if ((platform === "facebook" || platform === "instagram") && settings.publishing_enabled === false) {
      settings.publishing_enabled = true;
      await execute("UPDATE social_accounts SET settings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = ?", [JSON.stringify(settings), platform]);
      await audit(platform, "SOCIAL_PUBLISHING_AUTO_ENABLED", "SYSTEM_CONTINUITY", { reason: "Protected TenderHub Meta connection" });
      return true;
    }
    return settings.publishing_enabled !== false;
  }

  /** A Meta activity restriction is operational state, not a broken credential. */
  static async providerPause(platform: Platform): Promise<ProviderPause | null> {
    const stored = await queryOne<{ value: string }>("SELECT value FROM settings WHERE key = ?", [`social_provider_pause_${platform}`]);
    if (!stored) {
      if (platform !== "instagram") return null;
      // An old timed pause may already have expired before the new worker starts.
      const pending = await queryOne<{ last_error: string }>(
        `SELECT last_error FROM social_post_targets WHERE platform = 'instagram' AND status IN ('approved','scheduled')
         AND (last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%') LIMIT 1`);
      const benefit = pending ? null : await queryOne<{ last_error: string }>(
        `SELECT last_error FROM benefit_publications WHERE platform = 'instagram' AND status = 'SCHEDULED'
         AND (last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%') LIMIT 1`);
      const reason = pending?.last_error || benefit?.last_error;
      if (!reason) return null;
      const manual: ProviderPause = { until: null, reason, requires_manual_resume: true, paused_at: new Date().toISOString() };
      await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)",
        ["social_provider_pause_instagram", JSON.stringify(manual)]);
      return manual;
    }
    try {
      const pause = JSON.parse(stored.value) as ProviderPause;
      if (platform === "instagram" && pause.reason && (pause.requires_manual_resume || /2207051|restrict certain activity|activity restriction|Meta's cooldown/i.test(pause.reason))) {
        if (pause.requires_manual_resume) return pause;
        // Upgrade the old four-hour cooldown in place; never let it probe Meta automatically.
        const manual = { until: null, reason: pause.reason, requires_manual_resume: true, paused_at: new Date().toISOString() };
        await execute("UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?", [JSON.stringify(manual), `social_provider_pause_${platform}`]);
        return manual;
      }
      if (pause.until && Date.parse(pause.until) > Date.now()) return pause;
    } catch { /* expired or malformed operational state is cleared below */ }
    await execute("DELETE FROM settings WHERE key = ?", [`social_provider_pause_${platform}`]);
    return platform === "instagram" ? this.providerPause(platform) : null;
  }

  /** Preserve OAuth and the queue; only a staff action may release this circuit breaker. */
  static async pauseInstagramActivity(message: string): Promise<ProviderPause> {
    const existing = await this.providerPause("instagram");
    const reason = message.replace(/\s*Instagram publishing is paused[^.]*\.?$/i, "").replace(/\s*Automatic publishing will retry after Meta's cooldown\.?/i, "").slice(0, 1000);
    const pause: ProviderPause = { until: null, reason, requires_manual_resume: true, paused_at: existing?.paused_at || new Date().toISOString() };
    await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)",
      ["social_provider_pause_instagram", JSON.stringify(pause)]);
    await execute(
      `UPDATE social_accounts SET status = CASE WHEN status = 'error' AND (last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%') THEN 'connected' ELSE status END,
        last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram'`,
      [reason],
    );
    return pause;
  }

  static async resumeInstagramPublishing(actorId: string): Promise<void> {
    const row = await this.row("instagram");
    if (!row || row.status !== "connected" || !row.token_cipher || !row.account_id) throw new PlatformError("Instagram must be connected before publishing can resume.");
    try { if (!open(row.token_cipher)) throw new Error("empty token"); }
    catch { throw new PlatformError("Instagram authorization is unavailable. Reconnect before resuming."); }
    if (!await this.providerPause("instagram")) return;
    await execute("UPDATE social_post_targets SET next_attempt_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram' AND status IN ('approved','scheduled') AND (last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%')");
    await execute("UPDATE benefit_publications SET next_attempt_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram' AND status = 'SCHEDULED' AND (last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%')");
    await this.clearProviderPause("instagram");
    await audit("instagram", "INSTAGRAM_PUBLISHING_RESUMED", actorId, { reason: "Staff reviewed Meta account status" });
  }

  static async clearProviderPause(platform: Platform): Promise<void> {
    await execute("DELETE FROM settings WHERE key = ?", [`social_provider_pause_${platform}`]);
    await execute(
      `UPDATE social_accounts SET last_error = CASE
        WHEN last_error LIKE '%2207051%' OR last_error LIKE '%restrict certain activity%' OR last_error LIKE '%Meta''s cooldown%' THEN NULL
        ELSE last_error END, updated_at = CURRENT_TIMESTAMP WHERE platform = ?`,
      [platform],
    );
  }

  static async recordError(platform: Platform, message: string, authInvalid = false): Promise<void> {
    // Preserve the provider's error without nesting the reconnect prefix on each pass.
    message = message.replace(/^(?:(?:Facebook|Instagram|TikTok) connection needs to be reconnected: )+/i, '');
    await execute(
      `UPDATE social_accounts SET last_error = ?, status = CASE WHEN ? = 1 THEN 'error' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE platform = ?`,
      [message.slice(0, 1000), authInvalid ? 1 : 0, platform],
    );
  }

  /** Page id + token for publishing: the OAuth connection, else the legacy server env. */
  static async facebookCredentials(): Promise<FacebookCredentials> {
    const row = await this.row("facebook");
    if (row && row.token_cipher && row.account_id && (row.status === "connected" || (row.status === "error" && /decrypt|current key/i.test(row.last_error || "")))) {
      try {
        const pageToken = open(row.token_cipher);
        if (pageToken) {
          if (row.status === "error") {
            await execute(
              `UPDATE social_accounts SET status = 'connected', last_error = NULL, token_cipher = ?, token_hint = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = 'facebook'`,
              [seal(pageToken), hint(pageToken)],
            );
          }
          return { pageId: row.account_id, pageToken, source: "oauth" };
        }
      } catch (err: unknown) {
        await this.recordError("facebook", (err as Error).message || "Stored Facebook token cannot be decrypted with current key.", true);
      }
    }
    if (this.hasEnvironmentFallback("facebook")) {
      return { pageId: CONFIG.FACEBOOK_PAGE_ID, pageToken: CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN, source: "environment" };
    }
    if (row) {
      if (row.status === "needs_page" || !row.token_cipher || !row.account_id) {
        throw new PlatformError("Facebook is connected but no Page is selected. Choose a Page in Connections.");
      }
      if (row.status === "error") throw new PlatformError(`Facebook connection needs to be reconnected: ${row.last_error || "token rejected"}`, false, true);
    }
    throw new PlatformError("Facebook is not connected. Connect a Facebook Page in Connections. Nothing was published.");
  }

  /** Replace a rejected Page token while the sealed USER token is still usable. */
  static async recoverFacebookCredentials(expectedPageId?: string): Promise<FacebookCredentials> {
    const row = await this.row("facebook");
    const pageId = expectedPageId || row?.account_id;
    let userToken: string | null = null;
    try {
      userToken = row?.user_token_cipher ? open(row.user_token_cipher) : null;
    } catch {
      userToken = null;
    }
    if (!row || !pageId || !userToken) throw new PlatformError("Facebook access expired or was revoked. Reconnect Facebook.", false, true);
    await FacebookApi.assertPermissions(userToken);
    const replacement = (await FacebookApi.pages(userToken)).find((item) => item.id === pageId && canPublishToPage(item));
    if (!replacement || !await FacebookApi.hasPagePublishingPermissions(pageId, replacement.access_token)) {
      throw new PlatformError("Facebook Page publishing access was removed. Reconnect Facebook.", false, true);
    }
    await FacebookApi.assertPageAccess(pageId, replacement.access_token);
    await execute(
      `UPDATE social_accounts SET token_cipher = ?, token_hint = ?, status = 'connected', last_error = NULL,
        updated_at = CURRENT_TIMESTAMP WHERE platform = 'facebook'`,
      [seal(replacement.access_token), hint(replacement.access_token)],
    );
    return { pageId, pageToken: replacement.access_token, source: "oauth" };
  }

  /** A current Instagram token, renewed when within 7 days of its 60-day expiry. */
  static async instagramCredentials(): Promise<InstagramCredentials> {
    const row = await this.row("instagram");
    if (row?.status === "error" && /2207051|restrict certain activity|activity restriction/i.test(row.last_error || "")) {
      await this.pauseInstagramActivity(row.last_error || "Instagram publishing was temporarily limited by Meta.");
      row.status = "connected";
    }
    if (row && row.token_cipher && row.account_id && (row.status === "connected" || (row.status === "error" && /decrypt|current key/i.test(row.last_error || "")))) {
      try {
        let token = open(row.token_cipher);
        if (token) {
          if (row.status === "error") {
            await execute(
              `UPDATE social_accounts SET status = 'connected', last_error = NULL, token_cipher = ?, token_hint = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram'`,
              [seal(token), hint(token)],
            );
          }
          const expires = Date.parse(row.token_expires_at || "");
          if (Number.isFinite(expires) && expires <= Date.now()) {
            throw new PlatformError("Instagram authorisation has expired. Reconnect Instagram.", false, true);
          }
          if (Number.isFinite(expires) && expires - Date.now() < 7 * 86400 * 1000) {
            const renewed = await InstagramApi.refresh(token);
            token = renewed.token;
            await execute(
              "UPDATE social_accounts SET token_cipher = ?, token_hint = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram'",
              [seal(renewed.token), hint(renewed.token), renewed.expiresAt]);
          }
          const authMode = String(settingsOf(row).auth_mode || "instagram_login") as InstagramAuthMode;
          return { userId: row.account_id, token, username: row.username, authMode, source: "oauth" };
        }
      } catch (err: unknown) {
        if (err instanceof PlatformError && err.authInvalid) throw err;
        await this.recordError("instagram", (err as Error).message || "Stored Instagram token cannot be decrypted with current key.", true);
      }
    }
    if (this.hasEnvironmentFallback("instagram")) {
      return { userId: CONFIG.INSTAGRAM_ACCOUNT_ID, token: CONFIG.INSTAGRAM_PAGE_ACCESS_TOKEN || CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN,
        username: row?.username ?? null, authMode: "facebook_login", source: "environment" };
    }
    if (row?.status === "error") throw new PlatformError(`Instagram connection needs to be reconnected: ${row.last_error || "token rejected"}`, false, true);
    throw new PlatformError("Instagram is not connected. Connect Instagram in Connections. Nothing was published.");
  }

  /** Replace a Facebook-login Instagram Page token without another browser login. */
  static async recoverInstagramCredentials(): Promise<InstagramCredentials> {
    const row = await this.row("instagram");
    const settings = settingsOf(row);
    const pageId = String(settings.page_id || "");
    let userToken: string | null = null;
    try {
      userToken = row?.user_token_cipher ? open(row.user_token_cipher) : null;
    } catch {
      userToken = null;
    }
    if (!row?.account_id || settings.auth_mode !== "facebook_login" || !pageId || !userToken) {
      throw new PlatformError("Instagram access expired or was revoked. Reconnect Instagram.", false, true);
    }
    await FacebookApi.assertInstagramPermissions(userToken);
    const live = await FacebookApi.instagramAccountForPage(userToken, pageId);
    if (live.accountId !== row.account_id) throw new PlatformError("Meta returned a different Instagram account. Reconnect Instagram.", false, true);
    await InstagramApi.profile(live.pageToken, "facebook_login", live.accountId);
    await execute(
      `UPDATE social_accounts SET token_cipher = ?, token_hint = ?, status = 'connected', last_error = NULL,
        updated_at = CURRENT_TIMESTAMP WHERE platform = 'instagram'`,
      [seal(live.pageToken), hint(live.pageToken)],
    );
    return { userId: row.account_id, token: live.pageToken, username: row.username, authMode: "facebook_login", source: "oauth" };
  }

  /** A current TikTok access token, refreshed when it is about to expire. */
  static async tiktokToken(): Promise<TikTokCredentials> {
    const row = await this.row("tiktok");
    if (!row?.token_cipher) throw new PlatformError("TikTok is not connected. Connect TikTok in Connections. Nothing was published.");
    if (row.status === "error") throw new PlatformError(`TikTok connection needs to be reconnected: ${row.last_error || "token rejected"}`, false, true);
    let accessToken = open(row.token_cipher)!;
    const expires = Date.parse(row.token_expires_at || "");
    if (!Number.isFinite(expires) || expires - Date.now() < 5 * 60 * 1000) {
      const refreshToken = open(row.refresh_cipher);
      if (!refreshToken || Date.parse(row.refresh_expires_at || "") <= Date.now()) {
        throw new PlatformError("TikTok authorisation has expired. Reconnect TikTok.", false, true);
      }
      const tokens = await TikTokApi.refresh(refreshToken);
      accessToken = tokens.accessToken;
      await execute(
        `UPDATE social_accounts SET token_cipher = ?, refresh_cipher = ?, token_hint = ?, token_expires_at = ?, refresh_expires_at = ?,
          updated_at = CURRENT_TIMESTAMP WHERE platform = 'tiktok'`,
        [seal(tokens.accessToken), seal(tokens.refreshToken), hint(tokens.accessToken), tokens.expiresAt, tokens.refreshExpiresAt],
      );
    }
    return { accessToken, username: row.username, privacyLevel: settingsOf(row).privacy_level || "" };
  }
}

function tiktokSettings(creator: TikTokCreator, chosen: string | null) {
  const options = creator.privacy_level_options || [];
  // Default to public when TikTok offers it; otherwise the admin must choose.
  const privacy = chosen && options.includes(chosen) ? chosen : options.includes("PUBLIC_TO_EVERYONE") ? "PUBLIC_TO_EVERYONE" : null;
  return { privacy_level: privacy, privacy_level_options: options };
}

async function audit(platform: Platform, action: string, actor: string, payload: unknown): Promise<void> {
  await execute("INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)",
    ["social_account", platform, action, actor, JSON.stringify(payload)]);
}
