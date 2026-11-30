import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useState } from "react";
import { createNote, NoteExists, updateNote } from "@/lib/core/api";
import { readAfresh } from "@/lib/core/read-retry";
import {
  dayNote,
  type LineAt,
  landedAt,
  lineAbove,
  removeLine,
  replaceLine,
  restoreLine,
} from "@/lib/log/log-edit";
import { LOG_HEADING } from "@/lib/log/log-lines";
import { appendUnder } from "@/lib/notes/text/note-section";
import { heldText } from "@/lib/saving/held-text";
import type { GuardedWrites } from "@/lib/saving/use-guarded-writes";

export type LogActions = ReturnType<typeof useLogActions>;

/** The line the last delete took out, and where the one undo puts it back. */
interface Removed {
  day: string;
  at: LineAt;
  above: string | null;
}

/** What stops a write to `path` now, or null: text held for it, its focus, or a save in the air. */
function busyOf(
  focusedNote: RefObject<{ path: string | undefined; isWriting: (note: string) => boolean }>,
  path: string,
): string | null {
  if (heldText(path) !== undefined) return `${path} holds text not yet saved`;
  const focused = focusedNote.current;
  if (focused.path === path) return `${path} is open to type in`;
  if (focused.isWriting(path)) return `${path} is still being saved`;
  return null;
}

/** Makes the note from `body` where `listed` lacks it, else changes it; answers the landed text, which goes in its query. */
async function landWrite(
  queryClient: QueryClient,
  path: string,
  guarded: (text: string) => string | null,
  body: string | undefined,
  listed: string[] | undefined,
): Promise<string | null> {
  if (body !== undefined && !(listed ?? []).includes(path)) {
    const made = guarded(body);
    if (made === null) return null;
    try {
      const note = await createNote(path, made);
      queryClient.setQueryData(["note", path], note.content);
      return note.content;
    } catch (error) {
      if (!(error instanceof NoteExists)) throw error;
    }
  }
  const written = await updateNote(path, guarded);
  if (written === null) return null;
  queryClient.setQueryData(["note", path], written.content);
  return written.content;
}

/**
 * Every write the log pane makes into a day's note. The guards run at the press, inside the queued write,
 * and inside the update's change, since a write can wait behind a save.
 */
export function useLogActions({
  data,
  write,
  focusedNote,
  setNotice,
}: {
  data: string[] | undefined;
  write: GuardedWrites["write"];
  focusedNote: RefObject<{ path: string | undefined; isWriting: (note: string) => boolean }>;
  setNotice: Dispatch<SetStateAction<string | undefined>>;
}) {
  const queryClient = useQueryClient();
  const [removed, setRemoved] = useState<Removed>();

  /**
   * One change to a note, or the note made from `body` when the listing lacks it.
   * A note made meanwhile (`NoteExists`) is changed instead, as the drink write does. Answers the landed text, or null.
   */
  const logWrite = useCallback(
    async (
      path: string,
      change: (text: string) => string | { why: string },
      body?: string,
    ): Promise<string | null> => {
      setNotice(undefined);
      const before = busyOf(focusedNote, path);
      if (before !== null) {
        setNotice(`Nothing logged: ${before}`);
        return null;
      }

      let why = "";
      const guarded = (text: string): string | null => {
        const now = busyOf(focusedNote, path);
        if (now !== null) {
          why = now;
          return null;
        }
        const next = change(text);
        if (typeof next !== "string") {
          why = next.why;
          return null;
        }
        return next;
      };

      let landed: string | null;
      try {
        landed = await write(path, () => landWrite(queryClient, path, guarded, body, data));
      } catch (error) {
        // A 500, the network, or refused over its base three times.
        setNotice(
          `Nothing logged: ${error instanceof Error ? error.message : "the vault refused the write"}`,
        );
        return null;
      }
      if (landed === null) {
        setNotice(`Nothing logged: ${why}`);
        return null;
      }

      void readAfresh(queryClient, ["log"]);
      void readAfresh(queryClient, ["files"]);
      return landed;
    },
    [data, write, focusedNote, setNotice, queryClient],
  );

  const addLine = useCallback(
    async (day: string, line: string): Promise<boolean> => {
      const { path, body } = dayNote(day);
      return (await logWrite(path, (text) => appendUnder(text, LOG_HEADING, line), body)) !== null;
    },
    [logWrite],
  );

  const editLine = useCallback(
    async (day: string, at: LineAt, next: string): Promise<boolean> =>
      (await logWrite(dayNote(day).path, (text) => replaceLine(text, at, next))) !== null,
    [logWrite],
  );

  const deleteLine = useCallback(
    async (day: string, at: LineAt): Promise<boolean> => {
      // Read from the text the removal is made to, which is the one that lands.
      let above: string | null = null;
      let sent = "";
      const landed = await logWrite(dayNote(day).path, (text) => {
        above = lineAbove(text, at);
        const next = removeLine(text, at);
        if (typeof next === "string") sent = next;
        return next;
      });
      if (landed === null) return false;
      setRemoved({ day, at: landedAt(sent, landed, at), above });
      return true;
    },
    [logWrite],
  );

  const undoDelete = useCallback(async (): Promise<boolean> => {
    if (removed === undefined) return false;
    const { day, at, above } = removed;
    const done =
      (await logWrite(dayNote(day).path, (text) => restoreLine(text, at, above))) !== null;
    // Kept on a refusal, so the undo can be asked again once the note allows it.
    if (done) setRemoved(undefined);
    return done;
  }, [removed, logWrite]);

  return { addLine, editLine, deleteLine, undoDelete, canUndo: removed !== undefined };
}
