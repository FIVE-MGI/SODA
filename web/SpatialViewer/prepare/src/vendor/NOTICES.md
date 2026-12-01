# Third-party code in src/vendor

The preparer is AGPL-3.0-or-later (it ports SODA's Python, which is AGPL-3.0). These files in `src/vendor/`
come from other projects, unchanged unless noted, each with its own licence file next to it.

| Files | What it is | Version | Licence | Licence file |
|---|---|---|---|---|
| `h5wasm/` (`hdf5_hl.js`, `hdf5_util.js`) | HDF5 reader (HDF5 1.14 compiled to WebAssembly); loaded only when an .h5 / .h5ad file is read | h5wasm 0.10.3 | NIST software notice; HDF5 BSD-style licence (The HDF Group) | `h5wasm/LICENSE.txt` |
| `hyparquet/` | Parquet reader (pure JavaScript) | hyparquet 1.33.2 | MIT | `hyparquet/LICENSE` |
| `fzstd/` | Zstandard decompressor (pure JavaScript) | fzstd 0.1.1 | MIT (Arjun Barrett) | `fzstd/LICENSE` |
| `openjpeg/` (`openjpeg_decode.mjs`, `openjpegwasm_decode.wasm`) | JPEG 2000 decoder: OpenJPEG compiled to WebAssembly by cornerstonejs; an ES-module header and footer added to the .js (marked) | @cornerstonejs/codec-openjpeg 1.3.6 | MIT (Open Health Imaging Foundation) + OpenJPEG BSD 2-clause | `openjpeg/LICENSE` |
| `jpeg-encoder.js` | Baseline greyscale JPEG encoder, written for this project; tables from ITU-T T.81 Annex K | - | MIT | `jpeg-encoder.LICENSE.txt` |
| (`src/tiff/codecs/jpeg.js`) | JPEG decoder written for this project, following libjpeg's arithmetic | - | IJG acknowledgement | `IJG-NOTICE.txt` |

"This software is based in part on the work of the Independent JPEG Group."
