import { expect, test } from "@playwright/test";

const SAMPLE_UNIT_ID = "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344";
const SAMPLE_REDEEM_CODE = "XFER-55AA-123456";

test.describe("Owner ?redeem= transfer & warranty claim E2E flow", () => {
  test.skip("pre-fills ?redeem= transfer code, redeems ownership, and files a warranty claim", async ({
    page,
  }) => {
    await page.route("**/v1/transfer/redeem", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sponsoredTxHash: "redeemtx1234567890",
        }),
      });
    });

    await page.route("**/v1/claims", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          claimId: 77,
          sponsoredTxHash: "claimtx1234567890",
        }),
      });
    });

    await page.goto(`/owner?redeem=${encodeURIComponent(SAMPLE_REDEEM_CODE)}`);

    // Verify ?redeem= pre-filled the transfer code input
    const codeInput = page.getByPlaceholder("XFER-XXXX-XXXXXX");
    await expect(codeInput).toHaveValue(SAMPLE_REDEEM_CODE);

    // Fill Unit ID and submit redeem form
    await page.getByPlaceholder("64-char hex unit ID").fill(SAMPLE_UNIT_ID);
    await page.getByRole("button", { name: "Redeem & Transfer Ownership" }).click();

    await expect(page.getByText(/redeem_transfer/i)).toBeVisible();

    // File a warranty claim for the owned unit
    await page
      .getByPlaceholder("G...")
      .fill("GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO");
    await page
      .locator("textarea")
      .fill("Watch movement stopped running intermittently after light impact.");
    await page.getByRole("button", { name: /Submit Warranty Claim/i }).click();

    await expect(page.getByText(/Filed warranty claim #77/i)).toBeVisible();
  });
});
