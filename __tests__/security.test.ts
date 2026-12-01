import { describe, expect, it } from "vitest";
import {
  acquireDownloadSlot,
  checkRateLimit,
  isBlockedIp,
  resetRateLimitForTest,
  sanitizeFilename,
  validateQuality,
  validateUrlSyntax,
} from "@/lib/security";
import { mapYtdlpError } from "@/lib/media";

describe("security checklist", () => {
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

  it("sanitizes filenames and maps yt-dlp errors clearly", () => {
    expect(sanitizeFilename('My <Video>: "Test"/2026?', "mp4")).toBe("My Video Test 2026.mp4");
    expect(mapYtdlpError("ERROR: This video is DRM protected")).toContain("DRM-protected");
    expect(mapYtdlpError("ERROR: Private video. Sign in if you've been granted access")).toContain(
      "private",
    );
  });
});
