"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowDownToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Clock,
  Disc3,
  Download,
  Film,
  FolderArchive,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Link2,
  ListVideo,
  Loader2,
  Music,
  Server,
  ShieldCheck,
  Sparkles,
  Tv,
  Upload,
  X,
} from "lucide-react";

interface PlaylistEntry {
  index: number;
  id: string;
  title: string;
  duration: number | null;
}

interface MediaInfoResponse {
  title: string;
  thumbnail: string | null;
  duration: number | null;
  site: string;
  kind: "media" | "direct";
  directUrl?: string;
  directExtension?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  videoQualities: number[];
  audioBitrates: Array<"320" | "256" | "192" | "128">;
  isPlaylist?: boolean;
  canSwitchPlaylist?: boolean;
  playlistCount?: number;
  entries?: PlaylistEntry[];
}

interface PlaylistJobProgress {
  jobId: string;
  state: "downloading" | "zipping" | "ready" | "error" | "cancelled";
  currentItem: number;
  totalItems: number;
  itemPercent: number;
  currentTitle: string;
  completedFiles: number;
  filename: string;
  size: number;
  error?: string;
}

interface HealthResponse {
  status?: string;
  ytdlp?: boolean;
  ffmpeg?: boolean;
  cookiesConfigured?: boolean;
  proxyConfigured?: boolean;
  serverless?: boolean;
}

function formatDuration(sec: number | null): string | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolutionMeta(h: number): { label: string; tag: string } {
  if (h >= 4320) return { label: `${h}p`, tag: "8K UHD" };
  if (h >= 2160) return { label: `${h}p`, tag: "4K UHD" };
  if (h >= 1440) return { label: `${h}p`, tag: "2K QHD" };
  if (h >= 1080) return { label: `${h}p`, tag: "Full HD" };
  if (h >= 720) return { label: `${h}p`, tag: "HD" };
  if (h >= 480) return { label: `${h}p`, tag: "SD" };
  return { label: `${h}p`, tag: "Light" };
}

const AUDIO_TIER_META: Record<"320" | "256" | "192" | "128", { title: string; subtitle: string }> = {
  "320": { title: "320 kbps", subtitle: "MP3 Audio" },
  "256": { title: "256 kbps", subtitle: "MP3 Audio" },
  "192": { title: "192 kbps", subtitle: "MP3 Audio" },
  "128": { title: "128 kbps", subtitle: "MP3 Audio" },
};

const ENV_API_BASE = (process.env.NEXT_PUBLIC_API_BASE_URL || "").trim().replace(/\/+$/, "");
const STORAGE_API_KEY = "linkdrop_custom_api_base";
const STORAGE_COOKIES_KEY = "linkdrop_cookies_txt";

function parseJsonSafe(rawText: string): Record<string, unknown> | null {
  if (!rawText) return null;
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export default function HomePage() {
  const [mode, setMode] = useState<"video" | "audio">("video");
  const [url, setUrl] = useState("");
  const [fetchedUrl, setFetchedUrl] = useState("");
  const [info, setInfo] = useState<MediaInfoResponse | null>(null);
  const [selectedVideoQuality, setSelectedVideoQuality] = useState("best");
  const [selectedAudioBitrate, setSelectedAudioBitrate] = useState<"320" | "256" | "192" | "128">("320");
  const [selectedTrackIndices, setSelectedTrackIndices] = useState<number[]>([]);

  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [pasted, setPasted] = useState(false);
  const [showTracks, setShowTracks] = useState(true);
  const [showEngineModal, setShowEngineModal] = useState(false);

  const [apiBase, setApiBase] = useState<string>(ENV_API_BASE);
  const [engineInput, setEngineInput] = useState<string>(ENV_API_BASE);
  const [savedCookiesTxt, setSavedCookiesTxt] = useState<string>("");
  const [engineLabel, setEngineLabel] = useState<string>("Studio Engine");
  const [engineReady, setEngineReady] = useState<boolean | null>(null);
  const [isServerlessBackend, setIsServerlessBackend] = useState(false);

  const [error, setError] = useState("");
  const [playlistProgress, setPlaylistProgress] = useState<PlaylistJobProgress | null>(null);
  const [readyFile, setReadyFile] = useState<{
    downloadHref: string;
    filename: string;
    size: number;
    isObjectUrl: boolean;
  } | null>(null);

  const downloadAbortRef = useRef<AbortController | null>(null);
  const activePlaylistJobRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const buildApiUrl = useCallback(
    (path: string, baseOverride?: string) => {
      const base = (baseOverride !== undefined ? baseOverride : apiBase).replace(/\/+$/, "");
      return `${base}${path}`;
    },
    [apiBase],
  );

  const probeBackend = useCallback(async (candidateBase: string): Promise<HealthResponse | null> => {
    try {
      const target = `${candidateBase.replace(/\/+$/, "")}/api/health`;
      const res = await fetch(target, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      return (await res.json()) as HealthResponse;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let active = true;

    async function initEngine() {
      const isLocalOrigin =
        typeof window !== "undefined" &&
        (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
      const storedCookies =
        typeof window !== "undefined" ? localStorage.getItem(STORAGE_COOKIES_KEY) || "" : "";
      if (storedCookies) {
        setSavedCookiesTxt(storedCookies);
      }

      const saved =
        typeof window !== "undefined" ? (localStorage.getItem(STORAGE_API_KEY) || "").trim() : "";
      const preferred = saved || (!isLocalOrigin ? ENV_API_BASE : "");

      if (preferred) {
        const health = await probeBackend(preferred);
        if (!active) return;
        if (health?.status === "ok") {
          setApiBase(preferred);
          setEngineInput(preferred);
          setEngineReady(true);
          setIsServerlessBackend(Boolean(health.serverless));
          setEngineLabel(
            preferred.includes("localhost") ? "Local Engine" : "Remote Engine",
          );
          return;
        }
      }

      const originHealth = await probeBackend("");
      if (!active) return;

      if (originHealth?.serverless && typeof window !== "undefined" && window.location.hostname !== "localhost") {
        const localHealth = await probeBackend("http://localhost:3005");
        if (!active) return;
        if (localHealth?.status === "ok") {
          setApiBase("http://localhost:3005");
          setEngineInput("http://localhost:3005");
          setEngineReady(true);
          setIsServerlessBackend(false);
          setEngineLabel("Local Engine Active");
          return;
        }
      }

      setApiBase("");
      setEngineReady(originHealth?.status === "ok");
      setIsServerlessBackend(Boolean(originHealth?.serverless));
      setEngineLabel(originHealth?.serverless ? "Vercel Serverless" : "Studio Engine");
    }

    void initEngine();
    return () => {
      active = false;
    };
  }, [probeBackend]);

  useEffect(() => {
    return () => {
      if (readyFile?.isObjectUrl && readyFile.downloadHref) {
        URL.revokeObjectURL(readyFile.downloadHref);
      }
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
      }
    };
  }, [readyFile]);

  async function handleSaveEngineUrl(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = engineInput.trim().replace(/\/+$/, "");
    if (!cleaned) {
      localStorage.removeItem(STORAGE_API_KEY);
      setApiBase(ENV_API_BASE);
      const h = await probeBackend(ENV_API_BASE);
      setEngineReady(h?.status === "ok");
      setIsServerlessBackend(Boolean(h?.serverless));
      setEngineLabel(h?.serverless ? "Vercel Serverless" : "Studio Engine");
      setShowEngineModal(false);
      return;
    }

    const health = await probeBackend(cleaned);
    if (!health || health.status !== "ok") {
      setError(`Could not reach LinkDrop engine at ${cleaned}/api/health.`);
      return;
    }

    localStorage.setItem(STORAGE_API_KEY, cleaned);
    setApiBase(cleaned);
    setEngineReady(true);
    setIsServerlessBackend(Boolean(health.serverless));
    setEngineLabel(cleaned.includes("localhost") ? "Local Engine Active" : "Custom Engine Active");
    setError("");
    setShowEngineModal(false);
  }

  async function handleCookiesFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 262_144) {
      setError("cookies.txt must be smaller than 256 KB.");
      return;
    }
    const text = await file.text();
    if (!text.includes("\t")) {
      setError("Invalid cookies.txt file. Export cookies in Netscape format.");
      return;
    }
    localStorage.setItem(STORAGE_COOKIES_KEY, text);
    setSavedCookiesTxt(text);
    setError("");
    e.target.value = "";
  }

  function handleClearCookies() {
    localStorage.removeItem(STORAGE_COOKIES_KEY);
    setSavedCookiesTxt("");
  }

  function stopPolling() {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  function clearReadyFile() {
    if (readyFile?.isObjectUrl && readyFile.downloadHref) {
      URL.revokeObjectURL(readyFile.downloadHref);
    }
    setReadyFile(null);
  }

  async function handlePaste() {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip.trim()) {
        setUrl(clip.trim());
        setError("");
        setPasted(true);
        setTimeout(() => setPasted(false), 1600);
      }
    } catch {
      // Clipboard read requires browser permission
    }
  }

  async function handleCancelDownload() {
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    stopPolling();

    const jobId = activePlaylistJobRef.current;
    activePlaylistJobRef.current = null;
    setPlaylistProgress(null);
    setDownloading(false);

    if (jobId) {
      await fetch(buildApiUrl(`/api/playlist?jobId=${encodeURIComponent(jobId)}`), {
        method: "DELETE",
      }).catch(() => {});
    }
  }

  function toggleTrackIndex(idx: number) {
    setSelectedTrackIndices((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b),
    );
  }

  async function runFetchInfo(targetLink: string, playlistOverride?: boolean) {
    setLoading(true);
    setError("");
    clearReadyFile();
    setPlaylistProgress(null);

    try {
      const query = new URLSearchParams({ url: targetLink });
      if (playlistOverride === true) query.set("playlist", "1");
      if (playlistOverride === false) query.set("playlist", "0");

      let res = savedCookiesTxt
        ? await fetch(buildApiUrl("/api/info"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              url: targetLink,
              playlist: playlistOverride,
              cookiesText: savedCookiesTxt,
            }),
          })
        : await fetch(buildApiUrl(`/api/info?${query.toString()}`));
      let rawText = await res.text();
      let data = parseJsonSafe(rawText);

      // If Vercel serverless hit a cloud datacenter IP block, automatically try the local
      // engine on localhost:3005 right inside this user-initiated Fetch gesture.
      if (
        !res.ok &&
        !apiBase &&
        typeof window !== "undefined" &&
        window.location.hostname !== "localhost" &&
        typeof data?.error === "string" &&
        data.error.toLowerCase().includes("datacenter")
      ) {
        try {
          const localRes = await fetch(`http://localhost:3005/api/info?${query.toString()}`);
          if (localRes.ok) {
            setApiBase("http://localhost:3005");
            setEngineInput("http://localhost:3005");
            setEngineReady(true);
            setIsServerlessBackend(false);
            setEngineLabel("Local Engine Active");
            res = localRes;
            rawText = await localRes.text();
            data = parseJsonSafe(rawText);
          }
        } catch {
          // Local engine not reachable; open Engine Settings so user can upload cookies.txt
          if (!savedCookiesTxt) {
            setShowEngineModal(true);
          }
        }
      }

      if (!res.ok) {
        const apiError = typeof data?.error === "string" ? data.error : "";
        if (apiError === "API endpoint not found.") {
          throw new Error(
            "Another backend service is occupying this port. Open LinkDrop on http://localhost:3005 instead.",
          );
        }
        if (res.status === 504) {
          throw new Error(
            "The serverless host timed out. Click the Engine button at the top to connect a Docker / Tunnel backend.",
          );
        }
        throw new Error(apiError || `Could not fetch media info (HTTP ${res.status}).`);
      }

      if (!data || (data.kind !== "media" && data.kind !== "direct")) {
        throw new Error("Received an unexpected response from the server.");
      }

      const parsedInfo = data as unknown as MediaInfoResponse;
      setInfo(parsedInfo);
      setFetchedUrl(targetLink);
      setShowTracks(true);

      // Default strictly to the maximum quality actually available in this link
      const topVideo = parsedInfo.videoQualities?.[0];
      setSelectedVideoQuality(topVideo ? String(topVideo) : "best");

      const topAudio = parsedInfo.audioBitrates?.[0] || "320";
      setSelectedAudioBitrate(topAudio);

      // Select all available tracks in playlist by default
      if (parsedInfo.isPlaylist && Array.isArray(parsedInfo.entries)) {
        setSelectedTrackIndices(parsedInfo.entries.map((e) => e.index));
      } else {
        setSelectedTrackIndices([]);
      }

      // Auto-align mode if only Video or only Audio exists in this link
      if (parsedInfo.kind === "media") {
        if (!parsedInfo.hasVideo && parsedInfo.hasAudio) {
          setMode("audio");
        } else if (parsedInfo.hasVideo && !parsedInfo.hasAudio) {
          setMode("video");
        }
      }
    } catch (err) {
      setInfo(null);
      setError(err instanceof Error ? err.message : "Could not fetch media info.");
    } finally {
      setLoading(false);
    }
  }

  async function handleFetch(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) return;
    await runFetchInfo(trimmed);
  }

  async function handlePlaylistDownload(targetMode: "video" | "audio", quality: string) {
    if (!info || downloading) return;
    if (info.entries && info.entries.length > 0 && selectedTrackIndices.length === 0) {
      setError("Please select at least one available track from the playlist.");
      return;
    }

    const chosenCount =
      selectedTrackIndices.length > 0 ? selectedTrackIndices.length : info.playlistCount || 0;

    setDownloading(true);
    setError("");
    clearReadyFile();
    setPlaylistProgress({
      jobId: "",
      state: "downloading",
      currentItem: 1,
      totalItems: chosenCount,
      itemPercent: 0,
      currentTitle: "Starting playlist download…",
      completedFiles: 0,
      filename: `${info.title}.zip`,
      size: 0,
    });

    try {
      const playlistItemsParam =
        selectedTrackIndices.length > 0 ? selectedTrackIndices.join(",") : undefined;

      const startRes = await fetch(buildApiUrl("/api/playlist"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: fetchedUrl,
          mode: targetMode,
          quality,
          title: info.title,
          expectedTotal: chosenCount || undefined,
          playlistItems: playlistItemsParam,
          cookiesText: savedCookiesTxt || undefined,
        }),
      });

      const startRaw = await startRes.text();
      const startData = parseJsonSafe(startRaw);
      if (!startRes.ok || typeof startData?.jobId !== "string") {
        throw new Error(
          typeof startData?.error === "string"
            ? startData.error
            : `Failed to start playlist download (HTTP ${startRes.status}).`,
        );
      }

      const jobId = startData.jobId;
      activePlaylistJobRef.current = jobId;

      await new Promise<void>((resolve, reject) => {
        const checkStatus = async () => {
          try {
            const pollRes = await fetch(
              buildApiUrl(`/api/playlist?jobId=${encodeURIComponent(jobId)}`),
            );
            const pollRaw = await pollRes.text();
            const snap = parseJsonSafe(pollRaw) as unknown as PlaylistJobProgress | null;
            if (!pollRes.ok || !snap) {
              stopPolling();
              reject(
                new Error(
                  isServerlessBackend
                    ? "Serverless hosts cannot persist multi-track background jobs. Connect a Local Tunnel or Docker backend in Engine Settings."
                    : "Playlist download session ended unexpectedly.",
                ),
              );
              return;
            }

            setPlaylistProgress(snap);

            if (snap.state === "ready") {
              stopPolling();
              activePlaylistJobRef.current = null;
              const fileHref = buildApiUrl(`/api/playlist/file?jobId=${encodeURIComponent(jobId)}`);
              setReadyFile({
                downloadHref: fileHref,
                filename: snap.filename,
                size: snap.size,
                isObjectUrl: false,
              });

              const a = document.createElement("a");
              a.href = fileHref;
              a.download = snap.filename;
              document.body.appendChild(a);
              a.click();
              a.remove();
              resolve();
            } else if (snap.state === "error") {
              stopPolling();
              activePlaylistJobRef.current = null;
              reject(new Error(snap.error || "Playlist download failed."));
            } else if (snap.state === "cancelled") {
              stopPolling();
              activePlaylistJobRef.current = null;
              resolve();
            }
          } catch (pollErr) {
            stopPolling();
            reject(pollErr);
          }
        };

        void checkStatus();
        pollTimerRef.current = setInterval(() => {
          void checkStatus();
        }, 1100);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Playlist download failed.");
    } finally {
      stopPolling();
      setPlaylistProgress(null);
      setDownloading(false);
    }
  }

  async function handleDownload(targetMode: "video" | "audio" | "direct", quality: string) {
    if (!info || downloading) return;
    if (info.isPlaylist && (targetMode === "video" || targetMode === "audio")) {
      await handlePlaylistDownload(targetMode, quality);
      return;
    }

    setDownloading(true);
    setError("");
    clearReadyFile();

    const controller = new AbortController();
    downloadAbortRef.current = controller;

    try {
      const targetUrl = targetMode === "direct" && info.directUrl ? info.directUrl : fetchedUrl;
      const params = new URLSearchParams({
        url: targetUrl,
        mode: targetMode,
        quality,
        title: info.title,
      });

      const res = savedCookiesTxt
        ? await fetch(buildApiUrl("/api/download"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              url: targetUrl,
              mode: targetMode,
              quality,
              title: info.title,
              cookiesText: savedCookiesTxt,
            }),
            signal: controller.signal,
          })
        : await fetch(buildApiUrl(`/api/download?${params.toString()}`), {
            signal: controller.signal,
          });
      if (!res.ok) {
        if (res.status === 413) {
          throw new Error(
            "File exceeds Vercel's 4.5 MB serverless limit. Connect a Tunnel (`npm run tunnel`) or Docker backend via Engine Settings.",
          );
        }
        if (res.status === 504) {
          throw new Error(
            "Download timed out on serverless host. Connect a Tunnel (`npm run tunnel`) or Docker backend via Engine Settings.",
          );
        }
        const rawErr = await res.text();
        const body = parseJsonSafe(rawErr);
        const apiError = typeof body?.error === "string" ? body.error : "";
        throw new Error(apiError || `Download failed (HTTP ${res.status}).`);
      }

      const blob = await res.blob();
      const disposition = res.headers.get("content-disposition") || "";
      const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
      const asciiMatch = disposition.match(/filename="([^"]+)"/i);
      const ext =
        targetMode === "audio" ? "mp3" : targetMode === "direct" ? info.directExtension || "bin" : "mp4";
      const filename = utf8Match?.[1]
        ? decodeURIComponent(utf8Match[1])
        : asciiMatch?.[1] || `download.${ext}`;

      const blobUrl = URL.createObjectURL(blob);
      setReadyFile({
        downloadHref: blobUrl,
        filename,
        size: blob.size,
        isObjectUrl: true,
      });

      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setError(err instanceof Error ? err.message : "Download failed.");
    } finally {
      downloadAbortRef.current = null;
      setDownloading(false);
    }
  }

  const isVideo = mode === "video";
  const maxHeight = info?.videoQualities?.[0];
  const maxAudioBitrate = info?.audioBitrates?.[0];
  const durationText = info ? formatDuration(info.duration) : null;
  const totalAvailableTracks = info?.entries?.length || info?.playlistCount || 0;
  const selectedCount =
    info?.isPlaylist && info.entries ? selectedTrackIndices.length : totalAvailableTracks;

  const overallPlaylistPct =
    playlistProgress && playlistProgress.totalItems > 0
      ? playlistProgress.state === "zipping"
        ? 99
        : Math.min(
            99,
            Math.round(
              (((playlistProgress.currentItem - 1) + playlistProgress.itemPercent / 100) /
                playlistProgress.totalItems) *
                100,
            ),
          )
      : null;

  return (
    <div className="relative flex min-h-screen flex-col overflow-x-clip bg-[#07070a] text-zinc-100">
      {/* Ambient Mode-Reactive Spotlights & Grid */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div
          className={`-top-48 left-1/2 absolute h-[520px] w-[920px] -translate-x-1/2 rounded-full blur-[135px] transition-colors duration-700 ${
            isVideo
              ? "bg-gradient-to-tr from-indigo-600/25 via-violet-600/15 to-sky-500/10"
              : "bg-gradient-to-tr from-emerald-600/25 via-teal-500/15 to-cyan-500/10"
          }`}
        />
        <div className="bg-studio-grid absolute inset-0" />
      </div>

      {/* Top Glass Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#07070a]/75 backdrop-blur-xl">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-xl shadow-lg transition-colors duration-500 ${
                isVideo
                  ? "bg-gradient-to-br from-indigo-500 to-violet-600 shadow-indigo-500/25"
                  : "bg-gradient-to-br from-emerald-500 to-teal-600 shadow-emerald-500/25"
              }`}
            >
              <ArrowDownToLine className="h-4.5 w-4.5 text-white" strokeWidth={2.4} aria-hidden="true" />
            </div>
            <span className="text-base font-bold tracking-tight text-white sm:text-lg">LinkDrop</span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowEngineModal((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-white/20 hover:bg-white/[0.08] hover:text-white"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  engineReady === false
                    ? "bg-amber-400"
                    : isServerlessBackend
                      ? "bg-sky-400"
                      : "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]"
                }`}
              />
              <Server className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
              <span>{engineLabel}</span>
              {savedCookiesTxt && (
                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                  Cookies
                </span>
              )}
            </button>

            <Link
              href="/terms"
              className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-white/20 hover:bg-white/[0.07] hover:text-white"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
              <span className="hidden sm:inline">Terms &amp; Copyright</span>
              <span className="sm:hidden">Terms</span>
            </Link>
          </div>
        </div>

        {/* Collapsible Engine & Cloud Cookies Drawer */}
        {showEngineModal && (
          <div className="border-t border-white/[0.08] bg-zinc-950/95 px-4 py-4 backdrop-blur-xl sm:px-6">
            <div className="mx-auto max-w-2xl space-y-4">
              <div className="flex items-center justify-between">
                <p className="text-xs font-bold text-white">
                  Live Cloud Settings (YouTube Cookies &amp; Custom Engine)
                </p>
                <button
                  type="button"
                  onClick={() => setShowEngineModal(false)}
                  className="text-xs text-zinc-400 hover:text-white"
                >
                  Close
                </button>
              </div>

              {/* 1-Click cookies.txt Upload for Vercel / Cloud Servers */}
              <div className="rounded-xl border border-white/10 bg-zinc-900/80 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <p className="inline-flex items-center gap-1.5 text-xs font-bold text-white">
                      <KeyRound className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      <span>1. Fix YouTube Cloud IP Block (`cookies.txt`)</span>
                    </p>
                    <p className="text-[11px] text-zinc-400">
                      Export YouTube cookies using a &ldquo;Get cookies.txt LOCALLY&rdquo; browser
                      extension and upload here (stored only in your browser).
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-500">
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{savedCookiesTxt ? "Replace cookies.txt" : "Upload cookies.txt"}</span>
                      <input
                        type="file"
                        accept=".txt,text/plain"
                        onChange={(e) => void handleCookiesFileUpload(e)}
                        className="hidden"
                      />
                    </label>
                    {savedCookiesTxt && (
                      <button
                        type="button"
                        onClick={handleClearCookies}
                        className="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-white/10"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Optional Custom Docker / Tunnel Engine URL */}
              <form onSubmit={handleSaveEngineUrl} className="space-y-2">
                <p className="text-xs font-semibold text-zinc-300">
                  2. Optional Dedicated Backend URL (for &gt;4.5 MB HD videos &amp; full playlists)
                </p>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={engineInput}
                    onChange={(e) => setEngineInput(e.target.value)}
                    placeholder="https://your-docker-server-or-tunnel.com (leave empty for default)"
                    className="flex-1 rounded-xl border border-white/15 bg-zinc-900 px-3.5 py-2.5 text-xs text-white placeholder-zinc-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-indigo-500"
                  >
                    Save Engine
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </header>

      {/* Main Content */}
      <main className="relative z-10 mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 pt-10 pb-16 sm:px-6 sm:pt-14">
        {/* Hero Header */}
        <div className="mx-auto max-w-2xl text-center">
          <h1 className="text-3xl font-extrabold tracking-tight text-white sm:text-5xl sm:leading-[1.12]">
            {isVideo ? (
              <>
                Video &amp; Playlist{" "}
                <span className="bg-gradient-to-r from-indigo-300 via-violet-300 to-sky-300 bg-clip-text text-transparent">
                  Downloader
                </span>
              </>
            ) : (
              <>
                Audio &amp; Playlist{" "}
                <span className="bg-gradient-to-r from-emerald-300 via-teal-200 to-cyan-300 bg-clip-text text-transparent">
                  Extractor
                </span>
              </>
            )}
          </h1>

          <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-zinc-400 sm:text-base">
            Paste any link or playlist to inspect and download the exact video, audio, or direct
            media available in that URL.
          </p>
        </div>

        {/* Dedicated Separate Video / Audio Mode Switcher */}
        <div
          role="tablist"
          aria-label="Download mode"
          className="mx-auto mt-7 grid w-full max-w-md grid-cols-2 gap-2 rounded-2xl border border-white/10 bg-zinc-900/80 p-1.5 shadow-2xl shadow-black/50 backdrop-blur-md"
        >
          <button
            type="button"
            role="tab"
            aria-selected={isVideo}
            disabled={downloading || Boolean(info && info.kind === "media" && !info.hasVideo)}
            onClick={() => {
              setMode("video");
              if (info?.videoQualities?.[0]) {
                setSelectedVideoQuality(String(info.videoQualities[0]));
              } else {
                setSelectedVideoQuality("best");
              }
              clearReadyFile();
            }}
            className={`group flex items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-bold transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              isVideo
                ? "bg-gradient-to-br from-indigo-600 to-violet-600 text-white shadow-lg shadow-indigo-600/25 ring-1 ring-white/20"
                : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
            }`}
          >
            <Film className="h-4 w-4" aria-hidden="true" />
            <span>Video (MP4)</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={!isVideo}
            disabled={downloading || Boolean(info && info.kind === "media" && !info.hasAudio)}
            onClick={() => {
              setMode("audio");
              if (info?.audioBitrates?.[0]) {
                setSelectedAudioBitrate(info.audioBitrates[0]);
              }
              clearReadyFile();
            }}
            className={`group flex items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-bold transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
              !isVideo
                ? "bg-gradient-to-br from-emerald-600 to-teal-600 text-white shadow-lg shadow-emerald-600/25 ring-1 ring-white/20"
                : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
            }`}
          >
            <Music className="h-4 w-4" aria-hidden="true" />
            <span>Audio (MP3)</span>
          </button>
        </div>

        {/* Command-Bar URL Input Dock */}
        <div className="mx-auto mt-6 w-full max-w-2xl">
          <form
            onSubmit={handleFetch}
            className={`relative overflow-hidden rounded-2xl border bg-zinc-900/90 p-2 shadow-2xl shadow-black/60 backdrop-blur-xl transition-all duration-300 ${
              isVideo
                ? "border-white/12 focus-within:border-indigo-500/60 focus-within:ring-4 focus-within:ring-indigo-500/15"
                : "border-white/12 focus-within:border-emerald-500/60 focus-within:ring-4 focus-within:ring-emerald-500/15"
            }`}
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex flex-1 items-center">
                <Link2
                  className={`ml-3.5 h-4.5 w-4.5 shrink-0 transition-colors ${
                    isVideo ? "text-indigo-400" : "text-emerald-400"
                  }`}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="Paste video, playlist, audio, image, or direct file URL..."
                  disabled={loading || downloading}
                  className="w-full bg-transparent py-3 pl-3 pr-24 text-sm text-white placeholder-zinc-500 focus:outline-none disabled:opacity-60 sm:text-[15px]"
                />

                <div className="absolute right-2 flex items-center gap-1">
                  {url ? (
                    <button
                      type="button"
                      onClick={() => {
                        setUrl("");
                        setError("");
                      }}
                      disabled={loading || downloading}
                      aria-label="Clear link"
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/15 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Clear</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handlePaste()}
                      disabled={loading || downloading}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
                    >
                      {pasted ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                          <span className="text-emerald-300">Pasted</span>
                        </>
                      ) : (
                        <>
                          <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Paste</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              <button
                type="submit"
                disabled={loading || downloading || !url.trim()}
                className={`inline-flex shrink-0 items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-bold text-white shadow-lg transition-all duration-200 disabled:cursor-not-allowed disabled:opacity-45 sm:py-3.5 ${
                  isVideo
                    ? "bg-gradient-to-r from-indigo-600 to-violet-600 shadow-indigo-600/25 hover:from-indigo-500 hover:to-violet-500"
                    : "bg-gradient-to-r from-emerald-600 to-teal-600 shadow-emerald-600/25 hover:from-emerald-500 hover:to-teal-500"
                }`}
              >
                {loading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Checking…</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    <span>Fetch</span>
                  </>
                )}
              </button>
            </div>

            {loading && (
              <div className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-white/5">
                <div
                  className={`animate-indeterminate h-full w-1/3 rounded-full ${
                    isVideo ? "bg-indigo-400" : "bg-emerald-400"
                  }`}
                />
              </div>
            )}
          </form>
        </div>

        {/* Error Alert Banner */}
        {error && (
          <div
            role="alert"
            className="animate-fade-slide-up mx-auto mt-6 flex w-full max-w-2xl items-start gap-3 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3.5 text-sm text-red-200 shadow-lg"
          >
            <AlertCircle className="mt-0.5 h-4.5 w-4.5 shrink-0 text-red-400" aria-hidden="true" />
            <div className="flex-1 leading-relaxed">{error}</div>
            <button
              type="button"
              onClick={() => setError("")}
              aria-label="Dismiss error"
              className="rounded-lg p-1 text-red-300/70 transition hover:bg-red-500/20 hover:text-red-200"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Media Result Studio Card — Shows Strictly Available Content in the URL */}
        {info && (
          <section className="animate-fade-slide-up mx-auto mt-8 w-full max-w-2xl overflow-hidden rounded-3xl border border-white/12 bg-zinc-900/90 shadow-2xl shadow-black/70 backdrop-blur-xl">
            {/* Single Video <-> Full Playlist Switch Banner when URL contains both v= and list= */}
            {info.canSwitchPlaylist && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-white/[0.03] px-5 py-2.5 text-xs">
                <span className="inline-flex items-center gap-2 text-zinc-300">
                  <ListVideo className="h-4 w-4 text-indigo-400" aria-hidden="true" />
                  {info.isPlaylist
                    ? `Playlist view (${totalAvailableTracks} available tracks)`
                    : "Playlist parameter detected in this link"}
                </span>
                <button
                  type="button"
                  disabled={loading || downloading}
                  onClick={() => void runFetchInfo(fetchedUrl, !info.isPlaylist)}
                  className="rounded-lg border border-white/15 bg-white/[0.07] px-3 py-1 font-semibold text-white transition hover:bg-white/15 disabled:opacity-50"
                >
                  {info.isPlaylist ? "Show Single Item Only" : "Load Available Playlist"}
                </button>
              </div>
            )}

            {/* Media Preview Header */}
            <div className="flex flex-col gap-5 p-5 sm:flex-row sm:p-6">
              <div className="group relative aspect-video w-full shrink-0 overflow-hidden rounded-2xl border border-white/10 bg-zinc-950 sm:w-64">
                {info.thumbnail ? (
                  <img
                    src={info.thumbnail}
                    alt={info.title}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-zinc-900 to-zinc-950 text-zinc-600">
                    {info.kind === "direct" ? (
                      <ImageIcon className="h-11 w-11" aria-hidden="true" />
                    ) : info.isPlaylist ? (
                      <ListVideo className="h-11 w-11" aria-hidden="true" />
                    ) : isVideo ? (
                      <Film className="h-11 w-11" aria-hidden="true" />
                    ) : (
                      <Disc3 className="h-11 w-11" aria-hidden="true" />
                    )}
                  </div>
                )}

                {info.isPlaylist && totalAvailableTracks > 0 ? (
                  <span className="absolute left-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-lg bg-indigo-600/90 px-2.5 py-0.5 text-xs font-bold text-white shadow backdrop-blur-md">
                    <ListVideo className="h-3.5 w-3.5" aria-hidden="true" />
                    {totalAvailableTracks} Available
                  </span>
                ) : null}

                {durationText && (
                  <span className="absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-lg bg-black/80 px-2 py-0.5 text-xs font-semibold text-zinc-100 tabular-nums backdrop-blur-md">
                    <Clock className="h-3 w-3 text-zinc-400" aria-hidden="true" />
                    {durationText}
                  </span>
                )}
              </div>

              <div className="flex min-w-0 flex-1 flex-col justify-between gap-3">
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.07] px-2.5 py-0.5 text-xs font-semibold text-white">
                      <Globe className="h-3 w-3 text-zinc-400" aria-hidden="true" />
                      {info.site}
                    </span>

                    {info.isPlaylist ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-200">
                        <FolderArchive className="h-3 w-3" aria-hidden="true" />
                        {totalAvailableTracks} Available Tracks
                      </span>
                    ) : info.kind === "direct" ? (
                      <span className="rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 text-xs font-semibold text-sky-300 uppercase">
                        Direct {info.directExtension || "File"}
                      </span>
                    ) : maxHeight ? (
                      <span className="rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2.5 py-0.5 text-xs font-semibold text-indigo-300">
                        Max Available: {maxHeight}p
                      </span>
                    ) : null}
                  </div>

                  <h2 className="line-clamp-3 text-base font-bold leading-snug text-white sm:text-lg">
                    {info.title}
                  </h2>
                </div>

                {info.kind === "media" && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
                    {info.hasVideo && (
                      <span className="rounded-md bg-white/[0.05] px-2 py-0.5">
                        Video: {info.videoQualities.length > 0 ? info.videoQualities.map((q) => `${q}p`).join(", ") : "Available"}
                      </span>
                    )}
                    {info.hasAudio && (
                      <span className="rounded-md bg-white/[0.05] px-2 py-0.5">
                        Audio: {info.audioBitrates.map((b) => `${b}k`).join(", ")} MP3
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Available Playlist Tracks with Checkboxes */}
            {info.isPlaylist && info.entries && info.entries.length > 0 && (
              <div className="border-t border-white/[0.08] bg-zinc-950/35 px-5 py-3.5 sm:px-6">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowTracks((v) => !v)}
                    className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-200 transition hover:text-white"
                  >
                    <ListVideo className="h-4 w-4 text-zinc-400" aria-hidden="true" />
                    <span>
                      Available Tracks ({selectedCount} of {info.entries.length} selected)
                    </span>
                    {showTracks ? (
                      <ChevronUp className="h-4 w-4 text-zinc-400" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-zinc-400" aria-hidden="true" />
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={downloading}
                    onClick={() => {
                      if (selectedTrackIndices.length === info.entries!.length) {
                        setSelectedTrackIndices([]);
                      } else {
                        setSelectedTrackIndices(info.entries!.map((e) => e.index));
                      }
                    }}
                    className="text-xs font-semibold text-indigo-400 transition hover:text-indigo-300 disabled:opacity-50"
                  >
                    {selectedTrackIndices.length === info.entries.length
                      ? "Deselect All"
                      : "Select All Available"}
                  </button>
                </div>

                {showTracks && (
                  <div className="mt-3 max-h-56 space-y-1 overflow-y-auto pr-1">
                    {info.entries.map((entry, pos) => {
                      const d = formatDuration(entry.duration);
                      const checked = selectedTrackIndices.includes(entry.index);
                      return (
                        <label
                          key={`${entry.index}-${entry.id}`}
                          className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-3 py-2 text-xs transition ${
                            checked
                              ? "border-white/10 bg-white/[0.04] text-zinc-100"
                              : "border-white/[0.03] bg-transparent text-zinc-500"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={downloading}
                              onChange={() => toggleTrackIndex(entry.index)}
                              className="h-3.5 w-3.5 rounded accent-indigo-500"
                            />
                            <span className="w-7 shrink-0 font-mono text-[11px] text-zinc-500 tabular-nums">
                              {String(pos + 1).padStart(3, "0")}
                            </span>
                            <span className="truncate font-medium">{entry.title}</span>
                          </div>
                          {d && (
                            <span className="shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums">
                              {d}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Strictly Available Quality Selection & Download Action */}
            <div className="border-t border-white/[0.08] bg-zinc-950/55 p-5 sm:p-6">
              {info.kind === "direct" ? (
                <button
                  type="button"
                  disabled={downloading}
                  onClick={() => void handleDownload("direct", "best")}
                  className="inline-flex w-full items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-r from-indigo-600 to-violet-600 px-6 py-4 text-sm font-bold text-white shadow-lg shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500 disabled:opacity-55"
                >
                  {downloading ? (
                    <>
                      <Loader2 className="h-4.5 w-4.5 animate-spin" aria-hidden="true" />
                      <span>Preparing original file…</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-4.5 w-4.5" aria-hidden="true" />
                      <span>
                        Download Available File ({(info.directExtension || "file").toUpperCase()})
                      </span>
                    </>
                  )}
                </button>
              ) : isVideo ? (
                info.hasVideo ? (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold tracking-wider text-zinc-300 uppercase">
                        <Tv className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                        Available Video Qualities (MP4)
                      </span>
                      {maxHeight && (
                        <span className="text-xs font-medium text-indigo-300">
                          Max in link: {maxHeight}p
                        </span>
                      )}
                    </div>

                    {/* Render ONLY the exact resolutions detected in this link/playlist */}
                    {info.videoQualities.length > 0 && (
                      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                        {info.videoQualities.map((h, idx) => {
                          const active = selectedVideoQuality === String(h);
                          const isTop = idx === 0;
                          const meta = resolutionMeta(h);
                          return (
                            <button
                              key={h}
                              type="button"
                              disabled={downloading}
                              onClick={() => setSelectedVideoQuality(String(h))}
                              className={`relative flex flex-col justify-between rounded-2xl border p-3.5 text-left transition-all ${
                                active
                                  ? "border-indigo-400 bg-indigo-500/15 shadow-md shadow-indigo-500/10 ring-1 ring-indigo-400/50"
                                  : "border-white/10 bg-zinc-900/80 hover:border-white/25 hover:bg-zinc-900"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="inline-flex items-center gap-1 text-xs font-bold text-white tabular-nums">
                                  {isTop && (
                                    <Sparkles
                                      className="h-3.5 w-3.5 text-indigo-400"
                                      aria-hidden="true"
                                    />
                                  )}
                                  {meta.label}
                                </span>
                                <span
                                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                    isTop
                                      ? "bg-indigo-500/30 text-indigo-200"
                                      : active
                                        ? "bg-indigo-500/20 text-indigo-200"
                                        : "bg-white/[0.06] text-zinc-400"
                                  }`}
                                >
                                  {isTop ? `MAX • ${meta.tag}` : meta.tag}
                                </span>
                              </div>
                              <span className="mt-1.5 text-[11px] text-zinc-400">MP4 Video</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
                      <button
                        type="button"
                        disabled={downloading || (Boolean(info.isPlaylist) && selectedCount === 0)}
                        onClick={() => void handleDownload("video", selectedVideoQuality)}
                        className="inline-flex flex-1 items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-r from-indigo-600 to-violet-600 px-6 py-4 text-sm font-bold text-white shadow-lg shadow-indigo-600/25 transition hover:from-indigo-500 hover:to-violet-500 disabled:opacity-55"
                      >
                        {downloading ? (
                          <>
                            <Loader2 className="h-4.5 w-4.5 animate-spin" aria-hidden="true" />
                            <span>
                              {info.isPlaylist
                                ? "Downloading selected playlist videos…"
                                : "Downloading & merging MP4…"}
                            </span>
                          </>
                        ) : (
                          <>
                            {info.isPlaylist ? (
                              <FolderArchive className="h-4.5 w-4.5" aria-hidden="true" />
                            ) : (
                              <Download className="h-4.5 w-4.5" aria-hidden="true" />
                            )}
                            <span>
                              {info.isPlaylist
                                ? `Download ${selectedCount} Available ${selectedCount === 1 ? "Video" : "Videos"} (${
                                    selectedVideoQuality === "best"
                                      ? "MP4"
                                      : `${selectedVideoQuality}p MP4`
                                  } ZIP)`
                                : `Download Video (${
                                    selectedVideoQuality === "best"
                                      ? "Available MP4"
                                      : `${selectedVideoQuality}p MP4`
                                  })`}
                            </span>
                          </>
                        )}
                      </button>

                      {downloading && (
                        <button
                          type="button"
                          onClick={() => void handleCancelDownload()}
                          className="inline-flex items-center justify-center gap-1.5 rounded-2xl border border-white/15 bg-zinc-900 px-4 py-3.5 text-xs font-semibold text-zinc-300 transition hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-200"
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                          <span>Cancel</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="text-center text-xs text-zinc-400">
                    No video stream is available in this link. Switch to Audio (MP3) above.
                  </p>
                )
              ) : info.hasAudio && info.audioBitrates.length > 0 ? (
                /* Dedicated Audio Quality Studio — Strictly info.audioBitrates */
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold tracking-wider text-zinc-300 uppercase">
                      <Disc3 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      Available Audio Qualities (MP3)
                    </span>
                    {maxAudioBitrate && (
                      <span className="text-xs font-medium text-emerald-300">
                        Max: {maxAudioBitrate} kbps
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {info.audioBitrates.map((bitrate, idx) => {
                      const active = selectedAudioBitrate === bitrate;
                      const isTop = idx === 0;
                      const tier = AUDIO_TIER_META[bitrate];
                      return (
                        <button
                          key={bitrate}
                          type="button"
                          disabled={downloading}
                          onClick={() => setSelectedAudioBitrate(bitrate)}
                          className={`flex flex-col justify-between rounded-2xl border p-3.5 text-left transition-all ${
                            active
                              ? "border-emerald-400 bg-emerald-500/15 shadow-md shadow-emerald-500/10 ring-1 ring-emerald-400/50"
                              : "border-white/10 bg-zinc-900/80 hover:border-white/25 hover:bg-zinc-900"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-bold text-white tabular-nums">
                              {tier.title}
                            </span>
                            {isTop && (
                              <span className="rounded-md bg-emerald-500/25 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                MAX
                              </span>
                            )}
                          </div>
                          <span className="mt-1.5 text-[11px] text-zinc-400">{tier.subtitle}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
                    <button
                      type="button"
                      disabled={downloading || (Boolean(info.isPlaylist) && selectedCount === 0)}
                      onClick={() => void handleDownload("audio", selectedAudioBitrate)}
                      className="inline-flex flex-1 items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 px-6 py-4 text-sm font-bold text-white shadow-lg shadow-emerald-600/25 transition hover:from-emerald-500 hover:to-teal-500 disabled:opacity-55"
                    >
                      {downloading ? (
                        <>
                          <Loader2 className="h-4.5 w-4.5 animate-spin" aria-hidden="true" />
                          <span>
                            {info.isPlaylist
                              ? `Extracting ${selectedCount} playlist MP3s…`
                              : `Extracting ${selectedAudioBitrate} kbps MP3…`}
                          </span>
                        </>
                      ) : (
                        <>
                          {info.isPlaylist ? (
                            <FolderArchive className="h-4.5 w-4.5" aria-hidden="true" />
                          ) : (
                            <Music className="h-4.5 w-4.5" aria-hidden="true" />
                          )}
                          <span>
                            {info.isPlaylist
                              ? `Download ${selectedCount} Available ${selectedCount === 1 ? "MP3" : "MP3s"} (${selectedAudioBitrate} kbps ZIP)`
                              : `Download Audio (${selectedAudioBitrate} kbps MP3)`}
                          </span>
                        </>
                      )}
                    </button>

                    {downloading && (
                      <button
                        type="button"
                        onClick={() => void handleCancelDownload()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-2xl border border-white/15 bg-zinc-900 px-4 py-3.5 text-xs font-semibold text-zinc-300 transition hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-200"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                        <span>Cancel</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <p className="text-center text-xs text-zinc-400">
                  No audio stream is available in this link. Switch to Video (MP4) above.
                </p>
              )}

              {/* Live Track-by-Track Playlist Progress OR Single File Progress */}
              {downloading && (
                <div className="mt-4 space-y-2 rounded-2xl border border-white/[0.08] bg-zinc-900/75 p-4">
                  {playlistProgress ? (
                    <>
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-bold text-white">
                          {playlistProgress.state === "zipping"
                            ? "Creating ZIP64 Archive…"
                            : playlistProgress.totalItems > 0
                              ? `Track ${playlistProgress.currentItem} of ${playlistProgress.totalItems}`
                              : `Downloading Track #${playlistProgress.currentItem}`}
                        </span>
                        <span className="font-mono text-zinc-300 tabular-nums">
                          {overallPlaylistPct !== null
                            ? `${overallPlaylistPct}% overall`
                            : `${Math.round(playlistProgress.itemPercent)}%`}
                        </span>
                      </div>

                      <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.08]">
                        {overallPlaylistPct !== null ? (
                          <div
                            style={{ width: `${Math.max(4, overallPlaylistPct)}%` }}
                            className={`h-full rounded-full transition-all duration-300 ${
                              isVideo ? "bg-indigo-400" : "bg-emerald-400"
                            }`}
                          />
                        ) : (
                          <div
                            className={`animate-indeterminate h-full w-1/3 rounded-full ${
                              isVideo ? "bg-indigo-400" : "bg-emerald-400"
                            }`}
                          />
                        )}
                      </div>

                      <p className="truncate text-[11px] text-zinc-400">
                        {playlistProgress.currentTitle}
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                        <div
                          className={`animate-indeterminate h-full w-1/3 rounded-full ${
                            isVideo ? "bg-indigo-400" : "bg-emerald-400"
                          }`}
                        />
                      </div>
                      <p className="text-center text-[11px] text-zinc-400">
                        Preparing file on server — temporary copy will be deleted immediately after transfer.
                      </p>
                    </>
                  )}
                </div>
              )}

              {/* Completed Download / Save File Again Card */}
              {readyFile && (
                <div className="animate-fade-slide-up mt-4 flex flex-col items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3.5 text-xs text-emerald-100 sm:flex-row">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CheckCircle2
                      className="h-4.5 w-4.5 shrink-0 text-emerald-400"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-white">{readyFile.filename}</p>
                      {readyFile.size > 0 && (
                        <p className="text-[11px] text-emerald-300/80 tabular-nums">
                          {formatBytes(readyFile.size)} • Ready to save
                        </p>
                      )}
                    </div>
                  </div>
                  <a
                    href={readyFile.downloadHref}
                    download={readyFile.filename}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 font-bold text-white shadow transition hover:bg-emerald-500"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Save Again</span>
                  </a>
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Footer */}
      <footer className="relative z-10 border-t border-white/[0.07] bg-zinc-950/60 py-6 text-center text-xs text-zinc-500 backdrop-blur-md">
        <div className="mx-auto flex max-w-4xl flex-col items-center justify-between gap-2 px-4 sm:flex-row sm:px-6">
          <p>
            Only download content you own or have permission to save. DRM-protected streams are not
            supported.
          </p>
          <Link
            href="/terms"
            className="font-semibold text-zinc-300 transition hover:text-white hover:underline"
          >
            Terms, Privacy &amp; DMCA Policy
          </Link>
        </div>
      </footer>
    </div>
  );
}
