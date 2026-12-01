import {
  BOLD,
  fitAnsiColumns,
  layoutEditableInput,
  pickNameColor,
  renderBoxBottom,
  renderBoxRow,
  renderBoxTop,
  RESET,
  style,
  visibleWidth,
  wrapAnsiLine,
} from "./ansi.ts";
import { canCloseIdleAgent } from "./close-agent.ts";
import { DEFAULT_TOGGLE_REMOTE_KEY, formatDeckKeyLabel } from "./keys.ts";
import { formatDurationCompact, formatRelativeAge } from "./state.ts";
import { formatSwarmBadge, isSwarmBoardView } from "./swarm.ts";
import { DEFAULT_THEME, type DeckTheme } from "./theme.ts";
import type { AttentionGroup, DeckAgentItem, GitRepoInfo } from "./types.ts";

export type UiFocusMode = "list" | "reply" | "rename";
export type FilterTab = "all" | "attention" | "working";

export interface RenderState {
  cols: number;
  rows: number;
  items: DeckAgentItem[];
  selectedItemKey: string | null;
  focusMode: UiFocusMode;
  filterTab: FilterTab;
  showIdle: boolean;
  showSleeping?: boolean;
  showRemote?: boolean;
  toggleRemoteKey?: string;
  gitGuardAvailable?: boolean;
  showHelp: boolean;
  previewText: string;
  replyDraft: string;
  replyCursor: number;
  renameDraft: string;
  renameCursor: number;
  toastMessage: string | null;
  toastKind: "info" | "ok" | "warn" | "error";
  spinnerTick: number;
  nowMs: number;
  theme?: DeckTheme;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function getGroupMeta(
  group: AttentionGroup,
  theme: DeckTheme,
): { title: string; color: string; badge: string } {
  switch (group) {
    case "needs_you":
      return { title: "NEEDS YOU", color: theme.statusUrgent, badge: "!" };
    case "review":
      return { title: "READY FOR REVIEW", color: theme.statusReview, badge: "✓" };
    case "working":
      return { title: "WORKING", color: theme.statusWorking, badge: "↻" };
    case "idle":
      return { title: "IDLE", color: theme.statusIdle, badge: "○" };
    case "sleeping":
      return { title: "SLEEPING", color: theme.fgMuted, badge: "☾" };
  }
}

function getScopedItems(state: RenderState): DeckAgentItem[] {
  if (state.showRemote) {
    return state.items;
  }
  return state.items.filter((item) => !item.machineId);
}

export function getVisibleItems(state: RenderState): DeckAgentItem[] {
  const showSleeping = Boolean(state.showSleeping);
  const scopedItems = getScopedItems(state);
  return scopedItems.filter((item) => {
    if (state.filterTab === "attention") {
      return item.group === "needs_you" || item.group === "review";
    }
    if (state.filterTab === "working") {
      return item.group === "working" || item.group === "needs_you";
    }
    if (!showSleeping && item.group === "sleeping") {
      return false;
    }
    if (!state.showIdle && item.group === "idle") {
      const hasActive = scopedItems.some((x) => x.group !== "idle" && x.group !== "sleeping");
      return !hasActive;
    }
    return true;
  });
}

export function renderScreen(state: RenderState): string {
  const cols = Math.max(44, state.cols);
  const rows = Math.max(14, state.rows);
  const theme = state.theme ?? DEFAULT_THEME;

  const visibleItems = getVisibleItems(state);
  const selectedItem =
    visibleItems.find((x) => x.itemKey === state.selectedItemKey) ??
    visibleItems[0] ??
    null;

  const lines: string[] = [];

  // 1. Top Header Bar (1 row)
  lines.push(renderTopBar(state, cols, theme));

  // 2. Main Body (rows - 2 rows: top bar + footer bar)
  const bodyRows = Math.max(8, rows - 2);
  let hardwareCursor: { row: number; col: number } | null = null;

  if (state.showHelp) {
    lines.push(
      ...renderCheatsheetBody(cols, bodyRows, theme, state.toggleRemoteKey, state.gitGuardAvailable),
    );
  } else {
    const stacked = cols < 82;
    if (stacked) {
      const topRows = Math.max(5, Math.floor(bodyRows * 0.42));
      const bottomRows = Math.max(5, bodyRows - topRows);
      const leftLines = renderAgentListCard(
        state,
        visibleItems,
        selectedItem?.itemKey ?? null,
        cols,
        topRows,
        theme,
      );
      const rightCol = renderRightColumn(
        state,
        selectedItem,
        cols,
        bottomRows,
        1,
        1 + topRows,
        theme,
      );
      hardwareCursor = rightCol.cursor;
      lines.push(...leftLines, ...rightCol.lines);
    } else {
      const leftWidth = Math.min(50, Math.max(34, Math.floor(cols * 0.36)));
      const rightWidth = Math.max(24, cols - leftWidth);
      const leftLines = renderAgentListCard(
        state,
        visibleItems,
        selectedItem?.itemKey ?? null,
        leftWidth,
        bodyRows,
        theme,
      );
      const rightCol = renderRightColumn(
        state,
        selectedItem,
        rightWidth,
        bodyRows,
        leftWidth + 1,
        2,
        theme,
      );
      hardwareCursor = rightCol.cursor;
      for (let r = 0; r < bodyRows; r++) {
        const l = leftLines[r] ?? " ".repeat(leftWidth);
        const rt = rightCol.lines[r] ?? " ".repeat(rightWidth);
        lines.push(`${l}${rt}`);
      }
    }
  }

  // 3. Compact Footer Bar (1 row)
  lines.push(renderFooterBar(state, cols, theme));

  // Wrap frame with DEC 2026 Synchronized Output (BSU/ESU) + disable line auto-wrap (DECAWM off)
  // + explicit 1-based row positioning (\x1b[r;1H) per line so an exotic wide glyph in the right
  // preview pane can NEVER wrap and scroll Row 1 (Top Bar) off the top of the viewport.
  const body = lines
    .slice(0, rows)
    .map((line, idx) => `\x1b[${idx + 1};1H${line}\x1b[K`)
    .join("");

  const cursorSuffix = hardwareCursor
    ? `\x1b[${hardwareCursor.row};${hardwareCursor.col}H\x1b[6 q\x1b[?25h`
    : "\x1b[?25l";

  return `\x1b[?2026h\x1b[?7l\x1b[?25l${body}${cursorSuffix}\x1b[?2026l`;
}

function renderTopBar(state: RenderState, cols: number, theme: DeckTheme): string {
  const scopedItems = getScopedItems(state);
  const counts = {
    needs_you: 0,
    review: 0,
    working: 0,
    idle: 0,
    sleeping: 0,
  };
  for (const item of scopedItems) {
    counts[item.group] += 1;
  }

  const brandLabel = `${theme.bgBrand}${theme.fgBrand}${BOLD} ◈ HERDR DECK ${RESET}`;

  const badges: string[] = [];
  if (counts.needs_you > 0) {
    badges.push(`${theme.bgUrgent}${theme.fgUrgentBadge}${BOLD} ! ${counts.needs_you} 待审批 ${RESET}`);
  } else {
    badges.push(`${theme.bgPill}${theme.fgPillMuted} · 0 阻塞 ${RESET}`);
  }

  if (counts.review > 0) {
    badges.push(`${theme.bgPill}${theme.fgPillReview}${BOLD} ✓ ${counts.review} 待审阅 ${RESET}`);
  }

  const spin = SPINNER_FRAMES[state.spinnerTick % SPINNER_FRAMES.length]!;
  if (counts.working > 0) {
    badges.push(`${theme.bgPill}${theme.fgPillWorking} ${spin} ${counts.working} 运行中 ${RESET}`);
  }

  badges.push(
    `${theme.bgPill}${theme.fgPillMuted} ○ ${counts.idle} 空闲${state.showIdle ? "" : " (隐藏)"} ${RESET}`,
  );

  if (counts.sleeping > 0) {
    badges.push(
      `${theme.bgPill}${theme.fgPillMuted} ☾ ${counts.sleeping}${state.showSleeping ? " 休眠" : ""} ${RESET}`,
    );
  }

  const filterTag =
    state.filterTab === "all"
      ? "全部"
      : state.filterTab === "attention"
        ? "仅待办"
        : "活跃";

  const keyLabel = formatDeckKeyLabel(state.toggleRemoteKey ?? DEFAULT_TOGGLE_REMOTE_KEY);
  const scopeTag = state.showRemote ? "+远端" : "仅本机";

  const barSep = theme.bgBar ? `${theme.bgBar} ${RESET}` : " ";
  const leftPart = `${brandLabel}${barSep}${badges.join(barSep)}`;
  const rightPart =
    `${theme.bgPill}${theme.fgPill} [${keyLabel}] ${scopeTag} ${RESET}` +
    `${barSep}${theme.bgPill}${theme.fgPill} [f] ${filterTag} ${RESET}`;

  const leftW = visibleWidth(leftPart);
  const rightW = visibleWidth(rightPart);

  if (leftW + rightW + 1 <= cols) {
    const gapSpaces = " ".repeat(cols - leftW - rightW);
    const gap = theme.bgBar ? `${theme.bgBar}${gapSpaces}${RESET}` : gapSpaces;
    return `${leftPart}${gap}${rightPart}`;
  }

  return fitAnsiColumns(leftPart, cols, {
    pad: true,
    padBg: theme.bgBar || undefined,
    ellipsisColor: theme.fgBarDesc,
  });
}

function renderAgentListCard(
  state: RenderState,
  visibleItems: DeckAgentItem[],
  selectedItemKey: string | null,
  width: number,
  height: number,
  theme: DeckTheme,
): string[] {
  const isFocused = state.focusMode === "list";
  const borderColor = isFocused ? theme.borderFocus : theme.borderDefault;
  const titleColor = isFocused ? `${BOLD}${theme.borderFocus}` : theme.fgSecondary;
  const title = `${titleColor}Agent 队列${RESET}`;
  const scopedCount = getScopedItems(state).length;
  const countTag = `${theme.fgMuted}${visibleItems.length}/${scopedCount}${RESET}`;

  const innerWidth = Math.max(4, width - 2);
  const innerHeight = Math.max(1, height - 2);
  const innerLines = renderAgentListInner(
    state,
    visibleItems,
    selectedItemKey,
    innerWidth,
    innerHeight,
    theme,
  );

  const canvasBg = theme.bgCanvas;
  const out: string[] = [
    renderBoxTop(title, countTag, width, borderColor, canvasBg, theme.fgMuted),
  ];
  for (let i = 0; i < innerHeight; i++) {
    out.push(
      renderBoxRow(innerLines[i] ?? "", width, borderColor, canvasBg || undefined, theme.fgMuted),
    );
  }
  out.push(renderBoxBottom(width, borderColor, canvasBg));
  return out;
}

function renderAgentListInner(
  state: RenderState,
  visibleItems: DeckAgentItem[],
  selectedItemKey: string | null,
  width: number,
  height: number,
  theme: DeckTheme,
): string[] {
  const showSleeping = Boolean(state.showSleeping);
  const scopedItems = getScopedItems(state);
  const sleepingCount = scopedItems.filter((x) => x.group === "sleeping").length;
  const remoteKeyLabel = formatDeckKeyLabel(state.toggleRemoteKey ?? DEFAULT_TOGGLE_REMOTE_KEY);

  if (visibleItems.length === 0) {
    const emptyLines: string[] = [];
    const mid = Math.floor(height / 2) - 1;
    const hiddenIdleCount =
      state.filterTab === "all" && !state.showIdle
        ? scopedItems.filter((x) => x.group === "idle").length
        : 0;
    for (let r = 0; r < height; r++) {
      if (r === mid) {
        emptyLines.push(
          fitAnsiColumns(
            style("  ✓ Inbox Zero — 暂无匹配 Agent", theme.statusReview, BOLD),
            width,
            { pad: true, ellipsisColor: theme.fgMuted },
          ),
        );
      } else if (r === mid + 1) {
        let hint: string;
        if (state.filterTab === "all" && !showSleeping && sleepingCount > 0) {
          hint =
            hiddenIdleCount > 0
              ? `  按 [z] 显示空闲或 [S] 展开 ${sleepingCount} 个休眠 Session`
              : `  按 [S] 展开 ${sleepingCount} 个休眠 Session`;
        } else if (scopedItems.length > 0) {
          hint = "  按 [z] 显示空闲或 [f] 切换过滤";
        } else if (!state.showRemote) {
          hint = `  按 [${remoteKeyLabel}] 展开其他机器，或在 Pane 启动 Agent`;
        } else {
          hint = "  在任意 Herdr Pane 启动 Claude / Codex / Agy";
        }
        emptyLines.push(
          fitAnsiColumns(style(hint, theme.fgMuted), width, {
            pad: true,
            ellipsisColor: theme.fgMuted,
          }),
        );
      } else {
        emptyLines.push(" ".repeat(width));
      }
    }
    return emptyLines;
  }

  interface LogicalRow {
    text: string;
    itemKey?: string;
  }

  const rows: LogicalRow[] = [];
  const groupsOrder: AttentionGroup[] = ["needs_you", "review", "working", "idle", "sleeping"];

  for (const grp of groupsOrder) {
    const groupItems = visibleItems.filter((x) => x.group === grp);
    if (groupItems.length === 0) continue;

    const meta = getGroupMeta(grp, theme);
    if (rows.length > 0) {
      rows.push({ text: " ".repeat(width) });
    }

    // Group rule header: ` ─ ! NEEDS YOU (1) ─────────────`
    const headerCore = ` ─ ${meta.badge} ${meta.title} (${groupItems.length}) `;
    const fillLen = Math.max(0, width - visibleWidth(headerCore) - 1);
    const headerLine =
      `${meta.color}${BOLD}${headerCore}${RESET}` +
      `${theme.borderDefault}${"─".repeat(fillLen)}${RESET}`;
    rows.push({
      text: fitAnsiColumns(headerLine, width, { pad: true, ellipsisColor: theme.fgMuted }),
    });

    for (let idx = 0; idx < groupItems.length; idx++) {
      const item = groupItems[idx]!;
      if (idx > 0) {
        rows.push({ text: " ".repeat(width) });
      }
      const isSelected = item.itemKey === selectedItemKey;
      const cardRows = renderAgentCardRows(state, item, isSelected, width, theme);
      for (const line of cardRows) {
        rows.push({ text: line, itemKey: item.itemKey });
      }
    }
  }

  if (state.filterTab === "all" && !showSleeping && sleepingCount > 0 && visibleItems.length > 0) {
    rows.push({ text: " ".repeat(width) });
    const sleepHintCore = ` ─ ☾ SLEEPING (${sleepingCount}) · [S] 展开 `;
    const fillLen = Math.max(0, width - visibleWidth(sleepHintCore) - 1);
    const sleepHintLine =
      `${theme.fgMuted}${sleepHintCore}${RESET}` +
      `${theme.borderDefault}${"─".repeat(fillLen)}${RESET}`;
    rows.push({
      text: fitAnsiColumns(sleepHintLine, width, { pad: true, ellipsisColor: theme.fgMuted }),
    });
  }

  let selFirstRow = -1;
  let selLastRow = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.itemKey === selectedItemKey) {
      if (selFirstRow === -1) selFirstRow = i;
      selLastRow = i;
    }
  }
  if (selFirstRow === -1) selFirstRow = 0;

  let scrollTop = 0;
  if (selLastRow >= height) {
    scrollTop = Math.min(rows.length - height, selLastRow - height + 2);
  }
  if (selFirstRow < scrollTop) {
    scrollTop = Math.max(0, selFirstRow - 1);
  }

  const out: string[] = [];
  for (let r = 0; r < height; r++) {
    const logical = rows[scrollTop + r];
    out.push(logical ? logical.text : " ".repeat(width));
  }
  return out;
}

function renderGitBadge(
  gitInfo: GitRepoInfo | null | undefined,
  fallbackBranch: string | null | undefined,
  theme: DeckTheme,
  options: { rowBg?: string; maxCols?: number; includeBranch?: boolean } = {},
): string {
  const bg = options.rowBg ?? "";
  const includeBranch = options.includeBranch ?? true;
  const ellipsisColor = bg ? theme.fgOnSelectedMuted : theme.fgMuted;
  const info: GitRepoInfo | null =
    gitInfo ??
    (fallbackBranch ? { branch: fallbackBranch, dirtyFiles: 0, ahead: 0, behind: 0 } : null);
  if (!info) return "";

  const statusParts: string[] = [];
  if (info.inProgressOp) {
    statusParts.push(`${bg}${theme.statusUrgent}⚡${info.inProgressOp}${RESET}`);
  }
  const onProtectedBranch = Boolean(
    info.guard?.enabled &&
      info.guard.protectBranch &&
      !info.isWorktree &&
      !info.detached &&
      info.branch === info.guard.protectBranch,
  );
  if (onProtectedBranch) {
    statusParts.push(`${bg}${theme.statusUrgent}🔒${RESET}`);
  }
  if (info.dirtyFiles > 0) {
    statusParts.push(`${bg}${theme.gitDirty}*${info.dirtyFiles}${RESET}`);
  }

  const showBaseDelta =
    info.baseAhead !== undefined || info.baseBehind !== undefined;
  const effectiveAhead = showBaseDelta ? (info.baseAhead ?? 0) : info.ahead;
  const effectiveBehind = showBaseDelta ? (info.baseBehind ?? 0) : info.behind;

  if (info.isWorktree && info.mergedToBase && info.dirtyFiles === 0 && !info.inProgressOp && effectiveAhead === 0) {
    statusParts.push(`${bg}${theme.statusReview}✓merged${RESET}`);
  } else {
    if (effectiveAhead > 0) {
      statusParts.push(`${bg}${theme.gitAhead}↑${effectiveAhead}${RESET}`);
    }
    if (effectiveBehind > 0) {
      statusParts.push(`${bg}${theme.gitBehind}↓${effectiveBehind}${RESET}`);
    }
  }

  const statusStr = statusParts.join(`${bg} `);

  if (!includeBranch) {
    return statusStr;
  }

  const icon = info.isWorktree ? "⑂" : "⎇";
  const branchPrefix = `${bg}${theme.gitBranch}${icon} `;
  const statusCols = statusStr ? visibleWidth(statusStr) + 1 : 0;
  let branchText = info.branch;

  if (options.maxCols !== undefined) {
    const branchBudget = options.maxCols - 2 - statusCols;
    if (branchBudget >= 4) {
      branchText = fitAnsiColumns(info.branch, branchBudget, {
        ellipsis: "…",
        ellipsisColor: theme.gitBranch,
      });
    } else if (statusStr && visibleWidth(statusStr) <= options.maxCols) {
      return statusStr;
    } else {
      return fitAnsiColumns(`${branchPrefix}${info.branch}${RESET}`, options.maxCols, {
        ellipsis: "…",
        padBg: bg || undefined,
        ellipsisColor,
      });
    }
  }

  const branchRendered = `${branchPrefix}${branchText}${RESET}`;
  return statusStr ? `${branchRendered}${bg} ${statusStr}` : branchRendered;
}

function renderAgentCardRows(
  state: RenderState,
  item: DeckAgentItem,
  isSelected: boolean,
  width: number,
  theme: DeckTheme,
): string[] {
  const isUrgent = item.group === "needs_you";
  const isSelectedUrgent = isSelected && isUrgent;
  const isSelectedNormal = isSelected && !isUrgent;

  const rowBg = isSelectedUrgent
    ? theme.bgUrgent
    : isSelectedNormal
      ? theme.bgSelected
      : theme.bgCanvas;

  const rowEllipsisColor = isSelectedUrgent
    ? theme.fgOnUrgentMuted
    : isSelectedNormal
      ? theme.fgOnSelectedMuted
      : theme.fgMuted;

  const cursorColor = isSelectedUrgent ? theme.fgUrgentAccent : theme.accent;
  const cursorBar = isSelected ? `${rowBg}${cursorColor}${BOLD}▌` : " ";

  const spin = SPINNER_FRAMES[state.spinnerTick % SPINNER_FRAMES.length]!;
  let icon = "○";
  let iconColor: string = isSelectedNormal ? theme.fgOnSelectedMuted : theme.statusIdle;
  let rightRendered = "";
  let rightCols = 0;

  const elapsed = Math.max(0, state.nowMs - item.sinceMs);
  if (isUrgent) {
    icon = "!";
    iconColor = isSelected ? theme.fgUrgentBadge : theme.statusUrgent;
    const timerStr = `⚑ ${formatDurationCompact(elapsed)}`;
    const timerColor = isSelected ? theme.fgUrgentAccent : theme.accentWarm;
    rightRendered = `${rowBg}${BOLD}${timerColor}${timerStr} ${RESET}`;
    rightCols = visibleWidth(timerStr) + 1;
  } else if (item.group === "review") {
    icon = "✓";
    iconColor = theme.statusReview;
    const timerStr = formatRelativeAge(elapsed);
    rightRendered = `${rowBg}${theme.statusReview}${timerStr} ${RESET}`;
    rightCols = visibleWidth(timerStr) + 1;
  } else if (item.group === "working") {
    icon = spin;
    iconColor = theme.statusWorking;
    const timerStr = `↻ ${formatDurationCompact(elapsed)}`;
    rightRendered = `${rowBg}${theme.statusWorking}${timerStr} ${RESET}`;
    rightCols = visibleWidth(timerStr) + 1;
  } else if (item.group === "sleeping") {
    icon = "☾";
    iconColor = isSelected ? theme.fgOnSelectedMuted : theme.fgMuted;
    const manualElapsed = Math.max(0, state.nowMs - (item.sleepingSinceMs ?? item.sinceMs));
    const timerStr =
      item.sleepReason === "manual"
        ? manualElapsed < 60_000
          ? "☾ 手动"
          : `☾ ${formatSleepAge(manualElapsed)}`
        : formatSleepAge(elapsed);
    const ageColor = isSelected ? theme.fgOnSelectedMuted : theme.fgMuted;
    rightRendered = `${rowBg}${ageColor}${timerStr} ${RESET}`;
    rightCols = visibleWidth(timerStr) + 1;
  } else {
    icon = "○";
    iconColor = isSelected ? theme.fgOnSelectedMuted : theme.statusIdle;
    const ageStr = formatRelativeAge(elapsed);
    const ageColor = isSelected ? theme.fgOnSelectedMuted : theme.fgMuted;
    rightRendered = `${rowBg}${ageColor}${ageStr} ${RESET}`;
    rightCols = visibleWidth(ageStr) + 1;
  }

  // Distinct deterministic color per primaryTitle; override on selected urgent rows when terminal uses ANSI red bg
  const baseNameColor = pickNameColor(item.primaryTitle, theme.namePalette, theme.fgPrimary);
  const nameColor =
    isSelectedUrgent && theme.fgUrgentTitleOverride ? theme.fgUrgentTitleOverride : baseNameColor;
  const titleStyle = isSelected ? `${BOLD}${nameColor}` : nameColor;
  const dotColor = isSelectedUrgent
    ? theme.fgOnUrgentMuted
    : isSelectedNormal
      ? theme.fgOnSelectedMuted
      : theme.fgSecondary;
  const currentDot = item.focusedInHerdr ? `${rowBg}${dotColor} •${RESET}` : "";

  const leftHeadline =
    `${cursorBar}${rowBg}${iconColor}${BOLD}${icon}${RESET}` +
    `${rowBg} ${titleStyle}${item.primaryTitle}${RESET}${currentDot}`;

  let line1: string;
  if (rightRendered) {
    const leftBudget = Math.max(8, width - rightCols - 1);
    const fittedLeft = fitAnsiColumns(leftHeadline, leftBudget, {
      pad: true,
      padBg: rowBg || undefined,
      ellipsisColor: rowEllipsisColor,
    });
    const gapSpace = rowBg ? `${rowBg} ${RESET}` : " ";
    line1 = fitAnsiColumns(`${fittedLeft}${gapSpace}${rightRendered}`, width, {
      pad: true,
      padBg: rowBg || undefined,
      ellipsisColor: rowEllipsisColor,
    });
  } else {
    line1 = fitAnsiColumns(leftHeadline, width, {
      pad: true,
      padBg: rowBg || undefined,
      ellipsisColor: rowEllipsisColor,
    });
  }

  // Line 2 (optional): Git / Worktree context (`repo·⑂ branch ...` when title is custom, else `⑂ branch ...`)
  // Line 3: compact agent + cleaned summary (`agent │ summary` or `@machine·agent │ summary`)
  const subPrefix = isSelected
    ? `${rowBg}${cursorColor}${BOLD}▌${RESET}${rowBg}  `
    : "   ";
  const metaColor = isSelectedUrgent
    ? theme.fgOnUrgentMuted
    : isSelectedNormal
      ? theme.fgOnSelectedMuted
      : theme.fgSubtle;
  const summaryColor = isSelectedUrgent
    ? theme.fgOnUrgent
    : isSelectedNormal
      ? theme.fgOnSelected
      : theme.fgMuted;
  const dividerColor = isSelectedUrgent
    ? theme.fgOnUrgentMuted
    : isSelectedNormal
      ? theme.fgOnSelectedDivider
      : theme.borderDefault;

  const displayAgentName = item.swarm
    ? formatSwarmBadge(item.swarm, item.agentDisplayName)
    : item.agentDisplayName;

  let metaRendered: string;
  if (item.machineLabel) {
    const machineColor =
      isSelectedUrgent && theme.fgUrgentTitleOverride
        ? theme.fgUrgentTitleOverride
        : theme.accentRemote;
    const machinePrefix = `${rowBg}${machineColor}@${item.machineLabel}${RESET}`;
    metaRendered = `${machinePrefix}${rowBg}${metaColor}·${displayAgentName}${RESET}`;
  } else {
    metaRendered = `${rowBg}${metaColor}${displayAgentName}${RESET}`;
  }

  const repoName = item.gitInfo?.repoName?.trim() || null;
  const showRepoPrefix = Boolean(
    repoName && repoName.toLowerCase() !== item.primaryTitle.toLowerCase(),
  );
  const repoPrefixStr = showRepoPrefix ? `${rowBg}${metaColor}${repoName} · ${RESET}` : "";
  const repoPrefixCols = showRepoPrefix ? visibleWidth(`${repoName} · `) : 0;

  const gitBadgeForRow = renderGitBadge(item.gitInfo, item.branch, theme, {
    rowBg,
    maxCols: Math.max(10, width - 4 - repoPrefixCols),
    includeBranch: true,
  });

  const line2Raw =
    `${subPrefix}${metaRendered}` +
    `${rowBg}${dividerColor} │ ${RESET}` +
    `${rowBg}${summaryColor}${item.summary}${RESET}`;

  const summaryLine = fitAnsiColumns(line2Raw, width, {
    pad: true,
    padBg: rowBg || undefined,
    ellipsisColor: rowEllipsisColor,
  });

  if (gitBadgeForRow) {
    const gitLine = fitAnsiColumns(`${subPrefix}${repoPrefixStr}${gitBadgeForRow}`, width, {
      pad: true,
      padBg: rowBg || undefined,
      ellipsisColor: rowEllipsisColor,
    });
    return [line1, gitLine, summaryLine];
  }

  return [line1, summaryLine];
}

function renderRightColumn(
  state: RenderState,
  selected: DeckAgentItem | null,
  width: number,
  height: number,
  startCol1Based: number,
  startRow1Based: number,
  theme: DeckTheme,
): { lines: string[]; cursor: { row: number; col: number } | null } {
  // Reserve fixed 3-row rounded reply/action box at the bottom of the right column
  const replyBoxHeight = 3;
  const previewBoxHeight = Math.max(4, height - replyBoxHeight);

  const previewLines = renderPreviewCard(state, selected, width, previewBoxHeight, theme);
  const replyStartRow = startRow1Based + previewBoxHeight;
  const reply = renderInlineReplyCard(
    state,
    selected,
    width,
    replyBoxHeight,
    startCol1Based,
    replyStartRow,
    theme,
  );

  return {
    lines: [...previewLines, ...reply.lines],
    cursor: reply.cursor,
  };
}

function renderPreviewCard(
  state: RenderState,
  selected: DeckAgentItem | null,
  width: number,
  height: number,
  theme: DeckTheme,
): string[] {
  const isBlocked = selected?.group === "needs_you";
  const borderColor =
    isBlocked && state.focusMode !== "reply" ? theme.borderUrgent : theme.borderDefault;
  const canvasBg = theme.bgCanvas;

  let headerTitle = `${theme.fgMuted}终端快照${RESET}`;
  let rightTag = "";

  if (selected) {
    const titleColor = pickNameColor(selected.primaryTitle, theme.namePalette, theme.fgPrimary);
    const gitBadge = renderGitBadge(selected.gitInfo, selected.branch, theme, {
      includeBranch: true,
    });
    const cwdPart = selected.cwd
      ? ` ${theme.fgMuted}${selected.machineId ? selected.cwd : shortenHome(selected.cwd)}${RESET}`
      : "";
    const machinePart = selected.machineLabel
      ? `${theme.accentRemote}${BOLD}@${selected.machineLabel}${RESET}${theme.fgMuted} · `
      : "";
    const selectedAgentBadge = selected.swarm
      ? formatSwarmBadge(selected.swarm, selected.agentDisplayName)
      : selected.agentDisplayName;
    const baseTitle =
      `${machinePart}${titleColor}${BOLD}${selected.primaryTitle}${RESET}` +
      `${theme.fgMuted} · ${theme.fgSecondary}${selected.workspaceLabel} › ${selected.tabLabel} › ${theme.statusWorking}${selectedAgentBadge}${RESET}`;

    if (isBlocked) {
      const branchPart = gitBadge ? ` ${gitBadge}` : "";
      headerTitle = baseTitle + branchPart + (width >= 88 ? cwdPart : "");
      rightTag = `${theme.bgUrgent}${theme.fgUrgentBadge}${BOLD} ! 待审批 ${RESET}`;
    } else {
      const maxGitCols = Math.max(12, Math.floor(width * 0.42));
      const fittedGitBadge = renderGitBadge(selected.gitInfo, selected.branch, theme, {
        maxCols: maxGitCols,
        includeBranch: true,
      });
      const canShowCwd =
        width >= 88 &&
        visibleWidth(baseTitle + cwdPart) +
          (fittedGitBadge ? visibleWidth(fittedGitBadge) + 6 : 0) <=
          width - 6;
      headerTitle = baseTitle + (canShowCwd ? cwdPart : "");
      rightTag = fittedGitBadge;
    }
  }

  const innerWidth = Math.max(4, width - 2);
  const innerHeight = Math.max(1, height - 2);

  const out: string[] = [
    renderBoxTop(headerTitle, rightTag, width, borderColor, canvasBg, theme.fgMuted),
  ];

  if (!selected) {
    for (let i = 0; i < innerHeight; i++) {
      out.push(renderBoxRow("", width, borderColor, canvasBg || undefined, theme.fgMuted));
    }
    out.push(renderBoxBottom(width, borderColor, canvasBg));
    return out;
  }

  const rawLines = state.previewText
    ? state.previewText.replace(/\r\n/g, "\n").split("\n")
    : [];

  // Trim trailing empty lines so the live prompt / approval card stays pinned neatly at bottom
  while (rawLines.length > 0 && visibleWidth(rawLines[rawLines.length - 1]!.trim()) === 0) {
    rawLines.pop();
  }

  const isBoardPreview = isSwarmBoardView(selected);
  let displayRawLines = rawLines;
  if (isBoardPreview && rawLines.length > 0) {
    // Trim any scrollback before the active Swarm Board header and collapse large blank gaps
    // (Swarm Board pads 30-50 empty rows above its bottom footer bar).
    let boardStartIdx = -1;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      if (/Swarm board\b/i.test(rawLines[i]!.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ""))) {
        boardStartIdx = Math.max(0, i - 2);
        break;
      }
    }
    const scoped = boardStartIdx > 0 ? rawLines.slice(boardStartIdx) : rawLines;
    const compacted: string[] = [];
    let prevBlank = false;
    for (const line of scoped) {
      const isBlank = visibleWidth(line.trim()) === 0;
      if (isBlank) {
        if (!prevBlank && compacted.length > 0) {
          compacted.push("");
        }
        prevBlank = true;
      } else {
        compacted.push(line);
        prevBlank = false;
      }
    }
    displayRawLines = compacted;
  }

  if (displayRawLines.length === 0) {
    const mid = Math.floor(innerHeight / 2);
    for (let i = 0; i < innerHeight; i++) {
      const content = i === mid ? style("  (正在加载终端画面…)", theme.fgMuted) : "";
      out.push(renderBoxRow(content, width, borderColor, canvasBg || undefined, theme.fgMuted));
    }
    out.push(renderBoxBottom(width, borderColor, canvasBg));
    return out;
  }

  // Soft-wrap every logical line to fit the right preview card cleanly (preserving ANSI styles)
  const contentCols = Math.max(2, innerWidth - 2);
  const wrappedLines: string[] = [];
  for (const raw of displayRawLines) {
    const pieces = wrapAnsiLine(raw, contentCols);
    wrappedLines.push(...pieces);
  }

  // For full-screen Swarm Board, anchor at top so Overview & Roster stay visible;
  // for normal chat panes, show the latest bottom visual lines.
  const startIdx = isBoardPreview ? 0 : Math.max(0, wrappedLines.length - innerHeight);
  const slice = wrappedLines.slice(startIdx, startIdx + innerHeight);

  for (let i = 0; i < innerHeight; i++) {
    const line = slice[i];
    if (line === undefined) {
      out.push(renderBoxRow("", width, borderColor, canvasBg || undefined, theme.fgMuted));
    } else {
      const fitted = fitAnsiColumns(line, contentCols, { pad: true, ellipsis: "" });
      out.push(
        renderBoxRow(` ${fitted} `, width, borderColor, canvasBg || undefined, theme.fgMuted),
      );
    }
  }

  out.push(renderBoxBottom(width, borderColor, canvasBg));
  return out;
}

function pickFittingRightTag(candidates: string[], title: string, width: number): string {
  const innerBudget = width - 2;
  const leftW = title ? visibleWidth(`─ ${title} `) : 0;
  for (const candidate of candidates) {
    const rightW = visibleWidth(` ${candidate} ─`);
    if (leftW + rightW + 1 <= innerBudget) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1] ?? "";
}

function renderInlineReplyCard(
  state: RenderState,
  selected: DeckAgentItem | null,
  width: number,
  height: number,
  startCol1Based: number,
  startRow1Based: number,
  theme: DeckTheme,
): { lines: string[]; cursor: { row: number; col: number } | null } {
  const isReply = state.focusMode === "reply";
  const isRename = state.focusMode === "rename";
  const isEditing = isReply || isRename;
  const isBlocked = selected?.group === "needs_you";
  const canvasBg = theme.bgCanvas;

  const borderColor = isRename
    ? theme.borderRename
    : isReply
      ? theme.borderReply
      : isBlocked
        ? theme.borderBlockedAction
        : theme.borderDefault;

  const targetName = selected ? selected.primaryTitle : "Agent";
  const title = isRename
    ? `${theme.borderRename}${BOLD}重命名 Pane → ${targetName}${RESET}`
    : isReply
      ? `${theme.borderReply}${BOLD}回复 → ${targetName}${RESET}`
      : isBlocked
        ? `${theme.borderBlockedAction}${BOLD}快速审批 / 回复${RESET}`
        : `${theme.fgSecondary}快速回复${RESET}`;

  const isRemote = Boolean(selected?.machineId);
  const isBoardView = isSwarmBoardView(selected);
  const canClose = selected !== null && canCloseIdleAgent(selected);
  const rightTag = isRename
    ? `${theme.fgMuted}Enter 保存 · 留空清除 · Esc 取消${RESET}`
    : isReply
      ? `${theme.fgMuted}Enter 发送 · Esc 取消${RESET}`
      : isBlocked
        ? isRemote
          ? `${theme.fgMuted}[y/n/1-4] 审批 · [r] 回复${RESET}`
          : `${theme.fgMuted}[y/n/1-4] 审批 · [Enter] 进终端${RESET}`
        : isBoardView
          ? isRemote
            ? `${theme.fgMuted}[R] 重命名 · Swarm Board 视图${RESET}`
            : `${theme.fgMuted}[R] 重命名 · [Enter] 进入 Swarm Board${RESET}`
        : canClose
          ? pickFittingRightTag(
              isRemote
                ? [
                    `${theme.fgMuted}[r] 输入 · [R] 重命名 · [X] 关闭 · 远端仅原地操作${RESET}`,
                    `${theme.fgMuted}[r] 回复 · [X] 关闭 · 远端仅原地操作${RESET}`,
                    `${theme.fgMuted}[r] 回复 · [X] 关闭${RESET}`,
                    `${theme.fgMuted}[X] 关闭${RESET}`,
                  ]
                : [
                    `${theme.fgMuted}[r] 输入 · [R] 重命名 · [X] 关闭 · [Enter] 进终端${RESET}`,
                    `${theme.fgMuted}[r] 回复 · [X] 关闭 · [Enter] 进终端${RESET}`,
                    `${theme.fgMuted}[r] 回复 · [X] 关闭${RESET}`,
                    `${theme.fgMuted}[X] 关闭${RESET}`,
                  ],
              title,
              width,
            )
          : isRemote
            ? `${theme.fgMuted}[r] 输入 · [R] 重命名 · 远端仅原地操作${RESET}`
            : `${theme.fgMuted}[r] 输入 · [R] 重命名 · [Enter] 进终端${RESET}`;

  let content = "";
  let rowBg: string | undefined = canvasBg || undefined;
  let rowEllipsisColor = theme.fgMuted;
  let cursor: { row: number; col: number } | null = null;

  if (isEditing) {
    rowBg = theme.bgSelected || undefined;
    rowEllipsisColor = theme.fgOnSelectedMuted;
    // Inner width excludes left/right │ borders (2 cols) and leading " ❯ " prompt (3 cols)
    const innerWidth = Math.max(4, width - 2);
    const promptPrefixWidth = 3;
    const inputCols = Math.max(2, innerWidth - promptPrefixWidth);
    const activeDraft = isRename ? state.renameDraft : state.replyDraft;
    const activeCursor = isRename ? state.renameCursor : state.replyCursor;
    const promptColor = isRename ? theme.borderRename : theme.borderReply;
    const { visibleText, cursorCellOffset } = layoutEditableInput(
      activeDraft,
      activeCursor,
      inputCols,
    );
    content = `${theme.bgSelected}${promptColor}${BOLD} ❯ ${RESET}${theme.bgSelected}${theme.fgOnSelected}${visibleText}${RESET}`;
    // 1-based cursor coordinates inside the inline input row (enables macOS CJK IME preedit)
    cursor = {
      row: startRow1Based + 1,
      col: startCol1Based + 1 + promptPrefixWidth + cursorCellOffset,
    };
  } else if (state.toastMessage) {
    const color =
      state.toastKind === "error"
        ? theme.toastError
        : state.toastKind === "warn"
          ? theme.toastWarn
          : state.toastKind === "ok"
            ? theme.toastOk
            : theme.toastInfo;
    content = `${color}${BOLD} ✦ ${state.toastMessage}${RESET}`;
  } else if (!selected) {
    content = `${theme.fgMuted} 暂无可操作 Agent${RESET}`;
  } else if (isBlocked) {
    rowBg = theme.bgUrgent || undefined;
    rowEllipsisColor = theme.fgOnUrgentMuted;
    content = isRemote
      ? `${theme.bgUrgent}${theme.fgUrgentAccent}${BOLD} ❯ ${RESET}${theme.bgUrgent}${theme.fgOnUrgent}按 [y] 同意 · [n] 拒绝 · [1-4] 选第 N 项（远端机器不支持 Enter 跳转）${RESET}`
      : `${theme.bgUrgent}${theme.fgUrgentAccent}${BOLD} ❯ ${RESET}${theme.bgUrgent}${theme.fgOnUrgent}按 [y] 同意 · [n] 拒绝 · [1-4] 选第 N 项 · 或 [Enter] 进入终端处理${RESET}`;
  } else if (isBoardView) {
    content = isRemote
      ? `${theme.fgMuted} ❯ 🐝 远端处于 Swarm Board 视图（在终端按 Esc 回到对话后可原地回复）${RESET}`
      : `${theme.fgMuted} ❯ 🐝 当前处于 Swarm Board，按 ${theme.fgSecondary}[Enter]${theme.fgMuted} 查看详情（按 Esc 回到对话后可回复）${RESET}`;
  } else {
    const targetColor = pickNameColor(targetName, theme.namePalette, theme.fgPrimary);
    content = isRemote
      ? `${theme.fgMuted} ❯ 按 ${theme.fgSecondary}[r]${theme.fgMuted} 一句话派活给 ${theme.accentRemote}@${selected.machineLabel}${theme.fgMuted} ${targetColor}${targetName}${theme.fgMuted}（远端暂不支持 Enter 跳转）${RESET}`
      : `${theme.fgMuted} ❯ 按 ${theme.fgSecondary}[r]${theme.fgMuted} 一句话派活给 ${targetColor}${targetName}${theme.fgMuted}，或 ${theme.fgSecondary}[Enter]${theme.fgMuted} 深入终端${RESET}`;
  }

  const out: string[] = [
    renderBoxTop(title, rightTag, width, borderColor, canvasBg, theme.fgMuted),
  ];
  if (height >= 3) {
    out.push(renderBoxRow(content, width, borderColor, rowBg, rowEllipsisColor));
  }
  out.push(renderBoxBottom(width, borderColor, canvasBg));
  return { lines: out, cursor };
}

function renderCheatsheetBody(
  cols: number,
  height: number,
  theme: DeckTheme,
  toggleRemoteKey?: string,
  gitGuardAvailable?: boolean,
): string[] {
  const remoteKeyLabel = formatDeckKeyLabel(toggleRemoteKey ?? DEFAULT_TOGGLE_REMOTE_KEY);
  const modalWidth = Math.min(72, Math.max(44, cols - 6));
  const padLeft = Math.floor((cols - modalWidth) / 2);
  const padRight = Math.max(0, cols - padLeft - modalWidth);

  const sections: Array<{ heading: string; rows: Array<[string, string]> }> = [
    {
      heading: "导航与跳转",
      rows: [
        ["j / k / ↑ / ↓ / g / G", "上下切换 Agent · 跳到顶部/底部"],
        ["Enter", "深入进入选中 Agent 的真实终端并关闭面板"],
        ["q / Esc", "关闭 Herdr Deck 弹窗"],
      ],
    },
    {
      heading: "原地审批与内联回复",
      rows: [
        ["y / n / a / 1-4", "选中「待审批」项时直接发送审批按键"],
        ["r / /", "聚焦右下角输入框，一句话发送给选中 Agent"],
        ["← / → / Ctrl+A/E", "输入框内移动光标编辑（支持中文输入法）"],
        ["Ctrl+U / Ctrl+W", "清空光标前文本 / 删除前一个词"],
      ],
    },
    {
      heading: "队列管理",
      rows: [
        ["R (Shift+r)", "原地重命名选中 Pane（留空回车清除名称）"],
        ["X (Shift+x)", "关闭空闲 / 休眠 Agent（发 Ctrl+D，保留 Pane）"],
        ["C (Shift+c)", "让 Agent 做一次本地 commit（保留现场继续开发）"],
        ...(gitGuardAvailable
          ? [["M (Shift+m)", "一键合并收尾（commit/land 并关闭 Pane 与 worktree）"] as [string, string]]
          : []),
        ["m", "将「待审阅」项标记为已阅并移向下一待办"],
        [remoteKeyLabel, "展开或隐藏其他机器的 Session"],
        ["f", "循环切换过滤视图（全部 / 仅待办 / 活跃）"],
        ["z", "展开或隐藏 IDLE 空闲分组"],
        ["s / S", "休眠 / 唤醒选中项 · 展开 SLEEPING 休眠分组"],
        ["Ctrl+r", "立即手动刷新全量快照"],
        ["?", "打开 / 关闭本快捷键速查表"],
      ],
    },
  ];

  const modalRows: string[] = [];
  const innerWidth = modalWidth - 2;
  const bg = theme.bgModal;
  const borderColor = theme.borderFocus;

  modalRows.push(
    renderBoxTop(
      `${borderColor}${BOLD}Herdr Deck 快捷键速查${RESET}`,
      `${theme.fgModalMuted}? / Esc 关闭${RESET}`,
      modalWidth,
      borderColor,
      bg,
      theme.fgModalMuted,
    ),
  );

  for (let s = 0; s < sections.length; s++) {
    const sec = sections[s]!;
    if (s > 0) {
      modalRows.push(renderBoxRow("", modalWidth, borderColor, bg || undefined, theme.fgModalMuted));
    }
    modalRows.push(
      renderBoxRow(
        `${bg} ${theme.fgModalHeading}${BOLD}▸ ${sec.heading}${RESET}`,
        modalWidth,
        borderColor,
        bg || undefined,
        theme.fgModalMuted,
      ),
    );
    for (const [k, desc] of sec.rows) {
      const keyCol = fitAnsiColumns(`${bg}   ${theme.fgModalKey}${BOLD}${k}${RESET}`, 20, {
        pad: true,
        padBg: bg || undefined,
        ellipsisColor: theme.fgModalMuted,
      });
      const descCol = `${bg}${theme.fgModalText}${desc}${RESET}`;
      const colSep = bg ? `${bg} ${RESET}` : " ";
      modalRows.push(
        renderBoxRow(
          fitAnsiColumns(`${keyCol}${colSep}${descCol}`, innerWidth, {
            pad: true,
            padBg: bg || undefined,
            ellipsisColor: theme.fgModalMuted,
          }),
          modalWidth,
          borderColor,
          bg || undefined,
          theme.fgModalMuted,
        ),
      );
    }
  }

  modalRows.push(renderBoxBottom(modalWidth, borderColor, bg));

  const trimmedModal = modalRows.slice(0, height);
  const topPad = Math.max(0, Math.floor((height - trimmedModal.length) / 2));

  const out: string[] = [];
  const backdropBg = theme.bgBar;
  const blankFull = backdropBg ? `${backdropBg}${" ".repeat(cols)}${RESET}` : " ".repeat(cols);
  const leftMargin = backdropBg ? `${backdropBg}${" ".repeat(padLeft)}${RESET}` : " ".repeat(padLeft);
  const rightMargin = backdropBg
    ? `${backdropBg}${" ".repeat(padRight)}${RESET}`
    : " ".repeat(padRight);

  for (let r = 0; r < height; r++) {
    const mIdx = r - topPad;
    if (mIdx >= 0 && mIdx < trimmedModal.length) {
      out.push(`${leftMargin}${trimmedModal[mIdx]!}${rightMargin}`);
    } else {
      out.push(blankFull);
    }
  }

  return out;
}

function renderFooterBar(state: RenderState, cols: number, theme: DeckTheme): string {
  let hints: Array<[string, string]>;

  if (state.showHelp) {
    hints = [["? / Esc", "返回面板"]];
  } else if (state.focusMode === "rename") {
    hints = [
      ["Enter", "保存名称"],
      ["Ctrl+U", "清空(清除名称)"],
      ["Esc", "取消"],
    ];
  } else if (state.focusMode === "reply") {
    hints = [
      ["Enter", "发送"],
      ["Ctrl+U", "清空"],
      ["Esc", "取消"],
    ];
  } else {
    const visibleItems = getVisibleItems(state);
    const selected =
      visibleItems.find((x) => x.itemKey === state.selectedItemKey) ??
      visibleItems[0] ??
      null;
    const canCloseSelected = selected !== null && canCloseIdleAgent(selected);
    const canCheckpointCommit = Boolean(
      selected &&
        !selected.machineId &&
        selected.gitInfo &&
        selected.gitInfo.dirtyFiles > 0 &&
        selected.group !== "working" &&
        selected.group !== "needs_you",
    );
    const canShipWithGuard = Boolean(
      state.gitGuardAvailable &&
        selected &&
        !selected.machineId &&
        selected.gitInfo?.guard?.enabled &&
        selected.group !== "working" &&
        selected.group !== "needs_you",
    );
    hints = [
      ["j/k", "切换"],
      ["Enter", "进入终端"],
      ["r", "回复"],
      canCloseSelected ? ["X", "关闭"] : ["y/n", "审批"],
      ...(canCheckpointCommit ? [["C", "提交"] as [string, string]] : []),
      ...(canShipWithGuard ? [["M", "合并收尾"] as [string, string]] : []),
      ["m", "已阅"],
      ["?", "全部快捷键"],
    ];
  }

  const barBg = theme.bgBar;
  const sep = barBg ? `${barBg}  ${RESET}` : "  ";
  const formatted = hints
    .map(
      ([k, desc]) =>
        `${barBg}${theme.fgBarKey}${BOLD}[${k}]${RESET}${barBg}${theme.fgBarDesc} ${desc}${RESET}`,
    )
    .join(sep);

  const leadingSpace = barBg ? `${barBg} ${RESET}` : " ";
  return fitAnsiColumns(`${leadingSpace}${formatted}`, cols, {
    pad: true,
    padBg: barBg || undefined,
    ellipsisColor: theme.fgBarDesc,
  });
}

function formatSleepAge(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function shortenHome(p: string): string {
  const home = process.env.HOME;
  if (home && p.startsWith(home)) {
    return "~" + p.slice(home.length);
  }
  return p;
}
