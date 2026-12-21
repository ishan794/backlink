import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const require = createRequire(import.meta.url);

test(
  "growth dashboard authenticates and displays database counts in Chromium",
  { timeout: 60000 },
  async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "growth-browser-"));
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    const key = randomUUID(),
      origin = "http://127.0.0.1:" + port;
    const server = spawn(process.execPath, ["dist/index.js"], {
      stdio: "ignore",
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: "test",
        MARKETING_API_KEY: key,
        BACKLINK_AUTONOMY_TIMER: "off",
        BACKLINK_DISCOVERY_ENABLED: "false",
        BACKLINK_MODE: "test",
        DATABASE_PATH: path.join(temp, "data.db"),
        AI_PROVIDER: "fallback",
      },
    });
    let browser;
    try {
      for (let i = 0; i < 90; i++) {
        if ((await fetch(origin + "/health").catch(() => null))?.ok) break;
        await delay(150);
      }
      assert.equal(
        (await fetch(origin + "/api/v1/backlinks/growth")).status,
        403,
      );
      browser =
        await require("../dist/services/backlinks/browser.js").launchBrowser();
      const page = await browser.newPage();
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
          ? route.continue()
          : route.abort(),
      );
      await page.addInitScript(
        (key) => sessionStorage.setItem("backlink-api-key", key),
        key,
      );
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin + "/backlinks-admin");
      await page.waitForFunction(
        () => document.querySelector("#growth-status")?.textContent.length > 0,
        undefined,
        { timeout: 14000 },
      );
      assert.match(
        await page.locator("#growth-status").innerText(),
        /Autonomy off/,
      );
      assert.match(
        await page.locator("#growth-counts").innerText(),
        /Verified links\s*0/i,
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server.exitCode === null) {
        const done = once(server, "exit");
        server.kill();
        await done;
      }
      fs.rmSync(temp, { recursive: true, force: true });
    }
  },
);
