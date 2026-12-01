// Loads the image engine: the real modules in ../src, or the development stub (web/dev-stub.js).
// Used by both the page and the workers, so the two always agree.
//
// Real engine (contracts in SPEC.md):
//   fromBlob(blob, name)                        src/io.js
//   openImage(byteSources, opts)                src/tiff/index.js
//   planExport / channelStats / writeChannelTiles / assembleManifest   src/pyramid/index.js

export async function loadEngine({ stub = false } = {}) {
  if (stub) {
    const s = await import('./dev-stub.js');
    return { ...s, isStub: true };
  }
  const [io, tiff, pyr] = await Promise.all([
    import('./src/io.js'),
    import('./src/tiff/index.js'),
    import('./src/pyramid/index.js'),
  ]);
  return {
    fromBlob: io.fromBlob,
    openImage: tiff.openImage,
    planExport: pyr.planExport,
    channelStats: pyr.channelStats,
    writeChannelTiles: pyr.writeChannelTiles,
    assembleManifest: pyr.assembleManifest,
    manifestBytes: pyr.manifestBytes,
    isStub: false,
  };
}

// Open the input files as one ImageSource. `files` = [{ file: File, name }], in channel order.
// kind / folderName go to openImage as they are (the pipeline: 'akoya' with the folder's name); crop / flip
// make the pipeline's cropped / mirrored view (src/pipeline/image.js, prepare.py --crop / --flip).
export async function openFromFiles(engine, files, { rgbSplit, names, scratch, kind, folderName, crop, flip } = {}) {
  const inputs = files.map(f => engine.fromBlob(f.file, f.name));
  const opts = {};
  if (rgbSplit != null) opts.rgbSplit = rgbSplit;
  if (names) opts.names = names;
  if (scratch) opts.scratch = scratch;
  if (kind) opts.kind = kind;
  if (folderName != null) opts.folderName = folderName;
  let src = await engine.openImage(inputs, opts);
  if (crop || flip) {
    const { applyCropFlip } = await import('./src/pipeline/image.js');
    src = applyCropFlip(src, { crop: crop || null, flip: flip || '' }).src;
  }
  return src;
}
