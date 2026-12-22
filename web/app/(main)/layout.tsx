import Link from "next/link";
import { Navbar } from "@/components/Navbar";

export default function MainLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Navbar />
      <main className="veritag-hero-bg flex-1">{children}</main>
      <footer className="border-t border-slate-200 bg-white/80 py-6 text-xs text-slate-600 backdrop-blur dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-400">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 sm:flex-row sm:px-6">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-slate-900 text-[10px] font-bold text-white dark:bg-blue-600">
              V
            </span>
            <span>
              Veritag · Powered by <strong className="font-semibold text-slate-800 dark:text-slate-200">Stellar Soroban</strong>
            </span>
          </div>
          <nav aria-label="Footer navigation" className="flex flex-wrap items-center justify-center gap-4">
            <Link href="/" className="transition hover:text-slate-900 dark:hover:text-white">
              Verify
            </Link>
            <Link href="/owner" className="transition hover:text-slate-900 dark:hover:text-white">
              Owner Portal
            </Link>
            <Link href="/service" className="transition hover:text-slate-900 dark:hover:text-white">
              Service Center
            </Link>
            <Link href="/brand" className="transition hover:text-slate-900 dark:hover:text-white">
              Brand Console
            </Link>
          </nav>
        </div>
      </footer>
    </>
  );
}
