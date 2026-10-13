/**
 * image-probe.js — dependency-free binary tools for the PageSpeed image filters
 * we can honor without transcoding codecs at the edge:
 *
 *   · insert_image_dimensions  → parse width/height from image headers
 *     (JPEG SOFn / PNG IHDR / GIF logical screen / WebP VP8*)
 *   · strip_image_meta_data + strip_image_color_profile → byte-safe removal of
 *     EXIF/XMP/ICC/comment segments (JPEG APPn/COM) and text/ICC/EXIF chunks
 *     (PNG tEXt/zTXt/iTXt/iCCP/tIME/eXIf). Never re-encodes — pixels are
 *     untouched, so the result is lossless and cache-stable.
 *
 * Transcoding filters (recompress_*, convert_*, resize_*, sprite_images,
 * responsive_images) need real codecs and are deliberately not implemented.
 */

// ---------------------------------------------------------------- JPEG scan

// C0–CF are SOF markers (define frame) except C4 (DHT), C8 (JPG xtn), CC (DAC).
const isSof = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
// Length-less standalone markers that do not carry a 2-byte segment length.
// APP0 → keep (JFIF); APP1–APP3/.../APPE stripped (EXIF / XMP / ICC / IPTC); COM dropped.
const JPEG_STRIP = new Set([
  0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed,
  0xee, 0xef, 0xfe,
]);

function findJpegFrame(buf) {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  const n = buf.byteLength;
  while (pos + 3 < n) {
    if (buf[pos] !== 0xff) { pos += 1; continue; }
    const marker = buf[pos + 1];
    if (isSof(marker)) {
      if (pos + 8 >= n) return null;
      return {
        width: (buf[pos + 7] << 8) | buf[pos + 8],
        height: (buf[pos + 5] << 8) | buf[pos + 6],
      };
    }
    if (marker === 0xda) break; // start of scan — no more frame headers
    if (marker === 0xd9 || marker === 0x01) { pos += 2; continue; }
    pos += 2 + ((buf[pos + 2] << 8) | buf[pos + 3]);
  }
  return null;
}

/** Remove EXIF/XMP/ICC/IPTC/COM JPEG segments. Returns new bytes or null. */
function stripJpegMetadata(buf) {
  const n = buf.byteLength;
  if (n < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const parts = [buf.subarray(0, 2)];
  let pos = 2;
  let dropped = 0;
  let inScan = false;
  while (pos + 3 < n) {
    if (buf[pos] !== 0xff) {
      // Entropy-coded data (past SOS): copy verbatim to the end.
      parts.push(buf.subarray(pos));
      pos = n;
      break;
    }
    const marker = buf[pos + 1];
    const start = pos;
    if (marker === 0xda) { inScan = true; pos += 2; continue; }
    if (inScan) { parts.push(buf.subarray(start)); pos = n; break; }
    if (marker === 0xd9) { parts.push(buf.subarray(start)); pos = n; break; }
    if (marker === 0x01 || marker === 0xd8) { pos += 2; continue; }
    const segLen = (buf[pos + 2] << 8) | buf[pos + 3];
    if (segLen < 2 || pos + 2 + segLen > n) break;
    if (JPEG_STRIP.has(marker)) { dropped += 1; pos += 2 + segLen; continue; }
    parts.push(buf.subarray(start, pos + 2 + segLen));
    pos += 2 + segLen;
  }
  if (pos < n) parts.push(buf.subarray(pos));
  if (!dropped) return null;
  const out = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

// ------------------------------------------------------------------ PNG scan

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_STRIP = new Set(['tEXt', 'zTXt', 'iTXt', 'tIME', 'iCCP', 'eXIf']);
const u32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];

function isPng(buf) {
  if (buf.byteLength < 24) return false;
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) return false;
  return true;
}

/** Remove PNG metadata/text chunks. Returns new bytes or null. */
function stripPngMetadata(buf) {
  const n = buf.byteLength;
  if (!isPng(buf)) return null;
  const parts = [buf.subarray(0, 8)];
  let pos = 8;
  let dropped = 0;
  while (pos + 12 <= n) {
    const len = u32(buf, pos);
    if (len < 0 || pos + 12 + len > n) break;
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const end = pos + 12 + len;
    if (PNG_STRIP.has(type)) { dropped += 1; pos = end; continue; }
    parts.push(buf.subarray(pos, end));
    pos = end;
  }
  if (pos < n) parts.push(buf.subarray(pos));
  if (!dropped) return null;
  const out = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}

// ---------------------------------------------------------------- WebP scan
const u16le = (b, o) => b[o] | (b[o + 1] << 8);

function webpDims(buf) {
  // RIFF....WEBP + chunk fourcc
  if (buf.byteLength < 20) return null;
  if (buf[0] !== 0x52 || buf[1] !== 0x49 || buf[8] !== 0x57 || buf[9] !== 0x45) return null;
  const fourcc = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (fourcc === 'VP8X') {
    // canvas width/height are 3-byte LE, each minus 1
    if (buf.byteLength < 30) return null;
    return {
      width: ((buf[24] | (buf[25] << 8) | (buf[26] << 16)) & 0xffffff) + 1,
      height: ((buf[27] | (buf[28] << 8) | (buf[29] << 16)) & 0xffffff) + 1,
    };
  }
  if (fourcc === 'VP8L') {
    if (buf.byteLength < 25 || buf[20] !== 0x2f) return null;
    const v = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24);
    return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8 ') {
    // frame tag (3) + start code 9d 01 2a (3) then u16 width/height
    if (buf.byteLength < 31 || buf[23] !== 0x9d || buf[24] !== 0x01) return null;
    return { width: u16le(buf, 26), height: u16le(buf, 28) };
  }
  return null;
}

// ------------------------------------------------------------ public surface

/** Dimensions { width, height } from image bytes, or null when unknown. */
export function imageDimensions(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.byteLength >= 8 && b[0] === 0x89 && isPng(b)) {
    return { width: u32(b, 16), height: u32(b, 20) };
  }
  if (b.byteLength >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    return findJpegFrame(b);
  }
  if (b.byteLength >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: u16le(b, 6), height: u16le(b, 8) };
  }
  return webpDims(b);
}

/**
 * PageSpeed strip_image_meta_data + strip_image_color_profile: drop EXIF/XMP/
 * ICC profile and comment payloads without touching pixels. Returns:
 *   { stripped: Uint8Array, removed: number } or null when nothing to strip
 *   (or the input is not an image we know how to clean).
 */
export function stripImageMetadata(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.byteLength >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    const out = stripJpegMetadata(b);
    return out ? { stripped: out, removed: b.byteLength - out.byteLength } : null;
  }
  if (isPng(b)) {
    const out = stripPngMetadata(b);
    return out ? { stripped: out, removed: b.byteLength - out.byteLength } : null;
  }
  return null;
}

/** Sniff the image type of a byte prefix ('jpeg' | 'png' | 'gif' | 'webp' | ''). */
export function sniffImageType(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.byteLength >= 3) {
    if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
    if (b[0] === 0x89 && b[1] === 0x50) return 'png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
    if (b[0] === 0x52 && b[1] === 0x49) return 'webp';
    if (b[0] === 0x3c) return 'svg';
  }
  return '';
}