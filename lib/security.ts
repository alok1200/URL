import dns from "node:dns/promises";
import net from "node:net";
import { isYouTubeMediaUrl } from "./youtube";

export type DownloadMode = "video" | "audio" | "direct";
export type AudioBitrate = "320" | "256" | "192" | "128";

export const ALLOWED_AUDIO_BITRATES: readonly AudioBitrate[] = ["320", "256", "192", "128"];
// 0 = unlimited by default so full playlists and long videos of any length succeed
export const MAX_FILESIZE_MB = Number(process.env.MAX_FILESIZE_MB || 0);
export const MAX_DURATION_SEC = Number(process.env.MAX_DURATION_MIN || 0) * 60;
// Inactivity timeout in ms (resets whenever active download progress arrives; default 15 min)
export const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 15 * 60 * 1000);
export const MAX_CONCURRENT_DOWNLOADS = Number(process.env.MAX_CONCURRENT_DOWNLOADS || 3);
export const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 30);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 cloud metadata & link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) {
    return isPrivateIpv4(ip);
  }
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true; // link-local fe80::/10
    }
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
    }
    return false;
  }
  return true;
}

function normalizeCandidateUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || trimmed.startsWith("-")) {
    return null;
  }

  // If the string already starts with a URI scheme (http:, https:, ftp:, javascript:, etc.), keep as-is
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }

  // Support mobile share text containing an embedded http(s) link
  const embedded = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  if (embedded?.[0]) {
    return embedded[0];
  }

  // Support bare domain links like "youtube.com/watch?v=..."
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/:?#].*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }

  return trimmed;
}

export function validateUrlSyntax(raw: string): { valid: boolean; url?: string; error?: string } {
  const candidate = normalizeCandidateUrl(raw);
  if (!candidate) {
    return { valid: false, error: "Please enter a valid http or https link." };
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { valid: false, error: "Invalid URL format." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, error: "Only http and https links are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: "URLs with embedded credentials are not allowed." };
  }

  // Unwrap Google Images `/imgres?imgurl=...` links directly to the underlying image URL
  if (
    /(^|\.)google\.[a-z.]+$/i.test(parsed.hostname) &&
    parsed.pathname === "/imgres" &&
    parsed.searchParams.get("imgurl")
  ) {
    const imgUrl = parsed.searchParams.get("imgurl")!;
    if (imgUrl !== raw) {
      return validateUrlSyntax(imgUrl);
    }
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { valid: false, error: "Local or internal network addresses are blocked." };
  }
  if (net.isIP(host) && isBlockedIp(host)) {
    return { valid: false, error: "Private or internal IP addresses are blocked." };
  }
  return { valid: true, url: parsed.toString() };
}

export async function validateSafeUrl(raw: string): Promise<{ valid: boolean; url?: string; error?: string }> {
  const syntax = validateUrlSyntax(raw);
  if (!syntax.valid || !syntax.url) return syntax;
  if (process.env.LINKDROP_YOUTUBE_ONLY === "1" && !isYouTubeMediaUrl(syntax.url)) {
    return { valid: false, error: "This download server supports YouTube videos and playlists." };
  }

  const host = new URL(syntax.url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    return isBlockedIp(host)
      ? { valid: false, error: "Private or internal IP addresses are blocked." }
      : syntax;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length) {
      return { valid: false, error: "Could not resolve the hostname." };
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return { valid: false, error: "Blocked internal or private network destination." };
      }
    }
  } catch {
    return { valid: false, error: "Could not resolve the hostname." };
  }

  return syntax;
}

export function validateQuality(mode: DownloadMode, quality?: string | null): {
  valid: boolean;
  height?: number;
  audioBitrate?: AudioBitrate;
  error?: string;
} {
  if (mode === "direct") return { valid: true };
  if (mode === "audio") {
    const q = (quality || "320").trim();
    if (q === "best" || q === "audio") return { valid: true, audioBitrate: "320" };
    if ((ALLOWED_AUDIO_BITRATES as readonly string[]).includes(q)) {
      return { valid: true, audioBitrate: q as AudioBitrate };
    }
    return { valid: false, error: "Invalid audio quality. Allowed: 320, 256, 192, 128." };
  }
  const q = (quality || "best").trim();
  if (q === "best") return { valid: true };
  if (/^\d{3,4}$/.test(q)) {
    const h = Number(q);
    if (h >= 144 && h <= 4320) return { valid: true, height: h };
  }
  return { valid: false, error: "Invalid video quality. Use 'best' or a resolution like 1080 or 720." };
}

export function sanitizeFilename(raw: string, ext: string): string {
  const base =
    raw
      .normalize("NFC")
      .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s.]+|[\s.]+$/g, "")
      .slice(0, 100) || "download";
  const cleanExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  return `${base}.${cleanExt}`;
}

export function buildContentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return request.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

interface SecurityGlobalState {
  hits: Map<string, number[]>;
  activeDownloads: number;
}

const globalState = globalThis as unknown as { __linkdropSecurity?: SecurityGlobalState };
if (!globalState.__linkdropSecurity) {
  globalState.__linkdropSecurity = {
    hits: new Map<string, number[]>(),
    activeDownloads: 0,
  };
}

export function checkRateLimit(ip: string, maxPerMin = RATE_LIMIT_PER_MIN): boolean {
  const hits = globalState.__linkdropSecurity!.hits;
  const now = Date.now();
  const windowStart = now - 60_000;
  const recent = (hits.get(ip) || []).filter((ts) => ts > windowStart);
  if (recent.length >= maxPerMin) {
    hits.set(ip, recent);
    return false;
  }
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

export function resetRateLimitForTest(): void {
  globalState.__linkdropSecurity!.hits.clear();
  globalState.__linkdropSecurity!.activeDownloads = 0;
}

export function acquireDownloadSlot(): (() => void) | null {
  const state = globalState.__linkdropSecurity!;
  if (state.activeDownloads >= MAX_CONCURRENT_DOWNLOADS) return null;
  state.activeDownloads += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.activeDownloads = Math.max(0, state.activeDownloads - 1);
  };
}

export async function verifyCaptchaToken(token?: string | null): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return true; // Optional until configured in production
  if (!token) return false;
  try {
    const form = new URLSearchParams({ secret, response: token });
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json()) as { success?: boolean };
    return Boolean(data.success);
  } catch {
    return false;
  }
}

export function validatePlaylistItems(raw?: string | null): {
  valid: boolean;
  items?: string;
  count?: number;
  error?: string;
} {
  if (!raw || !raw.trim()) return { valid: true };
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length > 16384 || !/^\d+(?:,\d+)*$/.test(cleaned)) {
    return { valid: false, error: "Invalid playlist track selection." };
  }
  const nums = Array.from(new Set(cleaned.split(",").map(Number).filter((n) => n >= 1)));
  if (nums.length === 0) {
    return { valid: false, error: "Select at least one available track." };
  }
  nums.sort((a, b) => a - b);
  return { valid: true, items: nums.join(","), count: nums.length };
}

function parseTimeToSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{1,5}$/.test(trimmed)) return Number(trimmed);
  const parts = trimmed.split(":");
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d{1,2}$/.test(p))) {
    return null;
  }
  const nums = parts.map(Number);
  if (parts.length === 2) {
    const [m, s] = nums;
    return s < 60 ? m * 60 + s : null;
  }
  const [h, m, s] = nums;
  return m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
}

export function validateClipSection(
  startRaw?: string | null,
  endRaw?: string | null,
): { valid: boolean; sectionArg?: string; error?: string } {
  const sClean = (startRaw || "").trim();
  const eClean = (endRaw || "").trim();
  if (!sClean && !eClean) return { valid: true };
  if (!sClean || !eClean) {
    return { valid: false, error: "Provide both start and end times (e.g. 0:15 to 0:45) to trim a clip." };
  }
  const startSec = parseTimeToSeconds(sClean);
  const endSec = parseTimeToSeconds(eClean);
  if (startSec === null || endSec === null) {
    return { valid: false, error: "Invalid time format. Use MM:SS or HH:MM:SS (e.g. 0:30)." };
  }
  if (endSec <= startSec) {
    return { valid: false, error: "Clip end time must be greater than start time." };
  }
  return { valid: true, sectionArg: `*${startSec}-${endSec}` };
}

export function validateCookiesText(raw?: string | null): {
  valid: boolean;
  cookiesText?: string;
  error?: string;
} {
  if (!raw || !raw.trim()) return { valid: true };
  if (process.env.LINKDROP_YOUTUBE_ONLY === "1") {
    return { valid: false, error: "This download server accepts public YouTube links." };
  }
  if (raw.length > 262_144 || raw.includes("\0")) {
    return { valid: false, error: "Cookies file is invalid or exceeds 256 KB." };
  }
  const lines = raw.split(/\r?\n/);
  const hasNetscapeRow = lines.some((line) => {
    const trimmed = line.trim();
    if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) return false;
    return trimmed.split("\t").length >= 7;
  });
  if (!hasNetscapeRow) {
    return {
      valid: false,
      error: "Invalid cookies.txt format. Export cookies in Netscape format (7 tab-separated columns).",
    };
  }
  return { valid: true, cookiesText: raw };
}

export function buildCorsHeaders(request?: Request): Record<string, string> {
  const configured = process.env.CORS_ORIGIN?.trim() || "*";
  const reqOrigin = request?.headers.get("origin")?.trim();
  const allowOrigin = configured === "*" && reqOrigin ? reqOrigin : configured;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Type, Accept-Ranges, Content-Range, X-LinkDrop-File-Size",
    Vary: "Origin",
  };
}
