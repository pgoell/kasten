import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Request } from "@playwright/test";
import { openApp, openNote, phone, unstamped } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import { OUTSIDE, sign, welcome } from "./conflicted.ts";

const WELCOME = /\/api\/files\/Welcome\.md$/;
const FRONT = "The front door of the e2e fixture vault.";

/** The GETs of Welcome sent, and every PUT of it with its status, off the page's own events. */
async function record(page: Page) {
  const seen = { sent: 0, puts: [] as { content: string; status: number }[] };
  const welcomeOf = (request: Request) =>
    WELCOME.test(decodeURIComponent(new URL(request.url()).pathname));
  page.on("request", (request) => {
    if (welcomeOf(request) && request.method() === "GET") seen.sent += 1;
  });
  // No await in a listener: one still awaiting as the page closes fails the test that just passed.
  page.on("response", (response) => {
    const request = response.request();
    if (!welcomeOf(request) || request.method() !== "PUT") return;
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
function onScreen(): string | null {
  const drawn = [...document.querySelectorAll<HTMLElement>(".cm-content")].find(
    (content) => content.offsetParent !== null,
  );
  return (drawn as Tiled | undefined)?.cmTile?.root.view.state.doc.toString() ?? null;
}

const shown = (page: Page) => page.evaluate(onScreen);

/**
 * Looks at the editor every 10 ms from now on, and answers whether it ever held the empty note. An
 * empty answer the editor took stays until the next read, hundreds of ms, so no look misses it.
 */
async function watchForEmpty(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(`(() => {
    const onScreen = ${onScreen.toString()};
    window.sawEmpty = false;
    setInterval(() => { if (onScreen() === "") window.sawEmpty = true; }, 10);
  })()`);
  return () => page.evaluate("window.sawEmpty") as Promise<boolean>;
}

async function emptiedThenWritten(page: Page, vault: string, seen: Seen) {
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(FRONT);
  const sawEmpty = await watchForEmpty(page);
  await truncate(vault);
  const truncated = Date.now();
  // The outside writer's own pause between its truncate and its write: the race itself, not a wait for the app.
  await page.waitForTimeout(500);
  await writeOutside(vault);
  const pause = Date.now() - truncated;
  await expect.poll(() => shown(page), { timeout: 15_000 }).toBe(OUTSIDE);
  expect(await sawEmpty(), `the editor held the empty note, the writer paused ${pause} ms`).toBe(
    false,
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
