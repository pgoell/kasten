import { ChangeSet, MapMode, Text } from "@codemirror/state";
import { act, fireEvent, render } from "@testing-library/react";
import { Editor } from "@/components/editor";
import { aligned, smallestChange, takeVaultText } from "@/lib/notes/editor/buffer-writes";
import { deleteCurrentLine } from "./editor-fixture";
import { viewIn } from "./table-lineup-fixture";

describe("Editor reloaded from the vault", () => {
  const DOC = "one\ntwo\nthree\nfour";
  const APPENDED = `${DOC}\nfive`;

  it("takes text written under it, leaving the cursor where it was", () => {
    // The line is what the cursor is asked for through `dd`, and `startLine`
    // is only how it got there: that effect does not run again on a rerender
    // handing it the same line.
    const { container, rerender } = render(<Editor initialDoc={DOC} startLine={3} />);

    rerender(<Editor initialDoc={DOC} startLine={3} reloadDoc={APPENDED} />);

    expect(container.querySelector(".cm-content")?.textContent).toBe("onetwothreefourfive");
    expect(deleteCurrentLine(container)).toBe("onetwofourfive");
  });

  it("puts an undone line back where it was when the text already open comes back", () => {
    // An autosave's own text comes back through the query, and replacing the
    // document with itself is still a transaction. Undo maps its stored change
    // through every transaction since, and a whole-document replace maps
    // anything inside it to the far end, so the line would come back at the
    // foot of the note: once for every save.
    const { container, rerender } = render(<Editor initialDoc={DOC} startLine={3} />);
    const content = container.querySelector(".cm-content") as HTMLElement;
    deleteCurrentLine(container);

    rerender(<Editor initialDoc={DOC} startLine={3} reloadDoc={"one\ntwo\nfour"} />);
    fireEvent.keyDown(content, { key: "u" });

    expect(content.textContent).toBe("onetwothreefour");
  });

  it("is no undo step, so `u` cannot revert somebody else's write", () => {
    // Undoing a reload puts the text from before it back, and that revert is
    // not annotated: autosave writes it to the vault. One `u` would overwrite
    // whatever the agent or the ssh session had just written.
    const { container, rerender } = render(<Editor initialDoc={DOC} />);
    const content = container.querySelector(".cm-content") as HTMLElement;

    rerender(<Editor initialDoc={DOC} reloadDoc={APPENDED} />);
    fireEvent.keyDown(content, { key: "u" });

    expect(content.textContent).toBe("onetwothreefourfive");
  });

  it("reports nothing and leaves the cursor put when the text already open comes back", () => {
    // Neither of these turns on the guard against equal text: the reload is
    // annotated, so it is never reported, and the cursor is restored by offset
    // either way. What that guard is worth is the undo above.
    const onChange = vi.fn();
    const { container, rerender } = render(
      <Editor initialDoc={DOC} startLine={3} onChange={onChange} />,
    );

    rerender(<Editor initialDoc={DOC} startLine={3} reloadDoc={DOC} onChange={onChange} />);

    expect(onChange).not.toHaveBeenCalled();
    expect(deleteCurrentLine(container)).toBe("onetwofour");
  });

  it("does not report the reload as an edit, so nobody writes it back", () => {
    // A reload read as typing would be saved, which stamps a new date, which
    // is another change to the vault, which reloads: a note nobody touched
    // rewriting itself once a second.
    const onChange = vi.fn();
    const { rerender } = render(<Editor initialDoc={DOC} onChange={onChange} />);

    rerender(<Editor initialDoc={DOC} reloadDoc={APPENDED} onChange={onChange} />);

    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps the cursor on its line when the write landed above it", () => {
    // The line is what the cursor is asked for through `dd`. A write above it
    // moves every offset below, so an offset held across the reload lands on
    // the wrong words: only a change over the span that actually differs maps
    // the cursor with the text it sits on.
    const { container, rerender } = render(<Editor initialDoc={DOC} startLine={3} />);

    rerender(<Editor initialDoc={DOC} startLine={3} reloadDoc={`zero\n${DOC}`} />);

    expect(deleteCurrentLine(container)).toBe("zeroonetwofour");
  });

  it("puts an undone line back where it was after a write below it", () => {
    // Undo maps its stored change through every transaction since. A change
    // over the whole document maps anything inside it to the far end, so the
    // line would come back at the foot of the note.
    const { container, rerender } = render(<Editor initialDoc={DOC} startLine={3} />);
    const content = container.querySelector(".cm-content") as HTMLElement;
    deleteCurrentLine(container);

    rerender(<Editor initialDoc={DOC} startLine={3} reloadDoc={"one\ntwo\nfour\nfive"} />);
    fireEvent.keyDown(content, { key: "u" });

    expect(content.textContent).toBe("onetwothreefourfive");
  });

  // The shapes an external write arrives in, and the arithmetic that trims it
  // down to the span that differs. The last two pairs are where an off-by-one
  // lives: the common prefix and the common suffix overlap unless the second
  // is stopped at the end of the first.
  it.each([
    ["appended to", DOC, `${DOC}\nfive`],
    ["written above", DOC, `zero\n${DOC}`],
    ["cut in the middle", DOC, "one\nfour"],
    ["emptied", DOC, ""],
    ["written into an empty note", "", DOC],
    ["extended by more of what it already held", "aaa", "aaaaa"],
    ["shortened by more of what it already held", "aaaaa", "aaa"],
  ])("takes a note %s", (_shape, start, next) => {
    const { container, rerender } = render(<Editor initialDoc={start} />);

    rerender(<Editor initialDoc={start} reloadDoc={next} />);

    // CodeMirror draws a line per element, so the text runs together.
    expect(container.querySelector(".cm-content")?.textContent).toBe(next.split("\n").join(""));
  });

  it("stays put when what holds the unsaved text refuses the reload", () => {
    // The buffer can pick up text between the vault reporting a write and the
    // read of it landing here, so the answer given when the event arrived is
    // out of date by now. This is the last moment anyone can tell.
    const { container, rerender } = render(<Editor initialDoc={DOC} allowReload={() => false} />);

    rerender(<Editor initialDoc={DOC} allowReload={() => false} reloadDoc={APPENDED} />);

    expect(container.querySelector(".cm-content")?.textContent).toBe("onetwothreefour");
  });

  it("asks the autosave about vault text equal to the screen", () => {
    // Equal text is still an answer: the vault has come to hold what the
    // buffer holds, which settles a conflict or a held entry over it.
    const allowReload = vi.fn(() => true);
    const { container, rerender } = render(<Editor initialDoc={DOC} allowReload={allowReload} />);

    rerender(<Editor initialDoc={DOC} allowReload={allowReload} reloadDoc={DOC} />);

    expect(allowReload).toHaveBeenCalledWith(DOC);
    expect(container.querySelector(".cm-content")?.textContent).toBe("onetwothreefour");
  });

  it("holds the cursor inside a note that came back shorter", () => {
    // CodeMirror throws on a selection past the end rather than clamping, so
    // an external delete would take the editor down with it.
    const { container, rerender } = render(<Editor initialDoc={DOC} startLine={4} />);

    rerender(<Editor initialDoc={DOC} startLine={4} reloadDoc="one" />);

    expect(deleteCurrentLine(container)).toBe("");
  });
});

describe("#2342 a reload puts in the vault's text exactly", () => {
  const held = "| a | b |\n| 1 | 2 |\n\nx\ny";
  const wanted = "| a | b | c |\n| 1 | 2 |\n\nz\ny\nafter";

  it.each([
    [["", "a", "| a | b |", "| - | - |", "| 1 | 2 |", "| 1 | 3 |", "ab"], 14],
    // Lines that start with each other's text, which a line edited in place shares with the next.
    [["", "a", "ab", "abc", "| a |", "| a | b |", "| - |", "| - | - |", "| 1 |", "| 1 | 2 |"], 30],
  ])("whatever the two texts: %j", (lines, most) => {
    let seed = 7;
    const pick = () => {
      seed = (seed * 48271) % 2147483647;
      return seed;
    };
    const text = () =>
      Array.from({ length: pick() % most }, () => lines[pick() % lines.length]).join("\n");
    const { container } = render(<Editor initialDoc="" preview={false} />);
    const view = viewIn(container);
    for (let run = 0; run < 400; run++) {
      const next = text();
      const now = view.state.doc.toString();
      // The alignment itself lands the text, so the check on the save path never had to step in.
      expect(inOrder(now, aligned(now, next))).toBe(next);
      act(() => takeVaultText(view, next));
      expect(view.state.doc.toString()).toBe(next);
    }
  });

  it.each([
    [
      "overlapping",
      [
        { from: 0, to: 9 },
        { from: 5, to: 12 },
      ],
    ],
    [
      "in the wrong order",
      [
        { from: 9, to: 9, insert: " c |" },
        { from: 0, to: 1, insert: "|" },
      ],
    ],
    ["past the end", [{ from: 0, to: held.length + 3 }]],
    ["landing other text", [{ from: 9, to: 9, insert: " c |" }]],
  ])("sends the one change main sends where the split comes out %s", (_, broken) => {
    const changes = smallestChange(held, wanted, () => broken);
    expect(changes).toEqual({ from: 9, to: held.length, insert: wanted.slice(9) });
    expect(
      ChangeSet.of(changes ?? [], held.length)
        .apply(Text.of(held.split("\n")))
        .toString(),
    ).toBe(wanted);
  });

  it("still sends a deleted table apart in a note too long to align whole", () => {
    const table = "| a | b |\n| - | - |\n| 1 | 2 |";
    const tail = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const doc = `top\n\n${table}\n\n${table}\n| 3 | 4 |\n${tail}`;
    const second = doc.lastIndexOf("| a");
    const reloaded = `top\n\n${doc.slice(second)}\nafter`;
    const set = ChangeSet.of(smallestChange(doc, reloaded) ?? [], doc.length);
    expect(set.apply(Text.of(doc.split("\n"))).toString()).toBe(reloaded);
    expect([5, second].map((at) => set.mapPos(at, 1, MapMode.TrackAfter))).toEqual([null, 5]);
  });
});

/** `changes` put into `held` one after the other, or null where one starts before the last ends. */
function inOrder(held: string, changes: { from: number; to: number; insert?: string }[]) {
  let [text, end] = ["", 0];
  for (const { from, to, insert = "" } of changes) {
    if (from < end) return null;
    text += held.slice(end, from) + insert;
    end = to;
  }
  return text + held.slice(end);
}
