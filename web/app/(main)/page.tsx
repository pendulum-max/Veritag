"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { QrScanner } from "@/components/QrScanner";
import { useI18n } from "@/lib/i18n";

const DEMO_BRAND = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
const DEMO_BATCH = "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";
const DEMO_SERIAL = "CH-2026-000101";

const PRESETS = [
  {
    label: "Authentic · Unclaimed",
    serial: "CH-2026-000101",
    dotClass: "bg-emerald-500",
    badgeClass:
      "border border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100 dark:border-emerald-800/80 dark:bg-emerald-950/70 dark:text-emerald-200 dark:hover:bg-emerald-900/70",
  },
  {
    label: "Authentic · Active Warranty",
    serial: "CH-2026-ACTIVE-04",
    dotClass: "bg-blue-500",
    badgeClass:
      "border border-blue-200 bg-blue-50 text-blue-900 hover:bg-blue-100 dark:border-blue-800/80 dark:bg-blue-950/70 dark:text-blue-200 dark:hover:bg-blue-900/70",
  },
  {
    label: "Duplicate Claim Warning",
    serial: "CH-2026-DUP-88",
    dotClass: "bg-amber-500",
    badgeClass:
      "border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-800/80 dark:bg-amber-950/70 dark:text-amber-200 dark:hover:bg-amber-900/70",
  },
  {
    label: "Safety Recalled Batch",
    serial: "CH-2026-RECALL-19",
    dotClass: "bg-red-500",
    badgeClass:
      "border border-red-200 bg-red-50 text-red-900 hover:bg-red-100 dark:border-red-800/80 dark:bg-red-950/70 dark:text-red-200 dark:hover:bg-red-900/70",
  },
  {
    label: "Counterfeit / Unknown",
    serial: "FAKE-000999",
    dotClass: "bg-slate-400",
    badgeClass:
      "border border-slate-200 bg-slate-100 text-slate-800 hover:bg-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700",
  },
];

const WORKFLOW_STEPS = [
  { step: "1", title: "Scan QR Tag", detail: "Camera, SVG label, or serial lookup" },
  { step: "2", title: "Verify Merkle Proof", detail: "Checked against Stellar Soroban" },
  { step: "3", title: "Activate Warranty", detail: "Passkey-secured ownership & transfers" },
];

export default function HomePage() {
  const router = useRouter();
  const { t } = useI18n();
  const [brand, setBrand] = useState(DEMO_BRAND);
  const [batch, setBatch] = useState(DEMO_BATCH);
  const [serial, setSerial] = useState(DEMO_SERIAL);

  const isModified = brand !== DEMO_BRAND || batch !== DEMO_BATCH || serial !== DEMO_SERIAL;

  function handleResetDemo() {
    setBrand(DEMO_BRAND);
    setBatch(DEMO_BATCH);
    setSerial(DEMO_SERIAL);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!brand.trim() || !batch.trim() || !serial.trim()) return;
    router.push(
      `/v/${encodeURIComponent(brand.trim())}/${encodeURIComponent(batch.trim())}/${encodeURIComponent(serial.trim())}`,
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-12">
      <div className="grid gap-8 lg:grid-cols-12 lg:items-start">
        <div className="min-w-0 lg:col-span-7 space-y-6">
          <div className="inline-flex items-center gap-2 rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/70 dark:text-blue-300">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-600 dark:bg-blue-400" aria-hidden="true" />
            {t("verification.heroBadge")}
          </div>

          <div className="space-y-3">
            <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white sm:text-5xl">
              {t("verification.heroTitle")}
            </h1>
            <p className="max-w-2xl text-base leading-relaxed text-slate-600 dark:text-slate-300 sm:text-lg">
              {t("verification.heroSubtitle")}
            </p>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-3">
            {WORKFLOW_STEPS.map((item) => (
              <div
                key={item.step}
                className="rounded-xl border border-slate-200/90 bg-white/80 p-3 shadow-sm dark:border-slate-800 dark:bg-slate-900/70"
              >
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-[11px] font-bold text-white dark:bg-blue-600">
                    {item.step}
                  </span>
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {item.title}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-400">{item.detail}</p>
              </div>
            ))}
          </div>

          <div className="space-y-2.5">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {t("verification.demosLabel")}
            </p>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <Link
                  key={p.serial}
                  href={`/v/${DEMO_BRAND}/${DEMO_BATCH}/${p.serial}`}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${p.badgeClass}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${p.dotClass}`} aria-hidden="true" />
                  <span>{p.label}</span>
                  <span aria-hidden="true">→</span>
                </Link>
              ))}
            </div>
          </div>

          <QrScanner />
        </div>

        <div className="min-w-0 lg:col-span-5 lg:sticky lg:top-24">
          <form
            onSubmit={handleSubmit}
            className="rounded-2xl border border-slate-200 bg-white p-5 shadow-md space-y-4 dark:border-slate-800 dark:bg-slate-900 sm:p-6"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 sm:text-lg">
                  {t("verification.formTitle")}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {t("verification.formSubtitle")}
                </p>
              </div>
              {isModified && (
                <button
                  type="button"
                  onClick={handleResetDemo}
                  className="shrink-0 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Reset demo
                </button>
              )}
            </div>

            <div>
              <label
                htmlFor="brand-address-input"
                className="block text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300"
              >
                {t("verification.brandAddressLabel")}
              </label>
              <input
                id="brand-address-input"
                type="text"
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-300 bg-slate-50/50 px-3 py-2 font-mono text-xs text-slate-900 transition focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-400 dark:focus:bg-slate-950"
              />
              <p className="mt-1 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                {brand.length > 10 ? `${brand.slice(0, 6)}...${brand.slice(-4)}` : brand}
              </p>
            </div>

            <div>
              <label
                htmlFor="batch-id-input"
                className="block text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300"
              >
                {t("verification.batchIdLabel")}
              </label>
              <input
                id="batch-id-input"
                type="text"
                value={batch}
                onChange={(e) => setBatch(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-300 bg-slate-50/50 px-3 py-2 font-mono text-xs text-slate-900 transition focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-400 dark:focus:bg-slate-950"
              />
            </div>

            <div>
              <label
                htmlFor="serial-number-input"
                className="block text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300"
              >
                {t("verification.serialLabel")}
              </label>
              <input
                id="serial-number-input"
                type="text"
                value={serial}
                onChange={(e) => setSerial(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-300 bg-slate-50/50 px-3 py-2 font-mono text-sm text-slate-900 transition focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-blue-400 dark:focus:bg-slate-950"
              />
            </div>

            <button
              type="submit"
              className="w-full rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:hover:bg-blue-500 dark:focus-visible:ring-offset-slate-900"
            >
              {t("verification.verifyButton")}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
