import { makeAgentTimerKey } from "./state.ts";
import {
  formatSwarmSummary,
  isAgyAgent,
  parseAgySpinnerFromScreen,
  parseAgySwarmFromScreen,
} from "./swarm.ts";
import type {
  AgentInfo,
  AgentStatus,
  AttentionGroup,
  DeckAgentItem,
  GitRepoInfo,
  PaneInfo,
  PaneProcessInfo,
  PersistedDeckState,
  SessionSnapshot,
  SleepReason,
  SwarmInfo,
  TabInfo,
  WorkspaceInfo,
} from "./types.ts";

export const DEFAULT_SLEEP_AFTER_HOURS = 24;

export function resolveSleepAfterMs(
  rawEnv: string | NodeJS.ProcessEnv | undefined = process.env.HERDR_DECK_SLEEP_AFTER_HOURS,
): number {
  const rawValue =
    typeof rawEnv === "object" && rawEnv !== null
      ? rawEnv.HERDR_DECK_SLEEP_AFTER_HOURS
      : rawEnv;
  const raw = rawValue?.trim();
  if (!raw) {
    return DEFAULT_SLEEP_AFTER_HOURS * 60 * 60 * 1000;
  }
  const hours = Number(raw);
  if (!Number.isFinite(hours)) {
    return DEFAULT_SLEEP_AFTER_HOURS * 60 * 60 * 1000;
  }
  if (hours <= 0) {
    return 0;
  }
  return Math.round(hours * 60 * 60 * 1000);
}

const GROUP_PRIORITY: Record<AttentionGroup, number> = {
  needs_you: 0,
  review: 1,
  working: 2,
  idle: 3,
  sleeping: 4,
};

export function classifyAttentionGroup(effectiveStatus: AgentStatus): AttentionGroup {
  switch (effectiveStatus) {
    case "blocked":
      return "needs_you";
    case "done":
      return "review";
    case "working":
      return "working";
    case "idle":
    case "unknown":
    default:
      return "idle";
  }
}

export function computeEffectiveStatus(
  agent: AgentInfo,
  state: PersistedDeckState,
  machineId?: string | null,
  swarm?: SwarmInfo | null,
  spinnerWorking?: boolean,
): AgentStatus {
  const raw = agent.agent_status;
  if (raw === "blocked") {
    return "blocked";
  }
  if ((swarm && swarm.workingCount > 0) || spinnerWorking) {
    return "working";
  }
  const timer = state.timers[makeAgentTimerKey(agent.pane_id, machineId)];
  if (raw !== "done") {
    if (raw !== "working" && swarm && timer?.swarmPendingReview === true) {
      return "done";
    }
    return raw;
  }
  if (!timer) {
    return "done";
  }
  if (
    typeof agent.completion_seq === "number" &&
    typeof timer.seenCompletionSeq === "number" &&
    timer.seenCompletionSeq >= agent.completion_seq
  ) {
    return swarm && timer.swarmPendingReview === true ? "done" : "idle";
  }
  if (
    agent.completion_seq == null &&
    typeof timer.seenRevision === "number" &&
    timer.seenRevision >= agent.revision
  ) {
    return swarm && timer.swarmPendingReview === true ? "done" : "idle";
  }
  return "done";
}

export function extractSwarmMapFromSnippets(
  snapshot: SessionSnapshot,
  snippetsByKey: ReadonlyMap<string, string>,
  machineId?: string | null,
): Map<string, SwarmInfo | null> {
  const panesById = new Map<string, PaneInfo>(
    snapshot.panes.map((p) => [p.pane_id, p]),
  );
  const result = new Map<string, SwarmInfo | null>();
  for (const agent of snapshot.agents) {
    const pane = panesById.get(agent.pane_id);
    const agentKind = agent.agent ?? pane?.agent ?? "";
    if (!isAgyAgent(agentKind)) continue;
    const key = makeAgentTimerKey(agent.pane_id, machineId);
    const snippet =
      snippetsByKey.get(key) ?? (!machineId ? snippetsByKey.get(agent.pane_id) : undefined);
    if (!snippet) continue;
    result.set(key, parseAgySwarmFromScreen(snippet));
  }
  return result;
}

export function extractAgyWorkingKeysFromSnippets(
  snapshot: SessionSnapshot,
  snippetsByKey: ReadonlyMap<string, string>,
  machineId?: string | null,
): Set<string> {
  const panesById = new Map<string, PaneInfo>(
    snapshot.panes.map((p) => [p.pane_id, p]),
  );
  const result = new Set<string>();
  for (const agent of snapshot.agents) {
    const pane = panesById.get(agent.pane_id);
    const agentKind = agent.agent ?? pane?.agent ?? "";
    if (!isAgyAgent(agentKind)) continue;
    const key = makeAgentTimerKey(agent.pane_id, machineId);
    const snippet =
      snippetsByKey.get(key) ?? (!machineId ? snippetsByKey.get(agent.pane_id) : undefined);
    if (!snippet) continue;
    if (parseAgySpinnerFromScreen(snippet)) {
      result.add(key);
    }
  }
  return result;
}

export function extractAgentSummary(
  agent: AgentInfo,
  pane: PaneInfo | undefined,
  detectionSnippet?: string,
  swarm?: SwarmInfo | null,
  spinnerActivity?: string | null,
): string {
  const tokens = { ...(pane?.tokens ?? {}), ...(agent.tokens ?? {}) };
  if (tokens.summary?.trim()) {
    return cleanSingleLine(tokens.summary);
  }

  const statusLabel =
    agent.state_labels?.[agent.agent_status] ??
    pane?.state_labels?.[agent.agent_status];
  if (statusLabel?.trim()) {
    return cleanSingleLine(statusLabel);
  }

  if (swarm && swarm.workingCount > 0) {
    return formatSwarmSummary(swarm);
  }

  if (spinnerActivity?.trim()) {
    return cleanSingleLine(spinnerActivity);
  }

  if (swarm) {
    return formatSwarmSummary(swarm);
  }

  if (detectionSnippet) {
    const fromScreen = summarizeScreenLines(detectionSnippet, agent.agent_status);
    if (fromScreen) {
      return fromScreen;
    }
  }

  const strippedTitle = agent.terminal_title_stripped ?? pane?.terminal_title_stripped;
  if (strippedTitle?.trim() && !isGenericShellTitle(strippedTitle, agent)) {
    return cleanSingleLine(strippedTitle);
  }

  const metaTitle = agent.title ?? pane?.title;
  if (metaTitle?.trim() && !isGenericShellTitle(metaTitle, agent)) {
    return cleanSingleLine(metaTitle);
  }

  switch (agent.agent_status) {
    case "blocked":
      return "Waiting for approval or input";
    case "done":
      return "Turn finished — ready for review";
    case "working":
      return "Working on task...";
    case "unknown":
      return "Agent active (status unknown)";
    case "idle":
    default:
      return "Idle at prompt";
  }
}

function isGenericShellTitle(title: string, agent: AgentInfo): boolean {
  const lower = title.trim().toLowerCase();
  if (!lower) return true;
  const kind = (agent.agent ?? "").toLowerCase();
  if (
    lower === kind ||
    lower === "claude" ||
    lower === "claude code" ||
    lower === "codex" ||
    lower === "agy" ||
    lower === "zsh" ||
    lower === "bash"
  ) {
    return true;
  }
  // Ignore raw CLI invocation strings like `agy --dangerously-skip-permissions -c` or `claude --resume ...`
  if (/^(agy|claude|codex|gemini|opencode|pi|droid|cursor|kimi|qwen)(\s+-|\s+--)/.test(lower)) {
    return true;
  }
  return false;
}

export function summarizeScreenLines(rawText: string, status: AgentStatus): string | null {
  const nonEmptyLines = rawText
    .split(/\r?\n/)
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line.length > 0);

  if (nonEmptyLines.length === 0) return null;

  const scopedLines =
    status === "blocked"
      ? nonEmptyLines
      : stripTrailingPromptAnchor(nonEmptyLines.slice(-32));

  const lines = scopedLines.filter((line) => !isPureBoxBorder(line));
  if (lines.length === 0) return null;

  const tail = lines.slice(-24);

  if (status === "blocked") {
    // Prefer question / permission / command lines near the bottom
    for (let i = tail.length - 1; i >= 0; i--) {
      const candidate = cleanBoxSides(tail[i]!);
      if (!candidate) continue;
      if (isOptionNoise(candidate)) continue;
      if (isPromptChrome(candidate)) continue;
      if (
        /\?|allow|approve|permission|confirm|run|execute|bash|command|select|choose/i.test(candidate)
      ) {
        return cleanSingleLine(candidate);
      }
    }
  }

  // Otherwise pick the last meaningful non-prompt, non-ruler line
  for (let i = tail.length - 1; i >= 0; i--) {
    const candidate = cleanBoxSides(tail[i]!);
    if (!candidate) continue;
    if (isPromptChrome(candidate)) continue;
    return cleanSingleLine(candidate);
  }

  return null;
}

function isPromptHorizontalRule(line: string): boolean {
  return /^[─━═\-]{8,}$/.test(line);
}

function isPromptInputLine(line: string): boolean {
  return /^(?:❯|>)(?:\s.*)?$/.test(line);
}

/**
 * Strip the bottom CLI prompt box (`───` / `> ...` / `───`) and any statusline
 * (such as `agy-powerline`) or dismissible announcement banner (`┃ ... esc to dismiss`)
 * anchored below/immediately above it, leaving only the agent's actual output.
 */
function stripTrailingPromptAnchor(lines: string[]): string[] {
  const maxFooterLines = 6;
  const minBottomIdx = Math.max(2, lines.length - 1 - maxFooterLines);

  let cutIdx = -1;
  for (let bottomRuleIdx = lines.length - 1; bottomRuleIdx >= minBottomIdx; bottomRuleIdx--) {
    if (!isPromptHorizontalRule(lines[bottomRuleIdx]!)) continue;

    for (let offset = 2; offset <= 4; offset++) {
      const topRuleIdx = bottomRuleIdx - offset;
      if (topRuleIdx < 0) break;
      if (!isPromptHorizontalRule(lines[topRuleIdx]!)) continue;

      const inside = lines.slice(topRuleIdx + 1, bottomRuleIdx);
      if (inside.length > 0 && isPromptInputLine(inside[0]!)) {
        cutIdx = topRuleIdx;
        break;
      }
    }
    if (cutIdx !== -1) break;
  }

  if (cutIdx === -1) {
    return lines;
  }

  let end = cutIdx;
  // Also strip a dismissible `┃ ...` announcement banner sitting directly above the prompt box
  let bannerStart = end;
  while (bannerStart > 0 && /^┃(?:\s|$)/.test(lines[bannerStart - 1]!)) {
    bannerStart -= 1;
  }
  if (bannerStart < end) {
    const bannerLines = lines.slice(bannerStart, end);
    const looksLikeDismissBanner =
      bannerLines.some((l) => /esc to dismiss|now available/i.test(l)) ||
      bannerLines.length <= 4;
    if (looksLikeDismissBanner) {
      end = bannerStart;
    }
  }

  return lines.slice(0, end);
}

function isPureBoxBorder(line: string): boolean {
  return /^[╭╮╰╯┌┐└┘├┤┬┴┼─━═│┃▀▄█░▒▓\s·•-]+$/.test(line);
}

function cleanBoxSides(line: string): string {
  return line
    .replace(/^(?:[│┃╭╰┌└├❯>•*+-]+\s*)+/, "")
    .replace(/(?:\s*[│┃╮╯┐┘┤]+)+$/, "")
    .trim();
}

function isOptionNoise(line: string): boolean {
  return /^(1\.|2\.|3\.|\[y\/n\]|yes$|no$|esc to cancel|enter to confirm)/i.test(line);
}

function isPromptChrome(line: string): boolean {
  if (line.length <= 2) return true;
  if (/^(❯|>|\$|%\s*)$/.test(line)) return true;
  if (
    /^(tip:|esc to interrupt|esc to cancel|esc to dismiss|ctrl\+[a-z] to|shift\+tab|\? for shortcuts|context left|press shift\+tab|type your message|auto mode:\s*)/i.test(
      line,
    )
  ) {
    return true;
  }
  // Agent CLI model/mode footer lines (e.g. "esc to cancel Gemini 4 Carbon · high", "Claude Opus · auto")
  if (
    /\b(gemini|claude|codex|gpt-\d|o[134]-|sonnet|opus|haiku|hydrogen|carbon|argon|neon)\b.*\b(high|medium|low|auto|fast|default|thinking)\b/i.test(
      line,
    )
  ) {
    return true;
  }
  // agy-powerline / statusline quota & context rows (dots/bars + %, rem, Reset, or K/M tokens)
  if (
    /[●○•┃|]{5,}/.test(line) &&
    /(?:\d+(?:\.\d+)?%\s*(?:rem\b|left\b)?|\bReset:\s*\d|\b\d+(?:\.\d+)?[KM]\/\d+(?:\.\d+)?[KM]\b)/i.test(
      line,
    )
  ) {
    return true;
  }
  if (/\b\d+(?:\.\d+)?%\s*rem\b.*(?:\bReset:\s*|[│|])/i.test(line)) {
    return true;
  }
  // Powerline pill/triangle bars (e.g. " 4 Hydrogen·Medium    ••• 29.5K/1.0M (2.8%) ")
  if (
    /[\uE0B0\uE0B2\uE0B4\uE0B6]/.test(line) &&
    /(?:rem\b|Reset:|\d+(?:\.\d+)?%|\d+(?:\.\d+)?[KM]\/|\b(?:medium|high|low|auto|fast|hydrogen|carbon|argon|neon|gemini|claude|codex|opus|sonnet|haiku)\b)/i.test(
      line,
    )
  ) {
    return true;
  }
  // Starship / Powerlevel10k prompt lines with git/node versions and clock
  if (/[]|v\d+\.\d+\.\d+\s*$/.test(line) && line.includes("…/")) {
    return true;
  }
  return false;
}

export function resolvePrimaryTitle(
  agent: Pick<AgentInfo, "name" | "display_agent" | "agent">,
  pane: Pick<PaneInfo, "label"> | undefined,
  workspaceLabel: string,
  cwd?: string | null,
  gitInfo?: Pick<GitRepoInfo, "isWorktree" | "repoName"> | null,
): string {
  const paneLabel = pane?.label?.trim();
  if (paneLabel && !/^\d+$/.test(paneLabel)) {
    return paneLabel;
  }

  const agentName = agent.name?.trim();
  if (agentName) {
    return agentName;
  }

  if (gitInfo?.repoName?.trim()) {
    return gitInfo.repoName.trim();
  }

  const baseDir = extractDirBasename(cwd);
  if (baseDir && baseDir !== workspaceLabel && !isGenericDirName(baseDir)) {
    return baseDir;
  }

  return workspaceLabel;
}

function extractDirBasename(cwd?: string | null): string | null {
  if (!cwd) return null;
  const trimmed = cwd.replace(/\/+$/, "");
  if (!trimmed) return null;
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function isGenericDirName(dir: string): boolean {
  const lower = dir.toLowerCase();
  return lower === "work" || lower === "personal" || lower === "workspace" || lower === "projects" || lower === "src";
}

function cleanSingleLine(input: string): string {
  return stripAnsi(input).replace(/\s+/g, " ").trim();
}

const WRAPPER_PROCESS_NAMES = new Set([
  "zsh",
  "-zsh",
  "bash",
  "-bash",
  "fish",
  "-fish",
  "sh",
  "-sh",
]);

function isWrapperProcess(proc: { name?: string | null; argv0?: string | null; cmdline?: string | null }): boolean {
  const argv0 = (proc.argv0 ?? "").trim().toLowerCase();
  const name = (proc.name ?? "").trim().toLowerCase();
  if (WRAPPER_PROCESS_NAMES.has(argv0) || WRAPPER_PROCESS_NAMES.has(name)) {
    return true;
  }
  const cmd = (proc.cmdline ?? "").toLowerCase();
  if (cmd.includes("git-guard") && /\brun\b/.test(cmd)) {
    return true;
  }
  return false;
}

/**
 * Extract the real working directory of an agent running inside a wrapper (e.g. `gg run -- agy`)
 * from Herdr's `pane.process_info` foreground process list.
 */
export function resolveProcessInfoCwd(
  processInfo: PaneProcessInfo | null | undefined,
  agentKind?: string | null,
): string | null {
  const procs = processInfo?.foreground_processes;
  if (!procs || procs.length === 0) return null;

  const targetKind = (agentKind ?? "").trim().toLowerCase();
  if (targetKind) {
    for (const p of procs) {
      const cwd = p.cwd?.trim();
      if (!cwd) continue;
      const name = (p.name ?? "").trim().toLowerCase();
      const argv0 = (p.argv0 ?? "").trim().toLowerCase();
      if (name === targetKind || argv0 === targetKind || argv0.endsWith(`/${targetKind}`)) {
        return cwd;
      }
    }
  }

  for (const p of procs) {
    const cwd = p.cwd?.trim();
    if (!cwd) continue;
    if (!isWrapperProcess(p)) {
      return cwd;
    }
  }

  return null;
}

export function resolveAgentCwd(
  agent: Pick<AgentInfo, "foreground_cwd" | "cwd">,
  pane: Pick<PaneInfo, "foreground_cwd" | "cwd"> | undefined,
  workspace: Pick<WorkspaceInfo, "worktree"> | undefined,
  overrideCwd?: string | null,
): string | null {
  return (
    overrideCwd ??
    agent.foreground_cwd ??
    agent.cwd ??
    pane?.foreground_cwd ??
    pane?.cwd ??
    workspace?.worktree?.path ??
    null
  );
}

export function collectSnapshotGitCwds(
  snapshot: SessionSnapshot,
  excludePaneId?: string | null,
  cwdByPaneId?: ReadonlyMap<string, string>,
): string[] {
  const workspacesById = new Map<string, WorkspaceInfo>(
    snapshot.workspaces.map((w) => [w.workspace_id, w]),
  );
  const panesById = new Map<string, PaneInfo>(
    snapshot.panes.map((p) => [p.pane_id, p]),
  );

  const cwds = new Set<string>();
  for (const agent of snapshot.agents) {
    if (excludePaneId && agent.pane_id === excludePaneId) continue;
    const cwd = resolveAgentCwd(
      agent,
      panesById.get(agent.pane_id),
      workspacesById.get(agent.workspace_id),
      cwdByPaneId?.get(agent.pane_id) ?? null,
    );
    if (cwd) {
      cwds.add(cwd);
    }
  }
  return [...cwds];
}

export interface MachineSnapshotSource {
  machineId?: string | null;
  machineLabel?: string | null;
  snapshot: SessionSnapshot;
  excludePaneId?: string | null;
  gitInfoByCwd?: ReadonlyMap<string, GitRepoInfo | null>;
  cwdByPaneId?: ReadonlyMap<string, string>;
}

export function sortDeckAgentItems(items: DeckAgentItem[]): DeckAgentItem[] {
  return items.sort((a, b) => {
    const gp = GROUP_PRIORITY[a.group] - GROUP_PRIORITY[b.group];
    if (gp !== 0) return gp;

    if (a.group === "needs_you") {
      // Longest waiting blocked agent first (or highest stateChangeSeq fallback)
      if (a.sinceMs !== b.sinceMs) return a.sinceMs - b.sinceMs;
    } else if (a.group === "review") {
      // Most recently completed first
      if (b.stateChangeSeq !== a.stateChangeSeq) return b.stateChangeSeq - a.stateChangeSeq;
    } else if (a.group === "working") {
      // Longest running or most active
      if (a.sinceMs !== b.sinceMs) return a.sinceMs - b.sinceMs;
    } else if (a.group === "sleeping") {
      // Most recently active/settled sleeping agent first; oldest at the bottom
      if (b.sinceMs !== a.sinceMs) return b.sinceMs - a.sinceMs;
    }

    // Prefer local machine before remote machines within the same priority tie
    const aRemote = a.machineId ? 1 : 0;
    const bRemote = b.machineId ? 1 : 0;
    if (aRemote !== bRemote) return aRemote - bRemote;
    if (a.machineLabel && b.machineLabel && a.machineLabel !== b.machineLabel) {
      return a.machineLabel.localeCompare(b.machineLabel);
    }

    if (a.workspaceNumber !== b.workspaceNumber) {
      return a.workspaceNumber - b.workspaceNumber;
    }
    return a.itemKey.localeCompare(b.itemKey);
  });
}

export function buildMultiMachineDeckItems(
  sources: MachineSnapshotSource[],
  state: PersistedDeckState,
  snippetsByKey: ReadonlyMap<string, string> = new Map(),
  nowMs = Date.now(),
  sleepAfterMs = resolveSleepAfterMs(),
): DeckAgentItem[] {
  const items: DeckAgentItem[] = [];

  for (const src of sources) {
    const { snapshot, machineId = null, machineLabel = null, excludePaneId, gitInfoByCwd, cwdByPaneId } = src;
    const workspacesById = new Map<string, WorkspaceInfo>(
      snapshot.workspaces.map((w) => [w.workspace_id, w]),
    );
    const tabsById = new Map<string, TabInfo>(
      snapshot.tabs.map((t) => [t.tab_id, t]),
    );
    const panesById = new Map<string, PaneInfo>(
      snapshot.panes.map((p) => [p.pane_id, p]),
    );

    for (const agent of snapshot.agents) {
      if (excludePaneId && agent.pane_id === excludePaneId) {
        continue;
      }
      const ws = workspacesById.get(agent.workspace_id);
      const tab = tabsById.get(agent.tab_id);
      const pane = panesById.get(agent.pane_id);

      const itemKey = makeAgentTimerKey(agent.pane_id, machineId);
      const agentKind = agent.agent ?? pane?.agent ?? "agent";
      const snippet = snippetsByKey.get(itemKey) ?? (!machineId ? snippetsByKey.get(agent.pane_id) : undefined);
      const swarm = isAgyAgent(agentKind) && snippet ? parseAgySwarmFromScreen(snippet) : null;
      const spinnerActivity =
        isAgyAgent(agentKind) && snippet ? parseAgySpinnerFromScreen(snippet) : null;
      const effectiveStatus = computeEffectiveStatus(
        agent,
        state,
        machineId,
        swarm,
        Boolean(spinnerActivity),
      );
      const timer = state.timers[itemKey];
      const sinceMs =
        effectiveStatus === "working"
          ? (timer?.workingStartedMs ?? timer?.sinceMs ?? nowMs)
          : (timer?.sinceMs ?? nowMs);

      let group: AttentionGroup = classifyAttentionGroup(effectiveStatus);
      let sleepReason: "manual" | "auto" | null = null;
      let sleepingSinceMs: number | null = null;
      if (effectiveStatus === "idle" || effectiveStatus === "unknown") {
        if (timer?.sleeping === true) {
          group = "sleeping";
          sleepReason = "manual";
          sleepingSinceMs = timer.sleepingSinceMs ?? sinceMs;
        } else {
          const idleBaseMs = Math.max(sinceMs, timer?.wokeAtMs ?? 0);
          if (sleepAfterMs > 0 && nowMs - idleBaseMs >= sleepAfterMs) {
            group = "sleeping";
            sleepReason = "auto";
            sleepingSinceMs = idleBaseMs + sleepAfterMs;
          } else {
            group = "idle";
            sleepReason = null;
            sleepingSinceMs = null;
          }
        }
      }

      const agentDisplayName =
        agent.name ??
        agent.display_agent ??
        pane?.display_agent ??
        agentKind;

      const cwd = resolveAgentCwd(agent, pane, ws, cwdByPaneId?.get(agent.pane_id) ?? null);
      const fallbackBranch = ws?.worktree?.branch ?? ws?.tokens?.branch ?? null;
      const hasProbed = Boolean(!machineId && cwd && gitInfoByCwd?.has(cwd));
      const probedGit = hasProbed && cwd ? (gitInfoByCwd!.get(cwd) ?? null) : null;
      const gitInfo: GitRepoInfo | null =
        probedGit ??
        (!hasProbed && fallbackBranch
          ? { branch: fallbackBranch, dirtyFiles: 0, ahead: 0, behind: 0 }
          : null);
      const branch = gitInfo?.branch ?? null;
      const workspaceLabel = ws?.label ?? agent.workspace_id;
      const paneLabel = pane?.label?.trim() || null;
      const primaryTitle = resolvePrimaryTitle(agent, pane, workspaceLabel, cwd, gitInfo);

      items.push({
        itemKey,
        machineId,
        machineLabel,
        paneId: agent.pane_id,
        workspaceId: agent.workspace_id,
        tabId: agent.tab_id,
        workspaceLabel,
        workspaceNumber: ws?.number ?? 999,
        tabLabel: tab?.label ?? agent.tab_id,
        paneLabel,
        primaryTitle,
        branch,
        gitInfo,
        cwd,
        agentKind,
        agentDisplayName,
        rawStatus: agent.agent_status,
        effectiveStatus,
        group,
        sleepReason,
        sleepingSinceMs,
        sinceMs,
        summary: extractAgentSummary(agent, pane, snippet, swarm, spinnerActivity),
        swarm,
        completionSeq: agent.completion_seq ?? null,
        stateChangeSeq: agent.state_change_seq ?? 0,
        revision: agent.revision,
        focusedInHerdr: !machineId && agent.focused,
      });
    }
  }

  return sortDeckAgentItems(items);
}

export function buildDeckAgentItems(
  snapshot: SessionSnapshot,
  state: PersistedDeckState,
  snippetsByPane: ReadonlyMap<string, string> = new Map(),
  excludePaneId?: string | null,
  nowMs = Date.now(),
  gitInfoByCwd?: ReadonlyMap<string, GitRepoInfo | null>,
  sleepAfterMs = resolveSleepAfterMs(),
): DeckAgentItem[] {
  return buildMultiMachineDeckItems(
    [{ snapshot, excludePaneId, gitInfoByCwd }],
    state,
    snippetsByPane,
    nowMs,
    sleepAfterMs,
  );
}

// Minimal ANSI stripper shared with model
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}
