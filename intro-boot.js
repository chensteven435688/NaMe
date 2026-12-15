/**
 * NaMe — home intro guard. Loaded synchronously in <head> (before first paint): skips the intro for
 * returning visitors and reduced motion, and never leaves the page locked if intro.js fails.
 */
(function () {
  var root = document.documentElement;
  var skip = false;
  try { skip = sessionStorage.getItem("name-intro-seen") === "1"; } catch (e) {}
  try { skip = skip || matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
  if (skip) { root.setAttribute("data-intro", "skip"); return; }
  root.classList.add("intro-lock");
  /* Fallback if intro.js never runs: never leave the page covered or locked. */
  window.__nameIntroFallback = setTimeout(function () {
    var layer = document.querySelector(".intro");
    if (layer) layer.remove();
    root.setAttribute("data-intro", "skip");
    root.classList.remove("intro-lock");
  }, 9000);
})();
