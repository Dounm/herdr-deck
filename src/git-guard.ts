import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DeckAgentItem } from "./types.ts";

export type ShipPlan =
  | { kind: "agent_commit_and_land" }
  | { kind: "direct_land_and_close" }
  | { kind: "close_and_prune" }
  | { kind: "blocked"; reason: string };

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function whichBinary(name: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("which", [name], { timeout: 1000, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const p = stdout.trim().split(/\r?\n/)[0]?.trim();
      resolve(p || null);
    });
  });
}

/**
 * Detect `git-guard` (or `gg`) executable on the local machine.
 * Returns null if not installed so all git-guard features stay cleanly disabled.
 */
export async function detectGitGuardBinary(): Promise<string | null> {
  const localBin = join(homedir(), ".local", "bin", "git-guard");
  if (isExecutable(localBin)) {
    return localBin;
  }
  const fromPath = await whichBinary("git-guard");
  if (fromPath) {
    return fromPath;
  }
  return whichBinary("gg");
}

export function isGitGuardEnabledForItem(
  item: Pick<DeckAgentItem, "machineId" | "cwd" | "gitInfo"> | null | undefined,
  ggBinary: string | null,
): boolean {
  if (!item || !ggBinary) return false;
  if (item.machineId) return false;
  if (!item.cwd) return false;
  return Boolean(item.gitInfo?.guard?.enabled);
}

export function classifyShipPlan(
  item: Pick<DeckAgentItem, "machineId" | "cwd" | "gitInfo" | "rawStatus" | "group">,
): ShipPlan {
  if (item.machineId) {
    return { kind: "blocked", reason: "远端机器暂不支持一键交付收尾" };
  }
  if (!item.cwd || !item.gitInfo) {
    return { kind: "blocked", reason: "当前会话不在 Git 仓库中" };
  }
  if (!item.gitInfo.guard?.enabled) {
    return { kind: "blocked", reason: "当前仓库未启用 git-guard" };
  }
  if (item.gitInfo.inProgressOp) {
    return {
      kind: "blocked",
      reason: `存在进行中的 ${item.gitInfo.inProgressOp} 操作，请先解决冲突`,
    };
  }
  if (item.rawStatus === "working" || item.rawStatus === "blocked") {
    return {
      kind: "blocked",
      reason: "请等待 Agent 完成当前回合或先处理审批",
    };
  }

  const baseBranch = item.gitInfo.baseBranch ?? item.gitInfo.guard?.protectBranch ?? null;
  if (!item.gitInfo.isWorktree && baseBranch && item.gitInfo.branch === baseBranch) {
    return {
      kind: "blocked",
      reason: `当前位于主干分支 ${baseBranch}，无需 land`,
    };
  }

  if (item.gitInfo.dirtyFiles > 0) {
    return { kind: "agent_commit_and_land" };
  }

  if ((item.gitInfo.baseAhead ?? 0) > 0) {
    return { kind: "direct_land_and_close" };
  }

  if (item.gitInfo.isWorktree && item.gitInfo.mergedToBase) {
    return { kind: "close_and_prune" };
  }

  return { kind: "blocked", reason: "当前分支没有待合入或可清理的变更" };
}

export function isReadyToAutoCloseAfterShip(
  item: Pick<DeckAgentItem, "rawStatus" | "gitInfo">,
): boolean {
  if (item.rawStatus === "working" || item.rawStatus === "blocked") {
    return false;
  }
  const git = item.gitInfo;
  if (!git) return false;
  return (
    git.dirtyFiles === 0 &&
    !git.inProgressOp &&
    (git.baseAhead ?? 0) === 0 &&
    Boolean(git.mergedToBase)
  );
}

export function buildAgentCommitAndLandPrompt(baseBranch?: string | null): string {
  const target = baseBranch ? `（合入 ${baseBranch}）` : "";
  return `请检查当前工作区改动，生成简洁准确的 commit message 并提交，然后执行 git-guard land${target} 完成变基合入与推送；若遇到 rebase 冲突，请原地解决并 git rebase --continue 后重新执行 git-guard land。`;
}

export type CheckpointCommitPlan =
  | { kind: "commit" }
  | { kind: "blocked"; reason: string };

export function classifyCheckpointCommit(
  item: Pick<DeckAgentItem, "machineId" | "cwd" | "gitInfo" | "rawStatus">,
): CheckpointCommitPlan {
  if (item.machineId) {
    return { kind: "blocked", reason: "远端机器暂不支持快捷提交" };
  }
  if (!item.cwd || !item.gitInfo) {
    return { kind: "blocked", reason: "当前会话不在 Git 仓库中" };
  }
  if (item.rawStatus === "working" || item.rawStatus === "blocked") {
    return { kind: "blocked", reason: "请等待 Agent 完成当前回合或先处理审批" };
  }
  const protectedBranch = item.gitInfo.guard?.enabled ? item.gitInfo.guard.protectBranch : null;
  if (!item.gitInfo.isWorktree && protectedBranch && item.gitInfo.branch === protectedBranch) {
    return {
      kind: "blocked",
      reason: `当前位于受保护分支 ${protectedBranch}，请勿直接提交`,
    };
  }
  if (item.gitInfo.dirtyFiles <= 0) {
    return { kind: "blocked", reason: "当前工作区干净，没有需要提交的改动" };
  }
  return { kind: "commit" };
}

export function buildAgentCheckpointCommitPrompt(): string {
  return "请检查当前工作区改动，生成简洁准确的 commit message 并执行一次本地 git commit。注意：本次仅做阶段性本地提交，不要执行 git-guard land、gg land 或 git push，保留当前分支和 worktree 以便继续后续开发。";
}

export interface GitGuardExecResult {
  ok: boolean;
  output: string;
  isConflict: boolean;
}

export function runGitGuardLand(binPath: string, cwd: string): Promise<GitGuardExecResult> {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ["land", "--path", cwd],
      { timeout: 90_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const output = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (!err) {
          resolve({ ok: true, output, isConflict: false });
          return;
        }
        const isConflict = /rebase failed|conflicted files|git rebase --continue/i.test(output);
        resolve({ ok: false, output: output || err.message, isConflict });
      },
    );
  });
}

export function runGitGuardRemoveWorktree(
  binPath: string,
  wtPath: string,
  mainRepoPath?: string | null,
): Promise<GitGuardExecResult> {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ["wt", "rm", wtPath, "--path", mainRepoPath || wtPath],
      { timeout: 30_000, maxBuffer: 512 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const output = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (!err) {
          resolve({ ok: true, output, isConflict: false });
          return;
        }
        resolve({ ok: false, output: output || err.message, isConflict: false });
      },
    );
  });
}
