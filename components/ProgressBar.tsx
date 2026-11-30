"use client";

import React from "react";
import { FolderOpen, Loader2, Square } from "lucide-react";

export interface ClientProgressState {
  stage:
    | "fetching"
    | "downloading"
    | "merging"
    | "converting"
    | "zipping"
    | "ready"
    | "error";
  percent: number;
  speed: string | null;
  eta: string | null;
  currentItem?: number;
  totalItems?: number;
  currentTitle?: string;
  targetFolderName?: string;
}

interface ProgressBarProps {
  progress: ClientProgressState;
  downloadType: "video" | "audio";
  onCancelQueue?: () => void;
}

const STAGE_LABELS: Record<ClientProgressState["stage"], string> = {
  fetching: "Preparing media stream...",
  downloading: "Downloading media...",
  merging: "Merging video & audio into MP4...",
  converting: "Converting audio & embedding cover art...",
  zipping: "Packaging playlist into ZIP archive...",
  ready: "File ready",
  error: "Download failed",
};

export function ProgressBar({
  progress,
  downloadType,
  onCancelQueue,
}: ProgressBarProps) {
  const isDeterminate =
    progress.stage === "downloading" && progress.percent > 0 && progress.percent < 100;

  const baseLabel =
    progress.stage === "converting" && downloadType === "video"
      ? "Finalizing MP4..."
      : STAGE_LABELS[progress.stage];

  const hasQueueCounter =
    typeof progress.currentItem === "number" &&
    typeof progress.totalItems === "number" &&
    progress.totalItems > 1;

  const overallQueuePercent = hasQueueCounter
    ? Math.min(
        100,
        Math.round(
          (((progress.currentItem! - 1) + (progress.percent || 0) / 100) /
            progress.totalItems!) *
            100,
        ),
      )
    : null;

  return (
    <div
      className="space-y-3 rounded-2xl border border-indigo-500/25 bg-gradient-to-r from-indigo-500/10 via-violet-500/10 to-cyan-500/10 p-4 backdrop-blur-sm"
      role="status"
      aria-live="polite"
    >
      {/* Overall Playlist Queue Header (when downloading playlist one-by-one) */}
      {hasQueueCounter && (
        <div className="space-y-2 border-b border-indigo-500/15 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-lg bg-indigo-600 px-2.5 py-0.5 font-bold text-white">
                {progress.currentItem} of {progress.totalItems}
              </span>
              {progress.targetFolderName && (
                <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  Folder: {progress.targetFolderName}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {overallQueuePercent !== null && (
                <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                  Total {overallQueuePercent}%
                </span>
              )}
            </div>
          </div>

          {progress.currentTitle && (
            <p className="truncate text-xs font-medium text-zinc-700 dark:text-zinc-200">
              Current: {progress.currentTitle}
            </p>
          )}

          {overallQueuePercent !== null && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80 dark:bg-white/10">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${Math.max(2, overallQueuePercent)}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Current Item Progress */}
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm">
          <div className="flex items-center gap-2 font-medium text-indigo-700 dark:text-indigo-200">
            <Loader2
              className="h-4 w-4 shrink-0 animate-spin text-indigo-500 dark:text-indigo-400"
              aria-hidden="true"
            />
            <span>{baseLabel}</span>
          </div>
          <div className="flex items-center gap-2.5 font-mono text-xs text-zinc-600 dark:text-zinc-300">
            {isDeterminate && (
              <span className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 font-semibold text-indigo-700 dark:text-indigo-300">
                {progress.percent}%
              </span>
            )}
            {progress.speed && <span>{progress.speed}</span>}
            {onCancelQueue && (
              <button
                type="button"
                onClick={onCancelQueue}
                className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-xs font-semibold text-red-600 transition hover:bg-red-500/20 dark:text-red-300"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                {progress.currentItem ? "Stop Queue" : "Cancel Download"}
              </button>
            )}
            {progress.eta && (
              <span className="text-zinc-500 dark:text-zinc-400">
                ETA {progress.eta}
              </span>
            )}
          </div>
        </div>

        <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-200/80 dark:bg-white/10">
          {isDeterminate ? (
            <div
              className="h-full rounded-full bg-gradient-to-r from-indigo-500 via-violet-500 to-cyan-400 transition-all duration-300"
              style={{ width: `${Math.min(100, Math.max(3, progress.percent))}%` }}
            />
          ) : (
            <div className="h-full w-1/3 rounded-full bg-gradient-to-r from-indigo-500 via-violet-500 to-cyan-400 animate-indeterminate" />
          )}
        </div>
      </div>
    </div>
  );
}
