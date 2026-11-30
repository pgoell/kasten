import { type ChangeDesc, type EditorState, MapMode } from "@codemirror/state";
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { type Align, alignsOf, isRow } from "@/lib/notes/editor/table";
import { isBlockRevealed, isLineRevealed, type Walk } from "@/lib/notes/live/live-preview-hidden";
import { pictureElement } from "@/lib/notes/live/live-preview-images";
import { INLINE } from "@/lib/notes/live/live-preview-inline";
import { rowSpans, type Span } from "@/lib/notes/live/live-preview-table-cells";
import { isCodeToken, isDashes, isNumericColumn } from "@/lib/notes/live/table-kinds";
import { notePath } from "@/lib/todo/todo-commands";
import { repeats } from "@/lib/ui/input/presses";

/** A drawn table: its observer, the note's saved places, and where it starts once laid out (null before). */
interface Watch {
  observer: ResizeObserver;
  places: Map<number, number>;
  at: number | null;
  drawn: Set<Watch>;
}

/**
 * The scroll place of each table, kept per editor and note by where the table starts.
 * A rebuilt widget would otherwise scroll back to the start each time the cursor enters the table.
 */
const scrolled = new WeakMap<EditorView, Map<string, Map<number, number>>>();
/** The tables each editor has on the page, whose starts move with an edit as the saved places do. */
const drawnIn = new WeakMap<EditorView, Set<Watch>>();
/** Kept so `destroy` can let the observer go and save the scroll. */
const watching = new WeakMap<HTMLElement, Watch>();

function placesOf(view: EditorView, path: string): Map<number, number> {
  const notes = scrolled.get(view) ?? new Map<string, Map<number, number>>();
  scrolled.set(view, notes);
  const places = notes.get(path) ?? new Map<number, number>();
  notes.set(path, places);
  return places;
}

/**
 * Where a table's start lands, or null for a table whose first character was deleted with nothing
 * written in its place, so its place cannot pass to the table after it (#2338). One rewritten from
 * exactly its start, as the line-up adds a leading pipe, keeps it; one inside a wider rewrite goes,
 * so a whole note replaced passes no place from one table to another.
 */
function startAfter(changes: ChangeDesc, at: number): number | null {
  const kept = changes.mapPos(at, 1, MapMode.TrackAfter);
  if (kept !== null) return kept;
  let written = false;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (fromA === at && toA > at && toB > fromB) written = true;
  });
  return written ? changes.mapPos(at, -1) : null;
}

/** Moves saved places and drawn starts through `changes`, dropping the tables `startAfter` drops. */
function follow(changes: ChangeDesc, places: Map<number, number>, drawn: Iterable<Watch>): void {
  const map = (at: number) => startAfter(changes, at);
  const moved = [...places].map(([at, left]) => [map(at), left] as const);
  places.clear();
  for (const [at, left] of moved) if (at !== null) places.set(at, left);
  // Null again, so a deleted table saves nothing and one kept on the page reads its start afresh.
  for (const watch of drawn) {
    if (watch.places === places && watch.at !== null) watch.at = map(watch.at);
  }
}

/**
 * Moves the note's saved places and drawn tables with each edit, as a widget keeps its first start (#2334).
 * Another note's places are left alone: the edit says nothing about its offsets.
 */
export const tablePlaces = ViewPlugin.define((view) => ({
  update(update: ViewUpdate) {
    const path = update.state.facet(notePath) ?? "";
    if (!update.docChanged || path !== (update.startState.facet(notePath) ?? "")) return;
    follow(update.changes, placesOf(view, path), drawnIn.get(view) ?? []);
  },
}));

/** The text a cell shows, or null for a cell that holds a picture, which is never a number or code. */
function textOf(spans: Span[]): string | null {
  if (spans.some((span) => span.image)) return null;
  return spans.map((span) => span.text).join("");
}

/**
 * Keeps the edge shadows and the sticky first column true to the scroller.
 * Read off the scroll and the box, so resizes and scrolls land on the same numbers.
 */
function watchTable(view: EditorView, block: HTMLElement, scroller: HTMLElement): void {
  const watch: Watch = {
    observer: new ResizeObserver(() => {
      // The start is read once on the page, as a widget mapped through edits keeps the start it was built at.
      if (watch.at === null) {
        watch.at = view.posAtDOM(block);
        const restore = watch.places.get(watch.at);
        if (restore !== undefined) scroller.scrollLeft = restore;
      }
      measure();
    }),
    places: placesOf(view, view.state.facet(notePath) ?? ""),
    at: null,
    drawn: drawnIn.get(view) ?? new Set<Watch>(),
  };
  const measure = (): void => {
    const { scrollLeft, scrollWidth, clientWidth } = scroller;
    block.toggleAttribute("data-shadow-left", scrollLeft > 0);
    block.toggleAttribute("data-shadow-right", scrollLeft + clientWidth < scrollWidth - 1);
    // A first column wider than half the box would leave the scroll nothing to
    // show, so it scrolls with the rest rather than sticking.
    const first = scroller.querySelector<HTMLElement>("tr > :first-child");
    const width = first?.offsetWidth ?? 0;
    const wide = width * 2 > clientWidth;
    block.toggleAttribute("data-first-wide", wide);
    block.style.setProperty("--k-table-first", wide ? "0px" : `${width}px`);
  };
  // Set once the table has a layout, as a widget is not yet on the page when
  // it is built and a scroll set before then does nothing.
  watch.observer.observe(scroller);
  watch.observer.observe(scroller.firstElementChild as Element);
  scroller.addEventListener("scroll", measure, { passive: true });
  watching.set(block, watch);
  drawnIn.set(view, watch.drawn.add(watch));
}

function alignCell(cell: HTMLElement, explicit: Align, numeric: boolean): void {
  const align = explicit !== "none" ? explicit : numeric ? "right" : "none";
  if (align !== "none") cell.style.textAlign = align;
  if (numeric) cell.classList.add("cm-table-numeric");
}

/** Whether a cell holds a link or a tag, whose text names something and is never code or a figure. */
const named = (spans: Span[]): boolean => spans.some((span) => span.name);

function markBodyCell(cell: HTMLElement, spans: Span[]): void {
  // An empty cell draws its dash from the stylesheet, so the dash is in
  // no text and a copy of the cell gets nothing.
  const text = textOf(spans);
  if (text === "") cell.classList.add("cm-table-empty");
  // A dash the writer typed reads as the muted dash of an empty cell.
  if (text !== null && isDashes(text)) cell.classList.add("cm-table-blank");
  // A cell that is one code span, or one token that reads as a code name
  // and holds no link (#2111) or tag (#2375).
  const wholeCode = spans.length === 1 && spans[0]?.class === INLINE.InlineCode?.class;
  if (wholeCode || (text !== null && !named(spans) && isCodeToken(text))) {
    cell.classList.add("cm-table-code");
  }
}

function spanElement(view: EditorView, span: Span): Node {
  if (span.image) {
    const image = pictureElement(view, span.image);
    if (span.address !== undefined) image.dataset.address = span.address;
    return image;
  }
  if (span.class === null) return document.createTextNode(span.text);
  const marked = document.createElement("span");
  marked.className = span.class;
  marked.textContent = span.text;
  if (span.address !== undefined) marked.dataset.address = span.address;
  if (span.target !== undefined) marked.dataset.target = span.target;
  return marked;
}

/**
 * A table, drawn as a table.
 * Cells arrive as spans, not source, since cutting them is a reading of the syntax tree.
 */
class TableGrid extends WidgetType {
  private readonly rows: Span[][][];
  private readonly aligns: Align[];
  /** What `eq` compares, the rows being a fresh array on every build. */
  private readonly key: string;

  constructor(rows: Span[][][], aligns: Align[]) {
    super();
    this.rows = rows;
    this.aligns = aligns;
    this.key = JSON.stringify([rows, aligns]);
  }

  override destroy(dom: HTMLElement): void {
    const scroller = dom.querySelector<HTMLElement>(".cm-table-scroll");
    const drawn = watching.get(dom);
    if (drawn?.at != null && scroller !== null) drawn.places.set(drawn.at, scroller.scrollLeft);
    drawn?.observer.disconnect();
    drawn?.drawn.delete(drawn);
    watching.delete(dom);
  }

  override eq(other: TableGrid): boolean {
    return other.key === this.key;
  }

  /**
   * A click in the table puts the cursor in it, which shows the source.
   * Swallowing the press would leave the mouse no way in.
   */
  override ignoreEvent(): boolean {
    return false;
  }

  toDOM(view: EditorView): HTMLElement {
    // A block widget is measured by the box it hands back, and a margin sits
    // outside that box, so the space above and below the table is padding on a
    // wrapper. A margin on the table would leave the gutter counting lines
    // against a height that is short by it.
    const block = document.createElement("div");
    block.className = "cm-table-block";
    // A press in a cell follows a link where it would outside a table (#561): a
    // tap on the link's text or picture, ctrl+ or alt+click on its text, any click on
    // its picture. `posAtDOM` lands on the block's edge, so the editor's own
    // tap and ctrl+click turn away from a link in a cell, and a press followed
    // here is kept from them.
    let tapped = false;
    // A wikilink is the exception: the editor follows it itself, off the
    // cell's `data-target` (#564), so a tap or ctrl+click on one is left to
    // reach the editor and only kept from opening the table.
    const linked = (event: MouseEvent): boolean =>
      event.target instanceof Element &&
      event.target.closest("[data-target]") !== null &&
      (tapped || event.ctrlKey || event.metaKey || event.altKey);
    // The press's answer, kept for its click: ctrl let go between the two
    // would otherwise open the table under the note just followed.
    let leftToEditor = false;
    const follows = (event: MouseEvent): string | null => {
      const target =
        event.target instanceof Element ? event.target.closest("[data-address]") : null;
      if (!(target instanceof HTMLElement) || target.dataset.address === undefined) return null;
      // A wikilink inside the link wins, as off a table, where the editor
      // reads the wikilink first.
      if (linked(event)) return null;
      const always = tapped || target instanceof HTMLImageElement;
      return always || event.ctrlKey || event.metaKey || event.altKey
        ? target.dataset.address
        : null;
    };
    // A finger the browser takes for a scroll cancels instead, and must not
    // leave the next click armed.
    block.addEventListener("pointerdown", (event) => {
      tapped = event.pointerType === "touch";
    });
    block.addEventListener("pointercancel", () => {
      tapped = false;
    });
    // CodeMirror moves the cursor in on a mouse's press, which redraws the
    // table as source and takes this block off the page before the click. A
    // press that follows is kept from it, so the follow happens at the click,
    // where a double-click's second is a repeat and opens no second tab.
    block.addEventListener("mousedown", (event) => {
      // A finger's press would leave the browser to put the caret at the
      // block's edge, which opens the table under the wikilink it follows.
      // Kept from that, it moves no focus either, and the note opens off the
      // focused pane (#361), so this one takes the focus first.
      leftToEditor = linked(event);
      if (tapped && leftToEditor) {
        view.focus();
        event.preventDefault();
        return;
      }
      if (follows(event) === null) return;
      event.preventDefault();
      event.stopPropagation();
    });
    // Anything else opens the table. CodeMirror leaves a touch to the
    // selection the browser makes, and the browser makes none on a picture,
    // so a finger on one would leave the table shut. A mouse got there on its
    // press, and the block is gone by the click.
    block.addEventListener("click", (event) => {
      const address = follows(event);
      const wikilink = leftToEditor || linked(event);
      leftToEditor = false;
      tapped = false;
      if (!block.isConnected || wikilink) return;
      if (address === null) {
        view.dispatch({ selection: { anchor: view.posAtDOM(block) } });
        return;
      }
      event.stopPropagation();
      // A click with `detail` 2 is a repeat only when the press before it
      // followed the same address, as on the picture's own click (#572).
      if (!repeats(event, address)) window.open(address, "_blank", "noopener");
    });
    // The sideways scroll is on the inner box, so the block keeps the listeners
    // and the shadows, which sit at its edges outside the scroll.
    const scroller = block.appendChild(document.createElement("div"));
    scroller.className = "cm-table-scroll";
    const table = scroller.appendChild(document.createElement("table"));
    table.className = "cm-table-grid";
    const head = table.createTHead();
    const body = table.createTBody();

    // A column is numeric when its body says so. The head is left out, as it
    // is words in every column, and an explicit colon in the dashes wins. A
    // link or a tag says something that is no number, however it reads.
    const width = Math.max(0, ...this.rows.map((cells) => cells.length));
    const numeric = Array.from({ length: width }, (_, column) =>
      isNumericColumn(
        this.rows.slice(1).map((cells) => {
          const spans = cells[column] ?? [];
          return named(spans) ? null : (textOf(spans) ?? "");
        }),
      ),
    );

    this.rows.forEach((cells, index) => {
      const row = (index === 0 ? head : body).insertRow();
      cells.forEach((spans, column) => {
        const cell = row.appendChild(document.createElement(index === 0 ? "th" : "td"));
        alignCell(cell, this.aligns[column] ?? "none", numeric[column] === true);
        if (index > 0) markBodyCell(cell, spans);
        for (const span of spans) cell.append(spanElement(view, span));
      });
    });
    watchTable(view, block, scroller);
    return block;
  }
}

/**
 * Where the table stops, which is not always where the parser says it does.
 * GFM ends a table at a blank line, but a paragraph under it parses as a row. A row is a line with a `|`.
 */
function tableEndsAt(state: EditorState, table: SyntaxNode): number {
  const first = state.doc.lineAt(table.from).number;
  const last = state.doc.lineAt(table.to).number;
  let number = first;
  while (number < last && isRow(state.doc.line(number + 1).text)) number++;
  return state.doc.line(number).to;
}

/** A `Table` node read into the shape the widget draws, up to where it ends. */
function tableGrid(state: EditorState, table: SyntaxNode, end: number): TableGrid {
  const rows: Span[][][] = [];
  let aligns: Align[] = [];

  for (let child = table.firstChild; child; child = child.nextSibling) {
    if (child.from >= end) break;
    // The one delimiter that is a child of the table rather than of a row is
    // the line of dashes, and nothing else says where a column's text sits.
    if (child.name === "TableDelimiter") {
      aligns = alignsOf(state.doc.sliceString(child.from, child.to));
      continue;
    }
    rows.push(rowSpans(state, child));
  }
  return new TableGrid(rows, aligns);
}

/**
 * The caption under a table: a line starting `Table: ` straight under its last row.
 * The prefix is hidden where drawn and shown as written while the cursor is on the line.
 */
const CAPTION = "Table: ";

function drawCaption(walk: Walk, last: number): void {
  const { state, decorations } = walk;
  if (last >= state.doc.lines) return;
  const line = state.doc.line(last + 1);
  if (!line.text.startsWith(CAPTION)) return;
  decorations.push(Decoration.line({ class: "cm-table-caption" }).range(line.from));
  if (!isLineRevealed(state, line)) walk.hide(line.from, line.from + CAPTION.length);
}

/**
 * Drawn as a table, and shown as source while the cursor is in it.
 * One widget stands in for every line, so a table is never half shown.
 */
export function drawTable(walk: Walk, table: SyntaxNode): void {
  const { state, decorations } = walk;
  const end = tableEndsAt(state, table);
  const first = state.doc.lineAt(table.from);
  const last = state.doc.lineAt(end);
  const inside = isBlockRevealed(state, table.from, end);
  // A block widget has to cover whole lines. A table nested in a list is
  // indented past the start of its first one, and shows its source.
  const whole = table.from === first.from;
  drawCaption(walk, last.number);

  if (!inside && whole) {
    decorations.push(
      Decoration.replace({ widget: tableGrid(state, table, end), block: true }).range(
        table.from,
        end,
      ),
    );
    // Not `false`, which would skip the prose the parser swallowed along
    // with the table. The walk goes on into it and `drawn` keeps it out
    // of the rows the widget already stands for.
    walk.drawn = end;
    return;
  }

  // The source, in a face where every character is one width, because the
  // columns are lined up by counting spaces. The walk goes on into the
  // cells and colours them, but `tableEnd` stops it hiding anything
  // there: hiding two marks shortens a cell by two. The head row is the
  // only one the source does not mark.
  walk.tableEnd = end;
  for (let number = first.number; number <= last.number; number++) {
    const at = state.doc.line(number).from;
    const edge = number === first.number ? " cm-table-head" : "";
    decorations.push(Decoration.line({ class: `cm-table${edge}` }).range(at));
  }
}
