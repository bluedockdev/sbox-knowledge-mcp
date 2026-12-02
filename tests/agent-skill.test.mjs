import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { installAgentSkill } from "../scripts/install-agent-skill.mjs";

test("all agent skill links resolve to one managed checkout and preserve owned copies", async t => {
  const temporary = resolve(tmpdir());
  const profile = await mkdtemp(join(temporary, "sbox-skill-test-"));
  t.after(async () => {
    assert.ok(profile.startsWith(temporary + sep));
    await rm(profile, { recursive: true, force: true });
  });
  const owned = join(profile, ".claude", "skills", "sbox-knowledge");
  await mkdir(owned, { recursive: true });
  await writeFile(join(owned, "SKILL.md"), "Owner's skill");
  await assert.rejects(installAgentSkill(profile), /managed separately/);
  assert.equal(await readFile(join(owned, "SKILL.md"), "utf8"), "Owner's skill");

  const second = join(profile, "new-profile");
  const first = await installAgentSkill(second);
  assert.equal(first.length, 3);
  assert.deepEqual(await installAgentSkill(second), first);
  const expected = await realpath(resolve("skills/sbox-knowledge"));
  for (const path of first) assert.equal(await realpath(path), expected);
  assert.match(await readFile(join(expected, "SKILL.md"), "utf8"), /knowledge_status/);
});
