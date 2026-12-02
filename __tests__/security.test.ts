import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  acquireDownloadSlot,
  checkRateLimit,
  isBlockedIp,
  resetRateLimitForTest,
  sanitizeFilename,
  validateClipSection,
  validateCookiesText,
  validatePlaylistItems,
  validateQuality,
  validateUrlSyntax,
} from "@/lib/security";
import { classifyPlaylistUrl, isAvailablePlaylistEntry, mapYtdlpError } from "@/lib/media";
import { createZipFromFiles } from "@/lib/zip";

describe("security & playlist checklist", () => {
  it("allows only http and https URLs and blocks localhost/private IPs and CLI flags", () => {
    expect(validateUrlSyntax("https://www.youtube.com/watch?v=dQw4w9WgXcQ").valid).toBe(true);
    expect(validateUrlSyntax("youtube.com/watch?v=Bx12SL3faVk").url).toBe(
      "https://youtube.com/watch?v=Bx12SL3faVk",
    );
    expect(validateUrlSyntax("Check this out https://youtu.be/Bx12SL3faVk").url).toBe(
      "https://youtu.be/Bx12SL3faVk",
    );
    expect(
      validateUrlSyntax(
        "https://www.google.com/imgres?imgurl=https%3A%2F%2Fexample.com%2Fphoto.jpg&imgrefurl=https%3A%2F%2Fexample.com",
      ).url,
    ).toBe("https://example.com/photo.jpg");

    expect(validateUrlSyntax("-o /tmp/evil").valid).toBe(false);
    expect(validateUrlSyntax("--exec=whoami").valid).toBe(false);
    expect(validateUrlSyntax("ftp://example.com/file.mp4").valid).toBe(false);
    expect(validateUrlSyntax("javascript:alert(1)").valid).toBe(false);
    expect(validateUrlSyntax("http://localhost:3000/test").valid).toBe(false);
    expect(validateUrlSyntax("http://127.0.0.1/admin").valid).toBe(false);
    expect(validateUrlSyntax("http://169.254.169.254/latest/meta-data/").valid).toBe(false);
    expect(validateUrlSyntax("http://10.0.0.1/internal").valid).toBe(false);
    expect(validateUrlSyntax("http://192.168.1.1/router").valid).toBe(false);
    expect(validateUrlSyntax("http://172.16.0.5/private").valid).toBe(false);
  });

  it("blocks private IPv4 and IPv6 addresses", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.20.30.40")).toBe(true);
    expect(isBlockedIp("172.31.255.1")).toBe(true);
    expect(isBlockedIp("192.168.0.10")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("8.8.8.8")).toBe(false);
  });

  it("whitelists video and audio quality options", () => {
    expect(validateQuality("video", "best")).toEqual({ valid: true });
    expect(validateQuality("video", "2160")).toEqual({ valid: true, height: 2160 });
    expect(validateQuality("video", "1080")).toEqual({ valid: true, height: 1080 });
    expect(validateQuality("video", "720; rm -rf /").valid).toBe(false);

    expect(validateQuality("audio", "320")).toEqual({ valid: true, audioBitrate: "320" });
    expect(validateQuality("audio", "best")).toEqual({ valid: true, audioBitrate: "320" });
    expect(validateQuality("audio", "999").valid).toBe(false);
  });

  it("enforces per-IP rate limiting and concurrent download slots", () => {
    resetRateLimitForTest();
    for (let i = 0; i < 10; i += 1) {
      expect(checkRateLimit("203.0.113.10", 10)).toBe(true);
    }
    expect(checkRateLimit("203.0.113.10", 10)).toBe(false);

    const s1 = acquireDownloadSlot();
    const s2 = acquireDownloadSlot();
    const s3 = acquireDownloadSlot();
    expect(s1).toBeTypeOf("function");
    expect(s2).toBeTypeOf("function");
    expect(s3).toBeTypeOf("function");
    expect(acquireDownloadSlot()).toBeNull();
    s1?.();
    const s4 = acquireDownloadSlot();
    expect(s4).toBeTypeOf("function");
    s2?.();
    s3?.();
    s4?.();
  });

  it("classifies standalone playlists vs watch URLs with playlist context", () => {
    expect(classifyPlaylistUrl("https://www.youtube.com/playlist?list=PL12345")).toEqual({
      isStandalonePlaylist: true,
      hasPlaylistContext: true,
    });
    expect(
      classifyPlaylistUrl("https://www.youtube.com/watch?v=Bx12SL3faVk&list=RDBx12SL3faVk"),
    ).toEqual({
      isStandalonePlaylist: false,
      hasPlaylistContext: true,
    });
    expect(classifyPlaylistUrl("https://youtube.com/shorts/ZY0jIP7_-nU")).toEqual({
      isStandalonePlaylist: false,
      hasPlaylistContext: false,
    });
  });

  it("streams multiple tracks into a valid ZIP archive", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zip-test-"));
    try {
      const f1 = path.join(dir, "0001.mp3");
      const f2 = path.join(dir, "0002.mp3");
      const outZip = path.join(dir, "out.zip");
      await fs.writeFile(f1, Buffer.from("track-one-audio-payload"));
      await fs.writeFile(f2, Buffer.from("track-two-audio-payload"));

      const size = await createZipFromFiles(
        [
          { diskPath: f1, archiveName: "0001 - First Song.mp3" },
          { diskPath: f2, archiveName: "0002 - Second Song.mp3" },
        ],
        outZip,
      );
      expect(size).toBeGreaterThan(100);
      const raw = await fs.readFile(outZip);
      expect(raw.subarray(0, 4).toString("hex")).toBe("504b0304"); // PK\x03\x04
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("filters out deleted/private playlist items and validates track indices", () => {
    expect(isAvailablePlaylistEntry({ id: "abc", title: "Valid Song" })).toBe(true);
    expect(isAvailablePlaylistEntry({ id: "del", title: "[Deleted video]" })).toBe(false);
    expect(isAvailablePlaylistEntry({ id: "prv", title: "[Private video]" })).toBe(false);
    expect(
      isAvailablePlaylistEntry({ id: "p2", title: "Locked", availability: "private" }),
    ).toBe(false);

    expect(validatePlaylistItems("3, 1, 2, 3")).toEqual({
      valid: true,
      items: "1,2,3",
      count: 3,
    });
    expect(validatePlaylistItems("1; rm -rf /").valid).toBe(false);
  });

  it("validates Netscape cookies.txt format safely", () => {
    const validNetscape = [
      "# Netscape HTTP Cookie File",
      ".youtube.com\tTRUE\t/\tTRUE\t1893456000\tPREF\ttz=UTC",
    ].join("\n");
    expect(validateCookiesText(validNetscape).valid).toBe(true);
    expect(validateCookiesText("not a valid cookie file").valid).toBe(false);
  });

  it("validates clip trim ranges safely", () => {
    expect(validateClipSection("0:15", "1:05")).toEqual({
      valid: true,
      sectionArg: "*15-65",
    });
    expect(validateClipSection("1:30", "0:45").valid).toBe(false);
    expect(validateClipSection("0:10; rm -rf /", "0:20").valid).toBe(false);
  });

  it("sanitizes filenames and maps yt-dlp errors clearly", () => {
    expect(sanitizeFilename('My <Video>: "Test"/2026?', "mp4")).toBe("My Video Test 2026.mp4");
    expect(mapYtdlpError("ERROR: This video is DRM protected")).toContain("DRM-protected");
    expect(mapYtdlpError("ERROR: Private video. Sign in if you've been granted access")).toContain(
      "private",
    );
  });
});
