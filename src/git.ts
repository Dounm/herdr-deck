import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { GitGuardInfo, GitInProgressOp, GitRepoInfo } from "./types.ts";

const GIT_TIMEOUT_MS = 1200;
const GIT_CACHE_TTL_MS = 5000;

export interface GitCacheEntry {
  info: GitRepoInfo | null;
  fetchedAtMs: number;
}

function execGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((res) => {
    execFile(
      "git",
      ["--no-optional-locks", ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          res({ ok: false, stdout: "" });
          return;
        }
        res({ ok: true, stdout });
      },
    );
  });
}

/**
 * Parse `git status --porcelain=v2 --branch` stdout into structured GitRepoInfo.
 * Returns null if the output does not look like a valid porcelain v2 branch status.
 */
export function parseGitPorcelainV2(stdout: string): GitRepoInfo | null {
  let branch: string | null = null;
  let oid: string | null = null;
  let ahead = 0;
  let behind = 0;
  let dirtyFiles = 0;
  let sawHeader = false;

  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      sawHeader = true;
      const val = line.slice("# branch.oid ".length).trim();
      oid = val && val !== "(initial)" ? val : null;
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      sawHeader = true;
      const val = line.slice("# branch.head ".length).trim();
      if (val && val !== "(detached)") {
        branch = val;
      } else {
        branch = null;
      }
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)/.exec(line);
      if (match) {
        ahead = Number(match[1]) || 0;
        behind = Number(match[2]) || 0;
      }
      continue;
    }
    if (line.startsWith("# ")) {
      continue;
    }
    // Porcelain v2 file entry prefixes:
    // 1 = ordinary changed, 2 = renamed/copied, u = unmerged, ? = untracked
    const prefix = line[0];
    if (prefix === "1" || prefix === "2" || prefix === "u" || prefix === "?") {
      dirtyFiles += 1;
    }
  }

  if (!sawHeader) {
    return null;
  }

  const resolvedBranch = branch ?? (oid ? oid.slice(0, 7) : "HEAD");
  return {
    branch: resolvedBranch,
    dirtyFiles,
    ahead,
    behind,
    detached: branch === null,
  };
}

/**
 * Parse `git config --get-regexp ^guard\.` output into structured GitGuardInfo.
 * Returns null if no guard config entries exist.
 */
export function parseGitGuardConfig(stdout: string): GitGuardInfo | null {
  let sawAny = false;
  let enabled = false;
  let protectBranch: string | null = null;
  let syncBranch: string | null = null;
  let localOnly = false;
  let autoPushPattern: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const spaceIdx = line.search(/\s/);
    if (spaceIdx <= 0) continue;
    const key = line.slice(0, spaceIdx).toLowerCase();
    const val = line.slice(spaceIdx).trim();
    if (!key.startsWith("guard.")) continue;
    sawAny = true;
    switch (key) {
      case "guard.enabled":
        enabled = val.toLowerCase() === "true";
        break;
      case "guard.protectbranch":
        protectBranch = val || null;
        break;
      case "guard.syncbranch":
        syncBranch = val || null;
        break;
      case "guard.localonlybranches":
        localOnly = val.toLowerCase() === "true";
        break;
      case "guard.autopushpattern":
        autoPushPattern = val || null;
        break;
      default:
        break;
    }
  }

  if (!sawAny) return null;
  return {
    enabled,
    protectBranch,
    syncBranch,
    localOnly,
    autoPushPattern,
  };
}

export function parseLeftRightCount(stdout: string): { ahead: number; behind: number } | null {
  const parts = stdout.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const ahead = Number(parts[0]);
  const behind = Number(parts[1]);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
  return { ahead, behind };
}

export function detectInProgressOp(gitDir: string): GitInProgressOp | null {
  if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
    return "rebase";
  }
  if (existsSync(join(gitDir, "MERGE_HEAD"))) {
    return "merge";
  }
  if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) {
    return "cherry-pick";
  }
  if (existsSync(join(gitDir, "REVERT_HEAD"))) {
    return "revert";
  }
  if (existsSync(join(gitDir, "BISECT_LOG"))) {
    return "bisect";
  }
  return null;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

async function detectBaseBranch(cwd: string, remote = "origin"): Promise<string | null> {
  const sym = await execGit(cwd, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
  if (sym.ok) {
    const ref = sym.stdout.trim();
    const prefix = `${remote}/`;
    if (ref.startsWith(prefix)) {
      return ref.slice(prefix.length);
    }
  }
  for (const candidate of ["main", "master"]) {
    const local = await execGit(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.ok) return candidate;
    const rem = await execGit(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${candidate}`]);
    if (rem.ok) return candidate;
  }
  return null;
}

/**
 * Query git repository status for a given directory without acquiring optional locks.
 * Returns null if `cwd` is not inside a git work tree or if git fails/times out.
 */
export async function probeGitRepoInfo(cwd: string): Promise<GitRepoInfo | null> {
  const statusRes = await execGit(cwd, ["status", "--porcelain=v2", "--branch"]);
  if (!statusRes.ok) {
    return null;
  }
  const baseInfo = parseGitPorcelainV2(statusRes.stdout);
  if (!baseInfo) {
    return null;
  }

  const [revParseRes, guardRes] = await Promise.all([
    execGit(cwd, ["rev-parse", "--git-common-dir", "--show-toplevel", "--git-dir"]),
    execGit(cwd, ["config", "--get-regexp", "^guard\\."]),
  ]);

  let isWorktree = false;
  let mainRepoPath: string | null = null;
  let repoName: string | null = null;
  let inProgressOp: GitInProgressOp | null = null;

  if (revParseRes.ok) {
    const lines = revParseRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 3) {
      const rawCommon = lines[0]!;
      const rawTop = lines[1]!;
      const rawGitDir = lines[2]!;
      const commonDir = safeRealpath(isAbsolute(rawCommon) ? rawCommon : resolve(cwd, rawCommon));
      const topLevel = safeRealpath(isAbsolute(rawTop) ? rawTop : resolve(cwd, rawTop));
      const gitDir = safeRealpath(isAbsolute(rawGitDir) ? rawGitDir : resolve(cwd, rawGitDir));

      mainRepoPath = basename(commonDir) === ".git" ? dirname(commonDir) : topLevel;
      repoName = basename(mainRepoPath);
      isWorktree = topLevel !== mainRepoPath;
      inProgressOp = detectInProgressOp(gitDir);
    }
  }

  const guard = guardRes.ok ? parseGitGuardConfig(guardRes.stdout) : null;
  const baseBranch = guard?.syncBranch || guard?.protectBranch || (await detectBaseBranch(cwd));

  let baseAhead: number | undefined;
  let baseBehind: number | undefined;
  let mergedToBase: boolean | undefined;

  if (baseBranch && (isWorktree || (!baseInfo.detached && baseInfo.branch !== baseBranch))) {
    const localBaseRef = `refs/heads/${baseBranch}`;
    const [lrRes, ancLocalRes] = await Promise.all([
      execGit(cwd, ["rev-list", "--left-right", "--count", `HEAD...${localBaseRef}`]),
      execGit(cwd, ["merge-base", "--is-ancestor", "HEAD", localBaseRef]),
    ]);
    if (lrRes.ok) {
      const counts = parseLeftRightCount(lrRes.stdout);
      if (counts) {
        baseAhead = counts.ahead;
        baseBehind = counts.behind;
      }
    }
    if (ancLocalRes.ok) {
      mergedToBase = true;
    } else {
      const ancRemoteRes = await execGit(cwd, [
        "merge-base",
        "--is-ancestor",
        "HEAD",
        `refs/remotes/origin/${baseBranch}`,
      ]);
      mergedToBase = ancRemoteRes.ok;
    }
  }

  return {
    ...baseInfo,
    isWorktree,
    repoName,
    mainRepoPath,
    baseBranch,
    baseAhead,
    baseBehind,
    mergedToBase,
    inProgressOp,
    guard,
  };
}

/**
 * Resolve git info for a set of working directories with deduplication and TTL caching.
 * Returns a Map<cwd, GitRepoInfo | null> containing the latest known info for requested cwds,
 * plus a boolean indicating whether any cached value actually changed.
 */
export async function refreshGitInfoForCwds(
  cwds: Iterable<string>,
  cache: Map<string, GitCacheEntry>,
  options: { force?: boolean; nowMs?: number; ttlMs?: number; probe?: (cwd: string) => Promise<GitRepoInfo | null> } = {},
): Promise<{ changed: boolean }> {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? GIT_CACHE_TTL_MS;
  const probe = options.probe ?? probeGitRepoInfo;

  const uniqueCwds = new Set<string>();
  for (const raw of cwds) {
    const trimmed = raw.trim();
    if (trimmed) uniqueCwds.add(trimmed);
  }

  const toFetch: string[] = [];
  for (const cwd of uniqueCwds) {
    const cached = cache.get(cwd);
    if (options.force || !cached || nowMs - cached.fetchedAtMs >= ttlMs) {
      toFetch.push(cwd);
    }
  }

  if (toFetch.length === 0) {
    return { changed: false };
  }

  let changed = false;
  await Promise.all(
    toFetch.map(async (cwd) => {
      const prev = cache.get(cwd)?.info ?? null;
      const next = await probe(cwd);
      cache.set(cwd, { info: next, fetchedAtMs: nowMs });
      if (!gitInfoEqual(prev, next)) {
        changed = true;
      }
    }),
  );

  return { changed };
}

export function gitInfoEqual(a: GitRepoInfo | null | undefined, b: GitRepoInfo | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.branch === b.branch &&
    a.dirtyFiles === b.dirtyFiles &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    Boolean(a.detached) === Boolean(b.detached) &&
    Boolean(a.isWorktree) === Boolean(b.isWorktree) &&
    (a.repoName ?? null) === (b.repoName ?? null) &&
    (a.mainRepoPath ?? null) === (b.mainRepoPath ?? null) &&
    (a.baseBranch ?? null) === (b.baseBranch ?? null) &&
    (a.baseAhead ?? undefined) === (b.baseAhead ?? undefined) &&
    (a.baseBehind ?? undefined) === (b.baseBehind ?? undefined) &&
    Boolean(a.mergedToBase) === Boolean(b.mergedToBase) &&
    (a.inProgressOp ?? null) === (b.inProgressOp ?? null) &&
    Boolean(a.guard?.enabled) === Boolean(b.guard?.enabled) &&
    (a.guard?.protectBranch ?? null) === (b.guard?.protectBranch ?? null) &&
    (a.guard?.syncBranch ?? null) === (b.guard?.syncBranch ?? null) &&
    Boolean(a.guard?.localOnly) === Boolean(b.guard?.localOnly)
  );
}
