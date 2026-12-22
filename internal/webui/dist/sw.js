<<<<<<< HEAD
const CACHE = "antares-public-34b44b2b3621e6da1ec6d97f9d71761b6cb570a2c7573961c355945a8d28a27d";
const PUBLIC = ["/offline.html","/assets/index-D3eVbk_n.js","/assets/index-ioSX64we.css","/assets/lucide-shared-DjyiHeUs.js","/assets/offline-ef31f7914e3f8ae2.css","/assets/rolldown-runtime-BWaJ3C7D.js"];
// On-demand chunks (OpenUI Block, Chart): not fetched at install, cached the first time the page asks for them.
const OPTIONAL = ["/assets/Block-CTnHCzOZ.js","/assets/Editor-CO281fXK.js","/assets/ReaderBlock-Cc503lpt.js","/assets/_antares-lucide-all-C9I3PF2T.js","/assets/ci-info-Bauk7qhZ.js","/assets/components-BLj1qi0c.css","/assets/lib-BRzl790n.js","/assets/lib-Gvp5I0Ke.js","/assets/prism-Bw-NYU1a.js","/assets/rehype-katex-n6XpB9b4.js","/assets/shareBlocks-Bjnaq58R.js","/assets/shareBlocks-T-QkYEKx.js","/assets/validate-DfvoOckw.js","/assets/with-selector-Dv-bOrLq.js"];
=======
const CACHE = "antares-public-09ed03c31bb2bc791d136cc0514048a7ae47803b9c55d95eb8749b9c54e2c6ba";
const PUBLIC = ["/offline.html","/assets/index--bqR3Ihy.js","/assets/index-ioSX64we.css","/assets/lucide-shared-DjyiHeUs.js","/assets/offline-ef31f7914e3f8ae2.css","/assets/rolldown-runtime-BWaJ3C7D.js"];
// On-demand chunks (OpenUI Block, Chart): not fetched at install, cached the first time the page asks for them.
const OPTIONAL = ["/assets/Block-MewUVqvy.js","/assets/Editor-DwcXZRD0.js","/assets/ReaderBlock-DvTcOhYG.js","/assets/_antares-lucide-all-C9I3PF2T.js","/assets/ci-info-Bauk7qhZ.js","/assets/components-BLj1qi0c.css","/assets/lib-BKjXs1oO.js","/assets/lib-Gvp5I0Ke.js","/assets/prism-Ds0Vdl6e.js","/assets/rehype-katex-CKMJsYxz.js","/assets/shareBlocks-BTcqS2x4.js","/assets/shareBlocks-Cz6KIjNF.js","/assets/validate-BPgn_GrE.js","/assets/with-selector-Dv-bOrLq.js"];
>>>>>>> feat/tenant-label-version-check
const optional = new Set(OPTIONAL.map(path => new URL(path, self.location.origin).href));
const allowed = new Set([...PUBLIC, ...OPTIONAL].map(path => new URL(path, self.location.origin).href));

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    for (const path of PUBLIC) {
      const response = await fetch(path, { credentials: "omit", cache: "reload" });
      if (!response.ok || response.redirected || /no-store/i.test(response.headers.get("Cache-Control") || "")) {
        throw new Error("Public asset unavailable");
      }
      await cache.put(path, response);
    }
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("antares-public-") && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  // Scope cannot exclude subpaths; API and foreign requests always bypass interception.
  if (request.method !== "GET" || url.origin !== self.location.origin || /^\/api(?:\/|$)/i.test(url.pathname)) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(CACHE);
      return await cache.match("/offline.html") || Response.error();
    }));
  } else if (allowed.has(request.url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (optional.has(request.url) && response.ok && !response.redirected && !/no-store/i.test(response.headers.get("Cache-Control") || "")) {
        // A full or failing cache must not cost the page a chunk it already downloaded.
        try {
          await cache.put(request, response.clone());
        } catch {}
      }
      return response;
    })());
  }
});

self.addEventListener("message", event => {
  if (event.data?.type === "ACTIVATE_UPDATE") event.waitUntil(self.skipWaiting());
  if (event.data?.type === "PURGE_USER_STATE") {
    event.waitUntil((async () => {
      for (const name of await caches.keys()) {
        if (!name.startsWith("antares-public-")) continue;
        if (name !== CACHE) continue;
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          if (!allowed.has(request.url)) await cache.delete(request);
        }
      }
    })());
  }
});

// ---- Web Push (UXP-002) ----------------------------------------------------------------
// A push carries {v, kind, chatId} and nothing else. The text shown is fixed here and chosen
// by `kind`; the payload is never rendered, so nothing in it can become text. chatId is used
// only after it matches an opaque-id pattern, to build the link. These handlers touch neither
// the cache nor fetch.

const CHAT_ID = /^[0-9a-f]{32}$/;
const TEXT = {
  completed: "Your reply is ready.",
  failed: "A run did not finish.",
};

function parse(data) {
  let p;
  try {
    p = data ? data.json() : null;
  } catch {
    return null;
  }
  if (!p || p.v !== 1 || !Object.prototype.hasOwnProperty.call(TEXT, p.kind)) return null;
  return { kind: p.kind, chatId: typeof p.chatId === "string" && CHAT_ID.test(p.chatId) ? p.chatId : "" };
}

self.addEventListener("push", (event) => {
  const p = parse(event.data);
  // An unreadable push still has to show something (browsers require it); it stays generic.
  const kind = p ? p.kind : "completed";
  const body = p ? TEXT[kind] : "Open Antares to see what happened.";
  event.waitUntil(
    self.registration.showNotification("Antares", {
      body,
      icon: "/apple-touch-icon.png",
      tag: p && p.chatId ? "antares-run-" + p.chatId : "antares-run", // one per chat: a second chat does not replace the first
      data: { chatId: p ? p.chatId : "" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data && event.notification.data.chatId;
  const url = typeof id === "string" && CHAT_ID.test(id) ? "/chat/" + id : "/";
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && "navigate" in w) {
          await w.focus();
          await w.navigate(url);
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});

// ---- Subscription rotation ---------------------------------------------------------------
// When the browser rotates its push subscription the old endpoint answers 404/410, the sender
// drops the device row, and alerts stop silently. This takes a fresh subscription with the
// same application server key and registers it with the session cookie. A failure is logged,
// never swallowed; the notifications panel also shows a browser with no registered device.

async function reregisterSubscription(event) {
  const reg = self.registration;
  let key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
  if (!key) {
    // The browser did not hand over the old options: ask the server for the public key.
    const res = await fetch("/api/push/public-key", { credentials: "include", headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error("public key unavailable: HTTP " + res.status);
    const body = await res.json();
    if (!body || typeof body.publicKey !== "string") throw new Error("public key unavailable: bad response");
    const pad = "=".repeat((4 - (body.publicKey.length % 4)) % 4);
    const bin = atob((body.publicKey + pad).replace(/-/g, "+").replace(/_/g, "/"));
    key = Uint8Array.from(bin, c => c.charCodeAt(0));
  }
  const sub = event.newSubscription || (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  const json = sub.toJSON();
  if (!json.keys || !json.keys.p256dh || !json.keys.auth) throw new Error("subscription has no keys");
  const res = await fetch("/api/push/subscriptions", {
    method: "POST",
    credentials: "include",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } }),
  });
  if (!res.ok) throw new Error("re-register refused: HTTP " + res.status);
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(reregisterSubscription(event).catch((err) => {
    console.error("Antares: push re-register failed; the notifications panel will offer to turn it back on.", err);
  }));
});
