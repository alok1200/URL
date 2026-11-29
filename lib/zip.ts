import fs from "node:fs";
import fsp from "node:fs/promises";
import { once } from "node:events";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, chunk: Buffer): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipInputFile {
  diskPath: string;
  archiveName: string;
}

interface CentralEntry {
  nameBytes: Buffer;
  crc32: number;
  size: bigint;
  localHeaderOffset: bigint;
}

const UINT32_MAX = 0xffffffffn;
const UINT16_MAX = 0xffff;

async function writeBuffer(stream: fs.WriteStream, buf: Buffer): Promise<void> {
  if (!stream.write(buf)) {
    await once(stream, "drain");
  }
}

/**
 * Streams a list of media files into a standards-compliant ZIP (Store / method 0,
 * UTF-8 filenames, automatic ZIP64 support for >4 GB playlists) with minimal RAM usage.
 */
export async function createZipFromFiles(
  files: ZipInputFile[],
  outputZipPath: string,
): Promise<number> {
  const out = fs.createWriteStream(outputZipPath);
  const centralEntries: CentralEntry[] = [];
  let offset = 0n;

  try {
    for (const file of files) {
      const stat = await fsp.stat(file.diskPath);
      const fileSize = BigInt(stat.size);
      const nameBytes = Buffer.from(file.archiveName.replace(/\\/g, "/"), "utf8");
      const localHeaderOffset = offset;

      // First pass CRC32 stream calculation (fast sequential read, ~64KB chunks)
      let crc = 0;
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(file.diskPath);
        rs.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          crc = updateCrc32(crc, buf);
        });
        rs.on("end", () => resolve());
        rs.on("error", reject);
      });

      const useZip64Local = fileSize >= UINT32_MAX;
      const localExtra = useZip64Local ? Buffer.alloc(20) : Buffer.alloc(0);
      if (useZip64Local) {
        localExtra.writeUInt16LE(0x0001, 0); // ZIP64 extra field tag
        localExtra.writeUInt16LE(16, 2); // data size (uncompressed + compressed)
        localExtra.writeBigUInt64LE(fileSize, 4);
        localExtra.writeBigUInt64LE(fileSize, 12);
      }

      // Local File Header (30 bytes + filename + optional ZIP64 extra)
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // signature
      localHeader.writeUInt16LE(useZip64Local ? 45 : 20, 4); // version needed (4.5 for ZIP64, 2.0 otherwise)
      localHeader.writeUInt16LE(0x0800, 6); // bit 11: UTF-8 filename
      localHeader.writeUInt16LE(0, 8); // compression method: 0 (Store)
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0x0021, 12); // mod date (1980-01-01)
      localHeader.writeUInt32LE(crc >>> 0, 14); // CRC-32
      localHeader.writeUInt32LE(
        useZip64Local ? 0xffffffff : Number(fileSize),
        18,
      ); // compressed size
      localHeader.writeUInt32LE(
        useZip64Local ? 0xffffffff : Number(fileSize),
        22,
      ); // uncompressed size
      localHeader.writeUInt16LE(nameBytes.length, 26);
      localHeader.writeUInt16LE(localExtra.length, 28);

      await writeBuffer(out, localHeader);
      await writeBuffer(out, nameBytes);
      if (localExtra.length > 0) {
        await writeBuffer(out, localExtra);
      }
      offset += BigInt(localHeader.length + nameBytes.length + localExtra.length);

      // Stream file contents directly to output zip
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(file.diskPath);
        rs.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          if (!out.write(buf)) {
            rs.pause();
            out.once("drain", () => rs.resume());
          }
        });
        rs.on("end", () => resolve());
        rs.on("error", reject);
      });
      offset += fileSize;

      centralEntries.push({
        nameBytes,
        crc32: crc >>> 0,
        size: fileSize,
        localHeaderOffset,
      });
    }

    const centralDirOffset = offset;
    let centralDirSize = 0n;

    for (const entry of centralEntries) {
      const needsZip64Size = entry.size >= UINT32_MAX;
      const needsZip64Offset = entry.localHeaderOffset >= UINT32_MAX;
      const needsZip64 = needsZip64Size || needsZip64Offset;

      let extraDataLen = 0;
      if (needsZip64Size) extraDataLen += 16;
      if (needsZip64Offset) extraDataLen += 8;

      const centralExtra = needsZip64 ? Buffer.alloc(4 + extraDataLen) : Buffer.alloc(0);
      if (needsZip64) {
        centralExtra.writeUInt16LE(0x0001, 0);
        centralExtra.writeUInt16LE(extraDataLen, 2);
        let pos = 4;
        if (needsZip64Size) {
          centralExtra.writeBigUInt64LE(entry.size, pos);
          centralExtra.writeBigUInt64LE(entry.size, pos + 8);
          pos += 16;
        }
        if (needsZip64Offset) {
          centralExtra.writeBigUInt64LE(entry.localHeaderOffset, pos);
        }
      }

      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // signature
      cdHeader.writeUInt16LE(45, 4); // version made by
      cdHeader.writeUInt16LE(needsZip64 ? 45 : 20, 6); // version needed
      cdHeader.writeUInt16LE(0x0800, 8); // UTF-8
      cdHeader.writeUInt16LE(0, 10); // Store
      cdHeader.writeUInt16LE(0, 12);
      cdHeader.writeUInt16LE(0x0021, 14);
      cdHeader.writeUInt32LE(entry.crc32, 16);
      cdHeader.writeUInt32LE(needsZip64Size ? 0xffffffff : Number(entry.size), 20);
      cdHeader.writeUInt32LE(needsZip64Size ? 0xffffffff : Number(entry.size), 24);
      cdHeader.writeUInt16LE(entry.nameBytes.length, 28);
      cdHeader.writeUInt16LE(centralExtra.length, 30);
      cdHeader.writeUInt16LE(0, 32); // comment len
      cdHeader.writeUInt16LE(0, 34); // disk number
      cdHeader.writeUInt16LE(0, 36); // internal attrs
      cdHeader.writeUInt32LE(0, 38); // external attrs
      cdHeader.writeUInt32LE(
        needsZip64Offset ? 0xffffffff : Number(entry.localHeaderOffset),
        42,
      );

      await writeBuffer(out, cdHeader);
      await writeBuffer(out, entry.nameBytes);
      if (centralExtra.length > 0) {
        await writeBuffer(out, centralExtra);
      }

      const entryLen = BigInt(cdHeader.length + entry.nameBytes.length + centralExtra.length);
      centralDirSize += entryLen;
      offset += entryLen;
    }

    const totalEntries = centralEntries.length;
    const needsZip64Eocd =
      totalEntries >= UINT16_MAX ||
      centralDirSize >= UINT32_MAX ||
      centralDirOffset >= UINT32_MAX;

    if (needsZip64Eocd) {
      const zip64EocdOffset = offset;
      const zip64Eocd = Buffer.alloc(56);
      zip64Eocd.writeUInt32LE(0x06064b50, 0);
      zip64Eocd.writeBigUInt64LE(44n, 4);
      zip64Eocd.writeUInt16LE(45, 12);
      zip64Eocd.writeUInt16LE(45, 14);
      zip64Eocd.writeUInt32LE(0, 16);
      zip64Eocd.writeUInt32LE(0, 20);
      zip64Eocd.writeBigUInt64LE(BigInt(totalEntries), 24);
      zip64Eocd.writeBigUInt64LE(BigInt(totalEntries), 32);
      zip64Eocd.writeBigUInt64LE(centralDirSize, 40);
      zip64Eocd.writeBigUInt64LE(centralDirOffset, 48);

      const zip64Locator = Buffer.alloc(20);
      zip64Locator.writeUInt32LE(0x07064b50, 0);
      zip64Locator.writeUInt32LE(0, 4);
      zip64Locator.writeBigUInt64LE(zip64EocdOffset, 8);
      zip64Locator.writeUInt32LE(1, 16);

      await writeBuffer(out, zip64Eocd);
      await writeBuffer(out, zip64Locator);
      offset += 76n;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(
      totalEntries >= UINT16_MAX ? UINT16_MAX : totalEntries,
      8,
    );
    eocd.writeUInt16LE(
      totalEntries >= UINT16_MAX ? UINT16_MAX : totalEntries,
      10,
    );
    eocd.writeUInt32LE(
      centralDirSize >= UINT32_MAX ? 0xffffffff : Number(centralDirSize),
      12,
    );
    eocd.writeUInt32LE(
      centralDirOffset >= UINT32_MAX ? 0xffffffff : Number(centralDirOffset),
      16,
    );
    eocd.writeUInt16LE(0, 20);

    await writeBuffer(out, eocd);
    offset += 22n;

    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });

    return Number(offset);
  } catch (err) {
    out.destroy();
    throw err;
  }
}
