import { createReadStream, createWriteStream } from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createDeflateRaw, createInflateRaw } from "node:zlib";
import { Transform } from "node:stream";
import { badRequest } from "./errors.js";

/**
 * zip 생성/해제 자체 구현 (zlib 내장 deflate/inflate만 사용, 외부 의존성 없음).
 * - 생성: 스트리밍(data descriptor)이라 큰 폴더도 메모리에 올리지 않는다.
 * - 해제: 중앙 디렉터리 파싱 후 항목별 스트리밍 추출, CRC 검증.
 * zip slip/압축폭탄 방어는 호출자(routes-files)가 항목 목록 단계에서 수행하고,
 * 여기서는 전개 바이트 상한을 스트림 카운터로 강제한다.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Buffer): number {
  let current = crc ^ 0xffffffff;
  for (const byte of chunk) {
    current = (CRC_TABLE[(current ^ byte) & 0xff] ?? 0) ^ (current >>> 8);
  }
  return (current ^ 0xffffffff) >>> 0;
}

export function crc32(buffer: Buffer): number {
  return crc32Update(0, buffer);
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosDate =
    ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { time: dosTime, date: dosDate };
}

export interface ZipWriteEntry {
  /** 아카이브 안 경로 (슬래시 구분, 선행 슬래시 없음) */
  arcName: string;
  type: "file" | "dir" | "link";
  /** unix 권한 비트 (예: 0o644). 링크는 0o777. */
  mode: number;
  mtime: Date;
  /** file/link일 때 원본 스트림을 여는 함수. link는 대상 경로 문자열 스트림. */
  openStream?: () => Readable;
}

interface CentralRecord {
  arcName: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  externalAttrs: number;
  dosTime: number;
  dosDate: number;
}

const FLAG_UTF8_AND_DESCRIPTOR = 0x0808;

export class ZipWriter {
  private readonly out: Writable;
  private offset = 0;
  private readonly records: CentralRecord[] = [];

  constructor(out: Writable) {
    this.out = out;
  }

  private async write(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    if (!this.out.write(chunk)) {
      await new Promise<void>((resolve) => this.out.once("drain", resolve));
    }
  }

  async add(entry: ZipWriteEntry): Promise<void> {
    const name = entry.type === "dir" && !entry.arcName.endsWith("/")
      ? `${entry.arcName}/`
      : entry.arcName;
    const nameBytes = Buffer.from(name, "utf8");
    const { time, date } = dosDateTime(entry.mtime);
    const method = entry.type === "dir" ? 0 : 8;
    const typeBits = entry.type === "dir" ? 0o040000 : entry.type === "link" ? 0o120000 : 0o100000;
    const externalAttrs = ((typeBits | (entry.mode & 0o7777)) << 16) >>> 0;
    const localOffset = this.offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(FLAG_UTF8_AND_DESCRIPTOR, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(0, 14); // crc (descriptor에 기록)
    header.writeUInt32LE(0, 18); // compressed size
    header.writeUInt32LE(0, 22); // size
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28); // extra length
    await this.write(header);
    await this.write(nameBytes);

    let crc = 0;
    let size = 0;
    let compressedSize = 0;
    if (entry.type !== "dir" && entry.openStream) {
      const source = entry.openStream();
      const counter = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          crc = crc32Update(crc, chunk);
          size += chunk.length;
          callback(null, chunk);
        },
      });
      const deflate = createDeflateRaw({ level: 6 });
      const sink = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          compressedSize += chunk.length;
          this.write(chunk).then(
            () => callback(),
            (err: Error) => callback(err),
          );
        },
      });
      await pipeline(source, counter, deflate, sink);
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.write(descriptor);

    this.records.push({
      arcName: name,
      method,
      crc: crc >>> 0,
      compressedSize,
      size,
      localOffset,
      externalAttrs,
      dosTime: time,
      dosDate: date,
    });
  }

  async finish(): Promise<void> {
    const centralStart = this.offset;
    for (const record of this.records) {
      const nameBytes = Buffer.from(record.arcName, "utf8");
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE((3 << 8) | 20, 4); // version made by: unix
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(FLAG_UTF8_AND_DESCRIPTOR, 8);
      header.writeUInt16LE(record.method, 10);
      header.writeUInt16LE(record.dosTime, 12);
      header.writeUInt16LE(record.dosDate, 14);
      header.writeUInt32LE(record.crc, 16);
      header.writeUInt32LE(record.compressedSize, 20);
      header.writeUInt32LE(record.size, 24);
      header.writeUInt16LE(nameBytes.length, 28);
      header.writeUInt16LE(0, 30); // extra
      header.writeUInt16LE(0, 32); // comment
      header.writeUInt16LE(0, 34); // disk number
      header.writeUInt16LE(0, 36); // internal attrs
      header.writeUInt32LE(record.externalAttrs, 38);
      header.writeUInt32LE(record.localOffset, 42);
      await this.write(header);
      await this.write(nameBytes);
    }
    const centralSize = this.offset - centralStart;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(Math.min(this.records.length, 0xffff), 8);
    end.writeUInt16LE(Math.min(this.records.length, 0xffff), 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralStart, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);
  }
}

export interface ZipEntryInfo {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  externalAttrs: number;
  isDirectory: boolean;
  isSymlink: boolean;
  mode: number;
}

/** 중앙 디렉터리를 파싱한다. ZIP64/암호화 항목은 거부한다. */
export async function readZipEntries(zipPath: string, fileSize: number): Promise<ZipEntryInfo[]> {
  const handle = await open(zipPath, "r");
  try {
    const tailLength = Math.min(fileSize, 22 + 65536);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, fileSize - tailLength);
    let eocdOffset = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) throw badRequest("zip 파일 형식이 올바르지 않습니다.");
    const totalEntries = tail.readUInt16LE(eocdOffset + 10);
    const centralSize = tail.readUInt32LE(eocdOffset + 12);
    const centralOffset = tail.readUInt32LE(eocdOffset + 16);
    if (centralOffset === 0xffffffff || centralSize === 0xffffffff || totalEntries === 0xffff) {
      throw badRequest("ZIP64 형식은 지원하지 않습니다.");
    }
    if (centralOffset + centralSize > fileSize) {
      throw badRequest("zip 파일이 손상되었습니다.");
    }
    const central = Buffer.alloc(centralSize);
    await handle.read(central, 0, centralSize, centralOffset);

    const entries: ZipEntryInfo[] = [];
    let cursor = 0;
    while (cursor + 46 <= central.length) {
      if (central.readUInt32LE(cursor) !== 0x02014b50) {
        throw badRequest("zip 중앙 디렉터리가 손상되었습니다.");
      }
      const flags = central.readUInt16LE(cursor + 8);
      const method = central.readUInt16LE(cursor + 10);
      const crc = central.readUInt32LE(cursor + 16);
      const compressedSize = central.readUInt32LE(cursor + 20);
      const size = central.readUInt32LE(cursor + 24);
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      const externalAttrs = central.readUInt32LE(cursor + 38);
      const localOffset = central.readUInt32LE(cursor + 42);
      if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
        throw badRequest("ZIP64 형식은 지원하지 않습니다.");
      }
      const name = central
        .subarray(cursor + 46, cursor + 46 + nameLength)
        .toString("utf8");
      const unixMode = (externalAttrs >>> 16) & 0xffff;
      entries.push({
        name,
        method,
        flags,
        crc,
        compressedSize,
        size,
        localOffset,
        externalAttrs,
        isDirectory: name.endsWith("/") || (unixMode & 0o170000) === 0o040000,
        isSymlink: (unixMode & 0o170000) === 0o120000,
        mode: unixMode & 0o7777,
      });
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

/**
 * 항목 하나를 파일로 추출한다. 전개 바이트가 상한을 넘으면 중단하고 부분 파일을 지운다.
 * 반환값은 실제 전개 바이트 수다. CRC가 다르면 실패한다.
 */
export async function extractZipEntryToFile(
  zipPath: string,
  entry: ZipEntryInfo,
  destPath: string,
  maxBytes: number,
): Promise<number> {
  if (entry.flags & 0x1) throw badRequest("암호화된 zip 항목은 해제할 수 없습니다.");
  if (entry.method !== 0 && entry.method !== 8) {
    throw badRequest(`지원하지 않는 zip 압축 방식입니다: ${entry.method}`);
  }
  const handle = await open(zipPath, "r");
  let dataStart: number;
  try {
    const local = Buffer.alloc(30);
    await handle.read(local, 0, 30, entry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) {
      throw badRequest("zip 항목 헤더가 손상되었습니다.");
    }
    const nameLength = local.readUInt16LE(26);
    const extraLength = local.readUInt16LE(28);
    dataStart = entry.localOffset + 30 + nameLength + extraLength;
  } finally {
    await handle.close();
  }

  let written = 0;
  let crc = 0;
  const counter = new Transform({
    transform: (chunk: Buffer, _encoding, callback) => {
      written += chunk.length;
      if (written > maxBytes) {
        callback(badRequest("zip 전개 크기가 상한을 초과했습니다(압축폭탄 의심)."));
        return;
      }
      crc = crc32Update(crc, chunk);
      callback(null, chunk);
    },
  });
  const source = createReadStream(zipPath, {
    start: dataStart,
    end: dataStart + entry.compressedSize - 1,
  });
  try {
    if (entry.compressedSize === 0) {
      await writeFile(destPath, Buffer.alloc(0), { flag: "wx" });
    } else if (entry.method === 8) {
      await pipeline(source, createInflateRaw(), counter, createWriteStream(destPath, { flags: "wx" }));
    } else {
      await pipeline(source, counter, createWriteStream(destPath, { flags: "wx" }));
    }
  } catch (err) {
    await rm(destPath, { force: true }).catch(() => undefined);
    throw err;
  }
  if ((crc >>> 0) !== entry.crc) {
    await rm(destPath, { force: true }).catch(() => undefined);
    throw badRequest("zip 항목 CRC가 일치하지 않습니다(파일 손상).");
  }
  return written;
}

/** 심볼릭 링크 항목의 대상 경로 문자열을 읽는다(상한 4KiB). */
export async function readZipEntryText(
  zipPath: string,
  entry: ZipEntryInfo,
): Promise<string> {
  const tmpChunks: Buffer[] = [];
  const collector = new Transform({
    transform: (chunk: Buffer, _encoding, callback) => {
      tmpChunks.push(chunk);
      callback();
    },
  });
  // 파일로 쓰지 않고 메모리로만 읽는다. extract와 같은 헤더 해석을 재사용하기 위해
  // 임시 경로 대신 직접 스트림을 구성한다.
  const handle = await open(zipPath, "r");
  let dataStart: number;
  try {
    const local = Buffer.alloc(30);
    await handle.read(local, 0, 30, entry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) {
      throw badRequest("zip 항목 헤더가 손상되었습니다.");
    }
    dataStart = entry.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  } finally {
    await handle.close();
  }
  if (entry.compressedSize > 0) {
    const source = createReadStream(zipPath, {
      start: dataStart,
      end: dataStart + entry.compressedSize - 1,
    });
    if (entry.method === 8) await pipeline(source, createInflateRaw(), collector);
    else if (entry.method === 0) await pipeline(source, collector);
    else throw badRequest(`지원하지 않는 zip 압축 방식입니다: ${entry.method}`);
  }
  const text = Buffer.concat(tmpChunks).toString("utf8");
  if (text.length > 4096) throw badRequest("zip 심볼릭 링크 대상이 너무 깁니다.");
  return text;
}
