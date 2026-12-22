"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { MetricCardSkeleton } from "@/components/MetricCardSkeleton";
import { PasskeyOnboardingModal } from "@/components/PasskeyOnboardingModal";
import { TableSkeleton } from "@/components/TableSkeleton";
import { TransferCountdownCard } from "@/components/TransferCountdownCard";
import { WarrantyCertificate } from "@/components/WarrantyCertificate";
import { WarrantyClaimForm } from "@/components/WarrantyClaimForm";
import { useI18n } from "@/lib/i18n";
import { PUBLIC_CONFIG } from "@/lib/stellar";
import type { BackupPasskeyCredential } from "@/lib/passkey";
import { useWallet } from "@/lib/wallet-context";

interface OwnedProductItem {
  unitId: string;
  model: string;
  serial: string;
  brandDomain: string;
  warrantyDaysRemaining: number;
  claimsUsed: number;
  txHash?: string;
}

const INITIAL_PRODUCTS: OwnedProductItem[] = [
  {
    unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
    model: "Chronos Titan Automatic 41mm",
    serial: "CH-2026-ACTIVE-04",
    brandDomain: "chronos-watches.swiss",
    warrantyDaysRemaining: 630,
    claimsUsed: 1,
    txHash: "4e9b2f7a1c8d3065a2b4c6d8e0f123456789abcdef0123456789abcdef012345",
  },
];

function OwnerPortalContent() {
  const { t } = useI18n();
  const searchParams = useSearchParams();
  const {
    session,
    connectPasskey,
    connectRoleKeypair,
    addBackupPasskey,
    removeBackupPasskey,
    signContractAction,
  } = useWallet();
  const [products, setProducts] = useState<OwnedProductItem[]>(INITIAL_PRODUCTS);
  const [transferOffers, setTransferOffers] = useState<
    Record<string, { code: string; expiresAt: number }>
  >({});
  const [redeemUnitId, setRedeemUnitId] = useState("");
  const [redeemCode, setRedeemCode] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [selectedCertUnit, setSelectedCertUnit] = useState<OwnedProductItem | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [passkeyOnboardingOpen, setPasskeyOnboardingOpen] = useState(false);
  const [backupLabel, setBackupLabel] = useState("Backup Device Passkey");
  const [backupPasskeys, setBackupPasskeys] = useState<BackupPasskeyCredential[]>([]);

  const loadOwnerUnits = useCallback(async (address: string, token: string) => {
    setIsLoading(true);
    try {
      const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/owners/${encodeURIComponent(address)}/units`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        units: Array<{
          unitId: string;
          brand: string;
          batchId: string;
          warrantyExpiry: number;
          claimsUsed: number;
        }>;
      };
      if (data.units.length > 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        setProducts(
          data.units.map((u) => ({
            unitId: u.unitId,
            model: `Verified Unit ${u.unitId.slice(0, 10)}...`,
            serial: `BATCH-${u.batchId.slice(0, 8)}`,
            brandDomain: `${u.brand.slice(0, 8)}...`,
            warrantyDaysRemaining: Math.max(0, Math.round((u.warrantyExpiry - nowSec) / 86_400)),
            claimsUsed: u.claimsUsed,
          })),
        );
      }
    } catch {
      // Keep demo items when offline
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    const redeemParam = searchParams.get("redeem");
    const unitIdParam = searchParams.get("unitId");
    if (redeemParam) {
      setRedeemCode(redeemParam);
    }
    if (unitIdParam) {
      setRedeemUnitId(unitIdParam);
    }
  }, [searchParams]);

  useEffect(() => {
    if (session?.address && session?.token) {
      void loadOwnerUnits(session.address, session.token);
    }
  }, [session?.address, session?.token, loadOwnerUnits]);

  useEffect(() => {
    const redeemParam = searchParams.get("redeem");
    const unitIdParam = searchParams.get("unitId");
    if (redeemParam) {
      setRedeemCode(redeemParam);
    }
    if (unitIdParam) {
      setRedeemUnitId(unitIdParam);
    }
  }, [searchParams]);

  useEffect(() => {
    if (!session?.address || session.walletType !== "passkey") {
      setBackupPasskeys([]);
      return;
    }
    try {
      const raw = localStorage.getItem(`veritag_backup_passkeys_${session.address}`);
      setBackupPasskeys(raw ? (JSON.parse(raw) as BackupPasskeyCredential[]) : []);
    } catch {
      setBackupPasskeys([]);
    }
  }, [session?.address, session?.walletType]);

  async function handleAddBackupPasskey() {
    const added = await addBackupPasskey(backupLabel.trim() || "Backup Device Passkey");
    if (added) {
      setBackupPasskeys((prev) => [...prev, added]);
      setFeedback(`Added backup recovery passkey "${added.label}" (${added.credentialId.slice(0, 12)}...).`);
    }
  }

  async function handleRemoveBackupPasskey(credentialId: string) {
    const removed = await removeBackupPasskey(credentialId);
    if (removed) {
      setBackupPasskeys((prev) => prev.filter((b) => b.credentialId !== credentialId));
      setFeedback(`Removed backup recovery passkey ${credentialId.slice(0, 12)}...`);
    }
  }

  async function handleConnectPasskey() {
    const connected = await connectPasskey("Veritag Owner Passkey");
    if (connected) {
      setFeedback(`Connected passkey smart wallet ${connected.address.slice(0, 12)}...`);
    }
  }

  async function handleGenerateTransferCode(unitId: string) {
    if (session?.token) {
      try {
        const signedTxXdr = await signContractAction("create_transfer_offer");
        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/transfer/offer`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            unitId,
            ttlSeconds: 86_400,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            transferCode: string;
            sponsoredTxHash?: string;
          };
          setTransferOffers((prev) => ({
            ...prev,
            [unitId]: {
              code: data.transferCode,
              expiresAt: Math.floor(Date.now() / 1000) + 86_400,
            },
          }));
          setFeedback(
            `Signed & generated 24-hour one-time resale code anchored to your unit.${
              data.sponsoredTxHash ? ` [Tx: ${data.sponsoredTxHash.slice(0, 12)}...]` : ""
            }`,
          );
          return;
        }
      } catch {
        // Offline fallback
      }
    }
    const code = `XFER-${unitId.slice(0, 4).toUpperCase()}-${Math.floor(100000 + Math.random() * 900000)}`;
    setTransferOffers((prev) => ({
      ...prev,
      [unitId]: {
        code,
        expiresAt: Math.floor(Date.now() / 1000) + 86_400,
      },
    }));
    setFeedback(
      "Generated 24-hour one-time resale code. Share this with the buyer to transfer ownership and remaining warranty.",
    );
  }

  async function handleCancelTransferOffer(unitId: string) {
    if (session?.token) {
      try {
        const signedTxXdr = await signContractAction("cancel_transfer_offer");
        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/transfer/offer`, {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            unitId,
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
        if (!res.ok && res.status !== 404) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          setFeedback(`Cancel offer failed: ${err.error ?? res.statusText}`);
          return;
        }
      } catch {
        // Offline fallback — clear local offer
      }
    }
    setTransferOffers((prev) => {
      const next = { ...prev };
      delete next[unitId];
      return next;
    });
    setFeedback(`Cancelled resale transfer offer for unit ${unitId.slice(0, 12)}...`);
  }

  async function handleRedeemSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!redeemUnitId.trim() || !redeemCode.trim()) return;
    if (session?.token) {
      try {
        const signedTxXdr = await signContractAction("redeem_transfer");
        const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/transfer/redeem`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify({
            unitId: redeemUnitId.trim(),
            code: redeemCode.trim(),
            ...(signedTxXdr ? { signedTxXdr } : {}),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { sponsoredTxHash?: string };
          setFeedback(
            `Ownership & remaining warranty transferred to ${session.address.slice(0, 10)}...!${
              data.sponsoredTxHash ? ` [Tx: ${data.sponsoredTxHash.slice(0, 12)}...]` : ""
            }`,
          );
          setRedeemCode("");
          await loadOwnerUnits(session.address, session.token);
          return;
        }
        const err = (await res.json()) as { error?: string };
        setFeedback(`Redeem failed: ${err.error ?? res.statusText}`);
        return;
      } catch {
        // Offline fallback
      }
    }
    setFeedback(
      `Submitted sponsored redeem_transfer for unit ${redeemUnitId.slice(0, 12)}... with one-time code.`,
    );
    setRedeemCode("");
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 space-y-8 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">{t("ownership.portalTitle")}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">{t("ownership.portalSubtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (session) {
                void handleConnectPasskey();
              } else {
                setPasskeyOnboardingOpen(true);
              }
            }}
            className="rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            {session
              ? `${session.label}: ${session.address.slice(0, 8)}...`
              : t("ownership.createPasskeyWallet")}
          </button>
          {!session && (
            <button
              type="button"
              onClick={() => void connectRoleKeypair("owner")}
              className="rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
            >
              {t("ownership.quickOwnerSigner")}
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200">
          {feedback}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2 space-y-4">
          {isLoading ? (
            <>
              <MetricCardSkeleton count={2} />
              <TableSkeleton rows={3} columns={3} />
            </>
          ) : (
            products.map((item) => (
            <div
              key={item.unitId}
              className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-xs font-semibold text-blue-600 dark:text-blue-400">{item.brandDomain}</span>
                  <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">{item.model}</h2>
                  <p className="break-all font-mono text-xs text-slate-600 dark:text-slate-400">Unit ID: {item.unitId}</p>
                </div>
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
                  {t("ownership.daysWarrantyLeft", { days: item.warrantyDaysRemaining })}
                </span>
              </div>

              <div className="grid gap-3 pt-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => void handleGenerateTransferCode(item.unitId)}
                  className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  {t("ownership.createTransferCode")}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedCertUnit(item)}
                  className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200 dark:hover:bg-amber-900/60"
                >
                  {t("ownership.downloadCertificate")}
                </button>
              </div>

              {(() => {
                const offer = transferOffers[item.unitId];
                if (!offer) return null;
                return (
                  <TransferCountdownCard
                    unitId={item.unitId}
                    transferCode={offer.code}
                    expiresAt={offer.expiresAt}
                    onExpired={() =>
                      setTransferOffers((prev) => {
                        const next = { ...prev };
                        delete next[item.unitId];
                        return next;
                      })
                    }
                    onCancel={() => handleCancelTransferOffer(item.unitId)}
                  />
                );
              })()}
            </div>
          ))
          )}
        </div>

        <div className="min-w-0 space-y-6">
          <form
            onSubmit={handleRedeemSubmit}
            className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 h-fit dark:border-slate-800 dark:bg-slate-900"
          >
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{t("ownership.redeemTitle")}</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t("ownership.redeemSubtitle")}</p>
            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 dark:text-slate-300">
                {t("ownership.unitIdLabel")}
              </label>
              <input
                type="text"
                required
                placeholder="64-char hex unit ID"
                value={redeemUnitId}
                onChange={(e) => setRedeemUnitId(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 dark:text-slate-300">
                {t("ownership.transferCodeInputLabel")}
              </label>
              <input
                type="text"
                required
                placeholder="XFER-XXXX-XXXXXX"
                value={redeemCode}
                onChange={(e) => setRedeemCode(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>
            <button
              type="submit"
              className="w-full rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {t("ownership.redeemButton")}
            </button>
          </form>

          {session?.walletType === "passkey" && (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 dark:border-slate-800 dark:bg-slate-900">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Manage Recovery Passkeys</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Register a backup passkey signer (<span className="font-mono">add_signer</span>)
                  so you never lose access to your smart wallet if your primary device is lost.
                </p>
              </div>

              {session.credentialId && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs dark:border-emerald-800 dark:bg-emerald-950/60">
                  <div className="font-semibold text-emerald-900 dark:text-emerald-200">Primary Passkey</div>
                  <div className="truncate font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                    {session.credentialId}
                  </div>
                </div>
              )}

              {backupPasskeys.length > 0 && (
                <ul className="space-y-2">
                  {backupPasskeys.map((bp) => (
                    <li
                      key={bp.credentialId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-800 dark:text-slate-100">{bp.label}</div>
                        <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {bp.credentialId}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRemoveBackupPasskey(bp.credentialId)}
                        className="shrink-0 rounded-lg px-2 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/60"
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="space-y-2">
                <input
                  type="text"
                  value={backupLabel}
                  onChange={(e) => setBackupLabel(e.target.value)}
                  placeholder="Backup passkey label"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => void handleAddBackupPasskey()}
                  className="w-full rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                >
                  Add Backup Passkey
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <WarrantyClaimForm
        units={products}
        onClaimSubmitted={(result) =>
          setFeedback(
            `Filed warranty claim #${result.claimId} (Evidence SHA-256: ${result.reportHash.slice(0, 14)}...)`,
          )
        }
      />

      {selectedCertUnit && (
        <WarrantyCertificate
          data={{
            unitId: selectedCertUnit.unitId,
            model: selectedCertUnit.model,
            serial: selectedCertUnit.serial,
            brandDomain: selectedCertUnit.brandDomain,
            ownerAddress:
              session?.address ?? "GB9M4...2P8W (Connect Passkey for full Stellar address)",
            txHash: selectedCertUnit.txHash,
            contractId: PUBLIC_CONFIG.contractId,
            expiresAt: new Date(
              Date.now() + selectedCertUnit.warrantyDaysRemaining * 86_400 * 1000,
            )
              .toISOString()
              .slice(0, 10),
            warrantyDaysRemaining: selectedCertUnit.warrantyDaysRemaining,
            claimsUsed: selectedCertUnit.claimsUsed,
          }}
          onClose={() => setSelectedCertUnit(null)}
        />
      )}

      <PasskeyOnboardingModal
        open={passkeyOnboardingOpen}
        onClose={() => setPasskeyOnboardingOpen(false)}
      />
    </div>
  );
}

export default function OwnerPortalPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-5xl px-4 py-10 space-y-8 sm:px-6">
          <MetricCardSkeleton count={2} />
          <TableSkeleton rows={3} columns={3} />
        </div>
      }
    >
      <OwnerPortalContent />
    </Suspense>
  );
}
