import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fitAnsiColumns,
  pickNameColor,
  sanitizePreviewAnsiLine,
  visibleWidth,
  wrapAnsiLine,
} from "../src/ansi.ts";
import {
  CLOSE_AGENT_KEY,
  canCloseIdleAgent,
  closeIdleAgent,
  getCloseAgentBlockedMessage,
  isAgentNotFoundError,
  resolveSelectionAfterRemoval,
} from "../src/close-agent.ts";
import {
  parseGitGuardConfig,
  parseGitPorcelainV2,
  parseLeftRightCount,
  probeGitRepoInfo,
  refreshGitInfoForCwds,
  type GitCacheEntry,
} from "../src/git.ts";
import {
  buildAgentCheckpointCommitPrompt,
  buildAgentCommitAndLandPrompt,
  classifyCheckpointCommit,
  classifyShipPlan,
  isGitGuardEnabledForItem,
  isReadyToAutoCloseAfterShip,
} from "../src/git-guard.ts";
import { parseTerminalInput, toHerdrKeySpec } from "../src/keys.ts";
import {
  extractOpenedPaneId,
  isPopupAlreadyOpenError,
  openInboxPopup,
  type InboxPopupClient,
} from "../src/popup.ts";
import {
  buildDeckAgentItems,
  buildMultiMachineDeckItems,
  collectSnapshotGitCwds,
  DEFAULT_SLEEP_AFTER_HOURS,
  resolvePrimaryTitle,
  resolveProcessInfoCwd,
  resolveSleepAfterMs,
  stripAnsi,
  summarizeScreenLines,
} from "../src/model.ts";
import {
  classifyHerdrCliErrorCode,
  HerdrCliError,
  parseAgentGetCliJson,
  parseMachineListJson,
  parseSnapshotCliJson,
} from "../src/remote-client.ts";
import { getVisibleItems, renderScreen } from "../src/render.ts";
import { HerdrRpcError, HerdrSocketClient } from "../src/socket-client.ts";
import {
  createEmptyState,
  formatDurationCompact,
  loadDeckState,
  makeAgentTimerKey,
  markAgentSeenInDeck,
  reconcileTimersWithSnapshot,
  recordAgentStatusTransition,
  saveDeckState,
  setAgentSleepingInDeck,
  wakeAgentInDeck,
} from "../src/state.ts";
import type { AgentInfo, DeckAgentItem, SessionSnapshot } from "../src/types.ts";

test("attention model orders blocked -> review -> working -> idle, resolves primary titles, and handles Mark Reviewed", () => {
  const now = 1_700_000_000_000;
  const state = createEmptyState();
  state.timers["w1:p1"] = { status: "idle", sinceMs: now - 300_000 };
  state.timers["w1:p2"] = { status: "working", sinceMs: now - 95_000, workingStartedMs: now - 95_000 };
  state.timers["w2:p1"] = { status: "done", sinceMs: now - 20_000 };
  state.timers["w2:p2"] = { status: "blocked", sinceMs: now - 180_000 };

  const snapshot: SessionSnapshot = {
    version: "0.9.5",
    protocol: 22,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "misc",
        focused: true,
        pane_count: 2,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: "working",
      },
      {
        workspace_id: "w2",
        number: 2,
        label: "dsh-launcher",
        focused: false,
        pane_count: 2,
        tab_count: 1,
        active_tab_id: "w2:t1",
        agent_status: "blocked",
        worktree: { branch: "feat/inbox" },
      },
    ],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 2, agent_status: "working" },
      { tab_id: "w2:t1", workspace_id: "w2", number: 1, label: "dev", focused: false, pane_count: 2, agent_status: "blocked" },
    ],
    panes: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, label: "ovis", agent_status: "idle" },
      { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, revision: 5, label: "herdr plugin", agent_status: "working" },
      { pane_id: "w2:p1", terminal_id: "t3", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 9, agent_status: "done" },
      { pane_id: "w2:p2", terminal_id: "t4", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 12, agent_status: "blocked" },
    ],
    agents: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, agent: "agy", agent_status: "idle" },
      { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t1", focused: false, revision: 5, agent: "claude", agent_status: "working", tokens: { summary: "Running pnpm verify" } },
      { pane_id: "w2:p1", terminal_id: "t3", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 9, agent: "codex", agent_status: "done", completion_seq: 4 },
      { pane_id: "w2:p2", terminal_id: "t4", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 12, agent: "claude", agent_status: "blocked" },
    ],
  };

  const snippets = new Map<string, string>([
    ["w2:p2", "╭──────────────╮\n│ Allow Bash(pnpm db:migrate)? │\n│ ❯ 1. Yes │\n╰──────────────╯"],
    ["w2:p1", "Updated 3 files and all unit tests passed.\nTip: Press shift+tab to cycle modes\n❯ "],
  ]);

  const items = buildDeckAgentItems(snapshot, state, snippets, null, now);
  assert.deepEqual(
    items.map((x) => [x.paneId, x.group, x.primaryTitle]),
    [
      ["w2:p2", "needs_you", "dsh-launcher"],
      ["w2:p1", "review", "dsh-launcher"],
      ["w1:p2", "working", "herdr plugin"],
      ["w1:p1", "idle", "ovis"],
    ],
  );
  assert.equal(items[0]!.summary, "Allow Bash(pnpm db:migrate)?");
  assert.equal(items[1]!.summary, "Updated 3 files and all unit tests passed.");
  assert.equal(items[2]!.summary, "Running pnpm verify");

  // Mark w2:p1 reviewed -> demotes from review to idle until next completion_seq
  markAgentSeenInDeck(state, snapshot.agents[2]!, now);
  const afterSeen = buildDeckAgentItems(snapshot, state, snippets, null, now);
  const demoted = afterSeen.find((x) => x.paneId === "w2:p1")!;
  assert.equal(demoted.group, "idle");
});

test("resolvePrimaryTitle priority and deterministic pickNameColor", () => {
  assert.equal(
    resolvePrimaryTitle({ name: "reviewer" }, { label: "herdr plugin" }, "misc", "/a/b/herdr-plugin"),
    "herdr plugin",
  );
  assert.equal(
    resolvePrimaryTitle({ name: "reviewer" }, { label: "1" }, "misc", "/a/b/herdr-plugin"),
    "reviewer",
  );
  assert.equal(
    resolvePrimaryTitle({ name: null }, undefined, "work", "/Users/me/workspace/work/lifelogging-server"),
    "lifelogging-server",
  );
  assert.equal(
    resolvePrimaryTitle({ name: null }, undefined, "work", "/Users/me/workspace/work"),
    "work",
  );

  // Color hashing is deterministic and differentiates distinct names
  assert.equal(pickNameColor("herdr plugin"), pickNameColor("herdr plugin"));
  const distinctColors = new Set([
    pickNameColor("herdr plugin"),
    pickNameColor("ovis"),
    pickNameColor("lifelogging-server"),
    pickNameColor("dsh-launcher"),
    pickNameColor("local-server"),
    pickNameColor("dotfiles"),
  ]);
  assert.ok(distinctColors.size >= 3, "expected multiple distinct colors across agent names");
});

test("timer persistence tracks working transitions and prunes closed panes", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-deck-test-"));
  const file = join(dir, "deck-state.json");
  try {
    const state = createEmptyState();
    recordAgentStatusTransition(state, "w1:p1", "working", 1000);
    recordAgentStatusTransition(state, "w1:p1", "working", 5000);
    assert.equal(state.timers["w1:p1"]!.sinceMs, 1000);
    assert.equal(state.timers["w1:p1"]!.workingStartedMs, 1000);

    recordAgentStatusTransition(state, "w1:p1", "blocked", 9000);
    assert.equal(state.timers["w1:p1"]!.sinceMs, 9000);
    assert.equal(formatDurationCompact(125_000), "02:05");

    saveDeckState(state, file);
    const loaded = loadDeckState(file);
    assert.equal(loaded.timers["w1:p1"]!.status, "blocked");

    const emptySnap: SessionSnapshot = {
      version: "0.9.5",
      protocol: 22,
      workspaces: [],
      tabs: [],
      panes: [],
      agents: [],
    };
    reconcileTimersWithSnapshot(loaded, emptySnap, 12000);
    assert.equal(Object.keys(loaded.timers).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3-card layout & cheatsheet overlay render with exact column width and DEC 2026 sync markers", () => {
  assert.equal(visibleWidth("中文abc"), 7);
  const dirty = "\x1b[2J\x1b[31mError:\x1b[0m \x1b]0;title\x07卡点测试输出内容很长很长";
  const clean = sanitizePreviewAnsiLine(dirty);
  assert.ok(!clean.includes("\x1b[2J"));
  assert.ok(!clean.includes("title"));

  const fitted = fitAnsiColumns(clean, 14, { pad: true });
  assert.equal(visibleWidth(fitted), 14);

  const summary = summarizeScreenLines("───\n│ Do you want to run rm -rf dist? │\n❯ 1. Yes\n", "blocked");
  assert.equal(summary, "Do you want to run rm -rf dist?");

  const cols = 112;
  const rows = 26;
  const baseState = {
    cols,
    rows,
    items: [
      {
        itemKey: "w1:p1",
        machineId: null,
        machineLabel: null,
        paneId: "w1:p1",
        workspaceId: "w1",
        tabId: "w1:t1",
        workspaceLabel: "misc",
        workspaceNumber: 1,
        tabLabel: "main",
        paneLabel: "herdr plugin",
        primaryTitle: "herdr plugin",
        branch: "main",
        cwd: "/Users/karllooki/workspace/personal/herdr-plugin/herdr-deck",
        agentKind: "claude",
        agentDisplayName: "claude",
        rawStatus: "blocked" as const,
        effectiveStatus: "blocked" as const,
        group: "needs_you" as const,
        sinceMs: 1_000,
        summary: "Allow Bash: pnpm test?",
        completionSeq: null,
        stateChangeSeq: 3,
        revision: 10,
        focusedInHerdr: true,
      },
    ],
    selectedItemKey: "w1:p1",
    focusMode: "list" as const,
    filterTab: "all" as const,
    showIdle: true,
    showHelp: false,
    previewText: "\x1b[33m╭─ Permission ─╮\x1b[0m\n│ Allow Bash?  │\n╰──────────────╯",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info" as const,
    spinnerTick: 2,
    nowMs: 66_000,
  };

  const rendered = renderScreen(baseState);
  assert.ok(rendered.startsWith("\x1b[?2026h\x1b[?7l"));
  assert.ok(rendered.endsWith("\x1b[?2026l"));

  // Split by explicit 1-based row positioning (\x1b[r;1H)
  const extractRows = (frame: string): string[] => {
    const matches = [...frame.matchAll(/\x1b\[(\d+);1H([\s\S]*?)\x1b\[K/g)];
    return matches.map((m) => stripAnsi(m[2]!));
  };

  const plainLines = extractRows(rendered);
  assert.equal(plainLines.length, rows);
  for (const [idx, line] of plainLines.entries()) {
    assert.equal(visibleWidth(line), cols, `row ${idx} width mismatch: "${line}"`);
  }
  const plainAll = plainLines.join("\n");
  assert.ok(plainAll.includes("HERDR DECK"));
  assert.ok(plainAll.includes("herdr plugin"));
  assert.ok(plainAll.includes("01:05"));
  assert.ok(plainAll.includes("Allow Bash?"));
  assert.ok(plainAll.includes("快速审批"));
  assert.ok(plainAll.includes("[?]"));

  // Cheatsheet overlay
  const helpFrame = renderScreen({ ...baseState, showHelp: true });
  const helpLines = extractRows(helpFrame);
  assert.equal(helpLines.length, rows);
  for (const [idx, line] of helpLines.entries()) {
    assert.equal(visibleWidth(line), cols, `help row ${idx} width mismatch: "${line}"`);
  }
  assert.ok(helpLines.join("\n").includes("Herdr Deck 快捷键速查"));

  // Reply mode exposes real hardware terminal cursor at exact input cell for macOS CJK IME preedit
  const replyFrame = renderScreen({
    ...baseState,
    focusMode: "reply",
    replyDraft: "你好a",
    replyCursor: 3,
  });
  // Row 24 (1-based: top bar 1 + bodyRows 24 -> reply middle row is 1 + 24 - 1 = 24)
  // Left width = floor(112 * 0.36) = 40; right starts at col 41; border + " ❯ " = +4 -> col 45; "你好a" = 5 cells -> col 50
  assert.ok(replyFrame.includes("\x1b[24;50H\x1b[6 q\x1b[?25h"), "expected hardware cursor positioned inside reply box");

  // Rename mode reuses inline input box with aqua theme & real hardware cursor
  const renameFrame = renderScreen({
    ...baseState,
    focusMode: "rename",
    renameDraft: "auth",
    renameCursor: 4,
  });
  const renameLines = extractRows(renameFrame);
  assert.equal(renameLines.length, rows);
  for (const [idx, line] of renameLines.entries()) {
    assert.equal(visibleWidth(line), cols, `rename row ${idx} width mismatch: "${line}"`);
  }
  assert.ok(renameLines.join("\n").includes("重命名 Pane → herdr plugin"));
  assert.ok(renameFrame.includes("\x1b[24;49H\x1b[6 q\x1b[?25h"), "expected hardware cursor positioned inside rename box");
});

test("key parser handles arrows, CJK UTF-8 characters, and Herdr key specs", () => {
  const events = parseTerminalInput(Buffer.from("\x1b[A\x1b[B好\r\x1b?", "utf8"));
  assert.deepEqual(events, [
    { kind: "special", name: "up" },
    { kind: "special", name: "down" },
    { kind: "char", value: "好" },
    { kind: "special", name: "enter" },
    { kind: "special", name: "esc" },
    { kind: "char", value: "?" },
  ]);
  assert.equal(toHerdrKeySpec(events[0]!), "up");
  assert.equal(toHerdrKeySpec(events[3]!), "enter");
});

test("wrapAnsiLine soft-wraps long CJK/ANSI lines while keeping horizontal dividers on one line", () => {
  // Colored long CJK + ASCII line wraps across multiple visual rows and carries SGR color forward
  const colored = "\x1b[38;5;12m你好世界HelloWorld测试换行效果\x1b[0m";
  const wrapped = wrapAnsiLine(colored, 12);
  assert.ok(wrapped.length >= 3, `expected >= 3 wrapped lines, got ${wrapped.length}`);
  for (const row of wrapped) {
    assert.ok(visibleWidth(row) <= 12, `wrapped row exceeded 12 cols: "${stripAnsi(row)}"`);
  }
  assert.equal(wrapped.map((r) => stripAnsi(r)).join(""), "你好世界HelloWorld测试换行效果");
  // Continuation line preserves ANSI color escape
  assert.ok(wrapped[1]!.startsWith("\x1b[38;5;12m"));

  // Horizontal rule stays clipped to a single neat line instead of wrapping into multiple rows
  const divider = "\x1b[38;5;8m" + "─".repeat(160) + "\x1b[0m";
  const wrappedDivider = wrapAnsiLine(divider, 40);
  assert.equal(wrappedDivider.length, 1);
  assert.equal(visibleWidth(wrappedDivider[0]!), 40);
});

test("git porcelain v2 parser, TTL cache, and UI rendering replace paneId with git status", async () => {
  const parsed = parseGitPorcelainV2(
    [
      "# branch.oid 1234567890abcdef1234567890abcdef12345678",
      "# branch.head feat/git-status",
      "# branch.upstream origin/feat/git-status",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaaa bbbb src/render.ts",
      "2 R. N... 100644 100644 100644 aaaa bbbb R100 src/new.ts\tsrc/old.ts",
      "? src/untracked.ts",
    ].join("\n"),
  );
  assert.deepEqual(parsed, {
    branch: "feat/git-status",
    dirtyFiles: 3,
    ahead: 2,
    behind: 1,
    detached: false,
  });

  const detached = parseGitPorcelainV2(
    "# branch.oid abcdef1234567890\n# branch.head (detached)\n",
  );
  assert.deepEqual(detached, {
    branch: "abcdef1",
    dirtyFiles: 0,
    ahead: 0,
    behind: 0,
    detached: true,
  });
  assert.equal(parseGitPorcelainV2("fatal: not a git repository"), null);

  // Deduplication + TTL cache check
  const cache = new Map<string, GitCacheEntry>();
  let probeCount = 0;
  const fakeProbe = async (cwd: string) => {
    probeCount += 1;
    return cwd === "/repo/a" ? parsed : null;
  };
  const first = await refreshGitInfoForCwds(["/repo/a", "/repo/a", "/non-git"], cache, {
    nowMs: 1000,
    ttlMs: 5000,
    probe: fakeProbe,
  });
  assert.equal(first.changed, true);
  assert.equal(probeCount, 2);

  // Within TTL: no extra probes
  const second = await refreshGitInfoForCwds(["/repo/a", "/non-git"], cache, {
    nowMs: 3000,
    ttlMs: 5000,
    probe: fakeProbe,
  });
  assert.equal(second.changed, false);
  assert.equal(probeCount, 2);

  // Build snapshot with git repo and non-git workspace cwds
  const snap: SessionSnapshot = {
    version: "0.9.5",
    protocol: 22,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "repo-ws",
        focused: true,
        pane_count: 1,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: "idle",
      },
      {
        workspace_id: "w2",
        number: 2,
        label: "plain-ws",
        focused: false,
        pane_count: 1,
        tab_count: 1,
        active_tab_id: "w2:t1",
        agent_status: "idle",
      },
    ],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" },
      { tab_id: "w2:t1", workspace_id: "w2", number: 1, label: "main", focused: false, pane_count: 1, agent_status: "idle" },
    ],
    panes: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, cwd: "/repo/a", agent_status: "idle" },
      { pane_id: "w2:p1", terminal_id: "t2", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 1, cwd: "/non-git", agent_status: "idle" },
    ],
    agents: [
      { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, cwd: "/repo/a", agent: "claude", agent_status: "idle" },
      { pane_id: "w2:p1", terminal_id: "t2", workspace_id: "w2", tab_id: "w2:t1", focused: false, revision: 1, cwd: "/non-git", agent: "agy", agent_status: "idle" },
    ],
  };

  assert.deepEqual(collectSnapshotGitCwds(snap).sort(), ["/non-git", "/repo/a"]);

  const gitMap = new Map(
    [...cache.entries()].map(([k, v]) => [k, v.info]),
  );
  const items = buildDeckAgentItems(snap, createEmptyState(), new Map(), null, 5000, gitMap);
  assert.equal(items[0]!.gitInfo?.branch, "feat/git-status");
  assert.equal(items[1]!.gitInfo, null);

  // Render IDLE items: git repo shows branch + dirty + ahead/behind, paneId (w1:p1 / w2:p1) is never shown
  const cols = 112;
  const rows = 20;
  const frame = renderScreen({
    cols,
    rows,
    items,
    selectedItemKey: "w1:p1",
    focusMode: "list",
    filterTab: "all",
    showIdle: true,
    showRemote: true,
    showHelp: false,
    previewText: "Ready.",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info",
    spinnerTick: 0,
    nowMs: 5000,
  });

  const plainLines = [...frame.matchAll(/\x1b\[(\d+);1H([\s\S]*?)\x1b\[K/g)].map((m) =>
    stripAnsi(m[2]!),
  );
  assert.equal(plainLines.length, rows);
  for (const [idx, line] of plainLines.entries()) {
    assert.equal(visibleWidth(line), cols, `row ${idx} width mismatch: "${line}"`);
  }
  const plainAll = plainLines.join("\n");
  assert.ok(!plainAll.includes("w1:p1"), "expected w1:p1 to be removed from UI");
  assert.ok(!plainAll.includes("w2:p1"), "expected w2:p1 to be removed from UI");
  assert.ok(plainAll.includes("⎇ feat/git-status *3 ↑2 ↓1"), "expected full git status in preview header");
  assert.ok(plainAll.includes("*3 ↑2 ↓1"), "expected git dirty/ahead/behind counters in IDLE row");
});

test("multi-machine aggregation isolates colliding paneIds, timers, and renders @machine badges", () => {
  const machines = parseMachineListJson(
    JSON.stringify([
      { id: "m-tokyo", label: "soltokyo", target: "soltokyo-box", session: "default", enabled: true, selected: false },
      { id: "m-disabled", label: "old-box", target: "old", session: "default", enabled: false, selected: false },
    ]),
  );
  assert.equal(machines.length, 2);
  assert.equal(machines[0]!.label, "soltokyo");
  assert.equal(machines[1]!.enabled, false);

  const remoteSnap = parseSnapshotCliJson(
    JSON.stringify({
      id: "req_1",
      result: {
        snapshot: {
          version: "0.9.5",
          protocol: 22,
          workspaces: [
            {
              workspace_id: "w1",
              number: 1,
              label: "repo",
              focused: true,
              pane_count: 1,
              tab_count: 1,
              active_tab_id: "w1:t1",
              agent_status: "working",
            },
          ],
          tabs: [
            { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 1, agent_status: "working" },
          ],
          panes: [
            { pane_id: "w1:p1", terminal_id: "rt1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 3, cwd: "/home/dev/sol-execbench", agent_status: "working" },
          ],
          agents: [
            { pane_id: "w1:p1", terminal_id: "rt1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 3, cwd: "/home/dev/sol-execbench", agent: "agy", agent_status: "working" },
          ],
        },
      },
    }),
  );

  const localSnap: SessionSnapshot = {
    version: "0.9.5",
    protocol: 22,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "local-ws",
        focused: true,
        pane_count: 1,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: "idle",
      },
    ],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" },
    ],
    panes: [
      { pane_id: "w1:p1", terminal_id: "lt1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, cwd: "/Users/me/local-ws", agent_status: "idle" },
    ],
    agents: [
      { pane_id: "w1:p1", terminal_id: "lt1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 1, cwd: "/Users/me/local-ws", agent: "claude", agent_status: "idle" },
    ],
  };

  const state = createEmptyState();
  const now = 100_000;
  reconcileTimersWithSnapshot(state, localSnap, now - 60_000, null);
  reconcileTimersWithSnapshot(state, remoteSnap, now - 15_000, "m-tokyo");
  // Reconciling local again must NOT prune remote machine timers
  reconcileTimersWithSnapshot(state, localSnap, now, null);
  assert.ok(state.timers["w1:p1"]);
  assert.ok(state.timers[makeAgentTimerKey("w1:p1", "m-tokyo")]);

  const snippets = new Map<string, string>([
    [makeAgentTimerKey("w1:p1", "m-tokyo"), "Running remote benchmark suite..."],
  ]);
  const items = buildMultiMachineDeckItems(
    [
      { snapshot: localSnap },
      { machineId: "m-tokyo", machineLabel: "soltokyo", snapshot: remoteSnap },
    ],
    state,
    snippets,
    now,
  );

  assert.equal(items.length, 2);
  // Remote working agent sorts ahead of local idle agent, and itemKeys do not collide even though both paneIds are w1:p1
  assert.equal(items[0]!.itemKey, "m-tokyo::w1:p1");
  assert.equal(items[0]!.machineLabel, "soltokyo");
  assert.equal(items[0]!.focusedInHerdr, false);
  assert.equal(items[0]!.summary, "Running remote benchmark suite...");
  assert.equal(items[1]!.itemKey, "w1:p1");
  assert.equal(items[1]!.machineId, null);

  const cols = 112;
  const rows = 20;
  const frame = renderScreen({
    cols,
    rows,
    items,
    selectedItemKey: "m-tokyo::w1:p1",
    focusMode: "list",
    filterTab: "all",
    showIdle: true,
    showRemote: true,
    showHelp: false,
    previewText: "Benchmark step 3/10",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info",
    spinnerTick: 1,
    nowMs: now,
  });

  const plainLines = [...frame.matchAll(/\x1b\[(\d+);1H([\s\S]*?)\x1b\[K/g)].map((m) =>
    stripAnsi(m[2]!),
  );
  assert.equal(plainLines.length, rows);
  for (const [idx, line] of plainLines.entries()) {
    assert.equal(visibleWidth(line), cols, `remote row ${idx} width mismatch: "${line}"`);
  }
  const plainAll = plainLines.join("\n");
  assert.ok(plainAll.includes("@soltokyo"), "expected @soltokyo badge in list and preview header");
  assert.ok(plainAll.includes("远端仅原地操作"), "expected remote-only hint in reply box");
  assert.ok(!plainAll.includes("[Enter] 进终端"), "expected Enter jump hint to be hidden for remote items");
});

function makeSleepTestSnapshot(agents: Array<{
  paneId: string;
  label: string;
  status: AgentInfo["agent_status"];
  completionSeq?: number | null;
  stateChangeSeq?: number;
  revision?: number;
}>): SessionSnapshot {
  return {
    version: "0.9.5",
    protocol: 22,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "work",
        focused: true,
        pane_count: agents.length,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: "idle",
      },
    ],
    tabs: [
      {
        tab_id: "w1:t1",
        workspace_id: "w1",
        number: 1,
        label: "main",
        focused: true,
        pane_count: agents.length,
        agent_status: "idle",
      },
    ],
    panes: agents.map((a, idx) => ({
      pane_id: a.paneId,
      terminal_id: `t${idx + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      focused: idx === 0,
      revision: a.revision ?? 1,
      label: a.label,
      agent_status: a.status,
    })),
    agents: agents.map((a, idx) => ({
      pane_id: a.paneId,
      terminal_id: `t${idx + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      focused: idx === 0,
      revision: a.revision ?? 1,
      agent: "claude",
      agent_status: a.status,
      completion_seq: a.completionSeq ?? null,
      state_change_seq: a.stateChangeSeq ?? 1,
    })),
  };
}

test("manual sleep/wake handles idle, review (marks seen), wokeAtMs countdown reset, and never swallows active groups", () => {
  const HOUR = 60 * 60 * 1000;
  const now = 1_700_100_000_000;
  const state = createEmptyState();

  const snapshot = makeSleepTestSnapshot([
    { paneId: "w1:p_idle", label: "idle-app", status: "idle", stateChangeSeq: 2, revision: 2 },
    { paneId: "w1:p_review", label: "review-app", status: "done", completionSeq: 7, stateChangeSeq: 5, revision: 11 },
    { paneId: "w1:p_blocked", label: "blocked-app", status: "blocked", stateChangeSeq: 3, revision: 4 },
    { paneId: "w1:p_unread", label: "unread-done", status: "done", completionSeq: 9, stateChangeSeq: 6, revision: 14 },
    { paneId: "w1:p_working", label: "working-app", status: "working", stateChangeSeq: 4, revision: 8 },
  ]);

  // Seed timers: active/blocked/unread even with >48h age and sleeping: true must never be swallowed
  state.timers["w1:p_idle"] = { status: "idle", sinceMs: now - 30 * 60 * 1000 };
  state.timers["w1:p_review"] = { status: "done", sinceMs: now - 5 * 60 * 1000 };
  state.timers["w1:p_blocked"] = { status: "blocked", sinceMs: now - 48 * HOUR, sleeping: true, sleepingSinceMs: now - 10 * HOUR };
  state.timers["w1:p_unread"] = { status: "done", sinceMs: now - 48 * HOUR, sleeping: true, sleepingSinceMs: now - 10 * HOUR };
  state.timers["w1:p_working"] = { status: "working", sinceMs: now - 48 * HOUR, workingStartedMs: now - 48 * HOUR, sleeping: true };

  // 1) Manual sleep on idle -> sleeping with sleepReason === "manual"
  setAgentSleepingInDeck(state, snapshot.agents[0]!, now);
  assert.equal(state.timers["w1:p_idle"]!.sleeping, true);
  assert.equal(state.timers["w1:p_idle"]!.sleepingSinceMs, now);

  // 2) Manual sleep on review (unread done) -> marks seen (seenCompletionSeq & seenRevision) and sleeps
  setAgentSleepingInDeck(state, snapshot.agents[1]!, now);
  assert.equal(state.timers["w1:p_review"]!.sleeping, true);
  assert.equal(state.timers["w1:p_review"]!.seenCompletionSeq, 7);
  assert.equal(state.timers["w1:p_review"]!.seenRevision, 11);

  const items = buildDeckAgentItems(snapshot, state, new Map(), null, now);
  const byPane = new Map(items.map((x) => [x.paneId, x]));

  assert.equal(byPane.get("w1:p_idle")!.group, "sleeping");
  assert.equal(byPane.get("w1:p_idle")!.sleepReason, "manual");
  assert.equal(byPane.get("w1:p_review")!.group, "sleeping");
  assert.equal(byPane.get("w1:p_review")!.sleepReason, "manual");

  // 3) blocked / unread done / working are never swallowed by sleeping
  assert.equal(byPane.get("w1:p_blocked")!.group, "needs_you");
  assert.equal(byPane.get("w1:p_blocked")!.sleepReason, null);
  assert.equal(byPane.get("w1:p_unread")!.group, "review");
  assert.equal(byPane.get("w1:p_unread")!.sleepReason, null);
  assert.equal(byPane.get("w1:p_working")!.group, "working");
  assert.equal(byPane.get("w1:p_working")!.sleepReason, null);

  // 4) Wake a sleeping item whose original sinceMs is > 48h ago -> returns to idle, wokeAtMs resets 24h countdown
  state.timers["w1:p_idle"]!.sinceMs = now - 48 * HOUR;
  wakeAgentInDeck(state, "w1:p_idle", now);
  assert.equal(state.timers["w1:p_idle"]!.sleeping, undefined);
  assert.equal(state.timers["w1:p_idle"]!.sleepingSinceMs, undefined);
  assert.equal(state.timers["w1:p_idle"]!.wokeAtMs, now);

  const afterWake = buildDeckAgentItems(snapshot, state, new Map(), null, now + 1000);
  const woken = afterWake.find((x) => x.paneId === "w1:p_idle")!;
  assert.equal(woken.group, "idle");
  assert.equal(woken.sleepReason, null);

  // Still idle at 23h59m after wake, then auto-sleeps at >= 24h after wake
  const beforeThreshold = buildDeckAgentItems(snapshot, state, new Map(), null, now + 24 * HOUR - 60_000);
  assert.equal(beforeThreshold.find((x) => x.paneId === "w1:p_idle")!.group, "idle");
  const atThreshold = buildDeckAgentItems(snapshot, state, new Map(), null, now + 24 * HOUR);
  assert.equal(atThreshold.find((x) => x.paneId === "w1:p_idle")!.group, "sleeping");
  assert.equal(atThreshold.find((x) => x.paneId === "w1:p_idle")!.sleepReason, "auto");
});

test("24h auto-sleep threshold and HERDR_DECK_SLEEP_AFTER_HOURS env override", () => {
  const HOUR = 60 * 60 * 1000;
  const MIN = 60 * 1000;
  assert.equal(DEFAULT_SLEEP_AFTER_HOURS, 24);
  assert.equal(resolveSleepAfterMs({}), 24 * HOUR);
  assert.equal(resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "" }), 24 * HOUR);
  assert.equal(resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "not-a-number" }), 24 * HOUR);
  assert.equal(resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "0.5" }), 30 * MIN);
  assert.equal(resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "0" }), 0);
  assert.equal(resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "-4" }), 0);

  const now = 1_700_200_000_000;
  const snap = makeSleepTestSnapshot([
    { paneId: "w1:p_almost", label: "almost-24h", status: "idle" },
    { paneId: "w1:p_over", label: "over-24h", status: "idle" },
    { paneId: "w1:p_manual", label: "manual-sleep", status: "idle" },
  ]);
  const state = createEmptyState();
  state.timers["w1:p_almost"] = { status: "idle", sinceMs: now - (24 * HOUR - MIN) }; // 23h59m
  state.timers["w1:p_over"] = { status: "idle", sinceMs: now - 24 * HOUR }; // exactly 24h
  state.timers["w1:p_manual"] = { status: "idle", sinceMs: now - 5 * MIN, sleeping: true, sleepingSinceMs: now - 2 * MIN };

  // Default 24h threshold
  const defaultItems = buildDeckAgentItems(snap, state, new Map(), null, now, undefined, resolveSleepAfterMs({}));
  const defByPane = new Map(defaultItems.map((x) => [x.paneId, x]));
  assert.equal(defByPane.get("w1:p_almost")!.group, "idle");
  assert.equal(defByPane.get("w1:p_almost")!.sleepReason, null);
  assert.equal(defByPane.get("w1:p_over")!.group, "sleeping");
  assert.equal(defByPane.get("w1:p_over")!.sleepReason, "auto");
  assert.equal(defByPane.get("w1:p_manual")!.group, "sleeping");
  assert.equal(defByPane.get("w1:p_manual")!.sleepReason, "manual");

  // Fractional override (0.5h = 30m): both 23h59m and 24h auto-sleep
  const halfHourMs = resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "0.5" });
  const halfHourItems = buildDeckAgentItems(snap, state, new Map(), null, now, undefined, halfHourMs);
  assert.equal(halfHourItems.find((x) => x.paneId === "w1:p_almost")!.group, "sleeping");
  assert.equal(halfHourItems.find((x) => x.paneId === "w1:p_almost")!.sleepReason, "auto");

  // Disabled (0): even 24h+ stays idle, while manual sleeping still sleeps
  const disabledItems = buildDeckAgentItems(snap, state, new Map(), null, now, undefined, resolveSleepAfterMs({ HERDR_DECK_SLEEP_AFTER_HOURS: "0" }));
  assert.equal(disabledItems.find((x) => x.paneId === "w1:p_over")!.group, "idle");
  assert.equal(disabledItems.find((x) => x.paneId === "w1:p_over")!.sleepReason, null);
  assert.equal(disabledItems.find((x) => x.paneId === "w1:p_manual")!.group, "sleeping");
  assert.equal(disabledItems.find((x) => x.paneId === "w1:p_manual")!.sleepReason, "manual");
});

test("5-tier group priority and descending sinceMs ordering inside sleeping group", () => {
  const HOUR = 60 * 60 * 1000;
  const now = 1_700_300_000_000;
  const snap = makeSleepTestSnapshot([
    { paneId: "w1:p_sleep_old", label: "sleep-oldest", status: "idle" },
    { paneId: "w1:p_idle", label: "hot-idle", status: "idle" },
    { paneId: "w1:p_sleep_mid", label: "sleep-mid", status: "idle" },
    { paneId: "w1:p_working", label: "working-one", status: "working" },
    { paneId: "w1:p_review", label: "review-one", status: "done", completionSeq: 2 },
    { paneId: "w1:p_blocked", label: "blocked-one", status: "blocked" },
    { paneId: "w1:p_sleep_new", label: "sleep-newest", status: "idle" },
  ]);

  const state = createEmptyState();
  state.timers["w1:p_blocked"] = { status: "blocked", sinceMs: now - 10_000 };
  state.timers["w1:p_review"] = { status: "done", sinceMs: now - 20_000 };
  state.timers["w1:p_working"] = { status: "working", sinceMs: now - 30_000, workingStartedMs: now - 30_000 };
  state.timers["w1:p_idle"] = { status: "idle", sinceMs: now - 40_000 };
  state.timers["w1:p_sleep_old"] = { status: "idle", sinceMs: now - 96 * HOUR };
  state.timers["w1:p_sleep_mid"] = { status: "idle", sinceMs: now - 36 * HOUR };
  state.timers["w1:p_sleep_new"] = { status: "idle", sinceMs: now - 2 * HOUR, sleeping: true, sleepingSinceMs: now - 1000 };

  const items = buildDeckAgentItems(snap, state, new Map(), null, now);
  assert.deepEqual(
    items.map((x) => [x.paneId, x.group]),
    [
      ["w1:p_blocked", "needs_you"],
      ["w1:p_review", "review"],
      ["w1:p_working", "working"],
      ["w1:p_idle", "idle"],
      ["w1:p_sleep_new", "sleeping"],
      ["w1:p_sleep_mid", "sleeping"],
      ["w1:p_sleep_old", "sleeping"],
    ],
  );
});

test("wake rules: markAgentSeenInDeck does not wake, working transition wakes, and remote reconcile handles seq advancement without migration false-wake", () => {
  const HOUR = 60 * 60 * 1000;
  const now = 1_700_400_000_000;
  const state = createEmptyState();

  // 1) markAgentSeenInDeck does NOT clear sleeping and does NOT update wokeAtMs
  state.timers["w1:p1"] = {
    status: "done",
    sinceMs: now - 30 * HOUR,
    sleeping: true,
    sleepingSinceMs: now - 5 * HOUR,
    wokeAtMs: now - 40 * HOUR,
  };
  markAgentSeenInDeck(
    state,
    { pane_id: "w1:p1", agent_status: "done", completion_seq: 3, revision: 12 },
    now,
  );
  assert.equal(state.timers["w1:p1"]!.sleeping, true);
  assert.equal(state.timers["w1:p1"]!.sleepingSinceMs, now - 5 * HOUR);
  assert.equal(state.timers["w1:p1"]!.wokeAtMs, now - 40 * HOUR);

  // 2) Non-working status transition preserves sleeping & wokeAtMs
  recordAgentStatusTransition(state, "w1:p1", "idle", now + 1000);
  assert.equal(state.timers["w1:p1"]!.sleeping, true);
  assert.equal(state.timers["w1:p1"]!.wokeAtMs, now - 40 * HOUR);

  // 3) recordAgentStatusTransition(..., "working") clears sleeping/sleepingSinceMs and refreshes wokeAtMs
  recordAgentStatusTransition(state, "w1:p1", "working", now + 2000);
  assert.equal(state.timers["w1:p1"]!.sleeping, undefined);
  assert.equal(state.timers["w1:p1"]!.sleepingSinceMs, undefined);
  assert.equal(state.timers["w1:p1"]!.wokeAtMs, now + 2000);

  // Same-status working transition when sleeping was somehow set still clears sleeping & updates wokeAtMs
  state.timers["w1:p1"]!.sleeping = true;
  state.timers["w1:p1"]!.sleepingSinceMs = now + 2500;
  recordAgentStatusTransition(state, "w1:p1", "working", now + 3000);
  assert.equal(state.timers["w1:p1"]!.sleeping, undefined);
  assert.equal(state.timers["w1:p1"]!.sleepingSinceMs, undefined);
  assert.equal(state.timers["w1:p1"]!.wokeAtMs, now + 3000);

  // 4) Remote SSH machine reconcile: migration backfill does NOT false-wake
  const remoteKey = makeAgentTimerKey("w1:p_remote", "m-tokyo");
  state.timers[remoteKey] = {
    status: "idle",
    sinceMs: now - 30 * HOUR,
    sleeping: true,
    sleepingSinceMs: now - 10 * HOUR,
    // Old deck-state.json has no lastStateChangeSeq / lastCompletionSeq
  };

  const snapInitial = makeSleepTestSnapshot([
    { paneId: "w1:p_remote", label: "remote-box", status: "idle", stateChangeSeq: 10, completionSeq: 4, revision: 20 },
  ]);
  reconcileTimersWithSnapshot(state, snapInitial, now, "m-tokyo");
  assert.equal(state.timers[remoteKey]!.sleeping, true, "backfilling seqs on migration must not wake sleeping agent");
  assert.equal(state.timers[remoteKey]!.lastStateChangeSeq, 10);
  assert.equal(state.timers[remoteKey]!.lastCompletionSeq, 4);

  // 5) Remote state_change_seq advances -> auto-wakes & updates baseline
  const snapStateSeqAdvanced = makeSleepTestSnapshot([
    { paneId: "w1:p_remote", label: "remote-box", status: "idle", stateChangeSeq: 11, completionSeq: 4, revision: 21 },
  ]);
  reconcileTimersWithSnapshot(state, snapStateSeqAdvanced, now + 5000, "m-tokyo");
  assert.equal(state.timers[remoteKey]!.sleeping, undefined);
  assert.equal(state.timers[remoteKey]!.sleepingSinceMs, undefined);
  assert.equal(state.timers[remoteKey]!.wokeAtMs, now + 5000);
  assert.equal(state.timers[remoteKey]!.lastStateChangeSeq, 11);

  // 6) Remote completion_seq advances -> auto-wakes & updates baseline
  state.timers[remoteKey]!.sleeping = true;
  state.timers[remoteKey]!.sleepingSinceMs = now + 6000;
  const snapCompSeqAdvanced = makeSleepTestSnapshot([
    { paneId: "w1:p_remote", label: "remote-box", status: "idle", stateChangeSeq: 11, completionSeq: 5, revision: 22 },
  ]);
  reconcileTimersWithSnapshot(state, snapCompSeqAdvanced, now + 10_000, "m-tokyo");
  assert.equal(state.timers[remoteKey]!.sleeping, undefined);
  assert.equal(state.timers[remoteKey]!.wokeAtMs, now + 10_000);
  assert.equal(state.timers[remoteKey]!.lastCompletionSeq, 5);

  // 7) Remote agent_status === "working" -> auto-wakes
  state.timers[remoteKey]!.sleeping = true;
  state.timers[remoteKey]!.sleepingSinceMs = now + 11_000;
  const snapWorking = makeSleepTestSnapshot([
    { paneId: "w1:p_remote", label: "remote-box", status: "working", stateChangeSeq: 11, completionSeq: 5, revision: 23 },
  ]);
  reconcileTimersWithSnapshot(state, snapWorking, now + 15_000, "m-tokyo");
  assert.equal(state.timers[remoteKey]!.sleeping, undefined);
  assert.equal(state.timers[remoteKey]!.wokeAtMs, now + 15_000);
});

test("renderScreen & getVisibleItems handle collapsed/expanded SLEEPING group, top bar badge, empty state, and cheatsheet", () => {
  const HOUR = 60 * 60 * 1000;
  const now = 1_700_500_000_000;
  const cols = 112;
  const rows = 26;

  const hotIdleItem: DeckAgentItem = {
    itemKey: "w1:p1",
    machineId: null,
    machineLabel: null,
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    workspaceLabel: "misc",
    workspaceNumber: 1,
    tabLabel: "main",
    paneLabel: "hot-agent",
    primaryTitle: "hot-agent",
    branch: "main",
    cwd: "/repo/hot",
    agentKind: "claude",
    agentDisplayName: "claude",
    rawStatus: "idle",
    effectiveStatus: "idle",
    group: "idle",
    sleepReason: null,
    sinceMs: now - 5 * 60 * 1000,
    summary: "Idle at prompt",
    completionSeq: null,
    stateChangeSeq: 1,
    revision: 1,
    focusedInHerdr: true,
  };

  const sleepingManualItem: DeckAgentItem = {
    ...hotIdleItem,
    itemKey: "w1:p2",
    paneId: "w1:p2",
    paneLabel: "manual-sleeper",
    primaryTitle: "manual-sleeper",
    group: "sleeping",
    sleepReason: "manual",
    sinceMs: now - 10 * 60 * 1000,
    focusedInHerdr: false,
  };

  const sleepingAutoItem: DeckAgentItem = {
    ...hotIdleItem,
    itemKey: "w1:p3",
    paneId: "w1:p3",
    paneLabel: "auto-sleeper",
    primaryTitle: "auto-sleeper",
    group: "sleeping",
    sleepReason: "auto",
    sinceMs: now - 72 * HOUR,
    focusedInHerdr: false,
  };

  const extractRows = (frame: string): string[] =>
    [...frame.matchAll(/\x1b\[(\d+);1H([\s\S]*?)\x1b\[K/g)].map((m) => stripAnsi(m[2]!));

  const baseRenderState = {
    cols,
    rows,
    items: [hotIdleItem, sleepingManualItem, sleepingAutoItem],
    selectedItemKey: "w1:p1",
    focusMode: "list" as const,
    filterTab: "all" as const,
    showIdle: true,
    showSleeping: false,
    showHelp: false,
    previewText: "Ready.",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info" as const,
    spinnerTick: 0,
    nowMs: now,
  };

  // 1) Collapsed by default (showSleeping = false): hides sleeping items, top bar counts only hot idle + shows ☾ 2 badge, bottom shows fold hint
  assert.deepEqual(
    getVisibleItems(baseRenderState).map((x) => x.itemKey),
    ["w1:p1"],
  );
  const collapsedFrame = renderScreen(baseRenderState);
  const collapsedLines = extractRows(collapsedFrame);
  assert.equal(collapsedLines.length, rows);
  for (const [idx, line] of collapsedLines.entries()) {
    assert.equal(visibleWidth(line), cols, `collapsed row ${idx} width mismatch: "${line}"`);
  }
  const collapsedText = collapsedLines.join("\n");
  assert.ok(collapsedText.includes("○ 1 空闲"), "top bar should count only hot idle");
  assert.ok(collapsedText.includes("☾ 2"), "top bar should show muted sleeping badge");
  assert.ok(collapsedText.includes("SLEEPING (2) · [S] 展开"), "bottom should show collapsed sleeping hint");
  assert.ok(!collapsedText.includes("manual-sleeper"), "sleeping cards should be hidden when collapsed");

  // 2) Only sleeping items exist + showSleeping = false -> empty state hint
  const onlySleepingState = {
    ...baseRenderState,
    items: [sleepingManualItem, sleepingAutoItem],
    selectedItemKey: null,
  };
  assert.deepEqual(getVisibleItems(onlySleepingState), []);
  const emptyFrame = renderScreen(onlySleepingState);
  const emptyLines = extractRows(emptyFrame);
  assert.equal(emptyLines.length, rows);
  for (const [idx, line] of emptyLines.entries()) {
    assert.equal(visibleWidth(line), cols, `empty-sleeping row ${idx} width mismatch: "${line}"`);
  }
  assert.ok(emptyLines.join("\n").includes("按 [S] 展开 2 个休眠 Session"));

  // 3) Expanded (showSleeping = true): renders ☾ SLEEPING (2) group header and sleeping cards
  const expandedState = { ...baseRenderState, showSleeping: true };
  assert.deepEqual(
    getVisibleItems(expandedState).map((x) => x.itemKey),
    ["w1:p1", "w1:p2", "w1:p3"],
  );
  const expandedFrame = renderScreen(expandedState);
  const expandedLines = extractRows(expandedFrame);
  assert.equal(expandedLines.length, rows);
  for (const [idx, line] of expandedLines.entries()) {
    assert.equal(visibleWidth(line), cols, `expanded row ${idx} width mismatch: "${line}"`);
  }
  const expandedText = expandedLines.join("\n");
  assert.ok(expandedText.includes("☾ SLEEPING (2)"), "expanded view should render SLEEPING group header");
  assert.ok(expandedText.includes("manual-sleeper"), "expanded view should render manual sleeping card");
  assert.ok(expandedText.includes("auto-sleeper"), "expanded view should render auto sleeping card");

  // 4) Cheatsheet includes s and S shortcuts
  const helpFrame = renderScreen({ ...baseRenderState, showHelp: true });
  const helpLines = extractRows(helpFrame);
  assert.equal(helpLines.length, rows);
  for (const [idx, line] of helpLines.entries()) {
    assert.equal(visibleWidth(line), cols, `help row ${idx} width mismatch: "${line}"`);
  }
  const helpText = helpLines.join("\n");
  assert.ok(helpText.includes("休眠 / 唤醒"), "cheatsheet should document s shortcut");
  assert.ok(helpText.includes("SLEEPING"), "cheatsheet should document S shortcut");
});

function makeDeckItem(overrides: Partial<DeckAgentItem> = {}): DeckAgentItem {
  return {
    itemKey: "w1:p1",
    machineId: null,
    machineLabel: null,
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    workspaceLabel: "misc",
    workspaceNumber: 1,
    tabLabel: "main",
    paneLabel: "idle-agent",
    primaryTitle: "idle-agent",
    branch: "main",
    cwd: "/repo/misc",
    agentKind: "claude",
    agentDisplayName: "claude",
    rawStatus: "idle",
    effectiveStatus: "idle",
    group: "idle",
    sleepReason: null,
    sinceMs: 1_000,
    summary: "Idle at prompt",
    completionSeq: null,
    stateChangeSeq: 1,
    revision: 1,
    focusedInHerdr: false,
    ...overrides,
  };
}

test("canCloseIdleAgent & getCloseAgentBlockedMessage cover all 5 groups and edge states", () => {
  // Allowed: idle, reviewed done->idle, unknown->idle, manual/auto sleeping
  assert.equal(canCloseIdleAgent({ group: "idle", rawStatus: "idle" }), true);
  assert.equal(canCloseIdleAgent({ group: "idle", rawStatus: "done" }), true);
  assert.equal(canCloseIdleAgent({ group: "idle", rawStatus: "unknown" }), true);
  assert.equal(canCloseIdleAgent({ group: "sleeping", rawStatus: "idle" }), true);
  assert.equal(canCloseIdleAgent({ group: "sleeping", rawStatus: "done" }), true);
  assert.equal(canCloseIdleAgent({ group: "sleeping", rawStatus: "unknown" }), true);

  // Disallowed: working, needs_you, review, plus defensive rawStatus working/blocked
  assert.equal(canCloseIdleAgent({ group: "working", rawStatus: "working" }), false);
  assert.equal(canCloseIdleAgent({ group: "needs_you", rawStatus: "blocked" }), false);
  assert.equal(canCloseIdleAgent({ group: "review", rawStatus: "done" }), false);
  assert.equal(canCloseIdleAgent({ group: "idle", rawStatus: "working" }), false);
  assert.equal(canCloseIdleAgent({ group: "sleeping", rawStatus: "blocked" }), false);

  assert.equal(
    getCloseAgentBlockedMessage({ group: "working", rawStatus: "working" }),
    "运行中的 Agent 不可一键关闭",
  );
  assert.equal(
    getCloseAgentBlockedMessage({ group: "idle", rawStatus: "working" }),
    "运行中的 Agent 不可一键关闭",
  );
  assert.equal(
    getCloseAgentBlockedMessage({ group: "needs_you", rawStatus: "blocked" }),
    "阻塞待审批的 Agent 不可一键关闭",
  );
  assert.equal(
    getCloseAgentBlockedMessage({ group: "sleeping", rawStatus: "blocked" }),
    "阻塞待审批的 Agent 不可一键关闭",
  );
  assert.equal(
    getCloseAgentBlockedMessage({ group: "review", rawStatus: "done" }),
    "待审阅的 Agent 请先按 [m] 标为已阅后再按 [X] 关闭",
  );
  assert.equal(
    getCloseAgentBlockedMessage({ group: "idle", rawStatus: "idle" }),
    "仅空闲或休眠中的 Agent 支持 [X] 一键关闭",
  );
});

test("parseAgentGetCliJson, HerdrSocketClient.getAgent, & isAgentNotFoundError handle JSON shapes and error codes", async () => {
  const sampleAgent: AgentInfo = {
    pane_id: "w1:pA",
    terminal_id: "term_1",
    workspace_id: "w1",
    tab_id: "w1:t1",
    focused: false,
    revision: 74,
    agent: "agy",
    agent_status: "done",
    completion_seq: 1402,
    state_change_seq: 1402,
  };

  assert.deepEqual(
    parseAgentGetCliJson(JSON.stringify({ id: "cli:agent:get", result: { type: "agent_info", agent: sampleAgent } })),
    sampleAgent,
  );
  assert.deepEqual(
    parseAgentGetCliJson(JSON.stringify({ type: "agent_info", agent: sampleAgent })),
    sampleAgent,
  );
  assert.deepEqual(
    parseAgentGetCliJson(JSON.stringify({ result: sampleAgent })),
    sampleAgent,
  );
  assert.deepEqual(
    parseAgentGetCliJson(JSON.stringify(sampleAgent)),
    sampleAgent,
  );

  // Socket client getAgent unwraps { type: "agent_info", agent } and tolerates unwrapped AgentInfo even when agent === "agy"
  const socketClient = new HerdrSocketClient("/tmp/unused.sock");
  (socketClient as unknown as { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }).request = async (
    method,
    params,
  ) => {
    assert.equal(method, "agent.get");
    assert.deepEqual(params, { target: "w1:pA" });
    return { type: "agent_info", agent: sampleAgent };
  };
  assert.deepEqual(await socketClient.getAgent("w1:pA"), sampleAgent);

  (socketClient as unknown as { request: () => Promise<unknown> }).request = async () => sampleAgent;
  assert.deepEqual(await socketClient.getAgent("w1:pA"), sampleAgent);

  // Socket client getAgent fails closed on empty / array / null / invalid payloads
  for (const invalidPayload of [{}, [], null, { agent: "agy" }, { agent: { pane_id: "w1:pA" } }]) {
    (socketClient as unknown as { request: () => Promise<unknown> }).request = async () => invalidPayload;
    await assert.rejects(() => socketClient.getAgent("w1:pA"), /Invalid agent\.get RPC response/);
  }

  assert.throws(
    () =>
      parseAgentGetCliJson(
        JSON.stringify({
          error: { code: "agent_not_found", message: "agent target w1:p9 not found" },
          id: "cli:agent:get",
        }),
      ),
    (err: unknown) => err instanceof HerdrCliError && err.code === "agent_not_found" && isAgentNotFoundError(err),
  );
  assert.throws(() => parseAgentGetCliJson("{}"), /Invalid agent\.get CLI JSON/);
  assert.throws(() => parseAgentGetCliJson("null"), /Invalid agent\.get CLI JSON/);
  assert.throws(() => parseAgentGetCliJson("[]"), /Invalid agent\.get CLI JSON/);

  assert.equal(isAgentNotFoundError(new HerdrRpcError("agent_not_found", "not found")), true);
  assert.equal(isAgentNotFoundError(new HerdrRpcError("pane_not_found", "gone")), true);
  assert.equal(isAgentNotFoundError(new HerdrRpcError("not_found", "missing")), true);
  assert.equal(isAgentNotFoundError(new Error("no active agent in pane")), true);
  assert.equal(isAgentNotFoundError(new Error("no agent")), true);
  assert.equal(isAgentNotFoundError(new Error("agent target w1:p1 not found")), true);
  assert.equal(isAgentNotFoundError(new Error("pane w1:p1 not found")), true);
  assert.equal(isAgentNotFoundError(new Error("agent w1:p1 has exited")), true);
  assert.equal(isAgentNotFoundError(new Error("ETIMEDOUT")), false);

  // 5 adversarial negative cases that must NEVER be misclassified as agent_not_found / already_exited
  const nonAgentNotFoundErrors = [
    "zsh:1: command not found: herdr agent get w1:p1",
    "sh: 1: herdr agent get w1:p1: not found",
    "SSH authentication agent socket not found",
    "error: machine 'agent-box' not found",
    "error: socket not found for agent command",
  ];
  for (const msg of nonAgentNotFoundErrors) {
    assert.equal(
      isAgentNotFoundError(new Error(msg)),
      false,
      `expected isAgentNotFoundError false for: ${msg}`,
    );
    assert.equal(
      classifyHerdrCliErrorCode(msg, "", msg),
      "cli_error",
      `expected classifyHerdrCliErrorCode "cli_error" for: ${msg}`,
    );
  }

  // SSH warning banner preceding CLI JSON error still extracts structured error code
  const sshPrefixedStderr =
    "Warning: Permanently added '10.0.0.5' (ED25519) to the list of known hosts.";
  const cliErrJson =
    '{"error":{"code":"agent_not_found","message":"agent target w1:p1 not found"},"id":"cli:agent:get"}';
  const sshCombined = `${sshPrefixedStderr}\n${cliErrJson}`;
  assert.equal(
    classifyHerdrCliErrorCode(sshCombined, cliErrJson, sshPrefixedStderr),
    "agent_not_found",
  );
  assert.equal(
    classifyHerdrCliErrorCode(sshCombined, "", sshCombined),
    "agent_not_found",
  );
});

test("closeIdleAgent orchestrates live pre-check, ctrl+d send (no pane.send_keys), concurrency lock, and fail-closed errors", async () => {
  let paneSendKeysCalls = 0;

  // 1) Local idle sends ctrl+d via sendAgentKeys only
  {
    const sent: Array<{ itemKey: string; keys: string[] }> = [];
    const closingKeys = new Set<string>();
    const item = makeDeckItem({ itemKey: "w1:p1", paneId: "w1:p1", group: "idle", rawStatus: "idle" });
    const res = await closeIdleAgent(item, {
      closingKeys,
      getAgent: async () => ({ agent_status: "idle", completion_seq: null }),
      sendAgentKeys: async (target, keys) => {
        sent.push({ itemKey: target.itemKey, keys });
      },
    });
    assert.deepEqual(res, { outcome: "sent" });
    assert.deepEqual(sent, [{ itemKey: "w1:p1", keys: [CLOSE_AGENT_KEY] }]);
    assert.equal(closingKeys.size, 0);
    assert.equal(paneSendKeysCalls, 0);
  }

  // 2) Remote sleeping sends ctrl+d
  {
    const sent: Array<{ machineId?: string | null; paneId: string; keys: string[] }> = [];
    const closingKeys = new Set<string>();
    const item = makeDeckItem({
      itemKey: "m-tokyo::w2:p3",
      machineId: "m-tokyo",
      machineLabel: "soltokyo",
      paneId: "w2:p3",
      group: "sleeping",
      sleepReason: "auto",
      rawStatus: "idle",
    });
    const res = await closeIdleAgent(item, {
      closingKeys,
      getAgent: async () => ({ agent_status: "idle", completion_seq: 12 }),
      sendAgentKeys: async (target, keys) => {
        sent.push({ machineId: target.machineId, paneId: target.paneId, keys });
      },
    });
    assert.deepEqual(res, { outcome: "sent" });
    assert.deepEqual(sent, [{ machineId: "m-tokyo", paneId: "w2:p3", keys: ["ctrl+d"] }]);
  }

  // 3) Reviewed item (rawStatus: "done", group: "idle", unchanged completion_seq) is allowed
  {
    let sendCount = 0;
    const item = makeDeckItem({
      group: "idle",
      rawStatus: "done",
      effectiveStatus: "idle",
      completionSeq: 7,
    });
    const res = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: 7 }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(res, { outcome: "sent" });
    assert.equal(sendCount, 1);
  }

  // 4) Live pre-check detects status changed to working / blocked / newer completion_seq -> aborts without sending
  for (const [live, expectedStatus] of [
    [{ agent_status: "working" as const, completion_seq: null }, "working"],
    [{ agent_status: "blocked" as const, completion_seq: null }, "blocked"],
    [{ agent_status: "done" as const, completion_seq: 8 }, "done"],
  ] as const) {
    let sendCount = 0;
    const item = makeDeckItem({
      group: "idle",
      rawStatus: "done",
      effectiveStatus: "idle",
      completionSeq: 7,
    });
    const res = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => live,
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(res, { outcome: "status_changed", liveStatus: expectedStatus });
    assert.equal(sendCount, 0);
  }

  // 4b) Idle item with null completionSeq aborts if live turns done (with or without completion_seq)
  {
    let sendCount = 0;
    const item = makeDeckItem({ group: "idle", rawStatus: "idle", completionSeq: null });
    const resWithSeq = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: 1 }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(resWithSeq, { outcome: "status_changed", liveStatus: "done" });

    const resWithoutSeq = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: null }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(resWithoutSeq, { outcome: "status_changed", liveStatus: "done" });
    assert.equal(sendCount, 0);
  }

  // 4c) Reviewed item (rawStatus: "done", group: "idle") aborts when unseq done advances revision or drops completion_seq
  {
    let sendCount = 0;
    const unseqReviewed = makeDeckItem({
      group: "idle",
      rawStatus: "done",
      effectiveStatus: "idle",
      completionSeq: null,
      revision: 10,
    });
    const resSameRev = await closeIdleAgent(unseqReviewed, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: null, revision: 10 }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(resSameRev, { outcome: "sent" });
    assert.equal(sendCount, 1);

    const resHigherRev = await closeIdleAgent(unseqReviewed, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: null, revision: 11 }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(resHigherRev, { outcome: "status_changed", liveStatus: "done" });

    const seqReviewed = makeDeckItem({
      group: "idle",
      rawStatus: "done",
      effectiveStatus: "idle",
      completionSeq: 7,
      revision: 10,
    });
    const resDroppedSeq = await closeIdleAgent(seqReviewed, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "done", completion_seq: null, revision: 10 }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.deepEqual(resDroppedSeq, { outcome: "status_changed", liveStatus: "done" });
    assert.equal(sendCount, 1);
  }

  // 4d) Unrecognized / missing live agent_status fails closed -> error without sending ctrl+d
  for (const weirdStatus of [undefined, "paused", "initializing"] as const) {
    let sendCount = 0;
    const res = await closeIdleAgent(makeDeckItem(), {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: weirdStatus as unknown as AgentInfo["agent_status"], completion_seq: null }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.equal(res.outcome, "error");
    assert.equal(sendCount, 0);
  }

  // 4e) onSent runs synchronously before closingKeys is released (zero-gap cooldown handoff)
  {
    const closingKeys = new Set<string>();
    const item = makeDeckItem({ itemKey: "w1:p_handoff" });
    let sawLockActiveInOnSent = false;
    const res = await closeIdleAgent(item, {
      closingKeys,
      getAgent: async () => ({ agent_status: "idle", completion_seq: null }),
      sendAgentKeys: async () => {},
      onSent: (sentItem) => {
        sawLockActiveInOnSent = closingKeys.has(sentItem.itemKey);
      },
    });
    assert.deepEqual(res, { outcome: "sent" });
    assert.equal(sawLockActiveInOnSent, true);
    assert.equal(closingKeys.has(item.itemKey), false);
  }

  // 5) Pre-check or sendAgentKeys returns agent_not_found -> already_exited, zero pane.send_keys fallback
  {
    let sendCount = 0;
    const item = makeDeckItem();
    const resPre = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => {
        throw new HerdrRpcError("agent_not_found", "agent target w1:p1 not found");
      },
      sendAgentKeys: async () => {
        sendCount += 1;
        paneSendKeysCalls += 1;
      },
    });
    assert.deepEqual(resPre, { outcome: "already_exited" });
    assert.equal(sendCount, 0);
    assert.equal(paneSendKeysCalls, 0);

    const resSend = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => ({ agent_status: "idle", completion_seq: null }),
      sendAgentKeys: async () => {
        throw new HerdrCliError("agent_not_found", "agent target w1:p1 not found");
      },
    });
    assert.deepEqual(resSend, { outcome: "already_exited" });
    assert.equal(paneSendKeysCalls, 0);
  }

  // 6) Live pre-check transient / network error -> fail-closed error, never blindly sends ctrl+d
  {
    let sendCount = 0;
    const item = makeDeckItem();
    const res = await closeIdleAgent(item, {
      closingKeys: new Set<string>(),
      getAgent: async () => {
        throw new Error("Herdr socket request timed out: agent.get");
      },
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    assert.equal(res.outcome, "error");
    assert.match((res as { outcome: "error"; message: string }).message, /timed out/);
    assert.equal(sendCount, 0);
  }

  // 7) Concurrent re-entrancy on same itemKey -> second returns in_flight, only 1 ctrl+d sent
  {
    const closingKeys = new Set<string>();
    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let sendCount = 0;
    const item = makeDeckItem({ itemKey: "w1:p_dup" });

    const p1 = closeIdleAgent(item, {
      closingKeys,
      getAgent: async () => {
        await gate;
        return { agent_status: "idle", completion_seq: null };
      },
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });
    const p2 = closeIdleAgent(item, {
      closingKeys,
      getAgent: async () => ({ agent_status: "idle", completion_seq: null }),
      sendAgentKeys: async () => {
        sendCount += 1;
      },
    });

    assert.deepEqual(await p2, { outcome: "in_flight" });
    releaseGet();
    assert.deepEqual(await p1, { outcome: "sent" });
    assert.equal(sendCount, 1);
    assert.equal(closingKeys.size, 0);
  }

  // 8) Blocked by state returns blocked_by_state without calling getAgent or sendAgentKeys
  {
    let getCalled = 0;
    let sendCalled = 0;
    const res = await closeIdleAgent(
      makeDeckItem({ group: "review", rawStatus: "done", effectiveStatus: "done" }),
      {
        closingKeys: new Set<string>(),
        getAgent: async () => {
          getCalled += 1;
          return { agent_status: "done", completion_seq: 1 };
        },
        sendAgentKeys: async () => {
          sendCalled += 1;
        },
      },
    );
    assert.deepEqual(res, {
      outcome: "blocked_by_state",
      message: "待审阅的 Agent 请先按 [m] 标为已阅后再按 [X] 关闭",
    });
    assert.equal(getCalled, 0);
    assert.equal(sendCalled, 0);
  }
});

test("resolveSelectionAfterRemoval handles middle, last, single, and surviving items", () => {
  assert.equal(resolveSelectionAfterRemoval(["a", "b", "c"], "b", ["a", "c"]), "c");
  assert.equal(resolveSelectionAfterRemoval(["a", "b", "c"], "c", ["a", "b"]), "b");
  assert.equal(resolveSelectionAfterRemoval(["a"], "a", []), null);
  assert.equal(resolveSelectionAfterRemoval(["a", "b"], "a", ["a", "b"]), "a");
  assert.equal(resolveSelectionAfterRemoval(["b"], "a", ["b", "c"]), "b");
});

test("parseTerminalInput parses uppercase X as char X", () => {
  const events = parseTerminalInput(Buffer.from("X"));
  assert.deepEqual(events, [{ kind: "char", value: "X" }]);
  assert.equal(toHerdrKeySpec(events[0]!), "X");
});

test("renderScreen renders [X] 关闭 contextually for local/remote idle & sleeping items and keeps 26-row cheatsheet border intact", () => {
  const cols = 112;
  const rows = 26;
  const extractRows = (frame: string): string[] =>
    [...frame.matchAll(/\x1b\[(\d+);1H([\s\S]*?)\x1b\[K/g)].map((m) => stripAnsi(m[2]!));

  const localIdle = makeDeckItem({ itemKey: "w1:p1", paneId: "w1:p1", group: "idle", rawStatus: "idle" });
  const remoteSleeping = makeDeckItem({
    itemKey: "m-tokyo::w1:p2",
    machineId: "m-tokyo",
    machineLabel: "soltokyo",
    paneId: "w1:p2",
    paneLabel: "sleep-remote",
    primaryTitle: "sleep-remote",
    group: "sleeping",
    sleepReason: "manual",
    rawStatus: "idle",
  });
  const workingItem = makeDeckItem({
    itemKey: "w1:p3",
    paneId: "w1:p3",
    paneLabel: "worker",
    primaryTitle: "worker",
    group: "working",
    rawStatus: "working",
    effectiveStatus: "working",
  });
  const blockedItem = makeDeckItem({
    itemKey: "w1:p4",
    paneId: "w1:p4",
    paneLabel: "blocker",
    primaryTitle: "blocker",
    group: "needs_you",
    rawStatus: "blocked",
    effectiveStatus: "blocked",
  });

  const baseState = {
    cols,
    rows,
    items: [blockedItem, workingItem, localIdle, remoteSleeping],
    selectedItemKey: localIdle.itemKey,
    focusMode: "list" as const,
    filterTab: "all" as const,
    showIdle: true,
    showSleeping: true,
    showHelp: false,
    previewText: "Ready.",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info" as const,
    spinnerTick: 0,
    nowMs: 10_000,
  };

  // 1) Local idle selected -> shows [X] 关闭 in inline box & footer bar
  const localLines = extractRows(renderScreen(baseState));
  assert.equal(localLines.length, rows);
  for (const [idx, line] of localLines.entries()) {
    assert.equal(visibleWidth(line), cols, `localIdle row ${idx} width mismatch: "${line}"`);
  }
  const localText = localLines.join("\n");
  assert.ok(localText.includes("[r] 输入 · [R] 重命名 · [X] 关闭 · [Enter] 进终端"));
  assert.ok(localText.includes("[X] 关闭"));
  assert.ok(!localLines[rows - 1]!.includes("[y/n] 审批"));

  // 2) Remote sleeping selected -> shows [X] 关闭 + remote hint in inline box & footer bar
  const remoteLines = extractRows(
    renderScreen({ ...baseState, showRemote: true, selectedItemKey: remoteSleeping.itemKey }),
  );
  assert.equal(remoteLines.length, rows);
  for (const [idx, line] of remoteLines.entries()) {
    assert.equal(visibleWidth(line), cols, `remoteSleeping row ${idx} width mismatch: "${line}"`);
  }
  const remoteText = remoteLines.join("\n");
  assert.ok(remoteText.includes("[r] 输入 · [R] 重命名 · [X] 关闭 · 远端仅原地操作"));
  assert.ok(remoteLines[rows - 1]!.includes("[X] 关闭"));

  // 3) Working & needs_you selected -> do NOT show [X] 关闭
  for (const nonClosable of [workingItem, blockedItem]) {
    const lines = extractRows(renderScreen({ ...baseState, selectedItemKey: nonClosable.itemKey }));
    assert.equal(lines.length, rows);
    for (const [idx, line] of lines.entries()) {
      assert.equal(visibleWidth(line), cols, `nonClosable row ${idx} width mismatch: "${line}"`);
    }
    const txt = lines.join("\n");
    assert.ok(!txt.includes("[X] 关闭"), `${nonClosable.group} should not show [X] 关闭`);
    assert.ok(lines[rows - 1]!.includes("[y/n] 审批"));
  }

  // 4) Cheatsheet at rows = 26 includes X (Shift+x) AND keeps full bottom rounded border intact
  const helpLines = extractRows(renderScreen({ ...baseState, showHelp: true }));
  assert.equal(helpLines.length, rows);
  for (const [idx, line] of helpLines.entries()) {
    assert.equal(visibleWidth(line), cols, `help row ${idx} width mismatch: "${line}"`);
  }
  const helpBody = helpLines.slice(1, rows - 1);
  assert.ok(helpBody.some((l) => l.includes("X (Shift+x)") && l.includes("关闭空闲 / 休眠 Agent")));
  assert.ok(helpBody.some((l) => l.includes("╭") && l.includes("╮")), "expected cheatsheet top border");
  assert.ok(helpBody.some((l) => l.includes("╰") && l.includes("╯")), "expected cheatsheet bottom border");

  // 5) Mid-width default cols = 100 & narrow split cols = 82 preserve [X] 关闭 in inline rightTag
  for (const testCols of [100, 82]) {
    const localMidLines = extractRows(renderScreen({ ...baseState, cols: testCols, selectedItemKey: localIdle.itemKey }));
    assert.equal(localMidLines.length, rows);
    for (const [idx, line] of localMidLines.entries()) {
      assert.equal(visibleWidth(line), testCols, `cols=${testCols} local row ${idx} width mismatch: "${line}"`);
    }
    assert.ok(localMidLines.join("\n").includes("[X] 关闭"), `expected [X] 关闭 in cols=${testCols} local frame`);

    const remoteMidLines = extractRows(
      renderScreen({
        ...baseState,
        cols: testCols,
        showRemote: true,
        selectedItemKey: remoteSleeping.itemKey,
      }),
    );
    assert.equal(remoteMidLines.length, rows);
    for (const [idx, line] of remoteMidLines.entries()) {
      assert.equal(visibleWidth(line), testCols, `cols=${testCols} remote row ${idx} width mismatch: "${line}"`);
    }
    assert.ok(remoteMidLines.join("\n").includes("[X] 关闭"), `expected [X] 关闭 in cols=${testCols} remote frame`);
  }
});

test("reconcileTimersWithSnapshot prunes timers when agent exits while pane/shell stays open (local and remote)", () => {
  const now = 1_700_600_000_000;
  const state = createEmptyState();
  state.timers["w1:p_kept"] = {
    status: "idle",
    sinceMs: now - 3600_000,
    sleeping: true,
    sleepingSinceMs: now - 1800_000,
    seenCompletionSeq: 9,
  };
  state.timers[makeAgentTimerKey("w2:p_kept", "m-tokyo")] = {
    status: "idle",
    sinceMs: now - 7200_000,
    sleeping: true,
    sleepingSinceMs: now - 3600_000,
    seenCompletionSeq: 4,
  };

  // Pane remains in snapshot.panes (shell kept open), but agent exited (absent from snapshot.agents)
  const localPaneKeptSnap: SessionSnapshot = {
    version: "0.9.5",
    protocol: 22,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "misc",
        focused: true,
        pane_count: 1,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: "idle",
      },
    ],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" },
    ],
    panes: [
      { pane_id: "w1:p_kept", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: true, revision: 5, agent_status: "idle" },
    ],
    agents: [],
  };
  const remotePaneKeptSnap: SessionSnapshot = {
    ...localPaneKeptSnap,
    workspaces: [{ ...localPaneKeptSnap.workspaces[0]!, workspace_id: "w2" }],
    tabs: [{ ...localPaneKeptSnap.tabs[0]!, tab_id: "w2:t1", workspace_id: "w2" }],
    panes: [{ ...localPaneKeptSnap.panes[0]!, pane_id: "w2:p_kept", workspace_id: "w2", tab_id: "w2:t1" }],
    agents: [],
  };

  assert.equal(reconcileTimersWithSnapshot(state, localPaneKeptSnap, now, null), true);
  assert.equal(state.timers["w1:p_kept"], undefined);
  assert.ok(state.timers[makeAgentTimerKey("w2:p_kept", "m-tokyo")], "local reconcile must not prune remote timer");

  assert.equal(reconcileTimersWithSnapshot(state, remotePaneKeptSnap, now, "m-tokyo"), true);
  assert.equal(state.timers[makeAgentTimerKey("w2:p_kept", "m-tokyo")], undefined);
});

test("summarizeScreenLines strips agy-powerline (lines & pills), prompt box, and banner chrome", () => {
  const linesLayoutScreen = [
    "  之后在 soltokyo-box 上直接执行 ssh aliyun 即可登录。",
    "",
    " ┃ Gemini 4 Carbon now available!",
    " ┃ Both Carbon and Argon are now included as part of the entire Gemini entitlement.",
    " ┃ esc to dismiss",
    "────────────────────────────────────────────────────────────────────────",
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
    "────────────────────────────────────────────────────────────────────────",
    "🤖 Gemini 4 Hydrogen (Medium)   💾 ●●●●●●●●●● 59.5K/1.0M (5.7%)   🌿 (main)",
    "⏳ ●●●●●●●●┃●● 72.9% rem │ 🔄 Reset: 33m   📅 ●●●●●●┃●●●● 53.7% rem │ 🔄 Reset: 3d 5h",
  ].join("\n");

  assert.equal(
    summarizeScreenLines(linesLayoutScreen, "done"),
    "之后在 soltokyo-box 上直接执行 ssh aliyun 即可登录。",
  );
  assert.equal(
    summarizeScreenLines(linesLayoutScreen, "idle"),
    "之后在 soltokyo-box 上直接执行 ssh aliyun 即可登录。",
  );

  const pillsLayoutScreen = [
    "  已完成单测与打包，准备提交。",
    "────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────",
    " 4 Hydrogen·Medium      •••••••••••• 29.5K/1.0M (2.8%)      feat/test ",
    " ••••••••••●• 75.0% rem │ 42m           ••••••●••••• 54.2% rem │ 3d 5h ",
  ].join("\n");

  assert.equal(
    summarizeScreenLines(pillsLayoutScreen, "done"),
    "已完成单测与打包，准备提交。",
  );

  // Fallback when prompt box rules are truncated/absent: powerline chrome is still filtered
  const noPromptRulesScreen = [
    "  已修复构建脚本并验证通过。",
    " 4 Hydrogen·Medium      •••••••••••• 29.5K/1.0M (2.8%) ",
    "⏳ ●●●●●●●●┃●● 72.9% rem │ 🔄 Reset: 33m",
  ].join("\n");
  assert.equal(
    summarizeScreenLines(noPromptRulesScreen, "done"),
    "已修复构建脚本并验证通过。",
  );

  // Blocked permission prompt above agy-powerline still extracts the permission question
  const blockedWithPowerline = [
    "╭─ Permission Required ────────────────────────╮",
    "│ Allow Bash: pnpm --filter db migrate?        │",
    "│ ❯ 1. Yes   2. Always allow   3. No           │",
    "╰──────────────────────────────────────────────╯",
    "🤖 Gemini 4 Neon (Medium)   💾 ●●●●● 10K/1.0M (1.0%)",
    "⏳ ●●●●●●●●┃●● 70.8% rem │ 🔄 Reset: 21m",
  ].join("\n");
  assert.equal(
    summarizeScreenLines(blockedWithPowerline, "blocked"),
    "Allow Bash: pnpm --filter db migrate?",
  );

  // Fresh session with only prompt box & powerline falls back to null -> default label
  const emptyPromptScreen = [
    "────────────────────────────────────────",
    ">",
    "────────────────────────────────────────",
    "🤖 Gemini 4 Hydrogen (Medium)",
    "⏳ ●●●●●●●●┃●● 72.9% rem │ 🔄 Reset: 33m",
  ].join("\n");
  assert.equal(summarizeScreenLines(emptyPromptScreen, "idle"), null);
});

test("showRemote defaults to local-only, isolates top bar counts, and [deck.keys].toggle_remote parses safely", async () => {
  const { parseHerdrConfigToml } = await import("../src/herdr-config.ts");
  const { formatDeckKeyLabel, matchesDeckKey, normalizeDeckKeySpec } = await import("../src/keys.ts");

  const localItem: DeckAgentItem = {
    itemKey: "w1:p1",
    machineId: null,
    machineLabel: null,
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    workspaceLabel: "local-app",
    workspaceNumber: 1,
    tabLabel: "main",
    primaryTitle: "local-app",
    agentKind: "claude",
    agentDisplayName: "Claude",
    rawStatus: "idle",
    effectiveStatus: "idle",
    group: "idle",
    sinceMs: 1000,
    summary: "Waiting for prompt",
    stateChangeSeq: 1,
    revision: 1,
    focusedInHerdr: true,
  };
  const remoteUrgent: DeckAgentItem = {
    ...localItem,
    itemKey: "m-tokyo::w1:p1",
    machineId: "m-tokyo",
    machineLabel: "soltokyo",
    primaryTitle: "remote-api",
    rawStatus: "blocked",
    effectiveStatus: "blocked",
    group: "needs_you",
    focusedInHerdr: false,
  };

  const baseState = {
    cols: 112,
    rows: 22,
    items: [remoteUrgent, localItem],
    selectedItemKey: localItem.itemKey,
    focusMode: "list" as const,
    filterTab: "all" as const,
    showIdle: true,
    showHelp: false,
    previewText: "Ready.",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info" as const,
    spinnerTick: 0,
    nowMs: 5000,
  };

  // Default (showRemote omitted/false): only local item visible, remote urgent badge hidden from top bar
  assert.deepEqual(
    getVisibleItems(baseState).map((x) => x.itemKey),
    ["w1:p1"],
  );
  const localOnlyPlain = stripAnsi(renderScreen(baseState));
  assert.ok(localOnlyPlain.includes("[Space] 仅本机"));
  assert.ok(localOnlyPlain.includes("1/1"));
  assert.ok(!localOnlyPlain.includes("@soltokyo"));
  assert.ok(!localOnlyPlain.includes("1 待审批"));

  // Toggled on (showRemote: true): both items visible and top bar reflects remote urgent item
  assert.deepEqual(
    getVisibleItems({ ...baseState, showRemote: true }).map((x) => x.itemKey),
    ["m-tokyo::w1:p1", "w1:p1"],
  );
  const withRemotePlain = stripAnsi(renderScreen({ ...baseState, showRemote: true }));
  assert.ok(withRemotePlain.includes("[Space] +远端"));
  assert.ok(withRemotePlain.includes("2/2"));
  assert.ok(withRemotePlain.includes("@soltokyo"));
  assert.ok(withRemotePlain.includes("1 待审批"));

  // Config parsing & key matching
  const cfg = parseHerdrConfigToml(`
[deck]
default_show_remote = true

[deck.keys]
toggle_remote = "M"
`);
  assert.equal(cfg.deckDefaultShowRemote, true);
  assert.equal(cfg.deckToggleRemoteKey, "M");
  assert.equal(formatDeckKeyLabel("space"), "Space");
  assert.equal(formatDeckKeyLabel("M"), "M");
  assert.equal(matchesDeckKey({ kind: "special", name: "space" }, "space"), true);
  assert.equal(matchesDeckKey({ kind: "char", value: "M" }, "M"), true);
  // Reserved core keys fall back to default "space"
  assert.equal(normalizeDeckKeySpec("q"), "space");
  assert.equal(normalizeDeckKeySpec("m"), "space");
  assert.equal(normalizeDeckKeySpec("tab"), "tab");
});

test("parseGitGuardConfig, parseLeftRightCount, and real worktree probing", async () => {
  const guardCfg = parseGitGuardConfig(`
guard.enabled true
guard.protectbranch main
guard.syncbranch main
guard.localonlybranches true
guard.autopushpattern feat/*
`);
  assert.deepEqual(guardCfg, {
    enabled: true,
    protectBranch: "main",
    syncBranch: "main",
    localOnly: true,
    autoPushPattern: "feat/*",
  });
  assert.equal(parseGitGuardConfig(""), null);
  assert.deepEqual(parseLeftRightCount("3\t1\n"), { ahead: 3, behind: 1 });
  assert.equal(parseLeftRightCount("invalid"), null);

  const root = mkdtempSync(join(tmpdir(), "herdr-deck-wt-test-"));
  const repoDir = join(root, "demo-repo");
  const wtDir = join(root, "wt--1130-demo");
  try {
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
    execFileSync("git", ["-C", repoDir, "config", "guard.enabled", "true"]);
    execFileSync("git", ["-C", repoDir, "config", "guard.protectBranch", "main"]);
    writeFileSync(join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", "wt/demo-1", wtDir], { stdio: "ignore" });

    // Linked worktree starts merged & clean
    const wtMergedInfo = await probeGitRepoInfo(wtDir);
    assert.ok(wtMergedInfo);
    assert.equal(wtMergedInfo.isWorktree, true);
    assert.equal(wtMergedInfo.repoName, "demo-repo");
    assert.equal(wtMergedInfo.branch, "wt/demo-1");
    assert.equal(wtMergedInfo.baseBranch, "main");
    assert.equal(wtMergedInfo.baseAhead, 0);
    assert.equal(wtMergedInfo.mergedToBase, true);
    assert.equal(wtMergedInfo.guard?.enabled, true);

    // Title resolves to repoName instead of wt--1130-demo
    assert.equal(
      resolvePrimaryTitle({ name: null }, undefined, "misc", wtDir, wtMergedInfo),
      "demo-repo",
    );

    // Commit in worktree -> baseAhead = 1, mergedToBase = false
    writeFileSync(join(wtDir, "feature.txt"), "work\n");
    execFileSync("git", ["-C", wtDir, "add", "feature.txt"]);
    execFileSync("git", ["-C", wtDir, "commit", "-m", "feat"], { stdio: "ignore" });
    const wtAheadInfo = await probeGitRepoInfo(wtDir);
    assert.ok(wtAheadInfo);
    assert.equal(wtAheadInfo.baseAhead, 1);
    assert.equal(wtAheadInfo.mergedToBase, false);

    // Main repo probe
    const mainInfo = await probeGitRepoInfo(repoDir);
    assert.ok(mainInfo);
    assert.equal(mainInfo.isWorktree, false);
    assert.equal(mainInfo.repoName, "demo-repo");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("git-guard optional adapter classifies ship plans and renderScreen gates [L] hint", () => {
  const baseItem = {
    itemKey: "w1:p1",
    machineId: null,
    machineLabel: null,
    paneId: "w1:p1",
    workspaceId: "w1",
    tabId: "w1:t1",
    workspaceLabel: "dev",
    workspaceNumber: 1,
    tabLabel: "main",
    paneLabel: null,
    primaryTitle: "herdr-deck",
    branch: "wt/demo",
    cwd: "/tmp/wt--demo",
    agentKind: "claude",
    agentDisplayName: "claude",
    rawStatus: "idle" as const,
    effectiveStatus: "idle" as const,
    group: "idle" as const,
    sinceMs: 1_700_000_000_000,
    summary: "Idle",
    stateChangeSeq: 1,
    revision: 1,
    focusedInHerdr: false,
    gitInfo: {
      branch: "wt/demo",
      dirtyFiles: 2,
      ahead: 0,
      behind: 0,
      isWorktree: true,
      repoName: "herdr-deck",
      baseBranch: "main",
      baseAhead: 0,
      baseBehind: 0,
      mergedToBase: false,
      inProgressOp: null,
      guard: { enabled: true, protectBranch: "main" },
    },
  };

  assert.equal(isGitGuardEnabledForItem(baseItem, null), false);
  assert.equal(isGitGuardEnabledForItem(baseItem, "/usr/local/bin/git-guard"), true);
  assert.equal(classifyShipPlan(baseItem).kind, "agent_commit_and_land");
  assert.ok(buildAgentCommitAndLandPrompt("main").includes("git-guard land"));

  assert.equal(
    classifyShipPlan({
      ...baseItem,
      gitInfo: { ...baseItem.gitInfo, dirtyFiles: 0, baseAhead: 2 },
    }).kind,
    "direct_land_and_close",
  );

  const mergedClean = {
    ...baseItem,
    gitInfo: { ...baseItem.gitInfo, dirtyFiles: 0, baseAhead: 0, mergedToBase: true },
  };
  assert.equal(classifyShipPlan(mergedClean).kind, "close_and_prune");
  assert.equal(isReadyToAutoCloseAfterShip(mergedClean), true);
  assert.equal(isReadyToAutoCloseAfterShip({ ...mergedClean, rawStatus: "working" }), false);

  assert.equal(
    classifyShipPlan({
      ...baseItem,
      gitInfo: { ...baseItem.gitInfo, isWorktree: false, branch: "main" },
    }).kind,
    "blocked",
  );

  // Render gating: without gitGuardAvailable, [L] 交付收尾 must not appear
  const commonRenderState = {
    cols: 110,
    rows: 24,
    items: [mergedClean],
    selectedItemKey: mergedClean.itemKey,
    focusMode: "list" as const,
    filterTab: "all" as const,
    showIdle: true,
    showHelp: false,
    previewText: "",
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info" as const,
    spinnerTick: 0,
    nowMs: 1_700_000_010_000,
  };

  const withoutGg = stripAnsi(renderScreen({ ...commonRenderState, gitGuardAvailable: false }));
  assert.ok(!withoutGg.includes("合并收尾"));
  assert.ok(withoutGg.includes("⑂ wt/demo"));
  assert.ok(withoutGg.includes("✓merged"));

  const withGg = stripAnsi(renderScreen({ ...commonRenderState, gitGuardAvailable: true }));
  assert.ok(withGg.includes("[M] 合并收尾"));

  // Shift+C checkpoint commit plan and [C] hint
  assert.equal(classifyCheckpointCommit(baseItem).kind, "commit");
  assert.equal(classifyCheckpointCommit(mergedClean).kind, "blocked");
  const checkpointPrompt = buildAgentCheckpointCommitPrompt();
  assert.ok(checkpointPrompt.includes("git commit"));
  assert.ok(checkpointPrompt.includes("不要执行 git-guard land"));

  const dirtyRendered = stripAnsi(
    renderScreen({ ...commonRenderState, items: [baseItem], selectedItemKey: baseItem.itemKey, gitGuardAvailable: false }),
  );
  assert.ok(dirtyRendered.includes("[C] 提交"));

  // Working/review worktree items also show worktree marker and branch in left card list
  const workingWt = {
    ...mergedClean,
    rawStatus: "working" as const,
    effectiveStatus: "working" as const,
    group: "working" as const,
    gitInfo: { ...mergedClean.gitInfo, dirtyFiles: 1, baseAhead: 2, mergedToBase: false },
  };
  const workingRendered = stripAnsi(
    renderScreen({ ...commonRenderState, items: [workingWt], selectedItemKey: workingWt.itemKey }),
  );
  assert.ok(workingRendered.includes("⑂ wt/demo"));
  assert.ok(!workingRendered.includes("herdr-deck ⑂"));
  assert.ok(workingRendered.includes("claude │ Idle"));

  // Custom pane name keeps line 1 clean and surfaces repoName on line 2
  const renamedWt = {
    ...workingWt,
    paneLabel: "worktree适配",
    primaryTitle: "worktree适配",
  };
  const renamedRendered = stripAnsi(
    renderScreen({ ...commonRenderState, items: [renamedWt], selectedItemKey: renamedWt.itemKey }),
  );
  assert.ok(renamedRendered.includes("worktree适配"));
  assert.ok(renamedRendered.includes("herdr-deck · ⑂ wt/demo"));

  // resolveProcessInfoCwd unwraps gg run / zsh wrappers to find the agent's real worktree cwd
  const resolved = resolveProcessInfoCwd(
    {
      pane_id: "w9:p9",
      foreground_processes: [
        {
          pid: 15959,
          name: "agy",
          argv0: "agy",
          cwd: "/Users/me/workspace/.worktrees/herdr-deck/wt--1130-172155-dd4f",
        },
        {
          pid: 15934,
          name: "python3.12",
          argv0: "python3",
          cmdline: "python3 /Users/me/.local/bin/git-guard run -- agy",
          cwd: "/Users/me/workspace/personal/herdr-plugin/herdr-deck",
        },
        {
          pid: 15933,
          name: "zsh",
          argv0: "-zsh",
          cwd: "/Users/me/workspace/personal/herdr-plugin/herdr-deck",
        },
      ],
    },
    "agy",
  );
  assert.equal(resolved, "/Users/me/workspace/.worktrees/herdr-deck/wt--1130-172155-dd4f");
});

test("openInboxPopup recovers from stale already-open popups and tracks activePopupPaneId", async () => {
  assert.equal(isPopupAlreadyOpenError(new HerdrRpcError("invalid_state", "a popup pane is already open")), true);
  assert.equal(isPopupAlreadyOpenError(new Error("a popup pane is already open")), true);
  assert.equal(isPopupAlreadyOpenError(new HerdrRpcError("not_found", "pane not found")), false);
  assert.equal(extractOpenedPaneId({ pane: { pane_id: "p844" } }), "p844");
  assert.equal(extractOpenedPaneId({ pane_id: "p845" }), "p845");
  assert.equal(extractOpenedPaneId({}), null);

  const tmpDir = mkdtempSync(join(tmpdir(), "herdr-deck-popup-"));
  const stateFile = join(tmpDir, "deck-state.json");
  try {
    // 1. Normal open persists activePopupPaneId
    {
      const calls: string[] = [];
      const client: InboxPopupClient = {
        async openPluginPane() {
          calls.push("open");
          return { pane: { pane_id: "p844" } };
        },
        async closePluginPane(paneId) {
          calls.push(`closePlugin:${paneId}`);
        },
        async closePopup() {
          calls.push("closePopup");
        },
      };
      await openInboxPopup(client, { pluginId: "karllooki.herdr-deck", stateFile });
      assert.deepEqual(calls, ["open"]);
      assert.equal(loadDeckState(stateFile).activePopupPaneId, "p844");
    }

    // 2. Already-open popup recovers via closePluginPane(tracked) without calling closePopup
    {
      const calls: string[] = [];
      let openCount = 0;
      const client: InboxPopupClient = {
        async openPluginPane() {
          calls.push("open");
          openCount += 1;
          if (openCount === 1) {
            throw new HerdrRpcError("conflict", "a popup pane is already open");
          }
          return { pane: { pane_id: "p845" } };
        },
        async closePluginPane(paneId) {
          calls.push(`closePlugin:${paneId}`);
        },
        async closePopup() {
          calls.push("closePopup");
        },
      };
      await openInboxPopup(client, { pluginId: "karllooki.herdr-deck", stateFile });
      assert.deepEqual(calls, ["open", "closePlugin:p844", "open"]);
      assert.equal(loadDeckState(stateFile).activePopupPaneId, "p845");
    }

    // 3. When closePluginPane does not free the popup slot, falls back to closePopup and retries
    {
      const calls: string[] = [];
      let openCount = 0;
      const client: InboxPopupClient = {
        async openPluginPane() {
          calls.push("open");
          openCount += 1;
          if (openCount <= 2) {
            throw new HerdrRpcError("conflict", "a popup pane is already open");
          }
          return { pane: { pane_id: "p846" } };
        },
        async closePluginPane(paneId) {
          calls.push(`closePlugin:${paneId}`);
          throw new HerdrRpcError("not_found", "pane not found");
        },
        async closePopup() {
          calls.push("closePopup");
        },
      };
      await openInboxPopup(client, { pluginId: "karllooki.herdr-deck", stateFile });
      assert.deepEqual(calls, ["open", "closePlugin:p845", "open", "closePopup", "open"]);
      assert.equal(loadDeckState(stateFile).activePopupPaneId, "p846");
    }

    // 4. Unrelated errors propagate without closing any popup
    {
      const calls: string[] = [];
      const client: InboxPopupClient = {
        async openPluginPane() {
          calls.push("open");
          throw new HerdrRpcError("internal_error", "server unavailable");
        },
        async closePluginPane(paneId) {
          calls.push(`closePlugin:${paneId}`);
        },
        async closePopup() {
          calls.push("closePopup");
        },
      };
      await assert.rejects(
        () => openInboxPopup(client, { pluginId: "karllooki.herdr-deck", stateFile }),
        /server unavailable/,
      );
      assert.deepEqual(calls, ["open"]);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
