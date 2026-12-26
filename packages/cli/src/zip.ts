// Reads single files out of a zip (.ipa, .apk, .aab) without unpacking it: builds weigh hundreds
// of megabytes and only a few small files matter here.

import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

const inflate = promisify(inflateRaw);

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
/** No bundle comes close; a forged size must not exhaust memory. */
const MAX_FILE = 256 * 1024 * 1024;

export interface ZipFile {
  names: string[];
  read(name: string): Promise<Buffer>;
  close(): Promise<void>;
}

export async function openZip(path: string): Promise<ZipFile> {
  const file = await open(path, "r");
  const read = async (position: number, length: number) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    if (bytesRead !== length) throw new Error(`${path} is truncated.`);
    return buffer;
  };
  try {
    const { size } = await file.stat();
    // The end record closes the file, followed by a comment of at most 64 KB.
    const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== END) end--;
    if (end < 0) throw new Error(`${path} is not a zip file.`);
    const length = tail.readUInt32LE(end + 12);
    const start = tail.readUInt32LE(end + 16);
    if (start === 0xffffffff || start + length > size) throw new Error(`${path}: unsupported zip (zip64 or damaged).`);
    const directory = await read(start, length);

    const entries = new Map<string, { method: number; packed: number; size: number; offset: number }>();
    for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === ENTRY; ) {
      const nameLength = directory.readUInt16LE(at + 28);
      entries.set(directory.toString("utf8", at + 46, at + 46 + nameLength), {
        method: directory.readUInt16LE(at + 10),
        packed: directory.readUInt32LE(at + 20),
        size: directory.readUInt32LE(at + 24),
        offset: directory.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    }
    return {
      names: [...entries.keys()],
      async read(name) {
        const entry = entries.get(name);
        if (!entry) throw new Error(`${name} is not in ${path}.`);
        if (entry.size > MAX_FILE || entry.packed > MAX_FILE) throw new Error(`${name} is too large.`);
        const header = await read(entry.offset, 30);
        if (header.readUInt32LE(0) !== LOCAL) throw new Error(`${path} is damaged.`);
        const data = await read(entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), entry.packed);
        if (entry.method === 0) return data;
        if (entry.method !== 8) throw new Error(`${name}: unsupported compression.`);
        return inflate(data, { maxOutputLength: MAX_FILE });
      },
      close: () => file.close(),
    };
  } catch (error) {
    await file.close();
    throw error;
  }
}
