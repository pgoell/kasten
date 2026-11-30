import { useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useState,
} from "react";
import {
  type BookBeside,
  ChangedOnDisk,
  type Mention,
  saveNote,
  saveWatching,
  updateNote,
} from "@/lib/core/api";
import { readAfresh } from "@/lib/core/read-retry";
import { bookType } from "@/lib/notes/links/note-path";
import { noteBase } from "@/lib/notes/note-base";
import { readField, setField } from "@/lib/notes/text/note-frontmatter";
import type { Place } from "@/lib/panes/book/foliate-view";
import { setWatched } from "@/lib/panes/video/video";
import { useHeldRetry } from "@/lib/saving/held-retry";
import { heldText } from "@/lib/saving/held-text";
import { linkMention, mentionLinkText } from "@/lib/saving/mention-link";
import { useBookmark } from "@/lib/saving/use-bookmark";
import { useNoteWrites } from "@/lib/saving/use-note-writes";
import { addHighlight, type Passage } from "@/lib/takes/highlight";
import { escapedParagraphs } from "@/lib/takes/html-take";
import { newId } from "@/lib/todo/todo";

export type GuardedWrites = ReturnType<typeof useGuardedWrites>;

/**
 * `text` with the reader's place, `progress:` when the view has an honest number, `read_at:`, and
 * the book's `author:` when the note has none, so a hand-set author stays. `GET /agent/reading` reads them.
 */
export function placed(text: string, place: Place): string {
  let next = setField(setField(text, "reading", place.cfi), "read_at", localTime(new Date()));
  if (place.progress !== null) next = setField(next, "progress", place.progress.toFixed(2));
  if (place.author !== undefined && !readField(text, "author")) {
    // Quoted: a colon or a leading quote in a name would break the YAML.
    next = setField(next, "author", JSON.stringify(place.author));
  }
  return next;
}

/** `moment` as ISO 8601 in the browser's zone, with its offset. */
function localTime(moment: Date): string {
  const offset = -moment.getTimezoneOffset();
  const local = new Date(moment.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${local}${offset < 0 ? "-" : "+"}${pad(offset / 60)}:${pad(offset % 60)}`;
}

type FocusedWriting = {
  path: string | undefined;
  isWriting: (note: string) => boolean;
  /** Whether the focused note holds typed text not yet sent. */
  unsaved?: boolean;
};

function restoreRefusal(note: string, focused: FocusedWriting): string | undefined {
  if (heldText(note) !== undefined) return "That note holds text not yet saved";
  if (focused.path === note) return "That note is open to type in";
  // The editor's flush on focus-out is one of these.
  if (focused.isWriting(note)) return "That note is still being saved";
  return undefined;
}

/**
 * Writes into a note nobody is typing in: reader and video positions, highlights, links, restores.
 * They share one queue, so none races another into the same file; the writes on page hide go
 * around it, since a page about to freeze cannot wait its turn, and their base refuses a lost race.
 */
export function useGuardedWrites({
  focusedNote,
  panePath,
  setNotice,
}: {
  focusedNote: RefObject<FocusedWriting>;
  panePath: string | undefined;
  setNotice: Dispatch<SetStateAction<string | undefined>>;
}) {
  const queryClient = useQueryClient();
  /**
   * The video position waiting for a note, and which note wants it. A new object per report.
   * The editor applies it to its buffer, not the vault's copy, so an unsaved paragraph survives.
   * No wait first: the autosave already sets how often the disk hears of it.
   * ponytail: lost when no pane holds the note; use `writePosition` if that costs positions.
   */
  const [mark, setMark] = useState<{ note: string; id: string; seconds: number }>();
  // Whole-note writers queue here so bookmarks never race highlights. The editor's save stays
  // out: holding it behind another writer would cost more than the race.
  const write = useNoteWrites();
  // Held text of notes nobody is typing in goes again once the signal returns. The focused note's
  // autosave sends its own, and a note gone from the listing is not written back into being.
  const skipRetry = useCallback(
    (note: string) => {
      const focused = focusedNote.current;
      if (focused.path === note || focused.isWriting(note)) return true;
      return !queryClient.getQueryData<string[]>(["files"])?.includes(note);
    },
    [focusedNote, queryClient],
  );
  useHeldRetry(write, skipRetry);

  /**
   * Writes a position into a note nobody types in. `apply` sets the field: `reading:` for the
   * reader, one `watching:` entry for the player. Answers false when refused, and never throws.
   * The read happens inside, so a caller's older text cannot undo the write.
   */
  const writePosition = useCallback(
    (note: string, apply: (text: string) => string): Promise<boolean> =>
      write(note, async () => {
        // Skip a note being typed into or saved: refusals there cost tries, and typing wins.
        // Read off the ref: a timer that fired must see what is true now.
        const focused = focusedNote.current;
        if (focused.path === note || focused.isWriting(note)) return false;

        // Not in the listing, or the listing has not arrived: refuse rather than write blind.
        if (!queryClient.getQueryData<string[]>(["files"])?.includes(note)) return false;

        const written = await updateNote(note, (text) => {
          // Asked again: the read took a round trip, and a save can start in between.
          const now = focusedNote.current;
          return now.path === note || now.isWriting(note) ? null : apply(text);
        }).then(
          (landed) => landed,
          // Gone, or refused over its base three times.
          () => null,
        );
        if (written === null) return false;

        // setQueryData, not invalidation: the PUT answers with the note as it landed.
        queryClient.setQueryData(["note", note], written.content);
        return true;
      }),
    [queryClient, write, focusedNote],
  );

  const bookmarked = useCallback(
    (note: string, text: string, place: Place) => {
      // Rides the position write, not the upload: a refused write is retried on the next page,
      // and a file dropped in from the shell is read without an upload.
      // Type from the reader's cache, falling back to `Book` when it is empty.
      const beside = queryClient.getQueryData<BookBeside>(["book", note]);
      // Only over `Note` or nothing: a type set by hand is the reader's to keep.
      const held = readField(text, "type");
      const typed =
        held === undefined || held === "Note"
          ? setField(text, "type", beside === undefined ? "Book" : bookType(beside.path))
          : text;
      return placed(typed, place);
    },
    [queryClient],
  );

  // Memoized, so `flush` keeps one identity: the pane commands hold it.
  const writeBookmark = useCallback(
    (note: string, place: Place) => writePosition(note, (text) => bookmarked(note, text, place)),
    [writePosition, bookmarked],
  );

  /**
   * The bookmark as the page is hidden: one keepalive PUT over the text this page last held, so a
   * note changed since is refused. With no text held, the ordinary read and write.
   */
  const leaveBookmark = useCallback(
    async (note: string, place: Place): Promise<boolean> => {
      const focused = focusedNote.current;
      if (focused.path === note || focused.isWriting(note)) return false;
      const text = queryClient.getQueryData<string>(["note", note]);
      if (text === undefined) return writeBookmark(note, place);
      try {
        const written = await saveNote(note, bookmarked(note, text, place), true, noteBase(text));
        queryClient.setQueryData(["note", note], written.content);
        return true;
      } catch (error) {
        // Refused over a newer text, the note gone, or the request died with the page.
        if (error instanceof Error) return false;
        throw error;
      }
    },
    [focusedNote, queryClient, writeBookmark, bookmarked],
  );
  const { moved, flush, cancel } = useBookmark(writeBookmark, leaveBookmark);

  /**
   * Keeps a video's position: the focused note takes it in its buffer, others are written direct.
   * Nothing is lost either way.
   */
  const keepPosition = useCallback(
    (note: string, id: string, seconds: number) => {
      if (note === "") return;
      if (focusedNote.current.path === note) return setMark({ note, id, seconds });
      // A closed pane hands its note the focus while this waits in the queue, which refuses it (#2200).
      void writePosition(note, (text) => setWatched(text, id, seconds)).then((written) => {
        // Landed: an older mark would put its second back when the note's editor mounts again.
        if (written) setMark((held) => (held?.note === note ? undefined : held));
        else if (focusedNote.current.path === note) setMark({ note, id, seconds });
      });
    },
    [writePosition, focusedNote],
  );

  /**
   * Keeps a playing video's position as the page goes: one keepalive PUT naming the text this page last read,
   * so a note changed since is refused. Unsaved typed text wins (#2202).
   */
  const leavePosition = useCallback(
    (note: string, id: string, seconds: number) => {
      const focused = focusedNote.current;
      if (note === "" || focused.isWriting(note) || (focused.path === note && focused.unsaved))
        return;
      const text = queryClient.getQueryData<string>(["note", note]);
      if (text === undefined) return;
      if (setWatched(text, id, seconds) === text) return;
      void saveWatching(note, id, seconds, noteBase(text)).then(
        (written) => {
          // The page stayed: as `keepPosition` on landing, so no older mark puts its second back.
          queryClient.setQueryData(["note", note], written.content);
          setMark((held) => (held?.note === note ? undefined : held));
        },
        // Refused over a newer text, or the request died with the page: nobody is left to tell.
        (error: unknown) => {
          if (!(error instanceof ChangedOnDisk || error instanceof TypeError)) throw error;
        },
      );
    },
    [queryClient, focusedNote],
  );

  /**
   * Writes a passage the reader took into the note beside the book. Unlike a bookmark, it ignores
   * focus and dirty state: a highlight is a press, so it is written regardless.
   */
  const takeHighlight = useCallback(
    (note: string, passage: Passage): Promise<string | null> =>
      write(note, async () => {
        // The press clears the notice.
        setNotice(undefined);
        // The pane already shows `No book at ...`; this is the key's own sentence.
        if (!queryClient.getQueryData<string[]>(["files"])?.includes(note)) {
          setNotice("That note has left the vault");
          return null;
        }

        // Minted outside the change, so a retry writes the same id.
        const id = newId("hl-");
        // Escaped like a page's text, so a chapter named `## Dump` cannot become a heading.
        const escaped: Passage = {
          ...passage,
          text: escapedParagraphs(passage.text).join("\n"),
          chapter: escapedParagraphs(passage.chapter).join(" "),
        };
        // Whether the read reached the change, which tells the two failures apart.
        let read = false;
        const written = await updateNote(note, (text) => {
          read = true;
          return addHighlight(text, escaped, id);
        }).then(
          (landed) => landed,
          () => null,
        );
        if (written === null) {
          setNotice(read ? "The highlight was not written" : "The note could not be read");
          return null;
        }

        void readAfresh(queryClient, ["note", note]);
        return id;
      }),
    [queryClient, write, setNotice],
  );

  /**
   * Turns an unlinked mention of `target` into a `[[link]]`. Answers null once it landed,
   * else the reason. Takes the bookmark's guards, since the press came from the panel.
   * Unsaved text in the note refuses it too.
   */
  const linkMentionOf = useCallback(
    (target: string, mention: Mention): Promise<string | null> =>
      write(mention.path, async () => {
        const note = mention.path;
        const busy = (): string | null => {
          if (heldText(note) !== undefined) return "That note holds text not yet saved";
          const focused = focusedNote.current;
          if (focused.path === note) return "That note is open to type in";
          if (focused.isWriting(note)) return "That note is still being saved";
          return null;
        };
        const before = busy();
        if (before !== null) return before;

        const paths = queryClient.getQueryData<string[]>(["files"]) ?? [];
        const linkText = mentionLinkText(mention, target, paths);
        // The reason: `updateNote` answers null for any cause, so the sentence is kept here.
        let why = "The link was not written";
        const written = await updateNote(note, (text) => {
          // Asked again: the read took a round trip.
          const now = busy();
          if (now !== null) {
            why = now;
            return null;
          }
          const next = linkMention(text, mention, linkText);
          if (next === null) why = "That line has changed since it was listed";
          return next;
        }).then(
          (landed) => landed,
          // A 500, the network, or refused over its base three times.
          () => null,
        );
        if (written === null) return why;

        queryClient.setQueryData(["note", note], written.content);
        // The row leaves the unlinked group and the line joins the links.
        void readAfresh(queryClient, ["mentions"]);
        void readAfresh(queryClient, ["search"]);
        return null;
      }),
    [queryClient, write, focusedNote],
  );

  /**
   * Writes an older `text` of `note` back, answering null once it landed, else the reason.
   * One `saveNote` on `against`. `updateNote`'s retry would land old text over an unseen write.
   */
  const restoreOf = useCallback(
    (note: string, text: string, against: string, from: string): Promise<string | null> =>
      write(note, async () => {
        // Asked inside the queue, so after any write of the note queued ahead.
        const refused = restoreRefusal(note, focusedNote.current);
        if (refused !== undefined) return refused;

        let written: Awaited<ReturnType<typeof saveNote>>;
        try {
          written = await saveNote(note, text, false, noteBase(against), from);
        } catch (error) {
          if (!(error instanceof ChangedOnDisk)) return "The change was not restored";
          void readAfresh(queryClient, ["note", note]);
          return "The note changed since this diff was drawn";
        }

        queryClient.setQueryData(["note", note], written.content);
        // The restore is a jj change of its own, to go at the top of the list.
        void readAfresh(queryClient, ["note", note, "history"]);
        return null;
      }),
    [queryClient, write, focusedNote],
  );

  // Focus means typing may start: drop the pending wait, but keep the position.
  useEffect(() => {
    if (panePath !== undefined) cancel(panePath);
  }, [panePath, cancel]);

  return {
    write,
    mark,
    moved,
    flush,
    keepPosition,
    leavePosition,
    takeHighlight,
    linkMentionOf,
    restoreOf,
  };
}
