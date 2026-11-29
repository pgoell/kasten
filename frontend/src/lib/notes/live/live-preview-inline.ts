import type { Line, Range, Text } from "@codemirror/state";
import { Decoration, WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { linkAddress, unescaped } from "@/lib/markdown/link-reference";
import { readRelation } from "@/lib/notes/links/relation";
import { splitTarget, vaultPaths, wikiLinkLands } from "@/lib/notes/links/wikilink";
import { HIDDEN, isCursorOn, NAME, type Walk } from "@/lib/notes/live/live-preview-hidden";
import { parseTodo } from "@/lib/todo/todo";

/**
 * Inline constructs, by the node that wraps them.
 * The delimiter alone does not say which: `EmphasisMark` is both `**` and `*`.
 */
export interface Inline {
  mark: string;
  class: string;
}

export const INLINE: Record<string, Inline> = {
  StrongEmphasis: { mark: "EmphasisMark", class: "cm-strong" },
  Emphasis: { mark: "EmphasisMark", class: "cm-emphasis" },
  InlineCode: { mark: "CodeMark", class: "cm-inline-code" },
  Strikethrough: { mark: "StrikethroughMark", class: "cm-strikethrough" },
  Highlight: { mark: "HighlightMark", class: "cm-highlight" },
  // Its two `[[` and `]]` marks are the pair this reads, so a wikilink renders
  // as the note it names with nothing here that a bold word does not need.
  WikiLink: { mark: "WikiLinkMark", class: "cm-wikilink" },
};

/**
 * One ruby as an Anki import writes it, `<ruby>漢字<rt>かんじ</rt></ruby>`.
 * Only that shape is drawn; a hand-typed ruby stays as source rather than half right.
 */
const RUBY = /^<ruby>([^<]+)<rt>([^<]+)<\/rt><\/ruby>/;

/**
 * The reading over its base, the way Anki shows furigana.
 * A widget, not marks, so the tags do not show on screen around the word.
 */
class Ruby extends WidgetType {
  private readonly base: string;
  private readonly reading: string;

  constructor(base: string, reading: string) {
    super();
    this.base = base;
    this.reading = reading;
  }

  override eq(other: Ruby): boolean {
    return other.base === this.base && other.reading === this.reading;
  }

  toDOM(): HTMLElement {
    const ruby = document.createElement("ruby");
    ruby.className = "cm-ruby";
    ruby.append(this.base);
    const reading = ruby.appendChild(document.createElement("rt"));
    reading.textContent = this.reading;
    return ruby;
  }
}

/**
 * The mark that takes a link colour off a `[text]` or `![alt][ref]` no definition names.
 * The highlighter colours every Link node as a link, so this undoes that for plain text.
 */
export function plainBrackets(doc: Text, node: SyntaxNode): Range<Decoration> | null {
  if (node.getChildren("LinkMark").length > 2 || linkAddress(node, doc) !== null) return null;
  // A heading's or a quote's colour sits on the same spans as the link's, so the CSS
  // has to be told to give it back (#2049). Read off the tree, because a setext
  // heading's line carries no heading class.
  let name = "cm-plain-brackets";
  for (let up = node.parent; up; up = up.parent) {
    if (/^(ATX|Setext)Heading[1-6]$/.test(up.name)) name += " cm-plain-brackets-heading";
    if (up.name === "Blockquote") name += " cm-plain-brackets-quote";
  }
  return Decoration.mark({ class: name }).range(node.from, node.to);
}

/**
 * The parser reads each of the four tags as its own node, so the ruby is read from its opening one.
 * `drawn` stops the walk hiding an escape inside the widget.
 */
export function drawRuby(walk: Walk, from: number, line: Line, revealed: boolean): void {
  const { state, decorations, hidden } = walk;
  if (revealed) return;
  const found = RUBY.exec(state.doc.sliceString(from, line.to));
  if (found === null) return;
  const [whole, base = "", reading = ""] = found;
  const end = from + whole.length;
  const widget = new Ruby(unescaped(base), unescaped(reading));
  decorations.push(Decoration.replace({ widget }).range(from, end));
  hidden.push(HIDDEN.range(from, end));
  walk.drawn = end;
}

/**
 * A task's box parses as a link, which the bullet's symbol must match on a revealed line.
 * Told apart by the `(` mark rather than the URL: `[a]()` is a link to nowhere (#441).
 * A cursor rests on the hidden `](url)` or `][label]`, and the link then shows its source (#2306).
 */
export function drawLink(walk: Walk, node: SyntaxNode, line: Line, revealed: boolean): void {
  const { state, decorations } = walk;
  const todo = parseTodo(line.text);
  if (todo !== null && node.from === line.from + todo.indent + 2) return;
  const plain = plainBrackets(state.doc, node);
  if (plain !== null) {
    decorations.push(plain);
    return;
  }

  // A link carries four marks, `[`, `]`, `(` and `)`. The first two
  // bracket the text worth showing; everything from the second to the end
  // of the node is `](url)`, or a reference's `][label]`.
  const marks: { from: number; to: number }[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "LinkMark") marks.push({ from: child.from, to: child.to });
  }
  const [open, close] = marks;
  if (!open || !close) return;

  if (open.to < close.from) {
    decorations.push(Decoration.mark({ class: "cm-link" }).range(open.to, close.from));
  }
  if (revealed) return;
  const address = node.to > close.to;
  if (address && isCursorOn(state, close.from, node.to)) return;
  walk.hide(open.from, open.to);
  walk.hide(close.from, node.to, address ? NAME : HIDDEN);
}

/**
 * The name in front of a relation, hung off the wikilink.
 * Nothing is hidden, so the class goes on the cursor's line too, as `cm-tag` does.
 */
export function markRelation(walk: Walk, from: number, line: Line): void {
  const relation = readRelation(line.text);
  if (relation !== null && line.from + line.text.indexOf("[[") === from) {
    // The pattern anchors the name near the head of the line, so the
    // first spelling of it is the one in front. Two for the `::`.
    const at = line.from + line.text.indexOf(relation.name);
    walk.decorations.push(
      Decoration.mark({ class: "cm-relation" }).range(at, at + relation.name.length + 2),
    );
  }
}

/**
 * Draws a wikilink as the part of its name in `[shown, end)`, unless a cursor rests on the text it hides.
 * That text holds the name, so a vim motion may land there, and the link then shows its source (#1973).
 */
function drawShort(
  walk: Walk,
  className: string,
  open: { from: number; to: number },
  close: { from: number; to: number },
  shown: number,
  end: number,
): void {
  const { state, decorations } = walk;
  if (isCursorOn(state, open.from, shown) || isCursorOn(state, end, close.to)) {
    decorations.push(Decoration.mark({ class: className }).range(open.to, close.from));
    return;
  }
  decorations.push(Decoration.mark({ class: className }).range(shown, end));
  walk.hide(open.from, shown, NAME);
  walk.hide(end, close.to, NAME);
}

/** Classes what the marks enclose; true when an alias drew it and hid the marks already. */
function drawContent(
  walk: Walk,
  node: SyntaxNode,
  inline: Inline,
  open: { from: number; to: number },
  close: { from: number; to: number },
  revealed: boolean,
): boolean {
  const { state, decorations } = walk;
  // The one construct whose rendering depends on something outside the
  // document: a wikilink to a note the vault does not hold is drawn as
  // the invitation it is rather than as a link that works.
  const target = state.doc.sliceString(open.to, close.from);
  const paths = node.name === "WikiLink" ? state.facet(vaultPaths) : null;
  const dead = paths !== null && !wikiLinkLands(target, paths);
  const className = dead ? `${inline.class} cm-wikilink-dead` : inline.class;

  // `[[note|alias]]` reads as the alias, the name and the bar going with
  // the brackets. The class stays on text in the document, so a click on
  // the alias still finds the link around it.
  const alias = node.name === "WikiLink" ? splitTarget(target).alias : null;
  if (alias !== null && !revealed) {
    drawShort(walk, className, open, close, open.to + target.indexOf("|") + 1, close.from);
    return true;
  }
  // `[[folder/note]]` reads as its last part, as the tree names it; the cursor shows the path.
  // An empty alias's bar goes with the brackets.
  const named = target.split("|")[0] ?? target;
  const hash = named.indexOf("#");
  const slash = named.lastIndexOf("/", (hash === -1 ? named.length : hash) - 2);
  const end = open.to + named.length;
  const short = slash !== -1 || end < close.from;
  // A link with no name to draw, `[[|]]` or `[[/]]`, keeps its source rather than drawing as nothing.
  if (node.name === "WikiLink" && short && named.slice(slash + 1).trim() !== "" && !revealed) {
    drawShort(walk, className, open, close, open.to + slash + 1, end);
    return true;
  }
  decorations.push(Decoration.mark({ class: className }).range(open.to, close.from));
  return false;
}

export function drawInline(walk: Walk, node: SyntaxNode, inline: Inline, revealed: boolean): void {
  let open: { from: number; to: number } | null = null;
  let close: { from: number; to: number } | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== inline.mark) continue;
    open ??= { from: child.from, to: child.to };
    close = { from: child.from, to: child.to };
  }
  // An unclosed delimiter parses as a single mark. Nothing to render.
  if (!open || !close || open.from === close.from) return;

  if (open.to < close.from && drawContent(walk, node, inline, open, close, revealed)) return;
  if (revealed) return;
  walk.hide(open.from, open.to);
  walk.hide(close.from, close.to);
}
