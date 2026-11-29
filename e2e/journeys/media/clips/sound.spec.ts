import type { Locator, Page } from "@playwright/test";
import { leader, openNote, panes, phone, vaultWith } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";

/** A silent 8-bit wav of the given seconds, long enough to play on through a scroll. */
function silence(seconds: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds, 128);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Enough lines that the end of the note sits far past the lines CodeMirror draws around the top. */
const FILLER = Array.from({ length: 400 }, (_, n) => `Line ${n + 1} of the talk's notes.`).join(
  "\n\n",
);

const EMBED = "![](sounds/talk.wav)";

type Vim = "on" | "off";

async function openTalk(page: Page, vault: string, vim: Vim, body = `${EMBED}\n\n${FILLER}\n`) {
  await vaultWith(vault, {
    "sounds/talk.wav": silence(60),
    "01 Notes/Talk.md": `# Talk\n\n${body}`,
  });
  await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
  await page.goto(`/?note=${encodeURIComponent("01 Notes/Talk.md")}`);
  await expect(page.locator(".cm-content")).toContainText("Talk", { timeout: 15_000 });
  // To the heading, so the cursor does not rest on the embed's line and show its source.
  await page.locator(".cm-content").first().focus();
  await page.keyboard.press(vim === "on" ? "Escape" : "Control+Home");
  if (vim === "on") await page.keyboard.type("gg");
}

/** Scrolls the note by the wheel over it, as a swipe or a trackpad would, to its end or its top. */
async function scrollPane(scroller: Locator, end: boolean): Promise<void> {
  const box = await scroller.boundingBox();
  if (box === null) throw new Error("the note's scroller is not on screen");
  const page = scroller.page();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let n = 0; n < 4; n += 1) await page.mouse.wheel(0, end ? 40_000 : -40_000);
}

/** Plays the first drawn player and keeps a handle on its element as `window.sound`. */
async function play(audio: Locator): Promise<void> {
  await audio.evaluate(async (element: HTMLAudioElement) => {
    element.muted = true;
    await element.play();
    (window as unknown as { sound: HTMLAudioElement }).sound = element;
  });
}

const kept = (page: Page) =>
  page.evaluate(() => {
    const sound = (window as unknown as { sound: HTMLAudioElement }).sound;
    return { paused: sound.paused, time: sound.currentTime };
  });

/** To the note's end and back to its top: by keys on a desktop, by scrolling the note on a phone. */
async function scroll(page: Page, vim: Vim, to: "end" | "top"): Promise<void> {
  if (page.viewportSize()?.width === phone.viewport.width) {
    await scrollPane(page.locator(".cm-scroller").first(), to === "end");
    return;
  }
  await page.locator(".cm-content").first().focus();
  if (vim === "on") {
    await page.keyboard.press("Escape");
    await page.keyboard.type(to === "end" ? "G" : "gg");
  } else {
    await page.keyboard.press(to === "end" ? "Control+End" : "Control+Home");
  }
}

for (const width of ["desktop", "phone"] as const) {
  test.describe(width, () => {
    if (width === "phone") test.use(phone);
    for (const vim of ["on", "off"] as const) {
      test(`a playing sound plays on scrolled out of the drawn lines and comes back at its place, vim ${vim}`, async ({
        page,
        stack,
      }) => {
        await openTalk(page, stack.vault, vim);
        const audio = page.locator(".cm-content audio.cm-audio");
        await play(audio);

        await scroll(page, vim, "end");
        await expect(page.locator(".cm-content")).toContainText("Line 400 of");
        // Out of the lines CodeMirror draws, not just off the screen.
        await expect(audio).toHaveCount(0);
        const left = (await kept(page)).time;
        await expect.poll(async () => (await kept(page)).time).toBeGreaterThan(left + 0.5);
        expect((await kept(page)).paused).toBe(false);

        await scroll(page, vim, "top");
        await expect(audio).toHaveCount(1);
        expect(
          await audio.evaluate(
            (element) => (window as unknown as { sound: Element }).sound === element,
          ),
        ).toBe(true);
        await expect(audio).toHaveJSProperty("paused", false);
        expect(
          await audio.evaluate((element: HTMLAudioElement) => element.currentTime),
        ).toBeGreaterThan(left);
      });
    }
  });
}

test("a paused sound keeps its place through a scroll away and back", async ({ page, stack }) => {
  await openTalk(page, stack.vault, "on");
  const audio = page.locator(".cm-content audio.cm-audio");
  await audio.evaluate(async (element: HTMLAudioElement) => {
    element.muted = true;
    await element.play();
    element.pause();
    await new Promise((done) => {
      element.addEventListener("seeked", done, { once: true });
      element.currentTime = 7;
    });
  });

  await scroll(page, "on", "end");
  await expect(audio).toHaveCount(0);
  await scroll(page, "on", "top");

  await expect(audio).toHaveJSProperty("paused", true);
  expect(await audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeCloseTo(
    7,
    0,
  );
});

for (const how of ["on its line", "from the heading"] as const) {
  test(`deleting a playing sound's embed ${how} stops it, with no player left playing unseen`, async ({
    page,
    stack,
  }) => {
    await openTalk(page, stack.vault, "on");
    const audio = page.locator(".cm-content audio.cm-audio");
    await play(audio);

    await page.locator(".cm-content").focus();
    await page.keyboard.press("Escape");
    if (how === "on its line") {
      // Vim's search lands on the embed's line, which shows its source and drops the player first.
      await page.keyboard.type("/sounds");
      await page.keyboard.press("Enter");
      await page.keyboard.type("dd");
    } else {
      // From the heading, so the player is still drawn when its line goes.
      await page.keyboard.type("ggd3j");
    }

    await expect(page.locator(".cm-content")).not.toContainText("talk.wav");
    if (how === "from the heading")
      await expect(page.locator(".cm-content")).not.toContainText("Talk");
    await expect.poll(async () => (await kept(page)).paused).toBe(true);
    await expect(page.locator(".cm-editor audio")).toHaveCount(0);
  });
}

for (const where of ["on screen", "scrolled away"] as const) {
  test(`leaving the note stops a sound playing ${where}`, async ({ page, stack }) => {
    await openTalk(page, stack.vault, "on");
    const audio = page.locator(".cm-content audio.cm-audio");
    await play(audio);
    if (where === "scrolled away") {
      await scroll(page, "on", "end");
      await expect(audio).toHaveCount(0);
    }

    await openNote(page, "Welcome");

    await expect(page.locator(".cm-content")).toContainText("front door");
    await expect.poll(async () => (await kept(page)).paused).toBe(true);
  });
}

test("a sound plays on through typing elsewhere in the note", async ({ page, stack }) => {
  await openTalk(page, stack.vault, "off");
  const audio = page.locator(".cm-content audio.cm-audio");
  await play(audio);

  await page.getByText("Line 2 of", { exact: false }).click();
  await page.keyboard.type(" more");

  await expect(page.locator(".cm-content")).toContainText("notes. more");
  expect(
    await audio.evaluate((element) => (window as unknown as { sound: Element }).sound === element),
  ).toBe(true);
  await expect(audio).toHaveJSProperty("paused", false);
});

test("two players of one file share the running sound: whichever is drawn shows it", async ({
  page,
  stack,
}) => {
  await openTalk(page, stack.vault, "on", `${EMBED}\n\n${FILLER}\n\n${EMBED}\n`);
  const audio = page.locator(".cm-content audio.cm-audio");
  await play(audio);
  const mine = (element: Element) => (window as unknown as { sound: Element }).sound === element;

  await scroll(page, "on", "end");
  await expect(audio).toHaveCount(1);
  await expect.poll(() => audio.evaluate(mine)).toBe(true);
  await expect(audio).toHaveJSProperty("paused", false);

  await scroll(page, "on", "top");
  await expect(audio).toHaveCount(1);
  await expect.poll(() => audio.evaluate(mine)).toBe(true);
  await expect(audio).toHaveJSProperty("paused", false);
  await expect(page.locator(".cm-editor audio")).toHaveCount(1);
});

test("the same sound in two panes plays in the one it was started in alone", async ({
  page,
  stack,
}) => {
  await openTalk(page, stack.vault, "on");
  await page.locator(".cm-content").focus();
  await page.keyboard.press("Escape");
  await leader(page, "%");
  await expect(page.locator(".cm-editor")).toHaveCount(2);
  await openNote(page, "Talk");
  const editor = (pane: number) => panes(page).nth(pane).locator(".cm-editor:visible");
  const first = editor(0).locator(".cm-content audio.cm-audio");
  const second = editor(1).locator(".cm-content audio.cm-audio");
  await expect(second).toHaveCount(1);
  await play(first);

  // The pane holding the playing one scrolls away and back; the other pane's player stays its own.
  await scrollPane(editor(0).locator(".cm-scroller"), true);
  await expect(first).toHaveCount(0);
  await expect(second).toHaveJSProperty("paused", true);
  await expect(second).toHaveJSProperty("currentTime", 0);
  await scrollPane(editor(0).locator(".cm-scroller"), false);
  await expect(first).toHaveJSProperty("paused", false);
  await expect(second).toHaveJSProperty("paused", true);
});

test("a deck of a thousand sounds reads none of them through a scroll to its end and back", async ({
  page,
  stack,
}) => {
  const cards = Array.from({ length: 1000 }, (_, n) => `card ${n}\n\n![](deck/w${n}.wav)`);
  await vaultWith(
    stack.vault,
    Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [`deck/w${n}.wav`, silence(1)])),
  );
  const fetched: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/assets/deck/")) fetched.push(request.url());
  });
  await openTalk(page, stack.vault, "on", `${cards.join("\n\n")}\n`);

  await scroll(page, "on", "end");
  await expect(page.locator(".cm-content")).toContainText("card 999");
  await scroll(page, "on", "top");
  await expect(page.locator(".cm-content")).toContainText("card 0");

  expect(fetched).toEqual([]);
});
