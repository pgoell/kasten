import type { Page } from "@playwright/test";
import {
  noteText,
  phone,
  runCommand,
  TODO_ROW,
  toTodoList,
  vaultWith,
} from "../../../../harness/app.ts";
import { expect, test } from "../../../../harness/stack.ts";

// A view press made while GET /api/files has not answered (#2081): it waits for the listing,
// then writes the views note the listing says is missing, or reads the one that is there.
const NOTE = "02 Projects/Chores.md";
const VIEWS = "99 Misc/01 Config/todo-views.md";
const OWN = "# Views\n\n- soon: due:today\n- doing: /doing\n";
type By = "tap" | "key" | "click";

/** Every GET of the file list held until `release`; the first answers 500 where `fail`. */
async function heldList(
  page: Page,
  vault: string,
  notes: Record<string, string> = {},
  fail = false,
) {
  await vaultWith(vault, { [NOTE]: "- [ ] buy paint\n- [/] rake the leaves\n", ...notes });
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  let first = true;
  await page.route("**/api/files", async (route) => {
    await held;
    const failing = fail && first;
    first = false;
    if (failing) await route.fulfill({ status: 500 });
    else await route.fallback();
  });
  const creates: string[] = [];
  page.on("request", (request) => {
    const path = decodeURIComponent(new URL(request.url()).pathname);
    if (request.method() === "POST" && path === `/api/files/${VIEWS}`) creates.push(path);
  });
  const lists: number[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname === "/api/files") lists.push(r.status());
  });
  return { release, creates, lists };
}

/** Opens the todo pane with the list held: the toolbar on a phone, the palette on a desktop. */
async function openPane(page: Page, by: By, vim: "on" | "off" = "on") {
  await page.addInitScript((mode) => localStorage.setItem("kasten.vim", mode), vim);
  await page.goto("/");
  if (by === "tap") {
    await page.getByRole("button", { name: "Open the todo pane" }).tap({ timeout: 15_000 });
  } else {
    // The first load parses the whole bundle, which takes past 5 s on a loaded box (#1615).
    await expect(page.locator(".cm-content")).toBeVisible({ timeout: 15_000 });
    await runCommand(page, /^Open the todo pane/);
  }
  await toTodoList(page);
  await expect(page.locator(TODO_ROW, { hasText: "rake the leaves" })).toBeVisible();
}

async function press(page: Page, by: By) {
  if (by === "key") await page.keyboard.press("v");
  else if (by === "tap") await page.getByRole("button", { name: "view", exact: true }).tap();
  else await page.getByRole("button", { name: "v view", exact: true }).click();
}

const view = (page: Page) => page.getByTestId("todo-view");
const filter = (page: Page) => page.getByLabel("filter todos");

for (const [by, vim] of [
  ["tap", "on"],
  ["tap", "off"],
  ["key", "on"],
  ["key", "off"],
  ["click", "on"],
] as const) {
  test.describe(by === "tap" ? "on a phone" : "on a desktop", () => {
    if (by === "tap") test.use(phone);

    test(`a ${by} on view with vim ${vim} before the list answers says nothing, then writes the defaults once and shows today`, async ({
      page,
      stack,
    }) => {
      const { release, creates, lists } = await heldList(page, stack.vault);
      await openPane(page, by, vim);
      await press(page, by);
      await expect(view(page)).toBeHidden();
      expect(creates).toEqual([]);
      release();
      await expect(view(page)).toHaveText("today");
      await expect(filter(page)).toHaveValue("due:today");
      await expect
        .poll(() => noteText(stack.vault, VIEWS).catch(() => ""))
        .toContain("- today: due:today");
      // The listing asks again after the create, and that answer writes nothing more.
      await expect.poll(() => lists.filter((status) => status === 200).length).toBeGreaterThan(1);
      expect(creates).toHaveLength(1);
    });
  });
}

test("two presses before the list answers write the views note once and show the second view", async ({
  page,
  stack,
}) => {
  const { release, creates } = await heldList(page, stack.vault);
  await openPane(page, "key");
  await press(page, "key");
  await press(page, "key");
  release();
  await expect(view(page)).toHaveText("doing");
  await expect(filter(page)).toHaveValue("/doing");
  await expect.poll(() => noteText(stack.vault, VIEWS).catch(() => "")).toContain("- doing:");
  expect(creates).toHaveLength(1);
});

test("a press before the list answers in a vault with its own views note shows its first view and writes nothing", async ({
  page,
  stack,
}) => {
  const { release, creates } = await heldList(page, stack.vault, { [VIEWS]: OWN });
  await openPane(page, "key");
  await press(page, "key");
  await expect(view(page)).toBeHidden();
  release();
  await expect(view(page)).toHaveText("soon");
  await expect(filter(page)).toHaveValue("due:today");
  expect(creates).toEqual([]);
  expect(await noteText(stack.vault, VIEWS)).toContain(OWN);
});

test("a list that fails after a press says no views and writes nothing, and a later list writes nothing until the next press", async ({
  page,
  stack,
}) => {
  const { release, creates, lists } = await heldList(page, stack.vault, {}, true);
  await openPane(page, "key");
  await press(page, "key");
  release();
  await expect(view(page)).toHaveText("no views");
  // A write from elsewhere has the listing asked again, and this time it answers.
  await vaultWith(stack.vault, { "02 Projects/Other.md": "# Other\n" });
  await expect.poll(() => lists.includes(200)).toBe(true);
  await expect(page.locator(TODO_ROW, { hasText: "rake the leaves" })).toBeVisible();
  expect(creates).toEqual([]);
  await press(page, "key");
  await expect(view(page)).toHaveText("doing");
  await expect.poll(() => creates.length).toBe(1);
});
