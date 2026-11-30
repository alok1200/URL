import path from "node:path";
import { validateUrl } from "./url-validation";

export interface DiscoveredMedia {
  kind: "direct" | "embed";
  mediaUrl: string;
  refererUrl: string;
  isAudioOnly: boolean;
  title: string;
  thumbnail: string | null;
  site: string;
  approxSizeBytes: number | null;
  additionalStreams?: Array<{
    mediaUrl: string;
    title: string;
    isAudioOnly: boolean;
  }>;
}

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB max HTML scan for modern SPA pages
const MAX_REDIRECTS = 5;

const DIRECT_VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|ts|flv|m3u8|mpd)(\?[^#"'\\\s]*)?$/i;
const DIRECT_AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|opus|flac)(\?[^#"'\\\s]*)?$/i;
const STREAM_MANIFEST_EXT = /\.(m3u8|mpd)(\?[^#"'\\\s]*)?$/i;

// Exclude static assets that occasionally match loose URL patterns
const NON_MEDIA_EXT = /\.(js|mjs|cjs|css|png|jpg|jpeg|gif|svg|webp|ico|woff|woff2|ttf|eot|json|xml|html|htm|php|asp|aspx)(\?|$)/i;

function decodeHtmlAndJsEscapes(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x2F;|&#47;/gi, "/")
    .replace(/\\u002F|\\x2F|\\\//gi, "/")
    .replace(/\\u0026|\\x26/gi, "&")
    .replace(/\\u003D|\\x3D/gi, "=")
    .replace(/\\u003F|\\x3F/gi, "?");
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
        const val = decodeHtmlAndJsEscapes(m[1].trim());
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
async function safeFetchWithRedirects(
  initialUrl: string,
  referer?: string,
  signal?: AbortSignal,
): Promise<{
  response: Response;
  finalUrl: string;
}> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    signal?.throwIfAborted();
    const check = await validateUrl(currentUrl);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(check.error || "Blocked redirect URL");
    }
    currentUrl = check.normalizedUrl;

    const deadline = AbortSignal.timeout(15_000);

    const headers: Record<string, string> = {
      Accept:
        "text/html,application/xhtml+xml,application/json,video/*,audio/*,application/vnd.apple.mpegurl,application/dash+xml,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    };
    if (referer) {
      headers.Referer = referer;
    }

    const res = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers,
    });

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
 * Checks an oEmbed JSON endpoint (SSRF-validated) for embedded player iframes.
 */
async function tryDiscoverFromOembed(
  html: string,
  pageUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const oembedMatch = html.match(
    /<link[^>]+type=["']application\/json\+oembed["'][^>]+href=["']([^"']+)["']/i,
  ) ||
    html.match(
      /<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/json\+oembed["']/i,
    );

  if (!oembedMatch?.[1]) return null;

  try {
    const oembedUrl = new URL(
      decodeHtmlAndJsEscapes(oembedMatch[1].trim()),
      pageUrl,
    ).toString();
    const { response } = await safeFetchWithRedirects(oembedUrl, pageUrl, signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const text = (await response.text()).slice(0, 65536);
    const data = JSON.parse(text) as { html?: string; url?: string };
    if (typeof data.html === "string") {
      const srcMatch = data.html.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (srcMatch?.[1]) {
        return decodeHtmlAndJsEscapes(srcMatch[1].trim());
      }
    }
    if (typeof data.url === "string" && /^https?:\/\//i.test(data.url)) {
      return data.url;
    }
  } catch {
    // ignore oEmbed failure
  }
  return null;
}

/**
 * Deep media stream discovery for websites that hide or omit download buttons:
 * - Direct video/audio/HLS/DASH streams
 * - OpenGraph / Twitter stream meta tags
 * - HTML5 <video>, <audio>, <source> tags (even with controlsList="nodownload")
 * - Player data-* attributes (Video.js, Plyr, JWPlayer, Flowplayer, Hls.js)
 * - JSON-LD VideoObject / AudioObject (contentUrl / embedUrl)
 * - Embedded player <iframe>s (Vimeo, YouTube, Mux, Cloudflare Stream, Bunny Stream, Wistia, Loom, Dailymotion, etc.)
 * - oEmbed endpoints
 * - HLS (.m3u8), DASH (.mpd), MP4, WebM, and MP3/M4A URLs inside JS/SPA state (__NEXT_DATA__, Nuxt, inline player configs)
 * Every candidate URL is SSRF-validated via validateUrl() before returning.
 */
export async function discoverMediaFromWebpage(
  url: string,
  signal?: AbortSignal,
): Promise<DiscoveredMedia | null> {
  const { response, finalUrl } = await safeFetchWithRedirects(url, undefined, signal);
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    return null;
  }

  const host = new URL(finalUrl).hostname.replace(/^www\./i, "");
  const contentType = response.headers.get("content-type") ?? "";
  const contentLengthRaw = response.headers.get("content-length");
  const contentLength = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : null;

  // 1. Direct video/audio/HLS/DASH stream response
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
      kind: STREAM_MANIFEST_EXT.test(finalUrl) ? "embed" : "direct",
      mediaUrl: finalUrl,
      refererUrl: finalUrl,
      isAudioOnly,
      title: titleFromUrl(finalUrl),
      thumbnail: null,
      site: host,
      approxSizeBytes:
        contentLength && Number.isFinite(contentLength) ? contentLength : null,
    };
  }

  if (
    !contentType.toLowerCase().includes("html") &&
    !contentType.toLowerCase().includes("xml") &&
    !contentType.toLowerCase().includes("text/")
  ) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  // 2. Read up to 2 MB of HTML safely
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

  const rawHtml = new TextDecoder("utf-8").decode(Buffer.concat(chunks));
  const decodedHtml = decodeHtmlAndJsEscapes(rawHtml);

  const ogTitle = matchMetaContent(rawHtml, ["og:title", "twitter:title"]);
  const titleTagMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle =
    ogTitle ||
    (titleTagMatch?.[1]
      ? decodeHtmlAndJsEscapes(titleTagMatch[1]).replace(/\s+/g, " ").trim()
      : "") ||
    titleFromUrl(finalUrl);

  const thumbnailRaw = matchMetaContent(rawHtml, [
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
      // ignore
    }
  }

  const siteName = matchMetaContent(rawHtml, ["og:site_name"]) || host;

  const candidates: Array<{
    raw: string;
    kind: "direct" | "embed";
    audioOnly?: boolean;
  }> = [];

  const pushCandidate = (
    rawVal: string | null | undefined,
    kindHint?: "direct" | "embed",
    audioOnly?: boolean,
  ) => {
    if (!rawVal) return;
    const cleaned = decodeHtmlAndJsEscapes(rawVal.trim()).replace(/^['"]|['"]$/g, "");
    if (
      !cleaned ||
      cleaned.startsWith("blob:") ||
      cleaned.startsWith("data:") ||
      cleaned.startsWith("javascript:") ||
      cleaned.startsWith("about:") ||
      cleaned.startsWith("#")
    ) {
      return;
    }
    if (NON_MEDIA_EXT.test(cleaned)) {
      return;
    }
    // HLS (.m3u8) and DASH (.mpd) manifests should use "embed" first so yt-dlp parses all quality variants
    const isManifest = STREAM_MANIFEST_EXT.test(cleaned);
    const isDirectFile = DIRECT_VIDEO_EXT.test(cleaned) || DIRECT_AUDIO_EXT.test(cleaned);
    const effectiveKind = isManifest
      ? "embed"
      : kindHint ?? (isDirectFile ? "direct" : "embed");
    candidates.push({
      raw: cleaned,
      kind: effectiveKind,
      audioOnly: audioOnly ?? DIRECT_AUDIO_EXT.test(cleaned),
    });
  };

  // A. OpenGraph / Twitter stream meta tags
  pushCandidate(
    matchMetaContent(rawHtml, [
      "og:video:secure_url",
      "og:video:url",
      "og:video",
      "twitter:player:stream",
    ]),
  );
  pushCandidate(
    matchMetaContent(rawHtml, ["og:audio:secure_url", "og:audio:url", "og:audio"]),
    "direct",
    true,
  );

  // B. HTML5 <video>, <audio>, and <source> tags (ignores controlsList="nodownload")
  const mediaTagRegex = /<(video|audio|source)\b[^>]*?\b(?:src|data-src|data-video-src|data-audio-src)=["']([^"']+)["'][^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = mediaTagRegex.exec(rawHtml)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    pushCandidate(tagMatch[2], "direct", tagName === "audio");
  }

  // C. Custom web player data-* attributes (Video.js, Plyr, JWPlayer, Flowplayer, etc.)
  const dataAttrRegex =
    /\bdata-(?:video|video-url|video-src|mp4|hls|m3u8|stream|stream-url|audio|audio-url|mp3|file)=["']([^"']+)["']/gi;
  let dataMatch: RegExpExecArray | null;
  while ((dataMatch = dataAttrRegex.exec(rawHtml)) !== null) {
    pushCandidate(dataMatch[1]);
  }

  // D. JSON-LD & JS player configuration keys (hlsUrl, streamUrl, videoUrl, contentUrl, playbackUrl, file, etc.)
  const jsConfigRegex =
    /["']?(?:contentUrl|embedUrl|playbackUrl|streamUrl|hlsUrl|dashUrl|videoUrl|video_url|mp4Url|audioUrl|audio_url|manifestUrl|masterPlaylistUrl)["']?\s*:\s*["']([^"'\s<>]{6,})["']/gi;
  let cfgMatch: RegExpExecArray | null;
  while ((cfgMatch = jsConfigRegex.exec(decodedHtml)) !== null) {
    pushCandidate(cfgMatch[1]);
  }

  // E. Embedded video/audio player <iframe> tags
  const iframeRegex = /<iframe\b[^>]*?\b(?:src|data-src)=["']([^"']+)["'][^>]*>/gi;
  let iframeMatch: RegExpExecArray | null;
  while ((iframeMatch = iframeRegex.exec(rawHtml)) !== null) {
    const src = decodeHtmlAndJsEscapes(iframeMatch[1].trim());
    if (
      src &&
      /(youtube\.com|youtube-nocookie\.com|youtu\.be|player\.vimeo\.com|vimeo\.com|dailymotion\.com|streamable\.com|loom\.com|wistia\.(?:net|com)|twitch\.tv|soundcloud\.com|mediadelivery\.net|iframe\.mediadelivery\.net|cloudflarestream\.com|videodelivery\.net|mux\.com|jwplayer\.com|brightcove\.net|sproutvideo\.com|vidyard\.com|vdocipher|rumble\.com|odysee\.com|bitchute\.com|ok\.ru|vk\.com\/video_ext|embed|player|video)/i.test(
        src,
      )
    ) {
      pushCandidate(src, "embed");
    }
  }

  // F. Absolute, protocol-relative, and root-relative .m3u8 / .mpd / .mp4 / .webm / .mp3 / .m4a URLs in HTML & JS state
  const absoluteStreamRegex =
    /(?:https?:)?\/\/[^\s"'<>\\`()]+?\.(?:m3u8|mpd|mp4|webm|m4v|mov|mkv|mp3|m4a|aac|ogg|opus|wav|flac)(?:\?[^\s"'<>\\`()]*)?/gi;
  let absMatch: RegExpExecArray | null;
  while ((absMatch = absoluteStreamRegex.exec(decodedHtml)) !== null) {
    pushCandidate(absMatch[0]);
  }

  const relativeStreamRegex =
    /["'](\/[a-zA-Z0-9_./%-]+?\.(?:m3u8|mpd|mp4|webm|m4v|mov|mp3|m4a|ogg|opus|wav)(?:\?[^"'\s<>\\]*)?)["']/gi;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relativeStreamRegex.exec(decodedHtml)) !== null) {
    pushCandidate(relMatch[1]);
  }

  // G. Known streaming CDN URLs that don't always end in .m3u8 (e.g. Mux, Cloudflare Stream, Vimeo player)
  const cdnPlayerRegex =
    /https?:\/\/(?:stream\.mux\.com\/[a-zA-Z0-9]+|customer-[a-z0-9]+\.cloudflarestream\.com\/[a-zA-Z0-9]+\/manifest\/video\.m3u8|videodelivery\.net\/[a-zA-Z0-9]+\/manifest\/video\.m3u8|player\.vimeo\.com\/video\/\d+[^\s"'<>\\]*)/gi;
  let cdnMatch: RegExpExecArray | null;
  while ((cdnMatch = cdnPlayerRegex.exec(decodedHtml)) !== null) {
    pushCandidate(cdnMatch[0], "embed");
  }

  // H. oEmbed fallback if no candidates found yet
  if (candidates.length === 0) {
    const oembedSrc = await tryDiscoverFromOembed(rawHtml, finalUrl, signal);
    if (oembedSrc) {
      pushCandidate(oembedSrc, "embed");
    }
  }

  // Validate candidates through full SSRF + DNS check
  const seen = new Set<string>();
  const validItems: Array<{
    mediaUrl: string;
    kind: "direct" | "embed";
    isAudioOnly: boolean;
  }> = [];

  for (const item of candidates) {
    let resolved: string;
    try {
      const normalizedRaw = item.raw.startsWith("//")
        ? `${new URL(finalUrl).protocol}${item.raw}`
        : item.raw;
      resolved = new URL(normalizedRaw, finalUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(resolved) || resolved === finalUrl) continue;
    seen.add(resolved);

    const validation = await validateUrl(resolved);
    if (!validation.valid || !validation.normalizedUrl) {
      continue;
    }

    validItems.push({
      mediaUrl: validation.normalizedUrl,
      kind: item.kind,
      isAudioOnly: Boolean(item.audioOnly),
    });

    // Cap validated streams per page at 50 for fast response
    if (validItems.length >= 50) break;
  }

  if (validItems.length === 0) {
    return null;
  }

  const primary = validItems[0];
  return {
    kind: primary.kind,
    mediaUrl: primary.mediaUrl,
    refererUrl: finalUrl,
    isAudioOnly: primary.isAudioOnly,
    title: pageTitle,
    thumbnail,
    site: siteName,
    approxSizeBytes: null,
    additionalStreams:
      validItems.length > 1
        ? validItems.map((v, i) => ({
            mediaUrl: v.mediaUrl,
            title: `${pageTitle} (${i + 1})`,
            isAudioOnly: v.isAudioOnly,
          }))
        : undefined,
  };
}
