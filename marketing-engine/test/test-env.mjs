import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
Object.assign(process.env, {
  NODE_ENV: "test",
  BACKLINK_DISCOVERY_ENABLED: "false",
  BACKLINK_AUTONOMY_TIMER: "off",
  BACKLINK_MODE: "test",
  AI_PROVIDER: "fallback",
  MARKETING_API_KEY: "test-local-only",
  DATABASE_PATH: path.join(os.tmpdir(), "tenderhub-" + randomUUID() + ".db"),
});
