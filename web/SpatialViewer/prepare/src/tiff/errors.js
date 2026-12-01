// Errors the UI can show as-is (plain English).

export class TiffError extends Error {
  constructor(message) { super(message); this.name = 'TiffError'; }
}

/** The file is valid but uses something browser mode cannot read (yet). */
export class UnsupportedTiffError extends TiffError {
  constructor(message) { super(message); this.name = 'UnsupportedTiffError'; }
}

/** The layout cannot be streamed and there is no scratch space to decode it into. */
export class ImageTooBigError extends TiffError {
  constructor(message, neededBytes = 0) {
    super(message);
    this.name = 'ImageTooBigError';
    this.neededBytes = neededBytes;
  }
}

export function fmtBytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n >= 1e6) return (n / 1e6).toFixed(0) + ' MB';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + ' kB';
  return n + ' bytes';
}
