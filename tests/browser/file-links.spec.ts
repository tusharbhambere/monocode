import { expect, test, type Page } from "@playwright/test";

const calls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { fileLinkCalls: unknown[] }).fileLinkCalls,
  );
const menu = (page: Page) =>
  page.getByRole("menu", { name: "File link actions" });
const revealLabel =
  /Reveal in Finder|Reveal in File Explorer|Open Containing Folder/;

test.beforeEach(async ({ page }) => {
  await page.goto("/tests/browser/file-links.html");
  await expect(page.getByText("text/markdown")).toBeVisible();
});

for (const [name, find, path] of [
  ["inline path", (page: Page) => page.locator("code", { hasText: "docs/guide.md" }), "app/docs/guide.md"],
  ["Markdown link", (page: Page) => page.locator("a", { hasText: "the guide link" }), "app/docs/guide.md"],
  ["folder", (page: Page) => page.locator("code", { hasText: "app/src/" }), "app/src"],
] as const) {
  test(`right-clicking a ${name} opens its menu without selecting text`, async ({
    page,
  }) => {
    await find(page).click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await expect(menu(page).locator("[data-file-link-path]")).toHaveText(
      `~/work/${path}`,
    );
    // Long enough for the selected-text toolbar to have appeared.
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
    await expect(
      page.getByRole("toolbar", { name: "Selected text actions" }),
    ).toHaveCount(0);

    await menu(page).getByRole("menuitem", { name: revealLabel }).click();
    await expect.poll(() => calls(page)).toEqual([
      { command: "reveal_path", args: { path: `/Users/me/work/${path}` } },
    ]);
  });
}

test("text that only looks like a path is not a link", async ({ page }) => {
  await expect(
    page.locator('code[role="link"]', { hasText: "text/markdown" }),
  ).toHaveCount(0);
});

test("text in a reply can still be selected by dragging", async ({ page }) => {
  const box = (await page.getByText("The guide is").boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + 12, { steps: 5 });
  await page.mouse.up();
  expect(
    await page.evaluate(() => getSelection()?.toString().length),
  ).toBeGreaterThan(3);
});

test("a failed action shows its reason where it can be seen", async ({
  page,
}) => {
  await page.evaluate(() => Object.assign(window, { failFileActions: true }));
  await page
    .locator("code", { hasText: "docs/guide.md" })
    .click({ button: "right" });
  await menu(page).getByRole("menuitem", { name: revealLabel }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Finder did not answer");
  // A transcript fades its edges with a mask, which hides anything outside it.
  expect(
    await alert.evaluate((element) => {
      for (
        let node = element.parentElement;
        node && node !== document.body;
        node = node.parentElement
      )
        if (getComputedStyle(node).maskImage !== "none") return "masked";
      return "visible";
    }),
  ).toBe("visible");
});
