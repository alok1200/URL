import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createZipFromFiles } from "@/lib/zip";

describe("createZipFromFiles", () => {
  it("bundles multiple files into a valid ZIP archive", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zip-test-"));
    try {
      const f1 = path.join(dir, "one.mp3");
      const f2 = path.join(dir, "two.mp4");
      const outZip = path.join(dir, "bundle.zip");

      await fs.writeFile(f1, Buffer.from("first fake media payload"));
      await fs.writeFile(f2, Buffer.from("second fake media payload 12345"));

      const size = await createZipFromFiles(
        [
          { diskPath: f1, archiveName: "01 - Track One.mp3" },
          { diskPath: f2, archiveName: "02 - Video Two.mp4" },
        ],
        outZip,
      );

      const zipBytes = await fs.readFile(outZip);
      expect(size).toBe(zipBytes.length);
      // Local file header magic PK\x03\x04
      expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50);
      // End of central directory magic PK\x05\x06 at the end (last 22 bytes)
      expect(zipBytes.readUInt32LE(zipBytes.length - 22)).toBe(0x06054b50);
      expect(zipBytes.toString("utf8")).toContain("01 - Track One.mp3");
      expect(zipBytes.toString("utf8")).toContain("02 - Video Two.mp4");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
