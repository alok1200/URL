import path from "node:path";
import { validateUrl } from "./url-validation";

export interface DiscoveredMedia {
  kind: "direct" | "embed";
  mediaUrl: string;
  isAudioOnly: boolean;
  title: string;
  thumbnail: string | null;
  site: string;
  approxSizeBytes: number | null;
}

const MAX_HTML_BYTES = 1024 * 1024; // 1 MB max HTML scan
const MAX_REDIRECTS = 5;

const DIRECT_VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|ts|flv|m3u8|mpd)(\?[^#]*)?$/i;
const DIRECT_AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|opus|flac)(\?[^#]*)?$/i;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x2F;/gi, "/")
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/");
}

function matchMetaContent(html: string, keys: string[]): string | null {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(
        `<meta[^>]+(?:property|name|itemprop)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
        "i",
      ),
      new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name|itemprop)=["']${escaped}["']`,
        "i",
      ),
    ];
    for (const regex of patterns) {
      const m = html.match(regex);
      if (m?.[1]) {
        const val = decodeHtmlEntities(m[1].trim());
        if (val) return val;
      }
    }
  }
  return null;
}

function titleFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const base = path.posix.basename(u.pathname);
    const withoutExt = base.replace(/\.[a-z0-9]{2,5}$/i, "");
    const decoded = decodeURIComponent(withoutExt).replace(/[-_]+/g, " ").trim();
    return decoded || u.hostname;
  } catch {
    return "Media Stream";
  }
}

/**
 * Fetches a URL while validating EVERY redirect target against SSRF rules.
 */
async function safeFetchWithRedirects(initialUrl: string): Promise<{
  response: Response;
  finalUrl: string;
}> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = await validateUrl(currentUrl);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(check.error || "Blocked redirect URL");
    }
    currentUrl = check.normalizedUrl;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);

    let res: Response;
    try {
      res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept:
            "text/html,application/xhtml+xml,video/*,audio/*,application/vnd.apple.mpegurl,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error("Redirect missing Location header");
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }

  throw new Error("Too many redirects");
}

function isMediaContentType(contentType: string): {
  isMedia: boolean;
  isAudioOnly: boolean;
} {
  const ct = contentType.toLowerCase();
  if (ct.startsWith("audio/")) {
    return { isMedia: true, isAudioOnly: true };
  }
  if (
    ct.startsWith("video/") ||
    ct.includes("application/vnd.apple.mpegurl") ||
    ct.includes("application/x-mpegurl") ||
    ct.includes("application/dash+xml")
  ) {
    return { isMedia: true, isAudioOnly: false };
  }
  return { isMedia: false, isAudioOnly: false };
}

/**
 * Fallback media discovery for direct media links and generic HTML pages
 * containing <video>, <audio>, OpenGraph video/audio tags, JSON-LD VideoObject,
 * or embedded video players (<iframe>). Every discovered URL is SSRF-validated.
 */
export async function discoverMediaFromWebpage(
  url: string,
): Promise<DiscoveredMedia | null> {
  const { response, finalUrl } = await safeFetchWithRedirects(url);
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    return null;
  }

  const host = new URL(finalUrl).hostname.replace(/^www\./i, "");
  const contentType = response.headers.get("content-type") ?? "";
  const contentLengthRaw = response.headers.get("content-length");
  const contentLength = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : null;

  // 1. Direct video/audio stream response
  const directType = isMediaContentType(contentType);
  if (
    directType.isMedia ||
    (contentType.includes("application/octet-stream") &&
      (DIRECT_VIDEO_EXT.test(finalUrl) || DIRECT_AUDIO_EXT.test(finalUrl)))
  ) {
    await response.body?.cancel().catch(() => {});
    const isAudioOnly =
      directType.isAudioOnly ||
      (!directType.isMedia && DIRECT_AUDIO_EXT.test(finalUrl));
    return {
      kind: "direct",
      mediaUrl: finalUrl,
      isAudioOnly,
      title: titleFromUrl(finalUrl),
      thumbnail: null,
      site: host,
      approxSizeBytes:
        contentLength && Number.isFinite(contentLength) ? contentLength : null,
    };
  }

  if (!contentType.toLowerCase().includes("html") && !contentType.toLowerCase().includes("xml")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  // 2. Read up to 1 MB of HTML safely
  const reader = response.body?.getReader();
  if (!reader) return null;

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_HTML_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  const html = new TextDecoder("utf-8").decode(Buffer.concat(chunks));

  const ogTitle = matchMetaContent(html, ["og:title", "twitter:title"]);
  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle =
    ogTitle ||
    (titleTagMatch?.[1] ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, " ").trim() : "") ||
    titleFromUrl(finalUrl);

  const thumbnailRaw = matchMetaContent(html, [
    "og:image:secure_url",
    "og:image",
    "twitter:image",
  ]);
  let thumbnail: string | null = null;
  if (thumbnailRaw) {
    try {
      const resolvedThumb = new URL(thumbnailRaw, finalUrl).toString();
      if (resolvedThumb.startsWith("http://") || resolvedThumb.startsWith("https://")) {
        thumbnail = resolvedThumb;
      }
    } catch {
      // ignore invalid thumbnail URL
    }
  }

  const siteName = matchMetaContent(html, ["og:site_name"]) || host;

  // Collect candidate media URLs in priority order
  const candidates: Array<{ raw: string; kind: "direct" | "embed"; audioOnly?: boolean }> = [];

  // A. OpenGraph / Twitter stream meta tags
  const metaVideo = matchMetaContent(html, [
    "og:video:secure_url",
    "og:video:url",
    "og:video",
    "twitter:player:stream",
  ]);
  if (metaVideo) {
    const isDirect = DIRECT_VIDEO_EXT.test(metaVideo) || DIRECT_AUDIO_EXT.test(metaVideo);
    candidates.push({ raw: metaVideo, kind: isDirect ? "direct" : "embed" });
  }

  const metaAudio = matchMetaContent(html, [
    "og:audio:secure_url",
    "og:audio:url",
    "og:audio",
  ]);
  if (metaAudio) {
    candidates.push({ raw: metaAudio, kind: "direct", audioOnly: true });
  }

  // B. HTML5 <video>, <audio>, and <source> tags
  const tagRegex = /<(video|audio|source)\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    const src = decodeHtmlEntities(tagMatch[2].trim());
    if (src && !src.startsWith("blob:") && !src.startsWith("data:")) {
      candidates.push({
        raw: src,
        kind: "direct",
        audioOnly: tagName === "audio" || DIRECT_AUDIO_EXT.test(src),
      });
    }
  }

  // C. JSON-LD contentUrl / embedUrl
  const jsonLdUrlRegex = /"(contentUrl|embedUrl)"\s*:\s*"([^"]+)"/gi;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = jsonLdUrlRegex.exec(html)) !== null) {
    const key = ldMatch[1];
    const val = decodeHtmlEntities(ldMatch[2].trim());
    if (val) {
      const isDirect =
        key === "contentUrl" &&
        (DIRECT_VIDEO_EXT.test(val) || DIRECT_AUDIO_EXT.test(val));
      candidates.push({
        raw: val,
        kind: isDirect ? "direct" : "embed",
        audioOnly: DIRECT_AUDIO_EXT.test(val),
      });
    }
  }

  // D. Embedded video player <iframe> tags
  const iframeRegex = /<iframe\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
  let iframeMatch: RegExpExecArray | null;
  while ((iframeMatch = iframeRegex.exec(html)) !== null) {
    const src = decodeHtmlEntities(iframeMatch[1].trim());
    if (
      src &&
      /(youtube\.com|youtube-nocookie\.com|youtu\.be|player\.vimeo\.com|vimeo\.com|dailymotion\.com|streamable\.com|loom\.com|wistia\.net|twitch\.tv|SoundCloud\.com|mediadelivery\.net|cloudflarestream\.com|jwplayer\.com|brightcove\.net|embed|player|video)/i.test(
        src,
      )
    ) {
      candidates.push({ raw: src, kind: "embed" });
    }
  }

  // E. Direct .mp4 / .m3u8 / .webm / .mp3 URLs embedded in page scripts/JSON
  const inlineMediaRegex =
    /https?:\/\/[^\s"'<>\\]+?\.(?:mp4|m3u8|webm|m4v|mov|mp3|m4a)(?:\?[^\s"'<>\\]*)?/gi;
  const decodedHtml = decodeHtmlEntities(html);
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineMediaRegex.exec(decodedHtml)) !== null) {
    const raw = inlineMatch[0];
    candidates.push({
      raw,
      kind: "direct",
      audioOnly: DIRECT_AUDIO_EXT.test(raw),
    });
  }

  // Validate and return the first safe, reachable candidate
  const seen = new Set<string>();
  for (const item of candidates) {
    let resolved: string;
    try {
      resolved = new URL(item.raw, finalUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(resolved) || resolved === finalUrl) continue;
    seen.add(resolved);

    const validation = await validateUrl(resolved);
    if (!validation.valid || !validation.normalizedUrl) {
      continue;
    }

    return {
      kind: item.kind,
      mediaUrl: validation.normalizedUrl,
      isAudioOnly: Boolean(item.audioOnly),
      title: pageTitle,
      thumbnail,
      site: siteName,
      approxSizeBytes: null,
    };
  }

  return null;
}
