import assert from "node:assert/strict";
import test from "node:test";
import { nextSourceCheck, sourceDue } from "../dist-candidate/knowledge/source-schedule.js";

const now = Date.parse("2026-12-02T12:00:00Z");
const checkedAt = new Date(now).toISOString();
const success = { checkedAt, sourceKey: "schema" };

test("an interrupted source remains due while the completed batch stays fresh", () => {
  assert.equal(sourceDue(success, "schema", undefined, now + 100, false), false);
  assert.equal(sourceDue(undefined, "docs", undefined, now + 100, false), true);
  assert.equal(sourceDue(success, "schema", undefined, now + 6 * 60 * 60_000, false), true);
});

test("failures back off per source and manual refresh bypasses the timer", () => {
  const failed = { ...success, failures: 3, error: "network unavailable" };
  assert.equal(nextSourceCheck(failed), now + 4 * 60_000);
  assert.equal(sourceDue(failed, "schema", undefined, now + 60_000, false), false);
  assert.equal(sourceDue(failed, "schema", undefined, now + 60_000, true), true);
  assert.equal(nextSourceCheck({ ...failed, failures: 20 }), now + 30 * 60_000);
});

test("a changed configuration or engine hint makes only the relevant source due", () => {
  const engine = { checkedAt, sourceKey: "engine", engineHint: "a" };
  assert.equal(sourceDue(engine, "engine", "b", now + 100, false), true);
  assert.equal(sourceDue(engine, "engine", "a", now + 100, false), false);
  assert.equal(sourceDue(success, "different-schema", undefined, now + 100, false), true);
  assert.equal(sourceDue(success, "schema", undefined, now + 100, false), false);
});
