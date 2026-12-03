import {
  canCloseIdleAgent,
  closeIdleAgent,
  resolveSelectionAfterRemoval,
} from "./close-agent.ts";
import { refreshGitInfoForCwds, type GitCacheEntry } from "./git.ts";
import {
  buildAgentCheckpointCommitPrompt,
  buildAgentCommitAndLandPrompt,
  classifyCheckpointCommit,
  classifyShipPlan,
  detectGitGuardBinary,
  isReadyToAutoCloseAfterShip,
  runGitGuardLand,
  runGitGuardRemoveWorktree,
} from "./git-guard.ts";
import {
  buildOsc11Query,
  detectTerminalAppearanceFromEnv,
  extractOsc11FromInput,
  loadHerdrThemeConfig,
  resolveThemeFromHerdrConfig,
  watchHerdrConfig,
  type HerdrConfigWatcher,
  type HerdrThemeConfig,
} from "./herdr-config.ts";
import {
  DEFAULT_TOGGLE_REMOTE_KEY,
  matchesDeckKey,
  parseTerminalInput,
  type ParsedKey,
} from "./keys.ts";
import {
  buildMultiMachineDeckItems,
  collectSnapshotGitCwds,
  extractAgyWorkingKeysFromSnippets,
  extractSwarmMapFromSnippets,
  resolveProcessInfoCwd,
  type MachineSnapshotSource,
} from "./model.ts";
import { HerdrCliError, HerdrMachineCliClient } from "./remote-client.ts";
import { getVisibleItems, renderScreen, type FilterTab, type RenderState, type UiFocusMode } from "./render.ts";
import { HerdrRpcError, HerdrSocketClient } from "./socket-client.ts";
import {
  loadDeckState,
  makeAgentTimerKey,
  markAgentSeenInDeck,
  reconcileTimersWithSnapshot,
  recordAgentStatusTransition,
  saveDeckState,
  setAgentSleepingInDeck,
  wakeAgentInDeck,
} from "./state.ts";
import { isAgyAgent, isSwarmBoardView } from "./swarm.ts";
import { getThemeSignature, type AppearanceMode, type DeckTheme } from "./theme.ts";
import type {
  AgentStatus,
  DeckAgentItem,
  GitRepoInfo,
  MachineProfile,
  PersistedDeckState,
  SessionSnapshot,
} from "./types.ts";

const GLOBAL_SUBSCRIPTIONS = [
  { type: "workspace.created" },
  { type: "workspace.updated" },
  { type: "workspace.renamed" },
  { type: "workspace.closed" },
  { type: "tab.created" },
  { type: "tab.renamed" },
  { type: "tab.closed" },
  { type: "pane.created" },
  { type: "pane.updated" },
  { type: "pane.closed" },
  { type: "pane.moved" },
  { type: "pane.agent_detected" },
];

function readOriginFocusedPaneId(): string | null {
  const rawCtx = process.env.HERDR_PLUGIN_CONTEXT_JSON;
  if (rawCtx) {
    try {
      const ctx = JSON.parse(rawCtx) as Record<string, unknown>;
      if (typeof ctx.focused_pane_id === "string" && ctx.focused_pane_id) {
        return ctx.focused_pane_id;
      }
      if (typeof ctx.pane_id === "string" && ctx.pane_id) {
        return ctx.pane_id;
      }
    } catch {
      // ignore
    }
  }
  return process.env.HERDR_PANE_ID ?? null;
}

const REMOTE_SNAPSHOT_INTERVAL_MS = 4500;
const REMOTE_MACHINE_LIST_TTL_MS = 30000;
const REMOTE_PREVIEW_POLL_INTERVAL_MS = 3600;
const AGY_SWARM_REPROBE_INTERVAL_MS = 4500;
const OSC11_PENDING_TIMEOUT_MS = 120;
const REMOVAL_ANCHOR_TTL_MS = 8000;

export async function runTuiApp(): Promise<void> {
  const client = new HerdrSocketClient();
  const remoteClient = new HerdrMachineCliClient();
  const selfPaneId = process.env.HERDR_PANE_ID ?? null;
  let originFocusedPaneId: string | null = readOriginFocusedPaneId();

  // Synchronously load active Herdr theme before frame 1 (zero flash)
  let currentAppearance: AppearanceMode = detectTerminalAppearanceFromEnv();
  let activeConfig: HerdrThemeConfig = loadHerdrThemeConfig();
  let activeTheme: DeckTheme = resolveThemeFromHerdrConfig(activeConfig, currentAppearance);
  let activeThemeSig = getThemeSignature(activeTheme);
  let stdinReady = false;
  let osc11QuerySent = false;
  let pendingOsc11 = "";
  let pendingOsc11Timer: NodeJS.Timeout | null = null;
  let configWatcher: HerdrConfigWatcher | null = null;

  let persisted: PersistedDeckState = loadDeckState();

  let snapshot: SessionSnapshot | null = null;
  let remoteMachines: MachineProfile[] = [];
  let lastMachineListFetchMs = 0;
  let lastRemoteSnapshotFetchMs = 0;
  let lastRemotePreviewPollMs = 0;
  let remoteRefreshInFlight = false;
  const remoteSnapshots = new Map<string, SessionSnapshot>();

  const snippetsByKey = new Map<string, string>();
  const previewCache = new Map<string, string>();
  const lastFetchedRevision = new Map<string, number>();
  const lastSnippetFetchedAt = new Map<string, number>();
  let lastLocalAgyProbeMs = 0;
  let localAgyProbeInFlight = false;
  const closingItemKeys = new Set<string>();
  const closeCooldownTimers = new Map<string, NodeJS.Timeout>();
  const followUpTimers = new Set<NodeJS.Timeout>();
  let pendingRemovalAnchor: {
    itemKey: string;
    prevVisibleKeys: string[];
    createdAtMs: number;
  } | null = null;
  const gitCache = new Map<string, GitCacheEntry>();
  const gitInfoByCwd = new Map<string, GitRepoInfo | null>();
  const resolvedCwdByPaneId = new Map<string, string>();
  const processInfoFetchedAt = new Map<string, number>();
  let gitRefreshInFlight = false;
  let ggBinary: string | null = null;
  const shippingItemKeys = new Set<string>();
  const autoCloseAfterShipKeys = new Set<string>();

  void detectGitGuardBinary().then((bin) => {
    if (exiting) return;
    ggBinary = bin;
    if (bin) {
      scheduleRender();
    }
  });

  let items: DeckAgentItem[] = [];
  let selectedItemKey: string | null = null;
  let focusMode: UiFocusMode = "list";
  let filterTab: FilterTab = "all";
  let showIdle = true;
  let showSleeping = false;
  let showRemote = activeConfig.deckDefaultShowRemote ?? false;
  let toggleRemoteKey = activeConfig.deckToggleRemoteKey ?? DEFAULT_TOGGLE_REMOTE_KEY;
  let showHelp = false;
  let previewText = "";
  let replyDraft = "";
  let replyCursor = 0;
  let renameDraft = "";
  let renameCursor = 0;
  let renameTargetItem: { itemKey: string; paneId: string; machineId: string | null } | null = null;
  let toastMessage: string | null = null;
  let toastKind: "info" | "ok" | "warn" | "error" = "info";
  let toastTimer: NodeJS.Timeout | null = null;
  let spinnerTick = 0;

  let exiting = false;
  let renderScheduled = false;
  let lastRenderedFrame = "";
  let refreshInFlight = false;
  let refreshQueued = false;
  let previewRequestSeq = 0;
  let previewDebounceTimer: NodeJS.Timeout | null = null;
  let previewRefreshTimer: NodeJS.Timeout | null = null;
  let subHandle: { close: () => void } | null = null;

  const setToast = (msg: string, kind: "info" | "ok" | "warn" | "error" = "info", durationMs = 3000) => {
    toastMessage = msg;
    toastKind = kind;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMessage = null;
      scheduleRender();
    }, durationMs);
    scheduleRender();
  };

  const buildRenderState = (): RenderState => ({
    cols: process.stdout.columns || 100,
    rows: process.stdout.rows || 30,
    items,
    selectedItemKey,
    focusMode,
    filterTab,
    showIdle,
    showSleeping,
    showRemote,
    toggleRemoteKey,
    gitGuardAvailable: Boolean(ggBinary),
    showHelp,
    previewText,
    replyDraft,
    replyCursor,
    renameDraft,
    renameCursor,
    toastMessage,
    toastKind,
    spinnerTick,
    nowMs: Date.now(),
    theme: activeTheme,
  });

  const getCurrentVisible = (): DeckAgentItem[] => getVisibleItems(buildRenderState());

  const getSelectedItem = (): DeckAgentItem | null => {
    const vis = getCurrentVisible();
    return vis.find((x) => x.itemKey === selectedItemKey) ?? vis[0] ?? null;
  };

  const scheduleRender = (forceWrite = false) => {
    if (exiting || renderScheduled) return;
    renderScheduled = true;
    queueMicrotask(() => {
      renderScheduled = false;
      if (exiting) return;
      const frame = renderScreen(buildRenderState());
      if (!forceWrite && frame === lastRenderedFrame) {
        return;
      }
      lastRenderedFrame = frame;
      process.stdout.write(frame);
    });
  };

  const clearPendingOsc11Timer = () => {
    if (pendingOsc11Timer) {
      clearTimeout(pendingOsc11Timer);
      pendingOsc11Timer = null;
    }
  };

  const maybeQueryOsc11 = () => {
    if (
      exiting ||
      !stdinReady ||
      osc11QuerySent ||
      !activeConfig.autoSwitch ||
      !process.stdout.isTTY
    ) {
      return;
    }
    osc11QuerySent = true;
    process.stdout.write(buildOsc11Query());
  };

  const applyTheme = (nextTheme: DeckTheme, nextConfig?: HerdrThemeConfig) => {
    let deckKeyChanged = false;
    if (nextConfig) {
      activeConfig = nextConfig;
      const nextToggleKey = nextConfig.deckToggleRemoteKey ?? DEFAULT_TOGGLE_REMOTE_KEY;
      if (nextToggleKey !== toggleRemoteKey) {
        toggleRemoteKey = nextToggleKey;
        deckKeyChanged = true;
      }
    }
    const nextSig = getThemeSignature(nextTheme);
    if (nextSig !== activeThemeSig || deckKeyChanged) {
      activeTheme = nextTheme;
      activeThemeSig = nextSig;
      scheduleRender(true);
    }
  };

  configWatcher = watchHerdrConfig(
    (nextTheme, nextConfig) => {
      if (exiting) return;
      if (!nextConfig.autoSwitch) {
        osc11QuerySent = false;
      }
      applyTheme(nextTheme, nextConfig);
      if (nextConfig.autoSwitch) {
        maybeQueryOsc11();
      }
    },
    {
      getAppearance: () => currentAppearance,
    },
  );

  const rebuildItemsFromSnapshot = () => {
    const sources: MachineSnapshotSource[] = [];
    if (snapshot) {
      sources.push({
        snapshot,
        excludePaneId: selfPaneId,
        gitInfoByCwd,
        cwdByPaneId: resolvedCwdByPaneId,
      });
    }
    for (const machine of remoteMachines) {
      const rSnap = remoteSnapshots.get(machine.id);
      if (!rSnap) continue;
      sources.push({
        machineId: machine.id,
        machineLabel: machine.label,
        snapshot: rSnap,
      });
    }
    items = buildMultiMachineDeckItems(sources, persisted, snippetsByKey, Date.now());
  };

  const pruneStaleItemCaches = () => {
    const activeKeys = new Set(items.map((x) => x.itemKey));
    for (const key of previewCache.keys()) {
      if (!activeKeys.has(key)) previewCache.delete(key);
    }
    for (const key of snippetsByKey.keys()) {
      if (!activeKeys.has(key)) snippetsByKey.delete(key);
    }
    for (const key of lastFetchedRevision.keys()) {
      if (!activeKeys.has(key)) lastFetchedRevision.delete(key);
    }
    for (const key of lastSnippetFetchedAt.keys()) {
      if (!activeKeys.has(key)) lastSnippetFetchedAt.delete(key);
    }
    for (const key of autoCloseAfterShipKeys) {
      if (!activeKeys.has(key)) autoCloseAfterShipKeys.delete(key);
    }
    for (const key of shippingItemKeys) {
      if (!activeKeys.has(key)) shippingItemKeys.delete(key);
    }
    const localPaneIds = new Set(
      (snapshot?.agents ?? []).map((a) => a.pane_id),
    );
    for (const paneId of resolvedCwdByPaneId.keys()) {
      if (!localPaneIds.has(paneId)) {
        resolvedCwdByPaneId.delete(paneId);
        processInfoFetchedAt.delete(paneId);
      }
    }
  };

  const scheduleFollowUp = (delayMs: number, fn: () => void): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      followUpTimers.delete(timer);
      if (!exiting) {
        fn();
      }
    }, delayMs);
    followUpTimers.add(timer);
    return timer;
  };

  const clearPendingRemovalAnchor = () => {
    pendingRemovalAnchor = null;
  };

  const triggerGitRefresh = (force = false) => {
    if (!snapshot || gitRefreshInFlight || exiting) return;
    const snap = snapshot;
    const localAgents = snap.agents.filter((a) => !selfPaneId || a.pane_id !== selfPaneId);
    if (localAgents.length === 0) return;

    gitRefreshInFlight = true;
    void (async () => {
      const nowMs = Date.now();
      let cwdChanged = false;
      const toProbeProcess = localAgents.filter((a) => {
        if (force) return true;
        const last = processInfoFetchedAt.get(a.pane_id) ?? 0;
        return nowMs - last >= 5000;
      });
      if (toProbeProcess.length > 0) {
        await Promise.all(
          toProbeProcess.map(async (agent) => {
            try {
              const pInfo = await client.getPaneProcessInfo(agent.pane_id);
              processInfoFetchedAt.set(agent.pane_id, nowMs);
              const nextCwd = resolveProcessInfoCwd(pInfo, agent.agent);
              const prevCwd = resolvedCwdByPaneId.get(agent.pane_id) ?? null;
              if (nextCwd) {
                resolvedCwdByPaneId.set(agent.pane_id, nextCwd);
              } else {
                resolvedCwdByPaneId.delete(agent.pane_id);
              }
              if (prevCwd !== nextCwd) {
                cwdChanged = true;
              }
            } catch {
              // Keep last known cwd override if process_info RPC is unavailable
            }
          }),
        );
      }

      if (exiting) return;
      const cwds = collectSnapshotGitCwds(snap, selfPaneId, resolvedCwdByPaneId);
      const { changed } =
        cwds.length > 0
          ? await refreshGitInfoForCwds(cwds, gitCache, { force })
          : { changed: false };
      if (exiting) return;

      for (const [cwd, entry] of gitCache) {
        gitInfoByCwd.set(cwd, entry.info);
      }
      if ((changed || cwdChanged) && snapshot) {
        rebuildItemsFromSnapshot();
        scheduleRender();
      }
      if (ggBinary && autoCloseAfterShipKeys.size > 0) {
        for (const item of items) {
          if (
            autoCloseAfterShipKeys.has(item.itemKey) &&
            !shippingItemKeys.has(item.itemKey) &&
            isReadyToAutoCloseAfterShip(item)
          ) {
            autoCloseAfterShipKeys.delete(item.itemKey);
            void closePaneAndRemoveWorktree(item);
          }
        }
      }
    })().finally(() => {
      gitRefreshInFlight = false;
    });
  };

  const fetchPreviewForItem = async (target: DeckAgentItem, seq: number) => {
    try {
      const readVisible = async () =>
        target.machineId
          ? remoteClient.readPane(target.machineId, target.paneId, {
              source: "visible",
              format: "ansi",
              revision: target.revision,
            })
          : client.readPane(target.paneId, {
              source: "visible",
              format: "ansi",
              stripAnsi: false,
            });

      let readRes = isSwarmBoardView(target)
        ? await readVisible()
        : target.machineId
          ? await remoteClient.readPane(target.machineId, target.paneId, {
              source: "recent_unwrapped",
              format: "ansi",
              lines: 80,
              revision: target.revision,
            })
          : await client.readPane(target.paneId, {
              source: "recent_unwrapped",
              format: "ansi",
              stripAnsi: false,
              lines: 80,
            });
      if (exiting) return;

      // Full-screen Swarm Board can exceed 80 rows (with blank padding above its footer),
      // so if `recent_unwrapped` truncated the header while showing the board footer, re-read `visible`.
      if (
        !isSwarmBoardView(target) &&
        isAgyAgent(target.agentKind) &&
        /tab switch pane\s*·.*esc back/i.test(readRes.text) &&
        !/Swarm board\b/i.test(readRes.text)
      ) {
        readRes = await readVisible();
        if (exiting) return;
      }

      previewCache.set(target.itemKey, readRes.text);
      snippetsByKey.set(target.itemKey, readRes.text);
      lastFetchedRevision.set(target.itemKey, readRes.revision || target.revision);
      lastSnippetFetchedAt.set(target.itemKey, Date.now());

      const targetSnap = target.machineId
        ? remoteSnapshots.get(target.machineId) ?? null
        : snapshot;
      if (targetSnap && isAgyAgent(target.agentKind)) {
        const swarmByKey = extractSwarmMapFromSnippets(
          targetSnap,
          snippetsByKey,
          target.machineId ?? null,
        );
        const screenWorkingKeys = extractAgyWorkingKeysFromSnippets(
          targetSnap,
          snippetsByKey,
          target.machineId ?? null,
        );
        persisted = loadDeckState();
        if (
          reconcileTimersWithSnapshot(
            persisted,
            targetSnap,
            Date.now(),
            target.machineId ?? null,
            swarmByKey,
            screenWorkingKeys,
          )
        ) {
          saveDeckState(persisted);
        }
      }

      // Strict generation & selection guard: never let a stale response overwrite a newer selection
      const currentSel = getSelectedItem();
      if (seq !== previewRequestSeq || currentSel?.itemKey !== target.itemKey) {
        return;
      }

      const previewChanged = previewText !== readRes.text;
      previewText = readRes.text;

      rebuildItemsFromSnapshot();
      if (previewChanged || isAgyAgent(target.agentKind)) {
        scheduleRender();
      }
    } catch {
      // Ignore transient read error if pane closed or remote machine disconnected
    }
  };

  const requestSelectedPreview = (debounceMs = 0) => {
    if (previewDebounceTimer) {
      clearTimeout(previewDebounceTimer);
      previewDebounceTimer = null;
    }

    const sel = getSelectedItem();
    if (!sel) {
      previewRequestSeq += 1;
      previewText = "";
      scheduleRender();
      return;
    }

    const seq = ++previewRequestSeq;
    const targetSnapshot = { ...sel };

    // Immediately show cached preview for this pane so rapid j/k navigation never flashes blank or old pane
    const cached = previewCache.get(targetSnapshot.itemKey);
    if (cached !== undefined) {
      previewText = cached;
    } else {
      previewText = "";
    }

    if (debounceMs <= 0) {
      void fetchPreviewForItem(targetSnapshot, seq);
      return;
    }

    previewDebounceTimer = setTimeout(() => {
      previewDebounceTimer = null;
      if (exiting || seq !== previewRequestSeq) return;
      void fetchPreviewForItem(targetSnapshot, seq);
    }, debounceMs);
  };

  const refreshSnippetsForPriorityAgents = async (
    snap: SessionSnapshot,
    machineId: string | null = null,
  ) => {
    const candidates = snap.agents.filter(
      (a) =>
        (machineId !== null || a.pane_id !== selfPaneId) &&
        (a.agent_status === "blocked" ||
          a.agent_status === "done" ||
          a.agent_status === "working" ||
          isAgyAgent(a.agent)),
    );

    const nowMs = Date.now();
    const limit = machineId ? 10 : 20;
    await Promise.all(
      candidates.slice(0, limit).map(async (agent) => {
        const key = makeAgentTimerKey(agent.pane_id, machineId);
        const prevRev = lastFetchedRevision.get(key);
        const lastFetchedAt = lastSnippetFetchedAt.get(key) ?? 0;
        const staleAgyProbe =
          isAgyAgent(agent.agent) && nowMs - lastFetchedAt >= AGY_SWARM_REPROBE_INTERVAL_MS;
        if (
          prevRev !== undefined &&
          prevRev === agent.revision &&
          snippetsByKey.has(key) &&
          !staleAgyProbe
        ) {
          return;
        }
        try {
          const res = machineId
            ? await remoteClient.readPane(machineId, agent.pane_id, {
                source: "detection",
                format: "text",
                revision: agent.revision,
              })
            : await client.readPane(agent.pane_id, {
                source: "detection",
                format: "text",
                stripAnsi: true,
              });
          snippetsByKey.set(key, res.text);
          lastFetchedRevision.set(key, res.revision || agent.revision);
          lastSnippetFetchedAt.set(key, nowMs);
        } catch {
          // ignore
        }
      }),
    );
  };

  const refreshRemoteSnapshots = async (forceMachineList = false) => {
    if (remoteRefreshInFlight || exiting) return;
    remoteRefreshInFlight = true;
    const nowMs = Date.now();
    lastRemoteSnapshotFetchMs = nowMs;

    try {
      if (forceMachineList || nowMs - lastMachineListFetchMs >= REMOTE_MACHINE_LIST_TTL_MS) {
        remoteMachines = await remoteClient.listEnabledMachines();
        lastMachineListFetchMs = Date.now();
        const activeIds = new Set(remoteMachines.map((m) => m.id));
        for (const cachedId of [...remoteSnapshots.keys()]) {
          if (!activeIds.has(cachedId)) {
            remoteSnapshots.delete(cachedId);
          }
        }
      }

      if (remoteMachines.length === 0 || exiting) {
        return;
      }

      const fetchedSnapshots: Array<{ machineId: string; snapshot: SessionSnapshot }> = [];
      await Promise.all(
        remoteMachines.map(async (machine) => {
          try {
            const rSnap = await remoteClient.getSnapshot(machine.id);
            if (exiting) return;
            fetchedSnapshots.push({ machineId: machine.id, snapshot: rSnap });
            await refreshSnippetsForPriorityAgents(rSnap, machine.id);
          } catch {
            // Machine might be temporarily unreachable; keep last known snapshot or skip silently
          }
        }),
      );

      if (exiting) return;

      persisted = loadDeckState();
      let stateDirty = false;
      const reconcileNowMs = Date.now();
      for (const { machineId, snapshot: rSnap } of fetchedSnapshots) {
        remoteSnapshots.set(machineId, rSnap);
        const swarmByKey = extractSwarmMapFromSnippets(rSnap, snippetsByKey, machineId);
        const screenWorkingKeys = extractAgyWorkingKeysFromSnippets(rSnap, snippetsByKey, machineId);
        if (
          reconcileTimersWithSnapshot(
            persisted,
            rSnap,
            reconcileNowMs,
            machineId,
            swarmByKey,
            screenWorkingKeys,
          )
        ) {
          stateDirty = true;
        }
      }
      if (stateDirty) {
        saveDeckState(persisted);
      }

      if (
        pendingRemovalAnchor &&
        reconcileNowMs - pendingRemovalAnchor.createdAtMs > REMOVAL_ANCHOR_TTL_MS
      ) {
        pendingRemovalAnchor = null;
      }

      const prevSelectedKey = selectedItemKey;
      rebuildItemsFromSnapshot();
      pruneStaleItemCaches();
      const vis = getCurrentVisible();
      const nextVisibleKeys = vis.map((x) => x.itemKey);
      if (
        pendingRemovalAnchor &&
        selectedItemKey === pendingRemovalAnchor.itemKey &&
        !nextVisibleKeys.includes(pendingRemovalAnchor.itemKey)
      ) {
        selectedItemKey = resolveSelectionAfterRemoval(
          pendingRemovalAnchor.prevVisibleKeys,
          pendingRemovalAnchor.itemKey,
          nextVisibleKeys,
        );
        pendingRemovalAnchor = null;
      } else if (!selectedItemKey || !vis.some((x) => x.itemKey === selectedItemKey)) {
        selectedItemKey = vis[0]?.itemKey ?? null;
      }

      if (pendingRemovalAnchor && !nextVisibleKeys.includes(pendingRemovalAnchor.itemKey)) {
        pendingRemovalAnchor = null;
      }

      const sel = getSelectedItem();
      if (sel?.itemKey !== prevSelectedKey) {
        requestSelectedPreview(0);
      }
      scheduleRender();
    } finally {
      remoteRefreshInFlight = false;
    }
  };

  const refreshSnapshot = async (preserveSelection = true) => {
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      const snap = await client.getSnapshot();
      snapshot = snap;
      if (!originFocusedPaneId && snap.focused_pane_id) {
        originFocusedPaneId = snap.focused_pane_id;
      }

      await refreshSnippetsForPriorityAgents(snap, null);
      lastLocalAgyProbeMs = Date.now();

      const nowMs = Date.now();
      const swarmByKey = extractSwarmMapFromSnippets(snap, snippetsByKey, null);
      const screenWorkingKeys = extractAgyWorkingKeysFromSnippets(snap, snippetsByKey, null);
      persisted = loadDeckState();
      const dirty = reconcileTimersWithSnapshot(
        persisted,
        snap,
        nowMs,
        null,
        swarmByKey,
        screenWorkingKeys,
      );
      if (dirty) {
        saveDeckState(persisted);
      }

      if (pendingRemovalAnchor && nowMs - pendingRemovalAnchor.createdAtMs > REMOVAL_ANCHOR_TTL_MS) {
        pendingRemovalAnchor = null;
      }

      const prevSelectedKey = selectedItemKey;
      rebuildItemsFromSnapshot();
      pruneStaleItemCaches();

      const vis = getCurrentVisible();
      const nextVisibleKeys = vis.map((x) => x.itemKey);
      if (
        preserveSelection &&
        pendingRemovalAnchor &&
        selectedItemKey === pendingRemovalAnchor.itemKey &&
        !nextVisibleKeys.includes(pendingRemovalAnchor.itemKey)
      ) {
        selectedItemKey = resolveSelectionAfterRemoval(
          pendingRemovalAnchor.prevVisibleKeys,
          pendingRemovalAnchor.itemKey,
          nextVisibleKeys,
        );
        pendingRemovalAnchor = null;
      } else if (!preserveSelection || !selectedItemKey || !vis.some((x) => x.itemKey === selectedItemKey)) {
        selectedItemKey = vis[0]?.itemKey ?? null;
      }

      if (pendingRemovalAnchor && !nextVisibleKeys.includes(pendingRemovalAnchor.itemKey)) {
        pendingRemovalAnchor = null;
      }

      const sel = getSelectedItem();
      if (sel && previewCache.has(sel.itemKey)) {
        previewText = previewCache.get(sel.itemKey)!;
      } else if (!sel || sel.itemKey !== prevSelectedKey) {
        previewText = "";
      }

      scheduleRender();
      requestSelectedPreview(0);
      triggerGitRefresh(false);
    } catch (err) {
      setToast(
        `无法读取 Herdr 状态: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refreshSnapshot(true);
      }
    }
  };

  const getLocalAgentPaneIds = (): string[] =>
    items.filter((x) => !x.machineId).map((x) => x.paneId);

  const startSubscriptions = (agentPaneIds: string[]) => {
    subHandle?.close();
    const perAgentStatusSubs = agentPaneIds.map((pane_id) => ({
      type: "pane.agent_status_changed",
      pane_id,
    }));

    subHandle = client.subscribe([...GLOBAL_SUBSCRIPTIONS, ...perAgentStatusSubs], {
      onEvent: (ev) => {
        if (ev.event === "pane.agent_status_changed") {
          const paneId = typeof ev.data.pane_id === "string" ? ev.data.pane_id : null;
          const nextStatus = ev.data.agent_status as AgentStatus | undefined;
          if (paneId && nextStatus) {
            recordAgentStatusTransition(persisted, paneId, nextStatus);
            saveDeckState(persisted);
          }
        } else if (
          (ev.event === "pane.agent_detected" || ev.event === "pane_agent_detected") &&
          ev.data.released === true &&
          typeof ev.data.pane_id === "string"
        ) {
          const paneId = ev.data.pane_id;
          delete persisted.timers[paneId];
          saveDeckState(persisted);
          previewCache.delete(paneId);
          snippetsByKey.delete(paneId);
          lastFetchedRevision.delete(paneId);
        }
        void refreshSnapshot(true);
      },
      onEventsLost: () => {
        void refreshSnapshot(true).then(() => {
          startSubscriptions(getLocalAgentPaneIds());
        });
      },
      onClose: () => {
        if (!exiting) {
          setTimeout(() => {
            if (!exiting) {
              startSubscriptions(getLocalAgentPaneIds());
            }
          }, 1200);
        }
      },
    });
  };

  const cleanupAndExit = async (code = 0) => {
    if (exiting) return;
    exiting = true;
    subHandle?.close();
    configWatcher?.close();
    configWatcher = null;
    clearPendingOsc11Timer();
    if (previewDebounceTimer) clearTimeout(previewDebounceTimer);
    if (previewRefreshTimer) clearInterval(previewRefreshTimer);
    if (toastTimer) clearTimeout(toastTimer);
    for (const timer of closeCooldownTimers.values()) clearTimeout(timer);
    closeCooldownTimers.clear();
    for (const timer of followUpTimers) clearTimeout(timer);
    followUpTimers.clear();

    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
    // Ensure synchronized output is off, re-enable line auto-wrap, reset cursor shape, restore cursor, and leave alternate screen
    process.stdout.write("\x1b[?2026l\x1b[?7h\x1b[0 q\x1b[?25h\x1b[?1049l");

    await client.closePopup();
    process.exit(code);
  };

  const selectItemByKey = (nextItemKey: string) => {
    clearPendingRemovalAnchor();
    if (selectedItemKey === nextItemKey) return;
    selectedItemKey = nextItemKey;
    const cached = previewCache.get(nextItemKey);
    previewText = cached ?? "";
    scheduleRender();
    const target = items.find((x) => x.itemKey === nextItemKey);
    requestSelectedPreview(target?.machineId ? 140 : 55);
  };

  const moveSelection = (delta: number) => {
    const vis = getCurrentVisible();
    if (vis.length === 0) return;
    const idx = vis.findIndex((x) => x.itemKey === selectedItemKey);
    const cur = idx === -1 ? 0 : idx;
    const nextIdx = (cur + delta + vis.length) % vis.length;
    selectItemByKey(vis[nextIdx]!.itemKey);
  };

  const advanceToNextAttentionItem = (previousItemKey: string) => {
    const vis = getCurrentVisible();
    const nextUrgent = vis.find(
      (x) =>
        x.itemKey !== previousItemKey &&
        (x.group === "needs_you" || x.group === "review"),
    );
    if (nextUrgent) {
      selectItemByKey(nextUrgent.itemKey);
    }
  };

  const diveIntoSelectedAgent = async () => {
    const sel = getSelectedItem();
    if (!sel || exiting) return;

    // Remote machines cannot be switched to directly by local Herdr client API;
    // keep the popup open and show an inline toast so Enter gives clear feedback instead of silent no-op.
    if (sel.machineId) {
      setToast(
        `暂不支持直接跳转到远端 @${sel.machineLabel ?? sel.machineId}，请原地按 [r] 回复或 [y/n/1-4] 审批`,
        "warn",
        2800,
      );
      return;
    }

    markAgentSeenInDeck(
      persisted,
      {
        pane_id: sel.paneId,
        agent_status: sel.rawStatus,
        completion_seq: sel.completionSeq,
        revision: sel.revision,
        swarmPostCount: sel.swarm?.postCount ?? null,
      },
      Date.now(),
      null,
    );
    saveDeckState(persisted);

    const alreadyFocused =
      sel.focusedInHerdr ||
      (originFocusedPaneId !== null && sel.paneId === originFocusedPaneId);

    // IMPORTANT: Focus target FIRST before closing popup (popup.close terminates us via SIGHUP).
    // If target is already the focused underlying pane, skip redundant focus RPCs and close cleanly!
    if (!alreadyFocused) {
      try {
        await client.focusWorkspace(sel.workspaceId);
      } catch {
        // continue to agent/pane focus fallback
      }
      try {
        await client.focusAgent(sel.paneId);
      } catch {
        try {
          await client.focusPaneAcrossWorkspaces(sel.paneId, sel.workspaceId, sel.tabId);
        } catch {
          // still close popup cleanly
        }
      }
    }

    await cleanupAndExit(0);
  };

  const quickSendKeyToSelected = async (herdrKey: string, label?: string) => {
    const sel = getSelectedItem();
    if (!sel) return;
    const wasUrgent = sel.group === "needs_you";
    const machineTag = sel.machineLabel ? `@${sel.machineLabel} ` : "";
    try {
      if (sel.machineId) {
        await remoteClient.sendAgentKeys(sel.machineId, sel.paneId, [herdrKey]);
      } else {
        await client.sendAgentKeys(sel.paneId, [herdrKey]);
      }
      setToast(`已发送 [${label ?? herdrKey}] → ${machineTag}${sel.primaryTitle}`, "ok", 2000);
      scheduleFollowUp(sel.machineId ? 300 : 140, () => {
        requestSelectedPreview(0);
        const refreshPromise = sel.machineId
          ? refreshRemoteSnapshots(false)
          : refreshSnapshot(true);
        void refreshPromise.then(() => {
          if (wasUrgent && focusMode === "list") {
            const updated = items.find((x) => x.itemKey === sel.itemKey);
            if (updated && updated.group !== "needs_you") {
              advanceToNextAttentionItem(sel.itemKey);
            }
          }
        });
      });
    } catch (err) {
      try {
        if (sel.machineId) {
          await remoteClient.sendPaneKeys(sel.machineId, sel.paneId, [herdrKey]);
        } else {
          await client.sendPaneKeys(sel.paneId, [herdrKey]);
        }
        setToast(`已发送 [${label ?? herdrKey}] → ${machineTag}${sel.primaryTitle}`, "ok", 2000);
        scheduleFollowUp(sel.machineId ? 300 : 140, () => {
          requestSelectedPreview(0);
        });
      } catch (err2) {
        setToast(
          `发送按键失败: ${err2 instanceof Error ? err2.message : String(err)}`,
          "error",
        );
      }
    }
  };

  const submitInlineReply = async () => {
    const sel = getSelectedItem();
    const text = replyDraft.trim();
    if (!sel || !text) {
      focusMode = "list";
      scheduleRender();
      return;
    }

    if (isSwarmBoardView(sel)) {
      focusMode = "list";
      setToast(
        "当前处于 Swarm Board 视图，请先按 [Enter] 进入并按 Esc 返回对话后再回复",
        "warn",
        3200,
      );
      return;
    }

    const machineTag = sel.machineLabel ? `@${sel.machineLabel} ` : "";
    try {
      if (sel.machineId) {
        await remoteClient.sendAgentPrompt(sel.machineId, sel.paneId, text);
      } else {
        await client.sendAgentPrompt(sel.paneId, text);
      }
      replyDraft = "";
      replyCursor = 0;
      focusMode = "list";
      markAgentSeenInDeck(
        persisted,
        {
          pane_id: sel.paneId,
          agent_status: sel.rawStatus,
          completion_seq: sel.completionSeq,
          revision: sel.revision,
          swarmPostCount: sel.swarm?.postCount ?? null,
        },
        Date.now(),
        sel.machineId,
      );
      saveDeckState(persisted);
      setToast(`已发送回复 → ${machineTag}${sel.primaryTitle}`, "ok");
      scheduleFollowUp(sel.machineId ? 350 : 180, () => {
        if (sel.machineId) {
          void refreshRemoteSnapshots(false);
        } else {
          void refreshSnapshot(true);
        }
      });
    } catch (err) {
      if (
        (err instanceof HerdrRpcError || err instanceof HerdrCliError) &&
        err.code === "agent_blocked"
      ) {
        setToast(
          "该 Agent 正卡在审批弹窗，请先用 [y/n/1-4] 审批或按 [Enter] 处理",
          "warn",
          4200,
        );
        focusMode = "list";
        scheduleRender();
        return;
      }
      setToast(
        `发送失败: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const submitPaneRename = async () => {
    const sel = getSelectedItem();
    const target = renameTargetItem ?? (sel ? { itemKey: sel.itemKey, paneId: sel.paneId, machineId: sel.machineId ?? null } : null);
    const nextLabel = renameDraft.trim() || null;
    focusMode = "list";
    renameTargetItem = null;

    if (!target) {
      scheduleRender();
      return;
    }

    try {
      if (target.machineId) {
        await remoteClient.renamePane(target.machineId, target.paneId, nextLabel);
        const rSnap = remoteSnapshots.get(target.machineId);
        const targetPane = rSnap?.panes.find((p) => p.pane_id === target.paneId);
        if (targetPane) {
          targetPane.label = nextLabel;
        }
        rebuildItemsFromSnapshot();
      } else {
        await client.renamePane(target.paneId, nextLabel);
        // Optimistically update local snapshot so card title and color refresh immediately
        if (snapshot) {
          const targetPane = snapshot.panes.find((p) => p.pane_id === target.paneId);
          if (targetPane) {
            targetPane.label = nextLabel;
          }
          rebuildItemsFromSnapshot();
        }
      }
      setToast(
        nextLabel ? `已重命名为「${nextLabel}」` : "已清除自定义 Pane 名称",
        "ok",
        2200,
      );
      if (target.machineId) {
        void refreshRemoteSnapshots(false);
      } else {
        void refreshSnapshot(true);
      }
    } catch (err) {
      setToast(
        `重命名失败: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const markSelectedReviewed = () => {
    const sel = getSelectedItem();
    if (!sel) return;
    markAgentSeenInDeck(
      persisted,
      {
        pane_id: sel.paneId,
        agent_status: sel.rawStatus,
        completion_seq: sel.completionSeq,
        revision: sel.revision,
        swarmPostCount: sel.swarm?.postCount ?? null,
      },
      Date.now(),
      sel.machineId,
    );
    saveDeckState(persisted);
    rebuildItemsFromSnapshot();
    setToast(`已将 ${sel.primaryTitle} 标记为已审阅`, "ok", 1800);
    advanceToNextAttentionItem(sel.itemKey);
    scheduleRender();
  };

  const toggleSleepSelected = () => {
    const sel = getSelectedItem();
    if (!sel) return;
    clearPendingRemovalAnchor();

    if (sel.group === "working" || sel.group === "needs_you") {
      setToast("活跃或阻塞中的 Agent 不可休眠", "warn", 2400);
      return;
    }

    if (sel.group === "sleeping") {
      wakeAgentInDeck(persisted, sel.paneId, Date.now(), sel.machineId);
      saveDeckState(persisted);
      rebuildItemsFromSnapshot();
      const nextVis = getCurrentVisible();
      if (!nextVis.some((x) => x.itemKey === sel.itemKey)) {
        selectedItemKey = nextVis[0]?.itemKey ?? null;
      } else {
        selectedItemKey = sel.itemKey;
      }
      requestSelectedPreview(0);
      setToast(`已唤醒 ${sel.primaryTitle}`, "ok", 2200);
      return;
    }

    const prevVis = getCurrentVisible();
    const prevIdx = Math.max(
      0,
      prevVis.findIndex((x) => x.itemKey === sel.itemKey),
    );
    setAgentSleepingInDeck(
      persisted,
      {
        pane_id: sel.paneId,
        agent_status: sel.rawStatus,
        completion_seq: sel.completionSeq,
        state_change_seq: sel.stateChangeSeq,
        revision: sel.revision,
        swarmPostCount: sel.swarm?.postCount ?? null,
      },
      Date.now(),
      sel.machineId,
    );
    saveDeckState(persisted);
    rebuildItemsFromSnapshot();
    const nextVis = getCurrentVisible();
    if (!nextVis.some((x) => x.itemKey === sel.itemKey)) {
      selectedItemKey =
        nextVis.length > 0
          ? (nextVis[Math.min(prevIdx, nextVis.length - 1)]?.itemKey ?? null)
          : null;
      requestSelectedPreview(0);
    }
    setToast(
      showSleeping
        ? `已休眠 ${sel.primaryTitle}`
        : `已休眠 ${sel.primaryTitle} · 按 [S] 展开查看`,
      "ok",
      2400,
    );
  };

  const closeSelectedIdleAgent = async () => {
    const sel = getSelectedItem();
    if (!sel || exiting) return;

    const machineTag = sel.machineLabel ? `@${sel.machineLabel} ` : "";

    if (canCloseIdleAgent(sel) && closeCooldownTimers.has(sel.itemKey)) {
      setToast(`正在关闭 ${machineTag}${sel.primaryTitle}…`, "info", 1600);
      return;
    }

    const prevVisibleKeys = getCurrentVisible().map((x) => x.itemKey);
    const shouldTrackRemoval = canCloseIdleAgent(sel) && !closingItemKeys.has(sel.itemKey);
    if (shouldTrackRemoval) {
      selectedItemKey = sel.itemKey;
      pendingRemovalAnchor = {
        itemKey: sel.itemKey,
        prevVisibleKeys,
        createdAtMs: Date.now(),
      };
    }

    const res = await closeIdleAgent(sel, {
      closingKeys: closingItemKeys,
      getAgent: (target) =>
        target.machineId
          ? remoteClient.getAgent(target.machineId, target.paneId)
          : client.getAgent(target.paneId),
      sendAgentKeys: (target, keys) =>
        target.machineId
          ? remoteClient.sendAgentKeys(target.machineId, target.paneId, keys)
          : client.sendAgentKeys(target.paneId, keys),
      onSent: (target) => {
        if (exiting) return;
        const existingCooldown = closeCooldownTimers.get(target.itemKey);
        if (existingCooldown) clearTimeout(existingCooldown);
        const cooldownTimer = setTimeout(() => {
          closeCooldownTimers.delete(target.itemKey);
        }, 450);
        closeCooldownTimers.set(target.itemKey, cooldownTimer);
      },
    });

    if (exiting) return;

    const triggerImmediateRefresh = () => {
      if (sel.machineId) {
        void refreshRemoteSnapshots(false);
      } else {
        void refreshSnapshot(true);
      }
    };

    switch (res.outcome) {
      case "blocked_by_state":
        if (pendingRemovalAnchor?.itemKey === sel.itemKey) {
          pendingRemovalAnchor = null;
        }
        setToast(res.message, "warn", 2600);
        return;

      case "in_flight":
        setToast(`正在关闭 ${machineTag}${sel.primaryTitle}…`, "info", 1600);
        return;

      case "status_changed":
        if (pendingRemovalAnchor?.itemKey === sel.itemKey) {
          pendingRemovalAnchor = null;
        }
        setToast(
          res.liveStatus === "done"
            ? `${machineTag}${sel.primaryTitle} 刚完成新任务等待审阅，已取消关闭`
            : `${machineTag}${sel.primaryTitle} 状态已变为运行/待处理，已取消关闭`,
          "warn",
          2800,
        );
        triggerImmediateRefresh();
        return;

      case "already_exited":
        setToast(`${machineTag}${sel.primaryTitle} 已退出`, "info", 2200);
        triggerImmediateRefresh();
        return;

      case "sent": {
        setToast(`已发送退出信号 (Ctrl+D) → ${machineTag}${sel.primaryTitle}`, "ok", 2200);

        const delays = sel.machineId ? [500, 1600] : [250, 900];
        for (const delay of delays) {
          scheduleFollowUp(delay, () => {
            requestSelectedPreview(0);
            triggerImmediateRefresh();
          });
        }
        return;
      }

      case "error":
        if (pendingRemovalAnchor?.itemKey === sel.itemKey) {
          pendingRemovalAnchor = null;
        }
        setToast(`关闭 Agent 失败: ${res.message}`, "error", 3200);
        return;
    }
  };

  const closePaneAndRemoveWorktree = async (item: DeckAgentItem) => {
    if (exiting || shippingItemKeys.has(item.itemKey)) return;
    shippingItemKeys.add(item.itemKey);

    const prevVisibleKeys = getCurrentVisible().map((x) => x.itemKey);
    pendingRemovalAnchor = {
      itemKey: item.itemKey,
      prevVisibleKeys,
      createdAtMs: Date.now(),
    };

    try {
      try {
        await client.closePane(item.paneId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not[_\s-]?found/i.test(msg)) {
          if (pendingRemovalAnchor?.itemKey === item.itemKey) {
            pendingRemovalAnchor = null;
          }
          setToast(`关闭 Pane 失败: ${msg}`, "error", 3200);
          return;
        }
      }

      if (ggBinary && item.gitInfo?.isWorktree && item.cwd) {
        // Wait briefly so the closed pane's process releases the worktree directory before removal.
        await new Promise((r) => setTimeout(r, 350));
        if (exiting) return;
        const rmRes = await runGitGuardRemoveWorktree(
          ggBinary,
          item.cwd,
          item.gitInfo.mainRepoPath,
        );
        if (rmRes.ok) {
          setToast(`已关闭 ${item.primaryTitle} 并移除 worktree`, "ok", 2600);
        } else {
          setToast(`Pane 已关闭，移除 worktree 提示: ${rmRes.output.split(/\r?\n/)[0] ?? ""}`, "warn", 3400);
        }
      } else {
        setToast(`已关闭 ${item.primaryTitle} Pane`, "ok", 2200);
      }

      void refreshSnapshot(true);
    } finally {
      shippingItemKeys.delete(item.itemKey);
    }
  };

  const checkpointCommitSelected = async () => {
    const sel = getSelectedItem();
    if (!sel || exiting) return;

    if (isSwarmBoardView(sel)) {
      setToast("当前处于 Swarm Board，请先退出 Board 返回对话后再执行提交", "warn", 2800);
      return;
    }

    const plan = classifyCheckpointCommit(sel);
    if (plan.kind === "blocked") {
      setToast(plan.reason, "warn", 2600);
      return;
    }

    try {
      await client.sendAgentPrompt(sel.paneId, buildAgentCheckpointCommitPrompt());
      setToast(`已派发本地 commit → ${sel.primaryTitle}（保留 worktree 继续开发）`, "ok", 2800);
      scheduleFollowUp(1500, () => {
        triggerGitRefresh(true);
        void refreshSnapshot(true);
      });
    } catch (err) {
      setToast(
        `发送提交指令失败: ${err instanceof Error ? err.message : String(err)}`,
        "error",
        3200,
      );
    }
  };

  const shipAndCleanSelected = async () => {
    const sel = getSelectedItem();
    if (!sel || exiting || !ggBinary) return;

    if (shippingItemKeys.has(sel.itemKey)) {
      setToast(`正在交付收尾 ${sel.primaryTitle}…`, "info", 1600);
      return;
    }

    const plan = classifyShipPlan(sel);
    if (plan.kind === "blocked") {
      setToast(plan.reason, "warn", 2800);
      return;
    }

    if (plan.kind === "close_and_prune") {
      await closePaneAndRemoveWorktree(sel);
      return;
    }

    if (plan.kind === "agent_commit_and_land") {
      if (isSwarmBoardView(sel)) {
        setToast("当前处于 Swarm Board，请先退出 Board 返回对话后再执行交付", "warn", 2800);
        return;
      }
      autoCloseAfterShipKeys.add(sel.itemKey);
      const prompt = buildAgentCommitAndLandPrompt(sel.gitInfo?.baseBranch);
      try {
        await client.sendAgentPrompt(sel.paneId, prompt);
        setToast(`已派发 commit + gg land → ${sel.primaryTitle}（完成后自动收尾）`, "ok", 3200);
        scheduleFollowUp(1500, () => {
          triggerGitRefresh(true);
          void refreshSnapshot(true);
        });
      } catch (err) {
        autoCloseAfterShipKeys.delete(sel.itemKey);
        setToast(
          `发送交付指令失败: ${err instanceof Error ? err.message : String(err)}`,
          "error",
          3200,
        );
      }
      return;
    }

    // plan.kind === "direct_land_and_close"
    shippingItemKeys.add(sel.itemKey);
    setToast(`正在执行 gg land → ${sel.primaryTitle}…`, "info", 3000);
    try {
      const landRes = await runGitGuardLand(ggBinary, sel.cwd!);
      if (exiting) return;
      if (!landRes.ok) {
        if (landRes.isConflict) {
          setToast(`gg land 发生 rebase 冲突，按 [r] 让 Agent 解决或 [Enter] 进终端`, "warn", 4200);
        } else {
          const firstLine = landRes.output.split(/\r?\n/)[0] ?? "未知错误";
          setToast(`gg land 失败: ${firstLine}`, "error", 3600);
        }
        triggerGitRefresh(true);
        return;
      }
      shippingItemKeys.delete(sel.itemKey);
      await closePaneAndRemoveWorktree(sel);
    } finally {
      shippingItemKeys.delete(sel.itemKey);
    }
  };

  const handleListModeKey = async (key: ParsedKey) => {
    if (key.kind === "ctrl" && key.key === "c") {
      await cleanupAndExit(0);
      return;
    }

    // Help overlay intercepts navigation cleanly
    if (showHelp) {
      if (
        (key.kind === "special" && (key.name === "esc" || key.name === "enter" || key.name === "space")) ||
        (key.kind === "char" && (key.value === "?" || key.value === "q"))
      ) {
        showHelp = false;
        scheduleRender();
      }
      return;
    }

    if (matchesDeckKey(key, toggleRemoteKey)) {
      clearPendingRemovalAnchor();
      showRemote = !showRemote;
      const vis = getCurrentVisible();
      if (!vis.some((x) => x.itemKey === selectedItemKey)) {
        selectedItemKey = vis[0]?.itemKey ?? null;
        requestSelectedPreview(0);
      }
      if (showRemote) {
        if (remoteSnapshots.size === 0) {
          setToast("正在拉取其他机器 Session…", "info", 1600);
        }
        void refreshRemoteSnapshots(true);
      } else {
        setToast("已切换为仅展示本机 Session", "info", 1400);
      }
      scheduleRender();
      return;
    }

    if (key.kind === "special") {
      switch (key.name) {
        case "esc":
          await cleanupAndExit(0);
          return;
        case "down":
          moveSelection(1);
          return;
        case "up":
          moveSelection(-1);
          return;
        case "enter":
          await diveIntoSelectedAgent();
          return;
        default:
          break;
      }
    }

    if (key.kind === "ctrl") {
      if (key.key === "n" || key.key === "j") {
        moveSelection(1);
        return;
      }
      if (key.key === "p" || key.key === "k") {
        moveSelection(-1);
        return;
      }
      if (key.key === "r") {
        await refreshSnapshot(true);
        triggerGitRefresh(true);
        if (showRemote) {
          void refreshRemoteSnapshots(true);
          setToast("已刷新全部本地及远端 Agent 状态", "info", 1400);
        } else {
          setToast("已刷新本机 Agent 状态", "info", 1400);
        }
        return;
      }
    }

    if (key.kind === "char") {
      switch (key.value) {
        case "?":
          showHelp = true;
          scheduleRender();
          return;
        case "q":
          await cleanupAndExit(0);
          return;
        case "j":
          moveSelection(1);
          return;
        case "k":
          moveSelection(-1);
          return;
        case "g": {
          const vis = getCurrentVisible();
          if (vis[0]) {
            selectItemByKey(vis[0].itemKey);
          }
          return;
        }
        case "G": {
          const vis = getCurrentVisible();
          if (vis.length > 0) {
            selectItemByKey(vis[vis.length - 1]!.itemKey);
          }
          return;
        }
        case "r":
        case "/": {
          const sel = getSelectedItem();
          if (sel) {
            if (isSwarmBoardView(sel)) {
              setToast(
                "当前处于 Swarm Board 视图，请先按 [Enter] 进入并按 Esc 返回对话后再回复",
                "warn",
                3200,
              );
              return;
            }
            focusMode = "reply";
            replyCursor = Array.from(replyDraft).length;
            scheduleRender();
          }
          return;
        }
        case "R": {
          const sel = getSelectedItem();
          if (sel) {
            focusMode = "rename";
            renameTargetItem = {
              itemKey: sel.itemKey,
              paneId: sel.paneId,
              machineId: sel.machineId ?? null,
            };
            renameDraft = sel.paneLabel ?? "";
            renameCursor = Array.from(renameDraft).length;
            scheduleRender();
          }
          return;
        }
        case "X":
          await closeSelectedIdleAgent();
          return;
        case "C":
          await checkpointCommitSelected();
          return;
        case "M":
          await shipAndCleanSelected();
          return;
        case "m":
          markSelectedReviewed();
          return;
        case "f":
          clearPendingRemovalAnchor();
          filterTab =
            filterTab === "all"
              ? "attention"
              : filterTab === "attention"
                ? "working"
                : "all";
          {
            const vis = getCurrentVisible();
            if (!vis.some((x) => x.itemKey === selectedItemKey)) {
              selectedItemKey = vis[0]?.itemKey ?? null;
              requestSelectedPreview(0);
            }
          }
          scheduleRender();
          return;
        case "z":
          clearPendingRemovalAnchor();
          showIdle = !showIdle;
          {
            const vis = getCurrentVisible();
            if (!vis.some((x) => x.itemKey === selectedItemKey)) {
              selectedItemKey = vis[0]?.itemKey ?? null;
              requestSelectedPreview(0);
            }
          }
          scheduleRender();
          return;
        case "s":
          toggleSleepSelected();
          return;
        case "S":
          clearPendingRemovalAnchor();
          showSleeping = !showSleeping;
          if (showSleeping && filterTab !== "all") {
            filterTab = "all";
          }
          {
            const vis = getCurrentVisible();
            if (!vis.some((x) => x.itemKey === selectedItemKey)) {
              selectedItemKey = vis[0]?.itemKey ?? null;
              requestSelectedPreview(0);
            }
          }
          scheduleRender();
          return;
        case "y":
        case "Y":
        case "n":
        case "N":
        case "a":
        case "1":
        case "2":
        case "3":
        case "4": {
          const sel = getSelectedItem();
          if (!sel) return;
          if (sel.group === "needs_you") {
            await quickSendKeyToSelected(key.value, key.value);
          } else if (/^[1-4]$/.test(key.value)) {
            const vis = getCurrentVisible();
            const idx = Number(key.value) - 1;
            if (vis[idx]) {
              selectItemByKey(vis[idx].itemKey);
            }
          } else {
            setToast("当前 Agent 未处于阻塞审批态，按 [r] 回复或 [Enter] 进入终端", "info", 2400);
          }
          return;
        }
        default:
          break;
      }
    }
  };

  const applyLineEditKey = (
    draft: string,
    cursor: number,
    key: ParsedKey,
  ): { draft: string; cursor: number; changed: boolean } => {
    const chars = Array.from(draft);
    const pos = Math.max(0, Math.min(chars.length, cursor));

    if (key.kind === "special") {
      switch (key.name) {
        case "left":
          return { draft, cursor: Math.max(0, pos - 1), changed: true };
        case "right":
          return { draft, cursor: Math.min(chars.length, pos + 1), changed: true };
        case "home":
          return { draft, cursor: 0, changed: true };
        case "end":
          return { draft, cursor: chars.length, changed: true };
        case "backspace":
          if (pos > 0) {
            chars.splice(pos - 1, 1);
            return { draft: chars.join(""), cursor: pos - 1, changed: true };
          }
          return { draft, cursor: pos, changed: false };
        case "delete":
          if (pos < chars.length) {
            chars.splice(pos, 1);
            return { draft: chars.join(""), cursor: pos, changed: true };
          }
          return { draft, cursor: pos, changed: false };
        case "space":
          chars.splice(pos, 0, " ");
          return { draft: chars.join(""), cursor: pos + 1, changed: true };
        default:
          return { draft, cursor: pos, changed: false };
      }
    }

    if (key.kind === "ctrl") {
      if (key.key === "a") return { draft, cursor: 0, changed: true };
      if (key.key === "e") return { draft, cursor: chars.length, changed: true };
      if (key.key === "u") {
        return { draft: chars.slice(pos).join(""), cursor: 0, changed: true };
      }
      if (key.key === "w") {
        const before = chars.slice(0, pos).join("");
        const after = chars.slice(pos).join("");
        const trimmedBefore = before.replace(/\S+\s*$/, "");
        return {
          draft: trimmedBefore + after,
          cursor: Array.from(trimmedBefore).length,
          changed: true,
        };
      }
      return { draft, cursor: pos, changed: false };
    }

    if (key.kind === "char") {
      chars.splice(pos, 0, key.value);
      return { draft: chars.join(""), cursor: pos + 1, changed: true };
    }

    return { draft, cursor: pos, changed: false };
  };

  const handleReplyModeKey = async (key: ParsedKey) => {
    if (
      (key.kind === "special" && key.name === "esc") ||
      (key.kind === "ctrl" && key.key === "c")
    ) {
      focusMode = "list";
      scheduleRender();
      return;
    }
    if (key.kind === "special" && key.name === "enter") {
      await submitInlineReply();
      return;
    }

    const next = applyLineEditKey(replyDraft, replyCursor, key);
    if (next.changed) {
      replyDraft = next.draft;
      replyCursor = next.cursor;
      scheduleRender();
    }
  };

  const handleRenameModeKey = async (key: ParsedKey) => {
    if (
      (key.kind === "special" && key.name === "esc") ||
      (key.kind === "ctrl" && key.key === "c")
    ) {
      focusMode = "list";
      renameTargetItem = null;
      scheduleRender();
      return;
    }
    if (key.kind === "special" && key.name === "enter") {
      await submitPaneRename();
      return;
    }

    const next = applyLineEditKey(renameDraft, renameCursor, key);
    if (next.changed) {
      renameDraft = next.draft;
      renameCursor = next.cursor;
      scheduleRender();
    }
  };

  // Enter alternate screen buffer + hide cursor
  process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  const dispatchParsedKeys = (keys: ParsedKey[]) => {
    if (keys.length === 0 || exiting) return;
    void (async () => {
      try {
        for (const k of keys) {
          if (exiting) break;
          if (focusMode === "reply") {
            await handleReplyModeKey(k);
          } else if (focusMode === "rename") {
            await handleRenameModeKey(k);
          } else {
            await handleListModeKey(k);
          }
        }
      } catch (err) {
        if (!exiting) {
          setToast(`操作异常: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
    })();
  };

  process.stdin.on("data", (buf: Buffer) => {
    if (exiting) return;

    // Bypass OSC 11 filtering completely when no OSC 11 query is active and nothing is buffered
    if (!osc11QuerySent && !pendingOsc11) {
      dispatchParsedKeys(parseTerminalInput(buf));
      return;
    }

    const filtered = extractOsc11FromInput(buf.toString("utf8"), pendingOsc11);
    pendingOsc11 = filtered.pending;
    clearPendingOsc11Timer();
    if (pendingOsc11) {
      pendingOsc11Timer = setTimeout(() => {
        const stale = pendingOsc11;
        pendingOsc11 = "";
        pendingOsc11Timer = null;
        // Flush non-OSC-11 user sequences (e.g. Alt+]) instead of swallowing them; drop truncated OSC 11 payloads
        if (!exiting && stale && !stale.startsWith("\x1b]11;")) {
          dispatchParsedKeys(parseTerminalInput(Buffer.from(stale, "utf8")));
        }
      }, OSC11_PENDING_TIMEOUT_MS);
      pendingOsc11Timer.unref();
    }

    if (filtered.appearance && filtered.appearance !== currentAppearance) {
      currentAppearance = filtered.appearance;
      const nextTheme = configWatcher
        ? configWatcher.reload()
        : resolveThemeFromHerdrConfig(activeConfig, currentAppearance);
      applyTheme(nextTheme);
    }

    if (!filtered.passthrough) {
      return;
    }

    dispatchParsedKeys(parseTerminalInput(Buffer.from(filtered.passthrough, "utf8")));
  });

  stdinReady = true;
  maybeQueryOsc11();

  process.stdout.on("resize", () => {
    scheduleRender(true);
  });

  process.on("SIGINT", () => void cleanupAndExit(0));
  process.on("SIGTERM", () => void cleanupAndExit(0));

  // Initial load & live subscription (local renders immediately; remote machines load on demand)
  await refreshSnapshot(false);
  const initialLocalPaneIds = getLocalAgentPaneIds();
  startSubscriptions(initialLocalPaneIds);
  if (showRemote) {
    void refreshRemoteSnapshots(true);
  }

  let knownSubSet = initialLocalPaneIds.join(",");

  // Heartbeat for live timers, local/remote preview polling, and remote machine snapshots
  previewRefreshTimer = setInterval(() => {
    if (exiting) return;

    const localPaneIds = getLocalAgentPaneIds();
    const currentSet = localPaneIds.join(",");
    if (currentSet !== knownSubSet) {
      knownSubSet = currentSet;
      startSubscriptions(localPaneIds);
    }

    const nowMs = Date.now();
    const hasActiveTimers = items.some(
      (x) =>
        (showRemote || !x.machineId) &&
        (x.group === "working" || x.group === "needs_you" || x.group === "review"),
    );
    const sel = getSelectedItem();
    const shouldPollPreview =
      !showHelp &&
      sel !== null &&
      (sel.group === "working" || sel.group === "needs_you");

    if (hasActiveTimers) {
      spinnerTick = (spinnerTick + 1) % 10;
    }

    if (shouldPollPreview) {
      if (sel.machineId) {
        if (nowMs - lastRemotePreviewPollMs >= REMOTE_PREVIEW_POLL_INTERVAL_MS) {
          lastRemotePreviewPollMs = nowMs;
          requestSelectedPreview(0);
        } else if (hasActiveTimers) {
          scheduleRender();
        }
      } else {
        requestSelectedPreview(0);
      }
    } else if (hasActiveTimers && !showHelp) {
      scheduleRender();
    }

    triggerGitRefresh(false);
    if (
      snapshot &&
      !localAgyProbeInFlight &&
      nowMs - lastLocalAgyProbeMs >= AGY_SWARM_REPROBE_INTERVAL_MS &&
      snapshot.agents.some((a) => (!selfPaneId || a.pane_id !== selfPaneId) && isAgyAgent(a.agent))
    ) {
      localAgyProbeInFlight = true;
      lastLocalAgyProbeMs = nowMs;
      const snap = snapshot;
      void refreshSnippetsForPriorityAgents(snap, null)
        .then(() => {
          if (exiting || snapshot !== snap) return;
          const swarmByKey = extractSwarmMapFromSnippets(snap, snippetsByKey, null);
          const screenWorkingKeys = extractAgyWorkingKeysFromSnippets(snap, snippetsByKey, null);
          persisted = loadDeckState();
          const dirty = reconcileTimersWithSnapshot(
            persisted,
            snap,
            Date.now(),
            null,
            swarmByKey,
            screenWorkingKeys,
          );
          if (dirty) {
            saveDeckState(persisted);
          }
          rebuildItemsFromSnapshot();
          scheduleRender();
        })
        .finally(() => {
          localAgyProbeInFlight = false;
        });
    }
    if (showRemote && nowMs - lastRemoteSnapshotFetchMs >= REMOTE_SNAPSHOT_INTERVAL_MS) {
      void refreshRemoteSnapshots(false);
    }
  }, 900);
}
