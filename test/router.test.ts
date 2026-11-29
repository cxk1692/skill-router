import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HybridSkillRouter } from "../src/services/router.js";
import {
  absorbSkillsToVault,
  discoverSkillFolders,
  importSkillsToVault,
  isInsideVault,
  pinSkillInVault,
  restoreSkillsFromVault
} from "../src/services/vault.js";
import { resolveSafeAssetPath } from "../src/utils/markdown.js";

/** Portable scratch dir: works on Windows, macOS and Linux in CI. */
const TEST_ROOT = path.join(os.tmpdir(), `skill-router-test-${process.pid}-${Date.now()}`);

async function createMockSkill(root: string, folder: string, frontmatter: string, body: string, hasScript = false) {
  const dir = path.join(root, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`, "utf8");
  if (hasScript) {
    await fs.mkdir(path.join(dir, "scripts"), { recursive: true });
    await fs.writeFile(path.join(dir, "scripts", "build.py"), "print('ok')", "utf8");
  }
}

test("bilingual routing, cluster folding, chitchat bypass", async (t) => {
  t.after(() => fs.rm(TEST_ROOT, { recursive: true, force: true }));
  const srcDir = path.join(TEST_ROOT, "host-skills");
  const vaultDir = path.join(TEST_ROOT, "vault");

  await createMockSkill(
    srcDir,
    "pptx",
    `name: pptx\ndescription: Create and edit PowerPoint slide decks and presentations (.pptx) with layout validation.`,
    `# PPTX Guide\n## Creating Slides\nUse PptxGenJS.`,
    true
  );
  await createMockSkill(
    srcDir,
    "basic-slides",
    `name: basic-slides\ndescription: Simple presentation slide deck prompt helper.`,
    `# Basic Slides\nJust write markdown.`
  );
  await createMockSkill(
    srcDir,
    "invoice-ocr",
    `name: invoice-ocr\ndescription: Extract structured text and tables from scanned receipts and images via OCR.`,
    `# OCR Skill`
  );
  await createMockSkill(
    srcDir,
    "remotion-video",
    `name: remotion-video\ndescription: Build programmatic motion graphics videos and animated captions with Remotion.`,
    `# Remotion Guide`,
    true
  );

  const catalog = await importSkillsToVault([srcDir], vaultDir);
  assert.equal(catalog.skills.length, 4);

  assert.equal(catalog.skills.find((s) => s.id === "pptx")?.isPrimary, true);
  assert.equal(catalog.skills.find((s) => s.id === "basic-slides")?.isPrimary, false);

  const router = new HybridSkillRouter(catalog);

  const chat = await router.route("你好！");
  assert.equal(chat.status, "chitchat_bypassed");
  assert.equal(chat.matches.length, 0);

  const ppt = await router.route("帮我做一份季度汇报PPT幻灯片");
  assert.equal(ppt.status, "matched");
  assert.equal(ppt.matches[0].skill.id, "pptx");
  assert.deepEqual(ppt.matches[0].suppressedAlternates, ["basic-slides"]);

  const named = await router.route("用 basic-slides 帮我写个演示稿");
  assert.equal(named.matches[0].skill.id, "basic-slides");

  await pinSkillInVault("basic-slides", vaultDir);
  const pinnedCatalog = await importSkillsToVault([srcDir], vaultDir);
  const pinnedRouter = new HybridSkillRouter(pinnedCatalog);
  assert.equal((await pinnedRouter.route("做一个路演课件")).matches[0].skill.id, "basic-slides");
});

test("absorb then restore round-trips losslessly and leaves no vault residue", async (t) => {
  t.after(() => fs.rm(TEST_ROOT, { recursive: true, force: true }));
  const srcDir = path.join(TEST_ROOT, "absorb-src");
  const vaultDir = path.join(TEST_ROOT, "absorb-vault");
  await createMockSkill(srcDir, "pptx", "name: pptx\ndescription: PowerPoint decks.", "# A", true);
  await createMockSkill(srcDir, "xlsx", "name: xlsx\ndescription: Excel spreadsheets.", "# B");

  const absorbed = await absorbSkillsToVault([srcDir], vaultDir);
  assert.equal(absorbed.absorbedCount, 2);
  assert.equal((await fs.readdir(srcDir)).length, 0, "host dir must be emptied by absorb");

  const restored = await restoreSkillsFromVault(vaultDir);
  assert.equal(restored.restoredCount, 2);
  assert.equal(restored.removedVaultCopies, 2, "vault copies must be removed");
  assert.equal((await fs.readdir(srcDir)).length, 2, "host skills restored");
  await assert.rejects(() => fs.readdir(path.join(vaultDir, "skills", "pptx")), "vault copy should be gone");

  const catalog = JSON.parse(await fs.readFile(path.join(vaultDir, "catalog.json"), "utf8"));
  assert.equal(catalog.skills.length, 0, "restored skills must leave the catalog");
});

test("vault membership uses path segments, not string prefixes", () => {
  assert.equal(isInsideVault(path.join("/a", ".skill-router", "x"), path.join("/a", ".skill-router")), true);
  assert.equal(isInsideVault(path.join("/a", ".skill-router-backup", "x"), path.join("/a", ".skill-router")), false);
  // a sibling vault must still be able to absorb the same host source
});

test("absorb works into a sibling vault whose name shares a prefix", async (t) => {
  t.after(() => fs.rm(TEST_ROOT, { recursive: true, force: true }));
  const srcDir = path.join(TEST_ROOT, "sibling-src");
  await createMockSkill(srcDir, "pptx", "name: pptx\ndescription: PowerPoint decks.", "# A");

  const first = await absorbSkillsToVault([srcDir], path.join(TEST_ROOT, "vault"));
  assert.equal(first.absorbedCount, 1);

  await createMockSkill(srcDir, "pptx", "name: pptx\ndescription: PowerPoint decks.", "# A");
  const second = await absorbSkillsToVault([srcDir], path.join(TEST_ROOT, "vault2"));
  assert.equal(second.absorbedCount, 1, "sibling vault must not be mistaken for the first");
});

test("symlinked skill folders are discovered", async (t) => {
  const root = path.join(TEST_ROOT, "symlink-root");
  const real = path.join(TEST_ROOT, "real-skill");
  await fs.mkdir(real, { recursive: true });
  await fs.writeFile(path.join(real, "SKILL.md"), "---\nname: real\ndescription: Real skill storage.\n---\n\n# R\n", "utf8");
  await fs.mkdir(root, { recursive: true });

  const link = path.join(root, "linked-skill");
  try {
    await fs.symlink(real, link, "junction");
    await fs.symlink(real, path.join(root, "linked-skill2"), "junction");
  } catch {
    t.skip("symlinks unavailable in this environment");
    await fs.rm(TEST_ROOT, { recursive: true, force: true });
    return;
  }
  t.after(() => fs.rm(TEST_ROOT, { recursive: true, force: true }));

  const found = await discoverSkillFolders([root]);
  const names = found.map((f) => path.basename(f));
  assert.ok(names.includes("linked-skill"), `expected symlinked skill to be found, got ${names.join(",")}`);
});

test("path traversal protection", () => {
  assert.throws(() => resolveSafeAssetPath(path.join(TEST_ROOT, "vault"), "../../Windows/System32/cmd.exe"));
});
