import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect } from "react";
import { LOG_NOTE, MODEL_USE_FOLDER } from "@/lib/core/layout";
import { reloadLogConfig } from "@/lib/log/log-card";
import type { useAutosave } from "@/lib/notes/note/use-autosave";
import { dailyDate, weeklyWeek, yearlyYear } from "@/lib/notes/text/periodic";
import { pageWritten } from "@/lib/panes/html/page-written";
import { forgetEchoes, pressEcho, pressRunning } from "@/lib/todo/todo-turns";
import { parseVaultEvent, type VaultEvent } from "@/lib/vault/events/vault-events";

type Autosave = ReturnType<typeof useAutosave>;
type FocusedNote = { path: string | undefined } & Pick<
  Autosave,
  "reconcile" | "isWriting" | "isConflicted"
>;

/** Every note in a listing, sorted and joined, so two answers compare with `!==`. */
function listingOf(paths: string[] | undefined): string | undefined {
  return paths?.slice().sort().join("\n");
}

/** The daily notes in a listing, sorted and joined for `!==`. Undefined without a listing. */
function dailySet(paths: string[] | undefined): string | undefined {
  return paths
    ?.filter((path) => dailyDate(path) !== null)
    .sort()
    .join("\n");
}

/** Per client, the queries waiting for a read that is out to land, so each asks once more however many events came. */
const askAfterRead = new WeakMap<QueryClient, Set<string>>();

/**
 * Runs `ask` once no read of `queryKey` is out: one sent before a write lacks it (#2273, #2386).
 * `exact`, so a note's history read neither arms nor holds the note's own ask (#2398).
 */
function askAgain(queryClient: QueryClient, queryKey: string[], ask: () => void, exact = false) {
  const waiting = askAfterRead.get(queryClient) ?? new Set<string>();
  askAfterRead.set(queryClient, waiting);
  const id = queryKey.join("\u0000");
  if (waiting.has(id)) return;
  waiting.add(id);
  const unsubscribe = queryClient.getQueryCache().subscribe(() => {
    if (queryClient.isFetching({ queryKey, exact }) > 0) return;
    unsubscribe();
    waiting.delete(id);
    ask();
  });
}

/**
 * Marks a list stale and asks for it again. A read already out joins the ask (cancelRefetch off)
 * and may predate the write, so the list is asked once more when it lands (#2386).
 */
function reread(queryClient: QueryClient, list: string): void {
  if (queryClient.isFetching({ queryKey: [list] }) > 0) {
    askAgain(queryClient, [list], () => reread(queryClient, list));
  }
  queryClient.invalidateQueries({ queryKey: [list] }, { cancelRefetch: false });
}

/**
 * Ask for the todos, unless a press runs. Its end asks once its last write lands, and an answer
 * before that draws a still pending press back: a note it made brings index writes no press wrote (#1998).
 */
function refreshTodos(queryClient: QueryClient, fresh = false): void {
  if (pressRunning()) return;
  // A read already out joins this ask and may predate the write, so ask again when it lands (#2273).
  if (!fresh && queryClient.isFetching({ queryKey: ["todos"] }) > 0)
    askAgain(queryClient, ["todos"], () => refreshTodos(queryClient));
  queryClient.invalidateQueries({ queryKey: ["todos"] }, { cancelRefetch: fresh });
}

/** Reads a note again, unless it is the focused one and its pane refuses: a refusal means unsaved edits. Says whether it asked. */
function rereadNote(
  queryClient: QueryClient,
  note: string,
  focused: FocusedNote,
  onDeclined: () => void,
): boolean {
  const { path, reconcile, isConflicted } = focused;
  // reconcile also says yes for a conflicted note (#269), whose diff needs a fresh read.
  const conflicted = note === path && isConflicted();
  if (note !== path || reconcile()) {
    queryClient.invalidateQueries({ queryKey: ["note", note] }, { cancelRefetch: false });
    if (conflicted) onDeclined();
    return true;
  }
  onDeclined();
  return false;
}

/**
 * A written note read again. A read already out joins the ask and may predate the write, so the note
 * is asked once more when it lands, through the pane focused then: typing in between refuses it (#2398).
 */
function rereadWritten(
  queryClient: QueryClient,
  note: string,
  focus: () => FocusedNote,
  onDeclined: () => void,
): void {
  const key = ["note", note];
  const out = queryClient.isFetching({ queryKey: key, exact: true }) > 0;
  if (rereadNote(queryClient, note, focus(), onDeclined) && out) {
    askAgain(queryClient, key, () => rereadWritten(queryClient, note, focus, onDeclined), true);
  }
}

/** Every note the cache holds, each asked again as a write to it would be: one written while no stream ran sent no event (#2121). */
function rereadNotes(queryClient: QueryClient, focused: FocusedNote, onDeclined: () => void): void {
  const notes = new Set<string>();
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["note"] })) {
    const note = query.queryKey[1];
    if (typeof note === "string") notes.add(note);
  }
  for (const note of notes) rereadNote(queryClient, note, focused, onDeclined);
}

/** A note written: its query, the todos and the graph. */
function refreshWritten(
  queryClient: QueryClient,
  event: VaultEvent,
  focus: () => FocusedNote,
  onDeclined: () => void,
): void {
  rereadWritten(queryClient, event.path, focus, onDeclined);
  // Todos reach the pane without a reload.
  refreshTodos(queryClient);
  // Any write can move a link, so the graph asks again; background graphs just go stale.
  reread(queryClient, "graph");
}

/** The caches keyed on a written or removed note's path, so other autosaves walk nothing. */
function refreshByPath(queryClient: QueryClient, path: string): void {
  // The log's totals come from daily notes, its kinds and goals from log.md.
  if (dailyDate(path) !== null || path === LOG_NOTE) {
    reread(queryClient, "log");
  }
  // Review notes carry tags and projects other notes change. Yearly and weekly are skipped.
  if (yearlyYear(path) === null && weeklyWeek(path) === null) {
    reread(queryClient, "written-notes");
  }
  // The collector writes monthly notes from outside kasten; only the watcher sees them change.
  if (path.startsWith(`${MODEL_USE_FOLDER}/`)) {
    reread(queryClient, "model-use");
  }
}

/** log.md changed: its readers that the steps above do not reach. */
function refreshLogNote(queryClient: QueryClient, change: VaultEvent["change"]): void {
  // A removal refetches no note, so log.md readers keep stale text. A write reaches it above.
  if (change === "removed") {
    queryClient.invalidateQueries({ queryKey: ["note", LOG_NOTE] }, { cancelRefetch: false });
  }
  // The palette and cards read log.md through their own store, not the note query.
  if (change === "written" || change === "removed") reloadLogConfig();
}

/** One event off the stream: the caches it makes stale, in the order they are asked again. */
function onVaultEvent(
  queryClient: QueryClient,
  event: VaultEvent,
  focus: () => FocusedNote,
  onDeclined: () => void,
): void {
  // A write to the todo store touches no note: only the todos are stale (#2191).
  if (event.change === "todos") {
    if (!pressEcho()) refreshTodos(queryClient);
    return;
  }
  // A rewritten html page goes to the panes showing it only: no note cache holds it.
  if (event.change === "page") {
    pageWritten(event.path);
    return;
  }

  // A note on screen may hold text the vault moved past, so its query refetches. The focused
  // pane is asked first: a refusal means it holds unsaved edits a reload would wipe.
  if (event.change === "written") {
    refreshWritten(queryClient, event, focus, onDeclined);
  } else {
    // A moved folder or deleted note changes no todo line, but can change its project.
    refreshTodos(queryClient);
  }

  // The early return skips writes to notes the tree already draws, standing in for the
  // missing `added` kind. Its listing can be stale; dropping it refetches per autosave.

  // Only a `listing` changes images (a paste, a dropped file, a folder move, a book).
  // Keyed on the kind, so an autosaving vault does not walk twice per save.
  if (event.change === "listing") {
    reread(queryClient, "images");
    reread(queryClient, "html");
    reread(queryClient, "assets");
  }

  // Any write can add a tag, even one the early return skips. One rg pass is the price.
  reread(queryClient, "tags");
  // A book's row is read off its note, and a page turn writes it; only an open library refetches.
  reread(queryClient, "library");

  if (event.change === "written" || event.change === "removed") {
    refreshByPath(queryClient, event.path);
  }
  const paths = queryClient.getQueryData<string[]>(["files"]);
  if (event.path === LOG_NOTE) refreshLogNote(queryClient, event.change);

  if (event.change === "written" && paths?.includes(event.path)) return;
  reread(queryClient, "files");
}

/** Keeps the caches the route reads in step with the vault, over the page's event stream. */
export function useVaultEvents(focusedNote: RefObject<FocusedNote>, onDeclined: () => void): void {
  const queryClient = useQueryClient();
  // Opened by hand: a StreamingResponse has no schema for openapi-fetch. One stream per page.
  useEffect(() => {
    const stream = new EventSource("/api/events");
    // A daily-folder move sends a `listing` without a path, so the answer must say the
    // log is stale. Read the cache, not the refetch, which may join a walk older than the move.
    let dailies = dailySet(queryClient.getQueryData<string[]>(["files"]));
    // The overview counts notes by day; the listing shows a made, removed or moved note first.
    let listed = listingOf(queryClient.getQueryData<string[]>(["files"]));
    const unsubscribe = queryClient.getQueryCache().subscribe((cacheEvent) => {
      if (cacheEvent.type !== "updated" || cacheEvent.action.type !== "success") return;
      if (cacheEvent.query.queryKey[0] !== "files") return;
      const answer = cacheEvent.query.state.data as string[] | undefined;
      const next = dailySet(answer);
      if (dailies !== undefined && next !== dailies) {
        reread(queryClient, "log");
      }
      dailies = next;
      const nowListed = listingOf(answer);
      if (listed !== undefined && nowListed !== listed) {
        reread(queryClient, "written");
        reread(queryClient, "written-notes");
      }
      listed = nowListed;
    });
    // Every open, the first included: a reconnect can miss writes the backend never replays.
    // At mount the files and log reads join the query's first fetch (cancelRefetch off).
    stream.onopen = () => {
      queryClient.invalidateQueries({ queryKey: ["files"] }, { cancelRefetch: false });
      queryClient.invalidateQueries({ queryKey: ["log"] }, { cancelRefetch: false });
      // A fresh read, not one joined: a fetch begun before the open may predate a write no watcher saw (#2118).
      forgetEchoes();
      refreshTodos(queryClient, true);
      rereadNotes(queryClient, focusedNote.current, onDeclined);
      reloadLogConfig();
    };
    stream.onmessage = (message) => {
      const event = parseVaultEvent(message.data);
      if (event !== null) onVaultEvent(queryClient, event, () => focusedNote.current, onDeclined);
    };
    return () => {
      stream.close();
      unsubscribe();
    };
  }, [queryClient, focusedNote, onDeclined]);
}
