// JSON / GeoJSON. Small files: tree.json(path). Large GeoJSON FeatureCollections (Visium HD
// cell_segmentations.geojson is hundreds of MB) stream feature by feature: the "features" array is
// split at top-level element boundaries, and each element is JSON.parse'd on its own.
//
//   for await (const batch of geojsonFeatures(stream, { batch: 10000 })) { batch.features, batch.index }
//   const fc = await readGeoJson(stream)   // whole thing, for small files

const OPEN_BRACE = 123, CLOSE_BRACE = 125, OPEN_BRACKET = 91, CLOSE_BRACKET = 93, QUOTE = 34, BACKSLASH = 92, COMMA = 44;

/**
 * Stream the elements of the top-level "features" array of a GeoJSON FeatureCollection (or a
 * top-level JSON array). Yields { features: object[], index (first feature's index), other }
 * where `other` (on the last batch) holds the top-level members other than "features" seen so far.
 */
export async function* geojsonFeatures(stream, { batch = 10000, signal } = {}) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  // state machine over bytes
  let depth = 0, inStr = false, esc = false;
  let mode = 'seek';            // 'seek' (looking for the features array), 'array' (inside it)
  let arrayDepth = -1;
  let elemParts = [], elemStart = -1;
  let keyBuf = '', lastStr = '';  // last top-level string (key), to find "features"
  let out = [], index = 0;
  let topIsArray = null;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const { value, done } = await reader.read();
      if (done) break;
      const b = value;
      let segStart = elemStart >= 0 ? 0 : -1;
      for (let i = 0; i < b.length; i++) {
        const c = b[i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === BACKSLASH) esc = true;
          else if (c === QUOTE) { inStr = false; if (mode === 'seek' && depth === 1) lastStr = keyBuf; }
          else if (mode === 'seek' && depth === 1 && keyBuf.length < 64) keyBuf += String.fromCharCode(c);
          continue;
        }
        if (c === QUOTE) { inStr = true; keyBuf = ''; continue; }
        if (mode === 'seek') {
          if (topIsArray === null && (c === OPEN_BRACKET || c === OPEN_BRACE)) topIsArray = c === OPEN_BRACKET;
          if (c === OPEN_BRACE || c === OPEN_BRACKET) {
            const enter = (topIsArray && depth === 0) || (!topIsArray && depth === 1 && c === OPEN_BRACKET && lastStr === 'features');
            depth++;
            if (enter) { mode = 'array'; arrayDepth = depth; }
          } else if (c === CLOSE_BRACE || c === CLOSE_BRACKET) depth--;
          continue;
        }
        // inside the features array
        if (c === OPEN_BRACE || c === OPEN_BRACKET) {
          if (depth === arrayDepth) { elemStart = i; segStart = i; elemParts = []; }
          depth++;
        } else if (c === CLOSE_BRACE || c === CLOSE_BRACKET) {
          depth--;
          if (depth === arrayDepth && elemStart >= 0) {
            elemParts.push(b.subarray(segStart, i + 1));
            const text = elemParts.length === 1 ? dec.decode(elemParts[0]) : dec.decode(concat(elemParts));
            out.push(JSON.parse(text));
            elemStart = -1; segStart = -1; elemParts = [];
            if (out.length >= batch) { yield { features: out, index }; index += out.length; out = []; }
          } else if (depth < arrayDepth) { mode = 'seek'; arrayDepth = -1; }
        }
      }
      if (elemStart >= 0 && segStart >= 0) elemParts.push(b.slice(segStart));
    }
    if (out.length) yield { features: out, index };
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
}

function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let k = 0;
  for (const p of parts) { o.set(p, k); k += p.length; }
  return o;
}

/** Whole GeoJSON (small files). */
export async function readGeoJson(stream) {
  const text = await new Response(stream).text();
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
