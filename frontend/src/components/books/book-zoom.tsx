import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** The steps of a page's zoom in percent, 100 being the page fitted to the pane: a pdf, or a pre-paginated epub. */
export const PAGE_ZOOMS = [50, 75, 100, 125, 150, 200, 300];
/** The steps of a flowing book's text size in percent, 100 being the app's reading size. */
export const TEXT_ZOOMS = [70, 80, 90, 100, 110, 125, 150, 175, 200];

/** The steps for the file a reader holds: a pdf's are the page's, an epub's its text's. */
export function zoomsFor(path: string | undefined): readonly number[] {
  return path?.endsWith(".pdf") ? PAGE_ZOOMS : TEXT_ZOOMS;
}

/** The browser key, versioned. Shape: {"<vault path>": 150}; a file at 100 has no entry. */
export const ZOOM_KEY = "kasten.zoom.1";
/** The ends any kept zoom is held to, the widest of the two lists. */
const LEAST = 50;
const MOST = 300;

/**
 * Per browser, not in the note: a phone and a laptop want different zooms for one book,
 * and a write to the note would be a vault change for every step.
 */
function readZooms(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ZOOM_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch (error) {
    if (error instanceof DOMException || error instanceof SyntaxError) return {};
    throw error;
  }
}

/** The zoom this browser keeps for `path`, or 100 when it keeps none it can use. */
export function keptZoom(path: string): number {
  const value = readZooms()[path];
  if (typeof value !== "number" || !Number.isFinite(value)) return 100;
  return Math.min(MOST, Math.max(LEAST, Math.round(value)));
}

/** Keep `zoom` for `path`. Storage that refuses the write leaves the zoom for this open alone. */
export function keepZoom(path: string, zoom: number): void {
  const zooms = readZooms();
  if (zoom === 100) delete zooms[path];
  else zooms[path] = zoom;
  try {
    localStorage.setItem(ZOOM_KEY, JSON.stringify(zooms));
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

/**
 * One file's zoom, kept in this browser as it changes and read again when the file does. `zoomKey`
 * steps it for a zoom key, answering whether the key was one, and keeps one identity for the pane's life.
 */
export function useZoom(
  path: string,
  steps: readonly number[],
): { zoom: number; zoomTo: (next: number) => void; zoomKey: (key: string) => boolean } {
  const [held, setHeld] = useState({ path, zoom: keptZoom(path) });
  // A new file in the same pane opens at its own zoom, read during render so no frame shows the old one.
  const current = held.path === path ? held : { path, zoom: keptZoom(path) };
  if (current !== held) setHeld(current);
  const zoomTo = (next: number) => {
    keepZoom(path, next);
    setHeld({ path, zoom: next });
  };

  const latest = useRef({ zoom: current.zoom, zoomTo, steps });
  useLayoutEffect(() => {
    latest.current = { zoom: current.zoom, zoomTo, steps };
  });
  const zoomKey = useCallback((key: string) => {
    const { zoom, zoomTo, steps } = latest.current;
    const step = zoomStep(key, zoom, steps);
    if (step === null) return false;
    if (step !== undefined) zoomTo(step);
    return true;
  }, []);

  return { zoom: current.zoom, zoomTo, zoomKey };
}

/**
 * The zoom a zoom key moves to, undefined at the end it is already at, or null for any other key.
 * `=` is the `+` key without shift, so the key that zooms in on a US layout is taken either way.
 */
export function zoomStep(key: string, zoom: number, steps: readonly number[]) {
  if (key === "+" || key === "=") return higherOf(zoom, steps);
  if (key === "-") return lowerOf(zoom, steps);
  if (key === "0") return zoom === 100 ? undefined : 100;
  return null;
}

/** The next step up or down from `zoom`, which may sit between two steps after a pinch. */
const higherOf = (zoom: number, steps: readonly number[]) => steps.find((step) => step > zoom);
const lowerOf = (zoom: number, steps: readonly number[]) =>
  steps.filter((step) => step < zoom).at(-1);

// A square on a touch screen, so the glyph has a 44 px target to sit in, centred.
const BUTTON =
  "inline-flex shrink-0 items-center justify-center px-1 text-[13px] text-k-link hover:text-k-accent focus-visible:text-k-accent active:text-k-accent disabled:text-k-muted pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** Minus, the zoom and plus, for a pane's header. A click on the zoom puts it back to 100. */
export function ZoomControl({
  zoom,
  steps,
  onZoom,
}: {
  zoom: number;
  steps: readonly number[];
  onZoom: (next: number) => void;
}) {
  const lower = lowerOf(zoom, steps);
  const higher = higherOf(zoom, steps);
  return (
    <span className="flex shrink-0 items-center gap-1" data-zoom>
      <button
        type="button"
        aria-label="Zoom out"
        disabled={lower === undefined}
        onClick={() => lower !== undefined && onZoom(lower)}
        className={BUTTON}
      >
        −
      </button>
      <button
        type="button"
        aria-label="Zoom back to 100%"
        title="Back to 100%"
        disabled={zoom === 100}
        onClick={() => onZoom(100)}
        className={`${BUTTON} min-w-[3.5ch] tabular-nums`}
      >
        <span aria-live="polite">{`${zoom}%`}</span>
      </button>
      <button
        type="button"
        aria-label="Zoom in"
        disabled={higher === undefined}
        onClick={() => higher !== undefined && onZoom(higher)}
        className={BUTTON}
      >
        +
      </button>
    </span>
  );
}
