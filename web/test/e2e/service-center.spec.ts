import { expect, test } from "@playwright/test";

test.describe("Service Center claim resolution E2E flow", () => {
  test("opens claim inspection modal, submits diagnosis notes, and resolves claim", async ({
    page,
  }) => {
    await page.route("**/v1/files", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          hash: "f".repeat(64),
        }),
      });
    });

    await page.route("**/v1/claims/*/resolve", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sponsoredTxHash: "resolvetx1234567890",
        }),
      });
    });

    await page.goto("/service");

    await expect(page.getByText("CH-2026-000101")).toBeVisible();
    await page.getByRole("button", { name: /Inspect & Resolve/i }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await dialog.locator("#claim-outcome-select").selectOption("RepairCompleted");
    await dialog
      .locator("#technician-notes")
      .fill("Replaced balance wheel assembly and verified water resistance.");
    await dialog.locator('button[type="submit"]').click();

    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByText(/resolved Claim #1/i)).toBeVisible();
  });
});
