import assert from "node:assert/strict";
import test from "node:test";
import { smokeJobs } from "../dist-candidate/knowledge/smoke.js";

const steam = (path, branch, aliases = []) => ({ path, aliases, steam: { buildId: "123", branch } });

test("the smoke matrix detects unambiguous Steam release and staging installs", () => {
  const release = steam("/steam-a/engine", "public");
  const staging = steam("/steam-b/engine", "staging");
  assert.deepEqual(smokeJobs([release, staging], [], ["staging", "release"]), [
    { name: "staging", installation: staging }, { name: "release", installation: release },
  ]);
  assert.deepEqual(smokeJobs([release, staging], []).map(job => job.name), ["release", "staging"]);
});

test("explicit smoke aliases override detected names and ambiguous branches require a choice", () => {
  const staging = steam("/steam-a/engine", "staging");
  const second = steam("/steam-b/engine", "staging", ["qa"]);
  assert.match(smokeJobs([staging, second], ["qa"], ["staging"])[0].error, /Multiple Steam installations/);
  assert.equal(smokeJobs([staging, second], ["qa"], ["qa"])[0].installation, second);
  assert.match(smokeJobs([staging], ["staging"], ["staging"])[0].error, /configured engine path/);
  const override = steam("/explicit/engine", "public", ["staging"]);
  assert.equal(smokeJobs([staging, override], ["staging"], ["staging"])[0].installation, override);
});
