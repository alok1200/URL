import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, HEAD, POST } from "@/app/api/download/route";
import { GET as getProgress } from "@/app/api/progress/route";
import { getJobManager } from "@/lib/job-manager";
import { downloadMedia } from "@/lib/ytdlp";

vi.mock("@/lib/ytdlp", () => ({ downloadMedia: vi.fn() }));

const base = "http://localhost/api/download";
const mediaUrl = "https://1.1.1.1/example.mp4";
const media = "sample media";
let tempDir: string;

beforeAll(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "linkdrop-test-"));
  vi.stubEnv("TEMP_DIR", tempDir);
  vi.mocked(downloadMedia).mockImplementation(async (params) => {
    const filePath = path.join(params.tempDir, "media.mp4");
    await fs.writeFile(filePath, media);
    getJobManager().update(params.jobId, { stage: "ready", percent: 100 });
    return { filePath, size: media.length, title: "Sample", extension: "mp4", contentType: "video/mp4" };
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

function prepare(payload: unknown) {
  return POST(new Request(base, { method: "POST", body: JSON.stringify(payload) }));
}

describe("download routes", () => {
  it("rejects a null body and malformed qualities before starting a job", async () => {
    expect((await prepare(null)).status).toBe(400);
    expect((await prepare({ url: mediaUrl, height: "720p" })).status).toBe(400);
    expect((await prepare({ url: mediaUrl, playlist: true, playlistItems: ["wrong"] })).status).toBe(400);
  });

  it("serves prepared files with HEAD and byte ranges and replays terminal progress", async () => {
    const id = "range-test";
    const preparing = await prepare({ id, url: mediaUrl });
    expect(preparing.status).toBe(200);
    const { downloadUrl } = await preparing.json();
    const url = new URL(downloadUrl, base);

    const head = await HEAD(new Request(url, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(media.length));
    expect(await head.text()).toBe("");

    const partial = await GET(new Request(url, { headers: { Range: "bytes=-5" } }));
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("media");

    const clamped = await GET(new Request(url, { headers: { Range: "bytes=7-100" } }));
    expect(clamped.status).toBe(206);
    expect(await clamped.text()).toBe("media");

    const invalid = await GET(new Request(url, { headers: { Range: "bytes=999-" } }));
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe(`bytes */${media.length}`);

    expect(await (await GET(new Request(url))).text()).toBe(media);
    expect((await prepare({ id, url: mediaUrl })).status).toBe(409);

    const progress = await getProgress(new Request(`http://localhost/api/progress?id=${id}`));
    expect(await progress.text()).toContain('"stage":"ready"');
  });
});
