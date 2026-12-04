import axios, { AxiosRequestConfig } from "axios";
import { CONFIG } from "../../config/env.js";
import { queryAll, queryOne, execute } from "../../db/database.js";
import { BacklinkError } from "./common.js";

/**
 * One fixed outbound route for all backlink traffic. Either the host's own
 * static IP (no proxy) or exactly one configured HTTP(S) proxy. There is no
 * pool and no rotation. A stable IP improves consistency for sites that pin
 * sessions to an address; it does not and is not used to get past any site's
 * security checks.
 */
export interface ProxyConfig { server: string; username?: string; password?: string }

export function egressProxy(): ProxyConfig | null {
  const raw = CONFIG.BACKLINK_EGRESS_PROXY.trim();
  if (!raw) return null;
  if (/[,\s;]/.test(raw)) throw new BacklinkError("BACKLINK_EGRESS_PROXY must be a single proxy URL (no lists or rotation).", 500);
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol)) throw new BacklinkError("BACKLINK_EGRESS_PROXY must be an http(s) proxy URL.", 500);
  return {
    server: `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
  };
}

/** axios options that route through the fixed egress and identify the engine honestly. */
export function httpOptions(extra: AxiosRequestConfig = {}): AxiosRequestConfig {
  const proxy = egressProxy();
  const options: AxiosRequestConfig = {
    timeout: 20_000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: "text",
    transformResponse: (d) => d,
    maxContentLength: 5 * 1024 * 1024,
    ...extra,
    headers: { "User-Agent": CONFIG.BACKLINK_USER_AGENT, Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", ...(extra.headers || {}) },
  };
  if (proxy) {
    const url = new URL(proxy.server);
    options.proxy = {
      protocol: url.protocol.replace(":", ""), host: url.hostname, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      ...(proxy.username ? { auth: { username: proxy.username, password: proxy.password || "" } } : {}),
    };
  } else {
    options.proxy = false;
  }
  return options;
}

export class BacklinkNetwork {
  static describe() {
    const proxy = egressProxy();
    return {
      mode: proxy ? "single_proxy" : "host_static_ip",
      proxy_server: proxy?.server || null,
      expected_ip: CONFIG.BACKLINK_EXPECTED_EGRESS_IP || null,
      check_url: CONFIG.BACKLINK_EGRESS_CHECK_URL,
      rotation: false,
      note: "A stable IP does not guarantee login success and is never used to bypass website security checks.",
    };
  }

  /** Observe the real outbound IP through the configured route and log it. */
  static async healthCheck() {
    const started = Date.now();
    const expected = CONFIG.BACKLINK_EXPECTED_EGRESS_IP.trim();
    let observed: string | null = null;
    let error: string | null = null;
    try {
      const res = await axios.get(CONFIG.BACKLINK_EGRESS_CHECK_URL, httpOptions({ timeout: 10_000 }));
      if (res.status !== 200) throw new Error(`egress check returned HTTP ${res.status}`);
      const body = String(res.data || "").trim();
      try { observed = JSON.parse(body).ip ?? null; } catch { observed = body.split(/\s/)[0] || null; }
      if (!observed || !/^[0-9a-f.:]+$/i.test(observed)) throw new Error("egress check returned no IP address");
    } catch (e) {
      error = (e as Error).message.slice(0, 300);
    }
    const ok = !error && (!expected || observed === expected);
    if (!error && expected && observed !== expected) error = `Outbound IP ${observed} does not match the expected static IP ${expected}.`;
    const latency = Date.now() - started;
    await execute("INSERT INTO backlink_egress_checks (observed_ip, expected_ip, via_proxy, ok, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)",
      [observed, expected || null, egressProxy() ? 1 : 0, ok ? 1 : 0, latency, error]);
    return { ...this.describe(), ok, observed_ip: observed, expected_ip: expected || null, latency_ms: latency, error };
  }

  /** Refuse to touch third-party sites when the egress route is known to be wrong. */
  static async assertHealthy(maxAgeMs = 15 * 60_000) {
    const last = await queryOne<any>("SELECT * FROM backlink_egress_checks ORDER BY id DESC LIMIT 1");
    const fresh = last && Date.now() - Date.parse(String(last.created_at).replace(" ", "T") + "Z") < maxAgeMs;
    const check = fresh ? { ok: Boolean(last.ok), observed_ip: last.observed_ip, error: last.error } : await this.healthCheck();
    if (!check.ok) throw new BacklinkError(`Egress route is not healthy: ${check.error || "unknown error"}`, 503);
    return check.observed_ip as string | null;
  }

  static async history(limit = 50) {
    return queryAll("SELECT * FROM backlink_egress_checks ORDER BY id DESC LIMIT ?", [Math.min(Math.max(limit, 1), 500)]);
  }
}
