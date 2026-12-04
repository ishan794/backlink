import fs from "fs";
import axios from "axios";
import FormData from "form-data";
import { CONFIG } from "../../config/env.js";
import { PlatformError, publishError } from "./platform-error.js";

/** Page publishing permissions requested at Facebook Login. */
export const FACEBOOK_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "business_management"];
/** Separate consent for Instagram Graph API through Facebook Login. */
export const INSTAGRAM_FACEBOOK_SCOPES = ["pages_show_list", "pages_read_engagement", "instagram_basic", "instagram_content_publish", "business_management"];

// Graph error codes that are transient (unknown/service/rate-limit).
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);
// Invalid/expired token or session.
const AUTH_CODES = new Set([102, 190]);

const graph = () => `https://graph.facebook.com/${CONFIG.FACEBOOK_API_VERSION}`;

function graphError(err: any): PlatformError {
  const body = err?.response?.data?.error;
  if (!body) return new PlatformError("Facebook Graph API is unavailable. Try again.", true, Number(err?.response?.status) === 401);
  const code = Number(body.code);
  // Meta's free-form message may echo request parameters. Never send it to
  // browser responses, audit rows or logs where a code/token could leak.
  const message = AUTH_CODES.has(code) ? "Facebook access expired or was revoked. Reconnect Facebook."
    : code === 10 || code === 200 ? "Facebook denied Page access or a required permission. Check Page access and reconnect."
      : `Facebook Graph API request failed${Number.isFinite(code) ? ` (code ${code})` : ""}.`;
  const raw = String(body.message || "Facebook Graph API request failed.");
  const safeMessage = raw
    .replaceAll(CONFIG.FACEBOOK_APP_SECRET || "__no_configured_app_secret__", "[redacted]")
    .replace(/([?&](?:access_token|appsecret_proof)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/((?:access[_ ]?token|app[_ ]?secret)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 300);
  return new PlatformError(message, RETRYABLE_CODES.has(code) || Number(err?.response?.status) >= 500, AUTH_CODES.has(code), {
    meta_error: { code: Number.isFinite(code) ? code : null, type: String(body.type || "") || null, message: safeMessage },
    meta_object_type: String(body.type || "GraphNode"),
  });
}

async function get<T>(path: string, params: Record<string, string>): Promise<T> {
  try {
    return (await axios.get(`${graph()}${path}`, { params, timeout: 20000 })).data as T;
  } catch (err) {
    throw graphError(err);
  }
}

export interface FacebookPage { id: string; name: string; access_token: string; tasks?: string[]; publishing_access?: boolean }
export interface FacebookIdentity {
  userId: string;
  name: string;
  tokenType: string;
  tokenValid: boolean;
  appMatches: boolean;
  identityMatches: boolean;
}
export interface FacebookPageDiscovery {
  pages: FacebookPage[];
  rawCount: number;
  missingCredentialsCount: number;
  returned: Array<{ id: string; name: string; hasAccessToken: boolean; tasks: string[] }>;
  method: "user_accounts" | "business_portfolio";
  businessesReturned: number;
  businessMatched: boolean;
}

export interface InstagramPageAccount {
  pageId: string;
  pageName: string;
  accountId: string;
  username: string | null;
  name: string | null;
  accountType: string | null;
}

const POST_TASKS = new Set(["CREATE_CONTENT", "PROFILE_PLUS_CREATE_CONTENT", "PROFILE_PLUS_FULL_CONTROL"]);

export function canPublishToPage(page: Pick<FacebookPage, "tasks" | "publishing_access">): boolean {
  return ("publishing_access" in page && (page as FacebookPage).publishing_access === true)
    || (Array.isArray(page.tasks) && page.tasks.some((task) => POST_TASKS.has(task)));
}

export const FacebookApi = {
  configured(): boolean {
    return Boolean(CONFIG.FACEBOOK_APP_ID && CONFIG.FACEBOOK_APP_SECRET);
  },

  authorizeUrl(redirectUri: string, state: string): string {
    const url = new URL(`https://www.facebook.com/${CONFIG.FACEBOOK_API_VERSION}/dialog/oauth`);
    url.searchParams.set("client_id", CONFIG.FACEBOOK_APP_ID);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", FACEBOOK_SCOPES.join(","));
    // Let returning users grant permissions they previously declined.
    url.searchParams.set("auth_type", "rerequest");
    return url.toString();
  },

  authorizeInstagramUrl(redirectUri: string, state: string): string {
    const url = new URL(`https://www.facebook.com/${CONFIG.FACEBOOK_API_VERSION}/dialog/oauth`);
    url.searchParams.set("client_id", CONFIG.FACEBOOK_APP_ID);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", INSTAGRAM_FACEBOOK_SCOPES.join(","));
    url.searchParams.set("auth_type", "rerequest");
    return url.toString();
  },

  /** Authorisation code -> long-lived user token (about 60 days). */
  async exchangeCode(code: string, redirectUri: string): Promise<{ userToken: string; expiresAt: string | null }> {
    const short = await get<{ access_token: string }>("/oauth/access_token", {
      client_id: CONFIG.FACEBOOK_APP_ID, client_secret: CONFIG.FACEBOOK_APP_SECRET, redirect_uri: redirectUri, code,
    });
    const long = await get<{ access_token: string; expires_in?: number }>("/oauth/access_token", {
      grant_type: "fb_exchange_token", client_id: CONFIG.FACEBOOK_APP_ID,
      client_secret: CONFIG.FACEBOOK_APP_SECRET, fb_exchange_token: short.access_token,
    });
    if (!long.access_token) throw new PlatformError("Facebook did not return a user access token.");
    return {
      userToken: long.access_token,
      expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000).toISOString() : null,
    };
  },

  /** Pages the user manages, each with its own (non-expiring) page token. */
  async discoverPages(userToken: string): Promise<FacebookPageDiscovery> {
    const pages: FacebookPage[] = [];
    let rawCount = 0;
    let missingCredentialsCount = 0;
    const returned: FacebookPageDiscovery["returned"] = [];
    const seenCursors = new Set<string>();
    let after: string | undefined;
    do {
      const res: { data?: FacebookPage[]; paging?: { cursors?: { after?: string }; next?: string } } = await get("/me/accounts", {
        fields: "id,name,access_token,tasks", limit: "100", access_token: userToken,
        ...(after ? { after } : {}),
      });
      const rawPages = Array.isArray(res.data) ? res.data : [];
      rawCount += rawPages.length;
      for (const page of rawPages) {
        returned.push({ id: String(page?.id || ""), name: String(page?.name || ""), hasAccessToken: Boolean(page?.access_token), tasks: Array.isArray(page?.tasks) ? page.tasks : [] });
        if (page?.id && page?.access_token) pages.push(page);
        else missingCredentialsCount++;
      }
      const next = res.paging?.next ? res.paging.cursors?.after : undefined;
      after = next && !seenCursors.has(next) ? next : undefined;
      if (after) seenCursors.add(after);
    } while (after);
    if (rawCount > 0) return { pages, rawCount, missingCredentialsCount, returned, method: "user_accounts", businessesReturned: 0, businessMatched: false };

    // Pages assigned through a Business Portfolio can be absent from
    // /me/accounts. business_management authorizes this documented fallback.
    const businesses = await get<{ data?: Array<{ id?: string; name?: string }> }>("/me/businesses", {
      fields: "id,name", limit: "100", access_token: userToken,
    });
    const businessRows = Array.isArray(businesses.data) ? businesses.data : [];
    const business = CONFIG.FACEBOOK_BUSINESS_ID
      ? businessRows.find((item) => String(item.id || "") === CONFIG.FACEBOOK_BUSINESS_ID)
      : businessRows[0];
    if (!business?.id) return { pages, rawCount, missingCredentialsCount, returned, method: "business_portfolio", businessesReturned: businessRows.length, businessMatched: false };

    const owned = await get<{ data?: Array<Partial<FacebookPage>> }>(`/${encodeURIComponent(business.id)}/owned_pages`, {
      fields: "id,name,tasks", limit: "100", access_token: userToken,
    });
    const ownedPages = Array.isArray(owned.data) ? owned.data : [];
    const expectedName = CONFIG.FACEBOOK_PAGE_NAME.trim().toLocaleLowerCase();
    const expected = CONFIG.FACEBOOK_PAGE_ID
      ? ownedPages.find((page) => String(page.id || "") === CONFIG.FACEBOOK_PAGE_ID)
      : ownedPages.find((page) => String(page.name || "").trim().toLocaleLowerCase() === expectedName);
    rawCount = ownedPages.length;
    returned.push(...ownedPages.map((page) => ({ id: String(page.id || ""), name: String(page.name || ""), hasAccessToken: false, tasks: Array.isArray(page.tasks) ? page.tasks : [] })));
    if (!expected?.id) return { pages, rawCount, missingCredentialsCount, returned, method: "business_portfolio", businessesReturned: businessRows.length, businessMatched: true };

    const direct = await get<FacebookPage>(`/${encodeURIComponent(String(expected.id))}`, {
      fields: "id,name,access_token,tasks", access_token: userToken,
    });
    if (!direct.id || !direct.access_token) {
      missingCredentialsCount++;
      return { pages, rawCount, missingCredentialsCount, returned, method: "business_portfolio", businessesReturned: businessRows.length, businessMatched: true };
    }
    direct.tasks = Array.isArray(direct.tasks) && direct.tasks.length ? direct.tasks : (Array.isArray(expected.tasks) ? expected.tasks : []);
    direct.publishing_access = await this.hasPagePublishingPermissions(direct.id, direct.access_token);
    pages.push(direct);
    const summary = returned.find((page) => page.id === direct.id);
    if (summary) summary.hasAccessToken = true;
    return { pages, rawCount, missingCredentialsCount, returned, method: "business_portfolio", businessesReturned: businessRows.length, businessMatched: true };
  },

  async hasPagePublishingPermissions(pageId: string, pageToken: string): Promise<boolean> {
    const response = await get<{ data?: { is_valid?: boolean; type?: string; profile_id?: string; scopes?: string[] } }>("/debug_token", {
      input_token: pageToken,
      access_token: `${CONFIG.FACEBOOK_APP_ID}|${CONFIG.FACEBOOK_APP_SECRET}`,
    });
    const data = response.data || {};
    const scopes = new Set(Array.isArray(data.scopes) ? data.scopes : []);
    return data.is_valid === true && String(data.type || "").toUpperCase() === "PAGE"
      && String(data.profile_id || "") === pageId
      && scopes.has("pages_manage_posts") && scopes.has("pages_read_engagement");
  },

  async pages(userToken: string): Promise<FacebookPage[]> {
    return (await this.discoverPages(userToken)).pages;
  },

  /** Validate token provenance without returning or logging token values or Facebook IDs. */
  async identity(userToken: string): Promise<FacebookIdentity> {
    const [profile, debug] = await Promise.all([
      get<{ id?: string; name?: string }>("/me", { fields: "id,name", access_token: userToken }),
      get<{ data?: { app_id?: string; is_valid?: boolean; type?: string; user_id?: string } }>("/debug_token", {
        input_token: userToken,
        access_token: `${CONFIG.FACEBOOK_APP_ID}|${CONFIG.FACEBOOK_APP_SECRET}`,
      }),
    ]);
    const data = debug.data || {};
    return {
      name: String(profile.name || "Unknown Facebook profile").slice(0, 120),
      userId: String(profile.id || "").slice(0, 64),
      tokenType: String(data.type || "UNKNOWN").toUpperCase(),
      tokenValid: data.is_valid === true,
      appMatches: String(data.app_id || "") === CONFIG.FACEBOOK_APP_ID,
      identityMatches: Boolean(profile.id && data.user_id && String(profile.id) === String(data.user_id)),
    };
  },

  async assertPermissions(userToken: string): Promise<string[]> {
    const response = await get<{ data?: Array<{ permission: string; status: string }> }>("/me/permissions", { access_token: userToken });
    const granted = new Set((response.data || []).filter((item) => item.status === "granted").map((item) => item.permission));
    const missing = FACEBOOK_SCOPES.filter((scope) => !granted.has(scope));
    if (missing.length) throw new PlatformError(`Facebook permissions missing: ${missing.join(", ")}. Reconnect and grant all requested permissions.`, false, true, {
      granted_permissions: [...granted], missing_permissions: missing,
    });
    return [...granted];
  },

  async assertInstagramPermissions(userToken: string): Promise<string[]> {
    const response = await get<{ data?: Array<{ permission: string; status: string }> }>("/me/permissions", { access_token: userToken });
    const granted = new Set((response.data || []).filter((item) => item.status === "granted").map((item) => item.permission));
    const missing = INSTAGRAM_FACEBOOK_SCOPES.filter((scope) => !granted.has(scope));
    if (missing.length) throw new PlatformError(`Instagram permissions missing: ${missing.join(", ")}. Reconnect Instagram and grant all requested permissions.`, false, true, {
      granted_permissions: [...granted], missing_permissions: missing,
    });
    return [...granted];
  },

  /** Professional Instagram accounts linked to Pages that this Facebook user can access. */
  async discoverInstagramAccounts(userToken: string): Promise<InstagramPageAccount[]> {
    const pages = (await this.discoverPages(userToken)).pages;
    const accounts: InstagramPageAccount[] = [];
    for (const page of pages) {
      const detail = await get<{ id?: string; name?: string; instagram_business_account?: { id?: string; username?: string; name?: string } }>(
        `/${encodeURIComponent(page.id)}`,
        { fields: "id,name,instagram_business_account{id,username}", access_token: page.access_token },
      );
      const instagram = detail.instagram_business_account;
      if (!instagram?.id) continue;
      accounts.push({
        pageId: page.id,
        pageName: String(detail.name || page.name || "Facebook Page"),
        accountId: String(instagram.id),
        username: instagram.username ? String(instagram.username) : null,
        name: instagram.name ? String(instagram.name) : (instagram.username ? `@${instagram.username}` : null),
        accountType: "BUSINESS",
      });
    }
    return accounts;
  },

  /** Re-fetches the selected linked professional account and its Page token. */
  async instagramAccountForPage(userToken: string, pageId: string): Promise<InstagramPageAccount & { pageToken: string }> {
    const page = (await this.discoverPages(userToken)).pages.find((item) => item.id === pageId);
    if (!page?.access_token) throw new PlatformError("The Facebook Page is no longer available to this login. Reconnect Instagram.", false, true);
    const detail = await get<{ id?: string; name?: string; instagram_business_account?: { id?: string; username?: string; name?: string } }>(
      `/${encodeURIComponent(page.id)}`,
      { fields: "id,name,instagram_business_account{id,username}", access_token: page.access_token },
    );
    const instagram = detail.instagram_business_account;
    if (!instagram?.id) throw new PlatformError("This Facebook Page has no linked Instagram professional account. Link @tenderhub.lk to Tenderhub.lk in Meta Business Suite, then reconnect.", false, true);
    return {
      pageId: page.id,
      pageName: String(detail.name || page.name || "Facebook Page"),
      pageToken: page.access_token,
      accountId: String(instagram.id),
      username: instagram.username ? String(instagram.username) : null,
      name: instagram.name ? String(instagram.name) : (instagram.username ? `@${instagram.username}` : null),
      accountType: "BUSINESS",
    };
  },

  async assertPageAccess(pageId: string, pageToken: string): Promise<{ id: string; name: string }> {
    const page = await this.page(pageId, pageToken);
    if (page.id !== pageId) throw new PlatformError("Facebook returned a different Page. Reconnect and choose the correct Page.", false, true);
    return page;
  },

  async page(pageId: string, pageToken: string): Promise<{ id: string; name: string }> {
    return get(`/${encodeURIComponent(pageId)}`, { fields: "id,name", access_token: pageToken });
  },

  /** Photo post on the Page feed. Returns ids and the post's real permalink. */
  async publishPhoto(pageId: string, pageToken: string, message: string, filePath: string):
    Promise<{ photoId: string; postId: string; permalink: string | null }> {
    if (!fs.existsSync(filePath)) throw new PlatformError(`Poster file is missing on the server (${filePath}).`);
    const form = new FormData();
    form.append("message", message);
    form.append("access_token", pageToken);
    form.append("source", fs.createReadStream(filePath));
    let data: { id?: string; post_id?: string };
    try {
      data = (await axios.post(`${graph()}/${encodeURIComponent(pageId)}/photos`, form, {
        headers: form.getHeaders(), timeout: 60000, maxBodyLength: 50 * 1024 * 1024,
      })).data;
    } catch (err) {
      throw publishError("Facebook", err, graphError);
    }
    if (!data?.id) throw new PlatformError("Facebook accepted the request but returned no photo id.");
    const postId = data.post_id || data.id;
    // The permalink is informative only; the post already exists.
    let permalink: string | null = null;
    try {
      permalink = (await get<{ permalink_url?: string }>(`/${encodeURIComponent(postId)}`, {
        fields: "permalink_url", access_token: pageToken,
      })).permalink_url || null;
    } catch { /* keep null; the post id is recorded */ }
    return { photoId: data.id, postId, permalink };
  },
};
