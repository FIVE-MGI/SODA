// Cell outlines (reference/soda-main/cellshapes.py) for every platform adapter: docs/contracts/shapes.md.
//
//   sets = await xeniumSets({ tree, folder, um }) | merscopeSets({ tree, paths, inp, frame, z })
//        | cosmxSets(...) | stereoseqSets(...) | userSets(...)          -> ShapeSet[] (image pixels)
//   attachShapes(layer, sets, um)          before exportExpr: builds the tiles, sets layer.meta.shapes
//   exportExpr({ ..., hooks: { shapes: makeShapesHook(log) } })          writes expr/<key>/shapes/

export { ShapeSet, prepareSet, encodeTiles, buildLayerShapes, attachShapes, shapesHook, makeShapesHook,
  DIR, FORMAT, VERSION, CHUNK_UM, TOLERANCE_UM, STEP_MIN, MIN_PART, TRACE_TOL_PX, MATCH_MIN, MATCH_WARN, LABELS } from './write.js';
export { xeniumSets, merscopeFind, merscopeSets, stereoseqSets, cosmxSets, readBoundaries, userSets, fileOf } from './platforms.js';
export { readVertexTable, readWkbTable, readGeojson, readXeniumZarr, readMerscopeHdf5, readCellBorder, wkbOuterRings } from './readers.js';
export { simplify, traceLabels, signedArea, cleanRings, MAX_VERTICES } from './geom.js';
