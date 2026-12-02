import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { idleModel } from "../dist-candidate/index/idle-model.js";

test("semantic queries share a model and unload it after the final query goes idle", async () => {
  let loads = 0;
  let disposals = 0;
  const use = idleModel(async () => {
    const tag = ++loads;
    await delay(5);
    return { tag, dispose: async () => { disposals++; } };
  }, 15);
  const [one, two] = await Promise.all([use(model => Promise.resolve(model.tag)), use(async model => {
    await delay(30);
    assert.equal(disposals, 0);
    return model.tag;
  })]);
  assert.deepEqual([one, two], [1, 1]);
  await delay(45);
  assert.equal(disposals, 1);
  assert.equal(await use(async model => model.tag), 2);
});
