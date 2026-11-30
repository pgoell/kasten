import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { noteText, phone, vaultWith } from "../../../../harness/app.ts";
import { expect, test } from "../../../../harness/stack.ts";
import { fakeYouTube, say, watchBeside, watchingPuts } from "../../../../harness/youtube.ts";

const talk = "01 Notes/Talk.md";
const LINKED = "kastenVid01";
const pane = (page: Page) => page.locator("[data-video-pane]");
const shield = (on: Locator) => on.locator("[data-video-shield]");
const editor = (page: Page) => page.locator(".cm-content .cm-line:visible");
const talkNote = `# Talk\n\n[The talk](https://youtu.be/${LINKED})\n\nAt [01:30] the point.\n`;
/** Past 64 KiB, which a browser refuses as a keepalive body. */
const big = `${talkNote}\n${"A long transcript line.\n".repeat(3_500)}`;

/** Plays the video by its shield and has the player say it stands at `at`, as its ticks do. */
async function playTo(on: Locator, at: number): Promise<void> {
  await shield(on).click();
  await expect(shield(on)).toHaveAccessibleName("Pause");
  await say(on, { playerState: 1, currentTime: at });
}

/** Waits until the note on disk holds `entry` as its watching line. */
async function watching(vault: string, entry: string): Promise<void> {
  const line = new RegExp(`^watching: \\{${entry}\\}$`, "m");
  await expect.poll(() => noteText(vault, talk), { timeout: 15_000 }).toMatch(line);
}

/** The page goes to the background as a phone sends it there: hidden, with no `pagehide`. */
async function hide(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/**
 * Counts the page's keepalive PUTs in sessionStorage, which a reload keeps: Playwright hears no request
 * from a page going away. Counted as sent, as the body cannot be read before the page goes.
 */
async function countLeaves(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (input instanceof Request && input.keepalive && input.method === "PUT") {
        sessionStorage.setItem("leaves", String(Number(sessionStorage.getItem("leaves") ?? 0) + 1));
      }
      return send(input, init);
    };
  });
  return () => page.evaluate(() => Number(sessionStorage.getItem("leaves") ?? 0));
}

/** Opens the note's video beside it again after a reload, and expects the player to start at `start`. */
async function reopensAt(page: Page, start: number): Promise<void> {
  await editor(page).last().click({ timeout: 15_000 });
  await page.keyboard.press("Control+Shift+P");
  await page
    .getByRole("option", { name: /Watch this note's video beside it/ })
    .first()
    .click();
  await expect(pane(page).locator('iframe[title="video"]')).toHaveAttribute(
    "src",
    `https://www.youtube.com/embed/${LINKED}?enablejsapi=1&start=${start}`,
  );
}

for (const [vim, from] of [
  ["on", "the video pane"],
  ["off", "the video pane"],
  ["on", "the note"],
  ["off", "the note"],
]) {
  test(`#2202 a reload while the video plays keeps its second, with vim ${vim}, from ${from}`, async ({
    page,
    stack,
  }) => {
    await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
    const blocked = await fakeYouTube(page);
    const leaves = await countLeaves(page);
    const video = await watchBeside(page, stack.vault, talk, talkNote);
    await playTo(video, 42);
    if (from === "the note") await editor(page).last().click();
    await page.reload();
    await watching(stack.vault, `${LINKED}: 42`);
    // A reload fires both hidden and pagehide: one write, not two.
    expect(await leaves()).toBe(1);
    await reopensAt(page, 42);
    expect(blocked).toEqual([]);
  });
}

test("#2202 a closed browser tab while the video plays keeps its second", async ({
  page,
  stack,
}) => {
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 42);
  await page.close();
  await watching(stack.vault, `${LINKED}: 42`);
  expect(blocked).toEqual([]);
});

test("#2202 a pause and then a reload write nothing more", async ({ page, stack }) => {
  const blocked = await fakeYouTube(page);
  const puts = watchingPuts(page, talk);
  const leaves = await countLeaves(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  // The fake player stands 30 s on after a play, so the pause says 30.
  await playTo(video, 12);
  await shield(video).click();
  await expect.poll(() => puts, { timeout: 15_000 }).toEqual([`${LINKED}: 30`]);
  await watching(stack.vault, `${LINKED}: 30`);
  await page.reload();
  await reopensAt(page, 30);
  expect(puts).toEqual([`${LINKED}: 30`]);
  expect(await leaves()).toBe(0);
  expect(blocked).toEqual([]);
});

test("#2202 a play after a pause, then a reload, keeps the newer second", async ({
  page,
  stack,
}) => {
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 12);
  await shield(video).click();
  await watching(stack.vault, `${LINKED}: 30`);
  await playTo(video, 75);
  await page.reload();
  await watching(stack.vault, `${LINKED}: 75`);
  expect(blocked).toEqual([]);
});

test("#2202 a hide writes nothing over a note changed on disk since the pane read it", async ({
  page,
  stack,
}) => {
  const blocked = await fakeYouTube(page);
  // No vault events: the page cannot hear of the outside write, so its text is stale.
  await page.route("**/api/events", (route) => route.abort());
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 42);
  const outside = `---\nwatching: {${LINKED}: 99}\n---\n${talkNote}Written elsewhere.\n`;
  await writeFile(join(stack.vault, talk), outside);
  await page.reload();
  // The hide's PUT went before the reload's read, so the note the page shows is after it.
  await expect(page.getByText("Written elsewhere.")).toBeVisible({ timeout: 15_000 });
  expect(await noteText(stack.vault, talk)).toBe(outside);
  expect(blocked).toEqual([]);
});

test("#2202 text typed in the note and not yet saved wins over the position", async ({
  page,
  stack,
}) => {
  await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 42);
  await editor(page).last().click();
  await page.keyboard.type("Typed.");
  await page.reload();
  await expect.poll(() => noteText(stack.vault, talk), { timeout: 15_000 }).toContain("Typed.");
  await expect(page.getByText("Typed.")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/changed on disk|conflict/i)).toHaveCount(0);
  expect(blocked).toEqual([]);
});

test("#2202 a hide the page survives writes the second, and typing after it saves", async ({
  page,
  stack,
}) => {
  await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 42);
  await hide(page);
  await watching(stack.vault, `${LINKED}: 42`);
  await editor(page).last().click();
  await page.keyboard.type("Typed after.");
  await expect
    .poll(() => noteText(stack.vault, talk), { timeout: 15_000 })
    .toContain("Typed after.");
  await watching(stack.vault, `${LINKED}: 42`);
  await expect(page.getByText(/changed on disk|conflict/i)).toHaveCount(0);
  expect(blocked).toEqual([]);
});

for (const vim of ["on", "off"]) {
  test(`#2389 a reload while the video plays in a note over the keepalive cap keeps its second, with vim ${vim}`, async ({
    page,
    stack,
  }) => {
    await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
    const blocked = await fakeYouTube(page);
    const leaves = await countLeaves(page);
    const video = await watchBeside(page, stack.vault, talk, big);
    await playTo(video, 12);
    await shield(video).click();
    await watching(stack.vault, `${LINKED}: 30`);
    await playTo(video, 75);
    await page.reload();
    await watching(stack.vault, `${LINKED}: 75`);
    expect(await leaves()).toBe(1);
    await reopensAt(page, 75);
    expect(await noteText(stack.vault, talk)).toContain(big.slice(-200));
    expect(blocked).toEqual([]);
  });
}

test("#2389 a closed browser tab while the video plays in a note over the keepalive cap keeps its second", async ({
  page,
  stack,
}) => {
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, big);
  await playTo(video, 42);
  await page.close();
  await watching(stack.vault, `${LINKED}: 42`);
  expect(blocked).toEqual([]);
});

test("#2389 a hide the page survives writes the second into a note over the keepalive cap", async ({
  page,
  stack,
}) => {
  await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, big);
  await playTo(video, 42);
  await hide(page);
  await watching(stack.vault, `${LINKED}: 42`);
  await editor(page).last().click();
  await page.keyboard.type("Typed after.");
  await expect
    .poll(() => noteText(stack.vault, talk), { timeout: 15_000 })
    .toContain("Typed after.");
  await watching(stack.vault, `${LINKED}: 42`);
  await expect(page.getByText(/changed on disk|conflict/i)).toHaveCount(0);
  expect(blocked).toEqual([]);
});

test("#2202 a note whose link is deleted while its pane plays says it links no video", async ({
  page,
  stack,
}) => {
  const blocked = await fakeYouTube(page);
  const video = await watchBeside(page, stack.vault, talk, talkNote);
  await playTo(video, 42);
  await writeFile(join(stack.vault, talk), "# Talk\n\nNo link any more.\n");
  await expect(video.getByRole("status")).toHaveText("No video linked in this note", {
    timeout: 15_000,
  });
  await expect(video.locator('iframe[title="video"]')).toHaveCount(0);
  expect(blocked).toEqual([]);
});

for (const how of ["ended", "moved to a suggested video"]) {
  test(`#2202 a player that ${how} writes nothing on hide`, async ({ page, stack }) => {
    const blocked = await fakeYouTube(page);
    const puts = watchingPuts(page, talk);
    const leaves = await countLeaves(page);
    const video = await watchBeside(page, stack.vault, talk, talkNote);
    await playTo(video, 42);
    const before = puts.length;
    // An end drops the entry by its own write, which goes before the hide.
    if (how === "ended") {
      await say(video, { playerState: 0, currentTime: 600 });
      await expect.poll(() => puts.length).toBe(before + 1);
    } else
      await say(video, { playerState: 1, currentTime: 5, videoData: { video_id: "otherVid999" } });
    const settled = puts.length;
    await hide(page);
    await page.reload();
    await editor(page).last().click({ timeout: 15_000 });
    expect(puts.length).toBe(settled);
    expect(await leaves()).toBe(0);
    expect(blocked).toEqual([]);
  });
}

test.describe("on a phone", () => {
  test.use(phone);

  test("#2202 a phone sent to the background while the video plays keeps its second", async ({
    page,
    stack,
  }) => {
    const blocked = await fakeYouTube(page);
    await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
    await vaultWith(stack.vault, { [talk]: talkNote });
    await page.goto(`/?note=${encodeURIComponent(talk)}`);
    const commands = page.getByRole("toolbar", { name: "Commands" });
    await expect(page.getByText("the point.")).toBeVisible({ timeout: 15_000 });
    await commands.getByRole("button", { name: "Run a command by name" }).tap();
    await page
      .getByRole("option", { name: /Watch this note's video beside it/ })
      .first()
      .tap();
    const video = pane(page);
    await expect(video.locator('iframe[title="video"]')).toBeVisible({ timeout: 15_000 });
    await shield(video).tap();
    await expect(shield(video)).toHaveAccessibleName("Pause");
    await say(video, { playerState: 1, currentTime: 42 });
    await hide(page);
    await watching(stack.vault, `${LINKED}: 42`);
    expect(blocked).toEqual([]);
  });
});
