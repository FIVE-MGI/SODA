// The two third-party libraries below are vendored in this repository, pinned by version and SHA-384:
//   deck.gl   draws the map (index.html, the page)
//   umap-js   the UMAP of drawn shapes (lasso_worker.js, a worker)
// The page's <script> written below carries the SHA-384 (Subresource Integrity), so a file that differs
// by one byte is not run; the worker checks the same hash with fetch() before importScripts (which has no
// integrity attribute of its own).
//
// This file is read by the page (index.html) and by lasso_worker.js (importScripts); the JSON between the two
// LIBS markers is read by tools too. Changing a version: change it here and bump the ?v= of this file.
(function (g) {
  "use strict";
  var LIBS = /* LIBS-JSON */ {
    "deck": { "name": "deck.gl", "version": "9.1.12", "path": "deck.gl@9.1.12/dist.min.js", "local": "vendor/deck.gl@9.1.12/dist.min.js", "bytes": 1472815,
              "sri": "sha384-5HL6K250f0iIGF3yxNktkzN7iXNkWaduwyG3fie9Izlsj535dRJ8qPJ9BbrP28wV" },
    "umap": { "name": "umap-js", "version": "1.4.0", "path": "umap-js@1.4.0/lib/umap-js.min.js", "local": "vendor/umap-js@1.4.0/lib/umap-js.min.js", "bytes": 83349,
              "sri": "sha384-5bjAtWKrlgIl+nR7Xjv+eEp7QlOEeyXjMil3ll3fIHu+cusk8DfbJLrsxm3Ftpfo" }
  } /* END-LIBS-JSON */;
  var base = (typeof location !== "undefined" && location.href) ? new URL(".", location.href).href : "";
  for (var k in LIBS) LIBS[k].url = base + LIBS[k].local;
  g.SODA_LIBS = LIBS;
  if (typeof document === "undefined" || !document.currentScript) return;      // a worker or the service worker
  // The page: deck.gl from this site. document.write keeps the order: it runs before config.js and the rest,
  // which need window.deck.
  var d = LIBS.deck;
  g.SODA_LIBS_FROM = { deck: "local" };
  if (!g.deck) document.write('<script src="' + d.local + '" integrity="' + d.sri + '" crossorigin="anonymous"><\/script>');
})(typeof self !== "undefined" ? self : this);
