import { describe, expect, it } from 'vitest';
import { MAX_UPLOAD_BYTES, sniffImageMimeType, validateUploadBytes } from './images';

// Minimal byte headers — enough for the sniffer, which only reads the leading
// magic bytes, never the rest of the file.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87 = Buffer.from('GIF87a\x00\x00');
const GIF89 = Buffer.from('GIF89a\x00\x00');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftyp'), Buffer.from('avif')]);

describe('sniffImageMimeType', () => {
  it('detects each allowed format by its magic bytes', () => {
    expect(sniffImageMimeType(JPEG)).toBe('image/jpeg');
    expect(sniffImageMimeType(PNG)).toBe('image/png');
    expect(sniffImageMimeType(GIF87)).toBe('image/gif');
    expect(sniffImageMimeType(GIF89)).toBe('image/gif');
    expect(sniffImageMimeType(WEBP)).toBe('image/webp');
    expect(sniffImageMimeType(AVIF)).toBe('image/avif');
  });

  it('ignores the file extension and trusts the bytes', () => {
    // A PNG header in a file the client might call "evil.svg" is still a PNG.
    expect(sniffImageMimeType(PNG)).toBe('image/png');
  });

  it('returns null for content that is not an accepted image', () => {
    expect(sniffImageMimeType(Buffer.from('<svg>not allowed</svg>'))).toBeNull();
    expect(sniffImageMimeType(Buffer.from('just some text'))).toBeNull();
  });

  it('returns null for a buffer too short to carry a signature', () => {
    expect(sniffImageMimeType(Buffer.from([0xff]))).toBeNull();
    expect(sniffImageMimeType(Buffer.alloc(0))).toBeNull();
  });

  it('does not mistake RIFF-without-WEBP for an image', () => {
    const riffWav = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WAVE'),
    ]);
    expect(sniffImageMimeType(riffWav)).toBeNull();
  });
});

describe('validateUploadBytes', () => {
  it('accepts a well-formed image under the size limit', () => {
    expect(validateUploadBytes(PNG)).toBeNull();
  });

  it('rejects an empty file', () => {
    expect(validateUploadBytes(Buffer.alloc(0))?.code).toBe('empty');
  });

  it('rejects a file over the byte limit before sniffing its type', () => {
    const tooBig = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
    expect(validateUploadBytes(tooBig)?.code).toBe('too_large');
  });

  it('rejects an acceptably sized non-image', () => {
    expect(validateUploadBytes(Buffer.from('this is a text file, not an image'))?.code).toBe(
      'unsupported_type',
    );
  });
});
