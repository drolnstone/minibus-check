/* Offline shell for the SUNDAY BUS page (the passenger app).

   This is a SEPARATE worker from the driver app's sw.js, and it lives in the
   /sunday/ folder on purpose.

   A service worker can only take charge of pages at or below its own folder.
   Put this file at the site root and it would fight the driver app for the
   same name; put it here and it takes charge of exactly one page, which is
   the whole of what a passenger ever sees.

   The two workers must never cache the same file. The driver app's shell used
   to include ./sunday/index.html, which meant a phone with both apps could
   hold two copies of the passenger page at two different versions and serve
   whichever worker answered first. That entry has been removed from the
   driver's sw.js in the same release that added this file. If you are
   deploying this on its own, deploy that change with it.

   BUMP CACHE below after editing index.html in this folder, or phones keep
   the old copy. */
const CACHE_PREFIX = "minibus-sunday-";
const CACHE = CACHE_PREFIX + "v1.235.0";

/* What a passenger needs to see a page at all.

   ../logo.png sits at the site root, outside this worker's folder. It is
   still cached and still served: a worker's folder decides which PAGES it
   takes charge of, not which files those pages are allowed to ask for. Once
   this worker is in charge of the passenger page, it sees every request that
   page makes, wherever the file lives.

   The icons are deliberately not here. A phone fetches those once, when the
   page is added to the home screen, and the operating system keeps them from
   then on. Caching them again would cost space and buy nothing. */
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "../logo.png"
];

/* Precache a file WITHOUT letting the browser answer from its own cache.

   Pages serves these files with a ten minute freshness, and cache.add goes
   through the browser's ordinary HTTP cache like any other fetch. Without
   this, a worker installing within ten minutes of a deploy would build a
   brand new cache out of the OLD files and then serve them for as long as
   that version lasted — so bumping the number above would appear to do
   nothing, which is worse than not bumping it, because it looks like the
   deploy failed rather than the cache.

   Wrapped, because constructing a Request with a cache mode is not universal.
   A phone that cannot do it should still get a cached page, ten minutes stale
   at worst, rather than no page at all. */
function shellRequest(u) {
  try { return new Request(u, { cache: "reload" }); }
  catch (err) { return u; }
}

self.addEventListener("install", (e) => {
  /* One at a time. A single missing file used to fail addAll outright, which
     left the page uncached rather than nearly cached. */
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => c.add(shellRequest(u)).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

/* Only ever this app's OWN old caches.

   caches.keys() answers for the whole site, not for this worker. Filtering on
   "anything that is not my current name" therefore deleted the OTHER app's
   cache every time this worker activated — and the other app's worker
   returned the favour on its next activation. Two apps on one phone, each
   quietly wiping the other, and neither of them working offline afterwards.
   Nothing visible would have gone wrong until somebody lost signal.

   Match the prefix. Delete only our own. */
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((k) => Promise.all(k
        .filter((x) => x !== CACHE && x.indexOf(CACHE_PREFIX) === 0)
        .map((x) => caches.delete(x))))
      .then(() => self.clients.claim())
  );
});

/* How long the network gets before the cache answers instead.

   Network first is right and it stays: a passenger opening the link on
   Sunday morning must not be reading last week's timetable out of a cache.
   But this worker had no timeout of any kind. callFetch's twenty five second
   race lives in index.html; this file calls bare fetch, so a phone on a
   network that goes nowhere — which is a bus stop, not the middle of
   nowhere — held the socket until the browser gave up. A minute or more on
   iOS, with a perfect copy of the page sitting in the cache the whole time.

   No signal at all was never the problem. fetch rejects in milliseconds and
   the cache answers instantly, which is what everything below was written
   for. It is the network that opens a socket and then says nothing that
   this exists for.

   Three seconds keeps network first in every normal case and gives it up
   only where the network was not going to answer anyway. */
const SHELL_WAIT = 3000;

/* Whatever we cached, when the network cannot better it. Still fully offline:
   the cached copy answers the moment the network fails. */
function freshFirst(request, fallback) {
  const settle = (res) => caches.match(request).then((hit) => {
    if (hit) return hit;
    if (!fallback) return res || Response.error();
    return caches.match(fallback).then((f) => f || res || Response.error());
  });

  const net = fetch(request)
    .then((res) => {
      /* Only keep an answer worth keeping. Storing whatever came back meant a
         404 during an upload, or a Pages error page served for a second while
         a deploy settled, was written into the cache and handed out from then
         on. One transient miss became a permanent one, and reloading could
         not fix it because the reload was answered from the cache. */
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
        return res;
      }
      /* A server that answers badly has not answered. Same path as a failure:
         a passenger at a bus stop should get the page he had yesterday, not
         an error page, when the good copy is sitting in the cache. */
      return settle(res);
    })
    .catch(() => settle(null));

  /* The cached copy answers if the network has not spoken by SHELL_WAIT.

     It deliberately never resolves when there is nothing cached. With no copy
     to fall back on, waiting for the network is the only thing left to do,
     and the race below simply runs as long as it has to — which is the old
     behaviour, kept exactly, for the one case where it was the right answer.

     The fetch above is NOT abandoned and NOT cancelled. It runs on and still
     writes the fresh copy into the cache, so a phone handed yesterday's page
     at the kerb is running today's by its next launch. */
  const waited = new Promise((resolve) => {
    setTimeout(() => {
      caches.match(request)
        .then((hit) => hit || (fallback ? caches.match(fallback) : null))
        .then((hit) => { if (hit) resolve(hit); })
        .catch(() => {});
    }, SHELL_WAIT);
  });

  return Promise.race([net, waited]);
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);

  /* ANYTHING NOT ON THIS SITE goes straight to the network, untouched.

     This used to name script.google and googleusercontent. That was correct
     for exactly as long as Apps Script was the only server this app talked
     to. The moment the live calls moved to the Worker, a named-host test
     stopped covering them — and an uncovered API call falls through to the
     cache-first branch at the bottom of this handler, which would have
     served a booking reply, or a bus position, out of a cache. A cached bus
     position is worse than none: it is a wrong answer wearing the clothes of
     a right one.

     Testing the ORIGIN instead cannot go stale. This worker exists to cache
     the app's own files; every server it will ever talk to is somewhere
     else, and every one of them is now covered without being named. */
  if (url.origin !== self.location.origin) return;
  if (e.request.method !== "GET") return;

  /* The page itself: network first, so a passenger who opens the link on
     Sunday morning is never reading last week's timetable out of a cache. */
  if (e.request.mode === "navigate" || url.pathname.endsWith("/index.html")) {
    e.respondWith(freshFirst(e.request, "./index.html"));
    return;
  }

  /* Everything else the page asks for: the logo, the manifest. Cache first,
     it rarely changes, and it keeps the page instant. */
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit) return hit;
      return fetch(e.request)
        .then((res) => {
          if (res && res.ok) {                 /* see freshFirst above */
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => Response.error());
    })
  );
});

/* ==========================================================================
   BEING WOKEN
   ==========================================================================

   The push that arrives carries NOTHING. That is on purpose: this asks the
   live server what it means, right now, and shows the answer. A push that sat
   in a tunnel for four minutes therefore says where the bus is at the moment
   the phone is looked at, not where it was when somebody tapped.

   Something is ALWAYS shown. A browser that sees a push event produce no
   notification counts it against the site and eventually stops delivering
   them at all, so every path below ends in showNotification — the real
   message when the server answers, a plain one when it cannot. */
const LIVE_API = "https://minibus-api.asimbassey.workers.dev";

self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    let say = { title: "Sunday Bus", body: "Open the app for the latest.", tag: "bus", url: "./" };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        const res = await fetch(LIVE_API, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ action: "pushwhat", endpoint: sub.endpoint })
        });
        const out = await res.json();
        if (out && out.ok && out.title) say = out;
      }
    } catch (err) { /* the plain one, below */ }

    await self.registration.showNotification(say.title, {
      body: say.body || "",
      tag: say.tag || "bus",          /* one line per subject, replaced not stacked */
      renotify: true,
      icon: "../icon-192.png",
      badge: "../icon-192.png",
      data: { url: say.url || "./", rid: say.rid || "" }
    });
  })());
});

/* Tapping it opens the app rather than a new copy of it. A driver with the
   page already open in a tab gets that tab, focused, not a second one. */
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  /* Opened (v1.231.0): the tap goes on the alert's line in What went out. */
  const rid = (e.notification.data && e.notification.data.rid) || "";
  if (rid) {
    e.waitUntil((async () => {
      try {
        const sub = await self.registration.pushManager.getSubscription();
        await fetch(LIVE_API, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
                                body: JSON.stringify({ action: "pushopen", endpoint: sub ? sub.endpoint : "", rid }) });
      } catch (err) {}
    })());
  }
  const want = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (c.url.indexOf(self.registration.scope) === 0 && "focus" in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(want);
  })());
});
