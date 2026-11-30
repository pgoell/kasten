import type { Page } from "@playwright/test";
import { hold, leader, phone, recordEvents, vaultWith } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";

// The outgoing links panel opened before a listing arrives (#2035).
const NOTES = /\/api\/files$/;
const LINKS = "[[Welcome]]\n[[Long note]]\n[[Nobody wrote this]]\n";
const panel = (page: Page) => page.getByRole("dialog", { name: "Outgoing links" });
const rows = (page: Page) => panel(page).getByRole("option");

/** Puts Links.md in the vault, holds `listing` and loads Links.md by its address. */
async function loadHeld(page: Page, vault: string, listing = NOTES) {
  await vaultWith(vault, { "Links.md": LINKS });
  const release = await hold(page, listing);
  await page.goto("/?note=Links.md");
  await expect(page.locator(".cm-content")).toContainText("Long note", { timeout: 15_000 });
  return release;
}

/** The panel's rows, read once they land: each linked note that exists, and no other, in any rank. */
async function listsTheLinks(page: Page): Promise<void> {
  await expect(rows(page)).toHaveCount(2, { timeout: 15_000 });
  const paths = await rows(page).evaluateAll((each) => each.map((row) => row.dataset.path));
  expect(paths.sort()).toEqual(["Long note.md", "Welcome.md"]);
}

async function focused(page: Page): Promise<void> {
  await expect(page.locator(".cm-content:focus")).toHaveCount(1, { timeout: 15_000 });
}

test("Space g o pressed while the notes listing loads lists the note's links once it arrives", async ({
  page,
  stack,
}) => {
  const release = await loadHeld(page, stack.vault);
  await focused(page);
  await leader(page, "go");
  await release();
  await listsTheLinks(page);
});

test("Space g o pressed while the notes listing fails says so, opens no panel and throws nothing", async ({
  page,
  stack,
}) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const release = await loadHeld(page, stack.vault);
  await focused(page);
  await leader(page, "go");
  const failed = page.waitForEvent("requestfailed", (request) => NOTES.test(request.url()));
  await release(true);
  await failed;
  // The files query takes no retry, so one task on the press's wait has ended.
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  await expect(page.getByText("The list of notes could not be read")).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Space g o pressed again once the notes listing loads lists the links and drops the notice", async ({
  page,
  stack,
}) => {
  const release = await loadHeld(page, stack.vault);
  await focused(page);
  await leader(page, "go");
  await release(true);
  const unread = page.getByText("The list of notes could not be read");
  await expect(unread).toBeVisible({ timeout: 15_000 });
  await page.unroute(NOTES);
  await leader(page, "go");
  await listsTheLinks(page);
  await expect(unread).toHaveCount(0);
});

test("Space g o lists the links at once with the notes listing in and the html listing held", async ({
  page,
  stack,
}) => {
  await loadHeld(page, stack.vault, /\/api\/html$/);
  await focused(page);
  await leader(page, "go");
  await listsTheLinks(page);
});

test("Space g o lists the links at once with every listing in", async ({ page, stack }) => {
  await vaultWith(stack.vault, { "Links.md": LINKS });
  const listed = page.waitForResponse((response) => NOTES.test(response.url()));
  await page.goto("/?note=Links.md");
  await listed;
  await focused(page);
  await leader(page, "go");
  await listsTheLinks(page);
});

test.describe("with vim off", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  });

  test("the palette's Show what this note links to lists the links once the notes listing arrives", async ({
    page,
    stack,
  }) => {
    const release = await loadHeld(page, stack.vault);
    await focused(page);
    await page.keyboard.press("Control+Shift+P");
    await page.getByRole("option", { name: /^Show what this note links to/ }).click();
    await release();
    await listsTheLinks(page);
  });
});

test.describe("on a phone", () => {
  test.use(phone);

  test("a tap on the palette row lists the links once the notes listing arrives", async ({
    page,
    stack,
  }) => {
    const release = await loadHeld(page, stack.vault);
    const commands = page.getByRole("toolbar", { name: "Commands" });
    await commands.getByRole("button", { name: "Run a command by name" }).tap({ timeout: 15_000 });
    await page.getByRole("option", { name: /^Show what this note links to/ }).tap();
    await release();
    await listsTheLinks(page);
  });
});

test("a note made while the notes listing's first read is on its way shows in the file tree (#2155)", async ({
  page,
  stack,
}) => {
  // The vault answers the first listing before the note is made; only the page's sight of it waits.
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let read = () => {};
  const fetched = new Promise<void>((resolve) => (read = resolve));
  await page.route(
    NOTES,
    async (route) => {
      const response = await route.fetch();
      read();
      await gate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const events = await recordEvents(page);
  await vaultWith(stack.vault, { "Links.md": LINKS });
  await page.goto("/?note=Links.md");
  await fetched;
  await focused(page);

  await leader(page, "cf");
  await page.getByRole("dialog", { name: "New note" }).getByRole("combobox").fill("Plans");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Plans", selected: true })).toBeVisible();
  // The vault event for the new note lands on the same held read, so it heals nothing.
  await expect.poll(events).toContain("Plans.md");
  release();

  await expect(page.getByRole("button", { name: "Plans", exact: true })).toBeVisible();
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Holds the page's sight of the first `listing` read, which the vault has already answered, writes
 * `notes` from outside, and lets the read through once the page has heard an event naming `heard` (#2386).
 */
async function writtenDuringFirstRead(
  page: Page,
  vault: string,
  listing: RegExp,
  notes: Record<string, string | Buffer>,
  heard: string,
): Promise<void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let read = () => {};
  const fetched = new Promise<void>((resolve) => (read = resolve));
  await page.route(
    listing,
    async (route) => {
      const response = await route.fetch();
      read();
      await gate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const events = await recordEvents(page);
  await vaultWith(vault, { "Links.md": LINKS });
  await page.goto("/?note=Links.md");
  await fetched;
  await focused(page);
  await vaultWith(vault, notes);
  await expect.poll(events).toContain(heard);
  release();
}

test("a note written from outside while the notes listing's first read is on its way shows in the file tree (#2386)", async ({
  page,
  stack,
}) => {
  await writtenDuringFirstRead(
    page,
    stack.vault,
    NOTES,
    { "Outside.md": "# Outside\n" },
    "Outside.md",
  );
  await expect(page.getByRole("button", { name: "Outside", exact: true })).toBeVisible();
});

test("an image written from outside while the image listing's first read is on its way shows in the file tree (#2386)", async ({
  page,
  stack,
}) => {
  await writtenDuringFirstRead(page, stack.vault, /\/api\/images$/, { "pic.png": PNG }, "listing");
  await expect(page.getByRole("button", { name: "pic.png", exact: true })).toBeVisible();
});
