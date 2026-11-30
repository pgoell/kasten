import { type RefObject, useEffect, useRef, useState } from "react";
import { isChord } from "@/lib/ui/keys/key-bindings";
import { heldModifier } from "@/lib/ui/keys/leader-keys";

// A browser refusing a request rejects with a TypeError and changes nothing,
// so the pane stays as it was.
function refused(error: unknown) {
  if (!(error instanceof TypeError)) throw error;
}

type Held = Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;
/** How long an exit may take to land before the keys held for it go to the pane after all. */
const EXIT_LIMIT_MS = 1000;
/** How long the command run after an exit may take to move the focus, as a picker's effect does. */
const SETTLE_MS = 300;

/** Where a caret key puts the caret of a one-line field, or null for any other key. */
function caretAfter(key: string, field: HTMLInputElement): number | null {
  const from = field.selectionStart ?? 0;
  if (key === "ArrowLeft") return Math.max(from - 1, 0);
  if (key === "ArrowRight") return Math.min((field.selectionEnd ?? from) + 1, field.value.length);
  if (key === "Home") return 0;
  if (key === "End") return field.value.length;
  return null;
}

/**
 * One held key typed into whatever has the focus now. A made-up key event has no default action,
 * so text, Backspace, Delete and a field's caret keys are done by hand when nothing took the key.
 * Tab and Shift selections are not: they are lost.
 */
function typeAgain(key: Held) {
  const at = document.activeElement ?? document.body;
  const event = new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true });
  if (!at.dispatchEvent(event) || isChord(key)) return;
  if (at instanceof HTMLInputElement && !key.shiftKey) {
    const caret = caretAfter(key.key, at);
    if (caret !== null) return at.setSelectionRange(caret, caret);
  }
  const editable =
    at instanceof HTMLInputElement ||
    at instanceof HTMLTextAreaElement ||
    (at instanceof HTMLElement && at.isContentEditable);
  if (!editable) return;
  if ([...key.key].length === 1) document.execCommand("insertText", false, key.key);
  else if (key.key === "Backspace") document.execCommand("delete");
  else if (key.key === "Delete") document.execCommand("forwardDelete");
}

/**
 * Keys typed while an exit is landing, held and then typed, in order, into what the command run
 * after it focuses (#2175). Chords and modifiers pass: they are the browser's or the next key's.
 */
function keyHold(pane: RefObject<HTMLElement | null>) {
  let held: Held[] | null = null;
  let stopWait = () => {};

  function release() {
    stopWait();
    const keys = held ?? [];
    held = null;
    for (const key of keys) typeAgain(key);
  }

  return {
    release,
    /** Holds keys from now; if `release` or `settle` has not come within the limit, `giveUp` runs and the keys go. */
    start(giveUp: () => void) {
      held = [];
      const timer = setTimeout(() => {
        giveUp();
        release();
      }, EXIT_LIMIT_MS);
      stopWait = () => clearTimeout(timer);
    },
    /** The command has run: release once the focus leaves the pane, or after a short wait if it stays. */
    settle() {
      stopWait();
      if (held === null) return;
      if (!pane.current?.contains(document.activeElement)) return release();
      // Out of the focus event: a picker focuses its field from an effect, where React would set
      // a controlled field's value back after each typed key.
      const moved = (event: FocusEvent) => {
        if (!pane.current?.contains(event.target as Node)) setTimeout(release);
      };
      document.addEventListener("focusin", moved);
      const timer = setTimeout(release, SETTLE_MS);
      stopWait = () => {
        document.removeEventListener("focusin", moved);
        clearTimeout(timer);
      };
    },
    /** For a capturing keydown listener, so a held key reaches no handler wherever the focus sits. */
    take(event: KeyboardEvent) {
      if (held === null || heldModifier(event.key) || isChord(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const { key, code, shiftKey, ctrlKey, altKey, metaKey } = event;
      held.push({ key, code, shiftKey, ctrlKey, altKey, metaKey });
    },
  };
}

/**
 * Full screen for one box in a pane. The box must sit inside the pane, so keys
 * pressed in it bubble up to the pane's handler.
 */
export function useFullScreen(
  box: RefObject<HTMLElement | null>,
  pane: RefObject<HTMLElement | null>,
) {
  /** Whether the box is the document's full-screen element. */
  const [full, setFull] = useState(false);
  // Safari on an iPhone has no full screen for a box, only for its video, so the
  // caller draws no button there.
  const canFull = document.fullscreenEnabled === true;
  /** What runs once the exit `exitThen` asked for has landed. */
  const afterExit = useRef<(() => void) | null>(null);
  const [hold] = useState(() => keyHold(pane));

  // Followed, not set by the toggle: Esc leaves full screen with no key event.
  // Focus returns to the pane only if this box was full and focus stayed in it.
  useEffect(() => {
    let was = false;
    function follow() {
      const now = box.current !== null && document.fullscreenElement === box.current;
      const focused = document.activeElement;
      const stayed =
        focused === null || focused === document.body || box.current?.contains(focused);
      if (now) box.current?.focus();
      else if (was && stayed) pane.current?.focus();
      was = now;
      setFull(now);
      const after = afterExit.current;
      afterExit.current = null;
      if (now || after === null) return;
      after();
      hold.settle();
    }
    document.addEventListener("fullscreenchange", follow);
    document.addEventListener("keydown", hold.take, true);
    return () => {
      document.removeEventListener("fullscreenchange", follow);
      document.removeEventListener("keydown", hold.take, true);
      hold.release();
    };
  }, [box, pane, hold]);

  /**
   * Into full screen, or out of it. Call it straight from the click or the key,
   * since a request made later has lost the user's gesture and is refused.
   */
  function toggleFull() {
    const element = box.current;
    if (element === null || !canFull) return;
    const asked =
      document.fullscreenElement === element
        ? document.exitFullscreen()
        : element.requestFullscreen();
    asked.catch(refused);
  }

  /**
   * Out of full screen, then `after`, run once the change has landed and handed
   * the focus back: the page outside the box takes no focus before it (#2160).
   * Keys typed until then are held for what `after` focuses. An exit that never
   * lands drops `after`, which would run blind, and gives the keys to the pane.
   */
  function exitThen(after: () => void) {
    afterExit.current = after;
    hold.start(() => {
      afterExit.current = null;
    });
    document.exitFullscreen().catch((error: unknown) => {
      refused(error);
      afterExit.current = null;
      after();
      hold.settle();
    });
  }

  /** The focus back where the keys are read: the box while it is full screen, else the pane. */
  function refocus() {
    const element = box.current;
    if (element !== null && document.fullscreenElement === element) element.focus();
    else pane.current?.focus();
  }

  return { full, canFull, toggleFull, exitThen, refocus };
}
