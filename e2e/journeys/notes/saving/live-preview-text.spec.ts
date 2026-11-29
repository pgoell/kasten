import type { Page } from "@playwright/test";
import {
  leader,
  noteText,
  openApp,
  openNote,
  phone,
  unstamped,
  vaultWith,
} from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import { openReview } from "../../review/review.ts";

/** A note whose `---` on line 1 nothing closes. */
const UNCLOSED = "---\nref: x #abc\n\n#real";
/** The built KaTeX chunk, which the first formula on a page asks for. */
const KATEX = /\/assets\/katex-[^/]*\.js$/;

for (const vim of ["on", "off"]) {
  test(`the tags under a --- nothing closes draw as tags, vim ${vim}`, async ({ page, stack }) => {
    await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
    await vaultWith(stack.vault, { "Open.md": UNCLOSED });
    await openApp(page);
    await openNote(page, "Open");
    await expect(page.locator(".cm-tag", { hasText: "#real" })).toBeVisible();
    await expect(page.locator(".cm-tag", { hasText: "#abc" })).toBeVisible();
  });

  test(`a block closed only by an indented --- is text, its hashes tags, vim ${vim}`, async ({
    page,
    stack,
  }) => {
    // Obsidian closes a block only on `---` at column 0, as frontmatter.py does (#654).
    await opened(page, stack.vault, "---\nref: x #a\n ---\n#real", vim);
    await expect.poll(() => tags(page)).toEqual(["#a", "#real"]);
  });
}

/** The tags live preview colours, top to bottom, read in one step (#1941). */
const tags = (page: Page): Promise<string[]> =>
  page.locator(".cm-content .cm-tag").evaluateAll((all) => all.map((n) => n.textContent ?? ""));

test.describe("a tag", () => {
  for (const vim of ["on", "off"]) {
    test(`draws in its own colour with its hash on screen, and keeps it while its line shows the source, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      // The cursor starts on `intro`, so both tags are first read off a drawn line.
      const body = "intro\n\nread this #reading/borges today\n\n**bold** #tag here";
      await opened(page, stack.vault, body, vim);
      const content = page.locator(".cm-content");
      await expect(content).toHaveText("introread this #reading/borges todaybold #tag here");
      await expect.poll(() => tags(page)).toEqual(["#reading/borges", "#tag"]);
      const tag = page.locator(".cm-tag", { hasText: "#tag" });
      const colour = (at: typeof tag) => at.evaluate((el) => getComputedStyle(el).color);
      const plain = await colour(page.locator(".cm-line", { hasText: "intro" }));
      expect(await colour(tag)).not.toBe(plain);

      await down(page, vim, 4);
      await expect(content).toHaveText("introread this #reading/borges today**bold** #tag here");
      await expect(tag).toHaveCount(1);
      expect(await colour(tag)).not.toBe(plain);
    });

    test(`reads no tag out of a heading, a hash in a word, a number, a fence or a URL's fragment, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      const body = [
        "# Notes",
        // `issue#12` meets the digits rule too; only the glued-hash rule refuses `issue#tag`.
        "issue#12, issue#tag and #1",
        "```sh\n#!/bin/sh\n```",
        "see https://example.com/#anchor and [docs](https://example.com/#top)",
        "#real",
      ].join("\n\n");
      await opened(page, stack.vault, body, vim);
      // `#real` shows the walk has run, so the empty rest is not a page that drew nothing.
      await expect.poll(() => tags(page)).toEqual(["#real"]);
    });
  }
});

test("typing the closing --- makes a frontmatter, and deleting it unmakes one", async ({
  page,
  stack,
}) => {
  await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  await vaultWith(stack.vault, { "Open.md": UNCLOSED });
  await openApp(page);
  await openNote(page, "Open");
  const ref = page.locator(".cm-line", { hasText: "ref: x" });
  const abc = page.locator(".cm-tag", { hasText: "#abc" });
  await expect(abc).toBeVisible();

  // Onto the blank third line, which the closing fence takes.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("---");
  await expect(abc).toHaveCount(0);
  await expect(page.locator(".cm-tag", { hasText: "#real" })).toBeVisible();
  // Read hides a frontmatter while the cursor is below it.
  await page.keyboard.press("Control+End");
  await expect(ref).toHaveCount(0);
  await expect.poll(async () => unstamped(await noteText(stack.vault, "Open.md"))).toMatch(
    /^---\n(type: Note\n)?ref: x #abc\n---\n#real$/,
  );

  // Onto the closing fence, the line above `#real` whatever the save stamped above it.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
  await page.keyboard.press("Control+End");
  await expect(ref).toBeVisible();
  await expect(abc).toBeVisible();
  await expect.poll(() => noteText(stack.vault, "Open.md")).toMatch(/[^-]\n\n#real$/);
});

test("a failed KaTeX load leaves the formula as typed, and the next formula loads it and draws", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, { "First.md": "intro\n\narea $x$\n", "Second.md": "intro\n\narea $y$\n" });
  // An unhandled rejection in the page reaches Playwright as a pageerror.
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const fetches: string[] = [];
  page.on("request", (request) => {
    if (KATEX.test(request.url())) fetches.push(request.url());
  });
  await page.route(KATEX, (route) => route.abort("internetdisconnected"));
  await openApp(page);
  const failed = page.waitForEvent("requestfailed", (request) => KATEX.test(request.url()));
  await openNote(page, "First");
  await failed;
  // Marks this page, so a reload between the two formulas would show.
  await page.evaluate(() => Object.assign(window, { unreloaded: true }));
  await expect(page.locator(".cm-math", { hasText: "x" })).toBeVisible();
  await expect(page.locator(".katex")).toHaveCount(0);

  await page.unroute(KATEX);
  await openNote(page, "Second");
  await expect(page.locator(".cm-math .katex-mathml annotation")).toHaveText("y", {
    timeout: 15_000,
  });
  expect(fetches).toHaveLength(2);
  expect(await page.evaluate(() => "unreloaded" in window)).toBe(true);
  expect(errors).toEqual([]);
});

for (const vim of ["on", "off"]) {
  test(`live preview shows the escapes the import writes as the import meant them, vim ${vim}`, async ({
    page,
    stack,
  }) => {
    await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
    await vaultWith(stack.vault, { "Escapes.md": "intro\n\n`&#58;`\n\na\\\\-b\n" });
    await openApp(page);
    await openNote(page, "Escapes");
    // The cursor sits on `intro`, so live preview draws both lines.
    const lines = page.locator(".cm-line");
    await expect(lines.nth(2)).toHaveText("&#58;");
    await expect(lines.nth(4)).toHaveText("a\\-b");
  });
}

test("review draws the escapes in a card's side and a cloze's answer as the import meant them", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, {
    "03 Flashcards/Capitals.md": "#flashcards/capitals\n\na\\\\-b::back\n\nMark::==a\\\\::b==\n",
  });
  await openReview(page);
  await page.keyboard.press("j");
  await page.keyboard.press("l");
  const question = page.getByTestId("review-question");
  const back = page.getByTestId("review-back");
  await expect(question).toHaveText("a\\-b");
  await page.keyboard.press("Enter");
  await expect(back).toHaveText("back");
  await page.keyboard.press("3");
  await expect(question).toHaveText("Mark");
  await page.keyboard.press("Enter");
  await expect(back).toHaveText("a\\::b");
});

test("the finder's preview of a note holding \\[...\\] draws no gap and no gutter, and a cloze's question draws its gap", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, {
    "Gaps.md": "the \\[answer\\] here\n",
    "03 Flashcards/Capitals.md":
      "#flashcards/capitals\n\nThe capital of France is {{c1::Paris}}.\n",
  });
  await openApp(page);
  await leader(page, "ff");
  const finder = page.getByRole("dialog", { name: "Find note" });
  await page.keyboard.type("Gaps");
  const preview = finder.getByTestId("preview");
  await expect(preview).toContainText("answer");
  await expect(preview.locator("[data-gap]")).toHaveCount(0);
  await expect(preview.locator(".cm-lineNumbers")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await leader(page, "gs");
  await page.getByRole("heading", { name: "Review" }).click();
  await page.keyboard.press("j");
  await page.keyboard.press("l");
  const question = page.getByTestId("review-question");
  await expect(question.locator("[data-gap]")).toHaveText("[...]");
  await expect(question.locator(".cm-lineNumbers")).toHaveCount(0);
});

/** Opens a note holding `body` with vim on or off; the cursor starts on its first line. */
async function opened(page: Page, vault: string, body: string, vim: string): Promise<void> {
  await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
  await vaultWith(vault, { "Blocks.md": body });
  await openApp(page);
  await openNote(page, "Blocks");
}

/** Puts the cursor `lines` lines below the first, by vim's j and then insert mode, or the arrow. */
async function down(page: Page, vim: string, lines: number): Promise<void> {
  await page.keyboard.press(vim === "on" ? "g" : "Control+Home");
  if (vim === "on") await page.keyboard.press("g");
  for (let i = 0; i < lines; i++) await page.keyboard.press(vim === "on" ? "j" : "ArrowDown");
  // Vim's normal mode reads the note as drawn; insert mode shows the source under the cursor.
  if (vim === "on") await page.keyboard.press("i");
}

test.describe("live preview's blocks", () => {
  const content = (page: Page) => page.locator(".cm-content");

  for (const vim of ["on", "off"]) {
    test(`a fence shows its code alone, and the cursor on its code hands the backticks and language back, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await opened(page, stack.vault, "intro\n\n```js\nconst x = 1;\n```", vim);
      await expect(content(page)).toHaveText("introconst x = 1;");
      // Onto the code, not a fence line: the whole block comes back, not the cursor's line.
      await down(page, vim, 3);
      await expect(content(page)).toHaveText("intro```jsconst x = 1;```");
    });

    test(`--- draws a divider, and the cursor on its line hands the dashes back, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await opened(page, stack.vault, "above\n\n---\n\nbelow", vim);
      const rule = page.locator(".cm-content .cm-rule");
      await expect(rule).toHaveCount(1);
      await expect(content(page)).toHaveText("abovebelow");
      await down(page, vim, 2);
      await expect(content(page)).toHaveText("above---below");
      await expect(rule).toHaveCount(0);
    });
  }

  test("a fence with no code and a fence nothing closes keep their backticks", async ({
    page,
    stack,
  }) => {
    await opened(page, stack.vault, "intro\n\n```\n```\n\nmid\n\n```js\nconst x = 1;", "on");
    await expect(content(page)).toHaveText("intro``````mid```jsconst x = 1;");
    // The empty block's two lines are knocked back off the code, as a revealed fence is.
    const fences = page.locator(".cm-content .cm-code-fence");
    await expect(fences.filter({ hasText: /^```$/ })).toHaveCount(2);
  });

  test("a fenced block draws as one surface marked top and bottom, and the prose above it stays plain", async ({
    page,
    stack,
  }) => {
    const lines = ["before", "```js", "const x = 1;", "const y = 2;", "```", "after"];
    await opened(page, stack.vault, lines.join("\n"), "on");
    const first = page.locator(".cm-content .cm-line").first();
    await expect(first).toHaveText("before");
    await expect(first).not.toHaveClass(/cm-code-block/);
    // Two rows, each fence line fallen into the code line beside it.
    await expect(page.locator(".cm-content .cm-code-block")).toHaveCount(2);
    await expect(page.locator(".cm-content .cm-code-open")).toHaveCount(1);
    await expect(page.locator(".cm-content .cm-code-close")).toHaveCount(1);
  });

  test("a setext underline draws no divider, and a note's frontmatter stays as typed", async ({
    page,
    stack,
  }) => {
    await opened(page, stack.vault, "Title\n---\n\nbody", "on");
    await expect(content(page)).toContainText("body");
    await expect(page.locator(".cm-content .cm-rule")).toHaveCount(0);

    await vaultWith(stack.vault, { "Front.md": "---\nid: 1\n---\n# Notes" });
    await openNote(page, "Front");
    // Read hides a frontmatter until the cursor is in it, so onto its first line.
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    // No divider, and the fields underlined into no heading.
    await expect(content(page)).toHaveText("---id: 1---Notes");
    await expect(page.locator(".cm-content .cm-rule")).toHaveCount(0);
  });
});

test.describe("a [text] with no (url) (#441)", () => {
  const BRACKETS = [
    "intro",
    "see [text] here",
    "**x [b] y**",
    "# a [h] z",
    "see [text][ref] here",
    "> [x] done",
    "see [**b** `c` ~~s~~ [[n]] #t] here",
    "see [a](https://example.com) here",
    "`c` [[n]] #t",
    "~~a [s] b~~",
    "see ![alt][ref] here",
  ].join("\n\n");

  /**
   * The look of the character `skip` past `needle` in drawn line `line` of the open note. Its lines
   * are every one drawn on it, an outer span's too: text-decoration does not inherit.
   */
  const look = (page: Page, line: number, needle: string, skip = 0) =>
    drawn(page, line).evaluate(
      (el, [needle, skip]) => {
        const drawnLines = (from: Element) => {
          const lines = new Set<string>();
          for (let up: Element | null = from; up && up !== el; up = up.parentElement)
            lines.add(getComputedStyle(up).textDecorationLine);
          lines.delete("none");
          return [...lines].join(" ") || "none";
        };
        const at = (el.textContent ?? "").indexOf(needle as string) + (skip as number);
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let seen = 0;
        for (let node = walk.nextNode(); node; node = walk.nextNode()) {
          const length = node.textContent?.length ?? 0;
          if (at < seen + length) {
            const span = node.parentElement as Element;
            const { color, fontWeight, fontSize } = getComputedStyle(span);
            return { color, lines: drawnLines(span), fontWeight, fontSize };
          }
          seen += length;
        }
        throw new Error(`no ${needle} in ${el.textContent}`);
      },
      [needle, skip] as const,
    );
  const drawn = (page: Page, line: number) =>
    page.locator(".cm-content:visible .cm-line").nth(line);

  /** Every bracket shape draws in its line's own look, with kasten's marks inside kept. */
  async function plainEverywhere(page: Page) {
    const prose = await look(page, 2, "see");
    for (const part of ["[", "text", "]"]) expect(await look(page, 2, part)).toEqual(prose);
    expect(await look(page, 4, "[b]")).toEqual(await look(page, 4, "x "));
    expect(await look(page, 6, "[h]")).toEqual(await look(page, 6, "a "));
    for (const part of ["[text]", "[ref]"]) expect(await look(page, 8, part)).toEqual(prose);
    // Off the link look only: the quote's colour reaches inside the brackets (#2049).
    expect(await look(page, 10, "[x]")).toEqual(await look(page, 10, " done"));
    expect(await look(page, 12, "[")).toEqual(prose);
    expect(await look(page, 12, "[b", 1)).toEqual(await look(page, 4, "x "));
    expect(await look(page, 12, "b c", 2)).toEqual(await look(page, 16, "c"));
    expect(await look(page, 12, "s n", 2)).toEqual(await look(page, 16, " n", 1));
    expect(await look(page, 12, "#t")).toEqual(await look(page, 16, "#t"));
    expect(await look(page, 18, "[s]")).toEqual(await look(page, 18, "a "));
    expect(await look(page, 20, "[ref]")).toEqual(prose);
    // A real link keeps the link's look, which the reads above would have shown.
    const link = await look(page, 14, "a");
    expect([link.color === prose.color, link.lines]).toEqual([false, "underline"]);
  }

  for (const vim of ["on", "off"]) {
    test(`draws as plain text with the cursor away and on it, bold, a heading, a quote and kasten's marks kept, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await opened(page, stack.vault, BRACKETS, vim);
      await expect(drawn(page, 2)).toHaveText("see [text] here");
      await plainEverywhere(page);

      // Into the brackets, after the t of text: a link shows its source only with the cursor inside.
      await down(page, vim, 2);
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
      const caret = () => page.evaluate(() => getSelection()?.anchorNode?.textContent);
      await expect.poll(caret).toBe("text");
      await expect(page.locator(".cm-content:focus .cm-activeLine")).toHaveText("see [text] here");
      const prose = await look(page, 2, "see");
      for (const part of ["[", "text", "]"]) expect(await look(page, 2, part)).toEqual(prose);

      // Onto the quote's line, which shows its source.
      if (vim === "on") await page.keyboard.press("Escape");
      await down(page, vim, 10);
      await expect(page.locator(".cm-content:focus .cm-activeLine")).toHaveText("> [x] done");
      expect(await look(page, 10, "[x]")).toEqual(await look(page, 10, " done"));
    });
  }

  test.describe("in the dark theme", () => {
    test.use({ colorScheme: "dark" });
    test("draws as plain text, a quote's colour kept", async ({ page, stack }) => {
      await opened(page, stack.vault, BRACKETS, "off");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await plainEverywhere(page);
    });
  });

  test.describe("on a phone", () => {
    test.use(phone);
    test("draws as plain text, and a tap on the quote keeps its colour", async ({
      page,
      stack,
    }) => {
      await vaultWith(stack.vault, { "Blocks.md": BRACKETS });
      await page.goto("/?note=Blocks.md");
      await expect(drawn(page, 2)).toHaveText("see [text] here", { timeout: 15_000 });
      await plainEverywhere(page);
      await drawn(page, 10).getByText("done").tap();
      await expect(page.locator(".cm-content:focus .cm-activeLine")).toHaveText("> [x] done");
      expect(await look(page, 10, "[x]")).toEqual(await look(page, 10, " done"));
    });
  });
});
