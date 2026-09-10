import { test, expect } from "@playwright/test";

/**
 * wa-sqlite empty blob binding in a browser.
 */
test.describe("wa-sqlite empty-blob binding", () => {
  test("binding a zero-length blob stores SQL NULL, not an empty blob", async ({ page }) => {
    await page.goto("/blob-null.html");
    await expect(page.getByTestId("result")).not.toHaveText("running…");

    const text = await page.getByTestId("result").textContent();
    const result: unknown = JSON.parse(text ?? "null");

    expect(result).toEqual({
      empty: { ty: "null", len: null },
      full: { ty: "blob", len: 3 },
    });
  });
});
