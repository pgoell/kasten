import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Request } from "@playwright/test";
import { openApp, openNote, phone, unstamped } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import { OUTSIDE, sign, welcome } from "./conflicted.ts";

const WELCOME = /\/api\/files\/Welcome\.md$/;
const FRONT = "The front door of the e2e fixture vault.";

/**
 * The GETs of Welcome sent, those the page cancelled, every answer, and every PUT with its status.
 * Read off the page's own request events: a GET the app replaces with a fresh one is cancelled, and
 * no answer of it reaches the editor.
 */
async function record(page: Page) {
  const seen = {
    sent: 0,
    cancelled: 0,
    answers: [] as string[],
    puts: [] as { content: string; status: number }[],
  };
  const welcomeOf = (request: Request) =>
    WELCOME.test(decodeURIComponent(new URL(request.url()).pathname));
  page.on("request", (request) => {
    if (welcomeOf(request) && request.method() === "GET") seen.sent += 1;
  });
  page.on("requestfailed", (request) => {
    if (welcomeOf(request) && request.method() === "GET") seen.cancelled += 1;
  });
  page.on("requestfinished", async (request) => {
    if (!welcomeOf(request)) return;
    const response = await request.response();
    if (response === null) return;
    if (request.method() === "GET") seen.answers.push((await response.json()).content);
    if (request.method() === "PUT")
      seen.puts.push({ content: request.postDataJSON().content, status: response.status() });
  });
  return seen;
}

type Seen = Awaited<ReturnType<typeof record>>;

/** Writes Welcome as an editor or sync tool does it in place: truncated first, the text later (#2353). */
const truncate = (vault: string) => writeFile(join(vault, "Welcome.md"), "");
const writeOutside = (vault: string) => writeFile(join(vault, "Welcome.md"), OUTSIDE);

/** CodeMirror's own handle on the view, the one `EditorView.findFromDOM` reads. */
type Tiled = { cmTile?: { root: { view: { state: { doc: { toString(): string } } } } } };

/** The text of the editor on screen, or null before it draws: a hidden or leaving one is skipped. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const drawn = [...document.querySelectorAll<HTMLElement>(".cm-content")].find(
      (content) => content.offsetParent !== null,
    );
    return (drawn as Tiled | undefined)?.cmTile?.root.view.state.doc.toString() ?? null;
  });

async function emptiedThenWritten(page: Page, vault: string, seen: Seen) {
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(FRONT);
  const opened = seen.answers.length;
  await truncate(vault);
  const truncated = Date.now();
  // The outside writer's own pause between its truncate and its write: the race itself, not a wait for the app.
  await page.waitForTimeout(500);
  await writeOutside(vault);
  const pause = Date.now() - truncated;
  await expect.poll(() => shown(page), { timeout: 15_000 }).toBe(OUTSIDE);
  // Settled: no read is out, so every answer the editor could take is in the list.
  await expect.poll(() => seen.sent).toBe(seen.answers.length + seen.cancelled);
  expect(seen.answers.slice(opened), `empty answers, the writer paused ${pause} ms`).not.toContain(
    "",
  );
  expect(seen.puts).toEqual([]);
  expect(unstamped(await welcome(vault))).toBe(OUTSIDE);
}

test.describe("a note an outside writer truncates, then writes (#2353)", () => {
  for (const vim of ["on", "off"] as const) {
    test(`the open editor never takes the empty note and ends on the outside text, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
      const seen = await record(page);
      await openApp(page);
      await openNote(page, "Welcome");
      await emptiedThenWritten(page, stack.vault, seen);
    });

    test(`text typed while the note sits empty on disk is refused and keeps the note it was typed on, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
      const seen = await record(page);
      await openApp(page);
      await openNote(page, "Welcome");
      await expect.poll(() => shown(page)).toContain(FRONT);
      const reads = seen.sent;
      await truncate(stack.vault);
      await expect.poll(() => seen.sent, { timeout: 10_000 }).toBeGreaterThan(reads);
      // Room for an empty answer to reach the editor, which main's did before the typing.
      await page.waitForTimeout(150);
      if (vim === "on") {
        await page.keyboard.type("Gotyped here");
        await page.keyboard.press("Escape");
      } else {
        await page.keyboard.press("Control+End");
        await page.keyboard.type("\ntyped here");
      }
      await expect.poll(() => seen.puts.length, { timeout: 10_000 }).toBeGreaterThan(0);
      await writeOutside(stack.vault);
      await expect
        .poll(
          async () => [
            await sign(page).getAttribute("aria-label"),
            unstamped(await welcome(stack.vault)),
          ],
          {
            timeout: 15_000,
          },
        )
        .toEqual(["Changed on disk", OUTSIDE]);
      // The write carried the note it was typed on, and the vault refused it over the empty file.
      expect(seen.puts[0]).toEqual({ content: expect.stringContaining(FRONT), status: 409 });
      expect(seen.puts.every((put) => put.status !== 200)).toBe(true);
    });
  }

  test.describe("on a phone", () => {
    test.use(phone);

    test("the open editor never takes the empty note and ends on the outside text", async ({
      page,
      stack,
    }) => {
      const seen = await record(page);
      await page.goto(`/?note=${encodeURIComponent("Welcome.md")}`);
      await emptiedThenWritten(page, stack.vault, seen);
    });
  });
});
