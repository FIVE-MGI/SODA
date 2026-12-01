// JPEG 2000 tiles/strips (TIFF compression 34712, and Aperio 33003/33004/33005) via OpenJPEG
// compiled to WebAssembly (src/vendor/openjpeg). OpenJPEG is also what imagecodecs uses, so the
// decoded values match the Python reference. The wasm module is loaded only when a file needs it.

const isNode = typeof process === 'object' && !!(process.versions && process.versions.node);
let modP = null;

async function loadModule() {
  const { default: factory } = await import('../../vendor/openjpeg/openjpeg_decode.mjs');
  const url = new URL('../../vendor/openjpeg/openjpegwasm_decode.wasm', import.meta.url);
  let wasmBinary;
  if (isNode && url.protocol === 'file:') {
    const fs = await import('node:fs');
    wasmBinary = fs.readFileSync(url);
  } else {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Could not load the JPEG 2000 decoder (${r.status} ${url}).`);
    wasmBinary = new Uint8Array(await r.arrayBuffer());
  }
  return factory({ wasmBinary, print: () => {}, printErr: () => {} });
}

export function getJ2k() {
  if (!modP) modP = loadModule().catch((e) => { modP = null; throw e; });
  return modP;
}

/**
 * Decode one JPEG 2000 codestream / JP2 file.
 * Returns { width, height, ncomp, bits, signed, data: Uint8Array (raw little-endian samples, interleaved) }.
 */
export async function decodeJ2k(bytes) {
  const m = await getJ2k();
  const dec = new m.J2KDecoder();
  try {
    const enc = dec.getEncodedBuffer(bytes.length);
    enc.set(bytes);
    dec.decode();
    const fi = dec.getFrameInfo();
    const out = dec.getDecodedBuffer();
    return {
      width: fi.width, height: fi.height, ncomp: fi.componentCount, bits: fi.bitsPerSample, signed: !!fi.isSigned,
      data: new Uint8Array(out),     // copy out of wasm memory
    };
  } catch (e) {
    const msg = typeof e === 'number' ? `OpenJPEG error ${e}` : (e && e.message) || String(e);
    throw new Error(`A JPEG 2000 block in this TIFF could not be decoded (${msg}).`);
  } finally {
    dec.delete();
  }
}
