import type { DeckAgentItem, SwarmInfo } from "./types.ts";

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function stripAnsiLocal(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function cleanSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isHorizontalRule(line: string): boolean {
  return /^[─━═\-]{8,}$/.test(line);
}

export function isAgyAgent(agentKind?: string | null): boolean {
  const kind = (agentKind ?? "").trim().toLowerCase();
  return kind === "agy" || kind === "antigravity";
}

export function isSwarmBoardView(
  item: Pick<DeckAgentItem, "swarm"> | null | undefined,
): boolean {
  return item?.swarm?.view === "board";
}

export function isSwarmWorking(
  swarm: SwarmInfo | null | undefined,
): boolean {
  return Boolean(swarm && swarm.workingCount > 0);
}

/**
 * Extract the balanced parenthesized argument immediately following `prefix`
 * (e.g. `Swarm(My (v2) Title)  rest` -> `{ value: "My (v2) Title", rest: "rest" }`).
 */
function extractBalancedParenAfter(
  line: string,
  prefix: string,
): { value: string; rest: string } | null {
  const idx = line.indexOf(prefix);
  if (idx === -1) return null;
  const openIdx = idx + prefix.length;
  if (line[openIdx] !== "(") return null;

  let depth = 0;
  for (let i = openIdx; i < line.length; i++) {
    const ch = line[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return {
          value: line.slice(openIdx + 1, i).trim(),
          rest: line.slice(i + 1).trim(),
        };
      }
    }
  }
  return null;
}

interface PromptBoxBounds {
  topRuleIdx: number;
  bottomRuleIdx: number;
}

function findTrailingPromptBox(lines: string[]): PromptBoxBounds | null {
  const maxFooterLines = 18;
  const minBottomIdx = Math.max(2, lines.length - 1 - maxFooterLines);

  for (let bottomRuleIdx = lines.length - 1; bottomRuleIdx >= minBottomIdx; bottomRuleIdx--) {
    if (!isHorizontalRule(lines[bottomRuleIdx]!)) continue;
    for (let offset = 2; offset <= 6; offset++) {
      const topRuleIdx = bottomRuleIdx - offset;
      if (topRuleIdx < 0) break;
      if (!isHorizontalRule(lines[topRuleIdx]!)) continue;
      const inside = lines.slice(topRuleIdx + 1, bottomRuleIdx);
      if (
        inside.length > 0 &&
        !inside.some(isHorizontalRule) &&
        /^(?:❯|>)(?:\s.*)?$/.test(inside[0]!)
      ) {
        return { topRuleIdx, bottomRuleIdx };
      }
    }
  }
  return null;
}

function findTrailingPromptBottomRuleIdx(lines: string[]): number {
  return findTrailingPromptBox(lines)?.bottomRuleIdx ?? -1;
}

function parseSwarmBoardView(lines: string[]): SwarmInfo | null {
  // Full-screen Swarm Board never has the normal chat prompt box at the bottom.
  if (findTrailingPromptBottomRuleIdx(lines) !== -1) {
    return null;
  }

  let headerIdx = -1;
  let title: string | null = null;
  let postCount: number | null = null;

  // Search from the bottom up so any scrollback above the active Swarm Board
  // (e.g. when reading `recent_unwrapped`) doesn't push the header past a fixed top cutoff.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const quotedMatch = line.match(
      /Swarm board\s+"([^"]*)"(?:\s*·\s*(\d+)\s+posts?)?/i,
    );
    if (quotedMatch) {
      headerIdx = i;
      title = quotedMatch[1]?.trim() || null;
      postCount = quotedMatch[2] ? Number(quotedMatch[2]) : null;
      break;
    }
    const plainWithPostsMatch = line.match(
      /Swarm board\b([^·]*)·\s*(\d+)\s+posts?\b/i,
    );
    if (plainWithPostsMatch) {
      headerIdx = i;
      title = plainWithPostsMatch[1]?.trim() || null;
      postCount = plainWithPostsMatch[2] ? Number(plainWithPostsMatch[2]) : null;
      break;
    }
  }

  if (headerIdx === -1) {
    return null;
  }

  let tasksDone: number | null = null;
  let tasksTotal: number | null = null;
  let blockedCount: number | null = null;
  let totalMembers: number | null = null;
  let rosterWaiting: number | null = null;
  let rosterStartIdx = -1;
  let postsStartIdx = -1;
  let messageStartIdx = -1;
  let messageAuthor: string | null = null;
  let hasBoardChrome = false;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;

    const overviewMatch = line.match(
      /^Overview\s*·\s*(\d+)\s+of\s+(\d+)\s+tasks?\s+done(?:,\s*(\d+)\s+blocked)?/i,
    );
    if (overviewMatch) {
      tasksDone = Number(overviewMatch[1]);
      tasksTotal = Number(overviewMatch[2]);
      blockedCount = overviewMatch[3] ? Number(overviewMatch[3]) : 0;
      hasBoardChrome = true;
      continue;
    }

    const rosterMatch = line.match(
      /^Roster\s*·\s*(\d+)\s+members?(?:,\s*(\d+)\s+waiting)?/i,
    );
    if (rosterMatch) {
      totalMembers = Number(rosterMatch[1]);
      rosterWaiting = rosterMatch[2] ? Number(rosterMatch[2]) : null;
      rosterStartIdx = i;
      hasBoardChrome = true;
      continue;
    }

    const postsMatch = line.match(/^Posts\s*·\s*(\d+)\s+total/i);
    if (postsMatch) {
      if (postCount === null) {
        postCount = Number(postsMatch[1]);
      }
      postsStartIdx = i;
      hasBoardChrome = true;
      continue;
    }

    const msgMatch = line.match(/^Message\s*·\s*#\d+\s+([A-Za-z0-9_-]+)/i);
    if (msgMatch) {
      messageStartIdx = i;
      messageAuthor = msgMatch[1] ?? null;
      hasBoardChrome = true;
      continue;
    }

    const postFooterMatch = line.match(/^Post\s+\d+\/(\d+)\s*\(seq\s+#(\d+)/i);
    if (postFooterMatch) {
      if (postCount === null) {
        postCount = Number(postFooterMatch[1]);
      }
      hasBoardChrome = true;
      continue;
    }

    if (/tab switch pane\s*·.*esc back/i.test(line)) {
      hasBoardChrome = true;
    }
  }

  // Require at least one structural Swarm Board section so prose mentioning "Swarm board" never triggers.
  if (!hasBoardChrome) {
    return null;
  }

  const workingMembers: string[] = [];
  let sawRosterMemberRow = false;
  if (rosterStartIdx !== -1) {
    for (let i = rosterStartIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (isHorizontalRule(line) || /^Posts\s*·/i.test(line)) {
        break;
      }
      const memberMatch = line.match(
        /^(?:🐝\s*)?([A-Za-z0-9][A-Za-z0-9_-]*)\s+.+?\s+([●○◉◌])\s+(working|waiting|stopped|killed|idle|done)\b/i,
      );
      if (memberMatch) {
        sawRosterMemberRow = true;
        const name = memberMatch[1]!;
        const state = memberMatch[3]!.toLowerCase();
        if (state === "working") {
          workingMembers.push(name);
        }
      }
    }
  }

  let latestPost: string | null = null;
  if (messageStartIdx !== -1) {
    for (let i = messageStartIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (isHorizontalRule(line) || /^Post\s+\d+\/\d+/i.test(line)) {
        break;
      }
      if (line.length > 0) {
        latestPost = messageAuthor ? `${messageAuthor}: ${line}` : line;
        break;
      }
    }
  }

  if (!latestPost && postsStartIdx !== -1) {
    let lastPostLine: string | null = null;
    for (let i = postsStartIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (isHorizontalRule(line) || /^Message\s*·/i.test(line)) {
        break;
      }
      const postRow = line.match(
        /^(?:>\s*)?#\d+\s+(?:[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}|\d{2}:\d{2})\s+([A-Za-z0-9_-]+)\s+(.+)$/,
      );
      if (postRow) {
        lastPostLine = `${postRow[1]}: ${postRow[2]}`;
      }
    }
    if (lastPostLine) {
      latestPost = cleanSingleLine(lastPostLine);
    }
  }

  const workingCount = sawRosterMemberRow
    ? workingMembers.length
    : totalMembers !== null && rosterWaiting !== null
      ? Math.max(0, totalMembers - rosterWaiting)
      : 0;

  return {
    view: "board",
    title,
    postCount,
    totalMembers,
    workingCount,
    workingMembers,
    workingActivity: null,
    tasksDone,
    tasksTotal,
    blockedCount,
    latestPost: latestPost ? cleanSingleLine(latestPost) : null,
  };
}

const NON_WORKING_ACTIVITY_RE =
  /^(?:waiting\b|idle\b|stopped\b|killed\b|done\b|completed\b|finished\b|paused\b|sleeping\b)/i;

function isWorkerActivityWorking(activity: string): boolean {
  const cleaned = cleanSingleLine(activity);
  if (!cleaned) return false;
  return !NON_WORKING_ACTIVITY_RE.test(cleaned);
}

function parseSwarmChatFooterView(lines: string[]): SwarmInfo | null {
  // In chat view, the real Swarm footer ALWAYS renders strictly below the bottom
  // prompt input box (`─── / > ... / ───`). Restricting search to lines after that
  // bottom rule prevents quoted Swarm text inside conversation messages from false-triggering.
  const promptBottomRuleIdx = findTrailingPromptBottomRuleIdx(lines);
  if (promptBottomRuleIdx === -1) {
    return null;
  }

  const searchStart = promptBottomRuleIdx + 1;
  let swarmLineIdx = -1;
  let title: string | null = null;
  let postCount: number | null = null;
  let latestPost: string | null = null;

  for (let i = searchStart; i < lines.length; i++) {
    const line = lines[i]!;
    if (isHorizontalRule(line)) {
      break;
    }
    if (!/^[●•○]\s*Swarm\(/.test(line)) continue;
    const extracted = extractBalancedParenAfter(line, "Swarm");
    if (!extracted) continue;

    // Require at least one Swarm footer anchor (`posts` or `alt+s board` or `alt+x dismiss`)
    // so ordinary prose mentioning `● Swarm(...)` isn't misclassified.
    if (!/(?:·\s*\d+\s+posts?\b|alt\+s\s+board\b|alt\+x\s+dismiss\b)/i.test(extracted.rest)) {
      continue;
    }

    swarmLineIdx = i;
    title = extracted.value || null;

    const postsMatch = extracted.rest.match(/·\s*(\d+)\s+posts?\b/i);
    if (postsMatch) {
      postCount = Number(postsMatch[1]);
    }

    const beforeMeta = extracted.rest
      .split(/\s*·\s*(?:\d+\s+posts?\b|alt\+s\s+board\b|alt\+x\s+dismiss\b)/i)[0]
      ?.trim();
    if (beforeMeta) {
      latestPost = cleanSingleLine(beforeMeta);
    }
    break;
  }

  if (swarmLineIdx === -1) {
    return null;
  }

  const workingMembers: string[] = [];
  let workingActivity: string | null = null;

  for (let i = swarmLineIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isHorizontalRule(line)) {
      break;
    }
    if (!/^[●•○]\s*Agent\(/.test(line)) {
      continue;
    }
    const extracted = extractBalancedParenAfter(line, "Agent");
    if (!extracted) continue;

    // Match `worker: Swarm Worker (<name>)` or `Swarm Worker (<name>)`
    const workerMatch = extracted.value.match(/Swarm Worker\s*\(([^)]+)\)/i);
    if (!workerMatch) continue;

    const workerName = workerMatch[1]!.trim();
    const activity = cleanSingleLine(extracted.rest);
    if (isWorkerActivityWorking(activity)) {
      workingMembers.push(workerName);
      if (!workingActivity && activity) {
        workingActivity = activity;
      }
    }
  }

  return {
    view: "chat",
    title,
    postCount,
    totalMembers: null,
    workingCount: workingMembers.length,
    workingMembers,
    workingActivity,
    tasksDone: null,
    tasksTotal: null,
    blockedCount: null,
    latestPost,
  };
}

/**
 * Parse Antigravity (`agy`) Swarm status from terminal screen text.
 * Supports both full-screen Swarm Board view and chat-mode bottom Swarm footer.
 */
export function parseAgySwarmFromScreen(rawText: string): SwarmInfo | null {
  if (!rawText) return null;
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => stripAnsiLocal(line).trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return null;

  return parseSwarmBoardView(lines) ?? parseSwarmChatFooterView(lines);
}

const AGY_BRAILLE_SPINNER_RE = /^[\u2801-\u28FF]+\s+(\S.*)$/;
const AGY_CHECKLIST_ROOT_RE = /^⎿\s*(?:[✓✔●○✗✕⊘–-]\s+)?\S/;
const AGY_CHECKLIST_ITEM_RE = /^[✓✔●○✗✕⊘]\s+\S/;
const AGY_COMPLETED_ACTION_RE =
  /^(?:[●○]\s+(?:Thought\b|Ran\b|Explored\b|Edited\b|Wrote\b|Read\b|Searched\b|Created\b|Deleted\b|Updated\b|Checked\b|Listed\b|Running\b)|…\s+\d+\s+more\s+actions\b)/;

/**
 * Detect whether the main Antigravity (`agy`) agent has an active Braille spinner
 * directly above the bottom chat prompt box (optionally separated by an `update_steps`
 * checklist block).
 *
 * Herdr's built-in `agy` detector only scans the bottom 12 non-empty lines, so a
 * Swarm footer (2+ lines) or a long checklist (>6 steps) can push the active spinner
 * out of Herdr's window and falsely report `idle`. Anchoring strictly to the prompt
 * box top border avoids both missed spins and false positives from historical prose.
 */
export function parseAgySpinnerFromScreen(rawText: string): string | null {
  if (!rawText) return null;
  const entries = rawText
    .split(/\r?\n/)
    .map((line) => {
      const stripped = stripAnsiLocal(line);
      return { raw: stripped, trimmed: stripped.trim() };
    })
    .filter((entry) => entry.trimmed.length > 0);

  if (entries.length === 0) return null;

  const trimmedLines = entries.map((e) => e.trimmed);
  const promptBox = findTrailingPromptBox(trimmedLines);
  if (!promptBox || promptBox.topRuleIdx <= 0) {
    return null;
  }

  const aboveIdx = promptBox.topRuleIdx - 1;
  const directMatch = entries[aboveIdx]!.trimmed.match(AGY_BRAILLE_SPINNER_RE);
  if (directMatch) {
    return cleanSingleLine(directMatch[1]!);
  }

  // Otherwise, walk upward through an indented `update_steps` checklist block
  // anchored by `⎿` at its top, then check the spinner line immediately above it.
  const maxLookback = 28;
  const minIdx = Math.max(0, aboveIdx - maxLookback);
  let checklistRootIdx = -1;

  for (let i = aboveIdx; i >= minIdx; i--) {
    const { raw, trimmed } = entries[i]!;
    if (isHorizontalRule(trimmed) || /^(?:❯|>)(?:\s.*)?$/.test(trimmed)) {
      break;
    }
    if (AGY_CHECKLIST_ROOT_RE.test(trimmed)) {
      checklistRootIdx = i;
      break;
    }
    const leadingSpaces = raw.length - raw.trimStart().length;
    if (leadingSpaces === 0 && AGY_COMPLETED_ACTION_RE.test(trimmed)) {
      break;
    }
    const isChecklistRow =
      (leadingSpaces >= 2 && AGY_CHECKLIST_ITEM_RE.test(trimmed)) ||
      leadingSpaces >= 4;
    if (!isChecklistRow) {
      break;
    }
  }

  if (checklistRootIdx <= 0) {
    return null;
  }

  // Allow up to 2 lines above `⎿` in case a narrow terminal wraps the spinner status line.
  const spinnerFloor = Math.max(0, checklistRootIdx - 2);
  for (let i = checklistRootIdx - 1; i >= spinnerFloor; i--) {
    const { raw, trimmed } = entries[i]!;
    if (isHorizontalRule(trimmed) || /^(?:❯|>)(?:\s.*)?$/.test(trimmed)) {
      break;
    }
    const match = trimmed.match(AGY_BRAILLE_SPINNER_RE);
    if (match) {
      return cleanSingleLine(match[1]!);
    }
    const leadingSpaces = raw.length - raw.trimStart().length;
    if (leadingSpaces === 0 && AGY_COMPLETED_ACTION_RE.test(trimmed)) {
      break;
    }
  }

  return null;
}

export function formatSwarmBadge(
  swarm: SwarmInfo,
  agentDisplayName: string,
): string {
  const base = agentDisplayName.toLowerCase().includes("swarm")
    ? agentDisplayName
    : `${agentDisplayName}·swarm`;

  if (typeof swarm.totalMembers === "number" && swarm.totalMembers > 0) {
    return `🐝 ${base} (${swarm.workingCount}/${swarm.totalMembers})`;
  }
  if (swarm.workingCount > 0) {
    return `🐝 ${base} (${swarm.workingCount} active)`;
  }
  return `🐝 ${base}`;
}

export function formatSwarmSummary(swarm: SwarmInfo): string {
  const parts: string[] = [];

  if (typeof swarm.tasksDone === "number" && typeof swarm.tasksTotal === "number") {
    const taskPart =
      swarm.blockedCount && swarm.blockedCount > 0
        ? `${swarm.tasksDone}/${swarm.tasksTotal} tasks (${swarm.blockedCount} blocked)`
        : `${swarm.tasksDone}/${swarm.tasksTotal} tasks`;
    parts.push(taskPart);
  }

  if (swarm.workingCount > 0) {
    if (swarm.workingMembers.length === 1 && swarm.workingActivity) {
      parts.push(`${swarm.workingMembers[0]}: ${swarm.workingActivity}`);
    } else if (swarm.workingMembers.length > 0) {
      const shown = swarm.workingMembers.slice(0, 2).join(", ");
      const extra =
        swarm.workingMembers.length > 2 ? ` +${swarm.workingMembers.length - 2}` : "";
      parts.push(`${shown}${extra} working`);
    } else {
      parts.push(`${swarm.workingCount} working`);
    }
    return cleanSingleLine(parts.join(" · "));
  }

  if (typeof swarm.postCount === "number" && swarm.postCount > 0) {
    parts.push(`${swarm.postCount} posts`);
  }
  if (swarm.latestPost) {
    parts.push(swarm.latestPost);
  } else if (swarm.title && parts.length === 0) {
    parts.push(swarm.title);
  }

  if (parts.length === 0) {
    return "Swarm idle";
  }
  return cleanSingleLine(parts.join(" · "));
}
