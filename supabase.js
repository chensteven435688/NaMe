/**
 * NaMe — Supabase client (browser)
 * Publishable key is safe to expose in the frontend; protect data with RLS in Supabase.
 */
const NaMeSupabase = (function () {
  const SUPABASE_URL = "https://qmrjeljynsywqfisxygj.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_qv_BSdWNR2qGFiVfxh8htA_cwMHiYDr";

  let client = null;
  const RECOVERY_KEY = "name-password-recovery";
  const RECOVERY_MAX_AGE_MS = 60 * 60 * 1000;

  function getAuthRedirectUrl() {
    if (typeof window === "undefined") return "";
    const base = typeof NaMeBase !== "undefined" ? NaMeBase.getBase() : "";
    return `${window.location.origin}${base}/auth/callback.html`;
  }

  function getClient() {
    if (client) return client;
    const lib = typeof window !== "undefined" ? window.supabase : null;
    if (!lib?.createClient) {
      console.warn("NaMe: @supabase/supabase-js is not loaded");
      return null;
    }
    client = lib.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        flowType: "pkce",
        detectSessionInUrl: true,
        persistSession: true,
        autoRefreshToken: true,
        storage: window.localStorage,
      },
    });
    // A password-reset link signs the visitor in with a "recovery" session. supabase-js announces it
    // once, right after start-up, so the listener must exist before any page script runs.
    client.auth.onAuthStateChange((event) => {
      if (event !== "PASSWORD_RECOVERY") return;
      try {
        sessionStorage.setItem(RECOVERY_KEY, String(Date.now()));
      } catch {
        /* ignore */
      }
    });
    return client;
  }

  /** True on this tab for an hour after a password-reset link was opened. */
  function isPasswordRecovery() {
    try {
      const at = Number(sessionStorage.getItem(RECOVERY_KEY) || 0);
      return at > 0 && Date.now() - at < RECOVERY_MAX_AGE_MS;
    } catch {
      return false;
    }
  }

  function clearPasswordRecovery() {
    try {
      sessionStorage.removeItem(RECOVERY_KEY);
    } catch {
      /* ignore */
    }
  }

  return {
    getClient,
    getAuthRedirectUrl,
    isPasswordRecovery,
    clearPasswordRecovery,
    getUrl: () => SUPABASE_URL,
    getPublishableKey: () => SUPABASE_PUBLISHABLE_KEY,
  };
})();

if (typeof window !== "undefined") {
  window.NaMeSupabase = NaMeSupabase;
  NaMeSupabase.getClient();
}
