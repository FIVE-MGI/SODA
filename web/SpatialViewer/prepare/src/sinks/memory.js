// In-memory TileSink. For automated tests and tiny images only: it holds every file in RAM.
// TileSink contract (SPEC.md): { has?(path), write(path, bytes), close?() }

export class MemorySink {
  constructor() { this.files = new Map(); }
  async has(path) { return this.files.has(path); }
  async write(path, bytes) { this.files.set(path, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }
  async read(path) { return this.files.get(path) ?? null; }
  async close() {}
}
