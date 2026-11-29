import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultVaultDir, getKnownHostSkillDirs } from "../constants.js";
import { AbsorbManifest, ScanReport, SkillEntry, VaultCatalog } from "../types.js";
import { compileSkillDirectory, electClusterPrimaries } from "./compiler.js";
import { sha256Text } from "../utils/markdown.js";

/**
 * Discovers all directories containing a SKILL.md (supports flat skills/<name>/SKILL.md
 * and nested plugin layouts like plugins/<pkg>/skills/<name>/SKILL.md).
 */
export async function discoverSkillFolders(rootDirs: string[]): Promise<string[]> {
  const found = new Set<string>();
  const visitedLinks = new Set<string>();

  /**
   * Directories can be symbolic links (a very common way to share one skill folder
   * between several hosts). On Windows a directory junction/symlink reports
   * `isDirectory() === false` and `isSymbolicLink() === true`, so checking only
   * `isDirectory()` silently hides those skills. Stat the link target instead.
   */
  async function isDirectoryLike(dir: string, dirent: { isDirectory(): boolean; isSymbolicLink(): boolean }): Promise<boolean> {
    if (dirent.isDirectory()) return true;
    if (!dirent.isSymbolicLink()) return false;
    try {
      const st = await fs.stat(dir);
      return st.isDirectory();
    } catch {
      return false;
    }
  }

  async function walk(dir: string, depth: number) {
    if (depth > 4) return;
    // Guard against symlink cycles (A -> B -> A) while still allowing one hop.
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (visitedLinks.has(realDir)) return;
    visitedLinks.add(realDir);

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasSkillMd = entries.some((e) => (e.isFile() || e.isSymbolicLink()) && e.name === "SKILL.md");
    if (hasSkillMd) {
      // Record the link path (not the target) so `restore` writes back where the host expects it.
      found.add(path.resolve(dir));
      return; // Do not recurse into sub-assets of a skill folder
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
      const child = path.join(dir, entry.name);
      if (!(await isDirectoryLike(child, entry))) continue;
      await walk(child, depth + 1);
    }
  }

  for (const root of rootDirs) {
    await walk(path.resolve(root), 0);
  }

  return Array.from(found).sort();
}

export async function resolveTargetScanDirs(explicitDirs: string[]): Promise<string[]> {
  if (explicitDirs.length > 0) {
    return explicitDirs.map((d) => path.resolve(d));
  }
  const existing: string[] = [];
  for (const item of getKnownHostSkillDirs()) {
    try {
      const st = await fs.stat(item.dir);
      if (st.isDirectory()) existing.push(item.dir);
    } catch {
      // ignore missing host dir
    }
  }
  return existing;
}

/**
 * Read-only scan: audits token bloat and duplicate clusters without touching any files.
 */
export async function scanSkillDirectories(inputDirs: string[]): Promise<ScanReport> {
  const dirs = await resolveTargetScanDirs(inputDirs);
  const skillFolders = await discoverSkillFolders(dirs);
  const usedIds = new Set<string>();
  const entries: SkillEntry[] = [];

  for (const folder of skillFolders) {
    const entry = await compileSkillDirectory(folder, folder, usedIds);
    if (entry) entries.push(entry);
  }

  electClusterPrimaries(entries);

  const totalCatalogTokens = entries.reduce((sum, e) => sum + e.catalogTokens, 0);
  const totalBodyTokens = entries.reduce((sum, e) => sum + e.bodyTokens, 0);

  const clusterMap = new Map<string, SkillEntry[]>();
  for (const e of entries) {
    const list = clusterMap.get(e.cluster) ?? [];
    list.push(e);
    clusterMap.set(e.cluster, list);
  }

  const clusters = Array.from(clusterMap.entries())
    .map(([cluster, list]) => {
      const primary = list.find((x) => x.isPrimary) ?? list[0];
      return {
        cluster,
        label: primary.clusterLabel,
        count: list.length,
        primaryId: primary.id,
        members: list.map((x) => x.id)
      };
    })
    .sort((a, b) => b.count - a.count);

  return {
    scannedDirs: dirs,
    totalSkills: entries.length,
    totalCatalogTokens,
    totalBodyTokens,
    clusters,
    entries
  };
}

function getCatalogPath(vaultDir: string): string {
  return path.join(vaultDir, "catalog.json");
}

/**
 * True only when `child` really lives under `parent`. Uses `path.relative` rather than
 * `String.prototype.startsWith` so sibling directories sharing a name prefix
 * (`vault-backup`) are not mistaken for the vault itself.
 */
export function isInsideVault(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function getManifestPath(vaultDir: string): string {
  return path.join(vaultDir, "manifest.json");
}

export async function loadCatalog(vaultDir = getDefaultVaultDir()): Promise<VaultCatalog | null> {
  try {
    const raw = await fs.readFile(getCatalogPath(vaultDir), "utf8");
    return JSON.parse(raw) as VaultCatalog;
  } catch {
    return null;
  }
}

export async function saveCatalog(vaultDir: string, entries: SkillEntry[]): Promise<VaultCatalog> {
  await fs.mkdir(vaultDir, { recursive: true });
  electClusterPrimaries(entries);
  const catalog: VaultCatalog = {
    version: 1,
    updatedAt: new Date().toISOString(),
    totalCatalogTokens: entries.reduce((s, e) => s + e.catalogTokens, 0),
    totalBodyTokens: entries.reduce((s, e) => s + e.bodyTokens, 0),
    skills: entries
  };
  await fs.writeFile(getCatalogPath(vaultDir), JSON.stringify(catalog, null, 2), "utf8");
  return catalog;
}

async function loadManifest(vaultDir: string): Promise<AbsorbManifest> {
  try {
    const raw = await fs.readFile(getManifestPath(vaultDir), "utf8");
    return JSON.parse(raw) as AbsorbManifest;
  } catch {
    return { version: 1, records: [] };
  }
}

async function saveManifest(vaultDir: string, manifest: AbsorbManifest): Promise<void> {
  await fs.mkdir(vaultDir, { recursive: true });
  await fs.writeFile(getManifestPath(vaultDir), JSON.stringify(manifest, null, 2), "utf8");
}

/**
 * Copies skills safely into Vault (`<vaultDir>/skills/<id>`) and builds `catalog.json`.
 * Original host folders remain untouched.
 */
export async function importSkillsToVault(
  inputDirs: string[],
  vaultDir = getDefaultVaultDir()
): Promise<VaultCatalog> {
  const dirs = await resolveTargetScanDirs(inputDirs);
  const skillFolders = await discoverSkillFolders(dirs);
  const skillsRoot = path.join(vaultDir, "skills");
  await fs.mkdir(skillsRoot, { recursive: true });

  const existingCatalog = await loadCatalog(vaultDir);
  const pinnedSet = new Set(existingCatalog?.skills.filter((s) => s.pinned).map((s) => s.id) ?? []);

  const usedIds = new Set<string>();
  const entries: SkillEntry[] = [];

  for (const srcFolder of skillFolders) {
    const preview = await compileSkillDirectory(srcFolder, undefined, usedIds);
    if (!preview) continue;

    const destFolder = path.join(skillsRoot, preview.id);
    await fs.rm(destFolder, { recursive: true, force: true });
    await fs.cp(srcFolder, destFolder, { recursive: true });

    const finalEntry = await compileSkillDirectory(destFolder, path.join("skills", preview.id));
    if (finalEntry) {
      finalEntry.id = preview.id;
      finalEntry.sourceDir = srcFolder;
      finalEntry.pinned = pinnedSet.has(preview.id);
      entries.push(finalEntry);
    }
  }

  return saveCatalog(vaultDir, entries);
}

/**
 * Absorbs (moves) skills from host directories into Vault so the host no longer pays per-turn
 * catalog token overhead, recording exact original locations in `manifest.json` for 1-click `restore`.
 */
export async function absorbSkillsToVault(
  inputDirs: string[],
  vaultDir = getDefaultVaultDir(),
  options: { dryRun?: boolean } = {}
): Promise<{ absorbedCount: number; savedCatalogTokens: number; dryRun: boolean }> {
  const dirs = await resolveTargetScanDirs(inputDirs);
  const skillFolders = await discoverSkillFolders(dirs);
  const skillsRoot = path.join(vaultDir, "skills");

  const existingCatalog = await loadCatalog(vaultDir);
  const currentEntries = new Map<string, SkillEntry>(
    (existingCatalog?.skills ?? []).map((s) => [s.id, s])
  );
  const usedIds = new Set<string>(currentEntries.keys());
  const manifest = await loadManifest(vaultDir);

  let absorbedCount = 0;
  let savedCatalogTokens = 0;

  for (const srcFolder of skillFolders) {
    // Skip folders already inside the vault. A plain string prefix check is wrong here:
    // `C:\a\.skill-router-backup\x` starts with `C:\a\.skill-router` yet lives outside it.
    if (isInsideVault(srcFolder, vaultDir)) continue;

    const preview = await compileSkillDirectory(srcFolder, undefined, usedIds);
    if (!preview) continue;

    absorbedCount++;
    savedCatalogTokens += preview.catalogTokens;

    if (options.dryRun) continue;

    await fs.mkdir(skillsRoot, { recursive: true });
    const destFolder = path.join(skillsRoot, preview.id);
    await fs.rm(destFolder, { recursive: true, force: true });
    await fs.cp(srcFolder, destFolder, { recursive: true });
    await fs.rm(srcFolder, { recursive: true, force: true });

    const compiled = await compileSkillDirectory(destFolder, path.join("skills", preview.id));
    if (compiled) {
      compiled.id = preview.id;
      compiled.sourceDir = srcFolder;
      currentEntries.set(compiled.id, compiled);
    }

    manifest.records = manifest.records.filter((r) => r.id !== preview.id);
    manifest.records.push({
      id: preview.id,
      originalPath: srcFolder,
      vaultPath: path.join("skills", preview.id),
      absorbedAt: new Date().toISOString(),
      sha256: preview.sha256
    });
  }

  if (!options.dryRun && absorbedCount > 0) {
    await saveManifest(vaultDir, manifest);
    await saveCatalog(vaultDir, Array.from(currentEntries.values()));
  }

  return { absorbedCount, savedCatalogTokens, dryRun: Boolean(options.dryRun) };
}

/**
 * Restores previously absorbed skills back to their original host folders and removes
 * the Vault-side copies, leaving the machine exactly as it was before `absorb`.
 *
 * Without the cleanup the "restore" was only half a rollback: the host got its folder
 * back, but the vault kept a 20-30 MB shadow copy and `catalog.json` kept routing to it.
 */
export async function restoreSkillsFromVault(
  vaultDir = getDefaultVaultDir(),
  options: { skillId?: string; dryRun?: boolean } = {}
): Promise<{ restoredCount: number; restoredPaths: string[]; dryRun: boolean; removedVaultCopies: number }> {
  const manifest = await loadManifest(vaultDir);
  const targets = options.skillId
    ? manifest.records.filter((r) => r.id === options.skillId)
    : manifest.records;

  const restoredPaths: string[] = [];
  const restoredIds = new Set<string>();
  let removedVaultCopies = 0;

  for (const rec of targets) {
    const vaultSkillDir = path.join(vaultDir, rec.vaultPath);
    try {
      await fs.stat(vaultSkillDir);
    } catch {
      continue; // vault copy already gone; nothing to restore
    }
    restoredPaths.push(rec.originalPath);
    restoredIds.add(rec.id);
    if (options.dryRun) continue;

    await fs.mkdir(path.dirname(rec.originalPath), { recursive: true });
    await fs.cp(vaultSkillDir, rec.originalPath, { recursive: true });

    // Verify the copy landed with the same SKILL.md fingerprint before deleting the original.
    if (rec.sha256) {
      try {
        const written = await fs.readFile(path.join(rec.originalPath, "SKILL.md"), "utf8");
        if (sha256Text(written) !== rec.sha256) {
          throw new Error(`checksum mismatch after restore for "${rec.id}" — vault copy kept for safety`);
        }
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
      }
    }

    await fs.rm(vaultSkillDir, { recursive: true, force: true });
    removedVaultCopies++;
  }

  if (!options.dryRun && restoredPaths.length > 0) {
    manifest.records = manifest.records.filter((r) => !restoredIds.has(r.id));
    await saveManifest(vaultDir, manifest);

    // Drop the restored skills from the catalog so routing cannot point at a deleted folder.
    const catalog = await loadCatalog(vaultDir);
    if (catalog) {
      await saveCatalog(
        vaultDir,
        catalog.skills.filter((s) => !restoredIds.has(s.id))
      );
    }
  }

  return {
    restoredCount: restoredPaths.length,
    restoredPaths,
    dryRun: Boolean(options.dryRun),
    removedVaultCopies
  };
}

/**
 * Pins a specific skill as the Primary winner for its duplicate cluster.
 */
export async function pinSkillInVault(
  skillId: string,
  vaultDir = getDefaultVaultDir()
): Promise<SkillEntry> {
  const catalog = await loadCatalog(vaultDir);
  if (!catalog) {
    throw new Error(`No catalog found in ${vaultDir}. Run "skill-router import" first.`);
  }
  const target = catalog.skills.find((s) => s.id === skillId || s.name === skillId);
  if (!target) {
    throw new Error(`Skill "${skillId}" not found in vault.`);
  }
  for (const s of catalog.skills) {
    if (s.cluster === target.cluster && target.cluster !== "general") {
      s.pinned = s.id === target.id;
    } else if (s.id === target.id) {
      s.pinned = true;
    }
  }
  await saveCatalog(vaultDir, catalog.skills);
  return catalog.skills.find((s) => s.id === target.id)!;
}
