import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

// Only a configured development checkout starts the supervisor. Container
// entry points and the supervisor itself continue to use dist/index.js.
async function start() {
  const env = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
  const agent = process.env.BACKLINK_AGENT_MONITOR ?? env.BACKLINK_AGENT_MONITOR;
  if (!agent || agent === "off") {
    await import("./index.js");
    return;
  }
  const watcher = pathToFileURL(resolve(__dirname, "../../scripts/watch-backlinks.mjs")).href;
  const { launch } = await import(watcher);
  await launch(["--start-local", "--agent", agent, ...process.argv.slice(2)]);
}

start().catch(() => {
  console.error("Could not start the configured engine. Check the build and local monitoring setup.");
  process.exitCode = 1;
});
