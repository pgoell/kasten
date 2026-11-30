import type { Locator } from "@playwright/test";
import { leader, noteText, openApp, phone, unstamped, vaultWith } from "../../../../harness/app.ts";
import { expect, test } from "../../../../harness/stack.ts";
import { opened } from "./table.ts";

const ROWS = [
  "| h | i |",
  "| - | - |",
  "| a \\| b | **a \\| b** |",
  "| a \\* b | a \\_ b |",
  "| a \\[ b | a \\\\ b |",
  "| [a \\* b](https://x.y) | *a \\_ b* |",
  "| `a \\| b` | a \\| `b` |",
  "| `a\\b` | x |",
];
const PLAIN = ["a \\* b", "a \\_ b", "a \\[ b", "a \\| b", "x `a \\| b` y"];
const ESCAPES = `intro\n\n${ROWS.join("\n")}\n\n${PLAIN.join("\n\n")}\n`;

/** The text each of a cell's spans wearing `selector` holds, joined: an escape cuts a run into spans. */
const worn = (cell: Locator, selector: string) =>
  cell.locator(selector).evaluateAll((all) => all.map((s) => s.textContent).join(""));

for (const vim of ["on", "off"]) {
  test(`#512 #515 with vim ${vim} a table cell draws each escape as its character alone, and the cursor in the table shows the source as written`, async ({
    page,
    stack,
  }) => {
    await page.addInitScript((v) => localStorage.setItem("kasten.vim", v), vim);
    await vaultWith(stack.vault, { "Escapes.md": ESCAPES });
    const editor = await opened(page, "Escapes.md", "intro");
    const cells = editor.locator(".cm-table-grid tbody td");
    await expect(cells).toHaveText([
      "a | b",
      "a | b",
      "a * b",
      "a _ b",
      "a [ b",
      "a \\ b",
      "a * b",
      "a _ b",
      "a | b",
      "a | b",
      "a\\b",
      "x",
    ]);
    expect(await worn(cells.nth(1), ".cm-strong")).toBe("a | b");
    expect(await worn(cells.nth(6), ".cm-link")).toBe("a * b");
    expect(await worn(cells.nth(7), ".cm-emphasis")).toBe("a _ b");
    expect(await worn(cells.nth(8), ".cm-inline-code")).toBe("a | b");
    // Off a table an escape already showed its character alone, and a code span keeps its backslash.
    const shown = await editor
      .locator(".cm-line")
      .evaluateAll((all) => all.map((l) => l.textContent));
    expect(shown.slice(-PLAIN.length * 2)).toEqual(
      ["a * b", "a _ b", "a [ b", "a | b", "x a \\| b y"].flatMap((l) => [l, ""]),
    );

    await cells.nth(2).click();
    await expect(editor.locator(".cm-table-grid")).toHaveCount(0);
    const source = await editor
      .locator(".cm-line")
      .evaluateAll((all) => all.slice(2, 2 + 8).map((l) => l.textContent));
    expect(source).toEqual(ROWS);
    expect(unstamped(await noteText(stack.vault, "Escapes.md"))).toBe(ESCAPES);
  });
}

test("#512 a table cell in the finder's reading preview draws an escaped bar as the bar alone", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, { "Escapes.md": ESCAPES });
  await openApp(page);
  await leader(page, "ff");
  const finder = page.getByRole("dialog", { name: "Find note" });
  await page.keyboard.type("Escapes");
  await expect(finder.getByRole("option", { selected: true })).toContainText("Escapes");
  await expect(finder.getByTestId("preview").locator(".cm-table-grid tbody td").first()).toHaveText(
    "a | b",
  );
});

test.describe("on a phone, tables", () => {
  test.use(phone);

  test("#512 a tap on a table cell drawn with an escaped bar shows its row as written", async ({
    page,
    stack,
  }) => {
    await vaultWith(stack.vault, { "Escapes.md": ESCAPES });
    const editor = await opened(page, "Escapes.md", "intro");
    const cell = editor.locator(".cm-table-grid tbody td").first();
    await expect(cell).toHaveText("a | b");
    await cell.tap();
    await expect(editor.locator(".cm-line", { hasText: "**a \\| b**" })).toHaveText(ROWS[2] ?? "");
  });
});

/** Each element as drawn: text, side, then c for the code font, m for muted, and a muted `::before`. */
const seen = (all: Locator) =>
  all.evaluateAll((els) => {
    const probe = document.createElement("i");
    probe.style.cssText = "color: var(--k-muted); font-family: var(--k-mono)";
    document.body.append(probe);
    const muted = getComputedStyle(probe);
    const flag = (s: CSSStyleDeclaration) =>
      (s.fontFamily === muted.fontFamily ? "c" : "") + (s.color === muted.color ? "m" : "");
    const read = els.map((el) => {
      const [s, before] = [getComputedStyle(el), getComputedStyle(el, "::before")];
      const dash = before.content === "none" ? "" : before.content + flag(before);
      return [el.textContent, s.textAlign, flag(s), dash].join("|");
    });
    probe.remove();
    return read;
  });

const GRID = [
  "| a | **b** | c |",
  "| :-- | :-: | --: |",
  "| 1 |  | 3 |",
  "| 4 | - | – |",
  "",
  "| item | qty | price |",
  "| --- | --- | --- |",
  "| WH-07 | 10 | $2.50 |",
  "| tea | -3 |  |",
  "| `ab` | +1,200 | 4,00 € |",
  "| us-east-1 | 7 | 1 |",
  "| 2026-10-24 | 8 | 2 |",
  "Table: Totals in euros",
];

for (const vim of ["on", "off", "phone"]) {
  const kind = vim === "phone" ? "on a phone" : `with vim ${vim}`;
  test.describe(kind, () => {
    if (vim === "phone") test.use(phone);
    else
      test.beforeEach(({ page }) =>
        page.addInitScript((v) => localStorage.setItem("kasten.vim", v), vim),
      );

    test(`#792 tables draw their sides, marks, empty and dash cells, code cells and caption, no source shown`, async ({
      page,
      stack,
    }) => {
      await vaultWith(stack.vault, { "Grid.md": `before\n\n${GRID.join("\n")}\n` });
      const editor = await opened(page, "Grid.md", "before");
      const grids = editor.locator(".cm-table-grid");
      await expect(grids).toHaveCount(2);
      // Explicit sides first, a typed dash muted like the empty cell's drawn one.
      expect(await seen(grids.first().locator("th, td"))).toEqual(
        ["a|left||", "b|center||", "c|right||", "1|left||", '|center||"‒"m', "3|right||"].concat([
          "4|left||",
          "-|center|m|",
          "–|right|m|",
        ]),
      );
      // Numbers right with their head, code-like names in the code font, a word and a date not.
      expect(await seen(grids.nth(1).locator("th, td"))).toEqual(
        ["item|left||", "qty|right||", "price|right||", "WH-07|left|c|", "10|right||"].concat(
          ["$2.50|right||", "tea|left||", "-3|right||", '|right||"‒"m', "ab|left|c|"],
          ["+1,200|right||", "4,00 €|right||", "us-east-1|left|c|", "7|right||", "1|right||"],
          ["2026-10-24|left||", "8|right||", "2|right||"],
        ),
      );
      const caption = editor.locator(".cm-line", { hasText: "Totals" });
      expect(await seen(caption)).toEqual(["Totals in euros|start|m|"]);
      expect(await editor.textContent()).not.toMatch(/[|*`]|Table: /);
    });

    test(`a note that is only a table opens on its source, the cursor being in it`, async ({
      page,
      stack,
    }) => {
      const rows = ["| a | b |", "| - | - |", "| 1 | 2 |"];
      await vaultWith(stack.vault, { "Only.md": `${rows.join("\n")}\n` });
      const editor = await opened(page, "Only.md", "| 1 | 2 |");
      await expect(editor.locator(".cm-table-grid")).toHaveCount(0);
      expect(await editor.locator(".cm-line").allTextContents()).toEqual([...rows, ""]);
    });

    test(`#2111 a cell's link draws in the body font however code-like its text, and a code span as code`, async ({
      page,
      stack,
    }) => {
      const day = "[[2026-11-09";
      const cells = `\`2026-11-09#Log\` | ${day}#Log]] | ${day}\\|WH-07]] | [WH-07](https://example.com)`;
      const row = `| ${cells} | [WH-07](2026-11-09.md) | ${day}\\|x1]]\`WH_07\` | WH-07 |`;
      await vaultWith(stack.vault, {
        "2026-11-09.md": "## Log\n",
        "Codes.md": `before\n\n${"| x ".repeat(7)}|\n${"| - ".repeat(7)}|\n${row}\n`,
      });
      const editor = await opened(page, "Codes.md", "before");
      const cells$ = editor.locator(".cm-table-grid tbody td");
      await expect(cells$.nth(1).locator(".cm-wikilink-dead")).toHaveCount(0);
      expect(await seen(cells$)).toEqual(
        ["2026-11-09#Log|left|c|", "2026-11-09#Log|left||", "WH-07|left||", "WH-07|left||"].concat([
          "WH-07|left||",
          "x1WH_07|left||",
          "WH-07|left|c|",
        ]),
      );
      expect(await seen(cells$.nth(5).locator(".cm-inline-code"))).toEqual(["WH_07|left|c|"]);
    });

    test(`#2375 a cell's tag draws as off the table however code-like its text, and links named like numbers stay left`, async ({
      page,
      stack,
    }) => {
      const rows = ["| #v1_2 | [[2024]] | 1 | WH-07 |", "| #area51 | [[2025]] | 2 | `draft` |"];
      const table = `${"| x ".repeat(4)}|\n${"| - ".repeat(4)}|\n${rows.join("\n")}\n| **#v1_2** | [[2024]] | 3 | #v1_2 done |\n`;
      await vaultWith(stack.vault, {
        "2024.md": "",
        "2025.md": "",
        "Tags.md": `#v1_2 before\n\n${table}`,
      });
      const editor = await opened(page, "Tags.md", "before");
      const cells = editor.locator(".cm-table-grid tbody td");
      const [left, right] = ["|left||", "|right||"];
      // A dead link draws muted only once the file list is in (#2142), so the read waits for it.
      await expect
        .poll(() => seen(cells))
        .toEqual(
          ["#v1_2" + left, "2024" + left, "1" + right, "WH-07|left|c|"].concat([
            "#area51" + left,
            "2025" + left,
            "2" + right,
            "draft|left|c|",
            "#v1_2" + left,
            "2024" + left,
            "3" + right,
            "#v1_2 done" + left,
          ]),
        );
      // The tag itself is out of the code font and wears the colour of the same tag off the table.
      const tag = cells.first().locator(".cm-tag");
      expect(await seen(tag)).toEqual(["#v1_2" + left]);
      const colour = (el: Locator) => el.evaluate((e) => getComputedStyle(e).color);
      expect(await colour(tag)).toBe(await colour(editor.locator(".cm-line .cm-tag")));
    });
  });
}

test("#968 a cell's links draw their alias, a folder's note name, a kept slash, and an escaped bar's link opens its note", async ({
  page,
  stack,
}) => {
  const cells = "[[borges#Life\\|Jorge]] | [[01 Periodic/00 Daily/2026-11-09#Log]] | [[notes/]]";
  const more = "[[borges\\|]] | [[/]] | [[\\|]] | [[Target\\|shown]]";
  await vaultWith(stack.vault, {
    "borges.md": "Jorge\n",
    "Target.md": "the target's own body\n",
    "Links.md": `before\n\n| a | b | c | d | e | f | g |\n${"| - ".repeat(7)}|\n| ${cells} | ${more} |\n`,
  });
  const editor = await opened(page, "Links.md", "before");
  const links = editor.locator(".cm-table-grid tbody .cm-wikilink");
  // A dead link draws muted only once the file list is in, which can land after the table draws (#2142).
  await expect
    .poll(() => seen(links))
    .toEqual(
      ["Jorge|left||", "2026-11-09#Log|left|m|", "notes/|left|m|", "borges|left||"].concat([
        "/|left|m|",
        "||left||",
        "shown|left||",
      ]),
    );
  await links.last().click({ modifiers: ["Control"] });
  await expect(page.locator(".cm-line", { hasText: "the target's own body" })).toBeVisible();
});

test("a table that opens a note draws in the finder's reading preview, and the prose under it stays prose", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, {
    "Prose.md": "| a | b |\n| - | - |\n| 1 | 2 |\nafter the table `code`\n",
  });
  await openApp(page);
  await leader(page, "ff");
  const finder = page.getByRole("dialog", { name: "Find note" });
  await page.keyboard.type("Prose");
  await expect(finder.getByRole("option", { selected: true })).toContainText("Prose");
  const preview = finder.getByTestId("preview");
  await expect(preview.locator(".cm-table-grid tbody tr")).toHaveText(["12"]);
  expect(await seen(preview.locator(".cm-line:not(:has(table))"))).toEqual([
    "after the table code|start||",
    "|start||",
  ]);
  expect(await seen(preview.locator(".cm-inline-code"))).toEqual(["code|start|c|"]);
  expect(await preview.textContent()).not.toMatch(/[|`]/);
});
