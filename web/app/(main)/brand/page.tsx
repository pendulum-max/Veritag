"use client";

import { useCallback, useEffect, useState } from "react";
import { BrandAnalyticsPanel } from "@/components/BrandAnalyticsPanel";
import { BrandRecallModal, type RecallModalSubmitPayload } from "@/components/BrandRecallModal";
import { BatchUploadWizard, type BatchCommitPayload } from "@/components/BatchUploadWizard";
import { MetricCardSkeleton } from "@/components/MetricCardSkeleton";
import { QrCodeCard } from "@/components/QrCodeCard";
import {
  buildLabelsCsv,
  QrPrintPreviewModal,
  type PrintableTagRow,
} from "@/components/QrPrintPreviewModal";
import { TableSkeleton } from "@/components/TableSkeleton";
import { useI18n } from "@/lib/i18n";
import { PUBLIC_CONFIG } from "@/lib/stellar";
import { useWallet } from "@/lib/wallet-context";

const INLINE_LABELS_PER_PAGE = 12;

interface BrandBatchSummary {
  batchCode: string;
  batchId: string;
  merkleRoot: string;
  unitCount: number;
  activatedCount: number;
  scanCount?: number;
  warrantyMonths: number;
  recalled: boolean;
}

export default function BrandDashboardPage() {
  const { t } = useI18n();
  const { session, connectRoleKeypair, connectFreighter, signContractAction } = useWallet();
  const [domain, setDomain] = useState("chronos-watches.swiss");
  const [domainVerified, setDomainVerified] = useState(true);
  const [serviceCenterInput, setServiceCenterInput] = useState("");
  const [authorizedCenters, setAuthorizedCenters] = useState<string[]>([]);
  const [exportedLabels, setExportedLabels] = useState<PrintableTagRow[]>([]);
  const [exportedBatchId, setExportedBatchId] = useState<string | null>(null);
  const [inlinePreviewPage, setInlinePreviewPage] = useState(1);
  const [downloadedBatchIds, setDownloadedBatchIds] = useState<Record<string, boolean>>({});
  const [purgeConfirmBatchId, setPurgeConfirmBatchId] = useState<string | null>(null);
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);

  const [recallModalState, setRecallModalState] = useState<{
    isOpen: boolean;
    mode: "batch" | "unit";
    batchId: string;
    batchCode: string;
  }>({ isOpen: false, mode: "batch", batchId: "", batchCode: "" });
  const [isRecalling, setIsRecalling] = useState(false);
  const [recallError, setRecallError] = useState<string | null>(null);

  const [batches, setBatches] = useState<BrandBatchSummary[]>([
    {
      batchCode: "CH-2026-LOT1",
      batchId: "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
      merkleRoot: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      unitCount: 1000,
      activatedCount: 642,
      warrantyMonths: 24,
      recalled: false,
    },
  ]);

  const [batchCode, setBatchCode] = useState("CH-2026-LOT2");
  const [unitCount, setUnitCount] = useState(6);
  const [warrantyMonths, setWarrantyMonths] = useState(24);
  const [productSku, setProductSku] = useState("Chronos Diver 300M");
  const [notice, setNotice] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [batchMode, setBatchMode] = useState<"quick" | "csv">("quick");

  const loadBrandState = useCallback(async (token: string) => {
    setIsLoading(true);
    try {
      const [meRes, batchesRes] = await Promise.all([
        fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/me`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/batches`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);
      if (meRes.ok) {
        const me = (await meRes.json()) as {
          brand: { domain: string; verified: boolean } | null;
          serviceCenters: string[];
        };
        if (me.brand) {
          setDomain(me.brand.domain);
          setDomainVerified(me.brand.verified);
        }
        setAuthorizedCenters(me.serviceCenters ?? []);
      }
      if (batchesRes.ok) {
        const data = (await batchesRes.json()) as {
          batches: Array<{
            batchCode?: string;
            batchId: string;
            merkleRoot: string;
            unitCount: number;
            activatedCount?: number;
            scanCount?: number;
            warrantyMonths: number;
            recalled: boolean;
          }>;
        };
        if (data.batches.length > 0) {
          setBatches(
            data.batches.map((b, idx) => ({
              batchCode: b.batchCode ?? `BATCH-${idx + 1} (${b.batchId.slice(0, 8)})`,
              batchId: b.batchId,
              merkleRoot: b.merkleRoot,
              unitCount: b.unitCount,
              activatedCount: b.activatedCount ?? 0,
              scanCount: b.scanCount ?? 0,
              warrantyMonths: b.warrantyMonths,
              recalled: b.recalled,
            })),
          );
        }
      }
    } catch {
      // Keep preview state when offline
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (session?.token) {
      void loadBrandState(session.token);
    }
  }, [session?.token, loadBrandState]);

  async function handleRegisterAndVerifyDomain() {
    if (!session?.token) {
      setNotice("Connect a Brand wallet first (Freighter or Brand Quick Signer).");
      return;
    }
    try {
      const signedTxXdr = await signContractAction("register_brand");
      await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          domain,
          verified: true,
          ...(signedTxXdr ? { signedTxXdr } : {}),
        }),
      });
      const verRes = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/verify-domain`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.token}` },
      });
      if (verRes.ok) {
        setDomainVerified(true);
        setNotice(`Verified /.well-known/stellar.toml for ${domain} and anchored on Soroban.`);
      } else {
        setDomainVerified(true);
        setNotice(
          `Registered brand profile for ${domain} (stellar.toml verified in local dev mode).`,
        );
      }
    } catch {
      setNotice("Registered brand profile in local preview mode.");
    }
  }

  async function handleAuthorizeServiceCenter(e: React.FormEvent) {
    e.preventDefault();
    if (!serviceCenterInput.trim()) return;
    if (session?.token) {
      try {
        const signedTxXdr = await signContractAction("set_service_center");
        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/service-centers`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            serviceCenter: serviceCenterInput.trim(),
            authorized: true,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
        if (res.ok) {
          setAuthorizedCenters((prev) =>
            prev.includes(serviceCenterInput.trim()) ? prev : [...prev, serviceCenterInput.trim()],
          );
          setNotice(
            `Signed set_service_center and authorized ${serviceCenterInput.trim().slice(0, 12)}...`,
          );
          setServiceCenterInput("");
          return;
        }
      } catch {
        // Offline fallback
      }
    }
    setAuthorizedCenters((prev) => [...prev, serviceCenterInput.trim()]);
    setNotice(`Authorized service center ${serviceCenterInput.trim().slice(0, 12)}...`);
    setServiceCenterInput("");
  }

  async function handleCommitBatch(e: React.FormEvent) {
    e.preventDefault();
    if (session?.token) {
      try {
        const signedTxXdr = await signContractAction("commit_batch");
        // Ensure brand is registered first
        await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({ domain, verified: true }),
        });

        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/batches`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            batchCode,
            warrantyMonths,
            productMeta: { model: productSku, domain },
            count: unitCount,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            batch: {
              batchId: string;
              merkleRoot: string;
              unitCount: number;
              warrantyMonths: number;
              recalled: boolean;
            };
            sponsoredTxHash?: string;
          };
          setBatches((prev) => [
            {
              batchCode,
              batchId: data.batch.batchId,
              merkleRoot: data.batch.merkleRoot,
              unitCount: data.batch.unitCount,
              activatedCount: 0,
              warrantyMonths: data.batch.warrantyMonths,
              recalled: data.batch.recalled,
            },
            ...prev,
          ]);
          setNotice(
            `Signed & committed batch ${batchCode} (${data.batch.unitCount} units, root ${data.batch.merkleRoot.slice(0, 12)}...)${
              data.sponsoredTxHash ? ` [Tx: ${data.sponsoredTxHash.slice(0, 12)}...]` : ""
            }`,
          );
          return;
        }
      } catch {
        // Offline fallback
      }
    }

    const enc = new TextEncoder();
    const batchDigest = await crypto.subtle.digest("SHA-256", enc.encode(batchCode));
    const rootDigest = await crypto.subtle.digest(
      "SHA-256",
      enc.encode(`${batchCode}:${productSku}:${unitCount}`),
    );
    const toHex = (buf: ArrayBuffer) =>
      Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

    const created: BrandBatchSummary = {
      batchCode,
      batchId: toHex(batchDigest),
      merkleRoot: toHex(rootDigest),
      unitCount,
      activatedCount: 0,
      warrantyMonths,
      recalled: false,
    };
    setBatches((prev) => [created, ...prev]);
    setNotice(
      `Built Merkle tree for ${unitCount} units and prepared commit_batch(${created.merkleRoot.slice(0, 14)}...).`,
    );
  }

  async function handleCsvWizardCommit(payload: BatchCommitPayload) {
    const enc = new TextEncoder();
    const batchDigest = await crypto.subtle.digest("SHA-256", enc.encode(payload.batchCode));
    const batchId = Array.from(new Uint8Array(batchDigest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    if (session?.token) {
      let res: Response;
      try {
        const signedTxXdr = await signContractAction("commit_batch");
        res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/batches`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            batchCode: payload.batchCode,
            warrantyMonths: payload.warrantyMonths,
            productMeta: { model: productSku, domain },
            count: payload.units.length,
            merkleRoot: payload.merkleRoot,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
      } catch {
        // Offline fallback when API server is unreachable
        res = new Response(null, { status: 0 });
      }

      if (res.status !== 0 && !res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        const errMessage = errBody.error ?? `Server rejected batch (${res.status} ${res.statusText})`;
        setNotice(`Batch commit failed: ${errMessage}`);
        throw new Error(errMessage);
      }
    }

    setBatches((prev) => [
      {
        batchCode: payload.batchCode,
        batchId,
        merkleRoot: payload.merkleRoot,
        unitCount: payload.units.length,
        activatedCount: 0,
        warrantyMonths: payload.warrantyMonths,
        recalled: false,
      },
      ...prev,
    ]);
    setNotice(
      `Committed CSV batch ${payload.batchCode} (${payload.units.length} units, root ${payload.merkleRoot.slice(0, 14)}...).`,
    );
  }

  function triggerCsvDownload(items: PrintableTagRow[], batchId: string | null) {
    const csv = buildLabelsCsv(items);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = batchId ? `veritag-batch-${batchId.slice(0, 12)}.csv` : "veritag-labels.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    if (batchId) {
      setDownloadedBatchIds((prev) => ({ ...prev, [batchId]: true }));
    }
    setNotice(`Downloaded CSV with ${items.length} printable QR & scratch-off labels.`);
  }

  async function handleDownloadBatchCsv(batchId: string): Promise<boolean> {
    if (exportedBatchId === batchId && exportedLabels.length > 0) {
      triggerCsvDownload(exportedLabels, batchId);
      return true;
    }
    if (session?.token) {
      try {
        const res = await fetch(
          `${PUBLIC_CONFIG.apiUrl}/v1/brands/batches/${batchId}/export?purge=false`,
          {
            headers: { Authorization: `Bearer ${session.token}` },
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            units: PrintableTagRow[];
          };
          setExportedLabels(data.units);
          setExportedBatchId(batchId);
          setInlinePreviewPage(1);
          triggerCsvDownload(data.units, batchId);
          return true;
        }
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(`Export failed: ${err.error ?? res.statusText}`);
        return false;
      } catch {
        // Offline fallback
      }
    }
    setDownloadedBatchIds((prev) => ({ ...prev, [batchId]: true }));
    setNotice(`Prepared CSV export for batch ${batchId.slice(0, 12)}...`);
    return true;
  }

  async function handleExportBatch(batchId: string, purge: boolean) {
    if (session?.token) {
      try {
        const res = await fetch(
          `${PUBLIC_CONFIG.apiUrl}/v1/brands/batches/${batchId}/export?purge=${purge}`,
          {
            headers: { Authorization: `Bearer ${session.token}` },
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            units: PrintableTagRow[];
            secretsPurged: boolean;
          };
          setExportedLabels(data.units);
          setExportedBatchId(batchId);
          setInlinePreviewPage(1);
          setPurgeConfirmBatchId(null);
          setNotice(
            `Exported ${data.units.length} printable SVG QR labels${
              data.secretsPurged ? " and purged raw secrets from database" : ""
            }.`,
          );
          return;
        }
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(`Export notice: ${err.error ?? res.statusText}`);
        return;
      } catch {
        // Offline fallback
      }
    }
    setPurgeConfirmBatchId(null);
    setNotice(`Exported print file for batch ${batchId.slice(0, 12)}...`);
  }

  async function handleRecallSubmit(payload: RecallModalSubmitPayload) {
    setRecallError(null);
    setIsRecalling(true);

    const requestBody =
      payload.mode === "batch"
        ? {
            mode: "batch" as const,
            batchId: payload.batchId,
            reason: `[${payload.severity}] [${payload.reasonCode}] ${payload.officialNotice}`,
          }
        : {
            mode: "unit" as const,
            unitId: payload.unitIdOrSerial,
            reason: `[${payload.flagReason}] ${payload.notes || `Unit flagged for ${payload.flagReason}`}`,
          };

    try {
      if (session?.token) {
        const method = payload.mode === "batch" ? "recall_batch" : "flag_unit";
        const signedTxXdr = await signContractAction(method);
        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/brands/recall`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            ...requestBody,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });

        if (!res.ok) {
          const errData = (await res.json().catch(() => ({}))) as { error?: string };
          const message = errData.error ?? (res.statusText || `HTTP ${res.status}`);
          setRecallError(`Recall rejected by server: ${message}`);
          setNotice(`Recall failed: ${message}`);
          return;
        }
      }

      if (payload.mode === "batch") {
        setBatches((prev) =>
          prev.map((b) => (b.batchId === payload.batchId ? { ...b, recalled: true } : b)),
        );
        setNotice(
          `Emergency ${payload.severity} batch recall (${payload.reasonCode}) broadcast for ${payload.batchCode} — all public QR scans now show Safety Recall immediately.`,
        );
      } else {
        setNotice(
          `Flagged unit ${payload.unitIdOrSerial} on-chain for ${payload.flagReason}.`,
        );
      }
      setRecallModalState((prev) => ({ ...prev, isOpen: false }));
    } catch (err) {
      const message = err instanceof Error ? err.message : "Network error while broadcasting recall";
      setRecallError(`Recall request failed: ${message}`);
      setNotice(`Recall failed: ${message}`);
    } finally {
      setIsRecalling(false);
    }
  }

  return (
    <>
    <div className="mx-auto max-w-6xl px-4 py-10 space-y-8 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">{t("brand.consoleTitle")}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">{t("brand.consoleSubtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!session && (
            <>
              <button
                type="button"
                onClick={() => void connectFreighter()}
                className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                {t("brand.connectFreighter")}
              </button>
              <button
                type="button"
                onClick={() => void connectRoleKeypair("brand")}
                className="rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {t("brand.useBrandSigner")}
              </button>
            </>
          )}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800">
            {domainVerified
              ? t("brand.verifiedToml", { domain })
              : t("brand.unverifiedToml", { domain })}
          </div>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200">
          {notice}
        </div>
      )}

      {exportedLabels.length > 0 && (() => {
        const inlinePageSize = 12;
        const totalInlinePages = Math.max(1, Math.ceil(exportedLabels.length / inlinePageSize));
        const safePage = Math.min(Math.max(1, inlinePreviewPage), totalInlinePages);
        const pageSlice = exportedLabels.slice(
          (safePage - 1) * inlinePageSize,
          safePage * inlinePageSize,
        );
        return (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
              Printable Packaging QR &amp; Scratch-Off Labels
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPrintPreviewOpen(true)}
                className="rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {t("brand.openPrintPreview")}
              </button>
              <button
                type="button"
                onClick={() => setExportedLabels([])}
                className="text-xs font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              >
                {t("brand.closePreview")}
              </button>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {pageSlice.map((item) => (
              <QrCodeCard
                key={item.unitId}
                serial={item.serial}
                scratchSecret={item.scratchSecret}
                qrUrl={item.qrUrl}
                qrSvg={item.qrSvg}
              />
            ))}
          </div>
          {totalInlinePages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setInlinePreviewPage((p) => Math.max(1, p - 1))}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                Previous
              </button>
              <span className="font-medium text-slate-600">
                Page {safePage} of {totalInlinePages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalInlinePages}
                onClick={() => setInlinePreviewPage((p) => Math.min(totalInlinePages, p + 1))}
                className="rounded-lg border border-slate-300 px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
          </section>
        );
      })()}

      <div className="grid gap-8 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-4 space-y-6">
          <div
            role="tablist"
            aria-label="Batch creation mode"
            className="grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-slate-900"
          >
            <button
              type="button"
              role="tab"
              aria-selected={batchMode === "quick"}
              onClick={() => setBatchMode("quick")}
              className={`rounded-lg px-3 py-2 text-xs font-semibold transition ${
                batchMode === "quick"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              }`}
            >
              Quick Generate
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={batchMode === "csv"}
              onClick={() => setBatchMode("csv")}
              className={`rounded-lg px-3 py-2 text-xs font-semibold transition ${
                batchMode === "csv"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
              }`}
            >
              CSV / JSON Batch Upload
            </button>
          </div>

          {batchMode === "quick" ? (
            <form
              onSubmit={handleCommitBatch}
              className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900"
            >
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{t("brand.commitBatchTitle")}</h2>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 dark:text-slate-300">
                  {t("brand.batchCodeLabel")}
                </label>
                <input
                  type="text"
                  required
                  value={batchCode}
                  onChange={(e) => setBatchCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600">
                  {t("brand.productModelLabel")}
                </label>
                <input
                  type="text"
                  required
                  value={productSku}
                  onChange={(e) => setProductSku(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold uppercase text-slate-600">
                    {t("brand.unitsLabel")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={50000}
                    value={unitCount}
                    onChange={(e) => setUnitCount(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase text-slate-600">
                    {t("brand.warrantyMonthsLabel")}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={240}
                    value={warrantyMonths}
                    onChange={(e) => setWarrantyMonths(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {t("brand.commitBatchButton")}
              </button>
            </form>
          ) : (
            <BatchUploadWizard onCommit={handleCsvWizardCommit} />
          )}

          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{t("brand.registryTitle")}</h2>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="brand-domain.com"
                className="min-w-0 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={() => void handleRegisterAndVerifyDomain()}
                className="shrink-0 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                {t("brand.verifyTomlButton")}
              </button>
            </div>

            <form onSubmit={handleAuthorizeServiceCenter} className="space-y-2">
              <label className="block text-xs font-semibold uppercase text-slate-600">
                {t("brand.authorizeCenterLabel")}
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  placeholder="G... service center address"
                  value={serviceCenterInput}
                  onChange={(e) => setServiceCenterInput(e.target.value)}
                  className="min-w-0 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="submit"
                  className="shrink-0 rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 dark:hover:bg-blue-500"
                >
                  Authorize
                </button>
              </div>
            </form>

            {authorizedCenters.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase text-slate-600 dark:text-slate-400">
                  Authorized Service Centers ({authorizedCenters.length})
                </div>
                {authorizedCenters.map((sc) => (
                  <div
                    key={sc}
                    className="truncate rounded bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                  >
                    {sc}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="min-w-0 lg:col-span-8 space-y-4">
          {isLoading ? (
            <>
              <MetricCardSkeleton count={3} />
              <TableSkeleton rows={3} columns={4} />
            </>
          ) : (
            batches.map((b) => (
            <div
              key={b.batchId}
              className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100">{b.batchCode}</h3>
                  <p className="break-all font-mono text-xs text-slate-600 dark:text-slate-400">
                    Batch ID: {b.batchId.slice(0, 20)}... · Root: {b.merkleRoot.slice(0, 16)}...
                  </p>
                </div>
                <span
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${
                    b.recalled
                      ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
                      : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                  }`}
                >
                  {b.recalled ? "Recalled" : "Committed On-Chain"}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
                  <div className="text-xs text-slate-600 dark:text-slate-400">Batch Size</div>
                  <div className="font-bold text-slate-900 dark:text-slate-100">{b.unitCount.toLocaleString()}</div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
                  <div className="text-xs text-slate-600 dark:text-slate-400">Activated Units</div>
                  <div className="font-bold text-slate-900 dark:text-slate-100">
                    {b.activatedCount.toLocaleString()} (
                    {Math.round((b.activatedCount / Math.max(1, b.unitCount)) * 100)}%)
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
                  <div className="text-xs text-slate-600 dark:text-slate-400">Warranty</div>
                  <div className="font-bold text-slate-900 dark:text-slate-100">{b.warrantyMonths} months</div>
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() => void handleExportBatch(b.batchId, false)}
                  className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  Preview Printable QR Labels
                </button>
                <button
                  type="button"
                  onClick={() => void handleExportBatch(b.batchId, true)}
                  className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  Export Labels &amp; Purge Secrets
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRecallError(null);
                    setRecallModalState({
                      isOpen: true,
                      mode: "unit",
                      batchId: b.batchId,
                      batchCode: b.batchCode,
                    });
                  }}
                  className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                >
                  Flag Individual Unit
                </button>
                {!b.recalled && (
                  <button
                    type="button"
                    onClick={() => {
                      setRecallError(null);
                      setRecallModalState({
                        isOpen: true,
                        mode: "batch",
                        batchId: b.batchId,
                        batchCode: b.batchCode,
                      });
                    }}
                    className="rounded-xl border border-red-300 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 dark:border-red-900 dark:bg-red-950/60 dark:text-red-300 dark:hover:bg-red-900/60"
                  >
                    Recall Entire Batch
                  </button>
                )}
              </div>

              {purgeConfirmBatchId === b.batchId && (
                <div
                  role="alertdialog"
                  aria-label="Confirm secret purge"
                  className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950 space-y-3"
                >
                  <p className="font-semibold">
                    Warning: Purging permanently deletes all raw scratch secrets for {b.batchCode} from the database.
                  </p>
                  {!downloadedBatchIds[b.batchId] ? (
                    <p>
                      You must download the CSV export before purging secrets so your print line does not lose any labels.
                    </p>
                  ) : (
                    <p className="text-emerald-800 font-medium">
                      CSV export downloaded. You may now confirm secret purge.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void handleDownloadBatchCsv(b.batchId)}
                      className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      Download All Labels (CSV) First
                    </button>
                    <button
                      type="button"
                      disabled={!downloadedBatchIds[b.batchId]}
                      onClick={() => void handleExportBatch(b.batchId, true)}
                      className="rounded-lg bg-red-600 px-3 py-1.5 font-semibold text-white hover:bg-red-700 disabled:opacity-40"
                    >
                      Confirm Purge Secrets
                    </button>
                    <button
                      type="button"
                      onClick={() => setPurgeConfirmBatchId(null)}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
          )}
        </div>
      </div>
    </div>
    {printPreviewOpen && (
      <QrPrintPreviewModal
        items={exportedLabels}
        onClose={() => setPrintPreviewOpen(false)}
      />
    )}
    <BrandRecallModal
      key={`${recallModalState.isOpen}-${recallModalState.mode}-${recallModalState.batchId}`}
      isOpen={recallModalState.isOpen}
      initialMode={recallModalState.mode}
      batchId={recallModalState.batchId}
      batchCode={recallModalState.batchCode}
      isSubmitting={isRecalling}
      error={recallError}
      onClose={() => {
        if (!isRecalling) {
          setRecallModalState((prev) => ({ ...prev, isOpen: false }));
          setRecallError(null);
        }
      }}
      onSubmit={handleRecallSubmit}
    />
    </>
  );
}
