/**
 * NaMe — subscribe page & newsletter signup
 */
document.addEventListener("DOMContentLoaded", () => {
  initSubscribeForm();
});

function useSupabaseNewsletter() {
  if (typeof NaMeSupabase === "undefined") return false;
  if (window.location.hostname === "localhost" || window.location.protocol === "file:") {
    return false;
  }
  return !!NaMeSupabase.getClient();
}

const tr = (key) => NaMeI18n.t(NaMeI18n.getLang(), key);

/**
 * Signs up through the `newsletter-subscribe` Edge Function, which checks the Turnstile token with
 * Cloudflare and rate-limits. It answers the same whether or not the address was already listed.
 */
async function saveNewsletterEmail(email, form) {
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new Error(tr("newsletterNeedEmail"));

  const sb = NaMeSupabase.getClient();
  let captchaToken;
  try {
    captchaToken = typeof NaMeCaptcha !== "undefined" ? await NaMeCaptcha.getToken(form) : undefined;
  } catch {
    throw new Error(tr("authCaptchaFailed"));
  }

  const { error } = await sb.functions.invoke("newsletter-subscribe", {
    body: { email: normalized, captchaToken },
  });
  if (error) {
    let code = "";
    try {
      code = (await error.context?.json?.())?.error || "";
    } catch {
      /* not JSON */
    }
    if (code === "rate_limited") throw new Error(tr("newsletterRateLimited"));
    if (code === "captcha_failed") throw new Error(tr("authCaptchaFailed"));
    if (code === "invalid_email") throw new Error(tr("newsletterInvalidEmail"));
    throw new Error(tr("newsletterUnavailable"));
  }

  const userId = typeof NaMeAuth !== "undefined" ? NaMeAuth.getUser()?.id : null;
  if (userId) {
    await sb.from("profiles").update({ newsletter_opt_in: true }).eq("id", userId);
  }
}

function initSubscribeForm() {
  const form = document.getElementById("subscribe-form");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("subscribe-status");
    const input = form.querySelector('input[type="email"]');
    const email = input?.value?.trim() || "";
    const lang = typeof NaMeI18n !== "undefined" ? NaMeI18n.getLang() : "en";

    if (status) {
      status.textContent = "";
      status.classList.remove("subscribe-form__status--error");
    }

    try {
      if (!useSupabaseNewsletter()) {
        throw new Error(tr("newsletterUnavailable"));
      }
      await saveNewsletterEmail(email, form);
      if (status) {
        status.textContent = NaMeI18n.t(lang, "newsletterThanks");
      }
      if (input) input.value = "";
    } catch (err) {
      if (status) {
        status.textContent = err.message || tr("newsletterUnavailable");
        status.classList.add("subscribe-form__status--error");
      }
    }
  });
}

document.addEventListener("name:languagechange", () => {
  const status = document.getElementById("subscribe-status");
  if (status?.textContent && !status.classList.contains("subscribe-form__status--error")) {
    status.textContent = NaMeI18n.t(NaMeI18n.getLang(), "newsletterThanks");
  }
});
