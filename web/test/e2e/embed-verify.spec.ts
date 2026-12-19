import { expect, test } from "@playwright/test";

const DEMO_BRAND = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
const DEMO_SERIAL = "CH-2026-ACTIVE-04";

test.describe("Embeddable verification widget (/embed/verify/...) E2E flow", () => {
  test("renders the compact authenticity badge for a verified serial", async ({ page }) => {
    await page.goto(
      `/embed/verify/${encodeURIComponent(DEMO_BRAND)}/${encodeURIComponent(DEMO_SERIAL)}`,
    );

    await expect(page.getByText(DEMO_SERIAL)).toBeVisible();
    await expect(page.getByText(/Authentic/i)).toBeVisible();
  });
});
