import axios from "axios";
import dns from "node:dns";
import ipaddr from "ipaddr.js";
import robotsParser from "robots-parser";
import { httpOptions } from "./network.js";
import { CONFIG } from "../../config/env.js";

const agent = CONFIG.BACKLINK_USER_AGENT.includes("TenderHubBacklinkEngine")
  ? "TenderHubBacklinkEngine"
  : CONFIG.BACKLINK_USER_AGENT.split(/[ /]/)[0];
const policies = new Map<
  string,
  { until: number; rules: ReturnType<typeof robotsParser> }
>();
const pauses = new Map<string, number>();
const testFixture = (u: URL) =>
  process.env.NODE_ENV === "test" &&
  ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);

export function publicPage(raw: string) {
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  if (
    !/^https?:$/.test(u.protocol) ||
    u.username ||
    u.password ||
    raw.length > 3000 ||
    (!testFixture(u) &&
      (u.port ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ||
        ipaddr.isValid(host) ||
        /\.(?:local|internal|localhost|onion|arpa|invalid)$/.test(host)))
  )
    throw Error("Non-public URL");
  u.hash = "";
  return u;
}

// Validate the actual address handed to the socket, including after redirects.
export function publicAddress(address: string) {
  try {
    return ipaddr.process(address).range() === "unicast";
  } catch {
    return false;
  }
}
export const publicLookup = ((host: string, options: any, callback: any) => {
  dns.lookup(host, { all: true, verbatim: true }, (err, results) => {
    if (
      err ||
      !results.length ||
      results.some((r) => !publicAddress(r.address))
    )
      return callback(err || Error("Non-public address"));
    const list = results.filter(
      (r) => !options.family || r.family === options.family,
    );
    if (!list.length) return callback(Error("Address family unavailable"));
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}) as any;

export function retryAfter(value: unknown, now = Date.now()) {
  const v = String(value ?? "").trim();
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 30 * 86400000)) : 0;
}

async function rawGet(u: URL, maxBytes: number) {
  const until = pauses.get(u.origin) || 0;
  if (until > Date.now())
    throw Object.assign(Error("Site rate limit"), { until });
  if (CONFIG.BACKLINK_EGRESS_PROXY) {
    // A proxy resolves destinations independently. Use it only with explicit public-only routing.
    if (process.env.BACKLINK_PUBLIC_PROXY_CONFIRMED !== "true")
      throw Error("Public egress policy required");
  }
  const r = await axios.get(
    u.href,
    httpOptions({
      maxRedirects: 0,
      timeout: 12000,
      maxContentLength: maxBytes,
      ...(testFixture(u) ? {} : { lookup: publicLookup }),
    }),
  );
  if (r.status === 429 || r.status === 503) {
    const resume =
      Date.now() + Math.max(60000, retryAfter(r.headers?.["retry-after"]));
    pauses.set(u.origin, resume);
    throw Object.assign(Error("HTTP " + r.status), {
      until: resume,
      status: r.status,
    });
  }
  return r;
}

export async function permitted(raw: string) {
  const u = publicPage(raw);
  let entry = policies.get(u.origin);
  if (process.env.NODE_ENV === "test" || !entry || entry.until <= Date.now()) {
    const robots = new URL("/robots.txt", u);
    let target = robots,
      res = await rawGet(target, 600000);
    for (
      let i = 0;
      i < 4 && res.status >= 300 && res.status < 400 && res.headers?.location;
      i++
    ) {
      target = publicPage(new URL(res.headers.location, target).href);
      if (target.origin !== robots.origin)
        throw Error("Robots policy moved off site");
      res = await rawGet(target, 600000);
    }
    if (
      ![200, 404, 410].includes(res.status) ||
      (res.status === 200 &&
        /<html|cf-turnstile|just a moment/i.test(String(res.data)))
    )
      throw Error("Robots policy unavailable");
    entry = {
      until: Date.now() + 3600000,
      rules: robotsParser(
        robots.href,
        res.status === 200 ? String(res.data) : "",
      ),
    };
    if (policies.size >= 512) policies.delete(policies.keys().next().value!);
    policies.set(u.origin, entry);
  }
  if (!entry.rules.isAllowed(u.href, agent))
    throw Error("Robots policy disallows this page");
  const delay = Number(entry.rules.getCrawlDelay(agent) || 0);
  if (delay > 30)
    throw Error("Site requests a longer crawl interval; review required");
  if (delay > 0)
    await new Promise((r) => setTimeout(r, Math.ceil(delay * 1000)));
  return u;
}

export async function safeGet(raw: string, maxBytes = 4 * 1024 * 1024) {
  return rawGet(await permitted(raw), maxBytes);
}

export async function listingPage(raw: string) {
  let u = publicPage(raw);
  const origin = u.hostname.replace(/^www\./, "");
  const chain: string[] = [];
  for (let i = 0; i <= 4; i++) {
    if (chain.includes(u.href) || u.hostname.replace(/^www\./, "") !== origin)
      throw Error("Listing moved or redirected off site");
    chain.push(u.href);
    const res = await safeGet(u.href);
    if (
      ![301, 302, 303, 307, 308].includes(res.status) ||
      !res.headers?.location
    )
      return { res, url: u.href, chain };
    u = publicPage(new URL(res.headers.location, u).href);
  }
  throw Error("Too many listing redirects");
}
