export function isYouTubeMediaUrl(raw: string): boolean {
  const candidate = raw.trim().match(/https?:\/\/[^\s"'<>]+/i)?.[0] ?? raw.trim();
  if (!candidate) return false;

  try {
    const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return false;

    if (url.hostname === "youtu.be") return /^\/[\w-]{11}\/?$/.test(url.pathname);
    if (!["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname)) {
      return false;
    }

    return (
      (url.pathname === "/watch" && /^[\w-]{11}$/.test(url.searchParams.get("v") ?? "")) ||
      (url.pathname === "/playlist" && /^[\w-]+$/.test(url.searchParams.get("list") ?? "")) ||
      /^\/(?:shorts|live|embed)\/[\w-]{11}\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}
