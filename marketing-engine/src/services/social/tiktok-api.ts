import axios from "axios";
import { CONFIG } from "../../config/env.js";
import { PlatformError, publishError, transportError } from "./platform-error.js";

/** Login Kit scopes: profile for the connection card, video.publish for Direct Post (photos included). */
export const TIKTOK_SCOPES = ["user.info.basic", "video.publish"];

const API = "https://open.tiktokapis.com";
const RETRYABLE = new Set(["rate_limit_exceeded", "internal_error"]);
const AUTH = new Set(["access_token_invalid", "scope_not_authorized", "token_not_authorized_for_specified_deployment"]);

export interface TikTokTokens {
  accessToken: string;
  refreshToken: string;
  openId: string;
  scope: string;
  expiresAt: string;
  refreshExpiresAt: string;
}

export interface TikTokCreator {
  creator_username?: string;
  creator_nickname?: string;
  creator_avatar_url?: string;
  privacy_level_options?: string[];
}

export interface TikTokPublishStatus {
  status: string;
  fail_reason?: string;
  publicaly_available_post_id?: string[];
}

function apiError(err: any): PlatformError {
  const body = err?.response?.data;
  const code = body?.error?.code || body?.error;
  if (!code || typeof code !== "string") return transportError("TikTok", err);
  const detail = body?.error?.message || body?.error_description || code;
  return new PlatformError(`TikTok: ${detail} (${code})`, RETRYABLE.has(code) || Number(err?.response?.status) >= 500, AUTH.has(code));
}

/**
 * TikTok post ids are int64 and exceed Number.MAX_SAFE_INTEGER: JSON.parse
 * would silently round them into the id of a different post. Quote them first.
 */
export function parseTikTokJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  return JSON.parse(raw.replace(/("publicaly_available_post_id"\s*:\s*\[)([^\]]*)\]/g,
    (_match, head: string, list: string) => `${head}${list.replace(/-?\d+/g, (n) => `"${n}"`)}]`));
}

/** Content Posting endpoints answer 200 with error.code !== "ok" on failure. */
async function post<T>(path: string, token: string, body: unknown, creates = false): Promise<T> {
  let data: any;
  try {
    data = (await axios.post(`${API}${path}`, body, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      timeout: 30000,
      transformResponse: [parseTikTokJson],
    })).data;
  } catch (err) {
    throw creates ? publishError("TikTok", err, apiError) : apiError(err);
  }
  if (data?.error?.code && data.error.code !== "ok") throw apiError({ response: { data, status: 200 } });
  return data?.data as T;
}

async function token(params: Record<string, string>): Promise<TikTokTokens> {
  let data: any;
  try {
    data = (await axios.post(`${API}/v2/oauth/token/`, new URLSearchParams({
      client_key: CONFIG.TIKTOK_CLIENT_KEY, client_secret: CONFIG.TIKTOK_CLIENT_SECRET, ...params,
    }).toString(), { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 20000 })).data;
  } catch (err) {
    throw apiError(err);
  }
  if (!data?.access_token) throw apiError({ response: { data, status: 200 } });
  const at = (seconds: number) => new Date(Date.now() + Number(seconds || 0) * 1000).toISOString();
  return {
    accessToken: data.access_token, refreshToken: data.refresh_token, openId: data.open_id, scope: data.scope || "",
    expiresAt: at(data.expires_in), refreshExpiresAt: at(data.refresh_expires_in),
  };
}

export const TikTokApi = {
  configured(): boolean {
    return Boolean(CONFIG.TIKTOK_CLIENT_KEY && CONFIG.TIKTOK_CLIENT_SECRET);
  },

  authorizeUrl(redirectUri: string, state: string): string {
    const url = new URL("https://www.tiktok.com/v2/auth/authorize/");
    url.searchParams.set("client_key", CONFIG.TIKTOK_CLIENT_KEY);
    url.searchParams.set("scope", TIKTOK_SCOPES.join(","));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    return url.toString();
  },

  exchangeCode(code: string, redirectUri: string): Promise<TikTokTokens> {
    return token({ code, grant_type: "authorization_code", redirect_uri: redirectUri });
  },

  refresh(refreshToken: string): Promise<TikTokTokens> {
    return token({ grant_type: "refresh_token", refresh_token: refreshToken });
  },

  async revoke(accessToken: string): Promise<void> {
    await axios.post(`${API}/v2/oauth/revoke/`, new URLSearchParams({
      client_key: CONFIG.TIKTOK_CLIENT_KEY, client_secret: CONFIG.TIKTOK_CLIENT_SECRET, token: accessToken,
    }).toString(), { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15000 });
  },

  /** Live creator capabilities, including the privacy levels this account may post with. */
  creatorInfo(accessToken: string): Promise<TikTokCreator> {
    return post("/v2/post/publish/creator_info/query/", accessToken, {});
  },

  /** Direct Post of a photo pulled from a verified public URL prefix. Returns the publish id. */
  async initPhotoPost(accessToken: string, input: { title: string; description: string; privacyLevel: string; imageUrls: string[] }): Promise<string> {
    const data = await post<{ publish_id?: string }>("/v2/post/publish/content/init/", accessToken, {
      post_info: {
        title: input.title,
        description: input.description,
        privacy_level: input.privacyLevel,
        disable_comment: false,
        auto_add_music: true,
      },
      source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: input.imageUrls },
      post_mode: "DIRECT_POST",
      media_type: "PHOTO",
    }, true);
    if (!data?.publish_id) throw new PlatformError("TikTok accepted the request but returned no publish id.");
    return data.publish_id;
  },

  fetchStatus(accessToken: string, publishId: string): Promise<TikTokPublishStatus> {
    return post("/v2/post/publish/status/fetch/", accessToken, { publish_id: publishId });
  },
};
