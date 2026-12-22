"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { LanguageSelector } from "@/components/LanguageSelector";
import { PasskeyOnboardingModal } from "@/components/PasskeyOnboardingModal";
import { ThemeToggle } from "@/components/ThemeToggle";
import { WalletSelectModal } from "@/components/WalletSelectModal";
import { useI18n } from "@/lib/i18n";
import { useWallet } from "@/lib/wallet-context";

export function Navbar() {
  const { t } = useI18n();
  const pathname = usePathname();
  const { session, connecting, disconnect } = useWallet();
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [passkeyModalOpen, setPasskeyModalOpen] = useState(false);
  const walletMenuRef = useRef<HTMLDivElement>(null);

  const navItems = [
    { href: "/", label: t("nav.verify"), match: (p: string) => p === "/" || p.startsWith("/v/") || p.startsWith("/01/") },
    { href: "/owner", label: t("nav.owner"), match: (p: string) => p.startsWith("/owner") },
    { href: "/service", label: t("nav.service"), match: (p: string) => p.startsWith("/service") },
    { href: "/brand", label: t("nav.brands"), match: (p: string) => p.startsWith("/brand") },
  ];

  useEffect(() => {
    setMobileNavOpen(false);
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    function handleClickOutside(e: MouseEvent) {
      if (walletMenuRef.current && !walletMenuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [menuOpen]);

  async function handleCopyAddress() {
    if (!session?.address || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(session.address);
      setCopiedAddress(true);
      setTimeout(() => setCopiedAddress(false), 1800);
    } catch {
      // Clipboard write unavailable
    }
  }

  return (
    <>
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-slate-900/90">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5 shrink-0">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-sm font-bold text-white shadow-sm dark:bg-blue-600">
              V
            </span>
            <div className="flex items-center">
              <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100">Veritag</span>
              <span className="ml-2 hidden rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/70 dark:text-blue-300 sm:inline-block">
                Stellar Soroban
              </span>
            </div>
          </Link>

          <div className="flex items-center gap-2 sm:gap-3">
            <nav aria-label="Primary navigation" className="hidden items-center gap-1 text-sm font-medium md:flex">
              {navItems.map((item) => {
                const active = item.match(pathname ?? "/");
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={`rounded-lg px-3 py-1.5 transition ${
                      active
                        ? "bg-slate-900 text-white shadow-sm dark:bg-blue-600/20 dark:text-blue-300 dark:ring-1 dark:ring-blue-500/40"
                        : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                    }`}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>

            <div className="hidden items-center gap-2 sm:flex">
              <ThemeToggle />
              <LanguageSelector />
            </div>

            <div ref={walletMenuRef} className="relative">
              <button
                type="button"
                aria-expanded={session ? menuOpen : undefined}
                aria-haspopup={session ? "menu" : "dialog"}
                onClick={() => {
                  if (session) {
                    setMenuOpen((prev) => !prev);
                  } else {
                    setWalletModalOpen(true);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {session && (
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                )}
                {session
                  ? `${session.address.slice(0, 5)}...${session.address.slice(-4)}`
                  : connecting
                    ? t("nav.connecting")
                    : t("nav.connectWallet")}
              </button>

              {menuOpen && session && (
                <div
                  role="menu"
                  className="absolute right-0 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-2xl border border-slate-200 bg-white p-4 shadow-xl space-y-2.5 z-50 dark:border-slate-700 dark:bg-slate-900"
                >
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Stellar &amp; Soroban Wallets
                  </div>
                  <div className="space-y-2">
                    <div className="rounded-xl bg-slate-50 p-2.5 text-xs dark:bg-slate-800">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-100">
                          {session.label}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyAddress()}
                          className="rounded-md px-2 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/60"
                        >
                          {copiedAddress ? "Copied!" : "Copy"}
                        </button>
                      </div>
                      <div className="mt-1 break-all font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {session.address}
                      </div>
                      <div className="mt-1 text-[11px] text-emerald-700 font-medium dark:text-emerald-400">
                        {session.token ? "Authenticated Session Active" : "Wallet Connected"}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setWalletModalOpen(true);
                      }}
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Switch Wallet
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        disconnect();
                        setMenuOpen(false);
                      }}
                      className="w-full rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 transition hover:bg-red-100 dark:border-red-900 dark:bg-red-950/60 dark:text-red-300 dark:hover:bg-red-900/60"
                    >
                      {t("nav.disconnect")}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              aria-label={mobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen((prev) => !prev)}
              className="inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white p-2 text-slate-700 hover:bg-slate-100 md:hidden dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-4 w-4"
              >
                {mobileNavOpen ? (
                  <path d="M18 6 6 18M6 6l12 12" />
                ) : (
                  <>
                    <line x1="4" x2="20" y1="6" y2="6" />
                    <line x1="4" x2="20" y1="12" y2="12" />
                    <line x1="4" x2="20" y1="18" y2="18" />
                  </>
                )}
              </svg>
            </button>
          </div>
        </div>

        {mobileNavOpen && (
          <div className="border-t border-slate-200 bg-white px-4 py-3 space-y-3 md:hidden dark:border-slate-800 dark:bg-slate-900">
            <nav aria-label="Mobile navigation" className="grid grid-cols-2 gap-2 text-sm font-medium">
              {navItems.map((item) => {
                const active = item.match(pathname ?? "/");
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={`rounded-xl px-3 py-2 text-center transition ${
                      active
                        ? "bg-slate-900 text-white dark:bg-blue-600/25 dark:text-blue-300 dark:ring-1 dark:ring-blue-500/40"
                        : "bg-slate-50 text-slate-700 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    }`}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <div className="flex items-center justify-between gap-2 pt-1 sm:hidden">
              <ThemeToggle />
              <LanguageSelector />
            </div>
          </div>
        )}
      </header>

      <WalletSelectModal
        open={walletModalOpen}
        onClose={() => setWalletModalOpen(false)}
        onRequestPasskeyOnboarding={() => setPasskeyModalOpen(true)}
      />

      <PasskeyOnboardingModal
        open={passkeyModalOpen}
        onClose={() => setPasskeyModalOpen(false)}
      />
    </>
  );
}
