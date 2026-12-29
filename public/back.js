/* The Back button (Android gesture or button, and the browser's own) closes what is open on top of the page, one step at a time,
   instead of leaving the app. Every open dialog or drawer has one history entry; the native side only has to go back in history
   (mobile/android/MainActivity.kt). The page under it is never reloaded, so its scroll position and settings stay as they are. */
(() => {
  'use strict';
  const depthNow = () => Number(history.state?.wbLayer) || 0;
  const stack = [];          // { id, close }: close() returns false when the user wants to stay
  let entries = depthNow();  // history entries that belong to layers
  let travelling = false;    // a history.go() of our own is on its way
  let queued = false;

  function sync() {
    queued = false;
    if (travelling) return;
    while (entries < stack.length) { entries += 1; history.pushState({ wbLayer: entries }, ''); }
    if (entries > stack.length) { travelling = true; history.go(stack.length - entries); }
  }
  // Later, not at once: closing one layer and opening the next in the same moment needs no travelling at all.
  const later = () => { if (!queued) { queued = true; setTimeout(sync, 0); } };

  function opened(id, close) { if (!stack.some((l) => l.id === id)) { stack.push({ id, close }); later(); } }
  function closed(id) { const i = stack.findIndex((l) => l.id === id); if (i >= 0) { stack.splice(i, 1); later(); } }

  window.addEventListener('popstate', () => {
    entries = depthNow();
    if (travelling) { travelling = false; later(); return; }
    while (stack.length > entries) {
      const top = stack[stack.length - 1];
      if (top.close() === false) break; // stays open: sync() gives it its entry back
      const i = stack.indexOf(top); if (i >= 0) stack.splice(i, 1);
    }
    later();
  });

  /** Watch an element that opens and closes by an attribute, whoever changes it. */
  function watch(el, attribute, isOpen, close) {
    const check = () => (isOpen() ? opened(el.id, close) : closed(el.id));
    new MutationObserver(check).observe(el, { attributes: true, attributeFilter: [attribute] });
    check();
  }
  // A dialog may define wbMayClose() (settings: unsaved changes). false = it stays open.
  document.querySelectorAll('dialog[id]').forEach((d) => watch(d, 'open', () => d.open, () => { if (d.wbMayClose && !d.wbMayClose()) return false; d.close(); return true; }));
  const drawer = document.getElementById('drawer');
  if (drawer) watch(drawer, 'class', () => drawer.classList.contains('open'), () => { window.closeDrawer(); return true; });

  window.wbBack = { opened, closed, depth: () => stack.length };
  later(); // after a reload an entry of a layer that is no longer open is left behind
})();
