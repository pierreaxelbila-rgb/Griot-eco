/* Le Griot Éco : service worker unique (notifications OneSignal + lecture hors ligne).
   Un seul service worker peut contrôler le site : OneSignal et le cache partagent donc ce fichier. */
try { importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js"); } catch (e) {}

const VERSION = "griot-v1";
const CORE = ["./", "index.html", "manifest.json", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "favicon.png"];
const MAX_EXTRA = 40; /* photos et polices gardées au maximum */

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("griot-") && k !== VERSION && k !== "griot-extra").map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function trim() {
  const c = await caches.open("griot-extra");
  const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_EXTRA; i++) await c.delete(keys[i]);
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname.includes("onesignal") || url.hostname.includes("sibforms") || url.hostname.includes("brevo")) return;

  /* Pages et fichiers du site : réseau d'abord (les infos restent fraîches), cache si pas de connexion */
  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
        return res;
      }).catch(() =>
        caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === "navigate" ? caches.match("index.html") : undefined))
      )
    );
    return;
  }

  /* Photos et polices externes : cache d'abord (économie de données), réseau sinon */
  if (req.destination === "image" || req.destination === "font" || url.hostname.includes("fonts.g")) {
    e.respondWith(
      caches.match(req).then(hit => hit || fetch(req).then(res => {
        if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open("griot-extra").then(c => c.put(req, copy)).then(trim); }
        return res;
      }))
    );
  }
});
