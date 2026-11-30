import type { Page } from "@playwright/test";
import { openApp, openNote, phone, unstamped } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";
import {
  conflictBar,
  conflicted,
  countWelcomeEvents,
  isWelcome,
  outside,
  puts,
  shown,
  typed,
  welcome,
  welcomeEvents,
  welcomeFile,
} from "./conflicted.ts";

// An outside write while a read of the open note is out, which joins it (#2398).
const FRONT = "The front door of the e2e fixture vault.";
const FIRST = "Somebody wrote this first.\n";
const SECOND = "Somebody wrote this twice.\n";

/** Holds the page's sight of the next GET of Welcome, which the vault has already answered; counts the GETs after it. */
async function holdNextRead(page: Page) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let read = () => {};
  const fetched = new Promise<void>((resolve) => (read = resolve));
  const held = { fetched, release: () => release(), after: 0 };
  let armed = true;
  await page.route(isWelcome, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (!armed) {
      held.after += 1;
      return route.fallback();
    }
    armed = false;
    const response = await route.fetch();
    read();
    await gate;
    await route.fulfill({ response });
  });
  return held;
}

/** Whether the page's held store keeps the typing for Welcome. */
const keptTyping = (page: Page) =>
  page.evaluate(() => (localStorage.getItem("kasten.held.2") ?? "").includes("typed here"));

/** Writes Welcome from outside and waits until the page's stream handler has run its event. */
async function writtenAndHeard(page: Page, vault: string, text: string): Promise<void> {
  const before = await welcomeEvents(page);
  await outside(welcomeFile(vault), text);
  await expect.poll(() => welcomeEvents(page), { timeout: 15_000 }).toBeGreaterThan(before);
}

/** Two outside writes, the second while the first's read is out: the pane ends on the second. */
async function endsOnTheNewest(page: Page, vault: string): Promise<void> {
  await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(FRONT);
  const held = await holdNextRead(page);
  await outside(welcomeFile(vault), FIRST);
  await held.fetched;
  await writtenAndHeard(page, vault, SECOND);
  held.release();
  await expect.poll(() => shown(page), { timeout: 15_000 }).toBe(SECOND);
}

test.describe("a write event while the open note's read is out reads it once more when that read lands (#2398)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(countWelcomeEvents);
  });

  for (const vim of ["on", "off"] as const) {
    test(`the pane ends on the newest outside write, vim ${vim}`, async ({ page, stack }) => {
      await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
      await openApp(page);
      await openNote(page, "Welcome");
      await endsOnTheNewest(page, stack.vault);
    });
  }

  test("text typed while the read was out, its save in the air, sends no second read before the save answers and is kept as a conflict", async ({
    page,
    stack,
  }) => {
    const sent = await puts(page, true);
    await openApp(page);
    await openNote(page, "Welcome");
    await expect.poll(() => shown(page), { timeout: 15_000 }).toContain(FRONT);
    const held = await holdNextRead(page);
    await outside(welcomeFile(stack.vault), FIRST);
    await held.fetched;
    await writtenAndHeard(page, stack.vault, SECOND);
    await page.keyboard.type("Gotyped here");
    await page.keyboard.press("Escape");
    await expect.poll(() => sent.count, { timeout: 10_000 }).toBeGreaterThan(0);
    const landed = page.waitForResponse(
      (response) => isWelcome(new URL(response.url())) && response.request().method() === "GET",
    );
    held.release();
    await landed;
    // No event to wait on: a read the landing sends goes out within a task of it.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
    expect(held.after).toBe(0);
    sent.release();
    // The read that left while the pane was clean put the vault's text in, so the typing waits in the bar (#297).
    await expect
      .poll(
        async () => [
          (await conflictBar(page)).listed,
          await keptTyping(page),
          unstamped(await welcome(stack.vault)),
        ],
        { timeout: 15_000 },
      )
      .toEqual(["Changed on disk: Welcome", true, SECOND]);
  });

  test("a note in conflict stays in conflict, keeps the typing, and its diff shows the newest outside write", async ({
    page,
    stack,
  }) => {
    await conflicted(page, stack.vault);
    const held = await holdNextRead(page);
    await outside(welcomeFile(stack.vault), FIRST);
    await held.fetched;
    await writtenAndHeard(page, stack.vault, SECOND);
    held.release();
    await expect
      .poll(async () => (await conflictBar(page)).diff, { timeout: 15_000 })
      .toContain("Somebody wrote this twice.");
    expect([(await conflictBar(page)).status, await typed(page).count()]).toEqual([
      "Changed on disk",
      1,
    ]);
    expect(unstamped(await welcome(stack.vault))).toBe(SECOND);
  });

  test.describe("on a phone", () => {
    test.use(phone);

    test("the pane ends on the newest outside write", async ({ page, stack }) => {
      await page.goto(`/?note=${encodeURIComponent("Welcome.md")}`);
      await endsOnTheNewest(page, stack.vault);
    });
  });
});
