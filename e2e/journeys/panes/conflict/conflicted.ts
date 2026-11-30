import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import { openApp, openNote, unstamped } from "../../../harness/app.ts";
import { expect } from "../../../harness/stack.ts";

export const OUTSIDE = "Somebody else wrote this.\n";
export const sign = (page: Page) => page.getByTestId("save-status");
export const typed = (page: Page) => page.locator(".cm-content", { hasText: "typed here" });
export const welcomeFile = (vault: string) => join(vault, "Welcome.md");
export const welcome = (vault: string) => readFile(welcomeFile(vault), "utf8");
export const focused = (page: Page) => page.locator(".cm-content:focus");

/** The text of the editor on screen, or null before it draws. */
export const shown = (page: Page) =>
  page.evaluate(() => {
    type Tiled = { cmTile?: { root: { view: { state: { doc: { toString(): string } } } } } };
    const drawn = [...document.querySelectorAll<HTMLElement>(".cm-content")].find(
      (content) => content.offsetParent !== null,
    );
    return (drawn as Tiled | undefined)?.cmTile?.root.view.state.doc.toString() ?? null;
  });

export const isWelcome = (url: URL) => decodeURIComponent(url.pathname) === "/api/files/Welcome.md";

/** Counts the PUTs of Welcome; `held` keeps each one back until the returned call lets them go. */
export async function puts(page: Page, held = false) {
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

/** Writes a note as another program would, through a hidden file and a rename as vaultWith does: written in place, a read can catch it empty (#2335). */
export async function outside(file: string, text = OUTSIDE): Promise<void> {
  const hidden = join(dirname(file), `.${basename(file)}.tmp`);
  await writeFile(hidden, text);
  await rename(hidden, file);
}

/** The save sign, the conflict diff and the bar's conflict list, each null when not drawn. */
export function conflictBar(page: Page) {
  // One look, no waiting, so all three come from one render (#1937).
  return page.evaluate(() => {
    const first = (id: string) => document.querySelector(`[data-testid="${id}"]`);
    return {
      status: first("save-status")?.getAttribute("aria-label") ?? null,
      diff: first("conflict-diff")?.textContent ?? null,
      listed: first("held-conflict")?.textContent ?? null,
    };
  });
}

interface Conflict {
  /** The text the refused write carried, the buffer's whole text. */
  mine: string;
  /** PUTs of Welcome so far, the held one included. */
  puts: () => number;
}

/** Counts each event about Welcome the page's stream handler has run, on `window.welcomeEvents`. */
export function countWelcomeEvents() {
  const counted = window as unknown as { welcomeEvents: number };
  counted.welcomeEvents = 0;
  const Real = window.EventSource;
  window.EventSource = class extends Real {
    set onmessage(handler: ((message: MessageEvent) => void) | null) {
      super.onmessage = (message: MessageEvent) => {
        handler?.call(this, message);
        if (String(message.data).includes('"Welcome.md"')) counted.welcomeEvents += 1;
      };
    }
    get onmessage() {
      return super.onmessage;
    }
  };
}

export const welcomeEvents = (page: Page) =>
  page.evaluate(() => (window as unknown as { welcomeEvents: number }).welcomeEvents);

/**
 * Welcome typed into, its write held while somebody else writes the file, then let through
 * so the vault refuses it over its base. `first` runs on the open note before the typing.
 * With vim off (`kasten.vim` set before) the typing goes at the end without `Go`.
 */
export async function conflicted(
  page: Page,
  vault: string,
  first?: () => Promise<void>,
  vim = true,
): Promise<Conflict> {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let puts = 0;
  let mine = "";
  let released = false;
  let readsAfter = 0;
  await page.addInitScript(countWelcomeEvents);
  await page.route(isWelcome, async (route) => {
    if (route.request().method() === "GET" && released) readsAfter += 1;
    if (route.request().method() !== "PUT") return route.fallback();
    puts += 1;
    if (puts === 1) mine = route.request().postDataJSON().content;
    await held;
    await route.fallback();
  });
  await openApp(page);
  await openNote(page, "Welcome");
  await first?.();
  if (vim) {
    await page.keyboard.type("Gotyped here");
    await page.keyboard.press("Escape");
  } else {
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\ntyped here");
  }
  await expect.poll(() => puts).toBeGreaterThan(0);
  const events = await welcomeEvents(page);
  await outside(welcomeFile(vault));
  // The stream's event lands before the refusal, as on a quick box: a runner's late one sent reads after the return (#2395).
  await expect.poll(() => welcomeEvents(page), { timeout: 15_000 }).toBeGreaterThan(events);
  released = true;
  release();
  await expect
    .poll(async () => [await sign(page).getAttribute("aria-label"), await welcome(vault)], {
      timeout: 15_000,
    })
    .toEqual(["Changed on disk", OUTSIDE]);
  await expect(typed(page)).toHaveCount(1);
  // The conflict's own read of the vault's side, the last read the outside write causes.
  await expect.poll(() => readsAfter).toBeGreaterThan(0);
  return { mine, puts: () => puts };
}

/** Whether the page's held store still keeps text for Welcome. */
export const stillHeld = (page: Page) =>
  page.evaluate(() => (localStorage.getItem("kasten.held.2") ?? "").includes("Welcome.md"));

/**
 * The bar, the file, the PUT count, whether the buffer holds the typing, and the held store. The
 * file is read without the id and stamps the vault writes into a note's frontmatter.
 */
export async function after(page: Page, vault: string, puts: () => number) {
  return [
    await conflictBar(page),
    unstamped(await welcome(vault)),
    puts(),
    await typed(page).count(),
    await stillHeld(page),
  ];
}

/** The bar's diff as reopened: the vault's text struck, the kept text added. */
export const bothTexts = (vault: string) =>
  expect.stringMatching(new RegExp(`^- ${vault}.*\\+ typed here$`));

export const settled = { status: "Saved", diff: null, listed: null };

/** Presses Escape, then runs `:command`. */
export async function ex(page: Page, command: string) {
  await page.keyboard.press("Escape");
  await page.keyboard.type(`:${command}`);
  await page.keyboard.press("Enter");
}
