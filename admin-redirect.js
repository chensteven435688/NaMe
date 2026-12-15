/**
 * NaMe — old admin screen URLs (admin-comments.html, …) forward to the unified dashboard section.
 * Usage: <script src="admin-redirect.js" data-section="comments"></script>
 */
(function () {
  var section = (document.currentScript && document.currentScript.getAttribute("data-section")) || "";
  if (!/^[a-z]+$/.test(section)) section = "overview";
  location.replace("admin.html#" + section);
})();
