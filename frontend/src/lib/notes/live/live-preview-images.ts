import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { linkAddress, unescaped, urlLinkAt } from "@/lib/markdown/link-reference";
import { isAudio, soundPlayer } from "@/lib/notes/embeds/audio";
import { clipPlayer, isClipAddress } from "@/lib/notes/embeds/clip";
import { imagePaths, imageSource } from "@/lib/notes/embeds/image";
import { encodePath } from "@/lib/notes/links/note-path";
import { resolveIn } from "@/lib/notes/links/wikilink";
import { HIDDEN, type Walk } from "@/lib/notes/live/live-preview-hidden";
import { plainBrackets } from "@/lib/notes/live/live-preview-inline";
import { hidePlaceholder, showPlaceholder } from "@/lib/notes/live/live-preview-video";
import { playerUrl, videoId, watchedAt } from "@/lib/panes/video/video";
import { repeats } from "@/lib/ui/input/presses";

/**
 * The picture an `![](path)` names, drawn in place of the text naming it.
 * It loads late, so a measure is asked for again, or the note below sits under the image.
 */
export class Picture extends WidgetType {
  private readonly picture: Pictured;

  constructor(picture: Pictured) {
    super();
    this.picture = picture;
  }

  override eq(other: Picture): boolean {
    const [a, b] = [other.picture, this.picture];
    return a.source === b.source && a.alt === b.alt && a.width === b.width && a.height === b.height;
  }

  toDOM(view: EditorView): HTMLElement {
    const image = pictureElement(view, this.picture);
    // A tap or a click puts the cursor on the picture, which is what shows its
    // source. CodeMirror leaves both to the browser, the widget swallowing the
    // press, and the browser puts no caret on a picture (#552). Here and not in
    // `pictureElement`: a table's cell already has the block's handler.
    //
    // A picture inside a link follows it instead, as the link's text does
    // (#558). The editor's own tap and ctrl+click never hear of a press the
    // widget swallowed, so the follow is here, under the rule `followOnTap`
    // keeps: a link the cursor is already in is one being edited.
    image.addEventListener("click", (event) => {
      if (!image.isConnected) return;
      const at = view.posAtDOM(image);
      const link = urlLinkAt(syntaxTree(view.state).resolveInner(at, 1), view.state.doc);
      const head = view.state.selection.main.head;
      if (link !== null && (head < link.from || head > link.to)) {
        // A double-click sends a click for each press, and the follow leaves
        // the cursor where it was, so the second would open a second tab.
        // Chrome counts any press close to the one before as its second, so
        // the click is a repeat only when the press before it followed the
        // same address (#572).
        if (!repeats(event, link.address)) window.open(link.address, "_blank", "noopener");
      } else {
        view.dispatch({ selection: { anchor: at } });
      }
    });
    return image;
  }
}

/** What a picture is drawn from, the size being one an embed's alias asks for. */
export interface Pictured {
  source: string;
  alt: string;
  width?: number;
  height?: number;
}

/** The `img` a picture is drawn as, on a line of its own or in a table's cell. */
export function pictureElement(view: EditorView, picture: Pictured): HTMLImageElement {
  const image = document.createElement("img");
  image.className = "cm-image";
  // Sites that refuse hotlinking mostly key on the referrer, and this one
  // would name the note being read.
  image.referrerPolicy = "no-referrer";
  image.src = picture.source;
  // The alt text the note wrote, which is empty for most images and is the
  // right value for one that carries no meaning of its own.
  image.alt = picture.alt;
  if (picture.width !== undefined) image.width = picture.width;
  if (picture.height !== undefined) {
    image.height = picture.height;
    // `.cm-image` sets `height: auto`, which a stylesheet rule wins over the
    // attribute with, and a height asked for in the note should hold.
    image.style.height = `${picture.height}px`;
  }
  image.addEventListener("load", () => view.requestMeasure());
  return image;
}

/**
 * The picture `![[name|alias]]` names, or null where the vault holds none.
 * The alias is read as Obsidian reads it: `200` is a width, `200x100` a size.
 */
export function embeddedPicture(
  state: EditorState,
  name: string,
  alias: string | null,
): Pictured | null {
  const images = state.facet(imagePaths);
  const image = images === null ? null : resolveIn(name, images);
  if (image === null || !images?.includes(image)) return null;
  const source = imageSource(encodePath(image));
  if (source === null) return null;
  const size = /^(\d+)(?:x(\d+))?$/.exec(alias ?? "");
  if (size === null) return { source, alt: alias ?? "" };
  const [, width, height] = size;
  return { source, alt: "", width: Number(width), ...(height ? { height: Number(height) } : {}) };
}

/** What an `![alt](address)` is drawn as, or null for one that stays its source. */
export type Drawn =
  | { kind: "video"; id: string }
  | { kind: "sound"; source: string }
  | { kind: "clip"; source: string }
  | { kind: "picture"; source: string; alt: string };

/**
 * The address of an `![alt](address)` with a space in it, and where it ends.
 * CommonMark stops at the space, so this reads to the first `)` as Obsidian does.
 */
export function spacedAddress(doc: Text, node: SyntaxNode): { address: string; to: number } | null {
  if (doc.sliceString(node.to - 1, node.to + 1) !== "](") return null;
  const end = Math.min(doc.lineAt(node.to).to, node.parent?.to ?? doc.length);
  const close = doc.sliceString(node.to + 1, end).indexOf(")");
  if (close === -1) return null;
  const typed = doc.sliceString(node.to + 1, node.to + 1 + close).trim();
  return { address: unescaped(typed).replaceAll(" ", "%20"), to: node.to + close + 2 };
}

/**
 * Reads an `Image` node into what it is drawn as.
 * Anything `imageSource` cannot load shows its source, since a broken picture would hide what was meant.
 */
export function drawnImage(state: EditorState, node: SyntaxNode): Drawn | null {
  const address = spacedAddress(state.doc, node)?.address ?? linkAddress(node, state.doc);
  if (!address) return null;
  // The video first: a YouTube link is an `https:` address, which
  // `imageSource` passes as it stands, so asked second it would be handed to an
  // `img` and draw as a broken picture.
  const video = videoId(address);
  if (video !== null) return { kind: "video", id: video };
  const source = imageSource(address);
  if (source === null) return null;
  // A sound before a picture, by its suffix: the browser would draw an `.mp3`
  // handed to an `img` as a broken image.
  if (isAudio(address)) return { kind: "sound", source };
  if (isClipAddress(address)) return { kind: "clip", source };

  const marks: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "LinkMark") marks.push(child);
  }
  const [open, close] = marks;
  const alt = open && close ? state.doc.sliceString(open.to, close.from) : "";
  return { kind: "picture", source, alt };
}

/** The sources the note draws as sounds, or null while the note is not parsed through. */
function embeddedSounds(state: EditorState): Set<string> | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 200);
  if (tree === null) return null;
  const sources = new Set<string>();
  tree.iterate({
    enter: (node) => {
      if (node.name !== "Image") return;
      const drawn = drawnImage(state, node.node);
      if (drawn?.kind === "sound") sources.add(drawn.source);
    },
  });
  return sources;
}

/** The blocks of `tree` that `[from, to]` reaches, as one span. */
function blocksAt(tree: Tree, from: number, to: number): [number, number] {
  let [low, high] = [from, to];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === "Document" || node.name === "Body") return;
      [low, high] = [Math.min(low, node.from), Math.max(high, node.to)];
      return false;
    },
  });
  return [low, high];
}

/**
 * Whether an edit can have taken a kept sound out of the note, so the whole note is read again (#2363).
 * Only by changing blocks that held its embed or a link definition; a fence opened above reaches the embed's block.
 * Past the parse it cannot, since nothing above a line reads it.
 */
function maySilence({ changes, startState, state }: ViewUpdate, kept: Set<string>): boolean {
  const [before, after] = [syntaxTree(startState), syntaxTree(state)];
  const back = changes.invertedDesc;
  let may = false;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (may || !syntaxTreeAvailable(startState, toA)) return;
    if (!syntaxTreeAvailable(state, toB)) {
      may = true;
      return;
    }
    const [oldFrom, oldTo] = blocksAt(before, fromA, toA);
    const [newFrom, newTo] = blocksAt(after, fromB, toB);
    before.iterate({
      from: Math.min(oldFrom, back.mapPos(newFrom, -1)),
      to: Math.max(oldTo, back.mapPos(newTo, 1)),
      enter: (node) => {
        if (node.name === "LinkReference") may = true;
        else if (node.name === "Image") {
          const drawn = drawnImage(startState, node.node);
          may ||= drawn?.kind === "sound" && kept.has(drawn.source);
        }
        return !may;
      },
    });
  });
  return may;
}

/** The editor each drawn sound belongs to, so its widget's teardown finds that editor's shelf. */
const drawnIn = new WeakMap<HTMLElement, EditorView>();
/** The widget that last drew each sound, so a kept one goes back to its own player first. */
const drawnBy = new WeakMap<HTMLElement, WidgetType>();

/**
 * Played sounds whose line CodeMirror stopped drawing, kept in the editor so they play on (#2348).
 * A media element taken out of the document pauses; one moved within it does not.
 */
class Shelf {
  private readonly view: EditorView;
  private readonly holder = document.createElement("div");

  constructor(view: EditorView) {
    this.view = view;
    this.holder.hidden = true;
    view.dom.append(this.holder);
  }

  /** Keeps a dropped player that was played while the note still embeds its sound, else stops it. */
  park(audio: HTMLAudioElement): void {
    const played = !audio.ended && (!audio.paused || audio.currentTime > 0);
    const source = audio.getAttribute("src") ?? "";
    if (played && embeddedSounds(this.view.state)?.has(source) !== false) {
      this.holder.append(audio);
      this.view.requestMeasure({ key: this, read: () => null, write: () => this.adopt() });
    } else audio.pause();
  }

  /**
   * Puts each kept sound into a drawn, never played player of its file.
   * CodeMirror hands a dropped widget's element to an equal widget without asking it, so a twin may hold a fresh one.
   */
  private adopt(): void {
    for (const audio of [...this.holder.children] as HTMLAudioElement[]) {
      const src = audio.getAttribute("src");
      const fresh = [
        ...this.view.contentDOM.querySelectorAll<HTMLAudioElement>(".cm-sound > audio"),
      ].find(
        (drawn) => drawn.getAttribute("src") === src && drawn.paused && drawn.played.length === 0,
      );
      fresh?.replaceWith(audio);
    }
  }

  /** The widget's own kept player, else one of its source, since a redraw of the whole note makes new widgets. */
  take(widget: WidgetType, source: string): HTMLAudioElement | undefined {
    const kept = [...this.holder.children] as HTMLAudioElement[];
    return (
      kept.find((audio) => drawnBy.get(audio) === widget) ??
      kept.find((audio) => audio.getAttribute("src") === source)
    );
  }

  update(update: ViewUpdate): void {
    if (this.holder.childElementCount === 0) return;
    this.view.requestMeasure({ key: this, read: () => null, write: () => this.adopt() });
    const kept = new Set([...this.holder.children].map((audio) => audio.getAttribute("src") ?? ""));
    if (!update.docChanged || !maySilence(update, kept)) return;
    const sources = embeddedSounds(update.state);
    if (sources === null) return;
    for (const audio of [...this.holder.children] as HTMLAudioElement[]) {
      if (!sources.has(audio.getAttribute("src") ?? "")) {
        audio.pause();
        audio.remove();
      }
    }
  }

  destroy(): void {
    for (const audio of this.holder.children) (audio as HTMLAudioElement).pause();
    this.holder.remove();
  }
}

/** Holds each editor's played sounds while their lines are not drawn. */
export const soundShelf = ViewPlugin.fromClass(Shelf);

/**
 * The player an `![](word.mp3)` is drawn as, which an Anki import writes.
 * No preload: a deck note has a thousand of these, and loading each on open is a thousand requests.
 * A kept sound goes back to its own widget first, else to a drawn, never played player of its file.
 */
class Sound extends WidgetType {
  private readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  override eq(other: Sound): boolean {
    return other.source === this.source;
  }

  /** A frame around the player, so a kept sound can be put back in it after CodeMirror drew it. */
  toDOM(view: EditorView): HTMLElement {
    const frame = document.createElement("span");
    frame.className = "cm-sound";
    const audio = view.plugin(soundShelf)?.take(this, this.source) ?? soundPlayer(this.source);
    frame.append(audio);
    drawnIn.set(frame, view);
    drawnBy.set(audio, this);
    return frame;
  }

  /** The editor's plugins are gone before its widgets when it closes, so no shelf then stops the sound. */
  override destroy(dom: HTMLElement): void {
    const audio = dom.querySelector("audio");
    if (audio === null) return;
    const shelf = drawnIn.get(dom)?.plugin(soundShelf);
    if (shelf) shelf.park(audio);
    else audio.pause();
  }
}

/** The player an `![](walk.mp4)` is drawn as, a video file as `![[walk.mp4]]` draws it. */
class Clip extends WidgetType {
  private readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  override eq(other: Clip): boolean {
    return other.source === this.source;
  }

  toDOM(view: EditorView): HTMLElement {
    return clipPlayer(this.source, () => view.requestMeasure());
  }
}

/**
 * The player an `![](youtube link)` is drawn as, where it is quoted.
 * Its frame lives in live-preview-video.ts, since a widget built here reloads when scrolled away and back.
 */
/** Whether a decoration is a video's player, which keeps its place in the note from when it was built. */
export function isPlayer(decoration: Decoration): boolean {
  return decoration.spec.widget instanceof Player;
}

class Player extends WidgetType {
  private readonly id: string;
  private readonly url: string;
  private readonly from: number;

  constructor(id: string, start: number, from: number) {
    super();
    this.id = id;
    this.url = playerUrl(id, start);
    this.from = from;
  }

  /**
   * The id alone, not the URL, since `start=` changes while the video plays.
   * Comparing the URL would rebuild the placeholder under a playing video, and `from` moves with each edit above.
   */
  override eq(other: Player): boolean {
    return other.id === this.id;
  }

  toDOM(view: EditorView): HTMLElement {
    const placeholder = document.createElement("div");
    placeholder.className = "cm-video";
    placeholder.dataset.videoId = this.id;
    showPlaceholder(view, placeholder, { id: this.id, url: this.url, from: this.from });
    return placeholder;
  }

  override destroy(dom: HTMLElement): void {
    hidePlaceholder(dom);
  }
}

/**
 * Reads an `Image` node into what is drawn for it, or its source.
 * Hidden as well as replaced: the cursor cannot rest in a widget, so `x` would delete an unseen bracket.
 */
export function drawImage(walk: Walk, node: SyntaxNode, revealed: boolean): void {
  const { state, decorations, hidden } = walk;
  const spaced = spacedAddress(state.doc, node);
  // An `![alt][ref]` no definition names is text, as a `[text]` is, the
  // cursor on it or not (#554). Asked after the spaced address, which
  // the parser leaves as such an image.
  const plain = spaced === null ? plainBrackets(state.doc, node) : null;
  if (plain !== null) {
    decorations.push(plain);
    return;
  }
  if (revealed) return;
  const media = drawnImage(state, node);
  // Neither a video nor an image that can load, drawn as its own source
  // for the reason `drawnImage` gives.
  if (media === null) return;
  // The position the note remembers, read when the widget is made. That is
  // where a clip's frame opens, the first time it is drawn. After that the
  // frame is the player's own, and a later position written into the note
  // changes nothing on screen: the widget's `eq` ignores it.
  const widget: WidgetType =
    media.kind === "video"
      ? new Player(media.id, watchedAt(state.doc.toString(), media.id), node.from)
      : media.kind === "sound"
        ? new Sound(media.source)
        : media.kind === "clip"
          ? new Clip(media.source)
          : new Picture(media);
  // A spaced address is text after the node, on the cursor's line with
  // it, so the line rule reveals the two together. `drawn` keeps the
  // walk from hiding a mark inside it, as a ruby's does.
  const end = spaced?.to ?? node.to;
  decorations.push(Decoration.replace({ widget }).range(node.from, end));
  hidden.push(HIDDEN.range(node.from, end));
  if (spaced !== null) walk.drawn = end;
}
