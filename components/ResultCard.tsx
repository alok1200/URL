"use client";

import React, { useEffect, useState } from "react";
import {
  CheckSquare,
  Clock,
  Download,
  Film,
  FolderArchive,
  ListVideo,
  Music,
  Square,
  User,
} from "lucide-react";
import {
  QualitySelect,
  type AudioBitrateOption,
  type QualityOptionItem,
} from "./QualitySelect";
import { ProgressBar, type ClientProgressState } from "./ProgressBar";

export interface PlaylistEntryResponse {
  index: number;
  id: string;
  title: string;
  duration: number | null;
  uploader: string | null;
}

export interface MediaInfoResponse {
  title: string;
  playlistTitle?: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  site: string;
  isPlaylist: boolean;
  isStandalonePlaylist?: boolean;
  playlistCount?: number;
  entries?: PlaylistEntryResponse[];
  heights: number[];
  qualityOptions?: QualityOptionItem[];
  maxFilesizeMb?: number;
  hasVideo?: boolean;
}

export interface DownloadTriggerOptions {
  type: "video" | "audio";
  playlist: boolean;
  playlistItems?: number[];
  titleOverride?: string;
}

interface ResultCardProps {
  info: MediaInfoResponse;
  selectedQuality: string;
  onQualityChange: (value: string) => void;
  selectedAudioBitrate: AudioBitrateOption;
  onAudioBitrateChange: (value: AudioBitrateOption) => void;
  onDownload: (options: DownloadTriggerOptions) => void;
  isDownloading: boolean;
  activeDownloadType: "video" | "audio" | null;
  progress: ClientProgressState | null;
}

export function formatDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function ResultCardSkeleton() {
  return (
    <div
      className="w-full animate-pulse rounded-3xl border border-zinc-200/80 bg-white/80 p-5 shadow-xl shadow-black/5 backdrop-blur-xl sm:p-6 dark:border-white/10 dark:bg-zinc-900/70"
      aria-label="Loading media details"
    >
      <div className="grid gap-6 md:grid-cols-[260px_1fr]">
        <div className="aspect-video w-full rounded-2xl bg-zinc-200/80 dark:bg-white/10" />
        <div className="flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="h-5 w-24 rounded-full bg-zinc-200/80 dark:bg-white/10" />
            <div className="h-6 w-11/12 rounded-lg bg-zinc-200/80 dark:bg-white/10" />
            <div className="h-4 w-1/2 rounded-lg bg-zinc-200/80 dark:bg-white/10" />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="h-14 rounded-xl bg-zinc-200/80 dark:bg-white/10" />
            <div className="h-14 rounded-xl bg-zinc-200/80 dark:bg-white/10" />
            <div className="h-14 rounded-xl bg-zinc-200/80 dark:bg-white/10" />
          </div>
          <div className="h-12 rounded-xl bg-zinc-200/80 dark:bg-white/10" />
        </div>
      </div>
    </div>
  );
}

export function ResultCard({
  info,
  selectedQuality,
  onQualityChange,
  selectedAudioBitrate,
  onAudioBitrateChange,
  onDownload,
  isDownloading,
  activeDownloadType,
  progress,
}: ResultCardProps) {
  const [selectedMode, setSelectedMode] = useState<"video" | "audio">(
    info.hasVideo === false ? "audio" : "video",
  );
  const [downloadWholePlaylist, setDownloadWholePlaylist] = useState<boolean>(
    Boolean(info.isPlaylist && info.isStandalonePlaylist !== false),
  );
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(() => {
    return new Set((info.entries ?? []).map((e) => e.index));
  });

  useEffect(() => {
    setSelectedMode(info.hasVideo === false ? "audio" : "video");
    setDownloadWholePlaylist(
      Boolean(info.isPlaylist && info.isStandalonePlaylist !== false),
    );
    setSelectedIndices(new Set((info.entries ?? []).map((e) => e.index)));
  }, [info]);

  const entries = info.entries ?? [];
  const hasPlaylistEntries = info.isPlaylist && entries.length > 1;
  const durationStr = formatDuration(info.duration);

  const toggleIndex = (idx: number) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) {
        next.delete(idx);
      } else {
        next.add(idx);
      }
      return next;
    });
  };

  const selectAllItems = () => {
    setSelectedIndices(new Set(entries.map((e) => e.index)));
  };

  const clearAllItems = () => {
    setSelectedIndices(new Set());
  };

  const selectedOption = info.qualityOptions?.find(
    (opt) => String(opt.height) === selectedQuality,
  );
  const selectedVideoLabel =
    selectedQuality === "best"
      ? "Best MP4"
      : `${selectedOption?.displayHeight ?? selectedQuality}p MP4`;

  const isPlaylistActive = hasPlaylistEntries && downloadWholePlaylist;
  const selectedCount = selectedIndices.size;
  const allSelected = entries.length > 0 && selectedCount === entries.length;

  const triggerDownload = (type: "video" | "audio") => {
    if (isPlaylistActive) {
      if (selectedCount === 0) return;
      const sorted = Array.from(selectedIndices).sort((a, b) => a - b);
      onDownload({
        type,
        playlist: true,
        // Omit explicit indices when every item is selected so yt-dlp downloads all seamlessly
        playlistItems: allSelected ? undefined : sorted,
        titleOverride: info.playlistTitle || info.title,
      });
    } else {
      onDownload({
        type,
        playlist: false,
      });
    }
  };

  const displayTitle =
    isPlaylistActive && info.playlistTitle ? info.playlistTitle : info.title;

  return (
    <section
      aria-label="Media details and download options"
      className="animate-fade-slide-up w-full overflow-hidden rounded-3xl border border-zinc-200/90 bg-white/85 p-5 shadow-2xl shadow-indigo-500/5 backdrop-blur-xl sm:p-7 dark:border-white/10 dark:bg-zinc-900/75 dark:shadow-black/50"
    >
      {/* Top media preview row */}
      <div className="grid gap-5 border-b border-zinc-200/80 pb-6 md:grid-cols-[260px_1fr] dark:border-white/10">
        <div className="group relative aspect-video w-full overflow-hidden rounded-2xl bg-zinc-100 ring-1 ring-black/5 dark:bg-zinc-800 dark:ring-white/10">
          {info.thumbnail ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={info.thumbnail}
              alt={displayTitle}
              className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-zinc-400 dark:text-zinc-600">
              <Film className="h-12 w-12" aria-hidden="true" />
            </div>
          )}

          {durationStr && (
            <span className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-lg bg-black/75 px-2 py-0.5 font-mono text-xs font-semibold text-white backdrop-blur-md">
              <Clock className="h-3 w-3" aria-hidden="true" />
              {durationStr}
            </span>
          )}
        </div>

        <div className="flex min-w-0 flex-col justify-center gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-full bg-indigo-500/15 px-3 py-0.5 text-xs font-semibold text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
              {info.site}
            </span>
            {hasPlaylistEntries && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-3 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                <ListVideo className="h-3.5 w-3.5" aria-hidden="true" />
                Playlist · {entries.length} items
              </span>
            )}
          </div>

          <h2 className="line-clamp-2 text-lg font-bold leading-snug tracking-tight text-zinc-900 sm:text-xl dark:text-white">
            {displayTitle}
          </h2>

          {info.uploader && (
            <p className="flex items-center gap-1.5 text-sm text-zinc-600 dark:text-zinc-400">
              <User className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
              <span className="truncate">{info.uploader}</span>
            </p>
          )}

          {/* Scope switcher when a single video link also belongs to a playlist */}
          {hasPlaylistEntries && info.isStandalonePlaylist === false && (
            <div className="mt-1 inline-flex w-fit items-center gap-1 rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-1 text-xs dark:border-white/10 dark:bg-white/5">
              <button
                type="button"
                disabled={isDownloading}
                onClick={() => setDownloadWholePlaylist(false)}
                className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                  !downloadWholePlaylist
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-white"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                This Video Only
              </button>
              <button
                type="button"
                disabled={isDownloading}
                onClick={() => setDownloadWholePlaylist(true)}
                className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                  downloadWholePlaylist
                    ? "bg-amber-500 text-white shadow-sm"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                Full Playlist ({entries.length})
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Playlist items picker when Playlist mode is active */}
      {isPlaylistActive && (
        <div className="mt-5 rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-4 dark:border-white/10 dark:bg-white/[0.03]">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
              <FolderArchive className="h-4 w-4 text-amber-500" aria-hidden="true" />
              <span>
                Playlist Items ({selectedCount} of {entries.length} selected)
              </span>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                disabled={isDownloading || allSelected}
                onClick={selectAllItems}
                className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 transition hover:border-indigo-400 disabled:opacity-40 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300"
              >
                Select All
              </button>
              <button
                type="button"
                disabled={isDownloading || selectedCount === 0}
                onClick={clearAllItems}
                className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 font-medium text-zinc-700 transition hover:border-red-400 disabled:opacity-40 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300"
              >
                Clear
              </button>
            </div>
          </div>

          <ul className="max-h-60 divide-y divide-zinc-200/70 overflow-y-auto pr-1 dark:divide-white/5">
            {entries.map((entry) => {
              const checked = selectedIndices.has(entry.index);
              const itemDur = formatDuration(entry.duration);
              return (
                <li key={`${entry.index}-${entry.id}`}>
                  <button
                    type="button"
                    disabled={isDownloading}
                    onClick={() => toggleIndex(entry.index)}
                    className={`flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition hover:bg-zinc-200/50 disabled:cursor-not-allowed disabled:opacity-60 dark:hover:bg-white/5 ${
                      checked ? "text-zinc-900 dark:text-zinc-100" : "text-zinc-400 dark:text-zinc-500"
                    }`}
                  >
                    {checked ? (
                      <CheckSquare
                        className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400"
                        aria-hidden="true"
                      />
                    ) : (
                      <Square className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span className="w-7 shrink-0 font-mono text-xs text-zinc-400">
                      #{entry.index}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium sm:text-sm">
                      {entry.title}
                    </span>
                    {itemDur && (
                      <span className="shrink-0 font-mono text-xs text-zinc-500 dark:text-zinc-400">
                        {itemDur}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Mode selector (Video OR Audio — one active at a time) */}
      <div className="mt-6 space-y-5">
        <div
          role="tablist"
          aria-label="Choose format type"
          className="grid grid-cols-2 gap-1.5 rounded-2xl border border-zinc-200/80 bg-zinc-100/80 p-1.5 dark:border-white/10 dark:bg-white/[0.04]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedMode === "video"}
            disabled={isDownloading}
            onClick={() => setSelectedMode("video")}
            className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 disabled:cursor-not-allowed disabled:opacity-50 ${
              selectedMode === "video"
                ? "bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-500/25"
                : "text-zinc-600 hover:bg-white/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-zinc-100"
            }`}
          >
            <Film className="h-4 w-4" aria-hidden="true" />
            <span>Video (MP4)</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={selectedMode === "audio"}
            disabled={isDownloading}
            onClick={() => setSelectedMode("audio")}
            className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:cursor-not-allowed disabled:opacity-50 ${
              selectedMode === "audio"
                ? "bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-md shadow-emerald-500/25"
                : "text-zinc-600 hover:bg-white/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-zinc-100"
            }`}
          >
            <Music className="h-4 w-4" aria-hidden="true" />
            <span>Audio (MP3)</span>
          </button>
        </div>

        <QualitySelect
          mode={selectedMode}
          heights={info.heights}
          qualityOptions={info.qualityOptions}
          maxFilesizeMb={info.maxFilesizeMb}
          value={selectedQuality}
          onChange={onQualityChange}
          audioBitrate={selectedAudioBitrate}
          onAudioBitrateChange={onAudioBitrateChange}
          disabled={isDownloading}
        />

        {selectedMode === "video" ? (
          <button
            type="button"
            disabled={isDownloading || (isPlaylistActive && selectedCount === 0)}
            onClick={() => triggerDownload("video")}
            className="inline-flex w-full items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-indigo-600 via-violet-600 to-indigo-600 bg-[length:200%_auto] px-5 py-3.5 text-sm font-semibold text-white shadow-lg shadow-indigo-500/25 transition-all duration-200 hover:bg-right hover:shadow-indigo-500/40 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 dark:focus:ring-offset-zinc-900"
          >
            <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {isPlaylistActive
                ? selectedCount === 1
                  ? `Download 1 Selected Video (${selectedVideoLabel})`
                  : `Download Playlist (${selectedCount} Videos · ${selectedVideoLabel} ZIP)`
                : `Download Video (${selectedVideoLabel})`}
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isDownloading || (isPlaylistActive && selectedCount === 0)}
            onClick={() => triggerDownload("audio")}
            className="inline-flex w-full items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-600 bg-[length:200%_auto] px-5 py-3.5 text-sm font-semibold text-white shadow-lg shadow-emerald-500/25 transition-all duration-200 hover:bg-right hover:shadow-emerald-500/40 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 dark:focus:ring-offset-zinc-900"
          >
            <Music className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {isPlaylistActive
                ? selectedCount === 1
                  ? `Download 1 Selected Track (${selectedAudioBitrate}k MP3)`
                  : `Download Playlist (${selectedCount} Tracks · ${selectedAudioBitrate}k MP3 ZIP)`
                : `Download Audio (${selectedAudioBitrate}k MP3)`}
            </span>
          </button>
        )}
      </div>

      {isDownloading && progress && activeDownloadType && (
        <div className="mt-5">
          <ProgressBar progress={progress} downloadType={activeDownloadType} />
        </div>
      )}
    </section>
  );
}
