// Input layer: one import for format adapters. See docs/contracts/input.md.
export { openInputs, Tree, InputError, archiveKind } from './tree.js';
export { blobSource, bytesSource, sliceSource, scratchSource, sourceStream, gunzip, gunzipFrom, gatedPipe, gatedStream, readAll, streamToBytes, decodeText } from './bytes.js';
export { globToRegExp, globMatch, toPredicate } from './glob.js';
export { zipEntries, memberSource, memberStream, isZip } from './zip.js';
export { tarIndex, walkTarStream } from './tar.js';
export { csvBatches, readCsv } from './csv.js';
export { openParquet } from './parquet.js';
export { openH5, loadH5wasm, H5Error } from './h5.js';
export { openZarr, ZarrError } from './zarr.js';
export { openMex, mtxBatches, mtxHeader } from './mex.js';
export { readXlsx } from './xlsx.js';
export { geojsonFeatures, readGeoJson } from './json.js';
export { inflateRaw, inflateZlib, gunzipSync, inflateAuto, inflateBlocks, jsGunzipStream } from './inflate.js';
export { blosc, lz4Raw, zstd } from './codecs.js';
