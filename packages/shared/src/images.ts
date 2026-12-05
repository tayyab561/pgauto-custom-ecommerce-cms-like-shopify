/**
 * Image type detection by magic bytes.
 *
 * A file's extension and its Content-Type header are both attacker-controlled;
 * the leading bytes are what the decoder will actually act on. Implemented
 * here rather than adding a dependency: five formats is a short, auditable
 * table, and the popular alternatives are ESM-only, which fights the API's
 * CommonJS build.
 */

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

function startsWith(buffer: Uint8Array, bytes: number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) return false;
  return bytes.every((byte, i) => buffer[offset + i] === byte);
}

function hasAscii(buffer: Uint8Array, text: string, offset: number): boolean {
  const bytes = [...text].map((c) => c.charCodeAt(0));
  return startsWith(buffer, bytes, offset);
}

/**
 * Returns the real MIME type of an image, or null if it is not one we accept.
 */
export function sniffImageMimeType(buffer: Uint8Array): AllowedImageMimeType | null {
  // JPEG: FF D8 FF
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'image/jpeg';

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';

  // GIF: "GIF87a" or "GIF89a"
  if (hasAscii(buffer, 'GIF87a', 0) || hasAscii(buffer, 'GIF89a', 0)) return 'image/gif';

  // RIFF container: "RIFF" ....(size).... "WEBP"
  if (hasAscii(buffer, 'RIFF', 0) && hasAscii(buffer, 'WEBP', 8)) return 'image/webp';

  // ISO-BMFF container: "ftyp" at offset 4, brand at offset 8.
  if (hasAscii(buffer, 'ftyp', 4)) {
    for (const brand of ['avif', 'avis']) {
      if (hasAscii(buffer, brand, 8)) return 'image/avif';
    }
  }

  return null;
}

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_IMAGE_DIMENSION = 12_000; // guards decompression bombs

export interface ImageValidationFailure {
  code: 'too_large' | 'unsupported_type' | 'dimensions_too_large' | 'empty';
  message: string;
}

export function validateUploadBytes(buffer: Uint8Array): ImageValidationFailure | null {
  if (buffer.length === 0) return { code: 'empty', message: 'File is empty' };
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return {
      code: 'too_large',
      message: `File exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`,
    };
  }
  if (sniffImageMimeType(buffer) === null) {
    return {
      code: 'unsupported_type',
      message: `Unsupported image type. Allowed: ${ALLOWED_IMAGE_MIME_TYPES.join(', ')}`,
    };
  }
  return null;
}
