export interface MappedError {
  message: string;
  status: number;
  code: string;
}

export function getUpstreamRefusal(stderr: string): MappedError | undefined {
  const lower = stderr.toLowerCase();
  if (/\bhttp(?: error|\/[\d.]+)? 429\b|\b429 client error\b|too many requests/.test(lower)) {
    return {
      code: "SITE_RATE_LIMITED",
      status: 503,
      message: "The source website is rate-limiting this LinkDrop server. Try again later.",
    };
  }
  if (/not a bot|captcha|ip has been blocked/.test(lower)) {
    return {
      code: "SITE_BLOCKED",
      status: 503,
      message: "The source website is blocking this LinkDrop server. If you host LinkDrop, open it on the computer or home network where it runs.",
    };
  }
  if (/http error 403|403: forbidden|403 client error/.test(lower)) {
    return {
      code: "SITE_REFUSED",
      status: 403,
      message: "The source website refused access to this media. Check that the original link still plays.",
    };
  }
  return undefined;
}

/**
 * Converts raw yt-dlp, ffmpeg, or runtime error output into a safe,
 * human-readable message without leaking file paths or stack traces.
 */
export function mapError(rawError: unknown, operation: "info" | "download" = "download"): MappedError {
  const text =
    rawError instanceof Error
      ? rawError.message
      : typeof rawError === "string"
        ? rawError
        : "";
  const lower = text.toLowerCase();

  if ((rawError instanceof Error && rawError.name === "AbortError") || lower === "download cancelled") {
    return { code: "CANCELLED", status: 499, message: "Download cancelled." };
  }

  // Binary missing
  if (lower.includes("enoent") && (lower.includes("yt-dlp") || lower.includes("spawn yt-dlp"))) {
    return {
      code: "MISSING_YTDLP",
      status: 503,
      message: "The download engine (yt-dlp) is not installed on this server. Check the README for setup instructions.",
    };
  }
  if (lower.includes("ffmpeg") && (lower.includes("not found") || lower.includes("enoent") || lower.includes("please install"))) {
    return {
      code: "MISSING_FFMPEG",
      status: 503,
      message: "FFmpeg is required for video merging and MP3 conversion, but it is not installed on this server.",
    };
  }

  if (/no such option|unrecognized arguments/.test(lower) && lower.includes("--js-runtimes")) {
    return {
      code: "OUTDATED_YTDLP",
      status: 503,
      message: "The server’s yt-dlp version is too old. Update yt-dlp and try again.",
    };
  }

  // DRM-protected content (never circumvent)
  if (
    lower.includes("drm") ||
    lower.includes("widevine") ||
    lower.includes("playready") ||
    lower.includes("fairplay") ||
    lower.includes("this video is drm protected") ||
    lower.includes("protected by drm")
  ) {
    return {
      code: "DRM_PROTECTED",
      status: 422,
      message: "This media is DRM-protected and cannot be downloaded.",
    };
  }

  // Timeout
  if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("etimedout")) {
    return {
      code: "TIMEOUT",
      status: 504,
      message: operation === "info"
        ? "The server took too long to check this link. Try again in a moment."
        : "The download timed out. Try a lower quality for this download or try again later.",
    };
  }

  // File size / duration limits
  if (
    lower.includes("file is larger than max-filesize") ||
    lower.includes("filesize") ||
    lower.includes("file too large") ||
    lower.includes("exceeds the maximum file size")
  ) {
    return {
      code: "FILE_TOO_LARGE",
      status: 413,
      message: "This file exceeds the server's maximum download size limit. Try choosing a lower video quality or Audio (MP3).",
    };
  }
  if (lower.includes("exceeds the maximum allowed duration")) {
    return {
      code: "DURATION_TOO_LONG",
      status: 413,
      message: "This video exceeds the maximum allowed duration for downloads on this server.",
    };
  }

  // Geo-blocked
  if (
    lower.includes("not available in your country") ||
    lower.includes("geo-restricted") ||
    lower.includes("geo restricted") ||
    lower.includes("geoblocked") ||
    lower.includes("geo-blocked") ||
    lower.includes("uploader has not made this video available in your country")
  ) {
    return {
      code: "GEO_BLOCKED",
      status: 403,
      message: "This video is geo-blocked and not available in the server's region.",
    };
  }

  const refusal = getUpstreamRefusal(text);
  if (refusal && refusal.code !== "SITE_REFUSED") return refusal;

  // Login / age-restricted / members-only
  if (
    lower.includes("sign in to confirm your age") ||
    lower.includes("age-restricted") ||
    lower.includes("login required") ||
    lower.includes("log in") ||
    lower.includes("cookies") ||
    lower.includes("members-only") ||
    lower.includes("members only") ||
    lower.includes("join this channel") ||
    lower.includes("authentication") ||
    lower.includes("requires payment") ||
    lower.includes("subscribers only")
  ) {
    return {
      code: "LOGIN_REQUIRED",
      status: 403,
      message:
        "This content requires signing in or age verification (or the site is blocking anonymous cloud requests). Run locally with COOKIES_FROM_BROWSER=chrome (or drop cookies.txt in the project folder), or set COOKIES_BASE64 on Vercel.",
    };
  }

  // Private / removed / unavailable
  if (
    lower.includes("private video") ||
    lower.includes("video unavailable") ||
    lower.includes("this video is unavailable") ||
    lower.includes("has been removed") ||
    lower.includes("deleted") ||
    lower.includes("does not exist") ||
    lower.includes("http error 404") ||
    lower.includes("404 not found") ||
    lower.includes("account associated with this video has been terminated")
  ) {
    return {
      code: "UNAVAILABLE",
      status: 404,
      message: "This video is private, removed, or no longer available.",
    };
  }

  if (refusal) return refusal;

  if (
    /failed to resolve|temporary failure in name resolution|name or service not known|getaddrinfo|enotfound|eai_again|network is unreachable|connection refused|connection reset by peer|certificate verify failed/.test(lower)
  ) {
    return {
      code: "UPSTREAM_CONNECTION_FAILED",
      status: 502,
      message: "The download server could not connect to this website. Try again in a moment.",
    };
  }

  if (
    lower.includes("no supported javascript runtime") ||
    lower.includes("challenge solver script distribution") ||
    lower.includes("js challenge provider") ||
    lower.includes("challenge solving failed")
  ) {
    return {
      code: "YOUTUBE_RUNTIME_ERROR",
      status: 503,
      message: "The server’s YouTube extractor needs an update. Update yt-dlp and check its JavaScript setup.",
    };
  }

  if (/incomplete youtube id|incomplete youtube url|this url does not have a video id/.test(lower)) {
    return {
      code: "INVALID_URL",
      status: 400,
      message: "Paste the full link to a YouTube video or playlist. You can copy it using Share on YouTube.",
    };
  }

  // Unsupported URL / site
  if (
    lower.includes("unsupported url") ||
    lower.includes("no video formats found") ||
    lower.includes("no suitable extractor") ||
    lower.includes("there is no video")
  ) {
    return {
      code: "UNSUPPORTED_SITE",
      status: 400,
      message: "This link is not supported or does not contain downloadable video or audio.",
    };
  }

  // Invalid URL
  if (lower.includes("is not a valid url") || lower.includes("invalid url")) {
    return {
      code: "INVALID_URL",
      status: 400,
      message: "Please enter a valid video or audio link.",
    };
  }

  // Live stream currently active
  if (lower.includes("live event will begin") || lower.includes("is live")) {
    return {
      code: "LIVE_STREAM",
      status: 400,
      message: "Live or upcoming streams cannot be downloaded until they finish.",
    };
  }

  // Generic safe fallback (never leak raw stderr or server paths)
  return {
    code: "DOWNLOAD_ERROR",
    status: 500,
    message: "Unable to process this link right now. Please verify the link is public and try again.",
  };
}
