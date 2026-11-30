import type { Page } from "@playwright/test";
import { holdStream, openApp, openNote, phone, unstamped } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import { OUTSIDE, outside, sign, typed, welcome, welcomeFile } from "./conflicted.ts";

const FRONT = "The front door of the e2e fixture vault.";
const isWelcome = (url: URL) => decodeURIComponent(url.pathname) === "/api/files/Welcome.md";

/** The text of the editor on screen, or null before it draws. */
const shown = (page: Page) =>
  page.evaluate(() => {
    type Tiled = { cmTile?: { root: { view: { state: { doc: { toString(): string } } } } } };
    const drawn = [...document.querySelectorAll<HTMLElement>(".cm-content")].find(
      (content) => content.offsetParent !== null,
    );
    return (drawn as Tiled | undefined)?.cmTile?.root.view.state.doc.toString() ?? null;
  });

/** Counts the PUTs of Welcome; `held` keeps each one back until the returned call lets them go. */
async function puts(page: Page, held = false) {
  let release = () => {};
  const gate = held ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
  const seen = { count: 0, release: () => release() };
  await page.route(isWelcome, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    seen.count += 1;
    await gate;
    await route.fallback();
  });
  return seen;
}

/** The note on screen, rewritten on disk while no stream runs, ends on the disk's text once one opens; nothing is saved. */
async function takesTheDisk(page: Page, vault: string, open: () => void) {
  const sent = await puts(page);
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(FRONT);
  await outside(welcomeFile(vault));
  open();
  await expect.poll(() => shown(page), { timeout: 15_000 }).toBe(OUTSIDE);
  expect([sent.count, unstamped(await welcome(vault))]).toEqual([0, OUTSIDE]);
}

test.describe("an open note reads the vault again when the event stream opens (#2121)", () => {
  for (const vim of ["on", "off"] as const) {
    test(`a write made before the stream opened reaches the open note, vim ${vim}`, async ({
      page,
      stack,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
      const open = await holdStream(page);
      await openApp(page);
      await openNote(page, "Welcome");
      await takesTheDisk(page, stack.vault, open);
    });
  }

  test("a write made while the stream was down reaches the open note when it reconnects", async ({
    page,
    stack,
  }) => {
    let streams = 0;
    let open = () => {};
    const held = new Promise<void>((resolve) => (open = resolve));
    // The first stream opens and ends at once, so the page reconnects; the second waits for the test.
    await page.route("**/api/events", async (route) => {
      streams += 1;
      if (streams === 1)
        return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      await held;
      await route.continue();
    });
    await openApp(page);
    await openNote(page, "Welcome");
    await expect.poll(() => streams, { timeout: 15_000 }).toBe(2);
    await takesTheDisk(page, stack.vault, open);
  });

  test("a pane holding unsaved edits keeps them through the open, and its save meets the outside text", async ({
    page,
    stack,
  }) => {
    const open = await holdStream(page);
    const sent = await puts(page, true);
    await openApp(page);
    await openNote(page, "Welcome");
    await page.keyboard.type("Gotyped here");
    await page.keyboard.press("Escape");
    await expect.poll(() => sent.count, { timeout: 10_000 }).toBeGreaterThan(0);
    await outside(welcomeFile(stack.vault));
    const opened = page.waitForResponse("**/api/events");
    open();
    await opened;
    sent.release();
    await expect
      .poll(
        async () => [
          await sign(page).getAttribute("aria-label"),
          unstamped(await welcome(stack.vault)),
        ],
        { timeout: 15_000 },
      )
      .toEqual(["Changed on disk", OUTSIDE]);
    await expect(typed(page)).toHaveCount(1);
  });

  test.describe("on a phone", () => {
    test.use(phone);

    test("a write made before the stream opened reaches the open note", async ({ page, stack }) => {
      const open = await holdStream(page);
      await page.goto(`/?note=${encodeURIComponent("Welcome.md")}`);
      await takesTheDisk(page, stack.vault, open);
    });
  });
});
