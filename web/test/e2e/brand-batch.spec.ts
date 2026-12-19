import { expect, test } from "@playwright/test";

test.describe("Brand batch commit E2E flow", () => {
  test("commits a new production batch and renders it in the batches table", async ({ page }) => {
    await page.route("**/v1/brands/batches", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            batchId: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
            merkleRoot: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
            sponsoredTxHash: "txhash1234567890",
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ batches: [] }),
      });
    });

    await page.goto("/brand");

    await expect(page.locator("h1")).toBeVisible();
    const form = page.locator("form").first();
    const submitBtn = form.locator('button[type="submit"]');
    await expect(submitBtn).toBeVisible();

    await submitBtn.click();

    await expect(page.getByText(/CH-2026-LOT2/)).toBeVisible();
  });
});
