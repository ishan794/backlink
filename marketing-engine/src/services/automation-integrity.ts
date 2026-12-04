import fs from "fs";
import path from "path";
import { CONFIG } from "../config/env.js";

interface LedgerEntry {
  sequence: number;
  sealed_at: string;
  commit: string;
  tree_hash: string;
  file_count: number;
  previous_signature: string;
  signature: string;
}

interface IntegrityStatus {
  verified: boolean;
  action: string;
  sequence: number;
  commit: string;
  tree_hash: string;
  file_count: number;
  sealed_at: string;
  verified_at: string;
}

const safeHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
const safeCommit = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);

export class AutomationIntegrity {
  static status() {
    const ledgerFile = path.join(CONFIG.AUTOMATION_INTEGRITY_DIR, "ledger.jsonl");
    const statusFile = path.join(CONFIG.AUTOMATION_INTEGRITY_DIR, "status.json");
    if (!fs.existsSync(ledgerFile) || !fs.existsSync(statusFile)) {
      return { configured: false, verified: false, reason: "No signed production deployment has been recorded.", latest: null, chain: [] };
    }

    const entries = fs.readFileSync(ledgerFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as LedgerEntry);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8")) as IntegrityStatus;
    let previous = "GENESIS";
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.sequence !== index + 1 || entry.previous_signature !== previous || !safeHash(entry.signature)
        || !safeHash(entry.tree_hash) || !safeCommit(entry.commit)) {
        return { configured: true, verified: false, reason: `Integrity chain structure is invalid at entry ${index + 1}.`, latest: null, chain: [] };
      }
      previous = entry.signature;
    }
    const latest = entries.at(-1);
    const verified = Boolean(latest && status.verified && status.sequence === latest.sequence
      && status.commit === latest.commit && status.tree_hash === latest.tree_hash);
    return {
      configured: true,
      verified,
      reason: verified ? null : "The latest ledger entry has no matching deployment verification.",
      latest: latest ? {
        sequence: latest.sequence, commit: latest.commit, tree_hash: latest.tree_hash,
        file_count: latest.file_count, sealed_at: latest.sealed_at, verified_at: status.verified_at,
      } : null,
      chain: entries.slice(-20).reverse().map((entry) => ({
        sequence: entry.sequence, commit: entry.commit, tree_hash: entry.tree_hash,
        file_count: entry.file_count, sealed_at: entry.sealed_at,
      })),
    };
  }
}
