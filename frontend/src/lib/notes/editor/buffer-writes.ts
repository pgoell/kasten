import { Annotation, type ChangeSpec, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { setWatched } from "@/lib/panes/video/video";

/**
 * Marks the transaction that puts the vault's own text in. Saving it back would
 * stamp a new date, which reloads the note, which saves again.
 */
export const fromVault = Annotation.define<boolean>();

type Change = { from: number; to: number; insert?: string };
type Run = { i0: number; i1: number; j0: number; j1: number };

/** Lines times lines past which a stretch between two anchor lines goes as one change, not aligned. */
const CELLS = 100_000;

/**
 * The changes from `held` to `wanted`, small enough that the cursor and undo keep their place. They are
 * checked to land `wanted` exactly; where they do not, one change spans the first difference to the last.
 */
export function smallestChange(held: string, wanted: string, align = aligned): ChangeSpec | null {
  const changes = align(held, wanted);
  if (changes.length === 0) return null;
  if (!lands(held, changes, wanted)) return oneChange(held, wanted);
  return changes.length === 1 ? (changes[0] as Change) : changes;
}

/**
 * The changes from `held` to `wanted` over whole lines, aligned for the fewest characters changed: a line
 * changed in place stays one, and lines that go out or in go as one change at a line start (#2098, #2341).
 */
export function aligned(held: string, wanted: string): Change[] {
  const { from, to, at, insertTo } = trimmed(held, wanted, 0, held.length, 0, wanted.length);
  if (from === to && at === insertTo) return [];
  if (from === to || at === insertTo) return [slid(held, wanted, { from, to, at, insertTo }, 0)];
  // `lastIndexOf` reads a start of -1 as 0, which would put the line past `from`.
  const start = from === 0 ? 0 : held.lastIndexOf("\n", from - 1) + 1;
  const stop = held.indexOf("\n", to - 1) + 1 || held.length;
  const a = linesOf(held, start, stop);
  const b = linesOf(wanted, start, stop - to + insertTo);
  const out: Change[] = [];
  for (const { i0, i1, j0, j1 } of runs(a.lines, b.lines)) {
    add(
      out,
      held,
      wanted,
      trimmed(held, wanted, a.at[i0] ?? 0, a.at[i1] ?? 0, b.at[j0] ?? 0, b.at[j1] ?? 0),
    );
  }
  return out;
}

/** Adds `span` to `out`, slid to a line start where it is pure. */
function add(out: Change[], held: string, wanted: string, span: Span): void {
  const last = out.at(-1);
  const pure = span.from === span.to || span.at === span.insertTo;
  const change = pure ? slid(held, wanted, span, last?.to ?? 0) : asChange(span, wanted);
  // Two insertions at one place go as one, so their order cannot swap.
  if (last && change.from === change.to && change.from === last.to) {
    last.insert = (last.insert ?? "") + (change.insert ?? "");
  } else out.push(change);
}

type Span = { from: number; to: number; at: number; insertTo: number };

/** held[hs..he) against wanted[ws..we) with the shared head and tail taken off. */
function trimmed(
  held: string,
  wanted: string,
  hs: number,
  he: number,
  ws: number,
  we: number,
): Span {
  let [from, at] = [hs, ws];
  while (from < he && at < we && held[from] === wanted[at]) [from, at] = [from + 1, at + 1];
  // The tail stops at the head, so it cannot match text the head already took.
  let [to, insertTo] = [he, we];
  while (to > from && insertTo > at && held[to - 1] === wanted[insertTo - 1]) {
    [to, insertTo] = [to - 1, insertTo - 1];
  }
  return { from, to, at, insertTo };
}

function asChange(span: Span, wanted: string): Change {
  return { from: span.from, to: span.to, insert: wanted.slice(span.at, span.insertTo) };
}

/** text[start..stop) cut into lines that keep their line break, and where each starts. */
function linesOf(text: string, start: number, stop: number): { lines: string[]; at: number[] } {
  const lines: string[] = [];
  const at = [start];
  for (let p = start; p < stop; ) {
    const end = Math.min(stop, text.indexOf("\n", p) + 1 || stop);
    lines.push(text.slice(p, end));
    at.push(end);
    p = end;
  }
  return { lines, at };
}

/** The stretches where `a` and `b` differ; past CELLS, cut at lines found once on each side first. */
function runs(a: string[], b: string[]): Run[] {
  if ((a.length + 1) * (b.length + 1) <= CELLS) return between(a, b, 0, a.length, 0, b.length);
  const out: Run[] = [];
  let [i, j] = [0, 0];
  const ends: [number, number][] = [...anchors(a, b), [a.length, b.length]];
  for (const [ai, bj] of ends) {
    out.push(...between(a, b, i, ai, j, bj));
    [i, j] = [ai + 1, bj + 1];
  }
  return out;
}

/** Line pairs equal and found once on each side, the longest list of them in order on both. */
function anchors(a: string[], b: string[]): [number, number][] {
  const seen = new Map<string, [number, number]>();
  for (const [i, line] of a.entries()) seen.set(line, seen.has(line) ? [-1, -1] : [i, -2]);
  b.forEach((line, j) => {
    const pair = seen.get(line);
    if (pair && pair[0] >= 0) pair[1] = pair[1] === -2 ? j : -1;
  });
  const pairs = [...seen.values()].filter(([i, j]) => i >= 0 && j >= 0).sort((x, y) => x[0] - y[0]);
  const tails: number[] = [];
  const before: number[] = [];
  pairs.forEach(([, j], k) => {
    let [lo, hi] = [0, tails.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((pairs[tails[mid] as number] as [number, number])[1] < j) lo = mid + 1;
      else hi = mid;
    }
    before[k] = lo > 0 ? (tails[lo - 1] as number) : -1;
    tails[lo] = k;
  });
  const out: [number, number][] = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = before[k] as number)
    out.push(pairs[k] as [number, number]);
  return out.reverse();
}

/** The runs of a[i0..i1) against b[j0..j1), by the alignment that changes the fewest characters. */
function between(a: string[], b: string[], i0: number, i1: number, j0: number, j1: number): Run[] {
  const [rows, cols] = [i1 - i0 + 1, j1 - j0 + 1];
  if (rows === 1 && cols === 1) return [];
  if (rows === 1 || cols === 1 || rows * cols > CELLS) return [{ i0, i1, j0, j1 }];
  // cost[r * cols + c] is the cheapest way from a[i0 + r..] to b[j0 + c..].
  const cost = new Float64Array(rows * cols);
  const step = (r: number, c: number) =>
    steps(a[i0 + r] ?? "", b[j0 + c] ?? "", r < rows - 1, c < cols - 1);
  for (let r = rows - 1; r >= 0; r--) {
    for (let c = cols - 1; c >= 0; c--) {
      if (r === rows - 1 && c === cols - 1) continue;
      const [pair, out, put] = step(r, c);
      cost[r * cols + c] = Math.min(
        pair + (cost[(r + 1) * cols + c + 1] ?? 0),
        out + (cost[(r + 1) * cols + c] ?? 0),
        put + (cost[r * cols + c + 1] ?? 0),
      );
    }
  }
  return walk(rows, cols, (r, c) => {
    const [pair, out] = step(r, c);
    const here = cost[r * cols + c];
    if (pair + (cost[(r + 1) * cols + c + 1] ?? 0) === here)
      return a[i0 + r] === b[j0 + c] ? "same" : "pair";
    return out + (cost[(r + 1) * cols + c] ?? 0) === here ? "out" : "in";
  }).map((run) => ({ ...run, i0: i0 + run.i0, i1: i0 + run.i1, j0: j0 + run.j0, j1: j0 + run.j1 }));
}

/** What pairing `x` with `y`, taking `x` out and putting `y` in cost; Infinity where a side has no line. */
function steps(x: string, y: string, hasX: boolean, hasY: boolean): [number, number, number] {
  const out = hasX ? x.length : Number.POSITIVE_INFINITY;
  const put = hasY ? y.length : Number.POSITIVE_INFINITY;
  if (!hasX || !hasY) return [Number.POSITIVE_INFINITY, out, put];
  const { from, to, at, insertTo } = trimmed(x, y, 0, x.length, 0, y.length);
  return [to - from + insertTo - at, out, put];
}

/** The runs along the cheapest path, each step read by `pick`. */
function walk(rows: number, cols: number, pick: (r: number, c: number) => string): Run[] {
  const out: Run[] = [];
  let [r, c] = [0, 0];
  while (r < rows - 1 || c < cols - 1) {
    const move = pick(r, c);
    if (move === "same") {
      [r, c] = [r + 1, c + 1];
      continue;
    }
    const [nr, nc] = move === "pair" ? [r + 1, c + 1] : move === "out" ? [r + 1, c] : [r, c + 1];
    const last = out.at(-1);
    if (last && goesOn(last, move, r, c)) Object.assign(last, { i1: nr, j1: nc });
    else out.push({ i0: r, i1: nr, j0: c, j1: nc });
    [r, c] = [nr, nc];
  }
  return out;
}

/** Lines that go out in a row are one run, as are lines that come in; a line changed in place is one. */
function goesOn(last: Run, move: string, r: number, c: number): boolean {
  if (last.i1 !== r || last.j1 !== c) return false;
  return move === "out" ? last.j0 === last.j1 : move === "in" && last.i0 === last.i1;
}

/** Whether `changes`, in order and apart, turn `held` into `wanted`. */
function lands(held: string, changes: Change[], wanted: string): boolean {
  let [text, end] = ["", 0];
  for (const { from, to, insert = "" } of changes) {
    if (from < end || to < from || to > held.length) return false;
    text += held.slice(end, from) + insert;
    end = to;
  }
  return text + held.slice(end) === wanted;
}

/** One change from the first difference to the last, a pure one at a line start. */
function oneChange(held: string, wanted: string): Change {
  const span = trimmed(held, wanted, 0, held.length, 0, wanted.length);
  const pure = span.from === span.to || span.at === span.insertTo;
  return pure ? slid(held, wanted, span, 0) : asChange(span, wanted);
}

/** A pure insertion or deletion moved to the first line start it can slide left to, not past `floor`. */
function slid(held: string, wanted: string, span: Span, floor: number): Change {
  const { from, to, at, insertTo } = span;
  const insert = wanted.slice(at, insertTo);
  const line = lineStart(held, from === to ? insert : held.slice(from, to), from, floor);
  if (line < 0) return { from, to, insert };
  if (from !== to) return { from: line, to: line + to - from };
  const shift = at - from;
  return { from: line, to: line, insert: wanted.slice(line + shift, line + shift + insert.length) };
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
 * Puts the vault's text in, changing only the lines that differ so the cursor and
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
