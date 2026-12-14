/**
 * NaMe — Cloudflare Turnstile CAPTCHA for Supabase Auth (sign-up, sign-in, resend confirmation).
 *
 * Off until TURNSTILE_SITE_KEY is set. Turn it on in this order:
 *   1. Paste the Turnstile *site key* below (it is public) and deploy.
 *   2. Then, in Supabase: Authentication → Attack Protection → enable CAPTCHA, provider Turnstile,
 *      and paste the Turnstile *secret key* there (never in this repository).
 * Enabling it in Supabase before this file has a key blocks every login and sign-up.
 *
 * The widget runs invisibly and only shows a checkbox when Cloudflare is unsure about a visitor.
 */
const NaMeCaptcha = (function () {
  // Public site key for name-magazine.vercel.app (the secret key lives only in Supabase).
  const TURNSTILE_SITE_KEY = "0x4AAAAAAGv1dzY1Ip8MbzhC";
  // The key only works on hostnames listed for the widget in Cloudflare. Elsewhere (Vercel previews,
  // localhost) no token is sent rather than failing every login while Supabase CAPTCHA is still off.
  const TURNSTILE_HOSTNAMES = ["name-magazine.vercel.app"];
  const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  const TIMEOUT_MS = 120000;

  let scriptPromise = null;

  function isEnabled() {
    return Boolean(TURNSTILE_SITE_KEY) && TURNSTILE_HOSTNAMES.includes(window.location.hostname);
  }

  function loadScript() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (scriptPromise) return scriptPromise;
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SCRIPT_URL;
      script.async = true;
      script.onload = () =>
        window.turnstile ? resolve(window.turnstile) : reject(new Error("CAPTCHA failed to load"));
      script.onerror = () => {
        scriptPromise = null;
        reject(new Error("CAPTCHA failed to load"));
      };
      document.head.appendChild(script);
    });
    return scriptPromise;
  }

  /** One widget per form or container, placed before its submit control when there is one. */
  function hostFor(target) {
    const root = target instanceof Element ? target : document.body;
    let host = root.querySelector(":scope > .captcha-host");
    if (host) return host;
    host = document.createElement("div");
    host.className = "captcha-host";
    const submit = root.querySelector('[type="submit"]');
    if (submit && submit.parentElement === root) root.insertBefore(host, submit);
    else root.appendChild(host);
    return host;
  }

  /**
   * Resolves to a fresh single-use token for `target`'s widget, or `undefined` when CAPTCHA is off.
   * Each call resets the widget, because Supabase rejects a token that was already used.
   */
  async function getToken(target) {
    if (!isEnabled()) return undefined;
    const turnstile = await loadScript();
    const host = hostFor(target);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(null, new Error("CAPTCHA timed out")), TIMEOUT_MS);
      function settle(token, error) {
        clearTimeout(timer);
        host._captchaSettle = null;
        if (error) reject(error);
        else resolve(token);
      }
      host._captchaSettle = settle;

      if (host._captchaId === undefined) {
        host._captchaId = turnstile.render(host, {
          sitekey: TURNSTILE_SITE_KEY,
          execution: "execute",
          appearance: "interaction-only",
          callback: (token) => host._captchaSettle?.(token),
          "error-callback": () => {
            host._captchaSettle?.(null, new Error("CAPTCHA check failed"));
            return true;
          },
          "expired-callback": () => turnstile.reset(host._captchaId),
          "timeout-callback": () => host._captchaSettle?.(null, new Error("CAPTCHA timed out")),
        });
      } else {
        turnstile.reset(host._captchaId);
      }
      turnstile.execute(host._captchaId);
    });
  }

  return { isEnabled, getToken };
})();

if (typeof window !== "undefined") window.NaMeCaptcha = NaMeCaptcha;
