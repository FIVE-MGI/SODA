// Runs before the page is drawn (a plain script in <head>, not a module): inside SODA's Prepare tab
// (prepare/index.html?embed=soda) the page takes SODA's dark look at once, with no flash of the light one.
(function () {
  try {
    if (new URLSearchParams(location.search).get('embed') === 'soda') {
      document.documentElement.dataset.theme = 'soda';
      document.documentElement.classList.add('embed');
    }
  } catch (e) { /* an old browser: app.js says it is not supported */ }
})();
