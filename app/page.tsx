"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  DownloadCloud,
  History,
  Moon,
  RotateCcw,
  ShieldCheck,
  Sun,
  Trash2,
} from "lucide-react";
import { LinkInput } from "@/components/LinkInput";
import {
  ResultCard,
  ResultCardSkeleton,
  type DownloadTriggerOptions,
  type MediaInfoResponse,
  type PlaylistEntryResponse,
  type ReadyFileState,
} from "@/components/ResultCard";
import { type ClientProgressState } from "@/components/ProgressBar";
import { type AudioBitrateOption } from "@/components/QualitySelect";
import { Toast, type ToastMessage } from "@/components/Toast";

// Minimal File System Access API types for Chromium desktop folder downloads
interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStream>;
}

interface FileSystemDirectoryHandleLike {
  name: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FileSystemDirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FileSystemFileHandleLike>;
}

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: {
    mode?: "read" | "readwrite";
  }) => Promise<FileSystemDirectoryHandleLike>;
};

interface HistoryEntry {
  url: string;
  title: string;
  site: string;
  type: "video" | "audio";
  timestamp: number;
}

const HISTORY_KEY = "linkdrop_download_history_v1";
const THEME_KEY = "linkdrop_theme_v1";
const MAX_HISTORY = 8;
const API_BASE = (process.env.NEXT_PUBLIC_API_BASE_URL || "").replace(/\/$/, "");

async function readApiError(response: Response, defaultMessage: string): Promise<string> {
  try {
    const body = await response.json();
    if (typeof body?.error === "string" && body.error.trim()) return body.error;
  } catch {
    // Hosting gateways can send a plain-text or HTML error page.
  }
  return defaultMessage;
}

function sanitizeFolderOrFilePart(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize("NFC")
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 90)
    .replace(/[\s.]+$/g, "");
  return cleaned || fallback;
}

function detectIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ sends Macintosh UA with touch points
  return /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
}

function detectCanFileShare(): boolean {
  if (typeof navigator === "undefined" || typeof File === "undefined") return false;
  return typeof navigator.share === "function" && typeof navigator.canShare === "function";
}

function makeJobId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function triggerBrowserAnchorDownload(downloadUrl: string, filename?: string): void {
  const anchor = document.createElement("a");
  anchor.href = downloadUrl;
  if (filename) {
    anchor.download = filename;
  }
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

async function streamUrlToFileHandle(
  downloadUrl: string,
  fileHandle: FileSystemFileHandleLike,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(downloadUrl, { signal });
  if (!res.ok || !res.body) {
    throw new Error("Failed to read prepared media stream");
  }

  try {
    const writable = await fileHandle.createWritable();
    await res.body.pipeTo(writable, { signal });
  } catch (err) {
    await res.body.cancel().catch(() => {});
    throw err;
  }
}

export default function HomePage() {
  const [url, setUrl] = useState("");
  const [checkedUrl, setCheckedUrl] = useState("");
  const [info, setInfo] = useState<MediaInfoResponse | null>(null);
  const [selectedQuality, setSelectedQuality] = useState("best");
  const [selectedAudioBitrate, setSelectedAudioBitrate] =
    useState<AudioBitrateOption>("320");
  const [isChecking, setIsChecking] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [activeDownloadType, setActiveDownloadType] = useState<"video" | "audio" | null>(
    null,
  );
  const [progress, setProgress] = useState<ClientProgressState | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [isDark, setIsDark] = useState(true);
  const [readyFile, setReadyFile] = useState<ReadyFileState | null>(null);
  const [canShareFiles, setCanShareFiles] = useState(false);
  const [isSharingToPhotos, setIsSharingToPhotos] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const queueAbortRef = useRef<AbortController | null>(null);
  const readyBlobUrlRef = useRef<string | null>(null);
  const savePlaylistItemRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setCanShareFiles(detectCanFileShare());
    try {
      const savedTheme = localStorage.getItem(THEME_KEY);
      if (savedTheme === "light") {
        setIsDark(false);
        document.documentElement.classList.remove("dark");
      } else {
        setIsDark(true);
        document.documentElement.classList.add("dark");
      }

      const rawHistory = localStorage.getItem(HISTORY_KEY);
      if (rawHistory) {
        const parsed = JSON.parse(rawHistory) as HistoryEntry[];
        if (Array.isArray(parsed)) {
          setHistory(parsed.slice(0, MAX_HISTORY));
        }
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
      queueAbortRef.current?.abort();
      if (readyBlobUrlRef.current) URL.revokeObjectURL(readyBlobUrlRef.current);
    };
  }, []);

  const showToast = useCallback((type: "error" | "success", text: string) => {
    setToast({ id: String(Date.now()), type, text });
  }, []);

  const toggleTheme = () => {
    const nextDark = !isDark;
    setIsDark(nextDark);
    if (nextDark) {
      document.documentElement.classList.add("dark");
    } else {
      document.documentElement.classList.remove("dark");
    }
    try {
      localStorage.setItem(THEME_KEY, nextDark ? "dark" : "light");
    } catch {
      // Ignore
    }
  };

  const pushHistory = useCallback((entry: HistoryEntry) => {
    setHistory((prev) => {
      const filtered = prev.filter(
        (item) => !(item.url === entry.url && item.type === entry.type),
      );
      const updated = [entry, ...filtered].slice(0, MAX_HISTORY);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));
      } catch {
        // Ignore
      }
      return updated;
    });
  }, []);

  const clearHistory = () => {
    setHistory([]);
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {
      // Ignore
    }
  };

  const checkLink = useCallback(
    async (targetUrl?: string) => {
      const linkToCheck = (targetUrl ?? url).trim();
      if (!linkToCheck) return;

      setIsChecking(true);
      if (readyBlobUrlRef.current) {
        URL.revokeObjectURL(readyBlobUrlRef.current);
        readyBlobUrlRef.current = null;
      }
      setInfo(null);
      setReadyFile(null);
      setToast(null);
      setSelectedQuality("best");

      try {
        const res = await fetch(
          `${API_BASE}/api/info?url=${encodeURIComponent(linkToCheck)}`,
        );
        if (!res.ok) {
          const message = res.status === 504
            ? "The server took too long to check this link. Try again in a moment."
            : "Could not load details for that link.";
          showToast("error", await readApiError(res, message));
          return;
        }

        setInfo((await res.json()) as MediaInfoResponse);
        setCheckedUrl(linkToCheck);
      } catch {
        showToast(
          "error",
          "Network error while checking this link. Please make sure the server is running.",
        );
      } finally {
        setIsChecking(false);
      }
    },
    [url, showToast],
  );

  const cancelActiveQueue = useCallback(() => {
    queueAbortRef.current?.abort();
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, []);

  /**
   * Downloads a single media item on the server while streaming SSE progress,
   * returning `{ downloadUrl, filename }`.
   */
  const prepareSingleItem = async (params: {
    targetUrl: string;
    type: "video" | "audio";
    title: string;
    playlist?: boolean;
    playlistItems?: number[];
    queueMeta?: {
      currentItem: number;
      totalItems: number;
      currentTitle: string;
      targetFolderName?: string;
    };
    signal: AbortSignal;
  }): Promise<{
    downloadUrl: string;
    filename: string;
    blob?: Blob;
    revokeAfter?: boolean;
  }> => {
    const jobId = makeJobId();
    const iosDevice = detectIosDevice();
    const defaultFilename = `${sanitizeFolderOrFilePart(params.title, "download")}.${
      params.type === "audio" ? "mp3" : "mp4"
    }`;

    setProgress({
      stage: "fetching",
      percent: 0,
      speed: null,
      eta: null,
      currentItem: params.queueMeta?.currentItem,
      totalItems: params.queueMeta?.totalItems,
      currentTitle: params.queueMeta?.currentTitle,
      targetFolderName: params.queueMeta?.targetFolderName,
    });

    // A serverless backend needs to prepare and stream the file in one invocation.
    if (info?.serverless) {
      const qs = new URLSearchParams({
        url: params.targetUrl,
        type: params.type,
        title: params.title,
      });
      if (params.targetUrl !== checkedUrl) qs.set("referer", checkedUrl);
      if (iosDevice) {
        qs.set("preferH264", "1");
      }
      if (params.playlist) {
        qs.set("playlist", "1");
      }
      if (params.playlistItems && params.playlistItems.length > 0) {
        qs.set("playlistItems", params.playlistItems.join(","));
      }
      if (params.type === "video" && selectedQuality !== "best") {
        qs.set("height", selectedQuality);
      }
      if (params.type === "audio") {
        qs.set("audioBitrate", selectedAudioBitrate);
      }

      setProgress((prev) =>
        prev ? { ...prev, stage: "downloading", percent: 0 } : null,
      );

      const res = await fetch(`${API_BASE}/api/download?${qs.toString()}`, {
        signal: params.signal,
      });
      if (!res.ok) {
        throw new Error(await readApiError(
          res,
          res.status === 504 ? "The hosted download timed out. Try a lower quality or try again later." : "Download failed.",
        ));
      }

      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      return {
        downloadUrl: objectUrl,
        filename: defaultFilename,
        blob,
        revokeAfter: true,
      };
    }

    eventSourceRef.current?.close();
    const es = new EventSource(
      `${API_BASE}/api/progress?id=${encodeURIComponent(jobId)}`,
    );
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      if (eventSourceRef.current !== es) return;
      try {
        const payload = JSON.parse(event.data) as ClientProgressState;
        setProgress({
          stage: payload.stage,
          percent: payload.percent ?? 0,
          speed: payload.speed ?? null,
          eta: payload.eta ?? null,
          currentItem: params.queueMeta?.currentItem ?? payload.currentItem,
          totalItems: params.queueMeta?.totalItems ?? payload.totalItems,
          currentTitle: params.queueMeta?.currentTitle,
          targetFolderName: params.queueMeta?.targetFolderName,
        });
      } catch {
        // Ignore malformed SSE chunks
      }
    };

    try {
      const response = await fetch(`${API_BASE}/api/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: params.signal,
        body: JSON.stringify({
          url: params.targetUrl,
          referer: params.targetUrl !== checkedUrl ? checkedUrl : undefined,
          type: params.type,
          id: jobId,
          title: params.title,
          preferH264: iosDevice,
          playlist: params.playlist ?? false,
          playlistItems: params.playlistItems,
          height:
            params.type === "video" && selectedQuality !== "best"
              ? selectedQuality
              : undefined,
          audioBitrate: params.type === "audio" ? selectedAudioBitrate : undefined,
        }),
      });

      if (!response.ok) {
        throw new Error(await readApiError(
          response,
          response.status === 504 ? "The download timed out. Try a lower quality or try again later." : "Download failed.",
        ));
      }

      const data = (await response.json()) as {
        downloadUrl?: string;
        filename?: string;
      };
      if (!data.downloadUrl) throw new Error("The server did not return a download link.");

      const fullDownloadUrl = data.downloadUrl.startsWith("http")
        ? data.downloadUrl
        : `${API_BASE}${data.downloadUrl}`;

      return {
        downloadUrl: fullDownloadUrl,
        filename: data.filename || defaultFilename,
      };
    } finally {
      es.close();
      if (eventSourceRef.current === es) {
        eventSourceRef.current = null;
      }
    }
  };

  /**
   * Downloads a playlist (even 200+ items) one-by-one:
   * - On Desktop (Chromium): asks the user to choose a folder once, creates a
   *   playlist subfolder, and streams each MP4/MP3 directly into that folder.
   * - On Mobile / Safari / Firefox: downloads each MP4/MP3 one-by-one as normal
   *   media files so videos appear in Gallery and MP3s (with embedded cover art)
   *   appear in Music / Songs apps.
   */
  const runSequentialPlaylistDownload = async (
    type: "video" | "audio",
    entriesToDownload: PlaylistEntryResponse[],
    playlistTitle: string,
  ) => {
    if (!info || !checkedUrl || entriesToDownload.length === 0) return;

    const abortController = new AbortController();
    queueAbortRef.current = abortController;
    setIsDownloading(true);
    setActiveDownloadType(type);

    const pickerWin = window as DirectoryPickerWindow;
    let targetDirHandle: FileSystemDirectoryHandleLike | null = null;
    let folderDisplayName: string | undefined;

    // On Desktop Chromium browsers, prompt for folder BEFORE starting async work
    if (typeof pickerWin.showDirectoryPicker === "function") {
      try {
        const rootDir = await pickerWin.showDirectoryPicker({ mode: "readwrite" });
        const safeSubfolder = sanitizeFolderOrFilePart(playlistTitle, "Playlist Downloads");
        targetDirHandle = await rootDir.getDirectoryHandle(safeSubfolder, {
          create: true,
        });
        folderDisplayName = `${rootDir.name}/${safeSubfolder}`;
      } catch (err) {
        // User cancelled the native folder picker dialog — abort cleanly
        if (err instanceof DOMException && err.name === "AbortError") {
          queueAbortRef.current = null;
          setIsDownloading(false);
          setActiveDownloadType(null);
          return;
        }
        // Fallback to normal one-by-one browser downloads if folder access isn't permitted
        targetDirHandle = null;
      }
    }

    const total = entriesToDownload.length;
    const padWidth = Math.max(2, String(total).length);
    let succeeded = 0;
    let failed = 0;

    try {
      for (let i = 0; i < total; i += 1) {
        if (abortController.signal.aborted) break;

        const entry = entriesToDownload[i];
        const prefix = String(i + 1).padStart(padWidth, "0");
        const cleanItemTitle = `${prefix} - ${sanitizeFolderOrFilePart(entry.title, `Track ${i + 1}`)}`;

        try {
          // Use direct item URL when available for fast extraction; otherwise use playlist index
          const hasDirectUrl = Boolean(entry.url && /^https?:\/\//i.test(entry.url));
          const prepared = await prepareSingleItem({
            targetUrl: hasDirectUrl ? entry.url! : checkedUrl,
            type,
            title: cleanItemTitle,
            playlist: !hasDirectUrl,
            playlistItems: hasDirectUrl ? undefined : [entry.index],
            queueMeta: {
              currentItem: i + 1,
              totalItems: total,
              currentTitle: entry.title,
              targetFolderName: folderDisplayName,
            },
            signal: abortController.signal,
          });

          setProgress((prev) =>
            prev
              ? { ...prev, stage: "ready", percent: 100 }
              : null,
          );

          try {
            if (targetDirHandle) {
              const fileHandle = await targetDirHandle.getFileHandle(prepared.filename, { create: true });
              await streamUrlToFileHandle(prepared.downloadUrl, fileHandle, abortController.signal);
            } else {
              // Each Save link uses a fresh user gesture in browsers without folder access.
              const signal = abortController.signal;
              signal.throwIfAborted();
              setReadyFile({ ...prepared, type });
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                savePlaylistItemRef.current = () => {
                  signal.removeEventListener("abort", onAbort);
                  resolve();
                };
              });
            }
          } finally {
            savePlaylistItemRef.current = null;
            setReadyFile(null);
            if (prepared.revokeAfter) {
              setTimeout(() => URL.revokeObjectURL(prepared.downloadUrl), 15_000);
            }
          }

          succeeded += 1;
        } catch (itemErr) {
          if (abortController.signal.aborted) break;
          failed += 1;
          // If it's a single-item queue, surface the exact error; otherwise skip & continue
          if (total === 1) {
            showToast(
              "error",
              itemErr instanceof Error ? itemErr.message : "Download failed.",
            );
            return;
          }
        }
      }

      if (succeeded > 0) {
        pushHistory({
          url: checkedUrl,
          title: playlistTitle,
          site: info.site,
          type,
          timestamp: Date.now(),
        });
      }

      if (abortController.signal.aborted) {
        showToast(
          "success",
          `Stopped queue — ${succeeded} of ${total} item${total === 1 ? "" : "s"} saved.`,
        );
      } else if (succeeded > 0) {
        const where = folderDisplayName
          ? ` into folder "${folderDisplayName}"`
          : "";
        const skipNote = failed > 0 ? ` (${failed} unavailable skipped)` : "";
        showToast(
          "success",
          `Downloaded ${succeeded} of ${total} ${type === "audio" ? "song" : "video"}${succeeded === 1 ? "" : "s"}${where}${skipNote}.`,
        );
      } else {
        showToast("error", "Could not download the selected playlist items.");
      }
    } finally {
      queueAbortRef.current = null;
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      setIsDownloading(false);
      setActiveDownloadType(null);
      setProgress(null);
    }
  };

  const handleShareToPhotos = async () => {
    if (!readyFile || isSharingToPhotos) return;
    const onSaved = savePlaylistItemRef.current;
    setIsSharingToPhotos(true);
    try {
      let blob = readyFile.blob;
      if (!blob) {
        const res = await fetch(readyFile.downloadUrl);
        if (!res.ok) throw new Error("Download link expired. Please download again.");
        blob = await res.blob();
        setReadyFile((current) => current === readyFile ? { ...current, blob } : current);
        if (navigator.userActivation?.isActive === false) {
          showToast("success", "File is ready to share. Tap Share again.");
          return;
        }
      }
      const mimeType = readyFile.type === "audio" ? "audio/mpeg" : "video/mp4";
      const file = new File([blob], readyFile.filename, { type: mimeType });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: readyFile.filename,
        });
      } else {
        triggerBrowserAnchorDownload(readyFile.downloadUrl, readyFile.filename);
      }
      if (onSaved === savePlaylistItemRef.current) onSaved?.();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        // User dismissed iOS share sheet
        return;
      }
      showToast(
        "error",
        err instanceof Error ? err.message : "Could not open Share Sheet. Tap Save File instead.",
      );
    } finally {
      setIsSharingToPhotos(false);
    }
  };

  const handleDownload = async (options: DownloadTriggerOptions) => {
    if (!info || !checkedUrl || isDownloading || queueAbortRef.current) return;

    if (readyBlobUrlRef.current) {
      URL.revokeObjectURL(readyBlobUrlRef.current);
      readyBlobUrlRef.current = null;
    }
    setReadyFile(null);

    if (options.playlist && options.selectedEntries && options.selectedEntries.length > 0) {
      await runSequentialPlaylistDownload(
        options.type,
        options.selectedEntries,
        options.playlistTitle || info.playlistTitle || info.title,
      );
      return;
    }

    const abortController = new AbortController();
    queueAbortRef.current = abortController;
    setIsDownloading(true);
    setActiveDownloadType(options.type);

    try {
      const prepared = await prepareSingleItem({
        targetUrl: checkedUrl,
        type: options.type,
        title: info.title,
        signal: abortController.signal,
      });

      setProgress({
        stage: "ready",
        percent: 100,
        speed: null,
        eta: null,
      });

      if (prepared.revokeAfter) {
        readyBlobUrlRef.current = prepared.downloadUrl;
      }

      setReadyFile({
        downloadUrl: prepared.downloadUrl,
        filename: prepared.filename,
        type: options.type,
        blob: prepared.blob,
      });

      // On non-iOS browsers (Desktop & Android), auto-trigger the download immediately.
      // On iOS Safari, async programmatic clicks after >5s are ignored or open inline video,
      // so the user taps the prominent "Save File" or "Save to iPhone Photos" button with a fresh gesture.
      if (!detectIosDevice()) {
        triggerBrowserAnchorDownload(prepared.downloadUrl, prepared.filename);
      }

      pushHistory({
        url: checkedUrl,
        title: info.title,
        site: info.site,
        type: options.type,
        timestamp: Date.now(),
      });

      showToast(
        "success",
        detectIosDevice()
          ? "Your download is ready. Tap Save File below."
          : `Downloading: ${prepared.filename}`,
      );
    } catch (err) {
      if (!abortController.signal.aborted) {
        showToast(
          "error",
          err instanceof Error ? err.message : "Download failed. Please try again.",
        );
      }
    } finally {
      queueAbortRef.current = null;
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      setIsDownloading(false);
      setActiveDownloadType(null);
      setProgress(null);
    }
  };

  return (
    <div className="relative flex min-h-screen flex-col overflow-x-hidden">
      {/* Ambient gradient backdrop */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-10 overflow-hidden"
      >
        <div className="absolute -top-40 left-1/2 h-[520px] w-[780px] -translate-x-1/2 rounded-full bg-gradient-to-tr from-indigo-500/20 via-violet-500/15 to-cyan-400/15 blur-3xl dark:from-indigo-600/20 dark:via-violet-600/15 dark:to-cyan-500/10" />
        <div className="absolute bottom-0 right-0 h-[360px] w-[420px] rounded-full bg-fuchsia-500/10 blur-3xl dark:bg-fuchsia-600/10" />
      </div>

      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-zinc-200/70 bg-white/70 backdrop-blur-xl dark:border-white/10 dark:bg-zinc-950/70">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-md shadow-indigo-500/25">
              <DownloadCloud className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <span className="block text-base font-bold leading-none tracking-tight sm:text-lg">
                LinkDrop
              </span>
              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                Media Saver
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200/80 bg-white/80 px-3 py-1.5 text-xs font-medium text-zinc-700 shadow-sm transition hover:bg-zinc-100 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300 dark:hover:bg-white/10"
          >
            {isDark ? (
              <>
                <Sun className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                <span>Light</span>
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-indigo-500" aria-hidden="true" />
                <span>Dark</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center px-4 py-10 sm:px-6 sm:py-16">
        <div className="mb-8 text-center sm:mb-10">
          <div className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-indigo-500/25 bg-indigo-500/10 px-3 py-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Unlimited Length · Full Playlists · Gallery &amp; Music Ready
          </div>
          <h1 className="bg-gradient-to-b from-zinc-900 to-zinc-600 bg-clip-text text-3xl font-extrabold tracking-tight text-transparent sm:text-5xl dark:from-white dark:to-zinc-400">
            Universal Video &amp; Audio Downloader
          </h1>
          <p className="mx-auto mt-3.5 max-w-xl text-sm leading-relaxed text-zinc-600 sm:text-base dark:text-zinc-400">
            Paste any link or playlist to save{" "}
            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
              Gallery-ready MP4 videos
            </span>{" "}
            or{" "}
            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
              MP3 songs with cover art
            </span>
            —one by one into a folder on desktop or straight to your phone.
          </p>
        </div>

        <LinkInput
          url={url}
          onChange={setUrl}
          onSubmit={() => void checkLink()}
          onPasteError={(msg) => showToast("error", msg)}
          isChecking={isChecking}
          disabled={isDownloading}
        />

        <div className="mt-8 w-full">
          {isChecking && <ResultCardSkeleton />}

          {!isChecking && info && (
            <ResultCard
              info={info}
              selectedQuality={selectedQuality}
              onQualityChange={setSelectedQuality}
              selectedAudioBitrate={selectedAudioBitrate}
              onAudioBitrateChange={setSelectedAudioBitrate}
              onDownload={(opts) => void handleDownload(opts)}
              onCancelQueue={cancelActiveQueue}
              isDownloading={isDownloading}
              activeDownloadType={activeDownloadType}
              progress={progress}
              readyFile={readyFile}
              onSaveFile={() => {
                const onSaved = savePlaylistItemRef.current;
                if (onSaved) {
                  // Give the browser time to start the anchor download before changing items.
                  setTimeout(() => {
                    if (savePlaylistItemRef.current === onSaved) onSaved();
                  }, 0);
                }
              }}
              onShareToPhotos={
                canShareFiles ? () => void handleShareToPhotos() : undefined
              }
              isSharingToPhotos={isSharingToPhotos}
            />
          )}
        </div>

        {/* Recent Downloads (localStorage) */}
        {history.length > 0 && (
          <section
            aria-label="Recent downloads"
            className="mt-12 w-full rounded-2xl border border-zinc-200/80 bg-white/70 p-4 shadow-sm backdrop-blur-xl sm:p-5 dark:border-white/10 dark:bg-zinc-900/60"
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                <History className="h-4 w-4" aria-hidden="true" />
                Recent Downloads
              </h2>
              <button
                type="button"
                onClick={clearHistory}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-zinc-500 transition hover:bg-red-500/10 hover:text-red-500 dark:text-zinc-400"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Clear
              </button>
            </div>
            <ul className="divide-y divide-zinc-200/80 dark:divide-white/10">
              {history.map((item) => (
                <li
                  key={`${item.url}-${item.type}-${item.timestamp}`}
                  className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-200">
                      {item.title}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                      <span>{item.site}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                          item.type === "audio"
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400"
                        }`}
                      >
                        {item.type === "audio" ? "MP3" : "MP4"}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isChecking || isDownloading}
                    onClick={() => {
                      setUrl(item.url);
                      void checkLink(item.url);
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:border-indigo-400 hover:text-indigo-600 disabled:opacity-50 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300 dark:hover:border-indigo-400/50 dark:hover:text-indigo-300"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    Re-download
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>

      {/* Footer with legal disclaimer */}
      <footer className="border-t border-zinc-200/70 py-6 text-center text-xs text-zinc-500 dark:border-white/10 dark:text-zinc-400">
        <div className="mx-auto max-w-3xl px-4">
          <p>
            Disclaimer: You are responsible for downloading only content you own,
            have permission to save, or may legally download for personal use.
            DRM-protected content is not supported.
          </p>
        </div>
      </footer>

      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
