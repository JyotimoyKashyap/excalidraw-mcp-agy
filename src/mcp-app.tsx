import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { applyDocumentTheme, applyHostStyleVariables, type App } from "@modelcontextprotocol/ext-apps";
import { Excalidraw, exportToSvg, convertToExcalidrawElements, restore, CaptureUpdateAction, FONT_FAMILY, serializeAsJSON, MainMenu } from "@excalidraw/excalidraw";
import morphdom from "morphdom";
import { useCallback, useEffect, useRef, useState } from "react";
import { initPencilAudio, playStroke } from "./pencil-audio";
import { captureInitialElements, flushPendingEdits, getLatestEditedElements, onEditorChange, resetEditContext, setCheckpointId } from "./edit-context";
import "./global.css";

// ============================================================
// Debug logging (routes through SDK → host log file)
// ============================================================

let _logFn: ((msg: string) => void) | null = null;
function fsLog(msg: string) {
  if (_logFn) _logFn(msg);
}

// ============================================================
// Shared helpers
// ============================================================

function parsePartialElements(str: string | undefined): any[] {
  if (!str?.trim().startsWith("[")) return [];
  try { return JSON.parse(str); } catch { /* partial */ }
  const last = str.lastIndexOf("}");
  if (last < 0) return [];
  try { return JSON.parse(str.substring(0, last + 1) + "]"); } catch { /* incomplete */ }
  return [];
}

function excludeIncompleteLastItem<T>(arr: T[]): T[] {
  if (!arr || arr.length === 0) return [];
  if (arr.length <= 1) return [];
  return arr.slice(0, -1);
}

interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Convert raw shorthand elements → Excalidraw format (labels → bound text, font fix).
 *  Preserves pseudo-elements like cameraUpdate (not valid Excalidraw types). */
function convertRawElements(els: any[]): any[] {
  const pseudoTypes = new Set(["cameraUpdate", "delete", "restoreCheckpoint"]);
  const pseudos = els.filter((el: any) => pseudoTypes.has(el.type));
  const real = els.filter((el: any) => !pseudoTypes.has(el.type));
  const withDefaults = real.map((el: any) =>
    el.label ? { ...el, label: { textAlign: "center", verticalAlign: "middle", ...el.label } } : el
  );
  const converted = convertToExcalidrawElements(withDefaults, { regenerateIds: false })
    .map((el: any) => el.type === "text" ? { ...el, fontFamily: (FONT_FAMILY as any).Excalifont ?? 1 } : el);
  return [...converted, ...pseudos];
}

/** Fix SVG viewBox to 4:3 by expanding the smaller dimension and centering. */
function fixViewBox4x3(svg: SVGSVGElement): void {
  const vb = svg.getAttribute("viewBox")?.split(" ").map(Number);
  if (!vb || vb.length !== 4) return;
  const [vx, vy, vw, vh] = vb;
  const r = vw / vh;
  if (Math.abs(r - 4 / 3) < 0.01) return;
  if (r > 4 / 3) {
    const h2 = Math.round(vw * 3 / 4);
    svg.setAttribute("viewBox", `${vx} ${vy - Math.round((h2 - vh) / 2)} ${vw} ${h2}`);
  } else {
    const w2 = Math.round(vh * 4 / 3);
    svg.setAttribute("viewBox", `${vx - Math.round((w2 - vw) / 2)} ${vy} ${w2} ${vh}`);
  }
}

function extractViewportAndElements(elements: any[]): {
  viewport: ViewportRect | null;
  drawElements: any[];
  restoreId: string | null;
  deleteIds: Set<string>;
} {
  let viewport: ViewportRect | null = null;
  let restoreId: string | null = null;
  const deleteIds = new Set<string>();
  const drawElements: any[] = [];

  for (const el of elements) {
    if (el.type === "cameraUpdate") {
      viewport = { x: el.x, y: el.y, width: el.width, height: el.height };
    } else if (el.type === "restoreCheckpoint") {
      restoreId = el.id;
    } else if (el.type === "delete") {
      for (const id of String(el.ids ?? el.id).split(",")) deleteIds.add(id.trim());
    } else {
      drawElements.push(el);
    }
  }

  // Hide deleted elements via near-zero opacity instead of removing — preserves SVG
  // group count/order so morphdom matches by position correctly (no cascade re-animations).
  // Using 1 (not 0) because Excalidraw treats opacity:0 as "unset" → defaults to 100.
  const processedDraw = deleteIds.size > 0
    ? drawElements.map((el: any) => (deleteIds.has(el.id) || deleteIds.has(el.containerId)) ? { ...el, opacity: 1 } : el)
    : drawElements;

  return { viewport, drawElements: processedDraw, restoreId, deleteIds };
}

const ExpandIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8.5 1.5H12.5V5.5" />
    <path d="M5.5 12.5H1.5V8.5" />
    <path d="M12.5 1.5L8 6" />
    <path d="M1.5 12.5L6 8" />
  </svg>
);

const ExternalLinkIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 8.667V12.667C12 13.035 11.702 13.333 11.333 13.333H3.333C2.965 13.333 2.667 13.035 2.667 12.667V4.667C2.667 4.298 2.965 4 3.333 4H7.333" />
    <path d="M10 2.667H13.333V6" />
    <path d="M6.667 9.333L13.333 2.667" />
  </svg>
);

async function shareToExcalidraw(data: {elements: any[], appState: any, files: any}, app: App) {
  try {
    if (!data.elements?.length) return;

    // Serialize to Excalidraw JSON
    const json = serializeAsJSON(data.elements, data.appState, data.files, "database");

    // Proxy through server tool (avoids CORS on json.excalidraw.com)
    const result = await app.callServerTool({
      name: "export_to_excalidraw",
      arguments: { json },
    });

    if (result.isError) {
      fsLog(`export failed: ${JSON.stringify(result.content)}`);
      return;
    }

    const url = (result.content[0] as any).text;
    await app.openLink({ url });
  } catch (err) {
    fsLog(`shareToExcalidraw error: ${err}`);
  }
}

function ShareButton({ onConfirm, compact }: { onConfirm: () => Promise<void>; compact?: boolean }) {
  const [state, setState] = useState<"idle" | "confirm" | "uploading">("idle");

  const handleConfirm = async () => {
    setState("uploading");
    try {
      await onConfirm();
    } finally {
      setState("idle");
    }
  };

  return (
    <>
      <button
        className=" app-button"
        style={{ display: "flex", alignItems: "center", gap: 5, width: "auto", padding: "0 10px", marginRight: compact ? 0 : -8 }}
        title="Export to Excalidraw"
        disabled={state === "uploading"}
        onClick={() => setState("confirm")}
      >
        <ExternalLinkIcon />
        {!compact && <span style={{ fontSize: "0.75rem", fontWeight: 400 }}>{state === "uploading" ? "Exporting…" : "Open in Excalidraw"}</span>}
      </button>

      {state === "confirm" && (
        <div className="excalidraw export-modal-overlay" onClick={() => setState("idle")}>
          <div className="Island export-modal" onClick={(e) => e.stopPropagation()}>
            <h3 className="export-modal-title">Export to Excalidraw</h3>
            <p className="export-modal-text">
              This will upload your diagram to excalidraw.com and open it in a new tab.
            </p>
            <div className="export-modal-actions">
              <button className="standalone" onClick={() => setState("idle")}>
                Cancel
              </button>
              <button className="standalone export-modal-confirm" onClick={handleConfirm}>
                Open in Excalidraw
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ============================================================
// Diagram component (Excalidraw SVG)
// ============================================================

const LERP_SPEED = 0.03; // 0–1, higher = faster snap
const EXPORT_PADDING = 20;

/**
 * Compute the min x/y of all draw elements in scene coordinates.
 * This matches the offset Excalidraw's exportToSvg applies internally:
 *   SVG_x = scene_x - sceneMinX + exportPadding
 */
function computeSceneBounds(elements: any[]): { minX: number; minY: number } {
  let minX = Infinity;
  let minY = Infinity;
  for (const el of elements) {
    if (el.x != null) {
      minX = Math.min(minX, el.x);
      minY = Math.min(minY, el.y);
      // Arrow points are offsets from el.x/y
      if (el.points && Array.isArray(el.points)) {
        for (const pt of el.points) {
          minX = Math.min(minX, el.x + pt[0]);
          minY = Math.min(minY, el.y + pt[1]);
        }
      }
    }
  }
  return { minX: isFinite(minX) ? minX : 0, minY: isFinite(minY) ? minY : 0 };
}

/**
 * Convert a scene-space viewport rect to an SVG-space viewBox.
 */
function sceneToSvgViewBox(
  vp: ViewportRect,
  sceneMinX: number,
  sceneMinY: number,
): { x: number; y: number; w: number; h: number } {
  return {
    x: vp.x - sceneMinX + EXPORT_PADDING,
    y: vp.y - sceneMinY + EXPORT_PADDING,
    w: vp.width,
    h: vp.height,
  };
}

interface CheckpointSummary {
  id: string;
  title: string;
  updatedAt: number;
  elementCount: number;
}

const ExcalidrawMiniIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 19l7-7 3 3-7 7-3-3z" />
    <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
    <path d="M2 2l7.586 7.586" />
  </svg>
);

function DiagramView({ toolInput, isFinal, displayMode, resetKey, onElements, editedElements, onViewport, loadCheckpoint }: { toolInput: any; isFinal: boolean; displayMode: string; resetKey?: string | null; onElements?: (els: any[]) => void; editedElements?: any[]; onViewport?: (vp: ViewportRect) => void; loadCheckpoint?: (id: string) => Promise<{ elements: any[] } | null> }) {
  const svgRef = useRef<HTMLDivElement | null>(null);
  const latestRef = useRef<any[]>([]);
  const restoredRef = useRef<{ id: string; elements: any[] } | null>(null);
  const sawPartialRef = useRef(false);
  const lastFinalStrRef = useRef<string | null>(null);
  const playbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playbackRunIdRef = useRef(0);
  const [, setCount] = useState(0);

  // Init pencil audio on first mount
  useEffect(() => { initPencilAudio(); }, []);

  // Set container height: 4:3 in inline, full viewport in fullscreen
  useEffect(() => {
    if (!svgRef.current) return;
    if (displayMode === "fullscreen") {
      svgRef.current.style.height = "100%";
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width;
      if (w > 0 && svgRef.current) {
        svgRef.current.style.height = `${Math.round(w * 3 / 4)}px`;
      }
    });
    observer.observe(svgRef.current);
    return () => observer.disconnect();
  }, [displayMode]);

  // Font preloading — ensure Excalifont is loaded before first export without
  // failing if Excalidraw registers fallback CDN FontFaces blocked by host CSP.
  const fontsReady = useRef<Promise<void> | null>(null);
  const ensureFontsLoaded = useCallback(() => {
    if (!fontsReady.current) {
      fontsReady.current = document.fonts.load('20px Excalifont').then(() => {}, () => {});
    }
    return fontsReady.current;
  }, []);

  // Animated viewport in SCENE coordinates (stable across re-exports)
  const animatedVP = useRef<ViewportRect | null>(null);
  const targetVP = useRef<ViewportRect | null>(null);
  const sceneBoundsRef = useRef<{ minX: number; minY: number }>({ minX: 0, minY: 0 });
  const animFrameRef = useRef<number>(0);

  // User-controlled zoom during streaming (scale + pan offset in viewBox units)
  const zoomRef = useRef({ scale: 1, panX: 0, panY: 0 });
  const baseViewBoxRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  /** Apply user zoom on top of the stored base viewBox. */
  const applyZoom = useCallback(() => {
    if (!svgRef.current || !baseViewBoxRef.current) return;
    const svg = svgRef.current.querySelector("svg");
    if (!svg) return;
    const { x, y, w, h } = baseViewBoxRef.current;
    const { scale, panX, panY } = zoomRef.current;
    const zw = w / scale;
    const zh = h / scale;
    svg.setAttribute("viewBox", `${x + (w - zw) / 2 + panX} ${y + (h - zh) / 2 + panY} ${zw} ${zh}`);
  }, []);

  /** Apply current animated scene-space viewport to the SVG, then user zoom. */
  const applyViewBox = useCallback(() => {
    if (!animatedVP.current || !svgRef.current) return;
    const svg = svgRef.current.querySelector("svg");
    if (!svg) return;
    const { minX, minY } = sceneBoundsRef.current;
    const { x, y, width: w, height: h } = animatedVP.current;
    const ratio = w / h;
    const vp4x3: ViewportRect = Math.abs(ratio - 4 / 3) < 0.01 ? animatedVP.current
      : ratio > 4 / 3 ? { x, y, width: w, height: Math.round(w * 3 / 4) }
      : { x, y, width: Math.round(h * 4 / 3), height: h };
    const vb = sceneToSvgViewBox(vp4x3, minX, minY);
    baseViewBoxRef.current = { x: vb.x, y: vb.y, w: vb.w, h: vb.h };
    applyZoom();
  }, [applyZoom]);

  /** Lerp scene-space viewport toward target each frame. */
  const animateViewBox = useCallback(() => {
    if (!animatedVP.current || !targetVP.current) return;
    const a = animatedVP.current;
    const t = targetVP.current;
    a.x += (t.x - a.x) * LERP_SPEED;
    a.y += (t.y - a.y) * LERP_SPEED;
    a.width += (t.width - a.width) * LERP_SPEED;
    a.height += (t.height - a.height) * LERP_SPEED;
    applyViewBox();
    const delta = Math.abs(t.x - a.x) + Math.abs(t.y - a.y)
      + Math.abs(t.width - a.width) + Math.abs(t.height - a.height);
    if (delta > 0.5) {
      animFrameRef.current = requestAnimationFrame(animateViewBox);
    }
  }, [applyViewBox]);

  // Cleanup animations and client-side playback timers on unmount
  useEffect(() => {
    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (playbackTimerRef.current) clearTimeout(playbackTimerRef.current);
      playbackRunIdRef.current++;
    };
  }, []);

  const renderSvgPreview = useCallback(async (els: any[], viewport: ViewportRect | null, baseElements?: any[]) => {
    if ((els.length === 0 && !baseElements?.length) || !svgRef.current) return;
    try {
      // Wait for Virgil font to load before computing text metrics
      await ensureFontsLoaded();

      // Convert new elements (raw → Excalidraw format)
      const convertedNew = convertRawElements(els);
      const baseReal = baseElements?.filter((el: any) => el.type !== "cameraUpdate") ?? [];
      const excalidrawEls = [...baseReal, ...convertedNew];

      // Update scene bounds from all elements
      sceneBoundsRef.current = computeSceneBounds(excalidrawEls);

      const svg = await exportToSvg({
        elements: excalidrawEls as any,
        appState: { viewBackgroundColor: "transparent", exportBackground: false } as any,
        files: null,
        exportPadding: EXPORT_PADDING,
        skipInliningFonts: true,
      });
      if (!svgRef.current) return;

      let wrapper = svgRef.current.querySelector(".svg-wrapper") as HTMLDivElement | null;
      if (!wrapper) {
        wrapper = document.createElement("div");
        wrapper.className = "svg-wrapper";
        svgRef.current.appendChild(wrapper);
      }

      // Fill the container (height set by ResizeObserver to maintain 4:3)
      svg.style.width = "100%";
      svg.style.height = "100%";
      svg.removeAttribute("width");
      svg.removeAttribute("height");

      const existing = wrapper.querySelector("svg");
      if (existing) {
        morphdom(existing, svg, { childrenOnly: false });
      } else {
        wrapper.appendChild(svg);
      }

      // Always fix SVG viewBox to 4:3, then store as base for user zoom
      const renderedSvg = wrapper.querySelector("svg");
      if (renderedSvg) {
        fixViewBox4x3(renderedSvg as SVGSVGElement);
        const vbAttr = (renderedSvg as SVGSVGElement).getAttribute("viewBox")?.split(" ").map(Number);
        if (vbAttr && vbAttr.length === 4) {
          baseViewBoxRef.current = { x: vbAttr[0], y: vbAttr[1], w: vbAttr[2], h: vbAttr[3] };
        }
      }

      // Animate viewport in scene space, convert to SVG space at apply time
      if (viewport) {
        targetVP.current = { ...viewport };
        onViewport?.(viewport);
        if (!animatedVP.current) {
          // First viewport — snap immediately
          animatedVP.current = { ...viewport };
        }
        // Re-apply immediately after morphdom to prevent flicker
        applyViewBox();
        // Start/restart animation toward new target
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = requestAnimationFrame(animateViewBox);
      } else {
        // No explicit viewport — use default
        const defaultVP: ViewportRect = { x: 0, y: 0, width: 1024, height: 768 };
        onViewport?.(defaultVP);
        targetVP.current = defaultVP;
        if (!animatedVP.current) {
          animatedVP.current = { ...defaultVP };
        }
        applyViewBox();
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = requestAnimationFrame(animateViewBox);
        targetVP.current = null;
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
        // Apply user zoom on top of the fixed viewBox
        applyZoom();
      }
    } catch (err) {
      fsLog(`renderSvgPreview error: ${err}`);
    }
  }, [applyViewBox, animateViewBox, applyZoom, ensureFontsLoaded]);

  useEffect(() => {
    if (!toolInput) return;
    const raw = toolInput.elements;
    if (!raw) return;

    // Parse elements from string or array
    const str = typeof raw === "string" ? raw : JSON.stringify(raw);

    if (isFinal) {
      if (editedElements) return;
      if (lastFinalStrRef.current === str) return;
      lastFinalStrRef.current = str;

      if (playbackTimerRef.current) {
        clearTimeout(playbackTimerRef.current);
        playbackTimerRef.current = null;
      }
      const runId = ++playbackRunIdRef.current;

      // Final input — parse complete JSON
      const parsed = parsePartialElements(str);
      let { viewport, drawElements, restoreId, deleteIds } = extractViewportAndElements(parsed);
      const shouldReplay = !sawPartialRef.current && parsed.length > 1;
      sawPartialRef.current = false;

      const doFinal = async () => {
        // Load checkpoint base if restoring (async — from server)
        let base: any[] | undefined;
        if (restoreId && loadCheckpoint) {
          const saved = await loadCheckpoint(restoreId);
          if (runId !== playbackRunIdRef.current) return;
          if (saved) {
            base = saved.elements;
            // Extract camera from base as fallback
            if (!viewport) {
              const cam = base.find((el: any) => el.type === "cameraUpdate");
              if (cam) viewport = { x: cam.x, y: cam.y, width: cam.width, height: cam.height };
            }
            // Convert base with convertRawElements (handles both raw and already-converted)
            base = convertRawElements(base);
          }
        }

        const filteredFinalBase = (base && deleteIds.size > 0)
          ? base.filter((el: any) => !deleteIds.has(el.id) && !deleteIds.has(el.containerId))
          : base;

        latestRef.current = drawElements;
        const convertedNew = convertRawElements(drawElements);
        const allConverted = filteredFinalBase ? [...filteredFinalBase, ...convertedNew] : convertedNew;
        captureInitialElements(allConverted);
        onElements?.(allConverted);

        if (!shouldReplay) {
          renderSvgPreview(drawElements, viewport, filteredFinalBase);
          return;
        }

        // Progressive client-side draw-on playback when host delivers final args without partials
        const stepDelayMs = Math.max(35, Math.min(130, Math.floor(2400 / parsed.length)));
        let stepIndex = 0;

        const playNext = () => {
          if (runId !== playbackRunIdRef.current) return;
          while (stepIndex < parsed.length && parsed[stepIndex]?.type === "restoreCheckpoint") {
            stepIndex++;
          }
          if (stepIndex >= parsed.length) {
            renderSvgPreview(drawElements, viewport, filteredFinalBase);
            return;
          }

          stepIndex++;
          const currentItem = parsed[stepIndex - 1];
          const slice = parsed.slice(0, stepIndex);
          const { viewport: stepVP, drawElements: stepDraw, deleteIds: stepDeletes } = extractViewportAndElements(slice);
          const resolvedStepVP = stepVP ?? viewport;
          const stepBase = (base && stepDeletes.size > 0)
            ? base.filter((el: any) => !stepDeletes.has(el.id) && !stepDeletes.has(el.containerId))
            : base;

          if (currentItem?.type !== "cameraUpdate" && currentItem?.type !== "delete") {
            playStroke(currentItem?.type ?? "rectangle");
          }

          if (stepIndex >= parsed.length) {
            // Final step: render crisp final diagram with original seeds
            renderSvgPreview(drawElements, viewport, filteredFinalBase);
            return;
          }

          const jittered = stepDraw.map((el: any) => ({ ...el, seed: Math.floor(Math.random() * 1e9) }));
          renderSvgPreview(jittered, resolvedStepVP, stepBase);

          const delay = currentItem?.type === "cameraUpdate" ? Math.min(stepDelayMs, 60) : stepDelayMs;
          playbackTimerRef.current = setTimeout(playNext, delay);
        };

        playNext();
      };
      doFinal();
      return;
    }

    // Partial input — drop last (potentially incomplete) element
    lastFinalStrRef.current = null;
    if (playbackTimerRef.current) {
      clearTimeout(playbackTimerRef.current);
      playbackTimerRef.current = null;
    }
    playbackRunIdRef.current++;

    const parsed = parsePartialElements(str);

    // Extract restoreCheckpoint and delete before dropping last (they're small, won't be incomplete)
    let streamRestoreId: string | null = null;
    const streamDeleteIds = new Set<string>();
    for (const el of parsed) {
      if (el.type === "restoreCheckpoint") streamRestoreId = el.id;
      else if (el.type === "delete") {
        for (const id of String(el.ids ?? el.id).split(",")) streamDeleteIds.add(id.trim());
      }
    }

    const safe = excludeIncompleteLastItem(parsed);
    let { viewport, drawElements } = extractViewportAndElements(safe);

    const doStream = async () => {
      // Load checkpoint base (once per restoreId) — from server via callServerTool
      let base: any[] | undefined;
      if (streamRestoreId) {
        if (!restoredRef.current || restoredRef.current.id !== streamRestoreId) {
          if (loadCheckpoint) {
            const saved = await loadCheckpoint(streamRestoreId);
            if (saved) {
              const converted = convertRawElements(saved.elements);
              restoredRef.current = { id: streamRestoreId, elements: converted };
            }
          }
        }
        base = restoredRef.current?.elements;
        // Extract camera from base as fallback
        if (!viewport && base) {
          const cam = base.find((el: any) => el.type === "cameraUpdate");
          if (cam) viewport = { x: cam.x, y: cam.y, width: cam.width, height: cam.height };
        }
        if (base && streamDeleteIds.size > 0) {
          base = base.filter((el: any) => !streamDeleteIds.has(el.id) && !streamDeleteIds.has(el.containerId));
        }
      }

      if (drawElements.length > 0 && drawElements.length !== latestRef.current.length) {
        sawPartialRef.current = true;
        // Play pencil sound for each new element
        const prevCount = latestRef.current.length;
        for (let i = prevCount; i < drawElements.length; i++) {
          playStroke(drawElements[i].type ?? "rectangle");
        }
        latestRef.current = drawElements;
        setCount(drawElements.length);
        const jittered = drawElements.map((el: any) => ({ ...el, seed: Math.floor(Math.random() * 1e9) }));
        renderSvgPreview(jittered, viewport, base);
      } else if (base && base.length > 0 && latestRef.current.length === 0) {
        sawPartialRef.current = true;
        // First render: show restored base before new elements stream in
        renderSvgPreview([], viewport, base);
      }
    };
    doStream();
  }, [toolInput, isFinal, editedElements, renderSvgPreview, onElements, loadCheckpoint]);

  // Reset zoom/pan when switching to a different diagram checkpoint
  useEffect(() => {
    zoomRef.current = { scale: 1, panX: 0, panY: 0 };
    baseViewBoxRef.current = null;
  }, [resetKey]);

  // Render already-converted elements directly (skip convertToExcalidrawElements)
  useEffect(() => {
    if (!editedElements || !svgRef.current) return;
    if (editedElements.length === 0) {
      const wrapper = svgRef.current.querySelector(".svg-wrapper");
      if (wrapper) wrapper.innerHTML = "";
      return;
    }
    (async () => {
      try {
        await ensureFontsLoaded();
        const svg = await exportToSvg({
          elements: editedElements as any,
          appState: { viewBackgroundColor: "transparent", exportBackground: false } as any,
          files: null,
          exportPadding: EXPORT_PADDING,
          skipInliningFonts: true,
        });
        if (!svgRef.current) return;
        let wrapper = svgRef.current.querySelector(".svg-wrapper") as HTMLDivElement | null;
        if (!wrapper) {
          wrapper = document.createElement("div");
          wrapper.className = "svg-wrapper";
          svgRef.current.appendChild(wrapper);
        }
        svg.style.width = "100%";
        svg.style.height = "100%";
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        const existing = wrapper.querySelector("svg");
        if (existing) {
          morphdom(existing, svg, { childrenOnly: false });
        } else {
          wrapper.appendChild(svg);
        }
        const final = wrapper.querySelector("svg");
        if (final) {
          fixViewBox4x3(final as SVGSVGElement);
          const vbAttr = (final as SVGSVGElement).getAttribute("viewBox")?.split(" ").map(Number);
          if (vbAttr && vbAttr.length === 4) {
            baseViewBoxRef.current = { x: vbAttr[0], y: vbAttr[1], w: vbAttr[2], h: vbAttr[3] };
            applyZoom();
          }
        }
      } catch (err) {
        fsLog(`editedElements exportToSvg error: ${err}`);
      }
    })();
  }, [editedElements, applyZoom, ensureFontsLoaded]);

  // Zoom: pinch-to-zoom / Ctrl+scroll, pan when zoomed, double-click to reset
  useEffect(() => {
    const container = svgRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      const isZoomGesture = e.ctrlKey || e.metaKey;
      const isZoomedIn = Math.abs(zoomRef.current.scale - 1) > 0.01;

      if (!isZoomGesture && !isZoomedIn) return;
      e.preventDefault();

      const zoom = zoomRef.current;
      if (isZoomGesture) {
        const factor = e.deltaY > 0 ? 0.97 : 1.03;
        const newScale = Math.max(0.25, Math.min(8, zoom.scale * factor));
        if (baseViewBoxRef.current) {
          const rect = container.getBoundingClientRect();
          const mx = (e.clientX - rect.left) / rect.width;
          const my = (e.clientY - rect.top) / rect.height;
          const { w, h } = baseViewBoxRef.current;
          zoom.panX += w * (1 / newScale - 1 / zoom.scale) * (0.5 - mx);
          zoom.panY += h * (1 / newScale - 1 / zoom.scale) * (0.5 - my);
        }
        zoom.scale = newScale;
      } else if (baseViewBoxRef.current) {
        const { w, h } = baseViewBoxRef.current;
        zoom.panX += (e.deltaX / container.clientWidth) * (w / zoom.scale);
        zoom.panY += (e.deltaY / container.clientHeight) * (h / zoom.scale);
      }
      applyZoom();
    };

    const handleDblClick = () => {
      zoomRef.current = { scale: 1, panX: 0, panY: 0 };
      applyZoom();
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    container.addEventListener("dblclick", handleDblClick);
    return () => {
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("dblclick", handleDblClick);
    };
  }, [applyZoom]);

  return (
    <div
      ref={svgRef}
      className="excalidraw-container"
      style={{ display: "flex", alignItems: "center", justifyContent: "center" }}
    />
  );
}

// ============================================================
// Main app — Excalidraw only
// ============================================================

const excalidrawLogo = <svg
      focusable="false"
      role="img"
      viewBox="0 0 40 40"
      fill="none"
    >
    <g fill="currentColor">
    <path
      d="M39.9 32.889a.326.326 0 0 0-.279-.056c-2.094-3.083-4.774-6-7.343-8.833l-.419-.472a.212.212 0 0 0-.056-.139.586.586 0 0 0-.167-.111l-.084-.083-.056-.056c-.084-.167-.28-.278-.475-.167-.782.39-1.507.973-2.206 1.528-.92.722-1.842 1.445-2.708 2.25a8.405 8.405 0 0 0-.977 1.028c-.14.194-.028.361.14.444-.615.611-1.23 1.223-1.843 1.861a.315.315 0 0 0-.084.223c0 .083.056.166.111.194l1.09.833v.028c1.535 1.528 4.244 3.611 7.12 5.861.418.334.865.667 1.284 1 .195.223.39.473.558.695.084.11.28.139.391.055.056.056.14.111.196.167a.398.398 0 0 0 .167.056.255.255 0 0 0 .224-.111.394.394 0 0 0 .055-.167c.029 0 .028.028.056.028a.318.318 0 0 0 .224-.084l5.082-5.528a.309.309 0 0 0 0-.444Zm-14.63-1.917a.485.485 0 0 0 .111.14c.586.5 1.2 1 1.843 1.555l-2.569-1.945-.251-.166c-.056-.028-.112-.084-.168-.111l-.195-.167.056-.056.055-.055.112-.111c.866-.861 2.346-2.306 3.1-3.028-.81.805-2.43 3.167-2.095 3.944Zm8.767 6.89-2.122-1.612a44.713 44.713 0 0 0-2.625-2.5c1.145.861 2.122 1.611 2.262 1.75 1.117.972 1.06.806 1.815 1.445l.921.666a1.06 1.06 0 0 1-.251.25Zm.558.416-.056-.028c.084-.055.168-.111.252-.194l-.196.222ZM1.089 5.75c.055.361.14.722.195 1.056.335 1.833.67 3.5 1.284 4.75l.252.944c.084.361.223.806.363.917 1.424 1.25 3.602 3.11 5.947 4.889a.295.295 0 0 0 .363 0s0 .027.028.027a.254.254 0 0 0 .196.084.318.318 0 0 0 .223-.084c2.988-3.305 5.221-6.027 6.813-8.305.112-.111.14-.278.14-.417.111-.111.195-.25.307-.333.111-.111.111-.306 0-.39l-.028-.027c0-.055-.028-.139-.084-.167-.698-.666-1.2-1.138-1.731-1.638-.922-.862-1.871-1.75-3.881-3.75l-.028-.028c-.028-.028-.056-.056-.112-.056-.558-.194-1.703-.389-3.127-.639C6.087 2.223 3.21 1.723.614.944c0 0-.168 0-.196.028l-.083.084c-.028.027-.056.055-.224.11h.056-.056c.028.167.028.278.084.473 0 .055.112.5.112.555l.782 3.556Zm15.496 3.278-.335-.334c.084.112.196.195.335.334Zm-3.546 4.666-.056.056c0-.028.028-.056.056-.056Zm-2.038-10c.168.167.866.834 1.033.973-.726-.334-2.54-1.167-3.379-1.445.838.167 1.983.334 2.346.472ZM1.424 2.306c.419.722.754 3.222 1.089 5.666-.196-.778-.335-1.555-.503-2.278-.251-1.277-.503-2.416-.838-3.416.056 0 .14 0 .252.028Zm-.168-.584c-.112 0-.223-.028-.307-.028 0-.027 0-.055-.028-.055.14 0 .223.028.335.083Zm-1.089.222c0-.027 0-.027 0 0ZM39.453 1.333c.028-.11-.558-.61-.363-.639.42-.027.42-.666 0-.666-.558.028-1.144.166-1.675.25-.977.194-1.982.389-2.96.61-2.205.473-4.383.973-6.561 1.557-.67.194-1.424.333-2.066.666-.224.111-.196.333-.084.472-.056.028-.084.028-.14.056-.195.028-.363.056-.558.083-.168.028-.252.167-.224.334 0 .027.028.083.028.11-1.173 1.556-2.485 3.195-3.909 4.945-1.396 1.611-2.876 3.306-4.356 5.056-4.719 5.5-10.052 11.75-15.943 17.25a.268.268 0 0 0 0 .389c.028.027.056.055.084.055-.084.084-.168.14-.252.222-.056.056-.084.111-.084.167a.605.605 0 0 0-.111.139c-.112.111-.112.305.028.389.111.11.307.11.39-.028.029-.028.029-.056.056-.056a.44.44 0 0 1 .615 0c.335.362.67.723.977 1.028l-.698-.583c-.112-.111-.307-.083-.39.028-.113.11-.085.305.027.389l7.427 6.194c.056.056.112.056.196.056s.14-.028.195-.084l.168-.166c.028.027.083.027.111.027.084 0 .14-.027.196-.083 10.052-10.055 18.15-17.639 27.42-24.417.083-.055.111-.166.111-.25.112 0 .196-.083.251-.194 1.704-5.194 2.039-9.806 2.15-12.083v-.028c0-.028.028-.056.028-.083.028-.056.028-.084.028-.084a1.626 1.626 0 0 0-.111-1.028ZM21.472 9.5c.446-.5.893-1.028 1.34-1.5-2.876 3.778-7.65 9.583-14.408 16.5 4.607-5.083 9.242-10.333 13.068-15ZM5.193 35.778h.084-.084Zm3.462 3.194c-.027-.028-.027-.028 0-.028v.028Zm4.16-3.583c.224-.25.448-.472.699-.722 0 0 0 .027.028.027-.252.223-.475.445-.726.695Zm1.146-1.111c.14-.14.279-.334.446-.5l.028-.028c1.648-1.694 3.351-3.389 5.082-5.111l.028-.028c.419-.333.921-.694 1.368-1.028a379.003 379.003 0 0 0-6.952 6.695ZM24.794 6.472c-.921 1.195-1.954 2.778-2.82 4.028-2.736 3.944-11.532 13.583-11.727 13.75a1976.983 1976.983 0 0 1-8.042 7.639l-.167.167c-.14-.167-.14-.417.028-.556C14.49 19.861 22.03 10.167 25.074 5.917c-.084.194-.14.36-.28.555Zm4.83 5.695c-1.116-.64-1.646-1.64-1.34-2.611l.084-.334c.028-.083.084-.194.14-.277.307-.5.754-.917 1.257-1.167.027 0 .055 0 .083-.028-.028-.056-.028-.139-.028-.222.028-.167.14-.278.335-.278.335 0 1.369.306 1.76.639.111.083.223.194.335.305.14.167.363.445.474.667.056.028.112.306.196.445.056.222.111.472.084.694-.028.028 0 .194-.028.194a2.668 2.668 0 0 1-.363 1.028c-.028.028-.028.056-.056.084l-.028.027c-.14.223-.335.417-.53.556-.643.444-1.369.583-2.095.389 0 0-.195-.084-.28-.111Zm8.154-.834a39.098 39.098 0 0 1-.893 3.167c0 .028-.028.083 0 .111-.056 0-.084.028-.14.056-2.206 1.61-4.356 3.305-6.506 5.028 1.843-1.64 3.686-3.306 5.613-4.945.558-.5.949-1.139 1.06-1.861l.28-1.667v-.055c.14-.334.67-.195.586.166Z"
      fill="currentColor"
    />
  </g>
    </svg>

  const githubIcon = <svg focusable="false" role="img" viewBox="0 0 20 20"  fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 15.833c-3.583 1.167-3.583-2.083-5-2.5m10 4.167v-2.917c0-.833.083-1.166-.417-1.666 2.334-.25 4.584-1.167 4.584-5a3.833 3.833 0 0 0-1.084-2.667 3.5 3.5 0 0 0-.083-2.667s-.917-.25-2.917 1.084a10.25 10.25 0 0 0-5.166 0C5.417 2.333 4.5 2.583 4.5 2.583a3.5 3.5 0 0 0-.083 2.667 3.833 3.833 0 0 0-1.084 2.667c0 3.833 2.25 4.75 4.584 5-.5.5-.5 1-.417 1.666V17.5" stroke-width="1.25"></path></svg>

  const twitterIcon = <svg focusable="false" role="img" viewBox="0 0 24 24"  fill="none" stroke-width="2" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><g stroke-width="1.25"><path stroke="none" d="M0 0h24v24H0z" fill="none"></path><path d="M4 4l11.733 16h4.267l-11.733 -16z"></path><path d="M4 20l6.768 -6.768m2.46 -2.46l6.772 -6.772"></path></g></svg>

  const discordIcon = <svg focusable="false" role="img" viewBox="0 0 20 20"  fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><g stroke-width="1.25"><path d="M7.5 10.833a.833.833 0 1 0 0-1.666.833.833 0 0 0 0 1.666ZM12.5 10.833a.833.833 0 1 0 0-1.666.833.833 0 0 0 0 1.666ZM6.25 6.25c2.917-.833 4.583-.833 7.5 0M5.833 13.75c2.917.833 5.417.833 8.334 0"></path><path d="M12.917 14.167c0 .833 1.25 2.5 1.666 2.5 1.25 0 2.361-1.39 2.917-2.5.556-1.39.417-4.861-1.25-9.584-1.214-.846-2.5-1.116-3.75-1.25l-.833 2.084M7.083 14.167c0 .833-1.13 2.5-1.526 2.5-1.191 0-2.249-1.39-2.778-2.5-.529-1.39-.397-4.861 1.19-9.584 1.157-.846 2.318-1.116 3.531-1.25l.833 2.084"></path></g></svg>


export interface BufferedMcpEvents {
  toolInput: any;
  inputIsFinal: boolean;
  toolResult: any;
  hostContext: any;
  listeners: Set<() => void>;
}

function applyThemeAndStyles(ctx: any) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

export function ExcalidrawAppCore({ app, bufferedEvents }: { app: App; bufferedEvents?: BufferedMcpEvents }) {
  const [toolInput, setToolInput] = useState<any>(null);
  const [inputIsFinal, setInputIsFinal] = useState(false);
  const [hasToolResult, setHasToolResult] = useState(false);
  const [surface, setSurface] = useState<"preview" | "workspace">("preview");
  const [diagramTitle, setDiagramTitle] = useState<string | null>(null);
  const [activeCheckpointId, setActiveCheckpointId] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<CheckpointSummary[]>([]);
  const [historyItems, setHistoryItems] = useState<CheckpointSummary[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [displayMode, setDisplayMode] = useState<"inline" | "fullscreen">("inline");
  const [isEditing, setIsEditing] = useState(false);
  const [elements, setElements] = useState<any[]>([]);
  const [userEdits, setUserEdits] = useState<any[] | null>(null);
  const [containerHeight, setContainerHeight] = useState<number | null>(null);
  const [containerMaxHeight, setContainerMaxHeight] = useState<number | null>(null);
  const [safeAreaInsets, setSafeAreaInsets] = useState<{ top: number; right: number; bottom: number; left: number } | null>(null);
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches);
  const [editorReady, setEditorReady] = useState(false);
  const [excalidrawApi, setExcalidrawApi] = useState<any>(null);
  const [editorSettled, setEditorSettled] = useState(false);
  const appRef = useRef<App | null>(app);
  const svgViewportRef = useRef<ViewportRect | null>(null);
  const elementsRef = useRef<any[]>([]);
  const excalidrawApiRef = useRef<any>(null);
  const checkpointIdRef = useRef<string | null>(null);
  const lastToolInputRef = useRef<any>(null);
  const lastToolInputFinalRef = useRef<boolean>(false);
  const lastToolResultRef = useRef<any>(null);
  const lastRawElementsRef = useRef<string | null>(null);

  const refreshHistory = useCallback(async () => {
    const currentApp = appRef.current;
    if (!currentApp) return;
    try {
      const res = await currentApp.callServerTool({ name: "list_checkpoints", arguments: {} });
      const text = (res.content?.[0] as any)?.text;
      if (text) {
        const list = JSON.parse(text) as CheckpointSummary[];
        setHistoryItems(list);
      }
    } catch (err) {
      fsLog(`list_checkpoints failed: ${err}`);
    }
  }, []);

  const addOrUpdateTab = useCallback((tab: CheckpointSummary) => {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tab.id);
      if (idx === -1) return [...prev, tab];
      const next = [...prev];
      next[idx] = { ...next[idx], ...tab };
      return next;
    });
  }, []);

  const switchCheckpoint = useCallback(async (targetId: string) => {
    const currentApp = appRef.current;
    if (!currentApp || targetId === checkpointIdRef.current) return;

    flushPendingEdits(currentApp);
    try {
      const res = await currentApp.callServerTool({
        name: "read_checkpoint",
        arguments: { id: targetId },
      });
      const text = (res.content?.[0] as any)?.text;
      if (!text) return;
      const saved = JSON.parse(text) as { elements?: any[]; title?: string; updatedAt?: number; updatedByUser?: boolean };
      const savedEls = saved?.elements ?? [];
      const prepared = saved?.updatedByUser ? savedEls : convertRawElements(savedEls);
      const resolvedTitle = saved?.title || `diagram-${targetId.slice(0, 6)}`;

      resetEditContext();
      checkpointIdRef.current = targetId;
      setCheckpointId(targetId);
      setActiveCheckpointId(targetId);
      setDiagramTitle(resolvedTitle);
      addOrUpdateTab({
        id: targetId,
        title: resolvedTitle,
        updatedAt: saved?.updatedAt ?? Date.now(),
        elementCount: prepared.length,
      });
      captureInitialElements(prepared);
      elementsRef.current = prepared;
      setElements(prepared);
      setUserEdits(prepared);

      if (excalidrawApiRef.current) {
        excalidrawApiRef.current.updateScene({
          elements: prepared,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        if (prepared.length > 0) {
          try { excalidrawApiRef.current.scrollToContent?.(prepared, { fitToViewport: true }); } catch {}
        }
      }
      if (prepared.length === 0) {
        setIsEditing(true);
      }
    } catch (err) {
      fsLog(`switchCheckpoint failed: ${err}`);
    }
  }, [addOrUpdateTab]);

  const createNewDiagram = useCallback(async () => {
    const currentApp = appRef.current;
    if (!currentApp) return;

    flushPendingEdits(currentApp);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 18);
    const title = `untitled-${openTabs.length + 1}`;
    const now = Date.now();
    try {
      await currentApp.callServerTool({
        name: "save_checkpoint",
        arguments: {
          id,
          data: JSON.stringify({ elements: [], title, updatedByUser: true, updatedAt: now }),
        },
      });
    } catch (err) {
      fsLog(`createNewDiagram save_checkpoint failed: ${err}`);
    }

    resetEditContext();
    checkpointIdRef.current = id;
    setCheckpointId(id);
    setActiveCheckpointId(id);
    setDiagramTitle(title);
    addOrUpdateTab({ id, title, updatedAt: now, elementCount: 0 });
    captureInitialElements([]);
    elementsRef.current = [];
    setElements([]);
    setUserEdits([]);
    setIsEditing(true);
    setHistoryOpen(false);

    if (excalidrawApiRef.current) {
      excalidrawApiRef.current.updateScene({
        elements: [],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, [openTabs.length, addOrUpdateTab]);

  const closeTab = useCallback(async (targetId: string) => {
    const isClosingActive = targetId === checkpointIdRef.current;
    if (isClosingActive) {
      flushPendingEdits(app);
    }

    const remaining = openTabs.filter((c) => c.id !== targetId);
    setOpenTabs(remaining);

    if (!isClosingActive) return;

    if (remaining.length > 0) {
      await switchCheckpoint(remaining[remaining.length - 1].id);
      return;
    }

    resetEditContext();
    checkpointIdRef.current = null;
    setCheckpointId("");
    setActiveCheckpointId(null);
    setDiagramTitle(null);
    elementsRef.current = [];
    setElements([]);
    setUserEdits([]);
    setToolInput(null);
    setIsEditing(false);
    if (excalidrawApiRef.current) {
      excalidrawApiRef.current.updateScene({
        elements: [],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, [app, openTabs, switchCheckpoint]);

  const deleteFromHistory = useCallback(async (targetId: string) => {
    const currentApp = appRef.current;
    if (!currentApp) return;

    if (targetId === checkpointIdRef.current) {
      resetEditContext();
    }
    setHistoryItems((prev) => prev.filter((c) => c.id !== targetId));
    try {
      await currentApp.callServerTool({
        name: "delete_checkpoint",
        arguments: { id: targetId },
      });
    } catch (err) {
      fsLog(`delete_checkpoint failed: ${err}`);
    }
    if (openTabs.some((t) => t.id === targetId)) {
      await closeTab(targetId);
    }
  }, [openTabs, closeTab]);

  const toggleEdit = useCallback(async () => {
    const currentApp = appRef.current;
    if (!currentApp) return;

    if (isEditing) {
      // Exiting editor: flush pending edits and sync back to SVG preview
      flushPendingEdits(currentApp);
      const edited = getLatestEditedElements();
      if (edited) {
        setElements(edited);
        setUserEdits(edited);
      }
      if (displayMode === "fullscreen") {
        try {
          const result = await currentApp.requestDisplayMode({ mode: "inline" });
          setDisplayMode(result.mode as "inline" | "fullscreen");
        } catch (err) {
          fsLog(`requestDisplayMode(inline) FAILED: ${err}`);
          setDisplayMode("inline");
        }
      }
      setIsEditing(false);
      return;
    }

    // Entering editor: use fullscreen only when the host explicitly supports it
    const availableModes = (currentApp.getHostContext() as any)?.availableDisplayModes as string[] | undefined;
    if (availableModes?.includes("fullscreen")) {
      try {
        const result = await currentApp.requestDisplayMode({ mode: "fullscreen" });
        fsLog(`requestDisplayMode(fullscreen) result: ${result.mode}`);
        setDisplayMode(result.mode as "inline" | "fullscreen");
      } catch (err) {
        fsLog(`requestDisplayMode(fullscreen) FAILED: ${err}`);
      }
    }
    setIsEditing(true);
  }, [isEditing, displayMode]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && displayMode === "fullscreen" && isEditing) {
        toggleEdit();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [displayMode, isEditing, toggleEdit]);

  // Preload ALL Excalidraw fonts on first mount (inline mode) so they're
  // cached before editor mount.
  useEffect(() => {
    Promise.all([
      document.fonts.load('20px Excalifont'),
      document.fonts.load('400 16px Assistant'),
      document.fonts.load('500 16px Assistant'),
      document.fonts.load('700 16px Assistant'),
    ]).catch(() => {});
  }, []);

  // Compute target height for editor mode (fullscreen or inline/side-pane)
  const inlineEditorHeight = containerHeight
    ? containerHeight
    : containerMaxHeight
      ? Math.min(800, containerMaxHeight)
      : null;

  useEffect(() => {
    if (displayMode === "fullscreen" && containerHeight) {
      const h = `${containerHeight}px`;
      document.documentElement.style.height = h;
      document.body.style.height = h;
    } else if (isEditing) {
      const h = inlineEditorHeight ? `${inlineEditorHeight}px` : "100vh";
      document.documentElement.style.height = h;
      document.body.style.height = h;
      if (inlineEditorHeight) {
        try { app.sendSizeChanged?.({ height: inlineEditorHeight }); } catch {}
      }
    } else {
      document.documentElement.style.height = "";
      document.body.style.height = "";
    }
  }, [app, displayMode, isEditing, containerHeight, inlineEditorHeight]);

  // Mount editor when entering edit mode
  useEffect(() => {
    if (!isEditing) {
      setEditorReady(false);
      setExcalidrawApi(null);
      excalidrawApiRef.current = null;
      setEditorSettled(false);
      return;
    }
    let cancelled = false;
    (async () => {
      await document.fonts.ready;
      if (!cancelled) {
        setTimeout(() => {
          if (!cancelled) setEditorReady(true);
        }, 150);
      }
    })();
    return () => { cancelled = true; };
  }, [isEditing]);

  // After editor mounts: refresh text dimensions, then reveal
  const mountEditor = isEditing && (inputIsFinal || hasToolResult) && editorReady;
  useEffect(() => {
    if (!mountEditor || !excalidrawApi) return;
    if (editorSettled) return; // already revealed, don't redo
    const api = excalidrawApi;

    const settle = async () => {
      try { await document.fonts.load('20px Excalifont'); } catch {}
      await document.fonts.ready;

      const sceneElements = api.getSceneElements();
      if (sceneElements?.length) {
        const { elements: fixed } = restore(
          { elements: sceneElements },
          null, null,
          { refreshDimensions: true }
        );
        api.updateScene({
          elements: fixed,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        try {
          api.scrollToContent?.(fixed, { fitToViewport: true });
        } catch {}
      }
      requestAnimationFrame(() => setEditorSettled(true));
    };

    const timer = setTimeout(settle, 150);
    return () => clearTimeout(timer);
  }, [mountEditor, excalidrawApi, editorSettled]);

  // Keep elementsRef in sync
  useEffect(() => { elementsRef.current = elements; }, [elements]);

  // Handlers for host context, tool input, and tool result
  const handleHostContext = useCallback((ctx: any) => {
    if (!ctx) return;
    applyThemeAndStyles(ctx);
    if (ctx.containerDimensions?.height) {
      setContainerHeight(ctx.containerDimensions.height);
    }
    if (ctx.containerDimensions?.maxHeight) {
      setContainerMaxHeight(ctx.containerDimensions.maxHeight);
    }
    if (ctx.safeAreaInsets) {
      setSafeAreaInsets(ctx.safeAreaInsets);
    }
    if (ctx.displayMode) {
      fsLog(`hostContextChanged: displayMode=${ctx.displayMode}`);
      if (ctx.displayMode === "inline" && displayMode === "fullscreen") {
        flushPendingEdits(app);
        const edited = getLatestEditedElements();
        if (edited) {
          setElements(edited);
          setUserEdits(edited);
        }
        setIsEditing(false);
      }
      setDisplayMode(ctx.displayMode as "inline" | "fullscreen");
    }
  }, [app, displayMode]);

  const handleToolInput = useCallback((args: any, final: boolean) => {
    const raw = args?.elements;
    if (raw) {
      const rawKey = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (final && rawKey !== lastRawElementsRef.current) {
        // New diagram tool call — reset prior edits and exit editor so draw-on playback shows
        lastRawElementsRef.current = rawKey;
        resetEditContext();
        setUserEdits(null);
        setIsEditing(false);
      } else if (!final && lastRawElementsRef.current && !rawKey.startsWith(lastRawElementsRef.current.slice(0, 24))) {
        resetEditContext();
        setUserEdits(null);
        setIsEditing(false);
      }
    }
    setInputIsFinal(final);
    setToolInput(args);
  }, []);

  const handleToolResult = useCallback(async (result: any) => {
    setHasToolResult(true);
    const sc = result?.structuredContent as {
      checkpointId?: string;
      title?: string;
      surface?: "preview" | "workspace";
      openEditor?: boolean;
    } | undefined;
    const cpId = sc?.checkpointId;
    if (!cpId) return;

    const nextSurface = sc?.surface ?? "preview";
    const resolvedTitle = sc?.title || `diagram-${cpId.slice(0, 6)}`;
    setSurface(nextSurface);
    setDiagramTitle(resolvedTitle);
    checkpointIdRef.current = cpId;
    setCheckpointId(cpId);
    setActiveCheckpointId(cpId);

    if (nextSurface === "workspace") {
      addOrUpdateTab({
        id: cpId,
        title: resolvedTitle,
        updatedAt: Date.now(),
        elementCount: 0,
      });
    }

    const hasInputElements = Boolean(lastToolInputRef.current?.elements || lastRawElementsRef.current);

    try {
      const cpResult = await app.callServerTool({
        name: "read_checkpoint",
        arguments: { id: cpId },
      });
      const text = (cpResult.content?.[0] as any)?.text;
      if (text) {
        const saved = JSON.parse(text) as { elements?: any[]; title?: string; updatedAt?: number; updatedByUser?: boolean };
        const savedEls = saved?.elements ?? [];
        const finalTitle = saved?.title || resolvedTitle;
        setDiagramTitle(finalTitle);
        if (nextSurface === "workspace") {
          addOrUpdateTab({
            id: cpId,
            title: finalTitle,
            updatedAt: saved?.updatedAt ?? Date.now(),
            elementCount: savedEls.length,
          });
        }

        if (sc?.openEditor || (nextSurface === "workspace" && !hasInputElements) || (saved?.updatedByUser && savedEls.length > 0)) {
          const prepared = saved?.updatedByUser ? savedEls : convertRawElements(savedEls);
          resetEditContext();
          captureInitialElements(prepared);
          elementsRef.current = prepared;
          setElements(prepared);
          setUserEdits(prepared);
          if (excalidrawApiRef.current) {
            excalidrawApiRef.current.updateScene({
              elements: prepared,
              captureUpdate: CaptureUpdateAction.NEVER,
            });
            if (prepared.length > 0) {
              try { excalidrawApiRef.current.scrollToContent?.(prepared, { fitToViewport: true }); } catch {}
            }
          }
          setIsEditing(Boolean(sc?.openEditor));
        }
      } else if (sc?.openEditor) {
        resetEditContext();
        captureInitialElements([]);
        elementsRef.current = [];
        setElements([]);
        setUserEdits([]);
        setIsEditing(true);
      }
    } catch (err) {
      fsLog(`read_checkpoint on result failed: ${err}`);
      if (sc?.openEditor) {
        setIsEditing(true);
      }
    }
  }, [app, addOrUpdateTab]);

  // Connect buffered pre-connect events (production) or attach handlers directly (dev mock)
  useEffect(() => {
    appRef.current = app;
    _logFn = (msg) => { try { app.sendLog({ level: "info", logger: "FS", data: msg }); } catch {} };

    const initCtx = app.getHostContext?.() as any;
    if (initCtx) handleHostContext(initCtx);

    if (bufferedEvents) {
      const syncFromBuffer = () => {
        if (bufferedEvents.hostContext) {
          handleHostContext(bufferedEvents.hostContext);
        }
        if (
          bufferedEvents.toolInput &&
          (bufferedEvents.toolInput !== lastToolInputRef.current ||
            bufferedEvents.inputIsFinal !== lastToolInputFinalRef.current)
        ) {
          lastToolInputRef.current = bufferedEvents.toolInput;
          lastToolInputFinalRef.current = bufferedEvents.inputIsFinal;
          handleToolInput(bufferedEvents.toolInput, bufferedEvents.inputIsFinal);
        }
        if (bufferedEvents.toolResult && bufferedEvents.toolResult !== lastToolResultRef.current) {
          lastToolResultRef.current = bufferedEvents.toolResult;
          handleToolResult(bufferedEvents.toolResult);
        }
      };

      bufferedEvents.listeners.add(syncFromBuffer);
      syncFromBuffer();
      return () => {
        bufferedEvents.listeners.delete(syncFromBuffer);
      };
    }

    // Dev mode fallback (mock app passed directly without ExcalidrawApp wrapper)
    app.onhostcontextchanged = (ctx: any) => handleHostContext(ctx);
    app.ontoolinputpartial = async (input) => {
      const args = (input as any)?.arguments || input;
      handleToolInput(args, false);
    };
    app.ontoolinput = async (input) => {
      const args = (input as any)?.arguments || input;
      handleToolInput(args, true);
    };
    app.ontoolresult = (result: any) => {
      handleToolResult(result);
    };
    app.onteardown = async () => ({});
    app.onerror = (err) => console.error("[Excalidraw] Error:", err);
  }, [app, bufferedEvents, handleHostContext, handleToolInput, handleToolResult]);

  // Track narrow viewport for mobile layout adjustments
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const handler = (e: MediaQueryListEvent) => setIsNarrow(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  // Bridge hostContext.safeAreaInsets → Excalidraw's native --sat/--sar/--sab/--sal.
  // Excalidraw's .FixedSideContainer reads padding-top: var(--sat) — this offsets
  // only the floating toolbar/menus, keeping the canvas full-bleed. env(safe-area-*)
  // is 0 inside cross-origin iframes on iOS, so the host MUST supply pixel values.
  useEffect(() => {
    const root = document.documentElement;
    if (displayMode === "fullscreen" && isNarrow && safeAreaInsets) {
      root.style.setProperty("--sat", `${safeAreaInsets.top}px`);
      root.style.setProperty("--sar", `${safeAreaInsets.right}px`);
      root.style.setProperty("--sab", `${safeAreaInsets.bottom}px`);
      root.style.setProperty("--sal", `${safeAreaInsets.left}px`);
    } else {
      root.style.removeProperty("--sat");
      root.style.removeProperty("--sar");
      root.style.removeProperty("--sab");
      root.style.removeProperty("--sal");
    }
  }, [displayMode, isNarrow, safeAreaInsets]);

  const handleDiagramElements = useCallback((els: any[]) => {
    elementsRef.current = els;
    setElements(els);
  }, []);

  const handleDiagramViewport = useCallback((vp: ViewportRect) => {
    svgViewportRef.current = vp;
  }, []);

  const handleLoadCheckpoint = useCallback(async (id: string) => {
    if (!appRef.current) return null;
    try {
      const result = await appRef.current.callServerTool({ name: "read_checkpoint", arguments: { id } });
      const text = (result.content[0] as any)?.text;
      if (!text) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }, []);

  const isWorkspace = surface === "workspace" && displayMode !== "fullscreen";

  const mainClassName = displayMode === "fullscreen"
    ? "main fullscreen"
    : isWorkspace
      ? (isEditing ? "main workspace editing" : "main workspace")
      : isEditing
        ? "main editing"
        : "main";

  const mainStyle = displayMode === "fullscreen" && containerHeight
    ? { height: containerHeight }
    : isWorkspace
      ? (containerHeight ? { height: containerHeight } : undefined)
      : isEditing
        ? { height: inlineEditorHeight ? `${inlineEditorHeight}px` : "100vh" }
        : undefined;

  const canvasBody = (
    <>
      {!isEditing && (
        <>
          {diagramTitle && !isWorkspace && (
            <div className="preview-badge" title={diagramTitle}>
              <ExcalidrawMiniIcon />
              <span>{diagramTitle}</span>
            </div>
          )}
          <div className="toolbar">
            <ShareButton
              onConfirm={async () => {
                await shareToExcalidraw({
                  elements,
                  appState: {},
                  files: {}
                }, app);
              }}
            />

            <button
              className="app-button"
              onClick={toggleEdit}
              title="Edit diagram"
            >
              <span>Edit</span>
              <ExpandIcon />
            </button>
          </div>
        </>
      )}
      {/* Editor: mount hidden when ready, reveal after viewport is set */}
      {mountEditor && (
        <div style={{
          width: "100%",
          height: "100%",
          visibility: editorSettled ? "visible" : "hidden",
          position: editorSettled ? undefined : "absolute",
          inset: editorSettled ? undefined : 0,
        }}>
          <Excalidraw
            excalidrawAPI={(api) => { excalidrawApiRef.current = api; setExcalidrawApi(api); fsLog(`excalidrawAPI set`); }}
            initialData={{ elements: elements as any, scrollToContent: true }}
            theme="light"
            onChange={(els) => onEditorChange(app, els)}
            renderTopRightUI={isNarrow ? undefined : () => (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <ShareButton
                  onConfirm={async () => {
                    if (excalidrawApi) {
                      const els = excalidrawApi.getSceneElements();
                      const appState = excalidrawApi.getAppState();
                      const files = excalidrawApi.getFiles();

                      await shareToExcalidraw({ elements: els, appState, files }, app);
                    }
                  }}
                />
                {displayMode !== "fullscreen" && (
                  <button
                    className="app-button"
                    onClick={toggleEdit}
                    title="Return to diagram preview"
                  >
                    <span>Done</span>
                  </button>
                )}
              </div>
            )}
          >
            <MainMenu>
              <MainMenu.Item
                onSelect={() => {
                  app.openLink({
                    url: "https://plus.excalidraw.com?utm_source=mcp_app_menu"
                  })
                }}
                style={{minWidth: 200}}
              >
                {excalidrawLogo} Excalidraw
              </MainMenu.Item>
              <MainMenu.Item
                onSelect={() => {
                  app.openLink({
                    url: "https://github.com/excalidraw/excalidraw"
                  })
                }}
                style={{minWidth: 200}}
              >
                {githubIcon} GitHub
              </MainMenu.Item>
              <MainMenu.Item
                onSelect={() => {
                  app.openLink({
                    url: "https://x.com/excalidraw"
                  })
                }}
                style={{minWidth: 200}}
              >
                {twitterIcon} Follow us
              </MainMenu.Item>
              <MainMenu.Item
                onSelect={() => {
                  app.openLink({
                    url: "https://discord.gg/UexuTaE"
                  })
                }}
                style={{minWidth: 200}}
              >
                {discordIcon} Discord chat
              </MainMenu.Item>
            </MainMenu >
          </Excalidraw>
          {isNarrow && (
            <div className="mobile-share-slot" style={{ display: "flex", gap: 6 }}>
              <ShareButton
                compact
                onConfirm={async () => {
                  if (excalidrawApi) {
                    const els = excalidrawApi.getSceneElements();
                    const appState = excalidrawApi.getAppState();
                    const files = excalidrawApi.getFiles();
                    await shareToExcalidraw({ elements: els, appState, files }, app);
                  }
                }}
              />
              {displayMode !== "fullscreen" && (
                <button
                  className="app-button"
                  onClick={toggleEdit}
                  title="Return to diagram preview"
                >
                  <span>Done</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {/* SVG: stays visible until editor is fully settled */}
      {!editorSettled && (
        <div
          style={isWorkspace ? { flex: 1, display: "flex", flexDirection: "column", minHeight: 0 } : undefined}
        >
          {isWorkspace && userEdits && userEdits.length === 0 ? (
            <div className="workspace-empty">
              <span>{activeCheckpointId ? "Blank canvas — click Edit to start drawing" : "No open diagrams — click + to create one"}</span>
              {activeCheckpointId ? (
                <button className="app-button" onClick={toggleEdit}>Edit</button>
              ) : (
                <button className="app-button" onClick={createNewDiagram}>New Diagram</button>
              )}
            </div>
          ) : (
            <DiagramView
              toolInput={toolInput}
              isFinal={inputIsFinal}
              displayMode={displayMode}
              resetKey={activeCheckpointId}
              onElements={handleDiagramElements}
              editedElements={userEdits ?? undefined}
              onViewport={handleDiagramViewport}
              loadCheckpoint={handleLoadCheckpoint}
            />
          )}
        </div>
      )}
    </>
  );

  return (
    <main className={mainClassName} style={mainStyle}>
      {isWorkspace && (
        <div className="workspace-tabs" role="tablist" aria-label="Excalidraw diagrams">
          {openTabs.map((cp) => (
            <div
              key={cp.id}
              className={`workspace-tab-wrap${cp.id === activeCheckpointId ? " active" : ""}`}
            >
              <button
                role="tab"
                aria-selected={cp.id === activeCheckpointId}
                className="workspace-tab"
                onClick={() => switchCheckpoint(cp.id)}
                title={cp.title}
              >
                <ExcalidrawMiniIcon />
                <span className="workspace-tab-title">{cp.title}</span>
              </button>
              <button
                className="workspace-tab-close"
                onClick={() => closeTab(cp.id)}
                title={`Close ${cp.title}`}
                aria-label={`Close ${cp.title}`}
              >
                ×
              </button>
            </div>
          ))}
          <button
            className="workspace-tab-new"
            onClick={createNewDiagram}
            title="New blank diagram"
            aria-label="New diagram"
          >
            +
          </button>
          <div className="workspace-tabs-spacer" />
          <div className="workspace-history-wrap">
            <button
              className="workspace-history-btn"
              onClick={() => {
                const next = !historyOpen;
                setHistoryOpen(next);
                if (next) refreshHistory();
              }}
              title="Open a diagram from previous chats"
            >
              <span>Recent ▾</span>
            </button>
            {historyOpen && (
              <div className="workspace-history-menu" role="menu">
                <div className="workspace-history-header">Saved diagrams</div>
                {historyItems.length === 0 ? (
                  <div className="workspace-history-empty">No saved diagrams</div>
                ) : (
                  historyItems.map((item) => (
                    <div key={item.id} className="workspace-history-item">
                      <button
                        className="workspace-history-open"
                        onClick={() => {
                          setHistoryOpen(false);
                          switchCheckpoint(item.id);
                        }}
                        title={item.title}
                      >
                        <ExcalidrawMiniIcon />
                        <span className="workspace-tab-title">{item.title}</span>
                      </button>
                      <button
                        className="workspace-history-del"
                        onClick={() => deleteFromHistory(item.id)}
                        title={`Delete ${item.title}`}
                        aria-label={`Delete ${item.title}`}
                      >
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {isWorkspace ? (
        <div className="workspace-body">{canvasBody}</div>
      ) : (
        canvasBody
      )}
    </main>
  );
}

export function ExcalidrawApp() {
  const bufferedRef = useRef<BufferedMcpEvents>({
    toolInput: null,
    inputIsFinal: false,
    toolResult: null,
    hostContext: null,
    listeners: new Set(),
  });

  const { app, error } = useApp({
    appInfo: { name: "Excalidraw", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      const notify = () => {
        bufferedRef.current.listeners.forEach((fn) => fn());
      };

      createdApp.onhostcontextchanged = (ctx: any) => {
        applyThemeAndStyles(ctx);
        bufferedRef.current.hostContext = {
          ...(bufferedRef.current.hostContext ?? {}),
          ...ctx,
        };
        notify();
      };

      createdApp.ontoolinputpartial = async (input) => {
        bufferedRef.current.toolInput = (input as any)?.arguments || input;
        bufferedRef.current.inputIsFinal = false;
        notify();
      };

      createdApp.ontoolinput = async (input) => {
        bufferedRef.current.toolInput = (input as any)?.arguments || input;
        bufferedRef.current.inputIsFinal = true;
        notify();
      };

      createdApp.ontoolresult = (result: any) => {
        bufferedRef.current.toolResult = result;
        notify();
      };

      createdApp.onteardown = async () => ({});
      createdApp.onerror = (err) => console.error("[Excalidraw] Error:", err);
    },
  });

  useEffect(() => {
    if (!app) return;
    applyThemeAndStyles(app.getHostContext());
  }, [app]);

  if (error) return <div className="error">ERROR: {error.message}</div>;
  if (!app) return <div className="loading">Connecting...</div>;
  return <ExcalidrawAppCore app={app} bufferedEvents={bufferedRef.current} />;
}
