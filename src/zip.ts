import * as fs from 'fs';
import * as path from 'path';
import { inflateRawSync } from 'zlib';

/** 极简 zip 解压：只支持 stored / deflate，够解站点的样例压缩包。返回写出的文件名。 */
export function unzipTo(buffer: Buffer, destDir: string): string[] {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) {
    return [];
  }
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const written: string[] = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      break;
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || localOffset + 30 > buffer.length) {
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    try {
      data = method === 8 ? inflateRawSync(raw) : raw;
    } catch {
      continue;
    }
    fs.mkdirSync(destDir, { recursive: true });
    const target = path.join(destDir, path.basename(name));
    fs.writeFileSync(target, data);
    written.push(path.basename(name));
  }
  return written;
}
