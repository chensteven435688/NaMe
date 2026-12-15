/**
 * NaMe — client auth & API helpers
 * GitHub Pages: Supabase auth + data. Local npm start (port 8080): Express API.
 */
const NaMeAuth = (function () {
  let currentUser = null;
  const listeners = new Set();
  const AUTH_SNAPSHOT_KEY = "name-auth-snapshot";
  const MAX_POST_IMAGE_BYTES = 50 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_SUBMISSION_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;
  const MAX_SUBMISSION_FILE_BYTES = 50 * 1024 * 1024;
  const MAX_AVATAR_BYTES = 30 * 1024 * 1024;
  const POST_UPLOAD_MAX_EDGE = 2200;
  const POST_UPLOAD_QUALITY = 0.82;
  const IMAGE_EXTENSIONS = new Set([
    "jpg",
    "jpeg",
    "png",
    "webp",
    "gif",
    "heic",
    "heif",
    "avif",
    "bmp",
  ]);
  if (typeof window !== "undefined") window.NA_ME_DEV_BYPASS = false;
  let profileSaveLock = 0;

  async function compressImageFile(file, { maxEdge = POST_UPLOAD_MAX_EDGE, quality = POST_UPLOAD_QUALITY } = {}) {
    if (!(file instanceof File) || !file.type.startsWith("image/")) return file;
    if (/gif|svg|heic|heif/i.test(file.type)) return file;

    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      return file;
    }

    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > maxEdge ? maxEdge / longest : 1;
    if (scale >= 1 && file.size <= 500 * 1024) {
      bitmap.close();
      return file;
    }

    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const preferWebp = typeof canvas.toBlob === "function";
    const blob = await new Promise((resolve) => {
      if (!preferWebp) {
        resolve(null);
        return;
      }
      canvas.toBlob(
        (webp) => {
          if (webp && webp.size > 0) {
            resolve({ blob: webp, type: "image/webp", ext: "webp" });
            return;
          }
          canvas.toBlob(
            (jpeg) => resolve(jpeg ? { blob: jpeg, type: "image/jpeg", ext: "jpg" } : null),
            "image/jpeg",
            quality
          );
        },
        "image/webp",
        quality
      );
    });

    if (!blob?.blob || blob.blob.size >= file.size * 0.95) return file;
    const base = file.name.replace(/\.[^.]+$/, "") || "image";
    return new File([blob.blob], `${base}.${blob.ext}`, {
      type: blob.type,
      lastModified: Date.now(),
    });
  }

  function readAuthSnapshot() {
    try {
      if (typeof window !== "undefined" && window.__NAME_AUTH_SNAPSHOT__) {
        return window.__NAME_AUTH_SNAPSHOT__;
      }
      const raw = localStorage.getItem(AUTH_SNAPSHOT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  const cachedUser = readAuthSnapshot();
  if (cachedUser?.id) currentUser = cachedUser;

  function supabase() {
    return typeof NaMeSupabase !== "undefined" ? NaMeSupabase.getClient() : null;
  }

  function useSupabase() {
    const sb = supabase();
    if (!sb) return false;
    const host = window.location.hostname;
    const port = window.location.port;
    if ((host === "localhost" || host === "127.0.0.1") && port === "8080") return false;
    return true;
  }

  // Public reads follow the live magazine, including on the local server.
  function useLiveCatalog() {
    return Boolean(supabase());
  }

  function mapProfile(row, email) {
    if (!row) return null;
    return {
      id: row.id,
      email: row.email || email || "",
      displayName: row.display_name,
      avatarUrl: row.avatar_url || null,
      signature: row.signature || null,
      role: row.role,
    };
  }

  const PROFILE_PUBLIC_SELECT = "id, display_name, avatar_url, signature";
  // profiles.email and profiles.role are not readable by anon/authenticated. Members get their email
  // from their auth session and their own role from the my_role() function.
  const PROFILE_SELF_SELECT = "id, display_name, avatar_url, signature";

  /** The signed-in member's own role ("admin" | "member"), via a security-definer function. */
  async function fetchMyRole(sb, userId) {
    const { data, error } = await sb.rpc("my_role");
    if (!error) return data === "admin" ? "admin" : "member";
    // Before supabase/migration-hide-profile-role.sql runs, the function does not exist yet.
    if (error.code === "PGRST202") {
      const fallback = await sb.from("profiles").select("role").eq("id", userId).maybeSingle();
      if (!fallback.error && fallback.data) return fallback.data.role === "admin" ? "admin" : "member";
    }
    return "member";
  }

  function mapPublicAuthor(row, userId) {
    const profile = row?.profiles;
    const author = Array.isArray(profile) ? profile[0] : profile;
    return {
      id: userId || row?.user_id || author?.id,
      displayName: author?.display_name || row?.display_name || "Member",
      avatarUrl: author?.avatar_url || row?.avatar_url || null,
      signature: author?.signature || row?.signature || null,
    };
  }

  function escHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /** Drops javascript:/vbscript: and similar schemes before a URL is written into src/href. */
  function safeUrl(value) {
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

  function escUrlAttr(value) {
    return escHtml(safeUrl(value));
  }

  function mapPublicProfile(row) {
    if (!row) return null;
    return {
      id: row.id,
      displayName: row.display_name,
      avatarUrl: row.avatar_url || null,
      signature: row.signature || null,
    };
  }

  function memberProfilePath(userId) {
    if (!userId) return "#";
    if (isLoggedIn() && getUser()?.id === userId) {
      return typeof NaMeBase !== "undefined" ? NaMeBase.path("/profile.html") : "/profile.html";
    }
    const path = `/member.html?id=${encodeURIComponent(userId)}`;
    return typeof NaMeBase !== "undefined" ? NaMeBase.path(path) : path;
  }

  function formatUserAvatar(author, className = "user-avatar") {
    const name = author?.displayName || "Member";
    if (author?.avatarUrl) {
      return `<img class="${escHtml(className)}" src="${escUrlAttr((globalThis.NaMeMedia?.img(author.avatarUrl, 160) ?? author.avatarUrl))}" alt="${escHtml(name)}" loading="lazy" decoding="async" />`;
    }
    const initial = (name[0] || "?").toUpperCase();
    return `<span class="${escHtml(className)} user-avatar--initial" aria-hidden="true">${escHtml(initial)}</span>`;
  }

  function formatUserAvatarLink(author, className = "user-avatar") {
    const id = author?.id;
    if (!id) return formatUserAvatar(author, className);
    const name = author?.displayName || "Member";
    const avatar = formatUserAvatar(author, className);
    return `<a class="user-avatar-link" href="${escHtml(memberProfilePath(id))}" aria-label="${escHtml(name)}">${avatar}</a>`;
  }

  function formatAuthorNameLink(author, className = "author-name-link") {
    const id = author?.id;
    const name = author?.displayName || "Member";
    if (!id) return escHtml(name);
    return `<a class="${escHtml(className)}" href="${escHtml(memberProfilePath(id))}">${escHtml(name)}</a>`;
  }

  async function fetchPublicProfile(userId) {
    if (!userId) throw new Error("Member not found");

    if (useSupabase()) {
      const sb = supabase();
      if (!sb) throw new Error("Member not found");
      const { data, error } = await sb
        .from("profiles")
        .select(PROFILE_PUBLIC_SELECT)
        .eq("id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("Member not found");
      return { user: mapPublicProfile(data) };
    }

    const data = await request(`/api/users/${encodeURIComponent(userId)}`);
    return { user: data.user };
  }

  function mapPost(row) {
    if (!row) return null;
    const post = {
      id: row.id,
      slug: row.slug,
      type: row.type,
      title: row.title,
      meta: row.meta,
      imageUrl: row.image_url,
      body: row.body,
      videoUrl: row.video_url,
      section: row.section,
      featured: !!row.featured,
      publishedAt: row.published_at,
      contentDate: row.content_date,
    };
    if (row.tags != null && row.tags !== "") post.tags = row.tags;
    return post;
  }

  async function loadProfile(userId, email = "") {
    const sb = supabase();
    if (!sb) return null;

    const [{ data, error }, role] = await Promise.all([
      sb.from("profiles").select(PROFILE_SELF_SELECT).eq("id", userId).single(),
      fetchMyRole(sb, userId),
    ]);
    if (data) {
      currentUser = mapProfile({ ...data, role }, email);
      return currentUser;
    }

    if (error) console.warn("NaMe: could not load profile", error.message);

    const { data: authData } = await sb.auth.getUser();
    const user = authData?.user;
    if (user?.id === userId) {
      currentUser = {
        id: user.id,
        email: user.email || "",
        displayName:
          user.user_metadata?.display_name ||
          user.email?.split("@")[0] ||
          "Member",
        avatarUrl: null,
        signature: null,
        role: "member",
      };
      return currentUser;
    }
    return null;
  }

  function isAuthPage() {
    if (typeof window === "undefined") return false;
    const file = location.pathname.split("/").filter(Boolean).pop() || "";
    return file === "account.html";
  }

  function getReturnUrl() {
    const params = new URLSearchParams(location.search);
    const ret = params.get("return");
    if (ret) {
      try {
        if (/^https?:\/\//i.test(ret)) {
          const url = new URL(ret);
          if (url.origin === location.origin) {
            return url.pathname + url.search + url.hash;
          }
        } else if (!/[\u0000-\u001F\u007F\\]/.test(ret) && !/^\/\//.test(ret)) {
          // Browsers strip tabs/newlines and treat "\" as "/", so "/\tevil.com" or "/\evil.com"
          // would become "//evil.com" (another site). Reject those, then confirm the final origin.
          const path = ret.startsWith("/") ? ret : `/${ret}`;
          const local = typeof NaMeBase !== "undefined" ? NaMeBase.path(path) : path;
          if (new URL(local, location.origin).origin === location.origin) return local;
        }
      } catch {
        /* ignore */
      }
    }
    return typeof NaMeBase !== "undefined" ? NaMeBase.path("/") : "/";
  }

  function authPageUrl(tab = "login", returnTo) {
    const base =
      typeof NaMeBase !== "undefined" ? NaMeBase.path("/account.html") : "/account.html";
    const url = new URL(base, window.location.origin);
    if (tab === "register") url.searchParams.set("tab", "register");
    if (returnTo) url.searchParams.set("return", returnTo);
    return `${url.pathname}${url.search}`;
  }

  function completeAuthSuccess(form) {
    form.reset();
    clearAuthMessage();
    if (isAuthPage()) {
      if (!isLoggedIn()) return;
      window.location.replace(getReturnUrl());
      return;
    }
    closeAuthModal();
  }

  function absorbAuthHashRedirect() {
    if (typeof window === "undefined" || isAuthPage()) return;
    if (location.hash !== "#auth") return;
    const tab =
      new URLSearchParams(location.search).get("tab") === "register" ? "register" : "login";
    location.replace(authPageUrl(tab, `${location.pathname}${location.search}`));
  }

  absorbAuthHashRedirect();

  function apiBase() {
    if (typeof window.NA_ME_API_BASE === "string") return window.NA_ME_API_BASE;
    if (window.location.protocol === "file:") return "http://localhost:8080";
    if (typeof NaMeBase !== "undefined") return NaMeBase.getBase();
    return window.NA_ME_BASE || "";
  }

  async function request(path, options = {}) {
    const url = `${apiBase()}${path}`;
    const headers = { ...(options.headers || {}) };
    let body = options.body;
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(url, {
        ...options,
        headers,
        body,
        credentials: "include",
      });
    } catch {
      throw new Error(
        "Cannot reach the server. Run: cd server && npm start — then open http://localhost:8080"
      );
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 501) {
        throw new Error(
          "Wrong server on this port. Stop python http.server and run: cd server && npm start"
        );
      }
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function notify() {
    persistAuthSnapshot(currentUser);
    listeners.forEach((fn) => fn(currentUser));
    document.dispatchEvent(
      new CustomEvent("name:authchange", { detail: { user: currentUser } })
    );
    if (document.getElementById("auth-link") || document.getElementById("mobile-auth-link")) {
      updateAuthUI();
    }
  }

  function persistAuthSnapshot(user) {
    try {
      const root = document.documentElement;
      if (user) {
        const snap = {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl || null,
          role: user.role,
        };
        localStorage.setItem(AUTH_SNAPSHOT_KEY, JSON.stringify(snap));
        window.__NAME_AUTH_SNAPSHOT__ = snap;
        root.classList.add("auth-optimistic-early");
        root.classList.toggle("auth-optimistic-admin", user.role === "admin");
        root.style.setProperty(
          "--auth-user-label",
          `"${String(user.displayName || "Member").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
        );
      } else {
        localStorage.removeItem(AUTH_SNAPSHOT_KEY);
        delete window.__NAME_AUTH_SNAPSHOT__;
        root.classList.remove("auth-optimistic-early", "auth-optimistic-admin", "auth-ui-checked");
        root.style.removeProperty("--auth-user-label");
      }
    } catch {
      /* ignore */
    }
  }

  function markAuthUIReady() {
    document.documentElement.classList.add("auth-ui-checked");
  }

  async function absorbAuthCallback() {
    if (!useSupabase()) return;
    const sb = supabase();
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    if (code) {
      const { error } = await sb.auth.exchangeCodeForSession(code);
      if (error) throw error;
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }

  async function refresh() {
    if (useSupabase()) {
      try {
        await absorbAuthCallback();
      } catch (err) {
        // A stale or already-used ?code= in the URL must not log the visitor out;
        // the session check below is what decides auth state.
        console.warn("NaMe: auth callback could not be completed", err?.message || err);
      }

      try {
        const sb = supabase();
        const { data, error } = await sb.auth.getSession();
        if (error) throw error;
        if (data.session?.user) {
          await loadProfile(data.session.user.id, data.session.user.email);
        } else {
          currentUser = null;
        }
      } catch (err) {
        // Network/Supabase failure: keep the current snapshot rather than forcing a logout.
        console.warn("NaMe: could not verify session", err?.message || err);
      }
      notify();
      return currentUser;
    }

    try {
      const cfg = await request("/api/dev/config");
      if (typeof window !== "undefined") {
        window.NA_ME_DEV_BYPASS = !!cfg.bypassAuth;
      }
      const data = await request("/api/auth/me");
      currentUser = data.user;
    } catch {
      if (typeof window !== "undefined") window.NA_ME_DEV_BYPASS = false;
      currentUser = null;
    }
    notify();
    return currentUser;
  }

  function authT(key) {
    const lang = typeof NaMeI18n !== "undefined" ? NaMeI18n.getLang() : "en";
    return typeof NaMeI18n !== "undefined" ? NaMeI18n.t(lang, key) : key;
  }

  function getAuthRedirectUrl() {
    return typeof NaMeSupabase !== "undefined"
      ? NaMeSupabase.getAuthRedirectUrl()
      : `${window.location.origin}/auth/callback.html`;
  }

  /** Single-use Turnstile token for Supabase Auth, or undefined while CAPTCHA is switched off. */
  async function captchaTokenFor(target) {
    if (typeof NaMeCaptcha === "undefined" || !NaMeCaptcha.isEnabled()) return undefined;
    try {
      return await NaMeCaptcha.getToken(target);
    } catch {
      throw new Error(authT("authCaptchaFailed"));
    }
  }

  function isCaptchaError(error) {
    return /captcha/i.test(error?.message || "");
  }

  async function resendConfirmationEmail(email, { captchaTarget } = {}) {
    if (!email?.trim()) {
      throw new Error(authT("authResendNeedEmail"));
    }
    if (!useSupabase()) {
      throw new Error("Email confirmation is only available on the live site.");
    }
    const sb = supabase();
    const captchaToken = await captchaTokenFor(captchaTarget);
    const { error } = await sb.auth.resend({
      type: "signup",
      email: email.trim(),
      options: { emailRedirectTo: getAuthRedirectUrl(), captchaToken },
    });
    if (error) throw new Error(isCaptchaError(error) ? authT("authCaptchaFailed") : error.message);
  }

  /**
   * Emails a password-reset link (to auth/callback.html). Supabase answers the same for unknown
   * addresses, and so does this function: only CAPTCHA and rate-limit problems are reported, so the
   * form never reveals whether an email has an account.
   */
  async function requestPasswordReset(email, { captchaTarget } = {}) {
    const cleaned = String(email || "").trim();
    if (!cleaned) throw new Error(authT("authResendNeedEmail"));
    if (!useSupabase()) throw new Error(authT("authResetUnavailable"));
    const sb = supabase();
    const captchaToken = await captchaTokenFor(captchaTarget);
    const { error } = await sb.auth.resetPasswordForEmail(cleaned, {
      redirectTo: getAuthRedirectUrl(),
      captchaToken,
    });
    if (!error) return;
    if (isCaptchaError(error)) throw new Error(authT("authCaptchaFailed"));
    if (error.status === 429 || /rate limit/i.test(error.message || "")) {
      throw new Error(authT("authResetRateLimited"));
    }
    console.warn("NaMe: password reset request failed", error.code || error.status);
  }

  function mapSignUpError(error) {
    const msg = error?.message || "Registration failed. Please try again.";
    if (isCaptchaError(error)) {
      return authT("authCaptchaFailed");
    }
    if (/rate limit/i.test(msg)) {
      return authT("authRateLimited");
    }
    if (/already registered|already exists|user already/i.test(msg)) {
      return authT("authAlreadyRegistered");
    }
    return msg;
  }

  async function register(email, password, displayName, options = {}) {
    const { subscribe = false, captchaTarget } = options;
    if (!displayName?.trim()) {
      throw new Error("Display name required");
    }
    if (password.length < 8) {
      throw new Error("Password must be at least 8 characters");
    }

    if (useSupabase()) {
      const sb = supabase();
      const captchaToken = await captchaTokenFor(captchaTarget);
      const { data, error } = await sb.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: {
            display_name: displayName.trim(),
            newsletter_opt_in: !!subscribe,
          },
          emailRedirectTo: getAuthRedirectUrl(),
          captchaToken,
        },
      });
      if (error) throw new Error(mapSignUpError(error));
      if (data.session?.user) {
        await loadProfile(data.session.user.id, data.session.user.email);
        notify();
        return { user: currentUser };
      }
      if (data.user) {
        return { needsConfirmation: true, email: email.trim() };
      }
      throw new Error("Registration failed. Please try again.");
    }

    const data = await request("/api/auth/register", {
      method: "POST",
      body: { email, password, displayName },
    });
    currentUser = data.user;
    notify();
    return { user: currentUser };
  }

  async function login(email, password, { captchaTarget } = {}) {
    if (useSupabase()) {
      const sb = supabase();
      const captchaToken = await captchaTokenFor(captchaTarget);
      const { data, error } = await sb.auth.signInWithPassword({
        email: email.trim(),
        password,
        options: { captchaToken },
      });
      if (error) {
        if (isCaptchaError(error)) {
          throw new Error(authT("authCaptchaFailed"));
        }
        if (/confirm/i.test(error.message)) {
          throw new Error(authT("authEmailNotConfirmed"));
        }
        throw new Error(error.message);
      }
      if (!data.session?.user) {
        throw new Error("Could not establish session. Please try again.");
      }
      await loadProfile(data.session.user.id, data.session.user.email);
      if (!currentUser) {
        throw new Error("Could not load your profile. Please try again.");
      }
      notify();
      return currentUser;
    }

    const data = await request("/api/auth/login", {
      method: "POST",
      body: { email, password },
    });
    currentUser = data.user;
    notify();
    return currentUser;
  }

  async function logout() {
    try {
      sessionStorage.removeItem("name-admin-ok");
    } catch {
      /* ignore */
    }
    if (useSupabase()) {
      const sb = supabase();
      await sb.auth.signOut();
      currentUser = null;
      notify();
      return;
    }

    await request("/api/auth/logout", { method: "POST" });
    currentUser = null;
    notify();
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function isAdmin() {
    if (typeof window !== "undefined" && window.NA_ME_DEV_BYPASS) return true;
    return currentUser?.role === "admin";
  }

  function isLoggedIn() {
    if (typeof window !== "undefined" && window.NA_ME_DEV_BYPASS) return true;
    return !!currentUser;
  }

  function getUser() {
    return currentUser;
  }

  async function fetchPosts(query = {}) {
    if (useLiveCatalog()) {
      const sb = supabase();
      // Feeds and carousels render a handful of these; the cap keeps the archive
      // from being downloaded in full on every page load as the magazine grows.
      let q = sb
        .from("posts")
        .select("*")
        .order("published_at", { ascending: false })
        .limit(200);
      if (query.type) q = q.eq("type", query.type);
      if (query.section) {
        if (query.section === "latest") {
          q = q.or("section.eq.latest,section.is.null");
        } else {
          q = q.eq("section", query.section);
        }
      }
      if (query.featured === "1" || query.featured === 1) q = q.eq("featured", true);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return (data || []).map(mapPost);
    }

    const params = new URLSearchParams(query);
    const data = await request(`/api/posts?${params}`);
    return data.posts;
  }

  const SEARCH_PAGE_SIZE = 12;
  const SEARCH_MAX_PAGE = 50;

  function clampSearchLimit(limit) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1) return SEARCH_PAGE_SIZE;
    return Math.min(n, SEARCH_MAX_PAGE);
  }

  function searchTypeList(value) {
    if (value === undefined || value === null || value === "") return null;
    const source = Array.isArray(value) ? value : String(value).split(",");
    return source.map((type) => String(type).trim()).filter(Boolean);
  }

  // PostgREST splits or() on commas and treats % _ * as wildcards.
  // Quoted values keep spaces; reserved characters are dropped so the filter stays exact.
  function postgrestIlikeOr(term) {
    const cleaned = String(term || "")
      .trim()
      .replace(/[%_*\\",().:]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) return "";
    const pattern = `"%${cleaned}%"`;
    return `title.ilike.${pattern},meta.ilike.${pattern},type.ilike.${pattern},body.ilike.${pattern}`;
  }

  /**
   * Archive search. Pages through the live Supabase catalog, or the Express
   * list when that client is absent. This does not use the 200-row catalog cap.
   */
  async function searchPosts(query = {}) {
    const q = String(query.q || "").trim();
    const limit = clampSearchLimit(query.limit);
    const offset = Math.max(0, Number.parseInt(query.offset, 10) || 0);
    const types = searchTypeList(query.types);

    if (useLiveCatalog()) {
      if (q && !postgrestIlikeOr(q)) return { posts: [], total: 0, limit, offset };
      if (types && !types.length) return { posts: [], total: 0, limit, offset };
      const sb = supabase();
      let catalog = sb.from("posts").select("*", { count: "exact" });
      if (types?.length) catalog = catalog.in("type", types);
      if (query.type) catalog = catalog.eq("type", query.type);
      if (q) catalog = catalog.or(postgrestIlikeOr(q));
      const { data, error, count } = await catalog
        .order("published_at", { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw new Error(error.message);
      return {
        posts: (data || []).map(mapPost),
        total: count ?? (data || []).length,
        limit,
        offset,
      };
    }

    const params = new URLSearchParams();
    if (q) params.set("q", q);
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    if (types) {
      if (!types.length) return { posts: [], total: 0, limit, offset };
      params.set("types", types.join(","));
    }
    if (query.type) params.set("type", query.type);
    const data = await request(`/api/posts?${params}`);
    return {
      posts: data.posts || [],
      total: Number.isFinite(Number(data.total)) ? Number(data.total) : (data.posts || []).length,
      limit: data.limit ?? limit,
      offset: data.offset ?? offset,
    };
  }

  /** type + section only, used to hide empty public sections. */
  async function fetchPostIndex() {
    if (useLiveCatalog()) {
      const sb = supabase();
      const { data, error } = await sb.from("posts").select("type, section");
      if (error) throw new Error(error.message);
      return data || [];
    }

    const posts = await fetchPosts({});
    return posts.map((post) => ({ type: post.type, section: post.section }));
  }

  function publishedSections(rows) {
    const types = new Set((rows || []).map((row) => row.type));
    const editorialSections = new Set(
      (rows || [])
        .filter((row) => row.type === "editorial")
        .map((row) => row.section || "latest")
    );
    return {
      exclusive: types.has("exclusive"),
      article: types.has("article"),
      editorial: types.has("editorial"),
      magazine: editorialSections.has("popular"),
      film: types.has("film"),
      short: types.has("short"),
      artists: types.has("artists"),
    };
  }

  async function fetchPost(slug) {
    if (useLiveCatalog()) {
      const sb = supabase();
      const { data, error } = await sb
        .from("posts")
        .select("*")
        .eq("slug", slug)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("Not found");
      return mapPost(data);
    }

    const data = await request(`/api/posts/${encodeURIComponent(slug)}`);
    return data.post;
  }

  const SUBMISSION_MEDIA = [
    "photography",
    "design",
    "film",
    "writing",
    "visual-art",
    "other",
  ];

  function mapSubmission(row) {
    if (!row) return null;
    const post = row.posts;
    const postSlug = Array.isArray(post) ? post[0]?.slug : post?.slug;
    return {
      id: row.id,
      title: row.title,
      medium: row.medium,
      description: row.description,
      fileUrl: row.file_url,
      fileName: row.file_name,
      fileMime: row.file_mime,
      bodyFiles: parseSubmissionBodyFiles(row.body_files),
      status: row.status,
      postId: row.post_id,
      postSlug: postSlug || null,
      adminNote: row.admin_note,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
    };
  }

  const IMAGE_SUBMISSION_MEDIA = new Set(["photography", "design", "visual-art"]);

  function parseSubmissionBodyFiles(raw) {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.filter((f) => f?.url);
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((f) => f?.url) : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  function bodyFigureHtml(url, alt = "") {
    // alt comes from the uploader's filename, so it must be fully escaped, not just quote-stripped.
    return `<figure class="post__figure"><img src="${escUrlAttr(url)}" alt="${escHtml(alt)}" loading="lazy" /></figure>`;
  }

  function buildBodyFiguresFromFiles(files) {
    return parseSubmissionBodyFiles(files)
      .filter((f) => f.mime?.startsWith("image/") || !f.mime)
      .map((f) => bodyFigureHtml(f.url, f.name || ""))
      .join("\n");
  }

  function submissionStats(rows) {
    const stats = { total: 0, pending: 0, published: 0, rejected: 0 };
    for (const row of rows) {
      stats.total += 1;
      if (stats[row.status] !== undefined) stats[row.status] += 1;
    }
    return stats;
  }

  function isAllowedSubmissionFile(file) {
    if (!file) return false;
    return (
      /^image\//.test(file.type) ||
      file.type === "application/pdf" ||
      /^video\//.test(file.type)
    );
  }

  async function fetchMySubmissions() {
    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data, error } = await sb
        .from("submissions")
        .select("*, posts(slug)")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);

      const submissions = await withSignedSubmissionFiles(sb, (data || []).map(mapSubmission));
      return { submissions, stats: submissionStats(submissions) };
    }

    return request("/api/submissions/mine");
  }

  async function createSubmission(formData) {
    const title = formData.get("title")?.toString().trim() || "";
    const medium = formData.get("medium")?.toString() || "";
    const description = formData.get("description")?.toString().trim() || "";
    const file = formData.get("file");
    const cover = formData.get("cover");
    const bodyImages = formData.getAll("bodyImages").filter((f) => f instanceof File && f.size > 0);

    if (!title) throw new Error("Title required");
    if (!SUBMISSION_MEDIA.includes(medium)) throw new Error("Select a valid medium");

    const isImageMedium = IMAGE_SUBMISSION_MEDIA.has(medium);
    const primaryFile = isImageMedium ? cover || file : file || cover;

    if (!primaryFile || !(primaryFile instanceof File) || !primaryFile.size) {
      throw new Error(
        isImageMedium ? "Upload a cover image" : "Upload a file (image, PDF, or video)"
      );
    }
    if (!isAllowedSubmissionFile(primaryFile)) {
      throw new Error("Allowed file types: images, PDF, or video");
    }
    if (isImageMedium) {
      if (!/^image\//.test(primaryFile.type)) {
        throw new Error("Cover must be an image");
      }
      for (const img of bodyImages) {
        if (!/^image\//.test(img.type)) {
          throw new Error("Gallery images must be images");
        }
        if (img.size > MAX_SUBMISSION_FILE_BYTES) {
          throw new Error("Each gallery image must be 50 MB or smaller");
        }
      }
    }
    if (/^video\//.test(primaryFile.type)) {
      if (primaryFile.size > MAX_SUBMISSION_VIDEO_BYTES) {
        throw new Error("Video must be 4 GB or smaller");
      }
    } else if (primaryFile.size > MAX_SUBMISSION_FILE_BYTES) {
      throw new Error("Image or PDF must be 50 MB or smaller");
    }

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      async function uploadSubmissionFile(uploadFile) {
        const ext = uploadFile.name.includes(".")
          ? uploadFile.name.split(".").pop()
          : "bin";
        const objectPath = `${user.id}/${crypto.randomUUID()}.${ext.replace(/[^a-zA-Z0-9]/g, "")}`;
        const { error: uploadError } = await sb.storage
          .from("submissions")
          .upload(objectPath, uploadFile, { contentType: uploadFile.type, upsert: false });
        if (uploadError) throw new Error(writeErrorMessage(uploadError));
        // The bucket is private: this URL only names the file (RLS checks its shape on insert).
        // Viewers get signed links from withSignedSubmissionFiles().
        const { data: urlData } = sb.storage.from("submissions").getPublicUrl(objectPath);
        return {
          url: urlData.publicUrl,
          name: uploadFile.name,
          mime: uploadFile.type,
        };
      }

      const [coverUpload, ...bodyFiles] = await Promise.all([
        uploadSubmissionFile(primaryFile),
        ...bodyImages.map((img) => uploadSubmissionFile(img)),
      ]);

      const { data, error } = await sb
        .from("submissions")
        .insert({
          user_id: user.id,
          title,
          medium,
          description: description || null,
          file_url: coverUpload.url,
          file_name: coverUpload.name,
          file_mime: coverUpload.mime,
          body_files: bodyFiles,
          status: "pending",
        })
        .select("*")
        .single();
      if (error) throw new Error(writeErrorMessage(error));

      const [submission] = await withSignedSubmissionFiles(sb, [mapSubmission(data)]);
      return { submission };
    }

    const outbound = new FormData();
    outbound.set("title", title);
    outbound.set("medium", medium);
    if (description) outbound.set("description", description);
    if (isImageMedium) {
      outbound.set("cover", primaryFile);
      for (const img of bodyImages) outbound.append("bodyImages", img);
    } else {
      outbound.set("file", primaryFile);
    }
    return request("/api/submissions", { method: "POST", body: outbound });
  }

  function mapAdminSubmission(row) {
    const submission = mapSubmission(row);
    const profile = row.profiles;
    const author = Array.isArray(profile) ? profile[0] : profile;
    if (author) {
      submission.author = {
        id: author.id,
        displayName: author.display_name,
        email: author.email,
      };
    }
    return submission;
  }

  function submissionStatusCounts(submissions) {
    const counts = { pending: 0, published: 0, rejected: 0 };
    for (const s of submissions) {
      if (counts[s.status] !== undefined) counts[s.status] += 1;
    }
    return counts;
  }

  function slugifyTitle(text) {
    const raw = String(text || "").trim();
    const latin = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");
    if (latin) return latin;
    if (!raw) return "post";
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = (hash * 31 + raw.charCodeAt(i)) >>> 0;
    }
    return `post-${hash.toString(36)}`;
  }

  async function uniquePostSlug(sb, title) {
    let base = slugifyTitle(title);
    let slug = base;
    let n = 2;
    while (true) {
      const { data } = await sb.from("posts").select("id").eq("slug", slug).maybeSingle();
      if (!data) return slug;
      slug = `${base}-${n++}`;
    }
  }

  function escapeHtml(text) {
    return String(text ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function buildPublishedPostBody(row) {
    let body = row.description?.trim()
      ? `<p>${escapeHtml(row.description.trim())}</p>`
      : `<p>${escapeHtml(row.title)}</p>`;
    const figures = buildBodyFiguresFromFiles(row.body_files);
    if (figures) body += `\n${figures}`;
    if (row.file_mime === "application/pdf") {
      body += `<p><a href="${escUrlAttr(row.file_url)}" target="_blank" rel="noopener">View submitted PDF</a></p>`;
    }
    return body;
  }

  const SUBMISSIONS_PUBLIC_PREFIX = `${
    typeof NaMeSupabase !== "undefined" ? NaMeSupabase.getUrl() : ""
  }/storage/v1/object/public/submissions/`;


  function ownedSubmissionStoragePath(fileUrl, ownerId) {
    if (!ownerId || typeof fileUrl !== "string") return null;
    const prefix = `${SUBMISSIONS_PUBLIC_PREFIX}${ownerId}/`;
    if (!fileUrl.startsWith(prefix)) return null;
    let path;
    try {
      path = decodeURIComponent(fileUrl.slice(SUBMISSIONS_PUBLIC_PREFIX.length));
    } catch {
      return null;
    }
    if (!path.startsWith(`${ownerId}/`) || /(^|\/)\.\.(\/|$)|[?#\\]/.test(path)) return null;
    return path;
  }

  /** Storage path inside the private `submissions` bucket, or null for any other URL. */
  function submissionStoragePath(fileUrl) {
    if (typeof fileUrl !== "string" || !fileUrl.startsWith(SUBMISSIONS_PUBLIC_PREFIX)) return null;
    let path;
    try {
      path = decodeURIComponent(fileUrl.slice(SUBMISSIONS_PUBLIC_PREFIX.length));
    } catch {
      return null;
    }
    if (!path || /(^|\/)\.\.(\/|$)|[?#\\]/.test(path)) return null;
    return path;
  }

  const SUBMISSION_LINK_SECONDS = 60 * 60;
  const PUBLISHED_SUBMISSIONS_BUCKET = "published-submissions";

  /**
   * The `submissions` bucket is private, so the stored URLs only identify files. Swap them for
   * short-lived signed links the current viewer is allowed to open (owner or admin, enforced by RLS).
   */
  async function withSignedSubmissionFiles(sb, submissions) {
    const list = (submissions || []).filter(Boolean);
    const paths = new Set();
    for (const s of list) {
      for (const url of [s.fileUrl, ...(s.bodyFiles || []).map((f) => f.url)]) {
        const path = submissionStoragePath(url);
        if (path) paths.add(path);
      }
    }
    if (!paths.size) return submissions;

    const { data, error } = await sb.storage
      .from("submissions")
      .createSignedUrls([...paths], SUBMISSION_LINK_SECONDS);
    if (error) {
      console.warn("NaMe: could not sign submission files", error.message);
      return submissions;
    }
    const signed = new Map((data || []).filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
    const sign = (url) => signed.get(submissionStoragePath(url)) || url;
    for (const s of list) {
      s.fileUrl = sign(s.fileUrl);
      s.bodyFiles = (s.bodyFiles || []).map((f) => ({ ...f, url: sign(f.url) }));
    }
    return submissions;
  }

  /**
   * Copies a submission's files from the private bucket into the public `published-submissions`
   * bucket and returns a copy of the row that points at the public copies. Files outside the
   * submitter's own folder are dropped.
   */
  async function copySubmissionFilesForPost(sb, row) {
    const copied = new Map();
    async function publish(url) {
      const source = ownedSubmissionStoragePath(url, row.user_id);
      if (!source) return null;
      if (copied.has(source)) return copied.get(source);
      const target = `${row.id}/${source.split("/").pop()}`;
      const { error } = await sb.storage
        .from("submissions")
        .copy(source, target, { destinationBucket: PUBLISHED_SUBMISSIONS_BUCKET });
      if (error && !/exist/i.test(error.message || "")) {
        throw new Error(`Could not publish the submitted file: ${error.message}`);
      }
      const { data } = sb.storage.from(PUBLISHED_SUBMISSIONS_BUCKET).getPublicUrl(target);
      copied.set(source, data.publicUrl);
      return data.publicUrl;
    }

    const fileUrl = await publish(row.file_url);
    if (!fileUrl) throw new Error("This submission's file is not in the member's folder.");
    const bodyFiles = [];
    for (const file of parseSubmissionBodyFiles(row.body_files)) {
      const url = await publish(file.url);
      if (url) bodyFiles.push({ ...file, url });
    }
    return { ...row, file_url: fileUrl, body_files: bodyFiles };
  }

  function publishedSubmissionStoragePath(url) {
    const prefix = `${SUBMISSIONS_PUBLIC_PREFIX.replace(/submissions\/$/, "")}${PUBLISHED_SUBMISSIONS_BUCKET}/`;
    if (typeof url !== "string" || !url.startsWith(prefix)) return null;
    try {
      const path = decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0]);
      return path && !/(^|\/)\.\.(\/|$)/.test(path) ? path : null;
    } catch {
      return null;
    }
  }

  /** Fills `row.profiles.email` via an admin-only RPC; emails stay blank if it is unavailable. */
  async function attachAdminEmails(sb, rows) {
    const ids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
    if (!ids.length) return rows;
    const { data, error } = await sb.rpc("admin_profile_emails", { ids });
    if (error) {
      console.warn("NaMe: could not load member emails", error.message);
      return rows;
    }
    const emailById = new Map((data || []).map((r) => [r.id, r.email]));
    for (const row of rows) {
      const profile = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
      if (profile) profile.email = emailById.get(row.user_id) || "";
    }
    return rows;
  }

  async function fetchAdminSubmissions() {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { data, error } = await sb
        .from("submissions")
        .select("*, profiles!user_id(id, display_name), posts(slug)")
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw new Error(error.message);

      await attachAdminEmails(sb, data || []);
      const submissions = await withSignedSubmissionFiles(sb, (data || []).map(mapAdminSubmission));
      return { submissions, counts: submissionStatusCounts(submissions) };
    }

    return request("/api/admin/submissions");
  }

  async function updateSubmission(id, { status, adminNote } = {}) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      const patch = {
        reviewed_at: new Date().toISOString(),
        reviewed_by: user?.id || null,
      };
      if (status) patch.status = status;
      if (adminNote !== undefined) patch.admin_note = adminNote || null;

      const { data, error } = await sb
        .from("submissions")
        .update(patch)
        .eq("id", id)
        .select("*, profiles!user_id(id, display_name), posts(slug)")
        .single();
      if (error) throw new Error(error.message);

      const [submission] = await withSignedSubmissionFiles(sb, [mapAdminSubmission(data)]);
      return { submission };
    }

    return request(`/api/admin/submissions/${id}`, {
      method: "PATCH",
      body: { status, adminNote },
    });
  }

  async function publishSubmission(id, { type, section, meta } = {}) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      const { data: row, error: fetchError } = await sb
        .from("submissions")
        .select("*")
        .eq("id", id)
        .single();
      if (fetchError) throw new Error(fetchError.message);
      if (!row) throw new Error("Submission not found");
      if (row.status === "published" && row.post_id) {
        throw new Error("Already published");
      }

      const allowedTypes = ["article", "editorial", "film", "short", "artists"];
      const postType = allowedTypes.includes(type) ? type : "article";
      const isVideo = row.file_mime?.startsWith("video/");
      const isImage = row.file_mime?.startsWith("image/");
      // Member uploads stay private; the post uses public copies made only at publish time.
      const publicRow = await copySubmissionFilesForPost(sb, row);
      const slug = await uniquePostSlug(sb, row.title);
      const now = new Date().toISOString();

      const { data: post, error: postError } = await sb
        .from("posts")
        .insert({
          slug,
          type: postType,
          title: row.title,
          meta: meta || `${row.medium} — submission`,
          image_url: isImage ? publicRow.file_url : null,
          body: buildPublishedPostBody(publicRow),
          video_url: isVideo ? publicRow.file_url : null,
          section: section || "latest",
          featured: false,
          author_id: row.user_id,
          published_at: now,
        })
        .select("id, slug, type, title")
        .single();
      if (postError) throw new Error(postError.message);

      const { data: submission, error: subError } = await sb
        .from("submissions")
        .update({
          status: "published",
          post_id: post.id,
          reviewed_at: now,
          reviewed_by: user?.id || null,
        })
        .eq("id", id)
        .select("*, profiles!user_id(id, display_name), posts(slug)")
        .single();
      if (subError) throw new Error(subError.message);

      const [signedSubmission] = await withSignedSubmissionFiles(sb, [mapAdminSubmission(submission)]);
      return { post, submission: signedSubmission };
    }

    return request(`/api/admin/submissions/${id}/publish`, {
      method: "POST",
      body: { type, section, meta },
    });
  }

  async function deleteSubmission(id) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { data: row, error: fetchError } = await sb
        .from("submissions")
        .select("user_id, file_url, body_files")
        .eq("id", id)
        .single();
      if (fetchError) throw new Error(fetchError.message);

      const { error } = await sb.from("submissions").delete().eq("id", id);
      if (error) throw new Error(error.message);

      // Only remove files inside the submitter's own folder: body_files is member-supplied,
      // and an admin's delete must never reach another member's uploads.
      const paths = [];
      const ownPath = (url) => ownedSubmissionStoragePath(url, row?.user_id);
      const coverPath = ownPath(row?.file_url);
      if (coverPath) paths.push(coverPath);
      for (const file of parseSubmissionBodyFiles(row?.body_files)) {
        const bodyPath = ownPath(file.url);
        if (bodyPath) paths.push(bodyPath);
      }
      if (paths.length) {
        await sb.storage.from("submissions").remove(paths);
      }

      return { ok: true };
    }

    return request(`/api/admin/submissions/${id}`, { method: "DELETE" });
  }

  const POST_TYPES = ["article", "editorial", "film", "short", "exclusive", "artists"];
  const POST_SECTIONS = new Set(["latest", "popular"]);

  function normalizePostSection(type, section) {
    const raw = section?.toString().trim() || "";
    if (POST_SECTIONS.has(raw)) return raw;
    if (type === "exclusive") return null;
    return "latest";
  }

  function fileExtension(name) {
    const parts = String(name || "").split(".");
    return parts.length > 1 ? parts.pop().toLowerCase() : "";
  }

  function isImageUpload(file) {
    if (!file || !file.size) return false;
    if (file.type && /^image\//.test(file.type)) return true;
    return IMAGE_EXTENSIONS.has(fileExtension(file.name));
  }

  function imageContentType(file) {
    if (file.type && /^image\//.test(file.type)) return file.type;
    const ext = fileExtension(file.name);
    const map = {
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      webp: "image/webp",
      gif: "image/gif",
      heic: "image/heic",
      heif: "image/heif",
      avif: "image/avif",
      bmp: "image/bmp",
    };
    return map[ext] || "image/jpeg";
  }

  /** The database refuses writes past a member's rate limit with SQLSTATE PT429 (HTTP 429). */
  function isRateLimitError(error) {
    return error?.code === "PT429" || /rate limit reached/i.test(error?.message || "");
  }

  function writeErrorMessage(error) {
    return isRateLimitError(error) ? authT("actionRateLimited") : error?.message || "Request failed";
  }

  function mapSupabaseWriteError(error, context = "save") {
    const msg = error?.message || "Request failed";
    if (isRateLimitError(error)) return authT("actionRateLimited");
    if (/permission denied|row-level security|not authorized|jwt/i.test(msg)) {
      return "Could not save — your session may have expired. Log out, log in again, then try again.";
    }
    if (/bucket not found/i.test(msg)) {
      if (context === "avatar") {
        return "Avatar storage is not set up. Run supabase/storage-avatars.sql in the Supabase SQL editor.";
      }
      return "Image storage is not set up. Run the matching supabase/storage-*.sql file in the Supabase SQL editor.";
    }
    return msg;
  }

  async function requireSupabaseAuth() {
    const sb = supabase();
    if (!sb) throw new Error("Supabase is not configured");

    let { data: userData, error: userError } = await sb.auth.getUser();
    if (userError || !userData?.user) {
      const { data: refreshed, error: refreshError } = await sb.auth.refreshSession();
      if (refreshError) throw new Error(mapSupabaseWriteError(refreshError));
      if (!refreshed.session?.user) {
        throw new Error("Your session expired. Please log in again.");
      }
      userData = { user: refreshed.session.user };
    }

    await loadProfile(userData.user.id, userData.user.email);
    return { sb, user: userData.user };
  }

  async function requireSupabaseAdmin() {
    const ctx = await requireSupabaseAuth();
    if (!isAdmin()) throw new Error("Admin access required");
    return ctx;
  }

  function avatarStoragePath(imageUrl) {
    if (!imageUrl) return null;
    const marker = "/avatars/";
    const idx = imageUrl.indexOf(marker);
    if (idx === -1) return null;
    let path = decodeURIComponent(imageUrl.slice(idx + marker.length));
    const q = path.indexOf("?");
    if (q !== -1) path = path.slice(0, q);
    return path;
  }

  function isProfileSaveLocked() {
    return profileSaveLock > 0;
  }

  async function runProfileSaveLocked(fn) {
    profileSaveLock += 1;
    try {
      return await fn();
    } finally {
      profileSaveLock -= 1;
    }
  }

  async function uploadMyProfileAvatar(file) {
    if (!isLoggedIn()) throw new Error("Log in required");
    if (!useSupabase()) return null;
    if (!file?.size) return null;
    return runProfileSaveLocked(async () => {
      const { sb, user } = await requireSupabaseAuth();
      return uploadProfileAvatar(sb, user.id, file);
    });
  }

  async function uploadProfileAvatar(sb, userId, file) {
    if (!isImageUpload(file)) {
      throw new Error("Profile picture must be an image file (JPG, PNG, WEBP, HEIC, etc.)");
    }
    if (file.size > MAX_AVATAR_BYTES) {
      throw new Error("Profile picture must be 30 MB or smaller");
    }

    const ext = fileExtension(file.name) || "jpg";
    const safeExt = ext.replace(/[^a-zA-Z0-9]/g, "") || "jpg";
    const objectPath = `${userId}/avatar.${safeExt}`;
    const contentType = imageContentType(file);
    const { error: uploadError } = await sb.storage
      .from("avatars")
      .upload(objectPath, file, { contentType, upsert: true });
    if (uploadError) throw new Error(mapSupabaseWriteError(uploadError, "avatar"));

    const { data: urlData } = sb.storage.from("avatars").getPublicUrl(objectPath);
    return `${urlData.publicUrl}?v=${Date.now()}`;
  }

  async function updateMyProfile({
    displayName,
    signature,
    avatarFile,
    avatarUrl,
    removeAvatar,
  } = {}) {
    if (!isLoggedIn()) throw new Error("Log in required");

    if (displayName !== undefined && !displayName?.trim()) {
      throw new Error("Display name required");
    }
    if (signature !== undefined && signature.length > 160) {
      throw new Error("Signature must be 160 characters or fewer");
    }

    if (useSupabase()) {
      return runProfileSaveLocked(async () => {
        const { sb, user } = await requireSupabaseAuth();
        const { data: row, error: fetchError } = await sb
          .from("profiles")
          .select("avatar_url, display_name, signature")
          .eq("id", user.id)
          .single();
        if (fetchError) throw new Error(fetchError.message);

        let avatar_url = row?.avatar_url || null;
        const wantsAvatarChange =
          removeAvatar || !!avatarUrl || (avatarFile && avatarFile.size > 0);

        if (removeAvatar) {
          const oldPath = avatarStoragePath(avatar_url);
          if (oldPath) await sb.storage.from("avatars").remove([oldPath]);
          avatar_url = null;
        } else if (avatarUrl) {
          avatar_url = avatarUrl;
        } else if (avatarFile && avatarFile.size > 0) {
          if (!isImageUpload(avatarFile)) {
            throw new Error("Profile picture must be an image file (JPG, PNG, WEBP, HEIC, etc.)");
          }
          avatar_url = await uploadProfileAvatar(sb, user.id, avatarFile);
        }

        const patch = {
          display_name: (displayName ?? row.display_name ?? "").trim(),
          signature:
            signature !== undefined ? signature.trim() || null : row.signature ?? null,
        };
        if (wantsAvatarChange) {
          patch.avatar_url = avatar_url;
        }

        const { data, error } = await sb
          .from("profiles")
          .update(patch)
          .eq("id", user.id)
          .select(PROFILE_SELF_SELECT)
          .single();
        if (error) throw new Error(mapSupabaseWriteError(error, "avatar"));

        currentUser = mapProfile(
          { ...data, role: currentUser?.role || (await fetchMyRole(sb, user.id)) },
          currentUser?.email || user.email
        );
        if (wantsAvatarChange && !removeAvatar && !currentUser?.avatarUrl) {
          throw new Error(
            "Photo uploaded but your profile did not update. Log out, log in again, then try once more."
          );
        }
        notify();
        return { user: currentUser };
      });
    }

    const fd = new FormData();
    if (displayName !== undefined) fd.append("displayName", displayName.trim());
    if (signature !== undefined) fd.append("signature", signature.trim());
    if (removeAvatar) fd.append("removeAvatar", "1");
    if (avatarFile && avatarFile instanceof File && avatarFile.size > 0) {
      fd.append("avatar", avatarFile);
    }
    const data = await request("/api/auth/profile", { method: "PATCH", body: fd });
    currentUser = data.user;
    notify();
    return data;
  }

  function postImageStoragePath(imageUrl) {
    if (!imageUrl) return null;
    const marker = "/post-images/";
    const idx = imageUrl.indexOf(marker);
    if (idx === -1) return null;
    return decodeURIComponent(imageUrl.slice(idx + marker.length));
  }

  async function resolvePostImageUrl(formData, sb = supabase()) {
    const file = formData.get("image");
    const imageUrl = formData.get("imageUrl")?.toString().trim() || "";

    if (file && file instanceof File && file.size > 0) {
      if (!/^image\//.test(file.type)) {
        throw new Error("Cover image must be an image file");
      }
      if (file.size > MAX_POST_IMAGE_BYTES) {
        throw new Error("Image must be 50 MB or smaller");
      }

      if (!sb) throw new Error("Supabase is not configured");
      const uploadFile = await compressImageFile(file);
      const ext = uploadFile.name.includes(".") ? uploadFile.name.split(".").pop() : "jpg";
      const objectPath = `posts/${crypto.randomUUID()}.${ext.replace(/[^a-zA-Z0-9]/g, "")}`;
      const { error: uploadError } = await sb.storage
        .from("post-images")
        .upload(objectPath, uploadFile, { contentType: uploadFile.type, upsert: false });
      if (uploadError) throw new Error(mapSupabaseWriteError(uploadError));

      const { data: urlData } = sb.storage.from("post-images").getPublicUrl(objectPath);
      return urlData.publicUrl;
    }

    return imageUrl || null;
  }

  function parseContentDate(value) {
    const raw = value?.toString().trim() || "";
    if (!raw) return null;
    const parsed = new Date(`${raw}T12:00:00`);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
  }

  async function uploadPostBodyImage(file) {
    if (!isAdmin()) throw new Error("Admin access required");
    if (!file || !(file instanceof File) || file.size === 0) {
      throw new Error("Choose an image file");
    }
    if (!/^image\//.test(file.type)) {
      throw new Error("Body image must be an image file");
    }
    if (file.size > MAX_POST_IMAGE_BYTES) {
      throw new Error("Image must be 50 MB or smaller");
    }

    if (useSupabase()) {
      const { sb } = await requireSupabaseAdmin();
      const uploadFile = await compressImageFile(file);
      const ext = uploadFile.name.includes(".") ? uploadFile.name.split(".").pop() : "jpg";
      const objectPath = `posts/body/${crypto.randomUUID()}.${ext.replace(/[^a-zA-Z0-9]/g, "")}`;
      const { error: uploadError } = await sb.storage
        .from("post-images")
        .upload(objectPath, uploadFile, { contentType: uploadFile.type, upsert: false });
      if (uploadError) throw new Error(mapSupabaseWriteError(uploadError));

      const { data: urlData } = sb.storage.from("post-images").getPublicUrl(objectPath);
      return urlData.publicUrl;
    }

    const fd = new FormData();
    fd.append("image", file);
    const res = await request("/api/admin/upload-post-image", { method: "POST", body: fd });
    return res.url;
  }

  const EXCLUSIVE_UNCATEGORIZED = "__uncategorized__";
  const EXCLUSIVE_META_MAX = 80;

  function exclusiveCollectionName(meta) {
    const raw = String(meta ?? "").replace(/\s+/g, " ").trim();
    if (!raw) return "";
    const parts = raw.split(/\s+[—–-]\s+/);
    if (parts.length >= 2) {
      const tail = parts.slice(1).join(" — ").trim();
      if (/^\d/.test(tail) && /\d{4}/.test(tail)) return parts[0].trim();
    }
    return raw;
  }

  function isMissingExclusiveMetaTable(error) {
    const msg = `${error?.message || ""} ${error?.code || ""}`;
    return /exclusive_metas|post_metas|schema cache|does not exist|could not find the table|PGRST205/i.test(msg);
  }

  function metaCatalogTable(scope) {
    return scope === "exclusive" ? "exclusive_metas" : "post_metas";
  }

  function metaCatalogPath(scope) {
    return scope === "exclusive" ? "/api/exclusive/metas" : "/api/post-metas";
  }

  async function fetchMetaCatalog(scope) {
    const table = metaCatalogTable(scope);
    if (useLiveCatalog()) {
      const sb = supabase();
      const { data, error } = await sb
        .from(table)
        .select("id, name, created_at")
        .order("created_at", { ascending: true });
      if (error) {
        if (isMissingExclusiveMetaTable(error)) return [];
        throw new Error(error.message);
      }
      return (data || []).map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
      }));
    }

    const data = await request(metaCatalogPath(scope));
    return data.metas || [];
  }

  async function createMetaCatalog(scope, name) {
    const cleaned = exclusiveCollectionName(name);
    if (!cleaned) throw new Error("Meta name required");
    if (cleaned.length > EXCLUSIVE_META_MAX) {
      throw new Error("Meta name must be 80 characters or fewer");
    }
    if (cleaned.toLowerCase() === EXCLUSIVE_UNCATEGORIZED) {
      throw new Error("Choose a different meta name");
    }

    const existing = (await fetchMetaCatalog(scope)).find(
      (meta) => meta.name.toLowerCase() === cleaned.toLowerCase()
    );
    if (existing) return { name: existing.name, created: false };

    if (useSupabase()) {
      const sb = supabase();
      const { data, error } = await sb
        .from(metaCatalogTable(scope))
        .insert({ name: cleaned })
        .select("id, name, created_at")
        .single();
      if (error) {
        if (/duplicate|unique/i.test(error.message)) return { name: cleaned, created: false };
        if (isMissingExclusiveMetaTable(error)) {
          const file =
            scope === "exclusive" ? "supabase/exclusive-metas.sql" : "supabase/post-metas.sql";
          throw new Error(
            `Meta collections are not set up yet. Run ${file} in the Supabase SQL editor, then try again.`
          );
        }
        throw new Error(error.message);
      }
      return { name: data.name, created: true };
    }

    const data = await request(metaCatalogPath(scope), {
      method: "POST",
      body: { name: cleaned },
    });
    return { name: data.meta.name, created: !!data.created };
  }

  function fetchExclusiveMetas() {
    return fetchMetaCatalog("exclusive");
  }

  function createExclusiveMeta(name) {
    return createMetaCatalog("exclusive", name);
  }

  function fetchPostMetas() {
    return fetchMetaCatalog("post");
  }

  function createPostMeta(name) {
    return createMetaCatalog("post", name);
  }

  function saveMetaForType(type, name) {
    return type === "exclusive" ? createExclusiveMeta(name) : createPostMeta(name);
  }

  async function deleteExclusiveMeta(name) {
    const cleaned = exclusiveCollectionName(name);
    if (!cleaned) throw new Error("Meta name required");
    const posts = await fetchPosts({ type: "exclusive" });
    const used = posts.some(
      (post) => exclusiveCollectionName(post.meta).toLowerCase() === cleaned.toLowerCase()
    );
    if (used) throw new Error("This meta still has posts.");

    const existing = (await fetchExclusiveMetas()).find(
      (meta) => meta.name.toLowerCase() === cleaned.toLowerCase()
    );
    if (!existing) return { ok: true };

    if (useSupabase()) {
      const sb = supabase();
      const { error } = await sb.from("exclusive_metas").delete().eq("id", existing.id);
      if (error) throw new Error(error.message);
      return { ok: true };
    }

    return request(`/api/exclusive/metas?name=${encodeURIComponent(existing.name)}`, {
      method: "DELETE",
    });
  }

  function stampInstagramForm(formData) {
    if (!formData || typeof formData.has !== "function" || !formData.has("instagramUrl")) return;
    const url = formData.get("instagramUrl");
    const body = formData.get("body")?.toString() || "";
    if (typeof NaMeInstagram !== "undefined") {
      formData.set("body", NaMeInstagram.applyMarker(body, url));
    }
    formData.delete("instagramUrl");
  }

  async function createPost(formData) {
    stampInstagramForm(formData);
    const type = formData.get("type")?.toString() || "";
    const title = formData.get("title")?.toString().trim() || "";
    const rawMeta = formData.get("meta")?.toString().trim() || "";
    const meta = exclusiveCollectionName(rawMeta) || null;
    const body = formData.get("body")?.toString().trim() || "";
    const videoUrl = formData.get("videoUrl")?.toString().trim() || null;
    const section = normalizePostSection(type, formData.get("section"));
    const featuredVal = formData.get("featured");
    const featured = featuredVal === "1" || featuredVal === "true" || featuredVal === true;
    const contentDate = parseContentDate(formData.get("contentDate"));

    if (!type || !title) throw new Error("Type and title required");
    if (!POST_TYPES.includes(type)) throw new Error("Invalid type");

    if (useSupabase()) {
      const { sb, user } = await requireSupabaseAdmin();
      const imageUrl = await resolvePostImageUrl(formData, sb);
      if (!imageUrl) throw new Error("Add a cover image or image URL");

      const slug = await uniquePostSlug(sb, title);
      const now = new Date().toISOString();

      const { data, error } = await sb
        .from("posts")
        .insert({
          slug,
          type,
          title,
          meta,
          image_url: imageUrl,
          body: body || `<p>${escapeHtml(title)}</p>`,
          video_url: videoUrl,
          section,
          featured,
          author_id: user.id,
          content_date: contentDate,
          published_at: now,
        })
        .select("*")
        .single();
      if (error) throw new Error(mapSupabaseWriteError(error));

      if (meta) {
        try {
          await saveMetaForType(type, meta);
        } catch (metaError) {
          if (!isMissingExclusiveMetaTable(metaError)) {
            console.warn("NaMe: could not save meta collection", metaError.message);
          }
        }
      }

      return { post: mapPost(data) };
    }

    if (!isAdmin()) throw new Error("Admin access required");
    formData.set("section", section ?? "");
    formData.set("meta", meta || "");
    return request("/api/posts", { method: "POST", body: formData });
  }

  async function deletePost(id) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { data: row, error: fetchError } = await sb
        .from("posts")
        .select("image_url, video_url")
        .eq("id", id)
        .single();
      if (fetchError) throw new Error(fetchError.message);

      const { error } = await sb.from("posts").delete().eq("id", id);
      if (error) throw new Error(error.message);

      const storagePath = postImageStoragePath(row?.image_url);
      if (storagePath) {
        await sb.storage.from("post-images").remove([storagePath]);
      }
      const publishedPaths = [row?.image_url, row?.video_url]
        .map(publishedSubmissionStoragePath)
        .filter(Boolean);
      if (publishedPaths.length) {
        await sb.storage.from(PUBLISHED_SUBMISSIONS_BUCKET).remove(publishedPaths);
      }

      return { ok: true };
    }

    return request(`/api/posts/${id}`, { method: "DELETE" });
  }

  function mapAdminUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
    };
  }

  function mapPostComment(row, liked = false) {
    const profile = row.profiles;
    const author = Array.isArray(profile) ? profile[0] : profile;
    const likes = row.comment_likes;
    const likeCount = Array.isArray(likes)
      ? likes[0]?.count ?? 0
      : likes?.count ?? 0;

    return {
      id: row.id,
      postId: row.post_id,
      parentId: row.parent_id,
      body: row.body,
      createdAt: row.created_at,
      author: mapPublicAuthor(row, row.user_id),
      likeCount,
      liked,
    };
  }

  function buildPostCommentTree(rows, likedSet) {
    const comments = rows.map((row) => mapPostComment(row, likedSet.has(row.id)));
    const top = comments.filter((c) => !c.parentId);
    const byParent = {};
    for (const c of comments) {
      if (c.parentId) {
        if (!byParent[c.parentId]) byParent[c.parentId] = [];
        byParent[c.parentId].push(c);
      }
    }
    for (const t of top) {
      t.replies = byParent[t.id] || [];
    }
    return top;
  }

  async function fetchPostCommentLikedSet(commentIds, userId) {
    if (!userId || !commentIds.length) return new Set();
    const sb = supabase();
    const { data, error } = await sb
      .from("comment_likes")
      .select("comment_id")
      .eq("user_id", userId)
      .in("comment_id", commentIds);
    if (error) throw new Error(error.message);
    return new Set((data || []).map((row) => row.comment_id));
  }

  async function fetchPostComments(slug) {
    if (useLiveCatalog()) {
      const sb = supabase();
      const { data: post, error: postError } = await sb
        .from("posts")
        .select("id")
        .eq("slug", slug)
        .maybeSingle();
      if (postError) throw new Error(postError.message);
      if (!post) throw new Error("Post not found");

      const { data, error } = await sb
        .from("comments")
        .select("*, profiles!user_id(id, display_name, avatar_url, signature), comment_likes(count)")
        .eq("post_id", post.id)
        .order("created_at", { ascending: true });
      if (error) throw new Error(error.message);

      const user = getUser();
      const ids = (data || []).map((row) => row.id);
      const likedSet = await fetchPostCommentLikedSet(ids, user?.id);
      return { comments: buildPostCommentTree(data || [], likedSet) };
    }

    return request(`/api/posts/${encodeURIComponent(slug)}/comments`);
  }

  async function createPostComment(slug, { body, parentId } = {}) {
    if (!body?.trim()) throw new Error("Comment required");

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: post, error: postError } = await sb
        .from("posts")
        .select("id")
        .eq("slug", slug)
        .maybeSingle();
      if (postError) throw new Error(postError.message);
      if (!post) throw new Error("Post not found");

      if (parentId) {
        const { data: parent, error: parentError } = await sb
          .from("comments")
          .select("id, parent_id")
          .eq("id", parentId)
          .eq("post_id", post.id)
          .maybeSingle();
        if (parentError) throw new Error(parentError.message);
        if (!parent) throw new Error("Invalid parent comment");
        if (parent.parent_id) throw new Error("Replies only one level deep");
      }

      const { data, error } = await sb
        .from("comments")
        .insert({
          post_id: post.id,
          user_id: user.id,
          parent_id: parentId || null,
          body: body.trim(),
        })
        .select("*, profiles!user_id(id, display_name, avatar_url, signature), comment_likes(count)")
        .single();
      if (error) throw new Error(writeErrorMessage(error));

      return { comment: mapPostComment(data, false) };
    }

    return request(`/api/posts/${encodeURIComponent(slug)}/comments`, {
      method: "POST",
      body: { body, parentId },
    });
  }

  async function togglePostCommentLike(commentId) {
    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: existing, error: existingError } = await sb
        .from("comment_likes")
        .select("comment_id")
        .eq("user_id", user.id)
        .eq("comment_id", commentId)
        .maybeSingle();
      if (existingError) throw new Error(existingError.message);

      if (existing) {
        const { error } = await sb
          .from("comment_likes")
          .delete()
          .eq("user_id", user.id)
          .eq("comment_id", commentId);
        if (error) throw new Error(error.message);
      } else {
        const { error } = await sb.from("comment_likes").insert({
          user_id: user.id,
          comment_id: commentId,
        });
        if (error) throw new Error(error.message);
      }

      const { count, error: countError } = await sb
        .from("comment_likes")
        .select("*", { count: "exact", head: true })
        .eq("comment_id", commentId);
      if (countError) throw new Error(countError.message);

      return { likeCount: count ?? 0, liked: !existing };
    }

    return request(`/api/comments/${commentId}/like`, { method: "POST" });
  }

  async function deletePostComment(commentId) {
    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: row, error: fetchError } = await sb
        .from("comments")
        .select("user_id")
        .eq("id", commentId)
        .single();
      if (fetchError) throw new Error(fetchError.message);
      if (row.user_id !== user.id && !isAdmin()) {
        throw new Error("Not allowed");
      }

      const { error } = await sb
        .from("comments")
        .delete()
        .or(`id.eq.${commentId},parent_id.eq.${commentId}`);
      if (error) throw new Error(error.message);
      return { ok: true };
    }

    return request(`/api/comments/${commentId}`, { method: "DELETE" });
  }

  function mapAdminComment(row) {
    const profile = row.profiles;
    const post = row.posts;
    const author = Array.isArray(profile) ? profile[0] : profile;
    const postRow = Array.isArray(post) ? post[0] : post;
    const likes = row.comment_likes;
    const likeCount = Array.isArray(likes)
      ? likes[0]?.count ?? 0
      : likes?.count ?? 0;

    return {
      id: row.id,
      body: row.body,
      createdAt: row.created_at,
      parentId: row.parent_id,
      postId: row.post_id,
      postTitle: postRow?.title || "",
      postSlug: postRow?.slug || "",
      author: {
        id: author?.id || row.user_id,
        displayName: author?.display_name || "Member",
        email: author?.email || "",
      },
      likeCount,
    };
  }

  async function fetchAdminStats() {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const [postsRes, usersRes, commentsRes, rolesRes] = await Promise.all([
        sb.from("posts").select("type"),
        sb.from("profiles").select("id", { count: "exact", head: true }),
        sb.from("comments").select("*", { count: "exact", head: true }),
        // Roles are admin-only data: read them through the admin function, not the table.
        sb.rpc("admin_list_profiles"),
      ]);

      if (postsRes.error) throw new Error(postsRes.error.message);
      if (usersRes.error) throw new Error(usersRes.error.message);
      if (commentsRes.error) throw new Error(commentsRes.error.message);
      if (rolesRes.error) throw new Error(rolesRes.error.message);

      const postsByType = {};
      for (const row of postsRes.data || []) {
        postsByType[row.type] = (postsByType[row.type] || 0) + 1;
      }

      const users = usersRes.count ?? 0;
      const roles = rolesRes.data || [];
      const members = roles.filter((r) => r.role === "member").length;
      const admins = roles.filter((r) => r.role === "admin").length;

      return {
        posts: (postsRes.data || []).length,
        users,
        comments: commentsRes.count ?? 0,
        members,
        admins,
        postsByType,
      };
    }

    return request("/api/admin/stats");
  }

  async function fetchAdminUsers() {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      let { data, error } = await sb.rpc("admin_list_profiles");
      if (error?.code === "PGRST202") {
        ({ data, error } = await sb
          .from("profiles")
          .select("*")
          .order("created_at", { ascending: false }));
      }
      if (error) throw new Error(error.message);
      return { users: (data || []).map(mapAdminUser) };
    }

    return request("/api/admin/users");
  }

  async function updateAdminUser(id, { role, displayName } = {}) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const me = getUser();
      if (me?.id === id && role && role !== "admin") {
        throw new Error("Cannot demote yourself");
      }

      const patch = {};
      if (role !== undefined) {
        if (!["admin", "member"].includes(role)) throw new Error("Invalid role");
        patch.role = role;
      }
      if (displayName?.trim()) patch.display_name = displayName.trim();

      const { data, error } = await sb
        .from("profiles")
        .update(patch)
        .eq("id", id)
        .select("id, display_name, created_at")
        .single();
      if (error) throw new Error(error.message);
      return { user: mapAdminUser({ ...data, role: patch.role }) };
    }

    return request(`/api/admin/users/${id}`, {
      method: "PATCH",
      body: { role, displayName },
    });
  }

  async function deleteAdminUser(id) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { error } = await sb.rpc("admin_delete_user", { target_id: id });
      if (error) throw new Error(error.message);
      return { ok: true };
    }

    return request(`/api/admin/users/${id}`, { method: "DELETE" });
  }

  async function fetchAdminComments() {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { data, error } = await sb
        .from("comments")
        .select(
          "*, profiles!user_id(id, display_name), posts(title, slug), comment_likes(count)"
        )
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw new Error(error.message);
      await attachAdminEmails(sb, data || []);
      return { comments: (data || []).map(mapAdminComment) };
    }

    return request("/api/admin/comments");
  }

  async function deleteAdminComment(id) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { error: childError } = await sb
        .from("comments")
        .delete()
        .eq("parent_id", id);
      if (childError) throw new Error(childError.message);

      const { error } = await sb.from("comments").delete().eq("id", id);
      if (error) throw new Error(error.message);
      return { ok: true };
    }

    return request(`/api/admin/comments/${id}`, { method: "DELETE" });
  }

  async function fetchAdminPost(id) {
    if (!isAdmin()) throw new Error("Admin access required");

    if (useSupabase()) {
      const sb = supabase();
      const { data, error } = await sb.from("posts").select("*").eq("id", id).single();
      if (error) throw new Error(error.message);
      return { post: mapPost(data) };
    }

    return request(`/api/admin/posts/${id}`);
  }

  async function updatePost(id, formData) {
    if (!isAdmin()) throw new Error("Admin access required");
    stampInstagramForm(formData);

    const type = formData.get("type")?.toString() || "";
    const title = formData.get("title")?.toString().trim() || "";
    const meta = formData.has("meta")
      ? exclusiveCollectionName(formData.get("meta")) || null
      : undefined;
    if (formData.has("meta")) formData.set("meta", meta || "");
    const body = formData.get("body")?.toString().trim() || "";
    const videoUrl = formData.get("videoUrl")?.toString().trim() || null;
    const sectionRaw = formData.has("section") ? formData.get("section") : undefined;
    const newSlug = formData.get("slug")?.toString().trim() || "";
    const featuredVal = formData.get("featured");
    const featured = featuredVal === "1" || featuredVal === "true" || featuredVal === true;
    const imageUrlField = formData.get("imageUrl")?.toString().trim() || "";
    const contentDate = formData.has("contentDate")
      ? parseContentDate(formData.get("contentDate"))
      : undefined;

    if (useSupabase()) {
      const { sb } = await requireSupabaseAdmin();
      const { data: row, error: fetchError } = await sb
        .from("posts")
        .select("*")
        .eq("id", id)
        .single();
      if (fetchError) throw new Error(fetchError.message);

      let image_url = row.image_url;
      const file = formData.get("image");
      if (file && file instanceof File && file.size > 0) {
        image_url = await resolvePostImageUrl(formData, sb);
      } else if (formData.has("imageUrl")) {
        image_url = imageUrlField || null;
      }

      const postType = type || row.type;
      const section =
        sectionRaw !== undefined ? normalizePostSection(postType, sectionRaw) : row.section;

      let slug = row.slug;
      if (newSlug) {
        const normalized = newSlug.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
        if (normalized && normalized !== row.slug) {
          const { data: existing } = await sb
            .from("posts")
            .select("id")
            .eq("slug", normalized)
            .neq("id", id)
            .maybeSingle();
          if (existing) throw new Error("Slug already in use");
          slug = normalized;
        }
      } else if (!row.slug && title) {
        // Only mint a slug when the post has none. Regenerating it on every title
        // edit would silently 404 every link already shared for this post.
        slug = await uniquePostSlug(sb, title);
      }

      const patch = {
        type: postType,
        title: title || row.title,
        meta: meta !== undefined ? meta : row.meta,
        body: body || row.body,
        video_url: formData.has("videoUrl") ? videoUrl : row.video_url,
        section,
        featured,
        image_url,
        slug,
      };
      if (contentDate !== undefined) {
        patch.content_date = contentDate;
      }

      const { data, error } = await sb
        .from("posts")
        .update(patch)
        .eq("id", id)
        .select("*")
        .single();
      if (error) throw new Error(mapSupabaseWriteError(error));

      if (meta) {
        try {
          await saveMetaForType(postType, meta);
        } catch (metaError) {
          if (!isMissingExclusiveMetaTable(metaError)) {
            console.warn("NaMe: could not save meta collection", metaError.message);
          }
        }
      }

      return { post: mapPost(data) };
    }

    return request(`/api/admin/posts/${id}`, { method: "PATCH", body: formData });
  }

  function mapCommunityPost(row, userId, liked = false) {
    const profile = row.profiles;
    const author = Array.isArray(profile) ? profile[0] : profile;
    const likesEmbed = row.community_likes;
    const commentsEmbed = row.community_comments;
    const likeCount = Array.isArray(likesEmbed)
      ? likesEmbed[0]?.count ?? 0
      : likesEmbed?.count ?? row.like_count ?? 0;
    const commentCount = Array.isArray(commentsEmbed)
      ? commentsEmbed[0]?.count ?? 0
      : commentsEmbed?.count ?? row.comment_count ?? 0;

    return {
      id: row.id,
      title: row.title,
      caption: row.caption,
      imageUrl: row.image_url,
      imageHash: row.image_hash || null,
      sortOrder: row.sort_order ?? null,
      isHidden: !!row.is_hidden,
      createdAt: row.created_at,
      author: mapPublicAuthor(row, row.user_id),
      likeCount,
      commentCount,
      liked: !!liked,
    };
  }

  function normalizeImageUrl(url) {
    if (!url) return "";
    return String(url).split("?")[0].trim();
  }

  function dedupeCommunityPosts(posts) {
    const seen = new Set();
    return (posts || []).filter((post) => {
      const key = post.imageHash || normalizeImageUrl(post.imageUrl);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function isMissingColumnError(error) {
    const msg = error?.message || "";
    return msg.includes("does not exist") || error?.code === "42703";
  }

  function sortCommunityRows(a, b) {
    const aOrder = a.sort_order ?? Number.MAX_SAFE_INTEGER;
    const bOrder = b.sort_order ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  }

  function preparePublicCommunityRows(rows) {
    return (rows || []).filter((row) => !row.is_hidden).sort(sortCommunityRows);
  }

  function prepareAdminCommunityRows(rows) {
    return (rows || []).slice().sort(sortCommunityRows);
  }

  async function querySupabaseCommunityRows(sb, { memberId } = {}) {
    let query = sb
      .from("community_posts")
      .select(COMMUNITY_POST_SELECT)
      .order("created_at", { ascending: false })
      .limit(200);
    if (memberId) query = query.eq("user_id", memberId);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return memberId ? preparePublicCommunityRows(data) : preparePublicCommunityRows(data);
  }

  async function countSupabaseCommunityPosts(sb) {
    let res = await sb
      .from("community_posts")
      .select("*", { count: "exact", head: true })
      .eq("is_hidden", false);
    if (res.error && isMissingColumnError(res.error)) {
      res = await sb.from("community_posts").select("*", { count: "exact", head: true });
    }
    if (res.error) throw new Error(res.error.message);
    return res.count ?? 0;
  }

  async function hashFile(file) {
    if (!file?.arrayBuffer) return null;
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function assertCommunityPostUnique(sb, userId, { imageHash, imageUrl }) {
    if (imageHash) {
      const { data, error } = await sb
        .from("community_posts")
        .select("id")
        .eq("user_id", userId)
        .eq("image_hash", imageHash)
        .maybeSingle();
      if (error && !isMissingColumnError(error)) throw new Error(error.message);
      if (data) throw new Error("You already shared this image on the mood board.");
    }

    const normalized = normalizeImageUrl(imageUrl);
    if (!normalized) return;

    const { data: existing, error } = await sb
      .from("community_posts")
      .select("id, image_url")
      .eq("user_id", userId);
    if (error) throw new Error(error.message);
    if ((existing || []).some((row) => normalizeImageUrl(row.image_url) === normalized)) {
      throw new Error("You already shared this image on the mood board.");
    }
  }

  function mapCommunityComment(row) {
    return {
      id: row.id,
      body: row.body,
      createdAt: row.created_at,
      author: mapPublicAuthor(row, row.user_id),
    };
  }

  function communityImageStoragePath(imageUrl) {
    if (!imageUrl) return null;
    const marker = "/community-images/";
    const idx = imageUrl.indexOf(marker);
    if (idx === -1) return null;
    return decodeURIComponent(imageUrl.slice(idx + marker.length));
  }

  const COMMUNITY_POST_SELECT =
    "*, profiles!user_id(id, display_name, avatar_url, signature), community_likes(count), community_comments(count)";

  async function fetchCommunityLikedSet(postIds, userId) {
    if (!userId || !postIds.length) return new Set();
    const sb = supabase();
    const { data, error } = await sb
      .from("community_likes")
      .select("post_id")
      .eq("user_id", userId)
      .in("post_id", postIds);
    if (error) console.warn("NaMe: could not load liked pins", error.message);
    return new Set((data || []).map((l) => l.post_id));
  }

  async function fetchCommunityStats() {
    if (useLiveCatalog()) {
      const sb = supabase();
      const [posts, membersRes] = await Promise.all([
        countSupabaseCommunityPosts(sb),
        sb.from("profiles").select("id", { count: "exact", head: true }),
      ]);
      if (membersRes.error) throw new Error(membersRes.error.message);
      return { posts, members: membersRes.count ?? 0 };
    }

    return request("/api/community/stats");
  }

  async function fetchCommunityPosts() {
    if (useLiveCatalog()) {
      const sb = supabase();
      const userId = getUser()?.id || null;
      const rows = await querySupabaseCommunityRows(sb);

      const likedSet = await fetchCommunityLikedSet(
        rows.map((p) => p.id),
        userId
      );
      const posts = rows.map((row) => mapCommunityPost(row, userId, likedSet.has(row.id)));
      return { posts: dedupeCommunityPosts(posts) };
    }

    const data = await request("/api/community/posts");
    return { posts: dedupeCommunityPosts(data.posts) };
  }

  async function fetchMemberCommunityPosts(memberId) {
    if (!memberId) throw new Error("Member not found");

    if (useLiveCatalog()) {
      const sb = supabase();
      const viewerId = getUser()?.id || null;
      const rows = await querySupabaseCommunityRows(sb, { memberId });

      const likedSet = await fetchCommunityLikedSet(
        rows.map((p) => p.id),
        viewerId
      );
      return {
        posts: dedupeCommunityPosts(
          rows.map((row) => mapCommunityPost(row, viewerId, likedSet.has(row.id)))
        ),
      };
    }

    return request(`/api/users/${encodeURIComponent(memberId)}/community-posts`);
  }

  async function fetchMemberLikedCommunityPosts(memberId) {
    if (!memberId) throw new Error("Member not found");

    if (useLiveCatalog()) {
      const sb = supabase();
      const viewerId = getUser()?.id || null;

      const { data: likeRows, error: likeError } = await sb
        .from("community_likes")
        .select("post_id, created_at")
        .eq("user_id", memberId)
        .order("created_at", { ascending: false });
      if (likeError) throw new Error(likeError.message);

      const postIds = (likeRows || []).map((row) => row.post_id).filter(Boolean);
      if (!postIds.length) return { posts: [] };

      const { data, error } = await sb
        .from("community_posts")
        .select(COMMUNITY_POST_SELECT)
        .in("id", postIds);
      if (error) throw new Error(error.message);

      const orderIndex = new Map(postIds.map((id, index) => [id, index]));
      const visible = (data || [])
        .filter((row) => !row.is_hidden)
        .sort(
          (a, b) =>
            (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
            (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER)
        );

      const likedSet = await fetchCommunityLikedSet(
        visible.map((row) => row.id),
        viewerId
      );

      return {
        posts: dedupeCommunityPosts(
          visible.map((row) => mapCommunityPost(row, viewerId, likedSet.has(row.id)))
        ),
      };
    }

    return request(`/api/users/${encodeURIComponent(memberId)}/liked-community-posts`);
  }

  async function fetchCommunityPost(id) {
    if (useLiveCatalog()) {
      const sb = supabase();
      const userId = getUser()?.id || null;
      const { data, error } = await sb
        .from("community_posts")
        .select(COMMUNITY_POST_SELECT)
        .eq("id", id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("Post not found");
      if (data.is_hidden && !isAdmin()) throw new Error("Post not found");

      const likedSet = await fetchCommunityLikedSet([id], userId);
      return { post: mapCommunityPost(data, userId, likedSet.has(id)) };
    }

    return request(`/api/community/posts/${id}`);
  }

  async function createCommunityPost(formData) {
    const title = formData.get("title")?.toString().trim() || null;
    const caption = formData.get("caption")?.toString().trim() || null;
    const file = formData.get("image");
    const imageUrlField = formData.get("imageUrl")?.toString().trim() || "";

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      let image_url = imageUrlField || null;
      let image_hash = null;
      if (file && file instanceof File && file.size > 0) {
        if (!/^image\//.test(file.type)) throw new Error("Image required");
        if (file.size > MAX_IMAGE_BYTES) {
          throw new Error("Image must be 20 MB or smaller");
        }
        image_hash = await hashFile(file);
        await assertCommunityPostUnique(sb, user.id, { imageHash: image_hash, imageUrl: null });
        const ext = file.name.includes(".") ? file.name.split(".").pop() : "jpg";
        const objectPath = `${user.id}/${crypto.randomUUID()}.${ext.replace(/[^a-zA-Z0-9]/g, "")}`;
        const { error: uploadError } = await sb.storage
          .from("community-images")
          .upload(objectPath, file, { contentType: file.type, upsert: false });
        if (uploadError) throw new Error(writeErrorMessage(uploadError));
        const { data: urlData } = sb.storage.from("community-images").getPublicUrl(objectPath);
        image_url = urlData.publicUrl;
      }

      if (!image_url) throw new Error("Image required");
      await assertCommunityPostUnique(sb, user.id, { imageHash: image_hash, imageUrl: image_url });

      const basePayload = {
        user_id: user.id,
        title,
        caption,
        image_url,
      };
      let payload = image_hash ? { ...basePayload, image_hash } : basePayload;
      let { data, error } = await sb
        .from("community_posts")
        .insert(payload)
        .select(COMMUNITY_POST_SELECT)
        .single();
      if (error && image_hash && isMissingColumnError(error)) {
        ({ data, error } = await sb
          .from("community_posts")
          .insert(basePayload)
          .select(COMMUNITY_POST_SELECT)
          .single());
      }
      if (error) {
        if (error.code === "23505") {
          throw new Error("You already shared this image on the mood board.");
        }
        throw new Error(writeErrorMessage(error));
      }

      return { post: mapCommunityPost(data, user.id, false) };
    }

    if (file && file instanceof File && file.size > 0) {
      const imageHash = await hashFile(file);
      formData.set("imageHash", imageHash);
    }

    return request("/api/community/posts", { method: "POST", body: formData });
  }

  async function fetchAdminCommunityPosts() {
    if (!isAdmin()) throw new Error("Admin only");

    if (useSupabase()) {
      const sb = supabase();
      const { data, error } = await sb
        .from("community_posts")
        .select(COMMUNITY_POST_SELECT)
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw new Error(error.message);
      return {
        posts: prepareAdminCommunityRows(data).map((row) =>
          mapCommunityPost(row, null, false)
        ),
      };
    }

    return request("/api/admin/community/posts");
  }

  const COMMUNITY_MIGRATION_HINT =
    "Run supabase/migration-community-moderation.sql in the Supabase SQL Editor to enable reorder and hide.";

  async function reorderAdminCommunityPosts(orderedIds) {
    if (!isAdmin()) throw new Error("Admin only");
    if (!Array.isArray(orderedIds) || !orderedIds.length) {
      throw new Error("Nothing to reorder");
    }

    if (useSupabase()) {
      const sb = supabase();
      const results = await Promise.all(
        orderedIds.map((id, index) =>
          sb.from("community_posts").update({ sort_order: index }).eq("id", id)
        )
      );
      const failed = results.find((res) => res.error);
      if (failed?.error) {
        if (isMissingColumnError(failed.error)) throw new Error(COMMUNITY_MIGRATION_HINT);
        throw new Error(failed.error.message);
      }
      return { ok: true };
    }

    return request("/api/admin/community/posts/order", {
      method: "PATCH",
      body: { orderedIds },
    });
  }

  async function updateAdminCommunityPost(id, { isHidden } = {}) {
    if (!isAdmin()) throw new Error("Admin only");

    if (useSupabase()) {
      const sb = supabase();
      const patch = {};
      if (isHidden !== undefined) patch.is_hidden = !!isHidden;
      const { data, error } = await sb
        .from("community_posts")
        .update(patch)
        .eq("id", id)
        .select(COMMUNITY_POST_SELECT)
        .single();
      if (error) {
        if (isMissingColumnError(error)) throw new Error(COMMUNITY_MIGRATION_HINT);
        throw new Error(error.message);
      }
      return { post: mapCommunityPost(data, null, false) };
    }

    return request(`/api/admin/community/posts/${id}`, {
      method: "PATCH",
      body: { isHidden },
    });
  }

  async function toggleCommunityPostLike(id) {
    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: existing, error: existingError } = await sb
        .from("community_likes")
        .select("post_id")
        .eq("user_id", user.id)
        .eq("post_id", id)
        .maybeSingle();
      if (existingError) throw new Error(existingError.message);

      if (existing) {
        const { error } = await sb
          .from("community_likes")
          .delete()
          .eq("user_id", user.id)
          .eq("post_id", id);
        if (error) throw new Error(error.message);
      } else {
        const { error } = await sb.from("community_likes").insert({
          user_id: user.id,
          post_id: id,
        });
        if (error) throw new Error(error.message);
      }

      const { count, error: countError } = await sb
        .from("community_likes")
        .select("*", { count: "exact", head: true })
        .eq("post_id", id);
      if (countError) throw new Error(countError.message);

      return { likeCount: count ?? 0, liked: !existing };
    }

    return request(`/api/community/posts/${id}/like`, { method: "POST" });
  }

  async function fetchCommunityPostComments(id) {
    if (useLiveCatalog()) {
      const sb = supabase();
      const { data, error } = await sb
        .from("community_comments")
        .select("*, profiles!user_id(id, display_name, avatar_url, signature)")
        .eq("post_id", id)
        .order("created_at", { ascending: true });

      if (!error) {
        return { comments: (data || []).map(mapCommunityComment) };
      }

      if (!isMissingColumnError(error)) throw new Error(error.message);

      const fallback = await sb
        .from("community_comments")
        .select("*")
        .eq("post_id", id)
        .order("created_at", { ascending: true });
      if (fallback.error) throw new Error(fallback.error.message);

      return {
        comments: (fallback.data || []).map((row) => ({
          id: row.id,
          body: row.body,
          createdAt: row.created_at,
          author: {
            id: row.user_id,
            displayName: "Member",
            avatarUrl: null,
            signature: null,
          },
        })),
      };
    }

    return request(`/api/community/posts/${id}/comments`);
  }

  async function createCommunityPostComment(id, body) {
    if (!body?.trim()) throw new Error("Comment required");

    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: post, error: postError } = await sb
        .from("community_posts")
        .select("id")
        .eq("id", id)
        .maybeSingle();
      if (postError) throw new Error(postError.message);
      if (!post) throw new Error("Not found");

      const { data, error } = await sb
        .from("community_comments")
        .insert({
          post_id: id,
          user_id: user.id,
          body: body.trim(),
        })
        .select("*, profiles!user_id(id, display_name, avatar_url, signature)")
        .single();
      if (error) throw new Error(writeErrorMessage(error));

      return { comment: mapCommunityComment(data) };
    }

    return request(`/api/community/posts/${id}/comments`, {
      method: "POST",
      body: { body },
    });
  }

  async function deleteCommunityPost(id) {
    if (useSupabase()) {
      const sb = supabase();
      const user = getUser();
      if (!user) throw new Error("Log in required");

      const { data: row, error: fetchError } = await sb
        .from("community_posts")
        .select("user_id, image_url")
        .eq("id", id)
        .single();
      if (fetchError) throw new Error(fetchError.message);
      if (row.user_id !== user.id && !isAdmin()) {
        throw new Error("Not allowed");
      }

      const { error } = await sb.from("community_posts").delete().eq("id", id);
      if (error) throw new Error(error.message);

      const storagePath = communityImageStoragePath(row.image_url);
      if (storagePath) {
        await sb.storage.from("community-images").remove([storagePath]);
      }

      return { ok: true };
    }

    return request(`/api/community/posts/${id}`, { method: "DELETE" });
  }

  function applyAuthLinkState(link, user, lang) {
    if (!link) return;
    if (user) {
      link.textContent = user.displayName;
      link.classList.add("is-user");
      link.href =
        typeof NaMeBase !== "undefined" ? NaMeBase.path("/profile.html") : "/profile.html";
      link.onclick = null;
    } else {
      link.classList.remove("is-user");
      link.textContent =
        typeof NaMeI18n !== "undefined" ? NaMeI18n.t(lang, "loginJoin") : "Login / Join";
      link.href =
        typeof NaMeBase !== "undefined" ? NaMeBase.path("/account.html") : "account.html";
      link.onclick = null;
    }
  }

  function updateAuthUI() {
    const authLink = document.getElementById("auth-link");
    const mobileAuthLink = document.getElementById("mobile-auth-link");
    if (!authLink && !mobileAuthLink) return;

    const user = getUser();
    const lang = typeof NaMeI18n !== "undefined" ? NaMeI18n.getLang() : "en";
    applyAuthLinkState(authLink, user, lang);
    applyAuthLinkState(mobileAuthLink, user, lang);

    const adminLink = document.getElementById("admin-link");
    const mobileAdminLink = document.getElementById("mobile-admin-link");
    if (adminLink) adminLink.hidden = !isAdmin();
    if (mobileAdminLink) mobileAdminLink.hidden = !isAdmin();

    const subscribeLink = document.getElementById("header-subscribe-link");
    if (subscribeLink) subscribeLink.hidden = !!user;

    document.querySelectorAll('.header__actions a[href*="subscribe.html"], .mobile-bar a[href*="subscribe.html"]').forEach((el) => {
      el.hidden = !!user;
    });

    const hideSubmission = !!user && isAdmin();
    document
      .querySelectorAll('.header__actions a[href*="submission.html"], .mobile-bar a[href*="submission.html"]')
      .forEach((el) => {
        el.hidden = hideSubmission;
      });

    markAuthUIReady();
  }

  function initUI() {
    initAuthModal();

    const authLink = document.getElementById("auth-link");
    const mobileAuthLink = document.getElementById("mobile-auth-link");
    if (!authLink && !mobileAuthLink) return;

    const boundKey = authLink || mobileAuthLink;
    if (!boundKey.dataset.authUiBound) {
      boundKey.dataset.authUiBound = "1";
      onChange(updateAuthUI);
      document.addEventListener("name:languagechange", updateAuthUI);
    }
    updateAuthUI();
  }

  function initAuthModal() {
    const loginForm = document.getElementById("auth-login-form");
    if (!loginForm || document.body.dataset.authBound === "2") return;
    document.body.dataset.authBound = "2";

    document.querySelectorAll("[data-auth-tab]").forEach((tab) => {
      tab.addEventListener("click", () => {
        switchAuthTab(tab.dataset.authTab);
        if (isAuthPage()) {
          const url = new URL(location.href);
          if (tab.dataset.authTab === "register") url.searchParams.set("tab", "register");
          else url.searchParams.delete("tab");
          history.replaceState({}, "", `${url.pathname}${url.search}`);
        }
      });
    });

    document.querySelectorAll("[data-close-auth]").forEach((el) => {
      el.addEventListener("click", closeAuthModal);
    });

    bindAuthForm("auth-login-form", async (_fd, form) => {
      const submitBtn = form.querySelector('[type="submit"]');
      const email = (
        form.querySelector("[data-login-email]")?.value ||
        form.querySelector('input[name="loginEmail"]')?.value ||
        form.querySelector('input[name="email"]')?.value ||
        ""
      ).trim();
      const password =
        form.querySelector("[data-login-password]")?.value ||
        form.querySelector('input[name="loginPassword"]')?.value ||
        form.querySelector('input[name="password"]')?.value ||
        "";
      if (!email || !password) {
        throw new Error("Enter email and password");
      }
      setSubmitLoading(submitBtn, true);
      try {
        await login(email, password, { captchaTarget: form });
        updateAuthUI();
        completeAuthSuccess(form);
      } finally {
        setSubmitLoading(submitBtn, false);
      }
    });

    bindAuthForm("auth-register-form", async (_fd, form) => {
      const submitBtn = form.querySelector('[type="submit"]');
      const displayName = form.querySelector("[data-register-name]")?.value?.trim() || "";
      const email = form.querySelector("[data-register-email]")?.value?.trim() || "";
      const password = form.querySelector("[data-register-password]")?.value || "";
      const passwordConfirm = form.querySelector("[data-register-password-confirm]")?.value || "";
      if (password !== passwordConfirm) {
        throw new Error(authT("authPasswordMismatch"));
      }
      const agreeTerms = form.querySelector("[data-register-agree-terms]");
      if (!agreeTerms?.checked) {
        throw new Error(authT("authMustAgreeTerms"));
      }
      const subscribe = !!form.querySelector("[data-register-subscribe]")?.checked;
      setSubmitLoading(submitBtn, true);
      try {
        const result = await register(email, password, displayName, {
          subscribe,
          captchaTarget: form,
        });
        form.reset();

        if (isLoggedIn()) {
          updateAuthUI();
          completeAuthSuccess(form);
          return;
        }

        if (result?.needsConfirmation) {
          goToSignInAfterRegister(result.email || email);
          return;
        }

        goToSignInAfterRegister(result?.email || email);
      } finally {
        setSubmitLoading(submitBtn, false);
      }
    });

    document.querySelectorAll("[data-open-auth]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        openAuthPage(el.dataset.openAuth || "login");
      });
    });

    ensureAuthFormExtras();
  }

  function applyAuthFormI18n() {
    if (typeof NaMeI18n === "undefined") return;
    NaMeI18n.apply(NaMeI18n.getLang());
  }

  function ensureAuthFormExtras() {
    ensureLoginTermsLink();
    ensureRegisterConfirmPassword();
    ensureRegisterCheckboxes();
    ensureResendConfirmationControl();
    applyAuthFormI18n();
  }

  function ensureLoginTermsLink() {
    const loginForm = document.getElementById("auth-login-form");
    if (!loginForm || loginForm.querySelector("[data-auth-login-terms]")) return;

    const note = document.createElement("p");
    note.className = "auth-form__note";
    note.dataset.authLoginTerms = "1";
    note.innerHTML = '<a href="terms.html" data-i18n="terms">Terms of Service</a>';

    const resend = loginForm.querySelector(".auth-resend");
    if (resend) loginForm.insertBefore(note, resend);
    else loginForm.appendChild(note);

    if (typeof NaMeBase !== "undefined") NaMeBase.fixLinks(note);
  }

  function ensureRegisterConfirmPassword() {
    const form = document.getElementById("auth-register-form");
    if (!form || form.querySelector("[data-register-password-confirm]")) return;

    const passwordInput = form.querySelector("[data-register-password]");
    if (!passwordInput) return;

    if (form.classList.contains("auth-form--luxury")) {
      const label = document.createElement("label");
      label.className = "auth-field";
      label.innerHTML =
        '<span data-i18n="authPasswordConfirm">Confirm password</span>' +
        '<input type="password" name="registerPasswordConfirm" data-register-password-confirm autocomplete="new-password" required minlength="8" />';
      const passwordField = passwordInput.closest(".auth-field");
      if (passwordField) passwordField.after(label);
      else passwordInput.after(label);
      return;
    }

    const confirmInput = document.createElement("input");
    confirmInput.type = "password";
    confirmInput.name = "registerPasswordConfirm";
    confirmInput.dataset.registerPasswordConfirm = "1";
    confirmInput.required = true;
    confirmInput.minLength = 8;
    confirmInput.autocomplete = "new-password";
    confirmInput.setAttribute("data-i18n-placeholder", "authPasswordConfirm");
    confirmInput.placeholder = "Confirm password";
    passwordInput.after(confirmInput);
  }

  function ensureRegisterCheckboxes() {
    const form = document.getElementById("auth-register-form");
    if (!form || form.querySelector("[data-register-agree-terms]")) return;

    form.querySelectorAll(".auth-join-links").forEach((el) => el.remove());

    const submitBtn = form.querySelector('[type="submit"]');
    if (!submitBtn) return;

    const termsLabel = document.createElement("label");
    termsLabel.className = "auth-check";
    termsLabel.innerHTML =
      '<input type="checkbox" data-register-agree-terms required />' +
      '<span data-i18n-html="authAgreeTerms">I agree to the <a href="terms.html">Terms of Service</a></span>';

    const subscribeLabel = document.createElement("label");
    subscribeLabel.className = "auth-check";
    subscribeLabel.innerHTML =
      '<input type="checkbox" data-register-subscribe />' +
      '<span data-i18n="authSubscribeOptIn">I want to subscribe</span>';

    form.insertBefore(subscribeLabel, submitBtn);
    form.insertBefore(termsLabel, subscribeLabel);

    if (typeof NaMeBase !== "undefined") NaMeBase.fixLinks(form);
  }

  function switchAuthTab(tab) {
    document.querySelectorAll("[data-auth-tab]").forEach((t) => {
      t.classList.toggle("is-active", t.dataset.authTab === tab);
    });
    document.querySelectorAll("[data-auth-panel]").forEach((p) => {
      p.classList.toggle("is-hidden", p.dataset.authPanel !== tab);
    });
  }

  function prefillLoginEmail(email) {
    const loginForm = document.getElementById("auth-login-form");
    const emailInput =
      loginForm?.querySelector("[data-login-email]") ||
      loginForm?.querySelector('input[name="loginEmail"]');
    if (emailInput && email) emailInput.value = email;
  }

  function focusLoginForm() {
    const loginForm = document.getElementById("auth-login-form");
    const passwordInput =
      loginForm?.querySelector("[data-login-password]") ||
      loginForm?.querySelector('input[name="loginPassword"]');
    passwordInput?.focus({ preventScroll: true });
  }

  function registerCompleteUrl(email) {
    const base =
      typeof NaMeBase !== "undefined"
        ? NaMeBase.path("/register-complete.html")
        : "/register-complete.html";
    const url = new URL(base, window.location.origin);
    if (email) url.searchParams.set("email", email);
    const ret = new URLSearchParams(location.search).get("return");
    if (ret) url.searchParams.set("return", ret);
    return `${url.pathname}${url.search}`;
  }

  function goToSignInAfterRegister(email) {
    closeAuthModal();
    window.location.replace(registerCompleteUrl(email));
  }

  function ensureResendConfirmationControl() {
    const loginForm = document.getElementById("auth-login-form");
    if (!loginForm || loginForm.querySelector("[data-resend-confirm]")) return;

    const wrap = document.createElement("p");
    wrap.className = "auth-resend";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "auth-resend__btn";
    btn.dataset.resendConfirm = "1";
    btn.textContent = authT("authResendConfirm");
    btn.addEventListener("click", async () => {
      clearAuthMessage();
      const email = (
        loginForm.querySelector("[data-login-email]")?.value ||
        loginForm.querySelector('input[name="loginEmail"]')?.value ||
        ""
      ).trim();
      btn.disabled = true;
      try {
        await resendConfirmationEmail(email, { captchaTarget: wrap });
        showAuthMessage(authT("authResendSent"), "success");
      } catch (err) {
        showAuthError(err.message);
      } finally {
        btn.disabled = false;
      }
    });
    wrap.appendChild(btn);
    loginForm.appendChild(wrap);
  }

  function bindAuthForm(id, handler) {
    const form = document.getElementById(id);
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearAuthMessage();
      const fd = new FormData(form);
      try {
        await handler(fd, form);
      } catch (err) {
        showAuthError(err.message);
      }
    });
  }

  function setSubmitLoading(btn, loading) {
    if (!btn) return;
    btn.disabled = loading;
    btn.setAttribute("aria-busy", loading ? "true" : "false");
  }

  function openAuthPage(tab = "login") {
    if (isAuthPage()) {
      switchAuthTab(tab);
      clearAuthError();
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const returnTo = `${location.pathname}${location.search}`;
    location.href = authPageUrl(tab, returnTo);
  }

  function openAuthModal(tab = "login") {
    openAuthPage(tab);
  }

  function closeAuthModal() {
    const modal = document.getElementById("auth-modal");
    if (!modal) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  function showAuthMessage(msg, type = "error") {
    const el = document.getElementById("auth-error");
    if (el) {
      el.textContent = msg;
      el.classList.toggle("auth-error--success", type === "success");
      el.hidden = false;
    }
  }

  function showAuthError(msg) {
    showAuthMessage(msg, "error");
  }

  function clearAuthMessage() {
    const el = document.getElementById("auth-error");
    if (el) {
      el.hidden = true;
      el.classList.remove("auth-error--success");
    }
  }

  function clearAuthError() {
    clearAuthMessage();
  }

  return {
    refresh,
    usesSupabase: useSupabase,
    register,
    login,
    logout,
    resendConfirmationEmail,
    requestPasswordReset,
    showAuthMessage,
    clearAuthMessage,
    onChange,
    isAdmin,
    isLoggedIn,
    getUser,
    updateMyProfile,
    uploadMyProfileAvatar,
    isProfileSaveLocked,
    formatUserAvatar,
    formatUserAvatarLink,
    formatAuthorNameLink,
    memberProfilePath,
    fetchPublicProfile,
    fetchPosts,
    searchPosts,
    exclusiveCollectionName,
    fetchExclusiveMetas,
    createExclusiveMeta,
    deleteExclusiveMeta,
    fetchPostMetas,
    createPostMeta,
    fetchPostIndex,
    publishedSections,
    fetchPost,
    fetchPostComments,
    createPostComment,
    togglePostCommentLike,
    deletePostComment,
    fetchMySubmissions,
    createSubmission,
    fetchAdminSubmissions,
    updateSubmission,
    publishSubmission,
    deleteSubmission,
    createPost,
    deletePost,
    updatePost,
    uploadPostBodyImage,
    fetchAdminPost,
    fetchAdminStats,
    fetchAdminUsers,
    updateAdminUser,
    deleteAdminUser,
    fetchAdminComments,
    deleteAdminComment,
    fetchCommunityStats,
    fetchCommunityPosts,
    fetchMemberCommunityPosts,
    fetchMemberLikedCommunityPosts,
    fetchCommunityPost,
    createCommunityPost,
    toggleCommunityPostLike,
    fetchCommunityPostComments,
    createCommunityPostComment,
    deleteCommunityPost,
    fetchAdminCommunityPosts,
    reorderAdminCommunityPosts,
    updateAdminCommunityPost,
    request,
    initUI,
    initAuthModal,
    openAuthModal,
    openAuthPage,
    switchAuthTab,
    getReturnUrl,
    isAuthPage,
    closeAuthModal,
    authPageUrl,
    prefillLoginEmail,
  };
})();

if (document.body && (document.getElementById("auth-link") || document.getElementById("mobile-auth-link"))) {
  NaMeAuth.initAuthModal();
  NaMeAuth.initUI();
}

document.addEventListener("DOMContentLoaded", async () => {
  NaMeAuth.initAuthModal();
  await NaMeAuth.refresh();
  NaMeAuth.initUI();

  const sb = typeof NaMeSupabase !== "undefined" ? NaMeSupabase.getClient() : null;
  if (sb) {
    sb.auth.onAuthStateChange(async (event) => {
      if (event === "TOKEN_REFRESHED" || event === "INITIAL_SESSION") return;
      if (NaMeAuth.isProfileSaveLocked()) return;
      await NaMeAuth.refresh();
      NaMeAuth.initUI();
    });
  }
});
