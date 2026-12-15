// NaMe — newsletter signup (Supabase Edge Function, Deno).
//
// The only way onto the newsletter list. It:
//   1. accepts requests only from the site's own origins,
//   2. verifies the visitor's Cloudflare Turnstile token with Cloudflare (server-side),
//   3. calls public.newsletter_signup(), which rate-limits by hashed IP and across the whole site,
//   4. answers {"ok":true} whether or not the address was already on the list.
//
// Secrets (Supabase → Edge Functions → Secrets): TURNSTILE_SECRET_KEY. SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
// Deploy with JWT verification OFF (the site's publishable key is not a JWT); this function does its
// own checks and only ever adds one email address per call.

import { createClient } from "npm:@supabase/supabase-js@2.108.1";

const ALLOWED_ORIGINS = ["https://name-magazine.vercel.app"];
const TURNSTILE_HOSTNAMES = ["name-magazine.vercel.app"];
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/i;

function cors(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function reply(status: number, body: Record<string, unknown>, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function turnstileOk(token: string, ip: string): Promise<boolean> {
  const secret = Deno.env.get("TURNSTILE_SECRET_KEY");
  if (!secret || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  if (!res.ok) return false;
  const result = await res.json();
  return result?.success === true && TURNSTILE_HOSTNAMES.includes(result?.hostname);
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== "POST") return reply(405, { error: "method_not_allowed" }, origin);
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return reply(403, { error: "forbidden" }, origin);

  let payload: { email?: unknown; captchaToken?: unknown };
  try {
    payload = await req.json();
  } catch {
    return reply(400, { error: "invalid_request" }, origin);
  }
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const token = typeof payload.captchaToken === "string" ? payload.captchaToken : "";
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return reply(400, { error: "invalid_email" }, origin);

  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (!(await turnstileOk(token, ip))) return reply(400, { error: "captcha_failed" }, origin);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  // Only a hash of the IP is stored, in the private rate-limit log, and only for the limit window.
  const ipHash = ip ? await sha256Hex(`newsletter:${ip}`) : "";
  const { error } = await admin.rpc("newsletter_signup", { p_email: email, p_ip_hash: ipHash });
  if (error) {
    if (error.code === "PT429") return reply(429, { error: "rate_limited" }, origin);
    if (error.code === "22023") return reply(400, { error: "invalid_email" }, origin);
    console.error("newsletter_signup failed", error.code);
    return reply(500, { error: "unavailable" }, origin);
  }
  return reply(200, { ok: true }, origin);
});
