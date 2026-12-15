/**
 * NaMe — story "plate" hand-off. Loaded synchronously right after #post-hero-img, so the hero image
 * handed over by the previous page paints in the first frame of the view transition.
 */
(function () {
  function reduced() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  window.addEventListener("pagereveal", function (event) {
    if (!event.viewTransition) return;
    if (reduced() && typeof event.viewTransition.skipTransition === "function") {
      event.viewTransition.skipTransition();
      return;
    }
    window.__namePlate = event.viewTransition.finished.catch(function () {});
  });
  var img = document.getElementById("post-hero-img");
  if (!img || reduced()) return;
  var slug = "";
  try { slug = new URLSearchParams(location.search).get("slug") || ""; } catch (e) { return; }
  var raw = "";
  try { raw = sessionStorage.getItem("name.plate") || ""; } catch (e) { return; }
  if (!raw || !slug) return;
  var data;
  try { data = JSON.parse(raw); } catch (e) { return; }
  if (!data || data.slug !== slug || !data.src || !data.name) return;
  img.src = data.src;
  img.alt = data.alt || "";
  img.hidden = false;
  img.decoding = "sync";
  img.style.viewTransitionName = data.name;
  try { sessionStorage.removeItem("name.plate"); } catch (e) {}
})();
