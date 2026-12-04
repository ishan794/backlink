import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { CONFIG } = require("../dist/config/env.js");
const { AutomationIntegrity } = require("../dist/services/automation-integrity.js");

test("integrity panel reports authentic empty, verified, and broken-chain states", () => {
  const original = CONFIG.AUTOMATION_INTEGRITY_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tenderhub-integrity-panel-"));
  try {
    CONFIG.AUTOMATION_INTEGRITY_DIR = dir;
    assert.deepEqual(AutomationIntegrity.status(), {
      configured: false, verified: false, reason: "No signed production deployment has been recorded.", latest: null, chain: [],
    });
    const signature = "a".repeat(64);
    const entry = { sequence: 1, sealed_at: "2026-10-10T10:00:00+00:00", commit: "b".repeat(40), tree_hash: "c".repeat(64), file_count: 120, previous_signature: "GENESIS", signature };
    fs.writeFileSync(path.join(dir, "ledger.jsonl"), `${JSON.stringify(entry)}\n`);
    fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ verified: true, action: "verified", sequence: 1, commit: entry.commit, tree_hash: entry.tree_hash, file_count: 120, sealed_at: entry.sealed_at, verified_at: "2026-10-10T10:01:00+00:00" }));
    let result = AutomationIntegrity.status();
    assert.equal(result.verified, true); assert.equal(result.latest.sequence, 1); assert.equal(result.chain.length, 1);
    fs.writeFileSync(path.join(dir, "ledger.jsonl"), `${JSON.stringify({ ...entry, previous_signature: "tampered" })}\n`);
    result = AutomationIntegrity.status();
    assert.equal(result.verified, false); assert.match(result.reason, /invalid at entry 1/);
  } finally {
    CONFIG.AUTOMATION_INTEGRITY_DIR = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
