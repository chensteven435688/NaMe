/**
 * NaMe — post detail & comments
 */
let loadedPost = null;

function applyLoadedPostMeta(post) {
  loadedPost = post;
  if (window.NaMeSeo) window.NaMeSeo.applyPost(post);
  else document.title = `${post.title} — NaMe Magazine`;
}

let relatedForPost = null;

function plateTransitionName(slug) {
  const safe = String(slug || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
  return safe ? `plate-${safe}` : "";
}

function motionReduced() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function settlePlate() {
  const pending = window.__namePlate;
  if (!pending || typeof pending.then !== "function") return Promise.resolve();
  return Promise.race([
    pending.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 800)),
  ]);
}

document.addEventListener("name:languagechange", () => {
  if (loadedPost) applyLoadedPostMeta(loadedPost);
  if (relatedForPost?.length) renderRelated(relatedForPost);
});

document.addEventListener("DOMContentLoaded", async () => {
  NaMeI18n.init();
  const authReady = NaMeAuth.refresh().then(() => NaMeAuth.initUI());
  authReady.catch(console.error);

  const params = new URLSearchParams(location.search);
  const slug = params.get("slug");
  if (!slug) {
    location.href = typeof NaMeBase !== "undefined" ? NaMeBase.path("/") : "/";
    return;
  }

  try {
    const post = await NaMeAuth.fetchPost(slug);
    await settlePlate();
    renderPost(post);
    loadRelated(post);
  } catch {
    document.getElementById("post-root").innerHTML =
      '<p class="post-error">Post not found.</p>';
    return;
  }

  try {
    await authReady;
    await loadComments(slug);
  } catch {
    const list = document.getElementById("comments-list");
    if (list) {
      list.innerHTML = '<p class="comments__empty">Comments could not be loaded.</p>';
    }
  }
});

function renderPost(post) {
  const root = document.getElementById("post-root");
  const lang = NaMeI18n.getLang();
  const isExclusive = post.type === "exclusive";
  const isFilm = post.type === "film";
  const isArtists = post.type === "artists";
  const typeLabel = isExclusive
    ? NaMeI18n.t(lang, "exclusiveBadge")
    : post.type + (isFilm ? " · Film" : "");
  const collection = isExclusive ? NaMeAuth.exclusiveCollectionName(post.meta) : "";
  const backPath = isExclusive
    ? collection
      ? `/exclusive.html?meta=${encodeURIComponent(collection)}`
      : "/exclusive.html"
    : isArtists
      ? "/artists.html"
      : isFilm
        ? "/film.html"
        : "/";
  const backHref =
    typeof NaMeBase !== "undefined" ? NaMeBase.path(backPath) : backPath;
  // "backHome" already ships with its own arrow; the section labels do not.
  const backLabel = isExclusive
    ? `← ${collection || NaMeI18n.t(lang, "editorsExclusive")}`
    : isArtists
      ? `← ${NaMeI18n.t(lang, "artists")}`
      : isFilm
        ? `← ${NaMeI18n.t(lang, "film")}`
        : NaMeI18n.t(lang, "backHome");
  const backEl = document.querySelector(".post-page__back");
  if (backEl) {
    backEl.href = backHref;
    backEl.textContent = backLabel;
  }

  const storyBody =
    typeof NaMeInstagram !== "undefined" ? NaMeInstagram.stripMarker(post.body) : post.body || "";
  const permalink = typeof NaMeInstagram !== "undefined" ? NaMeInstagram.permalink(post) : "";
  const bodyImages = extractImagesFromBody(storyBody);
  const galleryImages = collectGalleryImages(post.imageUrl, bodyImages);
  const stripped = bodyImages.length ? stripGalleryImagesFromBody(storyBody) : storyBody || "";
  const contentHtml = formatStoryCopy(stripped);
  const igSource = permalink ? NaMeInstagram.sourceHtml(permalink) : "";
  const igPlacement = permalink ? NaMeInstagram.placementHtml(post, permalink) : "";

  let media;
  const videoHtml = post.videoUrl ? buildPostVideo(post) : "";
  if (videoHtml) {
    media = videoHtml;
  } else if (galleryImages.length > 1) {
    media = buildPostGallery(galleryImages, post.title, lang);
  } else {
    const src = galleryImages[0] || post.imageUrl || "";
    const safeSrc = safeMediaUrl(src);
    media = `<img class="post__hero-img" src="${escapeAttr(globalThis.NaMeMedia?.img(safeSrc, 1600) ?? safeSrc)}"${globalThis.NaMeMedia?.srcsetAttr(safeSrc, "(max-width: 1280px) 100vw, 1280px") ?? ""} alt="${escapeHtml(post.title)}" fetchpriority="high" decoding="async" />`;
  }

  const datesHtml = buildPostDates(post, lang);

  root.innerHTML = `
    <article class="post${isExclusive ? " post--exclusive" : ""}">
      <div class="post__media">${media}</div>
      <div class="post__body">
        <div class="post__toolbar">${NaMePinOps.saveButton(NaMePinOps.storySnapshot(post, { showMeta: true }))}</div>
        ${post.meta ? `<p class="post__meta">${escapeHtml(post.meta)}</p>` : ""}
        <h1 class="post__title">${escapeHtml(post.title)}</h1>
        <p class="post__type${isExclusive ? " post__type--exclusive" : ""}">${escapeHtml(typeLabel)}</p>
        ${datesHtml}
        ${igSource}
        <div class="post__content">${contentHtml}</div>
        ${igPlacement}
      </div>
    </article>
  `;

  const gallery = root.querySelector(".post-gallery");
  if (gallery) initPostGallery(gallery);
  const plate = root.querySelector(".post__hero-img, .post-gallery__slide img");
  const reduced = motionReduced();
  if (plate && !reduced) {
    const name = plateTransitionName(post.slug);
    if (name) plate.style.viewTransitionName = name;
  }
  if (permalink) NaMeInstagram.mountEmbed(document);

  applyLoadedPostMeta(post);
  document.dispatchEvent(new CustomEvent("name:post-ready"));
}

const RELATED_LIMIT = 4;

// Same category rule as exclusiveCollectionName: "Fashion, Art — 02 Mar 2026" → "Fashion, Art".
function categoryLabel(meta) {
  const raw = String(meta ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const parts = raw.split(/\s+[—–-]\s+/);
  if (parts.length >= 2) {
    const tail = parts.slice(1).join(" — ").trim();
    if (/^\d/.test(tail) && /\d{4}/.test(tail)) return parts[0].trim();
  }
  return raw;
}

function categoryTokens(meta) {
  return categoryLabel(meta)
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function tagTokens(post) {
  const raw = post?.tags ?? post?.tag;
  if (raw == null || raw === "") return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  return list
    .map((item) => {
      if (item && typeof item === "object") return item.name || item.tag || item.label || "";
      return item;
    })
    .map((item) => String(item ?? "").trim().toLowerCase())
    .filter(Boolean);
}

function sharedCount(left, right) {
  if (!left.length || !right.length) return 0;
  const have = new Set(right);
  let count = 0;
  for (const token of new Set(left)) {
    if (have.has(token)) count += 1;
  }
  return count;
}

// Category and tags outrank type alone, so a fashion editorial beats an unrelated article.
function relatedScore(current, candidate) {
  let score = 0;
  if (current?.type && candidate?.type && current.type === candidate.type) score += 2;
  score += sharedCount(categoryTokens(current?.meta), categoryTokens(candidate?.meta)) * 3;
  score += sharedCount(tagTokens(current), tagTokens(candidate)) * 3;
  return score;
}

function publishedTime(post) {
  const value = Date.parse(post?.publishedAt || post?.published_at || "");
  return Number.isNaN(value) ? 0 : value;
}

function sameStory(a, b) {
  if (!a || !b) return false;
  const slugA = String(a.slug || "").trim();
  const slugB = String(b.slug || "").trim();
  if (slugA && slugB && slugA === slugB) return true;
  if (a.id != null && b.id != null && String(a.id) !== "" && String(a.id) === String(b.id)) return true;
  return false;
}

function selectRelatedPosts(current, catalog, limit = RELATED_LIMIT) {
  const requested = Number(limit);
  const cap = Number.isInteger(requested) && requested > 0 ? Math.min(requested, RELATED_LIMIT) : RELATED_LIMIT;
  const seen = new Set();
  const candidates = [];
  for (const item of Array.isArray(catalog) ? catalog : []) {
    if (!item || typeof item !== "object") continue;
    const slug = String(item.slug || "").trim();
    if (!slug || sameStory(item, current)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    candidates.push(item);
  }
  return candidates
    .map((item, index) => ({
      item,
      index,
      score: relatedScore(current, item),
      time: publishedTime(item),
    }))
    .sort((a, b) => b.score - a.score || b.time - a.time || a.index - b.index)
    .slice(0, cap)
    .map((row) => row.item);
}

function renderRelated(items) {
  const section = document.getElementById("post-related");
  const grid = document.getElementById("post-related-grid");
  if (!section || !grid) return;
  if (!items?.length || typeof NaMePinOps === "undefined") {
    section.hidden = true;
    grid.replaceChildren();
    return;
  }
  section.hidden = false;
  NaMePinOps.attach(grid, {
    kind: "story",
    toolbar: false,
    items,
    renderItem: (item) =>
      NaMePinOps.storyCardHtml(item, {
        cardClass: `card--${item.type || "article"}`,
        showMeta: true,
        showType: true,
      }),
  });
}

async function loadRelated(post) {
  const section = document.getElementById("post-related");
  const grid = document.getElementById("post-related-grid");
  if (!section || !grid) return;
  try {
    const posts = await NaMeAuth.fetchPosts({});
    relatedForPost = selectRelatedPosts(post, posts);
    renderRelated(relatedForPost);
  } catch {
    relatedForPost = null;
    section.hidden = true;
    grid.replaceChildren();
  }
}

function collectGalleryImages(coverUrl, bodyImages) {
  const images = [];
  const cover = coverUrl?.trim();
  if (cover) images.push(cover);
  for (const url of bodyImages) {
    const trimmed = url?.trim();
    if (trimmed && !images.includes(trimmed)) images.push(trimmed);
  }
  return images;
}

function extractImagesFromBody(html) {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  const urls = [];
  doc.querySelectorAll("figure img, .post__figure img, img").forEach((img) => {
    const src = img.getAttribute("src")?.trim();
    if (src && !urls.includes(src)) urls.push(src);
  });
  return urls;
}

function stripGalleryImagesFromBody(html) {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("figure, .post__figure").forEach((node) => {
    if (node.querySelector("img")) node.remove();
  });
  return doc.body.innerHTML.trim();
}

function tidyRole(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/[\s/|]+$/g, "")
    .trim();
}

function tidyHandles(value) {
  return String(value || "")
    .replace(/(@[A-Za-z0-9._]+)(?=@)/g, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseCreditLine(line) {
  const text = String(line || "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 160) return null;
  if (/https?:/i.test(text)) return null;
  if (/[.?!]/.test(text.slice(0, -1)) && !text.includes("@")) return null;

  const ig = text.match(/^(?:IG|Instagram)\s*[:：]\s*(.+)$/i);
  if (ig && ig[1].trim().length < 80) return { role: "IG", names: ig[1].trim(), attach: true };

  const at = text.match(/^([^@]{2,48}?)\s+((?:@\S+\s*)+)$/);
  if (at && !/[.?!]/.test(at[1])) {
    return { role: tidyRole(at[1]), names: tidyHandles(at[2]) };
  }

  const colon = text.match(/^([^:：]{2,42})\s*[:：]\s*(\S.{0,80})$/);
  if (colon && !/[.?!]$/.test(colon[1]) && tidyRole(colon[1]).split(/\s+/).length <= 6) {
    return { role: tidyRole(colon[1]), names: tidyHandles(colon[2]) };
  }
  return null;
}

function storyLines(root) {
  const lines = [];
  const walk = (node) => {
    if (node.nodeType === 3) {
      for (const line of node.textContent.split(/\n/)) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
      }
      return;
    }
    if (node.nodeType !== 1 || node.tagName === "BR") return;
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return lines;
}

// Post bodies are admin-written HTML, cleaned with DOMPurify (pinned, SRI-checked in post.html).
// On top of DOMPurify's defaults: no forms, frames, embeds or <style>; links and media may only use
// the URL schemes safeMediaUrl() accepts (plus mailto: links); target is kept only as _blank, with
// rel="noopener noreferrer".
const STORY_PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "frame", "frameset",
    "object", "embed", "meta", "link", "base", "template", "noscript", "portal"],
  FORBID_ATTR: ["srcdoc", "action", "formaction"],
  ADD_ATTR: ["target"],
  RETURN_DOM: true,
};
const STORY_URL_ATTRIBUTES = ["href", "src", "poster", "cite", "xlink:href", "background", "data"];

function storyPurifier() {
  const purify = globalThis.DOMPurify;
  if (!purify?.isSupported) return null;
  if (!purify.__nameStoryHooks) {
    purify.addHook("uponSanitizeAttribute", (node, data) => {
      const name = data.attrName;
      const value = String(data.attrValue || "").trim();
      if (name === "srcset") {
        data.keepAttr = value.split(",").every((part) => safeMediaUrl(part.trim().split(/\s+/)[0]));
      } else if (STORY_URL_ATTRIBUTES.includes(name)) {
        const isMailto = name === "href" && /^mailto:[^\u0000-\u001F\u007F]+$/i.test(value);
        data.keepAttr = isMailto || Boolean(safeMediaUrl(value));
      }
    });
    purify.addHook("afterSanitizeAttributes", (node) => {
      if (!node.hasAttribute?.("target")) return;
      if (node.tagName === "A" && node.getAttribute("target") === "_blank") {
        node.setAttribute("rel", "noopener noreferrer");
      } else {
        node.removeAttribute("target");
      }
    });
    purify.__nameStoryHooks = true;
  }
  return purify;
}

/**
 * Returns a detached <body> holding the cleaned story. Without DOMPurify (blocked or failed to
 * load) the story is shown as plain text rather than as unchecked HTML.
 */
function sanitizeStoryHtml(html) {
  const purify = storyPurifier();
  if (purify) return purify.sanitize(html, STORY_PURIFY_CONFIG);
  const text = new DOMParser().parseFromString(html, "text/html").body.textContent || "";
  const body = document.implementation.createHTMLDocument("").body;
  for (const line of text.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
    const p = body.ownerDocument.createElement("p");
    p.textContent = line;
    body.appendChild(p);
  }
  return body;
}

function formatStoryCopy(html) {
  const source = String(html || "");
  if (!source.trim()) return "";
  const body = sanitizeStoryHtml(source);
  globalThis.NaMeMedia?.optimizeImages(body, { width: 1200, sizes: "(max-width: 760px) 100vw, 760px" });
  const lines = storyLines(body);
  if (!lines.some((line) => parseCreditLine(line))) return body.innerHTML.trim();

  const parts = [];
  let credits = [];
  const flush = () => {
    if (!credits.length) return;
    const rows = credits
      .map(
        (row) =>
          `<div class="post-credits__row"><dt>${escapeHtml(row.role)}</dt><dd>${escapeHtml(row.names)}</dd></div>`
      )
      .join("");
    parts.push(`<dl class="post-credits">${rows}</dl>`);
    credits = [];
  };
  for (const line of lines) {
    const credit = parseCreditLine(line);
    if (credit) {
      if (credit.attach && credits.length) {
        credits[credits.length - 1].names = `${credits[credits.length - 1].names} · ${credit.names}`;
        continue;
      }
      credits.push({ role: credit.role, names: credit.names });
      continue;
    }
    flush();
    parts.push(`<p>${escapeHtml(line)}</p>`);
  }
  flush();
  return parts.join("");
}

/** Player for a story's video link: YouTube/Vimeo embed, native <video> for files, or a link out. */
function buildPostVideo(post) {
  const info = globalThis.NaMeMedia?.video(post.videoUrl) ?? { kind: "file", src: safeMediaUrl(post.videoUrl) };
  if (!info) return "";
  const title = escapeAttr(post.title || "Video");
  if (info.kind === "youtube" || info.kind === "vimeo") {
    return `<div class="post__embed"><iframe src="${escapeAttr(info.embed)}" title="${title}" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  }
  const poster = safeMediaUrl(post.imageUrl);
  const posterUrl = poster ? (globalThis.NaMeMedia?.img(poster, 1600) ?? poster) : "";
  if (info.kind === "file" && info.src) {
    return `<video class="post__video" controls playsinline preload="metadata"${posterUrl ? ` poster="${escapeAttr(posterUrl)}"` : ""} src="${escapeAttr(info.src)}"></video>`;
  }
  if (info.kind === "link") {
    const label = escapeHtml(NaMeI18n.t(NaMeI18n.getLang(), "watchVideo") || "Watch video");
    return `<a class="post__video-link" href="${escapeAttr(info.href)}" target="_blank" rel="noopener noreferrer">${posterUrl ? `<img class="post__hero-img" src="${escapeAttr(posterUrl)}" alt="${title}" />` : ""}<span>${label} ↗</span></a>`;
  }
  return "";
}

function buildPostGallery(images, title, lang) {
  const prevLabel = NaMeI18n.t(lang, "previous");
  const nextLabel = NaMeI18n.t(lang, "next");
  const slides = images
    .map(
      (url, i) => `
      <figure class="post-gallery__slide" data-index="${i}">
        <img src="${escapeAttr((globalThis.NaMeMedia?.img(url, 1600) ?? url))}"${globalThis.NaMeMedia?.srcsetAttr(url, "(max-width: 1280px) 100vw, 1280px") ?? ""} alt="${escapeHtml(title)} (${i + 1}/${images.length})" decoding="async"${i ? ' loading="lazy"' : ""} />
      </figure>`
    )
    .join("");
  const dots = images
    .map(
      (_, i) =>
        `<button type="button" class="post-gallery__dot${i === 0 ? " is-active" : ""}" data-go="${i}" aria-label="${i + 1} / ${images.length}"></button>`
    )
    .join("");

  return `
    <div class="post-gallery" data-count="${images.length}" tabindex="0">
      <div class="post-gallery__viewport">
        <div class="post-gallery__track">${slides}</div>
        <button type="button" class="post-gallery__nav post-gallery__nav--prev" aria-label="${escapeAttr(prevLabel)}">‹</button>
        <button type="button" class="post-gallery__nav post-gallery__nav--next" aria-label="${escapeAttr(nextLabel)}">›</button>
      </div>
      <div class="post-gallery__footer">
        <div class="post-gallery__dots" role="tablist">${dots}</div>
        <span class="post-gallery__counter" aria-live="polite">1 / ${images.length}</span>
      </div>
    </div>`;
}

function initPostGallery(gallery) {
  if (!gallery || gallery.dataset.bound) return;
  gallery.dataset.bound = "1";

  const track = gallery.querySelector(".post-gallery__track");
  const count = Number(gallery.dataset.count) || 0;
  if (!track || count <= 1) return;

  const dots = [...gallery.querySelectorAll(".post-gallery__dot")];
  const counter = gallery.querySelector(".post-gallery__counter");
  const viewport = gallery.querySelector(".post-gallery__viewport");
  let index = 0;

  function goTo(nextIndex) {
    index = ((nextIndex % count) + count) % count;
    track.style.transform = `translateX(-${index * 100}%)`;
    dots.forEach((dot, i) => {
      dot.classList.toggle("is-active", i === index);
      dot.setAttribute("aria-selected", i === index ? "true" : "false");
    });
    if (counter) counter.textContent = `${index + 1} / ${count}`;
  }

  gallery.querySelector(".post-gallery__nav--prev")?.addEventListener("click", (e) => {
    e.stopPropagation();
    goTo(index - 1);
  });
  gallery.querySelector(".post-gallery__nav--next")?.addEventListener("click", (e) => {
    e.stopPropagation();
    goTo(index + 1);
  });
  dots.forEach((dot) => {
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      goTo(Number(dot.dataset.go));
    });
  });

  viewport?.addEventListener("click", (e) => {
    if (e.target.closest(".post-gallery__nav, .post-gallery__dot")) return;
    const rect = viewport.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < rect.width * 0.25) goTo(index - 1);
    else if (x > rect.width * 0.75) goTo(index + 1);
  });

  let touchStartX = 0;
  gallery.addEventListener(
    "touchstart",
    (e) => {
      touchStartX = e.changedTouches[0].clientX;
    },
    { passive: true }
  );
  gallery.addEventListener(
    "touchend",
    (e) => {
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (Math.abs(dx) < 40) return;
      goTo(index + (dx < 0 ? 1 : -1));
    },
    { passive: true }
  );

  gallery.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      goTo(index - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      goTo(index + 1);
    }
  });
}

function buildPostDates(post, lang) {
  const locale = lang === "ko" ? "ko-KR" : lang === "it" ? "it-IT" : "en-US";
  const parts = [];

  if (post.contentDate) {
    const isFilm = post.type === "film" || post.type === "short";
    const label = NaMeI18n.t(lang, isFilm ? "postFilmedDate" : "postCreatedDate");
    parts.push(
      `<span class="post__date">${escapeHtml(label)} ${formatPostDate(post.contentDate, locale)}</span>`
    );
  }

  if (post.publishedAt) {
    const label = NaMeI18n.t(lang, "postPublishedDate");
    parts.push(
      `<span class="post__date">${escapeHtml(label)} ${formatPostDate(post.publishedAt, locale)}</span>`
    );
  }

  if (!parts.length) return "";
  return `<p class="post__dates">${parts.join('<span class="post__date-sep" aria-hidden="true">·</span>')}</p>`;
}

function formatPostDate(iso, locale) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" });
}

async function loadComments(slug) {
  const list = document.getElementById("comments-list");
  if (!list) return;
  const data = await NaMeAuth.fetchPostComments(slug);
  list.innerHTML = "";
  if (!data.comments.length) {
    list.innerHTML = '<p class="comments__empty" data-i18n="commentsEmpty">No comments yet. Be the first.</p>';
    NaMeI18n.apply(NaMeI18n.getLang());
    return;
  }
  for (const c of data.comments) {
    list.appendChild(renderComment(c, slug));
  }
}

function renderComment(comment, slug, isReply = false) {
  const el = document.createElement("div");
  el.className = "comment" + (isReply ? " comment--reply" : "");
  el.dataset.commentId = comment.id;
  const time = formatTime(comment.createdAt);
  const isAdmin = NaMeAuth.isAdmin();
  const isOwner =
    NaMeAuth.isLoggedIn() && NaMeAuth.getUser().id === comment.author.id;
  const canDelete = isOwner || isAdmin;
  const deleteLabel = isAdmin
    ? NaMeI18n.t(NaMeI18n.getLang(), "adminRemoveComment")
    : "Delete";
  const signatureHtml = comment.author.signature
    ? `<span class="comment__signature">${escapeHtml(comment.author.signature)}</span>`
    : "";

  el.innerHTML = `
    <div class="comment__avatar">${NaMeAuth.formatUserAvatarLink(comment.author, "user-avatar")}</div>
    <div class="comment__main">
      <div class="comment__head">
        <span class="comment__author-wrap">
          ${NaMeAuth.formatAuthorNameLink(comment.author, "comment__author")}
          ${signatureHtml}
        </span>
        <span class="comment__time">${time}</span>
      </div>
      <p class="comment__body">${escapeHtml(comment.body)}</p>
      <div class="comment__actions">
        <button type="button" class="comment__like${comment.liked ? " is-liked" : ""}" data-like="${comment.id}">
          ♥ <span>${comment.likeCount}</span>
        </button>
        ${!isReply ? `<button type="button" class="comment__reply" data-reply="${comment.id}">Reply</button>` : ""}
        ${canDelete ? `<button type="button" class="comment__delete${isAdmin ? " comment__delete--mod" : ""}" data-delete="${comment.id}">${escapeHtml(deleteLabel)}</button>` : ""}
      </div>
      <form class="comment__reply-form is-hidden" data-reply-form="${comment.id}">
        <input type="text" placeholder="Reply…" maxlength="500" required />
        <button type="submit" class="btn btn--primary btn--sm">Post</button>
      </form>
      <div class="comment__replies"></div>
    </div>
  `;

  el.querySelector("[data-like]")?.addEventListener("click", async () => {
    if (!NaMeAuth.isLoggedIn()) {
      NaMeAuth.openAuthModal("login");
      return;
    }
    const btn = el.querySelector("[data-like]");
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await NaMeAuth.togglePostCommentLike(comment.id);
      btn.classList.toggle("is-liked", res.liked);
      btn.querySelector("span").textContent = res.likeCount;
    } catch (err) {
      showCommentError(err);
    } finally {
      btn.disabled = false;
    }
  });

  el.querySelector("[data-reply]")?.addEventListener("click", () => {
    if (!NaMeAuth.isLoggedIn()) {
      NaMeAuth.openAuthModal("login");
      return;
    }
    el.querySelector(`[data-reply-form="${comment.id}"]`)?.classList.toggle("is-hidden");
  });

  el.querySelector(`[data-reply-form="${comment.id}"]`)?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const input = form.querySelector("input");
    const body = input?.value.trim();
    if (!body || form.dataset.busy) return;
    form.dataset.busy = "1";
    setFormDisabled(form, true);
    try {
      await NaMeAuth.createPostComment(slug, { body, parentId: comment.id });
      await authReady;
    await loadComments(slug);
    } catch (err) {
      showCommentError(err);
      setFormDisabled(form, false);
      delete form.dataset.busy;
    }
  });

  el.querySelector("[data-delete]")?.addEventListener("click", async () => {
    const btn = el.querySelector("[data-delete]");
    if (!btn || btn.disabled) return;
    const msg = NaMeAuth.isAdmin()
      ? NaMeI18n.t(NaMeI18n.getLang(), "adminRemoveCommentConfirm")
      : "Delete this comment?";
    if (!confirm(msg)) return;
    btn.disabled = true;
    try {
      if (NaMeAuth.isAdmin()) {
        await NaMeAuth.deleteAdminComment(comment.id);
      } else {
        await NaMeAuth.deletePostComment(comment.id);
      }
      await authReady;
    await loadComments(slug);
    } catch (err) {
      showCommentError(err);
      btn.disabled = false;
    }
  });

  const repliesEl = el.querySelector(".comment__replies");
  for (const r of comment.replies || []) {
    repliesEl.appendChild(renderComment(r, slug, true));
  }

  return el;
}

document.getElementById("comment-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!NaMeAuth.isLoggedIn()) {
    NaMeAuth.openAuthModal("login");
    return;
  }
  const form = e.target;
  if (form.dataset.busy) return;
  const slug = new URLSearchParams(location.search).get("slug");
  const input = form.querySelector("textarea");
  const body = input?.value.trim();
  if (!body) return;

  form.dataset.busy = "1";
  setFormDisabled(form, true);
  clearCommentError();
  try {
    await NaMeAuth.createPostComment(slug, { body });
    input.value = "";
    await authReady;
    await loadComments(slug);
  } catch (err) {
    showCommentError(err);
  } finally {
    setFormDisabled(form, false);
    delete form.dataset.busy;
  }
});

function setFormDisabled(form, disabled) {
  form.querySelectorAll("input, textarea, button").forEach((el) => {
    el.disabled = disabled;
  });
}

function commentErrorEl() {
  const form = document.getElementById("comment-form");
  if (!form) return null;
  let el = document.getElementById("comment-error");
  if (!el) {
    el = document.createElement("p");
    el.id = "comment-error";
    el.className = "comments__error";
    el.setAttribute("role", "alert");
    form.insertAdjacentElement("afterend", el);
  }
  return el;
}

function showCommentError(err) {
  const el = commentErrorEl();
  if (!el) return;
  el.textContent = err?.message || "Something went wrong. Please try again.";
  el.hidden = false;
}

function clearCommentError() {
  const el = document.getElementById("comment-error");
  if (el) {
    el.textContent = "";
    el.hidden = true;
  }
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s ?? "";
  return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function escapeAttr(s) {
  return escapeHtml(s);
}

/** Drops javascript:/vbscript: and other script-bearing schemes before a URL reaches src/poster. */
function safeMediaUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  // Browsers drop tabs/newlines inside URLs ("java\tscript:"), so never pass control characters through.
  if (/[\u0000-\u001F\u007F]/.test(raw)) return "";
  if (/^data:image\//i.test(raw)) return raw;
  try {
    const parsed = new URL(raw, location.href);
    return ["http:", "https:", "blob:"].includes(parsed.protocol) ? raw : "";
  } catch {
    return "";
  }
}

function formatTime(iso) {
  const d = new Date(iso);
  const diff = (Date.now() - d) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return d.toLocaleDateString();
}

if (typeof window !== "undefined") {
  window.NaMeRelated = { selectRelatedPosts };
  window.NaMeStoryCopy = { formatStoryCopy };
}
