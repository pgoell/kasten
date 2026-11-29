import { ensureSyntaxTree, forceParsing } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Tree } from "@lezer/common";
import { noteLanguage } from "@/lib/markdown/note-language";
import { setVimMode, vimKeys } from "@/lib/notes/editor/vim-mode";
import { isAudio, soundsIn } from "@/lib/notes/embeds/audio";
import { livePreview } from "@/lib/notes/live/live-preview";
import { soundShelf } from "@/lib/notes/live/live-preview-images";
import { stalled, steady } from "./live-preview-fixture";

describe("isAudio", () => {
  it("knows the four suffixes an Anki deck carries, in any case", () => {
    for (const address of ["a.mp3", "a.ogg", "a.m4a", "a.wav", "A.MP3", "x/y.Wav"]) {
      expect(isAudio(address)).toBe(true);
    }
  });

  it("reads the path and not the query or an encoded name", () => {
    expect(isAudio("word.mp3?v=2")).toBe(true);
    expect(isAudio("word.mp3#t=1")).toBe(true);
    expect(isAudio("word%2Emp3")).toBe(true);
    expect(isAudio("shot.png")).toBe(false);
    expect(isAudio("mp3")).toBe(false);
  });

  it("does not throw on a malformed escape", () => {
    expect(isAudio("bad%E0.mp3")).toBe(true);
  });
});

describe("soundsIn", () => {
  it("answers the sounds of a card side in order, as URLs that play", () => {
    const side =
      "![](Flashcards/My%20Deck%20media/one.mp3) and ![x](Flashcards/My%20Deck%20media/x.png) " +
      "then ![](Flashcards/My%20Deck%20media/two.OGG)";

    expect(soundsIn(side)).toEqual([
      "/api/assets/Flashcards/My%20Deck%20media/one.mp3",
      "/api/assets/Flashcards/My%20Deck%20media/two.OGG",
    ]);
  });

  it("finds nothing on a side without a sound", () => {
    expect(soundsIn("What does S3 stand for?")).toEqual([]);
    expect(soundsIn("[a link](word.mp3)")).toEqual([]);
  });
});

/** A deck note of `cards` cards with `word0.mp3` played and kept, as after a scroll away from it (#2348). */
function kept(
  cards: number,
  vim: boolean,
  { parse = true, top = "", keep = true } = {},
): EditorView {
  const lines = Array.from(
    { length: cards },
    (_, i) => `Q${i} ?\n\nA${i} ![](word${i % 500}.mp3)\n`,
  );
  const view = new EditorView({
    state: EditorState.create({
      doc: `${top}Intro.\n\n${lines.join("\n")}`,
      extensions: [noteLanguage(), livePreview(), vimKeys.of(vim)],
    }),
  });
  if (vim) view.dispatch({ effects: setVimMode.of("insert") });
  if (parse) forceParsing(view, view.state.doc.length, 10_000);
  view.dispatch({});
  const audio = view.contentDOM.querySelector<HTMLAudioElement>(".cm-sound > audio");
  if (audio === null) throw new Error("no sound drawn");
  if (!keep) return view;
  let paused = false;
  Object.defineProperty(audio, "paused", { get: () => paused });
  audio.pause = () => {
    paused = true;
  };
  // Its own read of the note runs out of time on a note not yet parsed through, as on a slow phone.
  const park = () => view.plugin(soundShelf)?.park(audio);
  if (parse) park();
  else stalled(park);
  parked.set(view, audio);
  return view;
}

const parked = new WeakMap<EditorView, HTMLAudioElement>();

/** Whether the played sound still plays in the editor, kept or put back in a drawn player. */
const playing = (view: EditorView) => {
  const audio = parked.get(view);
  return audio !== undefined && !audio.paused && view.dom.contains(audio);
};

/** Whole-tree walks one edit costs: what grows with the note's length (#2363). */
function walks(view: EditorView, spec: TransactionSpec): number {
  const iterate = vi.spyOn(Tree.prototype, "iterate");
  steady(() => view.dispatch(spec));
  const whole = iterate.mock.calls.filter(([walk]) => walk.from === undefined).length;
  iterate.mockRestore();
  return whole;
}

/** The whole-tree walks a kept sound adds to the same edits on the same note with none kept. */
function added(
  cards: number,
  vim: boolean,
  parse: boolean,
  edits: (v: EditorView) => TransactionSpec[],
) {
  const count = (keep: boolean) => {
    const view = kept(cards, vim, { parse, keep });
    const each = edits(view).map((spec) => walks(view, spec));
    const still = !keep || playing(view);
    view.destroy();
    return { each, still };
  };
  const [none, one] = [count(false), count(true)];
  return { extra: one.each.map((n, i) => n - (none.each[i] ?? 0)), still: one.still };
}

const at = (view: EditorView, text: string) => view.state.doc.toString().indexOf(text);

const stops: [string, (view: EditorView) => TransactionSpec][] = [
  [
    "a key in its address",
    (v) => ({ changes: { from: at(v, "word0") + 4, to: at(v, "word0") + 5 } }),
  ],
  ["its line deleted", (v) => ({ changes: { from: at(v, "A0 "), to: at(v, "Q1 ") } })],
  ["one delete over it from far below", (v) => ({ changes: { from: 0, to: at(v, "Q300 ") } })],
  ["a fence opened above it", () => ({ changes: { from: 0, insert: "```\n" } })],
  ["a comment opened above it", () => ({ changes: { from: 0, insert: "<!--\n" } })],
  ["an HTML block above it", (v) => ({ changes: { from: at(v, "A0 "), insert: "<div>\n" } })],
  ["a backslash before its !", (v) => ({ changes: { from: at(v, "![](word0"), insert: "\\" } })],
];

const MODES = [
  [false, "off"],
  [true, "on"],
] as const;
const PLACES = [
  [true, "far from the kept sound"],
  [false, "past a parse still running"],
] as const;

describe("#2363 a kept sound costs a key nothing in a long note", () => {
  for (const [vim, mode] of MODES) {
    for (const [parse, where] of PLACES) {
      it(`a key ${where} adds no whole walk and keeps the sound, vim ${mode}`, () => {
        const { extra, still } = added(2000, vim, parse, (view) => {
          const end = view.state.doc.length;
          const card = at(view, "A1999") + 1;
          return [
            { changes: { from: end, insert: "x" }, userEvent: "input.type" },
            { changes: { from: card, to: card + 1 }, userEvent: "delete" },
          ];
        });
        expect(extra).toEqual([0, 0]);
        expect(still).toBe(true);
      });
    }

    for (const [how, spec] of stops) {
      it(`${how} stops it, vim ${mode}`, () => {
        const view = kept(400, vim);
        steady(() => view.dispatch(spec(view)));
        expect(playing(view)).toBe(false);
        view.destroy();
      });
    }

    it(`a twin of its file left in the note keeps it playing, vim ${mode}`, () => {
      const view = kept(600, vim);
      steady(() => view.dispatch({ changes: { from: at(view, "A0 "), to: at(view, "Q1 ") } }));
      expect(at(view, "word0.mp3")).toBeGreaterThan(0);
      expect(playing(view)).toBe(true);
      view.destroy();
    });
  }
});

describe("#2363 a kept sound stops with its embed", () => {
  it("stops a kept sound exactly when a whole read of the note no longer embeds it, over seeded edits", () => {
    const pieces = [
      "x",
      "\n",
      "\n\n",
      "```\n",
      "<div>\n",
      "<!--\n",
      "-->",
      "\\",
      "!",
      "[",
      ")",
      "    ",
    ];
    let seed = 2363;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    // The note's own tree read whole, as the shelf read it on every key before #2363.
    const embeds = (state: EditorState) => {
      let found = false;
      ensureSyntaxTree(state, state.doc.length, 10_000)?.iterate({
        enter: (node) => {
          found ||=
            node.name === "Image" && state.sliceDoc(node.from, node.to).endsWith("](word0.mp3)");
        },
      });
      return found;
    };
    for (let trial = 0; trial < 60; trial++) {
      const view = kept(3, false, { top: "Top line.\n\n" });
      for (let step = 0; step < 15 && playing(view); step++) {
        const pos = next(view.state.doc.length + 1);
        const spec =
          next(3) === 0
            ? { changes: { from: pos, to: Math.min(view.state.doc.length, pos + 1 + next(4)) } }
            : { changes: { from: pos, insert: pieces[next(pieces.length)] ?? "" } };
        steady(() => view.dispatch(spec));
        expect(playing(view), `trial ${trial} step ${step}: ${view.state.doc.toString()}`).toBe(
          embeds(view.state),
        );
      }
      view.destroy();
    }
  });
});
