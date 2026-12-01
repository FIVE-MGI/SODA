// Web Worker / worker_threads entry for the analysis step: one layer per job, off the page's thread.
//
//   const w = new Worker(new URL("../src/analysis/worker.js", import.meta.url), { type: "module" });
//   w.postMessage({ type: "analyse", id, layer, markers: { set, file } | null, user: spec | null }, transfer);
//   messages back:
//     { type: "file", id, path, bytes }        every output file (bytes transferred); the page writes it to its sink
//     { type: "progress", id, step, frac }
//     { type: "log", id, text }
//     { type: "done", id, entry, timings }     entry = the manifest's expr[].umap (null when skipped)
//     { type: "error", id, message }
//   { type: "abort", id } stops the job at the next check (between stages and every 8 UMAP epochs).
// The layer is the plain object of docs/contracts/analysis.md (its typed arrays can be transferred).

import { analyseLayer, analyseProteinLayer } from "./index.js";

const port = typeof self !== "undefined" && typeof self.postMessage === "function" ? self : null;
const jobs = new Map();

async function handle(m, post) {
  if (m.type === "abort") { const c = jobs.get(m.id); if (c) c.abort(new Error("aborted")); return; }
  if (m.type !== "analyse" && m.type !== "analyseProtein") return;
  const ctl = new AbortController();
  jobs.set(m.id, ctl);
  const sink = { async write(path, bytes) { const b = bytes.slice(); post({ type: "file", id: m.id, path, bytes: b }, [b.buffer]); } };
  const timings = {};
  const opts = { markers: m.markers || null, user: m.user || null, timings, signal: ctl.signal,
    log: (text) => post({ type: "log", id: m.id, text }),
    onProgress: ({ step, frac }) => post({ type: "progress", id: m.id, step, frac }) };
  try {
    const entry = m.type === "analyse" ? await analyseLayer(m.layer, sink, opts) : await analyseProteinLayer(sink, m.grid, opts);
    post({ type: "done", id: m.id, entry, timings });
  } catch (e) {
    post({ type: "error", id: m.id, message: (e && e.message) || String(e) });
  } finally {
    jobs.delete(m.id);
  }
}

if (port) port.onmessage = (ev) => handle(ev.data, (msg, tr) => port.postMessage(msg, tr || []));
else if (typeof process !== "undefined" && process.versions && process.versions.node) {
  // Node worker_threads (tests): the same messages over parentPort
  const { parentPort, isMainThread } = await import("node:worker_threads");
  if (!isMainThread && parentPort) parentPort.on("message", (d) => handle(d, (msg, tr) => parentPort.postMessage(msg, tr || [])));
}
export { handle };
