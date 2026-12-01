// ByteSource helpers. A ByteSource is the only way the reader touches bytes:
//   { name: string, size: number, read(offset, length): Promise<Uint8Array> }
// read() may return fewer bytes only at end of file.

/** Wrap a File/Blob. Lazy: every read is a Blob.slice(), so nothing is loaded up front. */
export function fromBlob(blob, name) {
  const nm = name ?? blob.webkitRelativePath ?? blob.name ?? '';
  return {
    name: nm || blob.name || '',
    size: blob.size,
    async read(offset, length) {
      if (length <= 0 || offset >= blob.size) return new Uint8Array(0);
      const end = Math.min(blob.size, offset + length);
      return new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    },
  };
}

/** Wrap bytes already in memory (small files, tests). */
export function fromBytes(bytes, name = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    name,
    size: u8.length,
    async read(offset, length) {
      const end = Math.min(u8.length, offset + Math.max(0, length));
      return u8.slice(Math.min(offset, end), end);
    },
  };
}
