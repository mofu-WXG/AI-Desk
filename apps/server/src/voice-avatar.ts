import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32, inflateSync } from "node:zlib";
import type { Inflate } from "node:zlib";

const maxAvatarBytes = 256 * 1024;
const maxAvatarDimension = 512;
const maxBase64Length = 4 * Math.ceil(maxAvatarBytes / 3);
export const avatarRequestLimit = maxBase64Length + 128;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const runFile = promisify(execFile);

export interface VoiceAvatar {
  revision: string;
  contentType: "image/png" | "image/webp";
  data: Buffer;
}

function validDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= maxAvatarDimension && height <= maxAvatarDimension;
}

function pngPixels(compressed: Buffer[], width: number, height: number, bitsPerPixel: number, interlaced: boolean): boolean {
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const
    : [[0, 0, 1, 1]] as const;
  const rows = passes.flatMap(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const rowCount = Math.ceil((height - y) / dy);
    return columns > 0 && rowCount > 0 ? [{ rowCount, rowBytes: Math.ceil(columns * bitsPerPixel / 8) + 1 }] : [];
  });
  const expected = rows.reduce((total, row) => total + row.rowCount * row.rowBytes, 0);
  try {
    const input = Buffer.concat(compressed);
    const { buffer, engine } = inflateSync(input, { maxOutputLength: expected, info: true }) as unknown as {
      buffer: Buffer;
      engine: Inflate;
    };
    if (buffer.length !== expected || engine.bytesWritten !== input.length) return false;
    let offset = 0;
    for (const { rowBytes, rowCount } of rows) {
      for (let index = 0; index < rowCount; index++, offset += rowBytes) {
        if (buffer[offset]! > 4) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizePng(data: Buffer): Buffer | undefined {
  if (data.length < 45 || !data.subarray(0, 8).equals(pngSignature)) return;
  const output: Buffer[] = [pngSignature];
  const compressed: Buffer[] = [];
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = 0;
  let channels = 0;
  let interlaced = false;
  let palette = 0;
  let transparency = false;
  let dataEnded = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const start = offset;
    const size = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    offset += 12 + size;
    const piece = data.subarray(start + 8, offset - 4);
    if (offset > data.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)
      || crc32(data.subarray(start + 4, offset - 4)) !== data.readUInt32BE(offset - 4)
      || (start === 8) !== (type === "IHDR")) return;
    if (compressed.length > 0 && type !== "IDAT") dataEnded = true;
    switch (type) {
      case "IHDR": {
        if (size !== 13) return;
        width = piece.readUInt32BE(0);
        height = piece.readUInt32BE(4);
        depth = piece[8]!;
        color = piece[9]!;
        const allowedDepths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
        channels = [1, 0, 3, 1, 2, 0, 4][color] ?? 0;
        if (!validDimensions(width, height) || !channels || !allowedDepths.includes(depth)
          || piece[10] !== 0 || piece[11] !== 0 || piece[12]! > 1) return;
        interlaced = piece[12] === 1;
        break;
      }
      case "PLTE":
        if (palette || transparency || compressed.length || color === 0 || color === 4 || !size || size % 3 !== 0
          || size > 3 * (color === 3 ? 2 ** depth : 256)) return;
        palette = size / 3;
        break;
      case "tRNS":
        if (transparency || compressed.length || !(color === 0 && size === 2 || color === 2 && size === 6
          || color === 3 && size > 0 && size <= palette)) return;
        transparency = true;
        break;
      case "IDAT":
        if (dataEnded || (color === 3 && !palette)) return;
        compressed.push(piece);
        break;
      case "IEND":
        if (size !== 0 || offset !== data.length || !compressed.length
          || !pngPixels(compressed, width, height, depth * channels, interlaced)) return;
        return Buffer.concat([...output, data.subarray(start, offset)]);
      default:
        if (type === "acTL" || type === "fcTL" || type === "fdAT" || /^[A-Z]/.test(type)) return;
        continue;
    }
    output.push(data.subarray(start, offset));
  }
}

function webpFrame(type: string, frame: Buffer): [number, number] | undefined {
  if (type === "VP8L") {
    if (frame.length < 6 || frame[0] !== 0x2f || frame[4]! >>> 5) return;
    const dimensions = frame.readUInt32LE(1);
    return [(dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1];
  }
  if (frame.length < 11 || frame[3] !== 0x9d || frame[4] !== 0x01 || frame[5] !== 0x2a) return;
  const tag = frame.readUIntLE(0, 3);
  if ((tag & 1) || !(tag & 16) || (tag >>> 5) > frame.length - 10) return;
  return [frame.readUInt16LE(6) & 0x3fff, frame.readUInt16LE(8) & 0x3fff];
}

function sanitizeWebp(data: Buffer): Buffer | undefined {
  if (data.length < 26 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP"
    || data.readUInt32LE(4) !== data.length - 8) return;
  const header = Buffer.from(data.subarray(0, 12));
  const output: Buffer[] = [header];
  let canvas: [number, number] | undefined;
  let alphaFlag = false;
  let hasAlpha = false;
  let hasFrame = false;
  for (let offset = 12; offset < data.length;) {
    const start = offset;
    if (offset + 8 > data.length) return;
    const type = data.toString("latin1", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    offset = end + (size % 2);
    if (offset > data.length || (size % 2 && data[end] !== 0)) return;
    const chunk = data.subarray(start + 8, end);
    switch (type) {
      case "VP8X": {
        if (start !== 12 || size !== 10 || (chunk[0]! & 0xc3) || chunk.readUIntBE(1, 3) !== 0) return;
        canvas = [chunk.readUIntLE(4, 3) + 1, chunk.readUIntLE(7, 3) + 1];
        if (!validDimensions(...canvas)) return;
        alphaFlag = Boolean(chunk[0]! & 0x10);
        const stripped = Buffer.from(data.subarray(start, offset));
        stripped[8] = alphaFlag ? 0x10 : 0;
        output.push(stripped);
        continue;
      }
      case "ALPH":
        if (!canvas || hasAlpha || hasFrame || !alphaFlag || size < 2 || (chunk[0]! & 0xc3) > 1) return;
        if ((chunk[0]! & 3) === 0 && size !== 1 + canvas[0] * canvas[1]) return;
        hasAlpha = true;
        break;
      case "VP8 ":
      case "VP8L": {
        const dimensions = webpFrame(type, chunk);
        if (hasFrame || !dimensions || !validDimensions(...dimensions)
          || (canvas && (canvas[0] !== dimensions[0] || canvas[1] !== dimensions[1]))
          || (type === "VP8 " ? alphaFlag !== hasAlpha : hasAlpha)) return;
        hasFrame = true;
        break;
      }
      case "ICCP":
      case "EXIF":
      case "XMP ":
        if (!canvas) return;
        continue;
      default: return;
    }
    output.push(data.subarray(start, offset));
  }
  if (!hasFrame) return;
  const image = Buffer.concat(output);
  image.writeUInt32LE(image.length - 8, 4);
  return image;
}

async function canDecodeWebp(data: Buffer): Promise<boolean> {
  const directory = await mkdtemp(join(tmpdir(), "ai-desk-avatar-"));
  try {
    const input = join(directory, "avatar.webp");
    const output = join(directory, "avatar.png");
    await writeFile(input, data, { mode: 0o600, flag: "wx" });
    // ImageIO verifies the compressed raster after the container and dimensions have been checked.
    await runFile("/usr/bin/sips", ["-s", "format", "png", input, "--out", output], {
      timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 4_096,
    });
    return Boolean(sanitizePng(await readFile(output)));
  } catch {
    return false;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function parseVoiceAvatar(input: unknown): Promise<VoiceAvatar | undefined> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1
    || !("dataUrl" in input) || typeof input.dataUrl !== "string" || input.dataUrl.length > maxBase64Length + 32) return;
  const match = /^data:(image\/(?:png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(input.dataUrl);
  if (!match || match[0] !== input.dataUrl) return;
  const contentType = match[1] as VoiceAvatar["contentType"];
  const encoded = match[2]!;
  const decoded = Buffer.from(encoded, "base64");
  if (!decoded.length || decoded.length > maxAvatarBytes || decoded.toString("base64") !== encoded) return;
  const data = contentType === "image/png" ? sanitizePng(decoded) : sanitizeWebp(decoded);
  if (!data || (contentType === "image/webp" && !await canDecodeWebp(data))) return;
  const revision = createHash("sha256").update(data).digest("hex");
  return { contentType, revision, data };
}
