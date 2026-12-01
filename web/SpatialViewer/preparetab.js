// The Prepare tab: SODA's data preparation in the browser, beside the viewer.
//
// The preparer is its own page, prepare/index.html (generated from the browser-tiler project by its
// tools/sync_to_soda.mjs: do not edit prepare/ by hand). It is shown in a same-origin frame over the map and the top
// bar while the Prepare tab is on show, so its styles and scripts never meet the viewer's, and the viewer underneath
// keeps its view, layers and selections untouched. Nothing of prepare/ loads until the tab is opened the first time;
// the frame then stays, hidden, when another tab is chosen, so a preparation that is running carries on.
//
// Phones and tablets get a note instead (preparing needs a computer with Chrome or Edge); Firefox and Safari are
// told that the result can only be saved as one .zip file. The preparer tells this page when a run starts and ends
// (postMessage, same origin only): the section summary says "running…", leaving or reloading the page asks first,
// and a run that ends while another tab is on show puts a dot on the Prepare tab.
//
// layout.js makes the tab (TABS, ORDER: panelPrepare) and sends "soda:tab"; site.js's "No data connected yet" card
// has a button that opens this tab, and the card steps aside while it is on show.
/* exported SodaPrepare */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const app = document.querySelector(".app"), host = $("prepareHost"), sec = $("panelPrepare"), note = $("prepBrowser"), stateEl = $("prepState");
  if (!app || !host || !sec || !window.SodaLayout) return;

  const SRC = "prepare/index.html?embed=soda";     // relative: works at <site>/SODA/ and in any copy's sub-path
  const UA = navigator.userAgent || "";
  // a phone or a tablet (iPadOS says Macintosh but has a touch screen), or a window as narrow as a phone's layout
  const mobileDevice = /Android|iPhone|iPad|iPod|Mobi/i.test(UA) || (/Macintosh/.test(UA) && (navigator.maxTouchPoints || 0) > 1);
  const narrow = window.matchMedia ? window.matchMedia("(max-width: 700px)") : { matches: false };
  const canPrepare = () => !mobileDevice && !narrow.matches;
  const folderOk = typeof window.showDirectoryPicker === "function";

  let frame = null, tab = null;
  const run = { running: false, id: "", result: "" };

  function paintNote() {
    if (!note) return;
    note.className = "prep-note";
    if (!canPrepare()) {
      note.textContent = "Preparing data needs a computer with Google Chrome or Microsoft Edge. Open this page there to prepare your files.";
      note.classList.add("warn");
    } else if (!folderOk) {
      note.textContent = "In this browser the result can only be saved as one .zip file, which you unzip afterwards. "
        + "Google Chrome or Microsoft Edge can save it straight into a folder: faster, and a run that was stopped carries on.";
      note.classList.add("warn");
    } else {
      note.textContent = "This browser saves the result straight into a folder you choose.";
    }
  }
  function paintState() {
    if (!stateEl) return;
    const id = run.id ? ` "${run.id}"` : "";
    stateEl.textContent = run.running ? `Preparing${id}… It carries on while you use the other tabs; closing or reloading this page stops it.`
      : run.result === "done" ? `Finished${id}. The next steps are on the right.`
      : run.result === "error" ? `Preparing${id} stopped with an error: the message is on the right.`
      : run.result === "cancelled" ? `Preparing${id} was cancelled.` : "";
    stateEl.classList.toggle("warn", run.result === "error" && !run.running);
    stateEl.hidden = !stateEl.textContent;
    const t = $("tabPrepare");
    if (t) t.title = run.running ? `Preparing${id}…` : "Prepare your own data for SODA, in this browser";
  }

  // the tab on show changed (layout.js), or the window became as narrow as a phone
  function sync() {
    const on = tab === "prepare", show = on && canPrepare();
    if (show && !frame) {
      frame = document.createElement("iframe");
      frame.id = "prepareFrame";
      frame.title = "Prepare your data";
      frame.src = SRC;
      host.appendChild(frame);
    }
    app.classList.toggle("preparing", show);
    if (host.hidden === show) host.hidden = !show;
    // the "No data connected yet" card (site.js) covers the whole page: it steps aside while Prepare is on show
    const nd = $("sodaNoData");
    if (nd) nd.hidden = on;
  }

  window.addEventListener("soda:tab", (e) => { tab = e.detail && e.detail.tab; sync(); });
  const onNarrow = () => { paintNote(); sync(); };
  if (narrow.addEventListener) narrow.addEventListener("change", onNarrow); else if (narrow.addListener) narrow.addListener(onNarrow);

  // the preparer's runs (prepare/app.js tellSoda): only from our own frame, on our own origin
  window.addEventListener("message", (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || d.type !== "soda-prepare") return;
    const was = run.running;
    run.running = !!d.running; run.id = typeof d.id === "string" ? d.id.slice(0, 80) : run.id;
    run.result = d.running ? "" : String(d.result || "");
    paintState();
    if (was && !run.running && tab !== "prepare") window.SodaLayout.flag("panelPrepare", run.result === "error" ? "warn" : "info");
  });
  // leaving or reloading the page would end a run: the browser asks first
  window.addEventListener("beforeunload", (e) => { if (run.running) { e.preventDefault(); e.returnValue = ""; } });

  window.SodaPrepare = {
    summary: () => (run.running ? "running…" : run.result === "done" ? "finished" : run.result === "error" ? "stopped" : ""),
    state: () => ({ tab, loaded: !!frame, shown: !host.hidden, canPrepare: canPrepare(), folder: folderOk, ...run }),
    open: () => window.SodaLayout.show("panelPrepare"),
  };

  const cur = window.SodaLayout.state ? window.SodaLayout.state().tab : null;
  tab = cur;
  paintNote(); paintState(); sync();
})();
