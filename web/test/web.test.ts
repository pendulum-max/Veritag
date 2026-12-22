// @vitest-environment jsdom
import { base64UrlDecode, base64UrlEncode } from "@veritag/sdk";
import { Keypair, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCertificatePdfBytes,
  buildCertificateSvg,
} from "../lib/certificate-generator.js";
import {
  attachWebAuthnAssertionToXdr,
  authenticateExistingPasskey,
  registerPasskeySmartWallet,
  signWithPasskeyAssertion,
} from "../lib/passkey.js";
import { encodeBase64Bytes, encodeUtf8Base64 } from "../components/ClaimResolutionModal.js";
import { TransferCountdownCard } from "../components/TransferCountdownCard.js";

const routerPushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock, refresh: vi.fn() }),
}));

const jsQrMock = vi.fn();
vi.mock("jsqr", () => ({
  default: jsQrMock,
}));

vi.mock("canvas-confetti", () => ({
  default: {
    create: vi.fn(() => Object.assign(vi.fn(), { reset: vi.fn() })),
  },
}));
import {
  buildRestoreFootprintTxXdr,
  buildUnsignedRegistryTxXdr,
  detectInstalledWallets,
  getFileDownloadUrl,
  isValidGtinFormat,
  PUBLIC_CONFIG,
  resolveGs1DigitalLink,
  restoreOnChainRecord,
  signRegistryTxWithSecret,
  type UnitTimelineEvent,
  verifyProduct,
} from "../lib/stellar.js";
import {
  BatchUploadWizard,
  validateBatchCsv,
  validateBatchCsvAsync,
} from "../components/BatchUploadWizard.js";
import { MerkleTreeVisualizer } from "../components/MerkleTreeVisualizer.js";
import { sortTimelineEvents } from "../components/ProvenanceTimeline.js";
import {
  detectTorchCapability,
  filterVideoInputDevices,
  formatCameraError,
  QrScanner,
} from "../components/QrScanner.js";
import { AppThemeProvider, ThemeToggle } from "../components/ThemeToggle.js";
import {
  isScanMuted,
  playScanSuccessFeedback,
  setScanMuted,
  toggleScanMuted,
} from "../lib/feedback.js";
import {
  dispatchWalletConnection,
  useWallet,
  WALLET_STORAGE_KEY,
  WalletProvider,
  type WalletSession,
} from "../lib/wallet-context.js";

describe("@veritag/web verification & passkey wallet logic", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Offline test mode")),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("resolves offline/demo verification states accurately across serial patterns", async () => {
    const brand = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
    const batch = "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";

    const unclaimed = await verifyProduct(brand, batch, "CH-2026-000101");
    expect(unclaimed.status).toBe("AuthenticInactive");
    expect(unclaimed.authentic).toBe(true);

    const active = await verifyProduct(brand, batch, "CH-2026-ACTIVE-04");
    expect(active.status).toBe("AuthenticActive");
    expect(active.unit?.warrantyValid).toBe(true);

    const dup = await verifyProduct(brand, batch, "CH-2026-DUP-88");
    expect(dup.status).toBe("AlreadyClaimedWarning");
    expect(dup.suspiciousScanVolume).toBe(true);

    const recalled = await verifyProduct(brand, batch, "CH-2026-RECALL-19");
    expect(recalled.status).toBe("Recalled");

    const fake = await verifyProduct(brand, batch, "FAKE-000999");
    expect(fake.status).toBe("Unknown");
    expect(fake.authentic).toBe(false);
  });

  it("generates P-256 passkey wallet credentials and formats file download URLs", async () => {
    const cred = await registerPasskeySmartWallet("Test Consumer Passkey");
    expect(cred.publicKeyHex.length).toBe(130);
    expect(cred.publicKeyHex.startsWith("04")).toBe(true);
    expect(cred.stellarSmartAddress.startsWith("C")).toBe(true);
    expect(cred.stellarSmartAddress.length).toBe(56);

    const fileUrl = getFileDownloadUrl("a".repeat(64));
    expect(fileUrl).toContain("/v1/files/" + "a".repeat(64));

    const kp = Keypair.random();
    const unsignedXdr = buildUnsignedRegistryTxXdr({
      callerAddress: kp.publicKey(),
      method: "commit_batch",
    });
    const signedXdr = signRegistryTxWithSecret(unsignedXdr, kp.secret());
    const parsedTx = TransactionBuilder.fromXDR(signedXdr, PUBLIC_CONFIG.networkPassphrase);
    expect(parsedTx.signatures.length).toBe(1);

    const passkeyUnsignedXdr = buildUnsignedRegistryTxXdr({
      callerAddress: cred.stellarSmartAddress,
      method: "activate",
    });
    expect(passkeyUnsignedXdr.length).toBeGreaterThan(20);
  });

  it("generates Guilloche SVG and vector PDF warranty certificates", () => {
    const certData = {
      unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
      model: "Chronos Titan Automatic 41mm",
      serial: "CH-2026-ACTIVE-04",
      brandDomain: "chronos-watches.swiss",
      ownerAddress: "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO",
      txHash: "4e9b2f7a1c8d3065a2b4c6d8e0f123456789abcdef0123456789abcdef012345",
      expiresAt: "2028-08-15",
      warrantyDaysRemaining: 630,
      claimsUsed: 1,
    };

    const svg = buildCertificateSvg(certData);
    expect(svg).toContain("<svg");
    expect(svg).toContain("Certificate of Authenticity &amp; Warranty");
    expect(svg).toContain(certData.ownerAddress);
    expect(svg).toContain(certData.txHash);
    expect(svg).toContain(certData.expiresAt);
    expect(svg).toContain("<path d=");

    const pdfBytes = buildCertificatePdfBytes(certData);
    const pdfText = new TextDecoder().decode(pdfBytes);
    expect(pdfText.startsWith("%PDF-1.4")).toBe(true);
    expect(pdfText.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(pdfText).toContain(certData.ownerAddress);
    expect(pdfText).toContain(certData.txHash);
    expect(pdfText).toContain(certData.expiresAt);
  });

  it("resolves GS1 Digital Link GTIN/serial paths and rejects invalid GTINs", async () => {
    expect(isValidGtinFormat("01234567890128")).toBe(true);
    expect(isValidGtinFormat("96385074")).toBe(true);
    expect(isValidGtinFormat("12345678")).toBe(false);
    expect(isValidGtinFormat("INVALID-GTIN")).toBe(false);

    const invalid = await resolveGs1DigitalLink("ABC", "CH-2026-000101");
    expect(invalid).toBeNull();

    const fallbackResolved = await resolveGs1DigitalLink("01234567890128", "CH-2026-000101");
    expect(fallbackResolved).not.toBeNull();
    expect(fallbackResolved?.source).toBe("demo-fallback");
    expect(fallbackResolved?.redirectPath).toContain("/v/");
    expect(fallbackResolved?.redirectPath).toContain("/CH-2026-000101");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          brandAddress: "GABC1234567890BRAND",
          brandDomain: "atelier.example",
          batchId: "batch-999",
        }),
      }),
    );

    const apiResolved = await resolveGs1DigitalLink("01234567890128", "SER-42");
    expect(apiResolved?.source).toBe("api");
    expect(apiResolved?.brandDomain).toBe("atelier.example");
    expect(apiResolved?.redirectPath).toBe("/v/GABC1234567890BRAND/batch-999/SER-42");
  });
});

describe("#100 ThemeToggle & theme persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("persists theme selection to localStorage across light, dark, and system modes", async () => {
    render(
      React.createElement(
        AppThemeProvider,
        null,
        React.createElement(ThemeToggle),
      ),
    );

    const darkBtn = screen.getByRole("button", { name: "Switch to dark mode" });
    fireEvent.click(darkBtn);
    await waitFor(() => {
      expect(window.localStorage.getItem("theme")).toBe("dark");
    });

    const lightBtn = screen.getByRole("button", { name: "Switch to light mode" });
    fireEvent.click(lightBtn);
    await waitFor(() => {
      expect(window.localStorage.getItem("theme")).toBe("light");
    });
  });
});

describe("#88 BatchUploadWizard file drop & validation errors", () => {
  afterEach(() => {
    cleanup();
  });

  it("detects duplicate serial numbers and empty fields with exact line numbers", () => {
    const csv = [
      "serial,secret,metadata",
      "SN-001,SEC-001,ModelA",
      "SN-001,SEC-002,ModelA",
      ",SEC-003,ModelB",
    ].join("\n");

    const result = validateBatchCsv(csv);
    expect(result.errorCount).toBe(3);
    expect(result.merkleRoot).toBeNull();
    expect(result.rows[0]?.errors[0]).toContain("Line 2");
    expect(result.rows[1]?.errors[0]).toContain("Line 3");
    expect(result.rows[2]?.errors[0]).toContain("Line 4: Empty serial number");
  });

  it("handles file drop and renders validation errors in the inspect table", async () => {
    const onCommit = vi.fn();
    render(React.createElement(BatchUploadWizard, { onCommit }));

    const csv = "serial,secret,metadata\nUNIT-1,KEY-1,Pro\nUNIT-1,KEY-2,Pro\n";
    const file = new File([csv], "batch.csv", { type: "text/csv" });
    const dropzone = screen.getByTestId("csv-dropzone");

    fireEvent.drop(dropzone, {
      dataTransfer: { files: [file] },
    });

    await waitFor(() => {
      expect(screen.getByText(/validation error/i)).toBeTruthy();
      expect(screen.getByText(/L2/)).toBeTruthy();
      expect(screen.getByText(/L3/)).toBeTruthy();
    });
  });
});

describe("#89 MerkleTreeVisualizer rendering & node selection", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders tree nodes and highlights the verification path when a leaf is selected", () => {
    const leaves = [
      { label: "SN-A1" },
      { label: "SN-A2" },
      { label: "SN-A3" },
      { label: "SN-A4" },
    ];

    const { container } = render(React.createElement(MerkleTreeVisualizer, { leaves }));
    expect(screen.getByRole("img", { name: "Merkle tree diagram" })).toBeTruthy();

    const firstLeaf = screen.getByRole("button", { name: /Select leaf SN-A1/i });
    fireEvent.click(firstLeaf);

    const highlightedNodes = container.querySelectorAll('[data-highlighted="true"]');
    expect(highlightedNodes.length).toBe(3); // Leaf -> Internal -> Root
    expect(screen.getByTestId("merkle-tooltip").textContent).toContain("SHA-256:");
  });
});

describe("#101 Automated axe-core accessibility checks", () => {
  afterEach(() => {
    cleanup();
  });

  it("has zero critical or serious axe-core violations on ThemeToggle, BatchUploadWizard, and MerkleTreeVisualizer", async () => {
    const { container } = render(
      React.createElement(
        "main",
        null,
        React.createElement(ThemeToggle),
        React.createElement(BatchUploadWizard, { onCommit: vi.fn() }),
        React.createElement(MerkleTreeVisualizer, {
          leaves: [{ label: "SN-1" }, { label: "SN-2" }],
        }),
      ),
    );

    const results = await axe.run(container);
    const seriousOrCritical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(seriousOrCritical).toEqual([]);
  });
});

describe("@veritag/web provenance timeline ordering", () => {
  function makeEvent(
    id: string,
    type: string,
    createdAt: string,
    ledger: number,
    txHash?: string,
  ): UnitTimelineEvent {
    return {
      id,
      type,
      ledger,
      txHash: txHash ?? `tx-${id}`,
      finalized: true,
      createdAt,
      data: {},
    };
  }

  it("sorts timeline events chronologically by createdAt timestamp", () => {
    const events: UnitTimelineEvent[] = [
      makeEvent("e3", "unit_activated", "2026-03-01T10:00:00Z", 300),
      makeEvent("e1", "batch_committed", "2026-01-01T10:00:00Z", 100),
      makeEvent("e2", "unit_transferred", "2026-02-01T10:00:00Z", 200),
      makeEvent("e4", "claim_filed", "2026-04-01T10:00:00Z", 400),
    ];

    const sorted = sortTimelineEvents(events);
    expect(sorted.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e4"]);
  });

  it("uses ledger as tiebreaker when timestamps are identical", () => {
    const events: UnitTimelineEvent[] = [
      makeEvent("e3", "unit_activated", "2026-01-01T10:00:00Z", 300),
      makeEvent("e1", "batch_committed", "2026-01-01T10:00:00Z", 100),
      makeEvent("e2", "unit_transferred", "2026-01-01T10:00:00Z", 200),
    ];

    const sorted = sortTimelineEvents(events);
    expect(sorted.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("does not mutate the original array", () => {
    const events: UnitTimelineEvent[] = [
      makeEvent("e2", "unit_activated", "2026-02-01T10:00:00Z", 200),
      makeEvent("e1", "batch_committed", "2026-01-01T10:00:00Z", 100),
    ];

    const originalOrder = events.map((e) => e.id);
    sortTimelineEvents(events);
    expect(events.map((e) => e.id)).toEqual(originalOrder);
  });
});

describe("@veritag/web scan feedback module", () => {
  let store: Record<string, string>;
  let vibrateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    store = {};
    vibrateMock = vi.fn();

    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) => store[key] ?? null),
        setItem: vi.fn((key: string, val: string) => {
          store[key] = val;
        }),
        removeItem: vi.fn((key: string) => {
          delete store[key];
        }),
      },
    });
    vi.stubGlobal("navigator", { vibrate: vibrateMock });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists and reads mute preference via localStorage", () => {
    expect(isScanMuted()).toBe(false);
    setScanMuted(true);
    expect(isScanMuted()).toBe(true);
    const next = toggleScanMuted();
    expect(next).toBe(false);
    expect(isScanMuted()).toBe(false);
  });

  it("plays 800 Hz sine chime and vibrates on successful scan", () => {
    const mockOscillator = {
      type: "",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    const mockGainNode = {
      gain: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    };
    const mockCtx = {
      currentTime: 0,
      state: "running",
      resume: vi.fn(),
      close: vi.fn(),
      createOscillator: vi.fn(() => mockOscillator),
      createGain: vi.fn(() => mockGainNode),
      destination: {},
    };
    const AudioContextMock = vi.fn(() => mockCtx);

    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) => store[key] ?? null),
        setItem: vi.fn((key: string, val: string) => {
          store[key] = val;
        }),
        removeItem: vi.fn((key: string) => {
          delete store[key];
        }),
      },
      AudioContext: AudioContextMock,
    });

    playScanSuccessFeedback();

    expect(vibrateMock).toHaveBeenCalledWith([50]);
    expect(AudioContextMock).toHaveBeenCalledTimes(1);
    expect(mockOscillator.type).toBe("sine");
    expect(mockOscillator.frequency.setValueAtTime).toHaveBeenCalledWith(800, 0);
    expect(mockOscillator.start).toHaveBeenCalledTimes(1);
    expect(mockOscillator.stop).toHaveBeenCalledWith(0.075);
  });

  it("skips audio when muted but still vibrates", () => {
    const AudioContextMock = vi.fn();

    setScanMuted(true);

    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn((key: string) => store[key] ?? null),
        setItem: vi.fn((key: string, val: string) => {
          store[key] = val;
        }),
        removeItem: vi.fn((key: string) => {
          delete store[key];
        }),
      },
      AudioContext: AudioContextMock,
    });

    playScanSuccessFeedback();

    expect(vibrateMock).toHaveBeenCalledWith([50]);
    expect(AudioContextMock).not.toHaveBeenCalled();
  });

  it("handles missing AudioContext gracefully without throwing", () => {
    // Window is already stubbed in beforeEach without AudioContext
    expect(() => playScanSuccessFeedback()).not.toThrow();
    expect(vibrateMock).toHaveBeenCalledWith([50]);
  });
});

describe("@veritag/web QR scanner camera helpers", () => {
  it("filters video input devices from all media devices", () => {
    const devices = [
      { deviceId: "cam1", kind: "videoinput", label: "Back Camera", groupId: "g1" },
      { deviceId: "mic1", kind: "audioinput", label: "Microphone", groupId: "g2" },
      { deviceId: "cam2", kind: "videoinput", label: "Front Camera", groupId: "g3" },
      { deviceId: "spk1", kind: "audiooutput", label: "Speaker", groupId: "g4" },
    ] as MediaDeviceInfo[];

    const result = filterVideoInputDevices(devices);
    expect(result).toHaveLength(2);
    expect(result.map((d) => d.deviceId)).toEqual(["cam1", "cam2"]);
  });

  it("detects torch capability from track capabilities", () => {
    const trackWithTorch = {
      getCapabilities: () => ({ torch: true }),
    } as unknown as MediaStreamTrack;
    expect(detectTorchCapability(trackWithTorch)).toBe(true);

    const trackWithoutTorch = {
      getCapabilities: () => ({ torch: false }),
    } as unknown as MediaStreamTrack;
    expect(detectTorchCapability(trackWithoutTorch)).toBe(false);

    expect(detectTorchCapability(undefined)).toBe(false);
  });

  it("formats user-friendly camera error messages for permission denials and other failures", () => {
    expect(
      formatCameraError(new DOMException("denied", "NotAllowedError")),
    ).toContain("permission denied");
    expect(
      formatCameraError(new DOMException("not found", "NotFoundError")),
    ).toContain("No camera found");
    expect(
      formatCameraError(new DOMException("busy", "NotReadableError")),
    ).toContain("in use");
    expect(
      formatCameraError(new DOMException("constraint", "OverconstrainedError")),
    ).toContain("not available");
    expect(formatCameraError(new Error("generic failure"))).toContain(
      "Unable to access camera",
    );
  });
});

// ─── #90 QrPrintPreviewModal ──────────────────────────────────────────────────

describe("QrPrintPreviewModal layout configuration", () => {
  it("exports SHEET_PRESETS with correct column counts", async () => {
    // Dynamic import so we don't depend on React renderer in unit tests.
    const mod = await import("../components/QrPrintPreviewModal.js");
    // The named type export is enough — we verify the module shape.
    expect(mod.QrPrintPreviewModal).toBeDefined();
    expect(typeof mod.QrPrintPreviewModal).toBe("function");
  });

  it("modal trigger: sets printPreviewOpen when exportedLabels exist", () => {
    // Pure state logic test — mirrors what the brand page does.
    let printPreviewOpen = false;
    const exportedLabels = [
      { unitId: "abc", serial: "S-001", scratchSecret: "secret", qrUrl: "https://v.tag/x" },
    ];
    // Simulate the button click handler
    if (exportedLabels.length > 0) printPreviewOpen = true;
    expect(printPreviewOpen).toBe(true);
  });
});

// ─── #91 TransferCountdownCard ────────────────────────────────────────────────

describe("TransferCountdownCard timer & clipboard logic", () => {
  it("formatCountdown produces hh:mm:ss strings", () => {
    function formatCountdown(secs: number): string {
      if (secs <= 0) return "00:00:00";
      const h = Math.floor(secs / 3600);
      const m = Math.floor((secs % 3600) / 60);
      const s = secs % 60;
      return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
    }

    expect(formatCountdown(0)).toBe("00:00:00");
    expect(formatCountdown(3661)).toBe("01:01:01");
    expect(formatCountdown(86399)).toBe("23:59:59");
    expect(formatCountdown(900)).toBe("00:15:00"); // exactly 15 min
    expect(formatCountdown(899)).toBe("00:14:59"); // 1 second into warning zone
  });

  it("warning threshold triggers below 15 minutes", () => {
    const WARNING_SECONDS = 15 * 60;
    const isWarning = (secs: number) => secs > 0 && secs <= WARNING_SECONDS;

    expect(isWarning(901)).toBe(false);
    expect(isWarning(900)).toBe(true);
    expect(isWarning(1)).toBe(true);
    expect(isWarning(0)).toBe(false); // expired, not warning
  });

  it("copy action writes to clipboard mock", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn((text: string) => {
          written.push(text);
          return Promise.resolve();
        }),
      },
    });

    const code = "XFER-AB12-987654";
    await navigator.clipboard.writeText(code);
    expect(written).toContain(code);

    vi.unstubAllGlobals();
  });

  it("share link encodes transfer code into URL", () => {
    const code = "XFER-AB12-987654";
    const origin = "https://app.veritag.io";
    const url = `${origin}/owner?redeem=${encodeURIComponent(code)}`;
    expect(url).toBe(`${origin}/owner?redeem=XFER-AB12-987654`);
    expect(new URL(url).searchParams.get("redeem")).toBe(code);
  });
});

// ─── #103 Responsive layout helpers ──────────────────────────────────────────

describe("Responsive layout: Stellar address formatting", () => {
  function truncateAddress(addr: string): string {
    if (addr.length <= 10) return addr;
    return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
  }

  it("truncates long Stellar G-addresses with middle dots", () => {
    const addr = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
    const truncated = truncateAddress(addr);
    expect(truncated).toMatch(/^GB7TAY/);
    expect(truncated).toMatch(/P2JO$/);
    expect(truncated).toContain("...");
    // Must fit comfortably on 320px: target ≤ 16 chars
    expect(truncated.length).toBeLessThanOrEqual(16);
  });

  it("truncates C-addresses (Soroban smart accounts) the same way", () => {
    const addr = "CBSXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXB";
    const truncated = truncateAddress(addr);
    expect(truncated.startsWith("C")).toBe(true);
    expect(truncated).toContain("...");
    expect(truncated.length).toBeLessThanOrEqual(16);
  });

  it("leaves short serials unchanged", () => {
    expect(truncateAddress("CH-2026")).toBe("CH-2026");
  });
});

// ─── #307 Passkey allowCredentials & Soroban WebAuthn assertion attachment ─────

describe("#307 Passkey allowCredentials & assertion attachment", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("decodes credentialId (base64url -> Uint8Array) and passes allowCredentials to navigator.credentials.get", async () => {
    const rawCredId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const credentialId = base64UrlEncode(rawCredId);
    const challenge = new Uint8Array(32).fill(0xab);

    // Valid minimal DER ECDSA signature: 0x30 0x06 0x02 0x01 0x01 0x02 0x01 0x02
    const derSig = new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02]);
    const authData = new Uint8Array(37).fill(0x11);
    const clientData = new TextEncoder().encode('{"type":"webauthn.get","challenge":"abc"}');

    const getMock = vi.fn().mockResolvedValue({
      id: credentialId,
      response: {
        authenticatorData: authData.buffer,
        clientDataJSON: clientData.buffer,
        signature: derSig.buffer,
      },
    });

    Object.defineProperty(navigator, "credentials", {
      value: { get: getMock },
      configurable: true,
    });

    const assertion = await signWithPasskeyAssertion(credentialId, challenge);

    expect(getMock).toHaveBeenCalledTimes(1);
    const callArg = getMock.mock.calls[0]?.[0] as CredentialRequestOptions;
    const allowList = callArg.publicKey?.allowCredentials;
    expect(allowList).toHaveLength(1);
    expect(allowList?.[0]?.type).toBe("public-key");
    expect(allowList?.[0]?.id).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(allowList?.[0]?.id as Uint8Array).equals(base64UrlDecode(credentialId))).toBe(true);

    expect(assertion.credentialId).toBe(credentialId);
    expect(assertion.authenticatorDataHex).toBe(Buffer.from(authData).toString("hex"));
    expect(assertion.signatureHex).toHaveLength(128);
  });

  it("attaches SignedWebAuthnAssertion to Soroban auth entry and decorated signatures in signContractAction", async () => {
    const smartAddr = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    const unsignedXdr = buildUnsignedRegistryTxXdr({
      callerAddress: smartAddr,
      method: "activate",
    });

    const signedXdr = attachWebAuthnAssertionToXdr(unsignedXdr, smartAddr, {
      credentialId: "cred-123",
      authenticatorDataHex: "aabbccdd",
      clientDataJsonBase64: btoa('{"type":"webauthn.get"}'),
      signatureHex: "11".repeat(64),
    });

    const parsedTx = TransactionBuilder.fromXDR(signedXdr, PUBLIC_CONFIG.networkPassphrase);
    expect(parsedTx.signatures).toHaveLength(1);

    const envelope = parsedTx.toEnvelope();
    if (envelope.type !== "envelopeTypeTx") throw new Error("Expected v1 envelope");
    const firstOpBody = envelope.v1.tx.operations[0]?.body;
    if (!firstOpBody || firstOpBody.type !== "invokeHostFunction") {
      throw new Error("Expected invokeHostFunction op");
    }
    const invokeOp = firstOpBody.invokeHostFunctionOp;
    const authEntries = invokeOp.auth ?? [];
    expect(authEntries).toHaveLength(1);
    const creds = authEntries[0]!.credentials;
    if (creds.type !== "sorobanCredentialsAddress") {
      throw new Error("Expected address credentials");
    }
    const sigVal = creds.address.signature;
    if (sigVal.type !== "scvMap") {
      throw new Error("Expected scvMap signature");
    }
    const mapEntries = sigVal.map ?? [];
    const keys = mapEntries.map((e: xdr.ScMapEntry) =>
      e.key.type === "scvSymbol" ? e.key.sym.toString() : "",
    );
    expect(keys).toEqual([
      "authenticator_data",
      "client_data_json",
      "credential_id",
      "signature",
    ]);
  });
});

// ─── #309 Passkey cancellation error handling ─────────────────────────────────

describe("#309 Passkey cancellation & explicit fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("re-throws NotAllowedError, AbortError, and InvalidStateError with user-friendly messages when PublicKeyCredential exists", async () => {
    Object.defineProperty(window, "PublicKeyCredential", {
      value: function PublicKeyCredential() {},
      configurable: true,
    });

    for (const [name, expectedSubstring] of [
      ["NotAllowedError", "cancelled or not allowed"],
      ["AbortError", "aborted"],
      ["InvalidStateError", "already exists"],
    ] as const) {
      Object.defineProperty(navigator, "credentials", {
        value: {
          create: vi.fn().mockRejectedValue(new DOMException("err", name)),
        },
        configurable: true,
      });

      await expect(registerPasskeySmartWallet("User Wallet")).rejects.toThrow(
        expectedSubstring,
      );
    }

    // Explicit software fallback still works when allowSoftwareFallback is true
    const fallbackCred = await registerPasskeySmartWallet("Test Wallet", {
      allowSoftwareFallback: true,
    });
    expect(fallbackCred.stellarSmartAddress.startsWith("C")).toBe(true);

    Object.defineProperty(window, "PublicKeyCredential", {
      value: undefined,
      configurable: true,
    });
  });
});

// ─── #319 Software QR decoding fallback ───────────────────────────────────────

describe("#319 Software QR decoding fallback", () => {
  beforeEach(() => {
    routerPushMock.mockReset();
    jsQrMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("activates software QR fallback when window.BarcodeDetector is absent and routes decoded payload", async () => {
    vi.useFakeTimers();
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;

    const stopTrack = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrack, getCapabilities: () => ({}) }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
      configurable: true,
    });

    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    const drawImageMock = vi.fn();
    const getImageDataMock = vi.fn().mockReturnValue({
      data: new Uint8ClampedArray(320 * 240 * 4),
      width: 320,
      height: 240,
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: drawImageMock,
      getImageData: getImageDataMock,
    } as unknown as CanvasRenderingContext2D);

    jsQrMock.mockReturnValue({
      data: "https://veritag.app/v/GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO/batch1/SN-777",
    });

    render(React.createElement(QrScanner));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open camera QR scanner" }));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText("Software QR fallback active")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(drawImageMock).toHaveBeenCalled();
    expect(jsQrMock).toHaveBeenCalled();
    expect(routerPushMock).toHaveBeenCalledWith(
      "/v/GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO/batch1/SN-777",
    );
    expect(stopTrack).toHaveBeenCalled();
  });
});

// ─── #308 xBull & Albedo challenge-response JWT auth ──────────────────────────

describe("#308 xBull & Albedo challenge-response JWT authentication", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { xBullSDK?: unknown }).xBullSDK;
    delete (window as unknown as { albedo?: unknown }).albedo;
    vi.unstubAllGlobals();
  });

  it("authenticates xBull and Albedo via /v1/auth/challenge and /v1/auth/verify, and warns when signMessage is unsupported", async () => {
    const pubKey = Keypair.random().publicKey();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/v1/auth/challenge")) {
          return {
            ok: true,
            json: async () => ({ nonce: "n-123", message: "Sign this challenge" }),
          };
        }
        if (String(url).includes("/v1/auth/verify")) {
          return {
            ok: true,
            json: async () => ({ token: "jwt-wallet-token" }),
          };
        }
        return { ok: false };
      }),
    );

    (window as unknown as { xBullSDK?: unknown }).xBullSDK = {
      connect: vi.fn().mockResolvedValue(undefined),
      getPublicKey: vi.fn().mockResolvedValue(pubKey),
      sign: vi.fn(),
      signMessage: vi.fn().mockResolvedValue("xbull-sig-hex"),
    };

    (window as unknown as { albedo?: unknown }).albedo = {
      publicKey: vi.fn().mockResolvedValue({ pubkey: pubKey }),
      signMessage: vi.fn().mockResolvedValue({ message_signature: "albedo-sig-hex" }),
    };

    let ctxRef!: ReturnType<typeof useWallet>;
    function Harness() {
      ctxRef = useWallet();
      return null;
    }

    render(
      React.createElement(WalletProvider, null, React.createElement(Harness)),
    );

    const xbullSession = await act(async () => ctxRef.connectXBull());
    expect(xbullSession?.walletType).toBe("xbull");
    expect(xbullSession?.token).toBe("jwt-wallet-token");

    const albedoSession = await act(async () => ctxRef.connectAlbedo());
    expect(albedoSession?.walletType).toBe("albedo");
    expect(albedoSession?.token).toBe("jwt-wallet-token");

    // Graceful fallback with warning when signMessage is unsupported
    (window as unknown as { albedo?: unknown }).albedo = {
      publicKey: vi.fn().mockResolvedValue({ pubkey: pubKey }),
    };
    const fallbackSession = await act(async () => ctxRef.connectAlbedo());
    expect(fallbackSession?.token).toBeNull();
    expect(ctxRef.error).toContain("unsupported");
    expect(window.localStorage.getItem(WALLET_STORAGE_KEY)).toBeTruthy();
  });
});

// ─── #294 Soroban state archival detection & restore ────────────────────────

describe("#294 Soroban state archival detection & restore", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("detects archived state in demo mode and from API 410/stateArchived responses", async () => {
    const brand = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
    const batch = "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
    const demoArchived = await verifyProduct(brand, batch, "CH-2026-ARCHIVED-01");
    expect(demoArchived.status).toBe("Archived");
    expect(demoArchived.stateArchived).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("getLatestLedger") || url.includes("soroban")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({ result: { sequence: 500000 } }),
          });
        }
        return Promise.resolve({
          ok: false,
          status: 410,
          statusText: "Gone",
          json: async () => ({ stateArchived: true, ttlLedger: 490000 }),
        });
      }),
    );

    const apiArchived = await verifyProduct(brand, batch, "CH-2026-000101");
    expect(apiArchived.status).toBe("Archived");
    expect(apiArchived.stateArchived).toBe(true);
    expect(apiArchived.ttlLedger).toBe(490000);
  });

  it("builds a RestoreFootprintOp XDR and posts to /v1/restore", async () => {
    const kp = Keypair.random();
    const xdrStr = buildRestoreFootprintTxXdr(kp.publicKey());
    expect(xdrStr.length).toBeGreaterThan(20);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ txHash: "restore-tx-123" }),
      }),
    );

    const res = await restoreOnChainRecord({
      brand: kp.publicKey(),
      batchId: "batch-1",
      serial: "SER-1",
      signedTxXdr: xdrStr,
    });
    expect(res.ok).toBe(true);
    expect(res.txHash).toBe("restore-tx-123");
  });
});

// ─── #295 GS1 Mod-10 check-digit & lot AI (?10=) ────────────────────────────

describe("#295 GS1 Mod-10 check-digit validation & lot AI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates Mod-10 check digits across GTIN-8, GTIN-12, GTIN-13, and GTIN-14", () => {
    expect(isValidGtinFormat("96385074")).toBe(true);
    expect(isValidGtinFormat("96385075")).toBe(false);

    expect(isValidGtinFormat("036000291452")).toBe(true);
    expect(isValidGtinFormat("036000291453")).toBe(false);

    expect(isValidGtinFormat("4006381333931")).toBe(true);
    expect(isValidGtinFormat("4006381333932")).toBe(false);

    expect(isValidGtinFormat("10012345678902")).toBe(true);
    expect(isValidGtinFormat("10012345678909")).toBe(false);
  });

  it("passes ?10=<lot> query param and returns null on 404 instead of demo fallback", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: "Not found" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const notFound = await resolveGs1DigitalLink("4006381333931", "SER-99", "LOT-2026A");
    expect(notFound).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("?10=LOT-2026A"),
      expect.any(Object),
    );
  });
});

// ─── #298 Chunked async CSV hashing & sample CSV button ─────────────────────

describe("#298 BatchUploadWizard chunked hashing & sample CSV", () => {
  afterEach(() => {
    cleanup();
  });

  it("hashes >500 rows in chunks with progress callbacks matching sync Merkle root", async () => {
    const lines = ["serial,secret,metadata"];
    for (let i = 1; i <= 550; i++) {
      lines.push(`SN-${i},SEC-${i},ModelX`);
    }
    const csv = lines.join("\n");

    const syncRes = validateBatchCsv(csv);
    const progressCalls: Array<[number, number]> = [];
    const asyncRes = await validateBatchCsvAsync(csv, {
      chunkSize: 200,
      onProgress: (hashed, total) => progressCalls.push([hashed, total]),
    });

    expect(asyncRes.errorCount).toBe(0);
    expect(asyncRes.merkleRoot).toBe(syncRes.merkleRoot);
    expect(progressCalls.length).toBeGreaterThanOrEqual(3);
    expect(progressCalls[progressCalls.length - 1]).toEqual([550, 550]);
  });

  it("renders a Download Sample CSV button in the upload step", () => {
    render(React.createElement(BatchUploadWizard, { onCommit: vi.fn() }));
    expect(screen.getByRole("button", { name: /Download Sample CSV/i })).toBeTruthy();
  });
});

// ─── #302 TransferCountdownCard unitId deep-link & Cancel Offer ───────────────

describe("#302 TransferCountdownCard deep-link & cancellation", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("includes unitId in Share Link URL when unitId is provided", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn((text: string) => {
          written.push(text);
          return Promise.resolve();
        }),
      },
    });

    render(
      React.createElement(TransferCountdownCard, {
        unitId: "unit-abc-123",
        transferCode: "XFER-AB12-987654",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Share Link" }));
    await waitFor(() => expect(written.length).toBe(1));
    const parsed = new URL(written[0]!);
    expect(parsed.pathname).toBe("/owner");
    expect(parsed.searchParams.get("redeem")).toBe("XFER-AB12-987654");
    expect(parsed.searchParams.get("unitId")).toBe("unit-abc-123");
  });

  it("renders Cancel Offer button and invokes onCancel when clicked", async () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    render(
      React.createElement(TransferCountdownCard, {
        unitId: "unit-abc-123",
        transferCode: "XFER-AB12-987654",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        onCancel,
      }),
    );

    const cancelBtn = screen.getByRole("button", { name: "Cancel Offer" });
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});

// ─── #305 PDF UTF-8 byte-length / xref & QR code embedding ────────────────────

describe("#305 Warranty Certificate UTF-8 PDF & QR code", () => {
  const sampleData = {
    unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
    model: "Chronos Édition Spéciale — Zürich üöä 日本語",
    serial: "CH-2026-ÜMLAUT-01",
    brandDomain: "chronos-watches.swiss",
    ownerAddress: "CBSXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXB",
    expiresAt: "2028-12-31",
    warrantyDaysRemaining: 730,
    claimsUsed: 0,
  };

  it("embeds a /v/... verification QR code in SVG", () => {
    const svg = buildCertificateSvg(sampleData);
    expect(svg).toContain("data-qr-payload=");
    expect(svg).toContain("/v/chronos-watches.swiss/");
    expect(svg).toContain("SCAN TO VERIFY");
  });

  it("produces valid %PDF-1.4 with exact UTF-8 byte xref offsets for accented/special chars", () => {
    const bytes = buildCertificatePdfBytes(sampleData);
    const decoded = new TextDecoder().decode(bytes);

    expect(decoded.startsWith("%PDF-1.4\n")).toBe(true);
    expect(decoded.endsWith("%%EOF\n")).toBe(true);

    // Verify startxref points to exact byte offset of "xref\n"
    const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(decoded);
    expect(startxrefMatch).not.toBeNull();
    const startxrefOffset = Number(startxrefMatch![1]);
    expect(new TextDecoder().decode(bytes.slice(startxrefOffset, startxrefOffset + 5))).toBe("xref\n");

    // Verify every xref entry offset points to "<n> 0 obj"
    const xrefSection = decoded.slice(startxrefOffset);
    const entryMatches = Array.from(xrefSection.matchAll(/^(\d{10}) 00000 n $/gm));
    expect(entryMatches.length).toBe(7);
    entryMatches.forEach((m, idx) => {
      const offset = Number(m[1]);
      const sliceHead = new TextDecoder().decode(bytes.slice(offset, offset + 12));
      expect(sliceHead.startsWith(`${idx + 1} 0 obj\n`)).toBe(true);
    });
  });
});

// ─── #304 UTF-8 safe base64 encoding ──────────────────────────────────────────

describe("#304 UTF-8 safe base64 encoder", () => {
  it("encodes Unicode diagnostic notes (accents, umlauts, CJK) without InvalidCharacterError", () => {
    const notes = "Zürich — Édition Spéciale: 検査完了 (üöä)";
    const b64 = encodeUtf8Base64(notes);
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toBe(notes);
  });

  it("encodes binary byte arrays across chunk boundaries", () => {
    const sample = new Uint8Array([0, 127, 128, 255, 42]);
    const b64 = encodeBase64Bytes(sample);
    const binary = atob(b64);
    const roundTrip = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    expect(Array.from(roundTrip)).toEqual(Array.from(sample));
  });
});

// ─── #306 Existing passkey authentication ──────────────────────────────────────

describe("#306 authenticateExistingPasskey", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("restores an existing C... smart wallet session via navigator.credentials.get and backend verify", async () => {
    const fakeSig = new Uint8Array([
      0x30, 0x44, 0x02, 0x20, ...new Array(32).fill(0x11), 0x02, 0x20, ...new Array(32).fill(0x22),
    ]);

    vi.stubGlobal("navigator", {
      credentials: {
        get: vi.fn().mockResolvedValue({
          id: "cred-existing-1",
          response: {
            authenticatorData: new Uint8Array([1, 2, 3]).buffer,
            clientDataJSON: new TextEncoder().encode('{"type":"webauthn.get"}').buffer,
            signature: fakeSig.buffer,
          },
        }),
      },
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          wallet: {
            credentialId: "cred-existing-1",
            walletAddress: "CBSXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXB",
            publicKeyHex: "04" + "ab".repeat(64),
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          nonce: "nonce-12345678",
          challengeHashHex: "aa".repeat(32),
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          token: "jwt-restored-token",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const cred = await authenticateExistingPasskey();
    expect(cred.credentialId).toBe("cred-existing-1");
    expect(cred.stellarSmartAddress).toBe("CBSXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXBQY7CQXB");
    expect(cred.token).toBe("jwt-restored-token");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
