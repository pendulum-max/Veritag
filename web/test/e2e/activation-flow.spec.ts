import { expect, test } from "@playwright/test";

const DEMO_BRAND = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
const DEMO_BATCH = "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";
const DEMO_SERIAL = "CH-2026-000101";
const PREFILLED_SECRET = "DEMO-SECRET-2026-9999";

test.describe("QR scan-to-activation end-to-end flow", () => {
  test("scans QR with pre-filled secret, connects simulated passkey wallet, and activates unit", async ({
    page,
  }) => {
    let capturedActivationBody = null as Record<string, unknown> | null;

    await page.addInitScript(() => {
      // Simulate a non-authenticator headless environment so the explicit WebCrypto fallback is used
      Object.defineProperty(window, "PublicKeyCredential", {
        value: undefined,
        configurable: true,
      });
      if (navigator.credentials) {
        navigator.credentials.get = () =>
          Promise.reject(new DOMException("WebAuthn unavailable", "NotAllowedError"));
      }
    });

    await page.route("**/v1/wallets/passkey", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          stellarSmartAddress: "CC7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO",
          token: "e2e-mock-jwt-token",
        }),
      });
    });

    await page.route("**/v1/activate", async (route) => {
      capturedActivationBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          unitId: "7c4a8d09ca3762af61e59520943dc26494f8941b00112233445566778899aabb",
          sponsoredTxHash: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
        }),
      });
    });

    await page.goto(
      `/v/${DEMO_BRAND}/${DEMO_BATCH}/${DEMO_SERIAL}#s=${encodeURIComponent(PREFILLED_SECRET)}`,
    );

    // 1. Verify authenticity banner & product metadata
    await expect(
      page.getByRole("region", { name: "Product and Manufacturer Details" }).getByText(DEMO_SERIAL, { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("chronos-watches.swiss")).toBeVisible();
    await expect(page.getByRole("dialog").getByText("Claim & Activate Warranty")).toBeVisible();

    // 2. Verify secret was pre-filled from QR URL hash fragment (#s=...)
    const secretInput = page.getByPlaceholder("XXXX-XXXX-XXXX-XXXX");
    await expect(secretInput).toHaveValue(PREFILLED_SECRET);

    // 3. Connect simulated passkey wallet (uses WebCrypto P-256 fallback in headless Chromium)
    await page.getByRole("button", { name: "+ Create Passkey Wallet" }).click();

    const ownerInput = page.getByPlaceholder("G... or C... smart wallet address");
    await expect(ownerInput).toHaveValue(/^C[A-Z0-9]{55}$/);
    await expect(page.getByText(/Passkey smart account deployed & connected:/)).toBeVisible();

    // 4. Confirm on-chain lazy activation
    await page.getByRole("button", { name: "Activate Product & Start Warranty" }).click();
    await expect(page.getByText(/Unit activated on-chain!/)).toBeVisible();
    await expect(page.getByText(/Sponsored Tx: abcdef123456/)).toBeVisible();

    expect(capturedActivationBody).not.toBeNull();
    expect(capturedActivationBody?.brand).toBe(DEMO_BRAND);
    expect(capturedActivationBody?.batchId).toBe(DEMO_BATCH);
    expect(capturedActivationBody?.serial).toBe(DEMO_SERIAL);
    expect(capturedActivationBody?.secret).toBe(PREFILLED_SECRET);
    expect(String(capturedActivationBody?.firstOwner ?? "")).toMatch(/^C[A-Z0-9]{55}$/);
  });

  test("surfaces a clear cancellation error when user cancels passkey prompt", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "PublicKeyCredential", {
        value: function PublicKeyCredential() {},
        configurable: true,
      });
      if (navigator.credentials) {
        navigator.credentials.create = () =>
          Promise.reject(new DOMException("User cancelled passkey prompt", "NotAllowedError"));
      }
    });

    await page.goto(
      `/v/${DEMO_BRAND}/${DEMO_BATCH}/${DEMO_SERIAL}#s=${encodeURIComponent(PREFILLED_SECRET)}`,
    );

    await page.getByRole("button", { name: "+ Create Passkey Wallet" }).click();

    await expect(
      page.getByText(/Passkey creation was cancelled or not allowed/i),
    ).toBeVisible();
    await expect(page.getByPlaceholder("G... or C... smart wallet address")).toHaveValue("");
  });
});
