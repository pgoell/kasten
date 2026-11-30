import type { Locator } from "@playwright/test";
import { drawn, noteText, phone, unstamped, vaultWith } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import { opened } from "../editor/tables/table.ts";

/** Each line as drawn: its text, the mark its `::before` hangs, and its inline indent. */
const lines = (editor: Locator) =>
  editor.locator(".cm-line").evaluateAll((all) =>
    all.map((line) => {
      const mark = getComputedStyle(line, "::before").content;
      const pad = (line as HTMLElement).style.paddingLeft;
      return [line.textContent, mark === "none" ? "" : mark, pad].join("|");
    }),
  );

/** The line holding `words`, as `lines` reads it but with `none` kept, and its typed mark's text. */
const line = (editor: Locator, words: string) =>
  editor
    .locator(".cm-line", { hasText: words })
    .evaluate((l) =>
      [
        l.textContent,
        getComputedStyle(l, "::before").content,
        (l as HTMLElement).style.paddingLeft,
        l.querySelector(".cm-list-mark")?.textContent ?? "",
      ].join("|"),
    );

// A shared list keeps its todo lines as lines; any other note's go to the store as embeds.
const SHARED = "05 Shared/";
const LISTS = "> quoted\n\n- first\n  - nested\n\n1. one\n   1. inner\n\na) ay\nb) bee\n";
const TODOS = "- [ ] open\n- [/] doing\n- [x] done\n- [b] blocked\n- [-] rejected\n- [[borges]]\n";

test.describe("with vim on", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("kasten.vim", "on"));
  });

  test("a note draws its quote, bullets, nested, numbered and lettered items and five todo states, marks hidden and each level indented", async ({
    page,
    stack,
  }) => {
    await vaultWith(stack.vault, { [`${SHARED}Lists.md`]: `${LISTS}\n${TODOS}` });
    const editor = await opened(page, `${SHARED}Lists.md`, "borges");
    expect(await lines(editor)).toEqual([
      "quoted||",
      "||",
      'first|"• "|1.6em',
      'nested|"• "|3.2em',
      "||",
      "1. one||1.6em",
      "1. inner||3.2em",
      "||",
      "a) ay||1.6em",
      "b) bee||1.6em",
      "||",
      'open|"☐ "|1.6em',
      'doing|"◐ "|1.6em',
      'done|"☑ "|1.6em',
      'blocked|"⊘ "|1.6em',
      'rejected|"☒ "|1.6em',
      'borges|"• "|1.6em',
      "||",
    ]);
    // The nesting spaces are hidden, so the indent drawn is what moves the text.
    const left = (words: string) =>
      editor.locator(".cm-line", { hasText: words }).evaluate((l) => {
        const range = document.createRange();
        range.selectNodeContents(l.lastChild as Node);
        return range.getBoundingClientRect().left;
      });
    expect(await left("nested")).toBeGreaterThan(await left("first"));
  });

  test("x after 0 on a todo deletes its first word's letter, the hidden box left alone on disk", async ({
    page,
    stack,
  }) => {
    await vaultWith(stack.vault, { [`${SHARED}Box.md`]: "- [ ] task\n" });
    const editor = await opened(page, `${SHARED}Box.md`, "task");
    await editor.click();
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    await page.keyboard.press("0");
    await page.keyboard.press("x");
    await expect(page.locator(".cm-line", { hasText: /^ask$/ })).toBeVisible();
    await expect
      .poll(async () => unstamped(await noteText(stack.vault, `${SHARED}Box.md`)), {
        timeout: 15_000,
      })
      .toContain("- [ ] ask\n");
  });

  const PARTS = [
    "- [/] parent",
    "  - [x] one",
    "  - [-] two",
    "  - [ ] three",
    "    - [x] four",
    "    - [ ] five",
  ];
  const COUNTS: [string, string[], string[]][] = [
    ["parts and grandchildren", PARTS, ["parent3/5", "three1/2"]],
    ["a part past a heading", ["- [ ] r", "", "## Other", "  - [ ] far away"], []],
    ["a part past a plain item", ["- [ ] r", "- plain", "  - [ ] far away"], []],
    ["a part inside a fence", ["- [ ] r", "  ```", "  - [ ] far away", "  ```"], []],
    [
      "a part under a heading",
      ["## Week", "- [ ] r", "  - [x] near", "- plain", "## Other", "- [ ] s"],
      ["r1/1"],
    ],
    ["todos nested under nothing", ["- [ ] one", "- [x] two", "- [ ] three"], []],
  ];
  for (const [name, doc, counts] of COUNTS) {
    test(`#1445 a parent's count reads only its own parts: ${name}`, async ({ page, stack }) => {
      await vaultWith(stack.vault, { [`${SHARED}Parts.md`]: `${doc.join("\n")}\n` });
      const editor = await opened(
        page,
        `${SHARED}Parts.md`,
        doc.at(-1)?.trim().slice(6) || "far away",
      );
      // Drawn as todos, so an empty count list is not an editor that drew nothing.
      await expect(editor.locator(".cm-todo").first()).toBeVisible();
      const shown = await editor
        .locator(".cm-line:has(.cm-todo-progress)")
        .evaluateAll((all) => all.map((l) => l.textContent));
      expect(shown).toEqual(counts);
    });
  }

  test("a first parse that ran out of time draws every bullet once the rest of the parse lands, no key pressed", async ({
    page,
    stack,
  }) => {
    const doc = Array.from({ length: 10 }, (_, n) => `- item ${n}`).join("\n");
    await vaultWith(stack.vault, { "Starved.md": `${doc}\n` });
    // A clock that leaps a second each read spends CodeMirror's 20 ms first parse at once, as a
    // loaded machine can (#365); it runs true again once the note's first line is on the page.
    await page.addInitScript(() => {
      const real = Date.now;
      let now = real();
      Date.now = () => (now += 1000);
      new MutationObserver((_, observer) => {
        const all = [...document.querySelectorAll(".cm-content")];
        if (!all.some((c) => c.textContent?.includes("item 0"))) return;
        Object.assign(window, { early: document.querySelectorAll(".cm-bullet").length });
        Date.now = real;
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    });
    const editor = await opened(page, "Starved.md", "item 9");
    expect(await page.evaluate(() => (window as unknown as { early: number }).early)).toBeLessThan(
      10,
    );
    await expect(editor.locator(".cm-bullet")).toHaveCount(10);
  });
});

for (const vim of ["on", "off"]) {
  test(`with vim ${vim} the line being edited shows its dash, nested indent and todo box as typed, and the other lines stay drawn`, async ({
    page,
    stack,
  }) => {
    await page.addInitScript((v) => localStorage.setItem("kasten.vim", v), vim);
    await vaultWith(stack.vault, { [`${SHARED}Edit.md`]: "- first\n  - nested\n- [/] task\n" });
    const editor = await opened(page, `${SHARED}Edit.md`, "task");
    /** Puts the cursor on the line holding `words`; vim's normal mode then enters insert. */
    const edit = async (words: string) => {
      if (vim === "on") await page.keyboard.press("Escape");
      await editor.locator(".cm-line", { hasText: words }).click({ position: { x: 200, y: 5 } });
      if (vim === "on") await page.keyboard.press("i");
    };
    await edit("first");
    await expect.poll(() => line(editor, "first")).toBe("- first|none|1.6em|- ");
    await expect(editor.locator(".cm-bullet")).toHaveCount(1);

    await edit("nested");
    await expect.poll(() => line(editor, "nested")).toBe("- nested|none|3.2em|- ");
    expect(await line(editor, "first")).toBe('first|"• "|1.6em|');

    await edit("task");
    await expect.poll(() => line(editor, "task")).toBe("- [/] task|none|1.6em|- ");
    await expect(editor.locator(".cm-todo")).toHaveCount(0);
  });
}

test.describe("on a phone", () => {
  test.use(phone);

  test("a tap on a bullet shows its dash, and the todo beside it stays drawn", async ({
    page,
    stack,
  }) => {
    await vaultWith(stack.vault, { [`${SHARED}Tap.md`]: "- first\n- second\n- [x] done\n" });
    const editor = await opened(page, `${SHARED}Tap.md`, "done");
    await editor.locator(".cm-line", { hasText: "second" }).tap({ position: { x: 150, y: 5 } });
    await expect.poll(() => line(editor, "second")).toBe("- second|none|1.6em|- ");
    expect(await line(editor, "first")).toBe('first|"• "|1.6em|');
    expect(await line(editor, "done")).toBe('done|"☑ "|1.6em|');
  });

  test("a note draws its links as their text, a dead one muted, and a plain [text] with its brackets", async ({
    page,
    stack,
  }) => {
    const note =
      "see [the docs](https://example.com) now\n\n[[borges]] and [[ficciones]]\n\n[text]\n";
    await vaultWith(stack.vault, { "Links.md": note, "borges.md": "Jorge\n" });
    await opened(page, "Links.md", "text");
    await expect
      .poll(() => drawn(page))
      .toEqual(["see <L:the docs> now", "<L:borges> and <D:ficciones>", "[text]"]);
  });
});
