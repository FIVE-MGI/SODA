// The checked-in fixture exports are packed as .zip files (tests/fixtures/zipdir.py writes them); the tests
// unpack them into a temporary folder first, removed when the test exits. Node's own zlib only, no package.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

// every file of a .zip (stored or deflated) into dest; returns the paths written
function unzip(file, dest) {
  const b = fs.readFileSync(file);
  let e = b.length - 22;                                            // the end of central directory record
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error(`${file}: not a zip`);
  const root = path.resolve(dest);
  const out = [];
  for (let i = 0, n = b.readUInt16LE(e + 10), p = b.readUInt32LE(e + 16); i < n; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error(`${file}: bad central directory`);
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), size = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), local = b.readUInt32LE(p + 42);
    const name = b.toString("utf8", p + 46, p + 46 + nl);
    p += 46 + nl + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    if (name.endsWith("/")) continue;
    const target = path.resolve(root, name);
    if (!target.startsWith(root + path.sep)) throw new Error(`${file}: ${name} is outside the folder`);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + csize);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data || data.length !== size) throw new Error(`${file}: ${name}: compression method ${method} or size`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    out.push(name);
  }
  return out;
}

const made = [];
process.on("exit", () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tempDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(d); return d; };

// A fixture given as a .zip, or a folder of .zip files (each unpacked into <zip name>/), is unpacked into a
// temporary folder and that folder is returned; a plain folder (or a path that does not exist) is returned as it is.
function unpacked(p, prefix = "soda-fixture-") {
  if (/\.zip$/i.test(p) && fs.existsSync(p) && fs.statSync(p).isFile()) {
    const d = tempDir(prefix); unzip(p, d); return d;
  }
  const zips = fs.existsSync(p) && fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => /\.zip$/i.test(f)).sort() : [];
  if (!zips.length) return p;
  const d = tempDir(prefix);
  for (const z of zips) unzip(path.join(p, z), path.join(d, z.replace(/\.zip$/i, "")));
  return d;
}

module.exports = { unzip, unpacked };
