/**
 * NaMe — dedicated account page (login / register)
 */
document.addEventListener("DOMContentLoaded", async () => {
  NaMeI18n.init();
  NaMeAuth.initAuthModal();

  const titleKey = document.body.dataset.pageTitle;
  const descKey = document.body.dataset.pageDescription;
  const lang = NaMeI18n.getLang();
  if (titleKey) document.title = NaMeI18n.t(lang, titleKey);
  const meta = document.querySelector('meta[name="description"]');
  if (meta && descKey) meta.setAttribute("content", NaMeI18n.t(lang, descKey));

  const loginEmail = new URLSearchParams(location.search).get("email");
  if (loginEmail) {
    NaMeAuth.prefillLoginEmail(loginEmail);
    NaMeAuth.switchAuthTab("login");
  }

  await NaMeAuth.refresh();
  NaMeAuth.initUI();

  if (NaMeAuth.isLoggedIn()) {
    window.location.replace(NaMeAuth.getReturnUrl());
    return;
  }

  NaMeAuth.onChange((user) => {
    if (user) window.location.replace(NaMeAuth.getReturnUrl());
  });

  initPasswordReset();

  const tab = new URLSearchParams(location.search).get("tab");
  if (!loginEmail) {
    if (tab === "register") NaMeAuth.switchAuthTab("register");
    else if (tab === "reset") NaMeAuth.switchAuthTab("reset");
    else NaMeAuth.switchAuthTab("login");
  }
});

/** "Forgot password?": ask for the email, send a reset link (with a Turnstile token, like login). */
function initPasswordReset() {
  const form = document.getElementById("auth-reset-form");
  if (!form || form.dataset.bound) return;
  form.dataset.bound = "1";
  const t = (key) => NaMeI18n.t(NaMeI18n.getLang(), key);
  const emailInput = form.querySelector("[data-reset-email]");

  document.querySelectorAll("[data-auth-forgot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const typed = document.querySelector("#auth-login-form [data-login-email]")?.value?.trim();
      if (typed && emailInput && !emailInput.value) emailInput.value = typed;
      NaMeAuth.clearAuthMessage();
      NaMeAuth.switchAuthTab("reset");
      emailInput?.focus({ preventScroll: true });
    });
  });

  form.querySelector("[data-auth-reset-back]")?.addEventListener("click", () => {
    NaMeAuth.clearAuthMessage();
    NaMeAuth.switchAuthTab("login");
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    NaMeAuth.clearAuthMessage();
    try {
      await NaMeAuth.requestPasswordReset(emailInput?.value, { captchaTarget: form });
      NaMeAuth.showAuthMessage(t("authResetSent"), "success");
    } catch (err) {
      NaMeAuth.showAuthMessage(err.message || t("authResetFailed"), "error");
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}
