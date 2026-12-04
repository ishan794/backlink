import axios from "axios";
import { CONFIG } from "../../config/env.js";
import { PlatformError, publishError, transportError } from "./platform-error.js";

/**
 * Instagram API with Instagram Login (professional accounts). The account
 * owner signs in on instagram.com; TenderHub never sees the password and keeps
 * only the sealed, revocable access token.
 */
export const INSTAGRAM_SCOPES = ["instagram_business_basic", "instagram_business_content_publish"];

const GRAPH = () => `https://graph.instagram.com/${CONFIG.FACEBOOK_API_VERSION}`;
const FACEBOOK_GRAPH = () => `https://graph.facebook.com/${CONFIG.FACEBOOK_API_VERSION}`;
export type InstagramAuthMode = "instagram_login" | "facebook_login";
const graphFor = (mode: InstagramAuthMode) => mode === "facebook_login" ? FACEBOOK_GRAPH() : GRAPH();
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);
const AUTH_CODES = new Set([102, 190]);

function apiError(err: any): PlatformError {
  const body = err?.response?.data?.error;
  if (!body) {
    const message = err?.response?.data?.error_message;
    return message ? new PlatformError(`Instagram: ${message}`) : transportError("Instagram", err);
  }
  const code = Number(body.code);
  const message = `Instagram: ${body.error_user_msg || body.message || "request failed"}${body.code ? ` (code ${body.code}${body.error_subcode ? `/${body.error_subcode}` : ""})` : ""}`;
  const raw = String(body.message || "Instagram request failed.");
  const safeMessage = raw
    .replaceAll(CONFIG.INSTAGRAM_APP_SECRET || "__no_configured_secret__", "[redacted]")
    .replace(/([?&](?:access_token|appsecret_proof)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/((?:access[_ ]?token|app[_ ]?secret)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 300);
  // Meta's activity restriction is an explicit rejection, not a transient rate-limit.
  // Repeating it within minutes can prolong the restriction.
  const activityRestricted = code === 4 && Number(body.error_subcode) === 2207051;
  return new PlatformError(message, !activityRestricted && (RETRYABLE_CODES.has(code) || Number(err?.response?.status) >= 500), AUTH_CODES.has(code), {
    meta_error: { code: Number.isFinite(code) ? code : null, type: String(body.type || "") || null, message: safeMessage, error_subcode: body.error_subcode || null },
    meta_object_type: String(body.type || "IG User"),
  });
}

async function get<T>(url: string, params: Record<string, string>): Promise<T> {
  try {
    return (await axios.get(url, { params, timeout: 20000 })).data as T;
  } catch (err) {
    throw apiError(err);
  }
}

export interface InstagramProfile { user_id?: string; id?: string; username?: string; name?: string; account_type?: string }

export const InstagramApi = {
  configured(): boolean {
    return Boolean(CONFIG.INSTAGRAM_APP_ID && CONFIG.INSTAGRAM_APP_SECRET);
  },

  authorizeUrl(redirectUri: string, state: string): string {
    const url = new URL("https://www.instagram.com/oauth/authorize");
    url.searchParams.set("client_id", CONFIG.INSTAGRAM_APP_ID);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", INSTAGRAM_SCOPES.join(","));
    url.searchParams.set("state", state);
    return url.toString();
  },

  /** Authorisation code -> long-lived token (about 60 days, refreshable). */
  async exchangeCode(code: string, redirectUri: string): Promise<{ token: string; userId: string; expiresAt: string }> {
    let short: { access_token?: string; user_id?: string | number };
    try {
      short = (await axios.post("https://api.instagram.com/oauth/access_token", new URLSearchParams({
        client_id: CONFIG.INSTAGRAM_APP_ID, client_secret: CONFIG.INSTAGRAM_APP_SECRET,
        grant_type: "authorization_code", redirect_uri: redirectUri, code,
      }).toString(), { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 20000 })).data;
    } catch (err) {
      throw apiError(err);
    }
    if (!short?.access_token) throw new PlatformError("Instagram did not return an access token.");
    const long = await get<{ access_token: string; expires_in: number }>("https://graph.instagram.com/access_token", {
      grant_type: "ig_exchange_token", client_secret: CONFIG.INSTAGRAM_APP_SECRET, access_token: short.access_token,
    });
    return {
      token: long.access_token,
      userId: String(short.user_id ?? ""),
      expiresAt: new Date(Date.now() + Number(long.expires_in || 0) * 1000).toISOString(),
    };
  },

  async refresh(token: string): Promise<{ token: string; expiresAt: string }> {
    const res = await get<{ access_token: string; expires_in: number }>("https://graph.instagram.com/refresh_access_token", {
      grant_type: "ig_refresh_token", access_token: token,
    });
    return { token: res.access_token, expiresAt: new Date(Date.now() + Number(res.expires_in || 0) * 1000).toISOString() };
  },

  async profile(token: string, mode: InstagramAuthMode = "instagram_login", userId?: string): Promise<InstagramProfile> {
    if (mode === "facebook_login") {
      const res = await get<{ id?: string; username?: string; name?: string }>(
        `${graphFor(mode)}/${encodeURIComponent(userId || "me")}`,
        { fields: "id,username,name", access_token: token },
      );
      return {
        id: res.id,
        username: res.username,
        name: res.name || (res.username ? `@${res.username}` : undefined),
        account_type: "BUSINESS",
      };
    }
    return get(`${graphFor(mode)}/${encodeURIComponent(userId || "me")}`, { fields: "id,user_id,username,name,account_type", access_token: token });
  },

  /**
   * Single-image post: create a media container from a public image URL, wait
   * until Instagram has fetched it, then publish. Returns the media id and its
   * real permalink.
   */
  async publishPhoto(userId: string, token: string, imageUrl: string, caption: string, waitMs = 2000, mode: InstagramAuthMode = "instagram_login"):
    Promise<{ mediaId: string; permalink: string | null }> {
    let container: { id?: string };
    try {
      container = (await axios.post(`${graphFor(mode)}/${encodeURIComponent(userId)}/media`, null, {
        params: { image_url: imageUrl, caption, access_token: token }, timeout: 30000,
      })).data;
    } catch (err) {
      throw apiError(err);   // creating a container publishes nothing; safe to retry
    }
    if (!container?.id) throw new PlatformError("Instagram accepted the image but returned no container id.");

    for (let attempt = 0; attempt < 10; attempt++) {
      const state = await get<{ status_code?: string; status?: string }>(`${graphFor(mode)}/${container.id}`, { fields: "status_code,status", access_token: token });
      if (state.status_code === "FINISHED") break;
      if (state.status_code === "ERROR" || state.status_code === "EXPIRED") {
        throw new PlatformError(`Instagram could not process the image (${state.status_code}${state.status ? `: ${state.status}` : ""}).`);
      }
      if (attempt === 9) throw new PlatformError("Instagram did not finish processing the image in time. Nothing was published; retry later.", true);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    let published: { id?: string };
    try {
      published = (await axios.post(`${graphFor(mode)}/${encodeURIComponent(userId)}/media_publish`, null, {
        params: { creation_id: container.id, access_token: token }, timeout: 30000,
      })).data;
    } catch (err) {
      throw publishError("Instagram", err, apiError);
    }
    if (!published?.id) throw new PlatformError("Instagram accepted the post but returned no media id.");
    let permalink: string | null = null;
    try {
      permalink = (await get<{ permalink?: string }>(`${graphFor(mode)}/${published.id}`, { fields: "permalink", access_token: token })).permalink || null;
    } catch { /* the post exists; the id is recorded */ }
    return { mediaId: published.id, permalink };
  },
};
