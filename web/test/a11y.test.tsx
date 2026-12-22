// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("canvas-confetti", () => ({
  default: {
    create: vi.fn(() => Object.assign(vi.fn(), { reset: vi.fn() })),
  },
}));

import { ActivationDrawer } from "@/components/ActivationDrawer";
import { BatchUploadWizard } from "@/components/BatchUploadWizard";
import { ClaimResolutionModal, type ServiceClaimItem } from "@/components/ClaimResolutionModal";
import { EmbedBadge } from "@/components/EmbedBadge";
import { Navbar } from "@/components/Navbar";
import { PasskeyOnboardingModal } from "@/components/PasskeyOnboardingModal";
import { ProvenanceTimeline } from "@/components/ProvenanceTimeline";
import { QrPrintPreviewModal } from "@/components/QrPrintPreviewModal";
import { QrScanner } from "@/components/QrScanner";
import { RecallAlertModal } from "@/components/RecallAlertModal";
import { SerialSearchBar } from "@/components/SerialSearchBar";
import { StatusBanner } from "@/components/StatusBanner";
import { WalletSelectModal } from "@/components/WalletSelectModal";
import { WarrantyClaimForm } from "@/components/WarrantyClaimForm";
import { I18nProvider } from "@/lib/i18n";
import type { VerificationSummary } from "@/lib/stellar";
import { WalletProvider } from "@/lib/wallet-context";

async function expectNoSeriousOrCriticalViolations(container: HTMLElement) {
  const results = await axe.run(container);
  const seriousOrCritical = results.violations.filter(
    (v) => v.impact === "critical" || v.impact === "serious",
  );
  expect(seriousOrCritical).toEqual([]);
}

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <I18nProvider>
      <WalletProvider>{ui}</WalletProvider>
    </I18nProvider>,
  );
}

const SAMPLE_CLAIM: ServiceClaimItem = {
  claimId: 1,
  unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
  brandDomain: "chronos-watches.swiss",
  serialNumber: "CH-2026-000101",
  warrantyValid: true,
  filedDate: "2026-11-05",
  outcome: "Pending",
  reportHash: "a".repeat(64),
};

const SAMPLE_SUMMARY: VerificationSummary = {
  authentic: true,
  status: "AuthenticActive",
  unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
  brand: {
    address: "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO",
    domain: "chronos-watches.swiss",
    verified: true,
  },
  batch: {
    batchId: "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
    merkleRoot: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    warrantyMonths: 24,
    recalled: false,
  },
  unit: {
    ownerAnonymized: "G...YP2JO",
    status: "Active",
    activatedAt: Math.floor(Date.now() / 1000) - 86_400,
    warrantyExpiry: Math.floor(Date.now() / 1000) + 86_400 * 365,
    warrantyValid: true,
    claimsUsed: 0,
    duplicateAttempts: 0,
    ownershipTransfers: 0,
  },
  scanCount: 1,
  suspiciousScanVolume: false,
  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  ledgerSequence: 12345,
  source: "demo-preview",
};

describe("#324 Automated axe-core accessibility checks", () => {
  afterEach(() => {
    cleanup();
  });

  it("WalletSelectModal (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <WalletSelectModal open={true} onClose={vi.fn()} />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("PasskeyOnboardingModal (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <PasskeyOnboardingModal open={true} onClose={vi.fn()} />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("ClaimResolutionModal (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <ClaimResolutionModal claim={SAMPLE_CLAIM} onClose={vi.fn()} onResolve={vi.fn()} />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("RecallAlertModal (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <RecallAlertModal
        brandDomain="chronos-watches.swiss"
        batchId="batch-001"
        serial="CH-2026-RECALL-19"
      />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("QrPrintPreviewModal (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <QrPrintPreviewModal
        items={[
          {
            unitId: "unit-1",
            serial: "SN-001",
            scratchSecret: "SEC-001",
            qrUrl: "https://veritag.example.com/v/brand/batch/SN-001",
          },
        ]}
        onClose={vi.fn()}
      />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("ActivationDrawer (open) has zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <ActivationDrawer
        brand="GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO"
        batchId="6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b"
        serial="CH-2026-000101"
        defaultOpen={true}
      />,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("Forms (WarrantyClaimForm, BatchUploadWizard, SerialSearchBar) have zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <main>
        <WarrantyClaimForm
          units={[
            {
              unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
              model: "Chronos Diver 300M",
              serial: "CH-2026-ACTIVE-04",
            },
          ]}
        />
        <BatchUploadWizard onCommit={vi.fn()} />
        <SerialSearchBar suggestions={[]} onSearch={vi.fn()} onSelectSuggestion={vi.fn()} />
      </main>,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });

  it("Navbar, QrScanner, StatusBanner, ProvenanceTimeline, and EmbedBadge have zero critical or serious axe-core violations", async () => {
    const { container } = renderWithProviders(
      <div>
        <Navbar />
        <main>
          <QrScanner />
          <StatusBanner status="AuthenticActive" isFirstActivation={false} />
          <ProvenanceTimeline
            events={[
              {
                id: "evt-1",
                type: "unit_activated",
                ledger: 12345,
                txHash: "abcdef123456",
                finalized: true,
                createdAt: "2026-03-01T10:00:00Z",
                data: {},
              },
            ]}
          />
          <EmbedBadge
            summary={SAMPLE_SUMMARY}
            brand="GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO"
            serial="CH-2026-ACTIVE-04"
          />
        </main>
      </div>,
    );
    await expectNoSeriousOrCriticalViolations(container);
  });
});
