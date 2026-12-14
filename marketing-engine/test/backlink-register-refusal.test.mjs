import test from "node:test";
import assert from "node:assert/strict";
import { EXISTING_ACCOUNT } from "../dist/services/backlinks/register.js";

test("an 'already registered' message means the account exists (never register twice)", () => {
  for (const t of ["This email is already registered.", "User already exists", "An account exists with this email", "Email is taken"]) {
    assert.equal(EXISTING_ACCOUNT.test(t), true, t);
  }
});

test("other refusals mean no account was made", () => {
  for (const t of ["Password must be at least 10 characters", "Exceeded daily email limit for the operation or the account", "Invalid email address"]) {
    assert.equal(EXISTING_ACCOUNT.test(t), false, t);
  }
});
