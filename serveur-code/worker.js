/* Le Griot Éco — petit serveur des codes de connexion (Cloudflare Worker).
   À coller dans un Worker Cloudflare. Réglages à faire dans Cloudflare (aucun secret dans ce fichier) :
   - Secret      BREVO_API_KEY : la clé API Brevo (Brevo > SMTP & API > Clés API)
   - Variable    SENDER_EMAIL  : contact@legrioteco.com (expéditeur validé dans Brevo)
   - Variable    BREVO_LIST_ID : numéro de la liste Brevo des abonnés (facultatif)
   - Variable    ALLOWED_ORIGIN: https://legrioteco.com
   - Espace KV   lié sous le nom CODES */

const TTL = 600;          // un code vaut 10 minutes
const MAX_TRIES = 5;      // essais par code
const RESEND_GAP = 30;    // secondes entre deux envois
const MAX_PER_HOUR = 5;   // envois par adresse et par heure

const okMail = v => typeof v === "string" && v.length < 200 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const clean = v => String(v || "").replace(/[<>]/g, "").slice(0, 60);

async function sha(text) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}

function reply(env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "https://legrioteco.com",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

function mailHtml(code, name, fr) {
  const hi = name ? (fr ? `Bonjour ${name},` : `Hello ${name},`) : (fr ? "Bonjour," : "Hello,");
  return `<div style="font-family:Georgia,serif;max-width:480px;margin:0 auto;padding:24px;color:#121212">
<p style="font:700 22px Georgia,serif;margin:0 0 18px">Le Griot Éco<span style="color:#0E6B4F">.</span></p>
<p style="font:16px Arial,sans-serif">${hi}</p>
<p style="font:16px Arial,sans-serif">${fr ? "Voici votre code pour entrer dans Le Griot Éco :" : "Here is your code to enter Le Griot Éco:"}</p>
<p style="font:700 34px Arial,sans-serif;letter-spacing:10px;margin:18px 0;color:#0E6B4F">${code}</p>
<p style="font:14px Arial,sans-serif;color:#595959">${fr ? "Il est valable 10 minutes. Si vous n'avez rien demandé, ignorez cet e-mail." : "It is valid for 10 minutes. If you did not ask for it, ignore this email."}</p>
<p style="font:13px Arial,sans-serif;color:#595959;border-top:1px solid #D9D9D9;padding-top:12px;margin-top:24px">${fr ? "L'économie africaine en 5 minutes, quand vous voulez." : "Africa's economy in 5 minutes, whenever you like."} — legrioteco.com</p></div>`;
}

async function brevo(env, path, body) {
  return fetch("https://api.brevo.com/v3" + path, {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return reply(env, {});
    if (req.method !== "POST") return reply(env, { ok: false }, 405);
    const url = new URL(req.url);
    let d;
    try { d = await req.json(); } catch { return reply(env, { ok: false, error: "Requête invalide." }, 400); }
    const email = String(d.email || "").trim().toLowerCase();
    const fr = d.lang !== "en";
    if (!okMail(email)) return reply(env, { ok: false, error: fr ? "Adresse e-mail invalide." : "Invalid email address." }, 400);
    const key = "c:" + email, rate = "r:" + email;

    if (url.pathname === "/send") {
      const now = Math.floor(Date.now() / 1000);
      const r = JSON.parse((await env.CODES.get(rate)) || '{"last":0,"n":0,"since":0}');
      if (now - r.since > 3600) { r.n = 0; r.since = now; }
      if (now - r.last < RESEND_GAP) return reply(env, { ok: false, error: fr ? "Patientez 30 secondes avant de redemander un code." : "Wait 30 seconds before asking for a new code." }, 429);
      if (r.n >= MAX_PER_HOUR) return reply(env, { ok: false, error: fr ? "Trop de demandes. Réessayez dans une heure." : "Too many requests. Try again in an hour." }, 429);

      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await env.CODES.put(key, JSON.stringify({ h: await sha(code + email), tries: 0 }), { expirationTtl: TTL });
      r.last = now; r.n++; await env.CODES.put(rate, JSON.stringify(r), { expirationTtl: 3600 });

      const name = clean(d.name);
      const res = await brevo(env, "/smtp/email", {
        sender: { name: "Le Griot Éco", email: env.SENDER_EMAIL || "contact@legrioteco.com" },
        to: [{ email, name: name || undefined }],
        subject: fr ? `${code} — votre code Le Griot Éco` : `${code} — your Le Griot Éco code`,
        htmlContent: mailHtml(code, name, fr),
        textContent: (fr ? "Votre code Le Griot Éco : " : "Your Le Griot Éco code: ") + code,
      });
      if (!res.ok) return reply(env, { ok: false, error: fr ? "L'e-mail n'a pas pu partir. Réessayez." : "The email could not be sent. Try again." }, 502);
      return reply(env, { ok: true });
    }

    if (url.pathname === "/verify") {
      const raw = await env.CODES.get(key);
      if (!raw) return reply(env, { ok: false, error: fr ? "Code expiré. Demandez-en un nouveau." : "Code expired. Ask for a new one." }, 400);
      const s = JSON.parse(raw);
      if (s.tries >= MAX_TRIES) { await env.CODES.delete(key); return reply(env, { ok: false, error: fr ? "Trop d'essais. Demandez un nouveau code." : "Too many attempts. Ask for a new code." }, 429); }
      const code = String(d.code || "").replace(/\D/g, "");
      if ((await sha(code + email)) !== s.h) {
        s.tries++; await env.CODES.put(key, JSON.stringify(s), { expirationTtl: TTL });
        return reply(env, { ok: false, error: fr ? "Code incorrect." : "Wrong code." }, 400);
      }
      await env.CODES.delete(key);
      if (d.news && env.BREVO_LIST_ID) {
        try { await brevo(env, "/contacts", { email, attributes: { PRENOM: clean(d.name) }, listIds: [Number(env.BREVO_LIST_ID)], updateEnabled: true }); } catch {}
      }
      return reply(env, { ok: true });
    }

    return reply(env, { ok: false }, 404);
  },
};
