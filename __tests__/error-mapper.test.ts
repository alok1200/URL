import { describe, expect, it } from "vitest";
import { mapError } from "@/lib/error-mapper";

describe("mapError", () => {
  it("maps DRM-protected errors clearly", () => {
    const res = mapError("ERROR: [generic] This video is DRM protected (Widevine)");
    expect(res.code).toBe("DRM_PROTECTED");
    expect(res.status).toBe(422);
    expect(res.message.toLowerCase()).toContain("drm");
  });

  it("maps private or removed video errors", () => {
    const res = mapError("ERROR: [youtube] Private video. Sign in if you've been granted access");
    expect(res.code).toBe("UNAVAILABLE");
    expect(res.status).toBe(404);
  });

  it("maps login / age-restricted errors", () => {
    const res = mapError("ERROR: Sign in to confirm your age. This video may be inappropriate");
    expect(res.code).toBe("LOGIN_REQUIRED");
    expect(res.status).toBe(403);
  });

  it("maps geo-blocked errors", () => {
    const res = mapError("ERROR: The uploader has not made this video available in your country");
    expect(res.code).toBe("GEO_BLOCKED");
    expect(res.status).toBe(403);
  });

  it("maps an explicit bot check to a server block", () => {
    const res = mapError("ERROR: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.");
    expect(res.code).toBe("SITE_BLOCKED");
    expect(res.status).toBe(503);
    expect(res.message).toContain("home network");
  });

  it.each([
    ["HTTP Error 429: Too Many Requests", "SITE_RATE_LIMITED", 503],
    ["HTTP Error 403: Forbidden", "SITE_REFUSED", 403],
    ["HTTP Error 403: Login required", "LOGIN_REQUIRED", 403],
    ["Unsupported URL: https://customer.cloudflarestream.com/", "UNSUPPORTED_SITE", 400],
  ])("distinguishes upstream responses such as %s", (error, code, status) => {
    expect(mapError(error)).toMatchObject({ code, status });
  });

  it("maps unsupported sites", () => {
    const res = mapError("ERROR: Unsupported URL: https://example.com/page");
    expect(res.code).toBe("UNSUPPORTED_SITE");
    expect(res.status).toBe(400);
  });

  it("maps timeouts", () => {
    const res = mapError(new Error("Process timed out"));
    expect(res.code).toBe("TIMEOUT");
    expect(res.status).toBe(504);
    expect(res.message).toContain("lower quality");
    expect(mapError(new Error("Process timed out"), "info").message).toContain("check this link");
  });

  it("maps file too large errors", () => {
    const res = mapError("File is larger than max-filesize (500M). Aborting.");
    expect(res.code).toBe("FILE_TOO_LARGE");
    expect(res.status).toBe(413);
  });

  it.each([
    ["ERROR: [youtube] Unable to download API page: Failed to resolve 'www.youtube.com'", "UPSTREAM_CONNECTION_FAILED", 502],
    ["ERROR: [youtube:truncated_id] Incomplete YouTube ID abc", "INVALID_URL", 400],
    ["yt-dlp: error: no such option: --js-runtimes", "OUTDATED_YTDLP", 503],
    ["WARNING: [youtube] No supported JavaScript runtime could be found. ERROR: [youtube] No video formats found", "YOUTUBE_RUNTIME_ERROR", 503],
  ])("diagnoses %s", (error, code, status) => {
    expect(mapError(error)).toMatchObject({ code, status });
  });

  it("never exposes raw server file paths in fallback errors", () => {
    const res = mapError("Unexpected crash at /var/app/secret/path/file.ts:42");
    expect(res.code).toBe("DOWNLOAD_ERROR");
    expect(res.message).not.toContain("/var/app/secret");
  });
});
