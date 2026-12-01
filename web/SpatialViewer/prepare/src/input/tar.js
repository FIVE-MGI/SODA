// tar reader: ustar / GNU (long names 'L', base-256 sizes) / pax ('x' path, size, linkpath).
//   tarIndex(src)                          random-access index of an uncompressed .tar (header reads only)
//   walkTarStream(stream, onEntry, opts)   one pass over a (decompressed) tar stream; for every member
//                                          onEntry(entry) may return { write(bytes), end() } to receive its data
// entry = { path, size, type: 'file'|'dir'|'link'|'other', mtime, dataOffset, linkname }
const dec = new TextDecoder('utf-8');

function cstr(b, o, n) {
  let e = o;
  while (e < o + n && b[e] !== 0) e++;
  return dec.decode(b.subarray(o, e));
}
function octal(b, o, n) {
  if (b[o] & 0x80) {                         // GNU base-256
    let v = b[o] & 0x7f;
    for (let i = 1; i < n; i++) v = v * 256 + b[o + i];
    return v;
  }
  let v = 0, i = o;
  while (i < o + n && (b[i] === 0x20 || b[i] === 0)) i++;
  for (; i < o + n; i++) {
    const c = b[i];
    if (c < 0x30 || c > 0x37) break;
    v = v * 8 + (c - 0x30);
  }
  return v;
}
function isZeroBlock(b) { for (let i = 0; i < 512; i++) if (b[i]) return false; return true; }
function checksumOk(b) {
  const stored = octal(b, 148, 8);
  let s = 0;
  for (let i = 0; i < 512; i++) s += (i >= 148 && i < 156) ? 32 : b[i];
  return s === stored;
}

function parseHeader(b) {
  if (!checksumOk(b)) throw new Error('tar: bad header checksum (not a tar file, or corrupt)');
  let name = cstr(b, 0, 100);
  const magic = cstr(b, 257, 6);
  if (magic.startsWith('ustar')) {
    const prefix = cstr(b, 345, 155);
    if (prefix) name = prefix + '/' + name;
  }
  return {
    name,
    size: octal(b, 124, 12),
    mtime: octal(b, 136, 12),
    flag: String.fromCharCode(b[156] || 0x30),
    linkname: cstr(b, 157, 100),
  };
}

function parsePax(bytes) {
  const out = {};
  let p = 0;
  while (p < bytes.length) {
    let sp = p;
    while (sp < bytes.length && bytes[sp] !== 0x20) sp++;
    const len = parseInt(dec.decode(bytes.subarray(p, sp)), 10);
    if (!len) break;
    const rec = dec.decode(bytes.subarray(sp + 1, p + len - 1));
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

const normPath = (s) => s.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
const typeOf = (flag) => (flag === '0' || flag === '7' || flag === '\0') ? 'file' : flag === '5' ? 'dir' : (flag === '1' || flag === '2') ? 'link' : 'other';

function makeEntry(h, pax, longName, longLink, dataOffset) {
  const size = pax.size != null ? Number(pax.size) : h.size;
  const path = normPath(pax.path ?? longName ?? h.name);
  return { path, size, type: typeOf(h.flag), mtime: h.mtime, dataOffset, linkname: pax.linkpath ?? longLink ?? h.linkname };
}

/** Index every member of an uncompressed tar by reading headers only. */
export async function tarIndex(src) {
  const out = [];
  let pos = 0, pax = {}, gpax = {}, longName = null, longLink = null;
  while (pos + 512 <= src.size) {
    const b = await src.read(pos, 512);
    if (isZeroBlock(b)) break;
    const h = parseHeader(b);
    const dataOff = pos + 512;
    const span = Math.ceil(h.size / 512) * 512;
    if (h.flag === 'x' || h.flag === 'g' || h.flag === 'L' || h.flag === 'K') {
      const data = await src.read(dataOff, h.size);
      if (h.flag === 'x') pax = parsePax(data);
      else if (h.flag === 'g') gpax = { ...gpax, ...parsePax(data) };
      else if (h.flag === 'L') longName = cstr(data, 0, data.length);
      else longLink = cstr(data, 0, data.length);
    } else {
      const e = makeEntry(h, { ...gpax, ...pax }, longName, longLink, dataOff);
      pax = {}; longName = null; longLink = null;
      out.push(e);
      pos = dataOff + Math.ceil(e.size / 512) * 512;
      continue;
    }
    pos = dataOff + span;
  }
  return out;
}

/**
 * One pass over a tar byte stream. onEntry(entry) is awaited for every member; it may return a
 * sink { write(u8): Promise|void, end(): Promise|void } that receives the member's bytes
 * (write() gets views into fresh stream chunks; copy them if you keep them). Returns all entries.
 * opts.signal aborts; opts.onProgress(bytesConsumed) is called per chunk.
 */
export async function walkTarStream(stream, onEntry, { signal, onProgress } = {}) {
  const reader = stream.getReader();
  const entries = [];
  const hdr = new Uint8Array(512);
  let hfill = 0;
  let state = 0;          // 0 header, 1 data, 2 padding, 3 meta
  let remain = 0, pad = 0;
  let sink = null;
  let meta = null, metaFill = 0, metaFlag = '';
  let pax = {}, gpax = {}, longName = null, longLink = null;
  let pos = 0;
  let zeros = 0;
  let done = false;
  try {
    while (!done) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const { value, done: eof } = await reader.read();
      if (eof) break;
      const chunk = value;
      let i = 0;
      while (i < chunk.length && !done) {
        if (state === 0) {
          const n = Math.min(512 - hfill, chunk.length - i);
          hdr.set(chunk.subarray(i, i + n), hfill); hfill += n; i += n; pos += n;
          if (hfill < 512) break;
          hfill = 0;
          if (isZeroBlock(hdr)) { if (++zeros >= 2) done = true; continue; }
          zeros = 0;
          const h = parseHeader(hdr);
          if (h.flag === 'x' || h.flag === 'g' || h.flag === 'L' || h.flag === 'K') {
            meta = new Uint8Array(h.size); metaFill = 0; metaFlag = h.flag;
            remain = h.size; pad = (512 - (h.size % 512)) % 512;
            state = remain ? 3 : (pad ? 2 : 0);
            continue;
          }
          const e = makeEntry(h, { ...gpax, ...pax }, longName, longLink, pos);
          pax = {}; longName = null; longLink = null;
          entries.push(e);
          sink = (await onEntry(e)) || null;
          remain = e.type === 'file' || e.type === 'other' ? e.size : (h.size || 0);
          pad = (512 - (remain % 512)) % 512;
          if (remain === 0) { if (sink) await sink.end(); sink = null; state = pad ? 2 : 0; }
          else state = 1;
        } else if (state === 1) {
          const n = Math.min(remain, chunk.length - i);
          if (sink) await sink.write(chunk.subarray(i, i + n));
          remain -= n; i += n; pos += n;
          if (remain === 0) { if (sink) await sink.end(); sink = null; state = pad ? 2 : 0; }
        } else if (state === 2) {
          const n = Math.min(pad, chunk.length - i);
          pad -= n; i += n; pos += n;
          if (pad === 0) state = 0;
        } else {
          const n = Math.min(remain, chunk.length - i);
          meta.set(chunk.subarray(i, i + n), metaFill); metaFill += n;
          remain -= n; i += n; pos += n;
          if (remain === 0) {
            if (metaFlag === 'x') pax = parsePax(meta);
            else if (metaFlag === 'g') gpax = { ...gpax, ...parsePax(meta) };
            else if (metaFlag === 'L') longName = cstr(meta, 0, meta.length);
            else longLink = cstr(meta, 0, meta.length);
            meta = null;
            state = pad ? 2 : 0;
          }
        }
      }
      onProgress?.(pos);
    }
    if (state === 1 && remain > 0) throw new Error(`tar: stream ended inside member ${entries[entries.length - 1]?.path}`);
  } catch (err) {
    try { await sink?.abort?.(err); } catch (_) {}
    throw err;
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
  return entries;
}
