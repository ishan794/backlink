import type { Express, Request } from "express";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../config/env.js";

const COOKIE = "backlink_dashboard_session";
const TTL = 30 * 24 * 60 * 60;
const equal = (a: string, b: string) => {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const sign = (value: string) =>
  createHmac("sha256", CONFIG.MARKETING_API_KEY)
    .update("backlink/dashboard-session/v1:" + value)
    .digest("base64url");
export function hasDashboardSession(req: Request) {
  if (!CONFIG.MARKETING_API_KEY) return false;
  const cookie = (req.headers.cookie || "")
    .split(";")
    .map((v) => v.trim())
    .find((v) => v.startsWith(COOKIE + "="))
    ?.slice(COOKIE.length + 1);
  if (!cookie || cookie.length > 1024) return false;
  const [payload, signature, extra] = cookie.split(".");
  if (!payload || !signature || extra || !equal(signature, sign(payload)))
    return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return (
      Number.isSafeInteger(data.expires) &&
      data.expires > Date.now() &&
      data.expires <= Date.now() + (TTL + 60) * 1000
    );
  } catch {
    return false;
  }
}
/** A one-time device link creates a persistent HttpOnly browser session.
 * The engine key stays on the server. Existing API key clients keep working.
 */
export function installDashboardSession(app: Express) {
  let consumed = false;
  app.get("/api/v1/backlinks/session", (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({
      success: true,
      data: { authenticated: hasDashboardSession(req), browser_session: true },
    });
  });
  app.post("/api/v1/backlinks/session", (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (hasDashboardSession(req)) {
      res.json({ success: true, data: { authenticated: true } });
      return;
    }
    const expected = process.env.BACKLINK_DASHBOARD_BOOTSTRAP_HASH || "";
    const expires =
      Number(process.env.BACKLINK_DASHBOARD_BOOTSTRAP_EXPIRES) || 0;
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const digest = createHash("sha256")
      .update(token.slice(0, 512))
      .digest("hex");
    const byApiKey =
      Boolean(CONFIG.MARKETING_API_KEY) &&
      equal(req.get("x-marketing-key") || "", CONFIG.MARKETING_API_KEY);
    if (
      !CONFIG.MARKETING_API_KEY ||
      (!byApiKey &&
        (consumed ||
          !expected ||
          expires <= Date.now() ||
          token.length < 32 ||
          token.length > 512 ||
          !equal(digest, expected)))
    ) {
      res
        .status(403)
        .json({
          success: false,
          error:
            "This browser connection link is invalid, expired or already used.",
        });
      return;
    }
    if (!byApiKey)
      try {
        const directory = path.join(
          path.dirname(CONFIG.DB_PATH),
          "dashboard-sessions",
        );
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
          path.join(directory, expected + ".used"),
          String(Date.now()),
          { flag: "wx", mode: 0o600 },
        );
      } catch (error) {
        const used = (error as NodeJS.ErrnoException).code === "EEXIST";
        res
          .status(used ? 403 : 503)
          .json({
            success: false,
            error: used
              ? "This browser connection link was already used."
              : "The browser connection could not be saved.",
          });
        return;
      }
    if (!byApiKey) consumed = true;
    const payload = Buffer.from(
      JSON.stringify({
        expires: Date.now() + TTL * 1000,
        nonce: randomBytes(16).toString("hex"),
      }),
    ).toString("base64url");
    const secure = CONFIG.NODE_ENV === "production" || req.secure;
    res.setHeader(
      "set-cookie",
      `${COOKIE}=${payload}.${sign(payload)}; Path=/api/v1/backlinks; HttpOnly; SameSite=Strict; Max-Age=${TTL}${secure ? "; Secure" : ""}`,
    );
    res.json({ success: true, data: { authenticated: true } });
  });
  app.use("/api/v1/backlinks", (req, res, next) => {
    if (hasDashboardSession(req)) {
      const origin = req.get("origin");
      if (origin) {
        try {
          if (new URL(origin).host !== req.get("host")) {
            res
              .status(403)
              .json({
                success: false,
                error: "Cross-origin browser requests are not allowed.",
              });
            return;
          }
        } catch {
          res.status(403).end();
          return;
        }
      }
      req.headers["x-marketing-key"] = CONFIG.MARKETING_API_KEY;
    }
    next();
  });
}
