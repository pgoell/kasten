import type { Page } from "@playwright/test";
import { listLines, openLists, phone } from "../../../harness/app.ts";
import { expect, test } from "../../../harness/stack.ts";

const box = (at: Page, name: string) => at.getByRole("checkbox", { name, exact: true });
const undoBar = (page: Page) => page.getByRole("button", { name: "Rückgängig" });
const queued = (page: Page) => page.evaluate(() => localStorage.getItem("kasten.lists.queue"));

/** Opens an item's words, as a tap or a click, and presses Löschen: the delete now waits for Rückgängig. */
async function deleteFirst(page: Page, words: string, touch: boolean): Promise<void> {
  const open = page.getByRole("button", { name: `${words} bearbeiten` }).first();
  const press = page.getByRole("button", { name: "Löschen", exact: true });
  if (touch) {
    await open.tap();
    await press.tap();
  } else {
    await open.click();
    await press.click();
  }
  await expect(undoBar(page)).toBeVisible();
}

/**
 * Makes the page hidden, as a phone's tab switcher or another app does; headless Chromium never goes hidden itself.
 * Answers the queue read in the same turn, before the drain can send and empty it.
 */
const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    return localStorage.getItem("kasten.lists.queue");
  });

for (const touch of [true, false]) {
  test.describe(touch ? "on a phone, by touch" : "on a desktop, by mouse", () => {
    if (touch) test.use(phone);

    test("#2055 a delete still waiting for Rückgängig stays deleted through a reload, and goes once", async ({
      page,
      stack,
    }) => {
      await openLists(page, stack.vault, "- [ ] Milch\n- [ ] Milch\n- [ ] Brot\n");
      await deleteFirst(page, "Milch", touch);
      // Still inside the 5 s: nothing has gone out yet.
      expect(await listLines(stack.vault)).toEqual(["- [ ] Milch", "- [ ] Milch", "- [ ] Brot"]);

      await page.reload();
      await expect(box(page, "Brot")).toBeVisible();
      await expect.poll(() => listLines(stack.vault)).toEqual(["- [ ] Milch", "- [ ] Brot"]);
      await expect.poll(() => queued(page)).toBe("[]");
      // Sent once: a second delete of the same words would have taken the other Milch.
      expect(await listLines(stack.vault)).toEqual(["- [ ] Milch", "- [ ] Brot"]);
      await expect(page.getByRole("checkbox", { name: "Milch", exact: true })).toHaveCount(1);
    });

    test("#2055 Rückgängig inside the 5 s brings the item back and sends no delete, and a delete left alone goes after 5 s", async ({
      page,
      stack,
    }) => {
      const deletes: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/delete")) deletes.push(request.url());
      });
      await page.clock.install();
      await openLists(page, stack.vault, "- [ ] Milch\n- [ ] Brot\n");

      await deleteFirst(page, "Milch", touch);
      await expect(box(page, "Milch")).toHaveCount(0);
      if (touch) await undoBar(page).tap();
      else await undoBar(page).click();
      await expect(box(page, "Milch")).toBeVisible();
      await page.clock.runFor(6_000);
      expect(deletes).toEqual([]);
      expect(await listLines(stack.vault)).toEqual(["- [ ] Milch", "- [ ] Brot"]);

      await deleteFirst(page, "Milch", touch);
      await page.clock.runFor(4_000);
      expect(await listLines(stack.vault)).toEqual(["- [ ] Milch", "- [ ] Brot"]);
      await page.clock.runFor(1_500);
      await expect(undoBar(page)).toBeHidden();
      await expect.poll(() => listLines(stack.vault)).toEqual(["- [ ] Brot"]);
      expect(deletes).toHaveLength(1);
    });
  });
}

test.describe("on a phone, leaving the page", () => {
  test.use(phone);

  test("#2055 a page gone hidden inside the 5 s sends its waiting delete at once, as a closed hidden tab fires nothing more", async ({
    page,
    stack,
  }) => {
    await page.clock.install();
    await openLists(page, stack.vault, "- [ ] Milch\n- [ ] Brot\n");
    await deleteFirst(page, "Milch", true);

    // Into the queue at once, before any pagehide, and the bar goes with it.
    expect(await hide(page)).toContain('"kind":"delete"');
    await expect(undoBar(page)).toBeHidden();
    await expect.poll(() => listLines(stack.vault)).toEqual(["- [ ] Brot"]);
  });
});

test.describe("on a phone", () => {
  test.use(phone);

  test("a row tapped where it stood while a tick was out is still that row once the tick lands (#2267)", async ({
    page,
    stack,
  }) => {
    await openLists(
      page,
      stack.vault,
      "- [x] Eier ✅ 2026-11-01\n- [x] Zitronen ✅ 2026-11-02\n- [ ] Brot\n",
    );
    let land = () => {};
    const held = new Promise<void>((resolve) => {
      land = resolve;
    });
    await page.route("**/share/lists/Einkauf/tick", async (route) => {
      await held;
      await route.continue();
    });
    const sending = page.getByText("Wird gesendet");
    const banner = page.getByRole("banner");
    await expect(sending).toBeHidden();
    const idle = await banner.boundingBox();

    await box(page, "Brot").tap();
    await expect(sending).toBeVisible();
    expect((await banner.boundingBox())?.height).toBe(idle?.height);
    const eier = await box(page, "Eier").boundingBox();
    if (eier === null) throw new Error("Eier's tick is not on screen");
    land();
    await expect(sending).toBeHidden();
    await expect
      .poll(() => listLines(stack.vault))
      .toContainEqual(expect.stringMatching(/^- \[x\] Brot/));

    // The finger comes down where Eier stood while the tick was out.
    await page.touchscreen.tap(eier.x + eier.width / 2, eier.y + eier.height / 2);
    await expect(box(page, "Eier")).toHaveAttribute("aria-checked", "false");
    await expect.poll(() => listLines(stack.vault)).toContain("- [ ] Eier");
    expect(await listLines(stack.vault)).toContainEqual(expect.stringMatching(/^- \[x\] Zitronen/));
  });
});
