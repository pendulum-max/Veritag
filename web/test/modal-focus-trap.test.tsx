// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimResolutionModal, type ServiceClaimItem } from "@/components/ClaimResolutionModal";
import { PasskeyOnboardingModal } from "@/components/PasskeyOnboardingModal";
import { QrPrintPreviewModal } from "@/components/QrPrintPreviewModal";
import { RecallAlertModal } from "@/components/RecallAlertModal";
import { WalletSelectModal } from "@/components/WalletSelectModal";
import { I18nProvider } from "@/lib/i18n";
import { WalletProvider } from "@/lib/wallet-context";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getDialogFocusables(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
}

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <I18nProvider>
      <WalletProvider>{ui}</WalletProvider>
    </I18nProvider>,
  );
}

const SAMPLE_CLAIM: ServiceClaimItem = {
  claimId: 42,
  unitId: "unit-abc-123",
  brandDomain: "chronos-watches.swiss",
  serialNumber: "CH-2026-000101",
  warrantyValid: true,
  filedDate: "2026-04-01",
  outcome: "Pending",
  reportHash: "a".repeat(64),
};

describe("#323 Modal focus trapping, Tab cycling, and Escape/backdrop dismissal", () => {
  afterEach(() => {
    cleanup();
  });

  it("WalletSelectModal traps Tab/Shift+Tab focus and dismisses on Escape and backdrop click", () => {
    const onClose = vi.fn();
    renderWithProviders(<WalletSelectModal open={true} onClose={onClose} />);

    const dialog = screen.getByRole("dialog");
    const focusables = getDialogFocusables(dialog);
    expect(focusables.length).toBeGreaterThan(1);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(document.activeElement).toBe(first);

    // Shift+Tab on first cycles to last
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Tab on last cycles back to first
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Backdrop click closes
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("PasskeyOnboardingModal traps Tab/Shift+Tab focus and dismisses on Escape and backdrop click", () => {
    const onClose = vi.fn();
    renderWithProviders(<PasskeyOnboardingModal open={true} onClose={onClose} />);

    const dialog = screen.getByRole("dialog");
    const focusables = getDialogFocusables(dialog);
    expect(focusables.length).toBeGreaterThan(1);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("ClaimResolutionModal traps Tab/Shift+Tab focus and dismisses on Escape and backdrop click", () => {
    const onClose = vi.fn();
    renderWithProviders(
      <ClaimResolutionModal claim={SAMPLE_CLAIM} onClose={onClose} onResolve={vi.fn()} />,
    );

    const dialog = screen.getByRole("dialog");
    const focusables = getDialogFocusables(dialog);
    expect(focusables.length).toBeGreaterThan(1);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("RecallAlertModal traps Tab/Shift+Tab focus, dismisses on Escape, and ignores backdrop click", () => {
    renderWithProviders(
      <RecallAlertModal
        brandDomain="chronos-watches.swiss"
        batchId="batch-001"
        serial="CH-2026-RECALL-19"
      />,
    );

    const dialog = screen.getByRole("dialog");
    const focusables = getDialogFocusables(dialog);
    expect(focusables.length).toBeGreaterThan(1);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Critical recall modal must NOT close on backdrop click
    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Escape acknowledges & closes
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("QrPrintPreviewModal exposes dialog ARIA attributes, traps focus, and dismisses on Escape and backdrop click", () => {
    const onClose = vi.fn();
    renderWithProviders(
      <QrPrintPreviewModal
        items={[
          {
            unitId: "unit-1",
            serial: "SN-001",
            scratchSecret: "SEC-001",
            qrUrl: "https://veritag.example.com/v/brand/batch/SN-001",
          },
        ]}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("qr-print-preview-title");

    const focusables = getDialogFocusables(dialog);
    expect(focusables.length).toBeGreaterThan(1);

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
