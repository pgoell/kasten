import { phone } from "../../../../harness/app.ts";
import { expect, test } from "../../../../harness/stack.ts";
import { trends, weeks } from "../log.ts";

// Day 10 holds weight only, day 12's 0 ml line is no entry and day 13 is food only: none is a water day.
const DAYS = {
  3: ["- ⚖ 71 kg"],
  4: ["- 🍽 🔥 2000 kcal 🥩 80 g"],
  9: ["- 💧 1000 ml"],
  10: ["- ⚖ 70 kg"],
  11: ["- 💧 0.04 ml"],
  12: ["- 💧 0 ml", "- ⚖ 72 kg"],
  13: ["- 🍽 🔥 1800 kcal 🥩 90 g"],
};

for (const width of ["desktop", "phone"]) {
  test.describe(width, () => {
    if (width === "phone") test.use(phone);

    test("#2382 the By week Water column averages over the week's days with a water line, — for a week with none", async ({
      page,
      stack,
    }) => {
      const pane = await trends(page, stack.vault, DAYS, {
        span: "30d",
        narrow: width === "phone",
      });
      await expect
        .poll(() => weeks(pane).then((rows) => rows.slice(0, 3)), { timeout: 15_000 })
        .toEqual([
          ["Week", "kcal", "Protein", "Water", "Weight", "Days"],
          ["Nov 9", "1,800", "90", "500", "71.0", "5 of 7"],
          ["Nov 2", "2,000", "80", "—", "71.0", "2 of 7"],
        ]);
    });
  });
}

test("#2382 the Water column reads water lines when the config names no water kind", async ({
  page,
  stack,
}) => {
  const config = "- ⚖ weight: kg, last\n";
  const pane = await trends(
    page,
    stack.vault,
    { 9: ["- 💧 600 ml"], 10: ["- ⚖ 70 kg"] },
    { config, span: "30d" },
  );
  await expect
    .poll(() => weeks(pane).then((rows) => rows.slice(0, 2)), { timeout: 15_000 })
    .toEqual([
      ["Week", "kcal", "Protein", "Water", "Weight", "Days"],
      ["Nov 9", "—", "—", "600", "70.0", "2 of 7"],
    ]);
});
