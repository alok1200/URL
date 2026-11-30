import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMediaInfo } from "@/lib/ytdlp";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("@/lib/serverless-bins", () => ({
  resolveRuntimeBinaries: async () => ({ ytdlpPath: "yt-dlp", ffmpegPath: "ffmpeg" }),
}));

const videoId = "Rgc3iR5ILuQ";
const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
const mixUrl = `${videoUrl}&list=RD${videoId}&start_radio=1`;

function stubExtraction(pid: number, output?: { stdout?: unknown; error?: string }) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  if (output) {
    queueMicrotask(() => {
      if (output.stdout) child.stdout.write(JSON.stringify(output.stdout));
      if (output.error) child.stderr.write(output.error);
      child.emit("close", output.error ? 1 : 0);
    });
  }
  return child;
}

afterEach(() => {
  spawn.mockReset();
  vi.restoreAllMocks();
});

describe("YouTube links with a radio mix", () => {
  it("reports a blocked video without waiting for the mix and cancels the mix lookup", async () => {
    const mix = stubExtraction(1234);
    const cancelMix = (): true => {
      queueMicrotask(() => mix.emit("close", null));
      return true;
    };
    const killGroup = vi.spyOn(process, "kill").mockImplementation(cancelMix);
    mix.kill.mockImplementation(cancelMix);
    const error = "ERROR: [youtube] Sign in to confirm you’re not a bot";
    spawn.mockImplementation((_bin, args: string[]) =>
      args.includes("--yes-playlist")
        ? mix
        : stubExtraction(2345, { error }),
    );

    await expect(getMediaInfo(mixUrl)).rejects.toThrow(error);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledWith("yt-dlp", expect.arrayContaining(["--no-playlist", videoUrl]), expect.anything());
    if (process.platform === "win32") {
      expect(mix.kill).toHaveBeenCalledWith("SIGTERM");
    } else {
      expect(killGroup).toHaveBeenCalledWith(-mix.pid, "SIGTERM");
    }
  });

  it("returns the selected video and the mix when both lookups succeed", async () => {
    spawn.mockImplementation((_bin, args: string[]) => args.includes("--yes-playlist")
      ? stubExtraction(1234, {
          stdout: {
            _type: "playlist",
            title: "Radio mix",
            entries: [
              { id: videoId, title: "Selected track" },
              { id: "aqz-KE-bpKQ", title: "Next track" },
            ],
          },
        })
      : stubExtraction(2345, { stdout: { title: "Selected track" } }),
    );

    const result = await getMediaInfo(mixUrl);
    expect(result).toMatchObject({
      title: "Selected track",
      isPlaylist: true,
      isStandalonePlaylist: false,
      playlistTitle: "Radio mix",
      playlistCount: 2,
    });
    expect(spawn).toHaveBeenCalledWith("yt-dlp", expect.arrayContaining(["--playlist-items", "1:200", mixUrl]), expect.anything());
  });
});
