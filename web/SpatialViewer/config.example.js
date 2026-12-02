// Every setting config.js can have. Do not copy this whole file over config.js: copy only the
// lines you need into config.js, next to this file. Everything in config.js is public.
window.SpatialViewerConfig = {

  // ---- your data ------------------------------------------------------------------
  // The link to your export folder (the one holding datasets.json). The page lists every
  // dataset in it, with the names, groups and settings in its datasets.json.
  // data: "https://yourstorage.example.org/soda-export/",

  // Whether this page also opens other people's folders from a link
  // (index.html?data=<their folder>). On by default, off when tokenEndpoint is set.
  // allowDataLinks: true,

  // Without `data`, list the datasets here instead. The key is the folder name.
  //   group         which heading it appears under (see `groups` below)
  //   label         what the picker shows; the tissue and its condition, nothing else
  //   hideChannels  exact channel names to leave out of this dataset (any case)
  //   tags          short labels, e.g. { tissue: "nerve", condition: "injured" }: one picker
  //                 filter per name. Text only, a name up to 40 characters, a value up to 80.
  datasets: {
    // example_visium:    { group: "transcriptomics", label: "Normal tissue",
    //                      tags: { tissue: "nerve", condition: "normal", slide: "S1" } },
    // example_proteomics: { group: "proteomics", label: "Condition A",
    //                       hideChannels: ["CD11c FFPE"] },
    // example_rnaseq:    { group: "scrnaseq", label: "All cells" },
  },

  // Headings for the picker, in order. A dataset whose `group` is missing here falls under
  // "Other"; with no groups at all the picker is a flat list.
  groups: {
    transcriptomics: "Spatial transcriptomics",
    proteomics: "Spatial proteomics",
    scrnaseq: "Single-cell RNA-seq",
  },

  defaultDataset: "",

  // ---- password site on Azure only (deploy/azure/README.md) ---------------------------
  // The function that checks the shared password and returns a short-lived, read-only pass.
  // Leave it out for public data: on GitHub Pages there is no such function, and this line
  // gives a password prompt that never works.
  // tokenEndpoint: "/api/token",

  // ---- how your site looks ------------------------------------------------------------
  // Logo paths are relative to this folder.
  brand: {
    title: "SODA",
    logos: [
      // { src: "institution.png", alt: "Institution", className: "logo-wide" },
    ],
    byline: "",
  },

  // Shown as "Link to paper". Empty renders it greyed and inert.
  paperUrl: "",

  // Hand-placed UMAP cluster labels, keyed by dataset then cluster; the rest are placed
  // automatically.
  labelPositions: {},

  // Marker list for suggested cluster names in Draw a region on gene data (relative to this
  // folder). Default: markers/rna_generic.json.
  // markerSet: "markers/rna_generic.json",

  // Single-cell RNA-seq: clustering columns to colour the UMAP by, first match wins.
  rnaColorBy: ["leiden"],

  // ---- display --------------------------------------------------------------------
  rnaseqMaxGenes: 12,   // most genes at once: UMAP panels, one per gene
  maxGenes: 8,          // most genes at once: spatial transcript layers

  // A host that ignores HTTP Range requests sends a whole gene pack: up to this many MB the
  // page cuts the gene out of it (slower), above it the gene is refused with a message.
  // packWholeMaxMB: 160,

  // Seconds a request for one file may take before the page gives up and says so (at least 10).
  // fetchTimeoutS: 60,

  // Smallest bin layer offered, in um.
  exprMinBinUm: 8,

  // Channels never shown, in any dataset. A JavaScript regex source string; omit for the default
  // (names starting with open, blank, empty, unused or none).
  // hideChannels: "^\s*(open|blank|empty|unused|none)([\s_-]|$)",

  tileCacheSize: 400,   // decoded tiles held per page, all channels together (on a computer at most ~1 GB of them)

  // Window-slider axis: positions map through v = max * (p ** gamma); 1 is linear.
  sliderGamma: 3.2,

  // Histogram shape: count -> bar height (1 = linear), normalised to the histClip percentile.
  histGamma: 0.35,
  histClip: 0.985,

  // Colours cycled through as genes are added.
  geneColors: ["#ff3355", "#33ddff", "#ffdd33", "#66ff66", "#ff88ff", "#ff9933", "#99aaff", "#ffffff"],

  // Single molecules: most genes at once, their colours, and how many dots are drawn zoomed
  // out (at most moleculeBudget, about moleculesPerPixel per screen pixel).
  // maxMoleculeGenes: 12,
  // moleculeColors: ["#ff3355", "#33ddff", "#ffdd33", "#66ff66", "#ff9933", "#cc88ff"],
  // moleculeBudget: 6e6,
  // moleculesPerPixel: 0.25,

  // Cell outlines: drawn from the zoom at which the median cell is outlineFromPx screen pixels
  // across, alone from outlineFullPx, and only while at most outlineBudget are in view.
  // outlineFromPx: 5,
  // outlineFullPx: 9,
  // outlineBudget: 120000,

  // Floors for categorical colours, as relative luminance, against a dark background.
  catMinLuminance: 0.21,    // the points
  labelMinLuminance: 0.5,   // cluster label text, which sits over its own points
};
