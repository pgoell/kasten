import { Annotation, type ChangeSpec, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { setWatched } from "@/lib/panes/video/video";

/**
 * Marks the transaction that puts the vault's own text in. Saving it back would
 * stamp a new date, which reloads the note, which saves again.
 */
export const fromVault = Annotation.define<boolean>();

type Change = { from: number; to: number; insert?: string };
type Span = { from: number; to: number; at: number; insertTo: number };

/** Each split scans the rest again, so a note rewritten whole stops splitting here. */
const SPLITS = 8;

/**
 * The changes from `held` to `wanted`, each as small as it can be, so the cursor and undo keep their place.
 * An insertion or deletion that fits at several places goes at a line start: a frontmatter block put in
 * at offset 1 of a line starting `-` splits the undo of an edit to that line (#2098), and a table deleted
 * above one with the same head would leave it its start, and scroll place (#2341, #2342).
 */
function smallestChange(held: string, wanted: string): ChangeSpec | null {
  const out: Change[] = [];
  spans(held, wanted, 0, 0, out);
  return out.length === 0 ? null : out.length === 1 ? (out[0] as Change) : out;
}

/** Adds to `out` the changes from held[floor..] to wanted[at..], what comes before both being equal. */
function spans(held: string, wanted: string, floor: number, at: number, out: Change[]): void {
  let from = floor;
  while (from < held.length && at < wanted.length && held[from] === wanted[at]) {
    from += 1;
    at += 1;
  }
  // The tail stops at `from`, so it cannot match text the head already took.
  let to = held.length;
  let insertTo = wanted.length;
  while (to > from && insertTo > at && held[to - 1] === wanted[insertTo - 1]) {
    to -= 1;
    insertTo -= 1;
  }
  if (from === to && at === insertTo) return;
  const shift = at - from;
  const insert = wanted.slice(at, insertTo);
  if (from === to || at === insertTo) {
    out.push(slid(held, wanted, { from, to, insert }, shift, floor));
    return;
  }
  if (out.length >= SPLITS) out.push({ from, to, insert });
  else split(held, wanted, floor, { from, to, at, insertTo }, out);
}

/** A replacing span split where whole lines go out or in above it, or one line is edited in place. */
function split(held: string, wanted: string, floor: number, span: Span, out: Change[]): void {
  const { from, to, at, insertTo } = span;
  const shift = at - from;
  // `lastIndexOf` reads a start of -1 as 0, which would put the line past `from`.
  const line = from === 0 ? 0 : Math.max(floor, held.lastIndexOf("\n", from - 1) + 1);
  // One line holding the other's whole text, with the same line under it, is that line edited,
  // whatever matches further down; with another line under it, it is a deleted or new line.
  const oldEnd = line + lineLength(held, line);
  const newEnd = line + shift + lineLength(wanted, line + shift);
  const shorter = Math.min(oldEnd - line, newEnd - line - shift);
  const under = (text: string, end: number) =>
    text.slice(end, end + 1 + lineLength(text, end + 1) + 1);
  const edited =
    shorter > 0 && from - line >= shorter && under(held, oldEnd) === under(wanted, newEnd);
  if (edited && oldEnd <= to && newEnd <= insertTo) {
    out.push({ from, to: oldEnd, insert: wanted.slice(at, newEnd) });
    spans(held, wanted, oldEnd, newEnd, out);
    return;
  }
  // The differing line found again further down one side: the whole lines above it there go apart.
  const [cut, cutShares] = again(held, line, to, wanted, line + shift);
  const [put, putShares] = again(wanted, line + shift, insertTo, held, line);
  if (cut > line && (put === line + shift || cutShares >= putShares)) {
    out.push(slid(held, wanted, { from: line, to: cut }, shift, floor));
    spans(held, wanted, cut, line + shift, out);
    return;
  }
  if (put > line + shift) {
    const lines = wanted.slice(line + shift, put);
    out.push(slid(held, wanted, { from: line, to: line, insert: lines }, shift, floor));
    spans(held, wanted, line, put, out);
    return;
  }
  out.push({ from, to, insert: wanted.slice(at, insertTo) });
}

/** The length of the line starting at `start`, without its line break. */
function lineLength(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return (end < 0 ? text.length : end) - start;
}

/** A pure insertion or deletion moved to the first line start it can slide left to, not past `floor`. */
function slid(held: string, wanted: string, change: Change, shift: number, floor: number): Change {
  const { from, to, insert = "" } = change;
  const line = lineStart(held, from === to ? insert : held.slice(from, to), from, floor);
  if (line < 0) return change;
  if (from !== to) return { from: line, to: line + to - from };
  return { from: line, to: line, insert: wanted.slice(line + shift, line + shift + insert.length) };
}

/**
 * The first line start in text[start..end] whose line shares the most with other's line at `at`, and
 * how much, or `start` where none shares more than text's line at `start`.
 */
function again(
  text: string,
  start: number,
  end: number,
  other: string,
  at: number,
): [number, number] {
  const stop = other.indexOf("\n", at);
  const reach = (stop < 0 ? other.length : stop + 1) - at;
  const shared = (p: number) => {
    let n = 0;
    while (n < reach && p + n < text.length && text[p + n] === other[at + n]) n += 1;
    return n;
  };
  let best = start;
  let most = shared(start);
  for (let p = text.indexOf("\n", start) + 1; p > 0 && p <= end; p = text.indexOf("\n", p) + 1) {
    const n = shared(p);
    if (n > most) [best, most] = [p, n];
  }
  return [best, most];
}

/** The first line start that `text`, put in or taken out at `at`, can slide left to, not past `floor`, or -1. */
function lineStart(held: string, text: string, at: number, floor: number): number {
  let line = at === 0 || held[at - 1] === "\n" ? at : -1;
  // Each step left trades the text's last character for the one before it.
  for (
    let p = at;
    p > floor && held[p - 1] === text[text.length - 1 - ((at - p) % text.length)];
    p -= 1
  ) {
    if (p === 1 || held[p - 2] === "\n") line = p - 1;
  }
  return line;
}

/**
 * Puts the vault's text in, replacing only the differing span so the cursor and
 * undo keep their place. A `false` from `allowed` leaves the note as it is.
 */
export function takeVaultText(
  view: EditorView,
  text: string,
  allowed?: (text: string) => boolean,
): void {
  const changes = smallestChange(view.state.doc.toString(), text);
  // Asked even when nothing changes: the autosave needs the answer.
  if (allowed?.(text) === false) return;
  // Nothing left after the trim is the text already on screen, as on mount.
  if (changes === null) return;

  view.dispatch({
    changes,
    // Off the undo stack and the save path: an undo here would send old text to the vault.
    annotations: [fromVault.of(true), Transaction.addToHistory.of(false)],
  });
}

/** Writes a video position into the frontmatter of the note in the buffer. */
export function writeWatched(view: EditorView, mark: { id: string; seconds: number }): void {
  const held = view.state.doc.toString();
  const changes = smallestChange(held, setWatched(held, mark.id, mark.seconds));
  if (changes === null) return;

  view.dispatch({
    changes,
    // Nobody typed this, so `u` must not undo it.
    annotations: Transaction.addToHistory.of(false),
  });
}
