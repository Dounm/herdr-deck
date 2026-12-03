import { HerdrRpcError } from "./socket-client.ts";
import { loadDeckState, updateDeckState } from "./state.ts";

export interface InboxPopupClient {
  openPluginPane(params: {
    plugin_id: string;
    entrypoint: string;
    placement?: "popup" | "overlay" | "split" | "tab" | "zoomed";
    width?: string | number;
    height?: string | number;
    workspace_id?: string;
    target_pane_id?: string;
    focus?: boolean;
    env?: Record<string, string>;
  }): Promise<Record<string, unknown>>;
  closePluginPane(paneId: string): Promise<void>;
  closePopup(): Promise<void>;
}

export function isPopupAlreadyOpenError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  if (msg.includes("popup") && msg.includes("already open")) {
    return true;
  }
  if (err instanceof HerdrRpcError) {
    const code = err.code.toLowerCase();
    if (code.includes("popup") && (code.includes("open") || code.includes("exist") || code.includes("conflict"))) {
      return true;
    }
  }
  return false;
}

export function extractOpenedPaneId(result: Record<string, unknown> | null | undefined): string | null {
  if (!result || typeof result !== "object") return null;
  const nested = result.pane;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedId = (nested as Record<string, unknown>).pane_id;
    if (typeof nestedId === "string" && nestedId.length > 0) {
      return nestedId;
    }
  }
  if (typeof result.pane_id === "string" && result.pane_id.length > 0) {
    return result.pane_id;
  }
  return null;
}

export interface OpenInboxPopupOptions {
  pluginId: string;
  stateFile?: string;
}

export async function openInboxPopup(
  client: InboxPopupClient,
  options: OpenInboxPopupOptions,
): Promise<Record<string, unknown>> {
  const params = {
    plugin_id: options.pluginId,
    entrypoint: "inbox",
    placement: "popup" as const,
    width: "92%",
    height: "88%",
    focus: true,
  };

  const persistPaneId = (res: Record<string, unknown>) => {
    const paneId = extractOpenedPaneId(res);
    if (!paneId) return;
    try {
      updateDeckState((state) => {
        state.activePopupPaneId = paneId;
      }, options.stateFile);
    } catch {
      // Never fail opening the popup due to state persistence issues
    }
  };

  try {
    const res = await client.openPluginPane(params);
    persistPaneId(res);
    return res;
  } catch (err) {
    if (!isPopupAlreadyOpenError(err)) {
      throw err;
    }
  }

  // A popup pane is already open (e.g., a stale Herdr Deck popup left open in
  // another workspace or from before `mr reload`). First try closing our last
  // tracked plugin pane specifically so we avoid disturbing unrelated popups.
  let trackedPaneId: string | null = null;
  try {
    trackedPaneId = loadDeckState(options.stateFile).activePopupPaneId ?? null;
  } catch {
    trackedPaneId = null;
  }

  if (trackedPaneId) {
    try {
      await client.closePluginPane(trackedPaneId);
    } catch {
      // Ignore: pane may already be gone or Herdr may require popup.close
    }

    try {
      const res = await client.openPluginPane(params);
      persistPaneId(res);
      return res;
    } catch (retryErr) {
      if (!isPopupAlreadyOpenError(retryErr)) {
        throw retryErr;
      }
    }
  }

  // Fallback: close the active popup slot directly and reopen cleanly.
  await client.closePopup();
  const res = await client.openPluginPane(params);
  persistPaneId(res);
  return res;
}
