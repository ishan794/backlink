import { logActivity } from "./common.js";

/**
 * Claude custom connector: the remote MCP sidecar (mcp/backlinks-mcp-http.mjs) in this pod.
 * Its URL carries a secret, so the admin panel gets a masked URL by default and the
 * full URL only on an explicit reveal, which is written to the activity log.
 */
const base = () => (process.env.BACKLINK_MCP_PUBLIC_BASE || "").trim().replace(/\/+$/, "");
const token = () => (process.env.BACKLINK_MCP_HTTP_TOKEN || "").trim();
const port = () => Number(process.env.BACKLINK_MCP_HTTP_PORT) || 4100;

export async function connectorStatus() {
  const configured = Boolean(base() && token().length >= 32);
  let running = false;
  try { running = (await fetch(`http://127.0.0.1:${port()}/healthz`, { signal: AbortSignal.timeout(2000) })).ok; } catch { running = false; }
  return {
    configured,
    running,
    host: base() ? new URL(base()).host : null,
    url_masked: configured ? `${base()}/${token().slice(0, 4)}${"•".repeat(12)}` : null,
    transport: "Streamable HTTP (MCP)",
  };
}

export async function connectorReveal(actor: string) {
  const status = await connectorStatus();
  if (!status.configured) return { ...status, url: null };
  await logActivity("connector", 0, "connector_url_revealed", actor, {});
  return { ...status, url: `${base()}/${token()}` };
}
