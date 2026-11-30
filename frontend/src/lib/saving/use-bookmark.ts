import { useCallback, useEffect, useRef } from "react";
import type { Place } from "@/lib/panes/book/foliate-view";

/** Sixty seconds. A bookmark does not need five-second precision. */
const WAIT_MS = 60_000;

type Write = (note: string, place: Place) => Promise<boolean>;

/**
 * When a reading position is written, not what is written. `write` answers whether the vault took
 * the position, and false leaves it for the next chance. Neither writer may throw, or a position is lost.
 * `leave` writes as the page is hidden, which a phone may freeze before a read and a write go out.
 * Keyed by note path, so two readers on one note share a timer.
 */
export function useBookmark(
  write: Write,
  leave: Write = write,
): {
  /** The reader in `note` turned to `place`. Arms the wait unless one is running already. */
  moved: (note: string, place: Place) => void;
  /** Write what `note` is waiting on now, if anything is, settling once that write ends. */
  flush: (note: string) => Promise<void>;
  /** Drop the wait on `note`, keeping where the reader got to. */
  cancel: (note: string) => void;
} {
  /** Where each reader got to, with nothing having written it. */
  const pending = useRef(new Map<string, Place>());
  /** One timer per note, armed by the first `moved` since the last write. */
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  /** The cfi of the last position this session put on disk, per note. */
  const sent = useRef(new Map<string, string>());
  /** The notes with a write out, which is the one at a time rule. */
  const writing = useRef(new Map<string, Promise<void>>());

  const send = useCallback(
    (note: string, writer: Write = write) => {
      const place = pending.current.get(note);
      // Nothing new to say, or the note is already being written. Added before any await, so two
      // calls in one tick cannot both pass.
      if (place === undefined || place.cfi === sent.current.get(note)) return;
      if (writing.current.has(note)) return writing.current.get(note);

      const out = writer(note, place).then(
        (took) => {
          writing.current.delete(note);
          if (!took) return;
          sent.current.set(note, place.cfi);
          // Only where nothing newer arrived while this was out.
          if (pending.current.get(note) === place) pending.current.delete(note);
        },
        // A two-arm `then`: a `write` that throws would gate its note for the page's life.
        () => {
          writing.current.delete(note);
        },
      );
      writing.current.set(note, out);
      return out;
    },
    [write],
  );

  const clear = useCallback((note: string) => {
    const timer = timers.current.get(note);
    if (timer !== undefined) clearTimeout(timer);
    timers.current.delete(note);
  }, []);

  // A wait, not a quiet period: a scrolled book relocates every few seconds, so a reader who
  // never paused for a minute would never be written.
  const moved = useCallback(
    (note: string, place: Place) => {
      pending.current.set(note, place);
      if (timers.current.has(note)) return;
      timers.current.set(
        note,
        setTimeout(() => {
          timers.current.delete(note);
          send(note);
        }, WAIT_MS),
      );
    },
    [send],
  );

  const flush = useCallback(
    (note: string) => {
      // Leave the timer standing: clearing one this call cannot replace strands that turn for good.
      // Sending again on landing would write at request speed while turns keep landing.
      const out = writing.current.get(note);
      if (out !== undefined) return out;
      clear(note);
      // ponytail: a flush the guards refuse is terminal, the timer and pane gone. Reopening the
      // book is the way out; a retry needs somewhere to live that outlives the pane.
      return send(note) ?? Promise.resolve();
    },
    [clear, send],
  );

  // A phone sent to the background fires no `pagehide`, and a frozen page runs no timer.
  useEffect(() => {
    const hide = () => {
      for (const note of [...pending.current.keys()]) {
        // The write out lands, or its timer stands for the next turn: a second write would race it.
        if (writing.current.has(note)) continue;
        clear(note);
        void send(note, leave);
      }
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") hide();
    };
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [clear, send, leave]);

  // On the way out, no flush: the pane's own close flushes, and the hide above covers the tab.
  useEffect(() => {
    const live = timers.current;
    return () => {
      for (const timer of live.values()) clearTimeout(timer);
      live.clear();
    };
  }, []);

  return { moved, flush, cancel: clear };
}
