import Link from "next/link";
import { ArrowDownToLine, ArrowLeft, Ban, FileCheck2, Lock, Scale } from "lucide-react";

export const metadata = {
  title: "Terms of Use, Privacy & Copyright — LinkDrop",
};

export default function TermsPage() {
  return (
    <div className="relative min-h-screen overflow-x-clip bg-[#07070a] text-zinc-100">
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="-top-48 left-1/2 absolute h-[440px] w-[820px] -translate-x-1/2 rounded-full bg-gradient-to-tr from-indigo-600/20 via-violet-600/10 to-emerald-500/10 blur-[135px]" />
        <div className="bg-studio-grid absolute inset-0" />
      </div>

      <header className="sticky top-0 z-20 border-b border-white/[0.07] bg-[#07070a]/75 backdrop-blur-xl">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3.5 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 shadow-lg shadow-indigo-500/25">
              <ArrowDownToLine className="h-4 w-4 text-white" strokeWidth={2.4} aria-hidden="true" />
            </div>
            <span className="text-base font-bold tracking-tight text-white">LinkDrop</span>
          </Link>

          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-white/20 hover:bg-white/[0.08] hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back to Downloader</span>
          </Link>
        </div>
      </header>

      <main className="relative z-10 mx-auto max-w-3xl px-4 py-12 sm:px-6 sm:py-16">
        <div className="mb-10">
          <span className="inline-flex items-center rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs font-semibold text-indigo-300">
            Legal &amp; Compliance
          </span>
          <h1 className="mt-3 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
            Terms of Use, Privacy &amp; Copyright
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-zinc-400">
            Guidelines governing acceptable use, temporary media handling, technical boundaries, and
            copyright protection on LinkDrop.
          </p>
        </div>

        <div className="space-y-4 text-sm leading-relaxed text-zinc-300">
          <section className="rounded-2xl border border-white/10 bg-zinc-900/75 p-6 backdrop-blur-md">
            <div className="mb-2.5 flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
                <FileCheck2 className="h-4 w-4" aria-hidden="true" />
              </div>
              <h2 className="text-base font-bold text-white">1. Acceptable Use &amp; Ownership</h2>
            </div>
            <p className="text-zinc-400">
              You may only use LinkDrop to download content that you own, hold a valid license to save,
              or have explicit permission from the rights holder to download. Users are solely
              responsible for complying with third-party platform Terms of Service and applicable
              copyright laws in their jurisdiction.
            </p>
          </section>

          <section className="rounded-2xl border border-white/10 bg-zinc-900/75 p-6 backdrop-blur-md">
            <div className="mb-2.5 flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
                <Ban className="h-4 w-4" aria-hidden="true" />
              </div>
              <h2 className="text-base font-bold text-white">2. Platform &amp; DRM Limitations</h2>
            </div>
            <p className="text-zinc-400">
              DRM-encrypted streaming services (including Netflix, Disney+, Spotify, Apple TV+, and
              Prime Video), paywalled media, and private or login-restricted videos without authorized
              access are strictly unsupported and cannot be downloaded.
            </p>
          </section>

          <section className="rounded-2xl border border-white/10 bg-zinc-900/75 p-6 backdrop-blur-md">
            <div className="mb-2.5 flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
                <Lock className="h-4 w-4" aria-hidden="true" />
              </div>
              <h2 className="text-base font-bold text-white">3. Privacy &amp; Zero-Retention Storage</h2>
            </div>
            <p className="text-zinc-400">
              LinkDrop processes streams inside isolated temporary folders and deletes every temporary
              file immediately once your download finishes or is cancelled. No user media archives or
              download histories are stored permanently on the server.
            </p>
          </section>

          <section className="rounded-2xl border border-white/10 bg-zinc-900/75 p-6 backdrop-blur-md">
            <div className="mb-2.5 flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
                <Scale className="h-4 w-4" aria-hidden="true" />
              </div>
              <h2 className="text-base font-bold text-white">4. Copyright &amp; DMCA Takedown Contact</h2>
            </div>
            <p className="text-zinc-400">
              LinkDrop does not host, index, or redistribute third-party media files. Rights holders
              with copyright concerns or takedown inquiries should contact the server administrator
              with the relevant source URL and proof of ownership.
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}
