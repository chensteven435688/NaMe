/**
 * NaMe — set a new password after opening a reset link (reached from auth/callback.html).
 *
 * The reset link signs the visitor in with a short-lived recovery session; this page uses it once to
 * change the password, then signs out everywhere so any session an attacker may hold ends too.
 * Accounts with two-factor sign-in must enter their code first (Supabase requires it).
 */
document.addEventListener("DOMContentLoaded", async () => {
  NaMeI18n.init();
  const t = (key) => NaMeI18n.t(NaMeI18n.getLang(), key);
  const titleKey = document.body.dataset.pageTitle;
  const descKey = document.body.dataset.pageDescription;
  if (titleKey) document.title = t(titleKey);
  const meta = document.querySelector('meta[name="description"]');
  if (meta && descKey) meta.setAttribute("content", t(descKey));

  const form = document.getElementById("reset-form");
  const message = document.getElementById("reset-message");
  const intro = document.getElementById("reset-intro");
  const link = document.getElementById("reset-link");
  const mfaField = document.getElementById("reset-mfa");
  const accountUrl = typeof NaMeBase !== "undefined" ? NaMeBase.path("/account.html") : "../account.html";

  function say(text, type = "error") {
    message.textContent = text;
    message.classList.toggle("auth-error--success", type === "success");
    message.hidden = !text;
  }

  // The site's CSS gives these elements a display value, so they are shown/hidden with .is-hidden.
  const show = (el, visible) => el.classList.toggle("is-hidden", !visible);
  const mfaNeeded = () => !mfaField.classList.contains("is-hidden");

  function finish(textKey, linkKey, href) {
    show(form, false);
    intro.hidden = true;
    say(t(textKey), textKey === "resetDone" ? "success" : "error");
    link.textContent = t(linkKey);
    link.href = href;
    show(link, true);
  }

  const sb = typeof NaMeSupabase !== "undefined" ? NaMeSupabase.getClient() : null;
  const session = sb ? (await sb.auth.getSession()).data?.session : null;
  if (!session || !NaMeSupabase.isPasswordRecovery()) {
    finish("resetExpired", "resetRequestNew", `${accountUrl}?tab=reset`);
    return;
  }
  show(form, true);
  form.elements.newPassword.focus({ preventScroll: true });

  async function passTwoFactor(code) {
    const { data, error } = await sb.auth.mfa.listFactors();
    const factor = data?.totp?.[0];
    if (error || !factor) throw new Error(t("resetFailed"));
    const verified = await sb.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (verified.error) throw new Error(t("adminMfaCodeInvalid"));
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = form.elements.newPassword.value;
    const confirm = form.elements.confirmPassword.value;
    const code = form.elements.mfaCode.value.replace(/\s+/g, "");
    if (password.length < 8) return say(t("resetTooShort"));
    if (password !== confirm) return say(t("resetMismatch"));
    if (mfaNeeded() && !/^\d{6}$/.test(code)) return say(t("adminMfaCodeInvalid"));

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    say("");
    try {
      if (mfaNeeded()) await passTwoFactor(code);
      const { error } = await sb.auth.updateUser({ password });
      if (error) {
        if (error.code === "insufficient_aal" || /aal2/i.test(error.message || "")) {
          show(mfaField, true);
          form.elements.mfaCode.focus();
          return say(t("resetMfaNeeded"));
        }
        if (error.code === "same_password") return say(t("resetSamePassword"));
        if (error.code === "weak_password") return say(error.message || t("resetTooShort"));
        return say(t("resetFailed"));
      }
      NaMeSupabase.clearPasswordRecovery();
      await sb.auth.signOut({ scope: "global" }).catch(() => sb.auth.signOut({ scope: "local" }));
      try {
        localStorage.removeItem("name-auth-snapshot");
      } catch {
        /* ignore */
      }
      finish("resetDone", "resetGoLogin", accountUrl);
    } catch (err) {
      say(err.message || t("resetFailed"));
    } finally {
      submit.disabled = false;
    }
  });
});
