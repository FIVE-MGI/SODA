// src/pipeline: everything SODA's prepare.py + export.py do, from the user's files to the static tree.
//   detect(tree, opts)            what the files are (detect.js, a port of detect.py's file rules)
//   OPTIONS, normalizeOptions     the options per kind (options.js)
//   runPipeline({ tree, cand, options, sink, ... })   the run (run.js)
//   updateCatalog(folder)         datasets.json of a collection (catalog.js, catalog.py)
//   estimateSpace(...)            disk / scratch needed (space.js)
export { detect, chosenCandidate, normKind, listTree, canonicalizeTree, sayLine, KINDS, KIND_WORDS } from './detect.js';
export { FORMATS, formatName, norm } from './formats.js';
export { OPTIONS, optionsFor, normalizeOptions, parseFlags, suggestId, OptionError } from './options.js';
export { runPipeline, PipelineError } from './run.js';
export { REGISTRY, entriesUnder } from './kinds.js';
export { updateCatalog, mergeCatalog, nodeFolder, handleFolder, groupFor, CATALOG } from './catalog.js';
export { estimateSpace } from './space.js';
export { loadMarkers, MARKER_FILES } from './markers.js';
export { cropSource, flipSource, applyCropFlip, tileInProcess, imageBlock } from './image.js';
export { explainError } from './errors.js';
