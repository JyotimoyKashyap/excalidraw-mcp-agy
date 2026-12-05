import type { App } from "@modelcontextprotocol/ext-apps";

const DEBOUNCE_MS = 400;
let timer: ReturnType<typeof setTimeout> | null = null;
let initialSnapshot: string | null = null;
let lastSavedSnapshot: string | null = null;
let initialElementsById: Map<string, any> = new Map();
let checkpointId: string | null = null;

/**
 * Set the checkpoint key for saving state snapshots.
 * Called when ontoolresult delivers the checkpointId from the server.
 */
export function setCheckpointId(id: string) {
  checkpointId = id;
}

/**
 * Call once after final render to capture the baseline element state.
 */
export function captureInitialElements(elements: readonly any[]) {
  initialSnapshot = JSON.stringify(elements.map((el: any) => el.id + ":" + (el.version ?? 0)));
  lastSavedSnapshot = initialSnapshot;
  initialElementsById = new Map(elements.map((el: any) => [el.id, el]));
}

/** Compute a compact diff between initial and current elements. */
function computeDiff(current: any[]): string {
  const added: string[] = [];
  const removed: string[] = [];
  const moved: string[] = [];
  const currentIds = new Set<string>();

  for (const el of current) {
    currentIds.add(el.id);
    const orig = initialElementsById.get(el.id);
    if (!orig) {
      // New element — include type, position, and text if any
      const desc = `${el.type} "${el.text ?? el.label?.text ?? ""}" at (${Math.round(el.x)},${Math.round(el.y)})`;
      added.push(desc);
    } else if (Math.round(orig.x) !== Math.round(el.x) || Math.round(orig.y) !== Math.round(el.y) ||
               Math.round(orig.width) !== Math.round(el.width) || Math.round(orig.height) !== Math.round(el.height)) {
      moved.push(`${el.id} → (${Math.round(el.x)},${Math.round(el.y)}) ${Math.round(el.width)}x${Math.round(el.height)}`);
    }
  }

  for (const id of initialElementsById.keys()) {
    if (!currentIds.has(id)) removed.push(id);
  }

  const parts: string[] = [];
  if (added.length) parts.push(`Added: ${added.join("; ")}`);
  if (removed.length) parts.push(`Removed: ${removed.join(", ")}`);
  if (moved.length) parts.push(`Moved/resized: ${moved.join("; ")}`);
  if (!parts.length) return "";
  const cpRef = checkpointId ? ` (checkpoint: ${checkpointId})` : "";
  return `User edited diagram${cpRef}. ${parts.join(". ")}`;
}

/** Latest edited elements (kept in sync without triggering React re-renders). */
let latestEditedElements: any[] | null = null;

/**
 * Get the latest user-edited elements (or null if no edits were made).
 * Call this when exiting the editor to sync edits back to React state.
 */
export function getLatestEditedElements(): any[] | null {
  return latestEditedElements;
}

/**
 * Reset cached edited state when switching to a new diagram/checkpoint.
 */
export function resetEditContext(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  latestEditedElements = null;
  initialSnapshot = null;
  lastSavedSnapshot = null;
  initialElementsById = new Map();
}

function persistEdits(app: App, live: any[], snapshot: string) {
  lastSavedSnapshot = snapshot;
  if (checkpointId) {
    app.callServerTool({
      name: "save_checkpoint",
      arguments: {
        id: checkpointId,
        data: JSON.stringify({ elements: live, updatedByUser: true }),
      },
    }).catch(() => {});
  }
  if (app.getHostCapabilities?.()?.updateModelContext) {
    const diff = computeDiff(live);
    if (diff) {
      app.updateModelContext({
        content: [{ type: "text", text: diff }],
      }).catch(() => {});
    }
  }
}

/**
 * Flush any pending debounced edits immediately (e.g. when toggling out of editor).
 */
export function flushPendingEdits(app: App): void {
  if (!timer || !latestEditedElements) return;
  clearTimeout(timer);
  timer = null;
  const snapshot = JSON.stringify(
    latestEditedElements.map((el: any) => el.id + ":" + (el.version ?? 0)),
  );
  if (snapshot !== lastSavedSnapshot) {
    persistEdits(app, latestEditedElements, snapshot);
  }
}

/**
 * Excalidraw onChange handler. Eagerly persists to the server checkpoint and
 * updates model context (when supported by the host surface) when the user
 * modifies elements. Does NOT call setState to avoid infinite re-render loops.
 */
export function onEditorChange(app: App, elements: readonly any[]) {
  const currentSnapshot = JSON.stringify(elements.map((el: any) => el.id + ":" + (el.version ?? 0)));
  if (currentSnapshot === initialSnapshot || currentSnapshot === lastSavedSnapshot) return;

  const live = [...elements].filter((el: any) => !el.isDeleted);
  latestEditedElements = live;

  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    persistEdits(app, live, currentSnapshot);
  }, DEBOUNCE_MS);
}
