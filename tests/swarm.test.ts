import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "../src/ansi.ts";
import { canCloseIdleAgent, getCloseAgentBlockedMessage } from "../src/close-agent.ts";
import {
  buildDeckAgentItems,
  extractAgyWorkingKeysFromSnippets,
  extractSwarmMapFromSnippets,
  stripAnsi,
} from "../src/model.ts";
import { renderScreen } from "../src/render.ts";
import {
  createEmptyState,
  markAgentSeenInDeck,
  reconcileTimersWithSnapshot,
  setAgentSleepingInDeck,
} from "../src/state.ts";
import {
  formatSwarmBadge,
  formatSwarmSummary,
  parseAgySpinnerFromScreen,
  parseAgySwarmFromScreen,
} from "../src/swarm.ts";
import type { SessionSnapshot } from "../src/types.ts";

const SAMPLE_BOARD_WORKING = `
   ▄ ▀ ▄▄
   ▀▀▀▀▀▀▀▀▀▀▀▄
 ▄▀▀▀▀▀▀▀▀▀▀▀▀▄    Swarm board "Natural Query-60: live PIEAgentV2 vs bare Codex" · 26 posts · [follow: on]
 ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
────────────────────────────────────────────────────────────────────────────────
Overview · 2 of 4 tasks done, 1 blocked
  Run Natural Query-60: live PIEv2 vs Codex  Commit v1-natural, enable PIEv2 history, run both, update /compare.
  ● Commit dataset & align PIEv…  ■   1/1  done
  ● Parallel Natural Query-60 b…  ■■  1/2  codex-runner working
  ● Upgrade /compare with suite…  ■   0/1  bench-dev waiting on coordinator
────────────────────────────────────────────────────────────────────────────────
Roster · 6 members, 5 waiting
  🐝 coordinator   Gemini 4 Neon (Medium)  ○ waiting  posted 1h ago
  🐝 bench-dev     Gemini 4 Neon (Medium)  ○ waiting  posted 1h ago
  🐝 bridge-dev    Gemini 4 Neon (Medium)  ○ waiting  posted 1h ago
  🐝 codex-runner  Gemini 4 Neon (High)    ● working  posted 1h ago
  🐝 monitor       Gemini 4 Neon (Medium)  ○ waiting  posted 1h ago
  🐝 verifier      Gemini 4 Neon (Medium)  ○ waiting  posted 13h ago
────────────────────────────────────────────────────────────────────────────────
Posts · 26 total
> #26  12:19        codex-runner @monitor Running — /tmp/agy_gcp_judge.sh verified
────────────────────────────────────────────────────────────────────────────────
Message · #26 codex-runner · 12:19:23
  @monitor Running — /tmp/agy_gcp_judge.sh verified (29/60 predictions written so far).
────────────────────────────────────────────────────────────────────────────────
Post 26/26 (seq #26 by codex-runner at 12:19:23, 1h ago)
  tab switch pane · enter hide message · space expand · p filter · o open · f follow · z zoom · esc back
`;

const SAMPLE_BOARD_ALL_WAITING = `
 ▄▀▀▀▀▀▀▀▀▀▀▀▀▄    Swarm board "Natural Query-60: live PIEAgentV2 vs bare Codex" · 36 posts · [follow: on]
────────────────────────────────────────────────────────────────────────────────
Overview · 4 of 4 tasks done
────────────────────────────────────────────────────────────────────────────────
Roster · 6 members, 6 waiting
  🐝 coordinator   Gemini 4 Neon (Medium)  ○ waiting  posted 2m ago
  🐝 codex-runner  Gemini 4 Neon (High)    ○ waiting  posted 3m ago
  🐝 verifier      Gemini 4 Neon (Medium)  ○ waiting  posted 2m ago
────────────────────────────────────────────────────────────────────────────────
Posts · 36 total
> #36  15:20        coordinator  ✓ done Final 60/60 diff report published.
────────────────────────────────────────────────────────────────────────────────
Post 36/36 (seq #36 by coordinator at 15:20:00, 2m ago)
  tab switch pane · enter hide message · space expand · p filter · o open · f follow · z zoom · esc back
`;

const SAMPLE_CHAT_WORKING = `
● Used 2 tools (ReadBoard, SwarmWait) (ctrl+o to expand)

────────────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────────────
  ● Swarm(Natural Query-60: live PIEAgentV2 vs bare Codex)  monitor: @codex-runner [stall] #29 · 34 posts · alt+s board
  ● Agent(worker: Swarm Worker (codex-runner))  I'm currently monitoring task-178 as it processes judgments ... · 3h0m39s
  ● Agent(worker: Swarm Worker (monitor))  Waiting for @mentions after #34
────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (High)                    💾 ●●●●●●●● 426.1K/1.0M (40.6%)
`;

const SAMPLE_CHAT_COMPLETED = `
  全部 60/60 对比报告已生成并更新到 /compare 页面。

────────────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────────────
  ● Swarm(Natural Query-60: live PIEAgentV2 vs bare Codex)  coordinator: ✓ done Final 60/60 diff report published · 36 posts · alt+s board · alt+x dismiss
────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (High)                    💾 ●●●●●●●● 430.0K/1.0M (41.0%)
`;

function makeAgySnapshot(
  agentStatus: "idle" | "working" | "blocked" | "done" = "idle",
  agentKind = "agy",
): SessionSnapshot {
  return {
    version: "0.9.0",
    protocol: 1,
    workspaces: [
      {
        workspace_id: "w1",
        number: 1,
        label: "work",
        focused: true,
        pane_count: 1,
        tab_count: 1,
        active_tab_id: "w1:t1",
        agent_status: agentStatus,
      },
    ],
    tabs: [
      {
        tab_id: "w1:t1",
        workspace_id: "w1",
        number: 1,
        label: "main",
        focused: true,
        pane_count: 1,
        agent_status: agentStatus,
      },
    ],
    panes: [
      {
        pane_id: "w1:p1A",
        terminal_id: "term1",
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: false,
        revision: 12,
        agent: agentKind,
        display_agent: agentKind,
        agent_status: agentStatus,
        label: "codex-dev-diff",
      },
    ],
    agents: [
      {
        pane_id: "w1:p1A",
        terminal_id: "term1",
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: false,
        revision: 12,
        agent: agentKind,
        display_agent: agentKind,
        agent_status: agentStatus,
        state_change_seq: 5,
      },
    ],
  };
}

test("parseAgySwarmFromScreen parses Swarm Board working and all-waiting views", () => {
  const working = parseAgySwarmFromScreen(SAMPLE_BOARD_WORKING);
  assert.ok(working);
  assert.equal(working.view, "board");
  assert.equal(working.title, "Natural Query-60: live PIEAgentV2 vs bare Codex");
  assert.equal(working.postCount, 26);
  assert.equal(working.totalMembers, 6);
  assert.equal(working.workingCount, 1);
  assert.deepEqual(working.workingMembers, ["codex-runner"]);
  assert.equal(working.tasksDone, 2);
  assert.equal(working.tasksTotal, 4);
  assert.equal(working.blockedCount, 1);
  assert.match(working.latestPost ?? "", /codex-runner: @monitor Running/);
  assert.equal(formatSwarmBadge(working, "agy"), "🐝 agy·swarm (1/6)");
  assert.equal(
    formatSwarmSummary(working),
    "2/4 tasks (1 blocked) · codex-runner working",
  );

  const settled = parseAgySwarmFromScreen(SAMPLE_BOARD_ALL_WAITING);
  assert.ok(settled);
  assert.equal(settled.view, "board");
  assert.equal(settled.workingCount, 0);
  assert.deepEqual(settled.workingMembers, []);
  assert.equal(settled.postCount, 36);
  assert.equal(settled.tasksDone, 4);
  assert.equal(settled.tasksTotal, 4);
  assert.equal(formatSwarmBadge(settled, "agy"), "🐝 agy·swarm (0/6)");
  assert.match(formatSwarmSummary(settled), /4\/4 tasks · 36 posts · coordinator: ✓ done/);
});

test("parseAgySwarmFromScreen parses chat-mode Swarm footer (working, waiting, completed, nested parens, non-swarm)", () => {
  const working = parseAgySwarmFromScreen(SAMPLE_CHAT_WORKING);
  assert.ok(working);
  assert.equal(working.view, "chat");
  assert.equal(working.title, "Natural Query-60: live PIEAgentV2 vs bare Codex");
  assert.equal(working.postCount, 34);
  assert.equal(working.workingCount, 1);
  assert.deepEqual(working.workingMembers, ["codex-runner"]);
  assert.match(working.workingActivity ?? "", /monitoring task-178/);
  assert.equal(formatSwarmBadge(working, "agy"), "🐝 agy·swarm (1 active)");
  assert.match(formatSwarmSummary(working), /^codex-runner: I'm currently monitoring task-178/);

  const completed = parseAgySwarmFromScreen(SAMPLE_CHAT_COMPLETED);
  assert.ok(completed);
  assert.equal(completed.view, "chat");
  assert.equal(completed.workingCount, 0);
  assert.deepEqual(completed.workingMembers, []);
  assert.equal(completed.postCount, 36);
  assert.equal(formatSwarmBadge(completed, "agy"), "🐝 agy·swarm");
  assert.equal(
    formatSwarmSummary(completed),
    "36 posts · coordinator: ✓ done Final 60/60 diff report published",
  );

  // Nested parentheses inside Swarm title
  const nested = parseAgySwarmFromScreen(`
────────────────────────────────────────
>
────────────────────────────────────────
  ● Swarm(Eval (v2) Suite)  bench: all passed · 12 posts · alt+s board
`);
  assert.ok(nested);
  assert.equal(nested.title, "Eval (v2) Suite");
  assert.equal(nested.postCount, 12);
  assert.equal(nested.workingCount, 0);

  // Ordinary prose mentioning ● Swarm(...) without footer metadata should NOT match
  const prose = parseAgySwarmFromScreen(`
  Here is a note about the UI:
  ● Swarm(Example) is rendered at the bottom.
`);
  assert.equal(prose, null);

  // Conversation discussing Swarm Board or quoting a full Swarm footer ABOVE the prompt box must NOT match
  const quotedAbovePrompt = parseAgySwarmFromScreen(`
  已完成对 agy Swarm 模式（含 Swarm Board 全屏视图与 Esc 退出后的普通聊天底部视图）的兼容。
  例如底部会渲染：
  ● Swarm(Natural Query-60: live PIEAgentV2 vs bare Codex)  monitor: @codex-runner · 34 posts · alt+s board
  ● Agent(worker: Swarm Worker (codex-runner))  Working · 2h39m41s

────────────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (Medium)                    💾 ●●●●●●●● 191.5K/1.0M (18.3%)
`);
  assert.equal(quotedAbovePrompt, null);
});

test("swarm lifecycle transitions: working -> review -> mark seen -> idle (never stuck), and historical completed starts idle", () => {
  // 1. Active swarm with Herdr reporting `idle` is promoted to `working` and immune to auto-sleep
  const state = createEmptyState();
  const snapIdle = makeAgySnapshot("idle");
  const snippets = new Map<string, string>([["w1:p1A", SAMPLE_CHAT_WORKING]]);

  const t0 = 1_000_000;
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    t0,
    null,
    extractSwarmMapFromSnippets(snapIdle, snippets, null),
  );
  let items = buildDeckAgentItems(snapIdle, state, snippets, null, t0 + 30 * 3600_000);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.effectiveStatus, "working");
  assert.equal(items[0]!.group, "working");
  assert.equal(items[0]!.swarm?.workingCount, 1);

  // 2. Workers finish -> chat view still shows bottom Swarm line -> transitions to READY FOR REVIEW
  const t1 = t0 + 60_000;
  snippets.set("w1:p1A", SAMPLE_CHAT_COMPLETED);
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    t1,
    null,
    extractSwarmMapFromSnippets(snapIdle, snippets, null),
  );
  items = buildDeckAgentItems(snapIdle, state, snippets, null, t1);
  assert.equal(items[0]!.effectiveStatus, "done");
  assert.equal(items[0]!.group, "review");

  // 3. User marks reviewed -> settles into IDLE even though bottom Swarm line remains visible
  markAgentSeenInDeck(
    state,
    {
      pane_id: "w1:p1A",
      agent_status: "idle",
      completion_seq: null,
      revision: 12,
      swarmPostCount: items[0]!.swarm?.postCount ?? null,
    },
    t1 + 1000,
    null,
  );
  items = buildDeckAgentItems(snapIdle, state, snippets, null, t1 + 1000);
  assert.equal(items[0]!.effectiveStatus, "idle");
  assert.equal(items[0]!.group, "idle");
  assert.equal(canCloseIdleAgent(items[0]!), true);

  // Subsequent reconcile with same completed footer keeps it IDLE
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    t1 + 5000,
    null,
    extractSwarmMapFromSnippets(snapIdle, snippets, null),
  );
  items = buildDeckAgentItems(snapIdle, state, snippets, null, t1 + 5000);
  assert.equal(items[0]!.group, "idle");

  // Manual sleep also works on settled chat-view swarm
  setAgentSleepingInDeck(
    state,
    {
      pane_id: "w1:p1A",
      agent_status: "idle",
      completion_seq: null,
      state_change_seq: 5,
      revision: 12,
      swarmPostCount: items[0]!.swarm?.postCount ?? null,
    },
    t1 + 6000,
    null,
  );
  items = buildDeckAgentItems(snapIdle, state, snippets, null, t1 + 6000);
  assert.equal(items[0]!.group, "sleeping");

  // 4. Historical completed swarm seen for the very first time starts directly in IDLE (no false review)
  const freshState = createEmptyState();
  const completedSnippets = new Map<string, string>([["w1:p1A", SAMPLE_CHAT_COMPLETED]]);
  reconcileTimersWithSnapshot(
    freshState,
    snapIdle,
    t0,
    null,
    extractSwarmMapFromSnippets(snapIdle, completedSnippets, null),
  );
  const freshItems = buildDeckAgentItems(snapIdle, freshState, completedSnippets, null, t0);
  assert.equal(freshItems[0]!.group, "idle");
  assert.equal(freshItems[0]!.effectiveStatus, "idle");
  assert.equal(freshItems[0]!.swarm?.postCount, 36);
});

test("Herdr blocked status wins over Swarm working, and non-agy agents ignore swarm text", () => {
  const state = createEmptyState();
  const snapBlocked = makeAgySnapshot("blocked", "agy");
  const snippets = new Map<string, string>([["w1:p1A", SAMPLE_CHAT_WORKING]]);

  reconcileTimersWithSnapshot(
    state,
    snapBlocked,
    1000,
    null,
    extractSwarmMapFromSnippets(snapBlocked, snippets, null),
  );
  const items = buildDeckAgentItems(snapBlocked, state, snippets, null, 1000);
  assert.equal(items[0]!.effectiveStatus, "blocked");
  assert.equal(items[0]!.group, "needs_you");

  // Non-agy agent (e.g. claude) should not parse Swarm footer
  const claudeSnap = makeAgySnapshot("idle", "claude");
  const claudeState = createEmptyState();
  const claudeItems = buildDeckAgentItems(claudeSnap, claudeState, snippets, null, 1000);
  assert.equal(claudeItems[0]!.swarm, null);
  assert.equal(claudeItems[0]!.group, "idle");
});

test("close guards and renderScreen handle Swarm Board vs Chat views cleanly", () => {
  const state = createEmptyState();
  const snapIdle = makeAgySnapshot("idle", "agy");
  const boardWorkingSnippets = new Map<string, string>([["w1:p1A", SAMPLE_BOARD_WORKING]]);
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    1000,
    null,
    extractSwarmMapFromSnippets(snapIdle, boardWorkingSnippets, null),
  );
  const boardWorkingItems = buildDeckAgentItems(snapIdle, state, boardWorkingSnippets, null, 1000);
  assert.equal(canCloseIdleAgent(boardWorkingItems[0]!), false);
  assert.match(getCloseAgentBlockedMessage(boardWorkingItems[0]!), /Swarm 中仍有 Worker 运行/);

  // Settled Swarm Board view also blocks [X] close until exiting Board
  const settledBoardState = createEmptyState();
  const boardSettledSnippets = new Map<string, string>([["w1:p1A", SAMPLE_BOARD_ALL_WAITING]]);
  reconcileTimersWithSnapshot(
    settledBoardState,
    snapIdle,
    1000,
    null,
    extractSwarmMapFromSnippets(snapIdle, boardSettledSnippets, null),
  );
  const boardSettledItems = buildDeckAgentItems(
    snapIdle,
    settledBoardState,
    boardSettledSnippets,
    null,
    1000,
  );
  assert.equal(boardSettledItems[0]!.group, "idle");
  assert.equal(canCloseIdleAgent(boardSettledItems[0]!), false);
  assert.match(getCloseAgentBlockedMessage(boardSettledItems[0]!), /Swarm Board/);

  // Render frame check: Swarm badge, summary, Board hint, top-anchored preview (even with 45 blank padding rows), and exact column widths
  const paddedBoardPreview = SAMPLE_BOARD_WORKING.replace(
    "Post 26/26",
    `${"\n".repeat(45)}Post 26/26`,
  );
  const cols = 120;
  const rows = 28;
  const frame = renderScreen({
    cols,
    rows,
    items: boardWorkingItems,
    selectedItemKey: "w1:p1A",
    focusMode: "list",
    filterTab: "all",
    showIdle: true,
    showHelp: false,
    previewText: paddedBoardPreview,
    replyDraft: "",
    replyCursor: 0,
    renameDraft: "",
    renameCursor: 0,
    toastMessage: null,
    toastKind: "info",
    spinnerTick: 0,
    nowMs: 2000,
  });

  const plain = stripAnsi(frame);
  assert.match(plain, /🐝 agy·swarm \(1\/6\)/);
  assert.match(plain, /当前处于 Swarm Board/);
  assert.match(plain, /WORKING \(1\)/);
  assert.match(plain, /Overview · 2 of 4 tasks done/);
  assert.match(plain, /Roster · 6 members/);

  // Scrollback above Swarm Board header should still parse cleanly
  const withScrollback = `${Array.from({ length: 40 }, (_, i) => `old line ${i}`).join("\n")}\n${SAMPLE_BOARD_WORKING}`;
  const parsedWithScrollback = parseAgySwarmFromScreen(withScrollback);
  assert.ok(parsedWithScrollback);
  assert.equal(parsedWithScrollback.view, "board");
  assert.equal(parsedWithScrollback.workingCount, 1);

  // Every rendered row matches exact column width
  const rowMatches = [...frame.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b(?!\[\d+;1H|\[\?2026l|\[K)[^\x1b]*)*)\x1b\[K/g)];
  assert.equal(rowMatches.length, rows);
  for (const m of rowMatches) {
    assert.equal(visibleWidth(m[2]!), cols, `Row ${m[1]} width mismatch`);
  }
});

test("parseAgySpinnerFromScreen detects active main-agent spinner pushed beyond bottom 12 lines by Swarm footer or long checklist", () => {
  // Exact real-world layout: Done Swarm footer (2 lines) + 5-step checklist pushes spinner to line -13
  const swarmDoneButMainWorking = `
● Explored 1 file (u5_cases.jsonl)
● Ran (cd /Users/karllooki/workspace/work/memory-architecture && ...) (ctrl+o to expand)
⣻  2/5 steps · Curator generation targets user seven cases... 5s
  ⎿  ✓ Commit current memory-architecture changes
     ✓ Inspect u6 and pick real human user
     ● Export u7 and curate 28 cases
     ● Implement v1.1 write constraints and tests
     ○ Launch long-only v1.1 validation run
───────────────────────────────────────────────────────────────────────────────────────────
>
───────────────────────────────────────────────────────────────────────────────────────────
  ● Swarm(EXP-007: Physically Isolated Co…)  Done · 162 posts · alt+s board · alt+x dismiss
───────────────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (XHigh)                   💾 ●●●●●●●●●●●●●●●●●●●●●●●●● 159.5K/1.0M (15.2%)
●●●●●●●●●●●●●●●●●●●●●●●●● 78.5% rem │ 2hr 13m  ●●●●●●●●●●●●●●●●●●●●●●●●● 83.9% rem │ 5d 20h
`;
  assert.equal(
    parseAgySpinnerFromScreen(swarmDoneButMainWorking),
    "2/5 steps · Curator generation targets user seven cases... 5s",
  );

  // Non-swarm session with an 8-step checklist (also beyond bottom 12 lines)
  const longChecklistNoSwarm = `
● Ran 2 commands (pnpm test)
⣽  3/8 steps · Running verification...
  ⎿  ✓ Step 1
     ✓ Step 2
     ✓ Step 3
     ● Step 4 with a wrapped description
       continuation line indented cleanly
     ○ Step 5
     ○ Step 6
     ○ Step 7
     ○ Step 8
───────────────────────────────────────────────────────────────────────────────────────────
>
───────────────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (Medium)
●●●●●●●●●●●●●●●●●●●●●●●●● 78.1% rem │ 2hr 13m
`;
  assert.equal(
    parseAgySpinnerFromScreen(longChecklistNoSwarm),
    "3/8 steps · Running verification...",
  );

  // Direct spinner without a checklist
  const directSpinner = `
● Ran (git status)
⠋ Thinking... 4s
────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (Medium)
`;
  assert.equal(parseAgySpinnerFromScreen(directSpinner), "Thinking... 4s");

  // Idle session whose earlier prose mentions a braille spinner must NOT trigger
  const idleWithProseBraille = `
Here is an example of the spinner line:
⣻  2/5 steps · Reading file...
And then the turn completed normally.
───────────────────────────────────────────────────────────────────────────────────────────
>
───────────────────────────────────────────────────────────────────────────────────────────
  ● Swarm(EXP-007: Physically Isolated Co…)  Done · 162 posts · alt+s board · alt+x dismiss
───────────────────────────────────────────────────────────────────────────────────────────
🤖 Gemini 4 Neon (XHigh)
`;
  assert.equal(parseAgySpinnerFromScreen(idleWithProseBraille), null);

  // Full-screen Swarm Board has no chat prompt box
  assert.equal(parseAgySpinnerFromScreen(SAMPLE_BOARD_WORKING), null);

  // End-to-end: Herdr reports idle, Swarm is Done (workingCount=0), main agent spinner is active
  const state = createEmptyState();
  const snapIdle = makeAgySnapshot("idle", "agy");
  const workingSnippets = new Map<string, string>([["w1:p1A", swarmDoneButMainWorking]]);
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    10_000,
    null,
    extractSwarmMapFromSnippets(snapIdle, workingSnippets, null),
    extractAgyWorkingKeysFromSnippets(snapIdle, workingSnippets, null),
  );
  const workingItems = buildDeckAgentItems(snapIdle, state, workingSnippets, null, 10_000);
  assert.equal(workingItems[0]!.effectiveStatus, "working");
  assert.equal(workingItems[0]!.group, "working");
  assert.equal(
    workingItems[0]!.summary,
    "2/5 steps · Curator generation targets user seven cases... 5s",
  );
  assert.equal(canCloseIdleAgent(workingItems[0]!), false);

  // Blocked still wins over spinner
  const snapBlocked = makeAgySnapshot("blocked", "agy");
  const blockedItems = buildDeckAgentItems(snapBlocked, state, workingSnippets, null, 11_000);
  assert.equal(blockedItems[0]!.effectiveStatus, "blocked");
  assert.equal(blockedItems[0]!.group, "needs_you");

  // Once spinner disappears, settles cleanly back to idle without getting stuck in working
  const idleSnippets = new Map<string, string>([["w1:p1A", idleWithProseBraille]]);
  reconcileTimersWithSnapshot(
    state,
    snapIdle,
    20_000,
    null,
    extractSwarmMapFromSnippets(snapIdle, idleSnippets, null),
    extractAgyWorkingKeysFromSnippets(snapIdle, idleSnippets, null),
  );
  const settledItems = buildDeckAgentItems(snapIdle, state, idleSnippets, null, 20_000);
  assert.equal(settledItems[0]!.effectiveStatus, "idle");
  assert.equal(settledItems[0]!.group, "idle");
});
