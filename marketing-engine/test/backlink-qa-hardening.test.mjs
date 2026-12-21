// Regression tests for the defects found in the December 2026 end-to-end QA
// round (QA-001 … QA-012): owner gate, website address validation, unknown
// routes, unknown publications and content kinds.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

test("QA hardening: owner gate, address validation and 404s over HTTP", { timeout: 90000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-hardening-"));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const key = randomUUID(), base = "http://127.0.0.1:" + port + "/api/v1/backlinks";
  const server = spawn(process.execPath, ["dist/index.js"], {
    stdio: "ignore",
    env: { ...process.env, PORT: String(port), NODE_ENV: "production", MARKETING_API_KEY: key, BACKLINK_AUTONOMY_TIMER: "off", BACKLINK_DISCOVERY_ENABLED: "false", BACKLINK_MODE: "test", DATABASE_PATH: path.join(temp, "data.db"), AI_PROVIDER: "fallback" },
  });
  const call = async (method, route, body, actor = "admin-panel") => {
    const res = await fetch(base + route, { method, headers: { "x-marketing-key": key, ...(actor ? { "x-marketing-actor": actor } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, type, json: /json/.test(type) ? await res.json() : null };
  };
  try {
    for (let i = 0; i < 120; i++) { if ((await fetch("http://127.0.0.1:" + port + "/health").catch(() => null))?.ok) break; await delay(150); }

    // Unknown API paths are a JSON 404, never the dashboard page.
    for (const [method, route] of [["GET", "/no-such-route"], ["POST", "/no-such-route"], ["GET", "/sites/1"]]) {
      const r = await call(method, route, method === "POST" ? { a: 1 } : undefined);
      assert.equal(r.status, 404, `${method} ${route}`); assert.match(r.type, /json/); assert.equal(r.json.success, false);
    }
    assert.equal((await call("GET", "/sheets/unknown/export.xlsx")).status, 404);
    assert.equal((await fetch(base + "/no-such-route")).status, 403, "the key gate still answers first");

    // Website addresses: a clear 400 for anything that is not a public http(s) site.
    for (const url of ["not a url", "ftp://files.example.com/", "javascript:alert(1)", "http://10.0.0.5/", "http://169.254.169.254/latest/", "http://intranet/", "https://user:pw@example.com/"]) {
      const r = await call("POST", "/sites", { name: "Bad address", url });
      assert.equal(r.status, 400, `create ${url} -> ${r.status} ${JSON.stringify(r.json)}`);
      assert.notEqual(r.json.error, "Backlink request failed.");
    }
    assert.equal((await call("POST", "/sites", { name: "   ", url: "https://blank-name.example.com" })).status, 400);
    const made = await call("POST", "/sites", { name: "L".repeat(500), url: "https://long-name.example.com/" });
    assert.equal(made.status, 200); assert.equal(made.json.data.name.length, 160);
    const id = made.json.data.id;
    assert.equal((await call("PUT", `/sites/${id}`, { url: "NOT_A_URL" })).status, 400);
    assert.equal((await call("PUT", `/sites/${id}`, { login_url: "http://192.168.1.1/login" })).status, 400);
    assert.equal((await call("PUT", `/sites/${id}`, { login_config: { url: "http://10.1.2.3/", fields: {} } })).status, 400);
    assert.equal((await call("PUT", `/sites/${id}`, { name: " " })).status, 400);
    const renamed = await call("PUT", `/sites/${id}`, { name: "N".repeat(400) });
    assert.equal(renamed.json.data.name.length, 160);
    // The domain follows the address, and cannot collide with another website.
    const other = await call("POST", "/sites", { name: "Other", url: "https://other-site.example.com/" });
    assert.equal(other.status, 200);
    const moved = await call("PUT", `/sites/${id}`, { url: "https://moved-site.example.com/submit" });
    assert.equal(moved.status, 200); assert.equal(moved.json.data.domain, "moved-site.example.com");
    assert.equal((await call("PUT", `/sites/${id}`, { url: "https://other-site.example.com/x" })).status, 409);

    // Content kind and unknown publications.
    assert.equal((await call("POST", `/sites/${id}/generate`, { kind: "nonsense" })).status, 400);
    assert.equal((await call("POST", "/publications/99999999/cancel", {})).status, 404);
    assert.equal((await call("POST", "/publications/99999999/retry", {})).status, 404);

    // Owner gate: a request with no name, or an assistant's name, never switches autonomy on.
    const confirm = { confirm: "ENABLE AUTONOMOUS PUBLISHING" };
    for (const actor of ["", "unknown", "codex-on-user-request", "claude-on-user-request", "tenderhub-mcp", "gpt-agent", "engine"]) {
      assert.equal((await call("POST", "/autonomy/authorize", confirm, actor)).status, 403, `authorize as "${actor}"`);
      assert.equal((await call("PUT", "/autonomy/settings", {}, actor)).status, 403, `settings as "${actor}"`);
      assert.equal((await call("POST", "/autonomy/resume", undefined, actor)).status, 403, `resume as "${actor}"`);
    }
    assert.equal((await call("GET", "/autonomy")).json.data.state.authorized, false);
    const owner = await call("POST", "/autonomy/authorize", confirm, "admin-panel");
    assert.equal(owner.status, 200); assert.equal(owner.json.data.authorized_by, "staff#admin-panel");
    // Stopping is never restricted: anyone with the key may pull the brake.
    assert.equal((await call("POST", "/autonomy/stop", { reason: "test" }, "")).status, 200);
  } finally {
    if (server.exitCode === null) { const done = once(server, "exit"); server.kill(); await done; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
