#!/usr/bin/env node
/**
 * TenderHub Backlinks MCP server over HTTP (MCP "Streamable HTTP", JSON responses),
 * for a Claude custom connector. It serves exactly the same tools and safety
 * gates as the stdio server (backlinks-mcp.mjs): it only adds a transport.
 *
 * Runs as a sidecar next to the engine, so it reaches the engine on 127.0.0.1.
 * The connector URL carries a long random secret in its path:
 *   POST https://<host>/mcp/<BACKLINK_MCP_HTTP_TOKEN>
 * Anyone with that URL can use these tools, so it is treated like a password:
 * never logged, compared in constant time, and rotated by changing the secret.
 *
 * Environment:
 *   BACKLINK_MCP_HTTP_TOKEN  required, at least 32 characters
 *   BACKLINK_MCP_HTTP_PORT   default 4100
 *   MARKETING_API_KEY, BACKLINK_ENGINE_URL, BACKLINK_MCP_ACTOR  as for backlinks-mcp.mjs
 */
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { handle } from "./backlinks-mcp.mjs";

const TOKEN = (process.env.BACKLINK_MCP_HTTP_TOKEN || "").trim();
const PORT = Number(process.env.BACKLINK_MCP_HTTP_PORT) || 4100;
const MAX_BODY = 1_000_000;
const digest = (v) => createHash("sha256").update(v).digest();
const TOKEN_DIGEST = digest(TOKEN);

if (TOKEN.length < 32) {
  console.error("[backlinks-mcp-http] BACKLINK_MCP_HTTP_TOKEN must be set (32+ characters). Not starting.");
  process.exit(1);
}

const authorised = (url) => {
  const m = /^\/mcp\/([^/?#]+)\/?$/.exec(url.pathname);
  return Boolean(m) && timingSafeEqual(digest(decodeURIComponent(m[1])), TOKEN_DIGEST);
};

function send(res, status, body, headers = {}) {
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || "/", "http://localhost"); } catch { return send(res, 400, { error: "bad request" }); }
  if (url.pathname === "/healthz") return send(res, 200, { ok: true });
  // Unknown paths and wrong secrets look the same: no hint that the path exists.
  if (!authorised(url)) return send(res, 404, { error: "not found" });

  if (req.method === "GET" || req.method === "DELETE") return send(res, 405, { error: "method not allowed" }, { allow: "POST" });
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { allow: "POST" });

  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return send(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
    chunks.push(c);
  }
  let msg;
  try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }

  const batch = Array.isArray(msg) ? msg : [msg];
  const started = Date.now();
  const out = (await Promise.all(batch.map((m) => handle(m).catch(() => ({ jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32603, message: "Internal error" } }))))).filter(Boolean);
  const names = batch.map((m) => (m?.method === "tools/call" ? `tools/call:${m?.params?.name}` : m?.method)).join(",");
  console.log(`[backlinks-mcp-http] ${names} ${Date.now() - started}ms`);
  if (!out.length) { res.writeHead(202, { "cache-control": "no-store" }); return res.end(); }
  return send(res, 200, Array.isArray(msg) ? out : out[0]);
});
server.requestTimeout = 0; // browser tools can run for minutes
server.headersTimeout = 30_000;
server.listen(PORT, "0.0.0.0", () => console.log(`[backlinks-mcp-http] listening on ${PORT}`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
