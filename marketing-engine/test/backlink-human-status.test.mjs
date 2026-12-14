import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { deriveHumanStatus } = require("../dist/services/backlinks/human-loop.js");
const base = { blocked: null, published: false, browserOpen: false, liveStatus: null, liveError: null, liveId: 0, testId: 0, firstLiveApproved: false, session: null, signedIn: false, needsHuman: false, noLogin: false };
const st = (o) => deriveHumanStatus({ ...base, ...o })?.status ?? null;
test("human status comes only from checked facts", () => {
  assert.equal(st({}), null);
  assert.equal(st({ needsHuman: true }), "NEEDS_HUMAN");
  // An open browser is never "verified".
  assert.equal(st({ needsHuman: true, browserOpen: true }), "BROWSER_OPEN");
  assert.equal(st({ session: "active" }), "HUMAN_VERIFIED");
  assert.equal(st({ session: "active", signedIn: true }), "SESSION_SAVED");
  assert.equal(st({ session: "expired", needsHuman: true }), "NEEDS_HUMAN");
  assert.equal(st({ session: "active", signedIn: true, testId: 5 }), "AWAITING_APPROVAL");
  assert.equal(st({ testId: 5, firstLiveApproved: true }), "TEST_FILLED");
  assert.equal(st({ testId: 5, liveId: 9, liveStatus: "SUBMITTED_PENDING_REVIEW" }), "AWAITING_APPROVAL");
  assert.equal(st({ testId: 5, liveId: 9, liveStatus: "FAILED", liveError: "stopped at code" }), "FAILED");
  // A newer test fill after a failed live post moves the site on again.
  assert.equal(st({ testId: 12, liveId: 9, liveStatus: "FAILED" }), "AWAITING_APPROVAL");
  assert.equal(st({ published: true, browserOpen: true }), "PUBLISHED");
  assert.equal(st({ blocked: "SMS only", published: true }), "BLOCKED");
});
