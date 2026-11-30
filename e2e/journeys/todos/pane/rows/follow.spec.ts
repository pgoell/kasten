import type { Page } from "@playwright/test";
import {
  cursorTo,
  openApp,
  openTodoList,
  phone,
  runCommand,
  TODO_ROW,
  tapTodoList,
  today,
  toTodoList,
  vaultWith,
} from "../../../../harness/app.ts";
import { expect, test } from "../../../../harness/stack.ts";

// #2089: a store write from elsewhere moves the edited todo into another group, which mounts a new input.
const NOTE = "02 Projects/Orchard.md";
const LINES = ["- [ ] water the plums", "- [ ] rake the leaves"];
const draft = (page: Page) => page.getByLabel("edit line");
const fold = (page: Page) => page.getByRole("button", { name: /^Done this week/ });
/** The heading of the group the edit line is drawn in. */
const groupOf = (page: Page) => draft(page).locator("xpath=ancestor::div[h3][1]/h3");

type Row = { id: string; words: string; state: string; version: number };
async function rowOf(url: string, words: string): Promise<Row> {
  const all: Row[] = await (await fetch(`${url}/api/todos/rows`)).json();
  return all.find((one) => one.words.includes(words)) as Row;
}

/** A write from elsewhere, as the agent's todo tools or another tab send it. */
async function elsewhere(url: string, words: string, how: "today" | "done") {
  const { id, version } = await rowOf(url, words);
  const [path, body] =
    how === "today"
      ? [`/api/todos/${id}`, { version, planned: today() }]
      : [`/api/todos/${id}/state`, { state: "done" }];
  const sent = await fetch(`${url}${path}`, {
    method: how === "today" ? "PATCH" : "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  expect(sent.status, await sent.text()).toBe(200);
}

/** The pane over Orchard, the edit line open on the plums and the caret after "water the ". */
async function editing(page: Page, vault: string, kind: "on" | "off" | "phone") {
  if (kind === "off") await page.addInitScript(() => localStorage.setItem("kasten.vim", "off"));
  await vaultWith(vault, { [NOTE]: `# Orchard\n\n${LINES.join("\n")}\n` });
  // A phone draws no file tree, which openApp waits for.
  if (kind === "phone") await page.goto("/");
  else await openApp(page);
  if (kind === "phone") await tapTodoList(page);
  else if (kind === "on") await openTodoList(page);
  else {
    await runCommand(page, /^Open the todo pane/);
    await toTodoList(page);
  }
  await expect(page.locator(TODO_ROW, { hasText: "rake the leaves" })).toBeVisible();
  if (kind === "phone") {
    await page.getByRole("button", { name: "more for water the plums" }).tap();
    await page.getByRole("button", { name: "edit water the plums", exact: true }).tap();
  } else {
    await cursorTo(page, "water the plums");
    await page.keyboard.press("i");
  }
  await expect(draft(page)).toBeFocused();
  await page.keyboard.press("Home");
  for (const _ of "- [ ] water the ") await page.keyboard.press("ArrowRight");
  await page.keyboard.type("red ");
}

for (const kind of ["on", "off", "phone"] as const)
  test.describe(kind === "phone" ? "on a phone" : `vim ${kind}`, () => {
    if (kind === "phone") test.use(phone);

    test("#2089 an edit whose todo moves under another heading keeps the focus, the caret and the keys typed after", async ({
      page,
      stack,
    }) => {
      await editing(page, stack.vault, kind);
      await expect(groupOf(page)).toHaveText(/^Later/);
      await elsewhere(stack.url, "water the plums", "today");
      await expect(groupOf(page)).toHaveText(/^Today/);
      // Keys only, never fill or focus: either would put the focus back and hide the fault.
      await page.keyboard.type("ripe ");
      await expect(draft(page)).toHaveValue(/^- \[ \] water the red ripe plums /);
      await expect(draft(page)).toBeFocused();
    });

    test("#2089 an edit whose todo is done elsewhere opens the Done this week fold and keeps its input there", async ({
      page,
      stack,
    }) => {
      await editing(page, stack.vault, kind);
      await expect(fold(page)).toHaveCount(0);
      await elsewhere(stack.url, "water the plums", "done");
      await expect(fold(page)).toHaveAttribute("aria-expanded", "true");
      await expect(groupOf(page)).toHaveText(/^›Done this week/);
      await page.keyboard.type("ripe ");
      await expect(draft(page)).toHaveValue(/^- \[ \] water the red ripe plums /);
      await expect(draft(page)).toBeFocused();
    });
  });

test("#2089 Enter after the move is refused once as changed, then writes the followed todo and no other", async ({
  page,
  stack,
}) => {
  await editing(page, stack.vault, "on");
  await elsewhere(stack.url, "water the plums", "today");
  await expect(groupOf(page)).toHaveText(/^Today/);
  await page.keyboard.type("ripe ");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("notice")).toHaveText(/^Nothing moved: kt-\w+ changed since/);
  await expect(draft(page)).toHaveValue(/^- \[ \] water the red ripe plums /);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await rowOf(stack.url, "plums")).words).toContain("red ripe");
  expect((await rowOf(stack.url, "rake the leaves")).words).toBe("rake the leaves");
});

test("#2089 Enter in the fold is refused once, then writes the line as typed, which opens the todo again", async ({
  page,
  stack,
}) => {
  await editing(page, stack.vault, "on");
  await elsewhere(stack.url, "water the plums", "done");
  await expect(groupOf(page)).toHaveText(/^›Done this week/);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("notice")).toHaveText(/^Nothing moved: kt-\w+ changed since/);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await rowOf(stack.url, "plums")).state).toBe("open");
  expect((await rowOf(stack.url, "plums")).words).toBe("water the red plums");
});

test("#2089 Escape after the move gives the keys back to the list", async ({ page, stack }) => {
  await editing(page, stack.vault, "on");
  await elsewhere(stack.url, "water the plums", "today");
  await expect(groupOf(page)).toHaveText(/^Today/);
  await page.keyboard.press("Escape");
  await expect(draft(page)).toHaveCount(0);
  await expect(page.locator(`${TODO_ROW}:focus`)).toHaveCount(1);
  await page.keyboard.press("j");
  await expect(page.locator(`${TODO_ROW}:focus`)).toHaveCount(1);
});

test("#2089 a tap that closes the fold while the edit sits in it leaves the fold open and the edit there, and the fold folds once the edit ends", async ({
  page,
  stack,
}) => {
  await editing(page, stack.vault, "on");
  await elsewhere(stack.url, "water the plums", "done");
  await expect(groupOf(page)).toHaveText(/^›Done this week/);
  await fold(page).click();
  await expect(fold(page)).toHaveAttribute("aria-expanded", "true");
  await expect(draft(page)).toHaveValue(/^- \[ \] water the red plums /);
  await draft(page).focus();
  await page.keyboard.press("Escape");
  await expect(draft(page)).toHaveCount(0);
  await expect(fold(page)).toHaveAttribute("aria-expanded", "false");
});

test("#2089 i on a done row in the open fold turns it into its line, keys in it, and a tap leaves the fold open", async ({
  page,
  stack,
}) => {
  await vaultWith(stack.vault, { [NOTE]: `# Orchard\n\n- [x] pick the beans ✅ ${today()}\n` });
  await openApp(page);
  await openTodoList(page);
  await fold(page).click();
  await expect(page.locator(TODO_ROW, { hasText: "pick the beans" })).toBeVisible();
  await page.locator("section[aria-label=Todos]:not(:has(section))").focus();
  await cursorTo(page, "pick the beans");
  await page.keyboard.press("i");
  await expect(draft(page)).toBeFocused();
  await page.keyboard.type("!");
  await expect(draft(page)).toHaveValue(/!$/);
  await fold(page).click();
  await draft(page).focus();
  await page.keyboard.press("Escape");
  await expect(fold(page)).toHaveAttribute("aria-expanded", "true");
});

test("#2089 a todo written above it in the same note leaves the edit on its own todo", async ({
  page,
  stack,
}) => {
  await editing(page, stack.vault, "on");
  const lines = ["- [ ] water the roses", ...LINES];
  await vaultWith(stack.vault, { [NOTE]: `# Orchard\n\n${lines.join("\n")}\n` });
  await expect(page.locator(TODO_ROW, { hasText: "water the roses" })).toBeVisible();
  await page.keyboard.type("ripe ");
  await expect(draft(page)).toHaveValue(/^- \[ \] water the red ripe plums /);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await rowOf(stack.url, "plums")).words).toContain("red ripe");
  expect((await rowOf(stack.url, "roses")).words).toBe("water the roses");
});
