/* Offline shell for the minibus check.
   BUMP THIS after editing index.html or config.js, or phones keep the old copy. */
const CACHE_PREFIX = "minibus-check-";
const CACHE = CACHE_PREFIX + "v1.237.0";

/* config.js is precached deliberately. Without it, a phone that had never
   fetched it successfully would fall through to the index.html fallback and
   receive a page of HTML where the settings file should be. That fails as a
   syntax error, window.CONFIG never gets set, and the app boots with no
   vehicles, no drivers and no endpoint, silently. */
const SHELL = [
  "./",
  "./index.html",
  "./config.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./logo.png",
  "./icon-driver-180.png",
  "./icon-sunday-180.png",
  "./icon-sunday-512.png"
  /* The passenger page used to be cached here as well. It is not any more.
     It has its own worker at ./sunday/sw.js, and two workers holding two
     copies of one file is how a phone ends up serving last week's page from
     a cache nobody thought to look in. The icons above stay: they are the
     home screen tiles for BOTH apps and they are served from this folder. */
];

/* Precache a file WITHOUT letting the browser answer from its own cache.

   A new CACHE name above is supposed to mean phones take the new copy. It
   did not quite. Pages serves these files with a ten minute freshness, and
   cache.add goes through the browser's ordinary HTTP cache like any other
   fetch, so a new worker installing within ten minutes of a deploy would
   dutifully build a brand new cache out of the old files — and then serve
   them for as long as that version lasted. Bumping the number appeared to do
   nothing, which is worse than not bumping it, because it looks like the
   deploy that failed rather than the cache that lied.

   cache:"reload" bypasses the HTTP cache for the fetch and refreshes it on
   the way past. Wrapped, because constructing a Request with a cache mode is
   not universal and a phone that cannot do it should still get a cached app,
   ten minutes stale at worst, rather than no app at all. */
function shellRequest(u) {
  try { return new Request(u, { cache: "reload" }); }
  catch (err) { return u; }
}

self.addEventListener("install", (e) => {
  /* One missing file used to fail addAll outright, which left the whole app
     uncached rather than nearly cached. Add them one at a time so a stray
     404 costs one file instead of everything. */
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

   Network first is right and it stays: a driver opening the app on Sunday
   morning must not be reading last month's rota out of a cache. But this
   worker had no timeout of any kind. callFetch's twenty five second race
   lives in index.html; this file calls bare fetch, so a phone on a network
   that goes nowhere — which is the car park, not the middle of nowhere —
   held the socket until the browser gave up. A minute or more on iOS, with
   a perfect copy of the app sitting in the cache the whole time. And it
   happened twice in series: once for the page, then again for config.js,
   which blocks the entire app script behind it.

   No signal at all was never the problem. fetch rejects in milliseconds and
   the cache answers instantly, which is what everything below was written
   for. It is the network that opens a socket and then says nothing that
   this exists for.

   Three seconds keeps network first in every normal case and gives it up
   only where the network was not going to answer anyway. */
const SHELL_WAIT = 3000;

/* Whatever we cached, when the network cannot better it. Used for the files
   that must not go stale. Still fully offline: the cached copy answers
   instantly the moment the network fails.

   fallback is the page to hand back when there is nothing cached for this
   exact request. It must be the right app: see the bus branch below. */
function freshFirst(request, fallback) {
  /* Nothing cached for this request, and nothing cached for its fallback
     either. Hand back whatever the network gave us, even when that is an
     error: a real 404 from the server tells somebody more than a blank
     failure does, and there is nothing better to offer. */
  const settle = (res) => caches.match(request).then((hit) => {
    if (hit) return hit;
    if (!fallback) return res || Response.error();
    return caches.match(fallback).then((f) => f || res || Response.error());
  });

  const net = fetch(request)
    .then((res) => {
      /* Only keep an answer worth keeping. This used to store whatever came
         back, so a 404 during an upload, or a Pages error page served for a
         second while a deploy settled, was written into the cache and handed
         out from then on. One transient miss became a permanent one, and no
         amount of reloading fixed it because the reload was answered from the
         cache. */
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
        return res;
      }

      /* The server answered, and answered badly: the same 404 mid-upload, the
         same Pages error page while a deploy settles. Refusing to CACHE that
         was only half the job. It was still handed to the driver, so a phone
         opened at the wrong ten seconds showed an error page while a perfectly
         good copy of the app sat in the cache underneath it, and the app the
         cache exists to protect was the one thing he could not reach.

         A server that answers badly is a server that has not answered. Treated
         from here exactly like a failed fetch. */
      return settle(res);
    })
    .catch(() => settle(null));

  /* The cached copy answers if the network has not spoken by SHELL_WAIT.

     It deliberately never resolves when there is nothing cached. With no copy
     to fall back on, waiting for the network is the only thing left to do,
     and the race below simply runs as long as it has to — which is the old
     behaviour, kept exactly, for the one case where it was the right answer.

     The fetch above is NOT abandoned and NOT cancelled. It runs on and still
     writes the fresh copy into the cache, so a phone handed the cached app at
     eight on Sunday morning is running the new one by its next launch. That
     is the whole trade: the driver waits three seconds instead of a minute,
     and pays for it by being one launch behind on a morning when the network
     was failing anyway. */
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

  // The passenger booking page is a different app with its own worker, and
  // this one keeps its hands off it entirely. Answering here would put a
  // second copy of the passenger page in a second cache, at whatever version
  // this worker happened to be built at, and the phone would then serve
  // whichever of the two answered first.
  //
  // Returning without responding is not a gap. A phone that has opened the
  // passenger page is controlled by that page's own worker, which never sees
  // this handler at all. A phone that has not is a driver's phone reaching
  // for a page it does not use, and the plain network is the right answer.
  if (url.pathname.indexOf("/sunday/") !== -1) return;

  // The page an email links to is never cached, by this worker or any other.
  //
  // It is opened once, from a message, to make a decision, and a decision
  // served from a cache is a decision made against a stale picture of the
  // morning: a bus somebody else has already authorised, a request already
  // answered. It has no worker of its own for the same reason.
  //
  // Returning without responding hands it to the plain network, which is
  // exactly right. If there is no signal the page does not load, and a page
  // that does not load is a far better answer here than one that loads and is
  // wrong.
  if (url.pathname.indexOf("/do/") !== -1) return;
  // The coordinator's app, likewise. From v1.96.4 it has its own worker at
  // ./coord/sw.js, which keeps its page for opening with no signal, and its
  // navigation must never fall back to this app's index.html, which is a
  // different app.
  if (url.pathname.indexOf("/coord/") !== -1) return;

  // config.js: always try the network first so endpoint and rota changes
  // land quickly.
  if (url.pathname.endsWith("/config.js")) {
    e.respondWith(freshFirst(e.request, null));
    return;
  }

  // The page itself: network first as well. A driver opening the app on
  // Sunday morning should not be reading last month's rota screen because
  // an old copy was sitting in the cache.
  if (e.request.mode === "navigate" || url.pathname.endsWith("/index.html")) {
    e.respondWith(freshFirst(e.request, "./index.html"));
    return;
  }

  // Everything else (icons, logo, manifest) is cache first: it rarely
  // changes and this keeps the app instant.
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
        /* A vehicle check open in the app, from v1.117.0: the page leaves a
           flag here while one is under way, so the server never answers
           "Vehicle check not started" to a phone in the middle of one. */
        let checking = false;
        try {
          const f = await (await caches.open("minibus-flags")).match("./__checking");
          if (f) checking = Date.now() - Number(await f.text()) < 2 * 3600000;
        } catch (err) {}
        const res = await fetch(LIVE_API, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ action: "pushwhat", endpoint: sub.endpoint, checking })
        });
        const out = await res.json();
        if (out && out.ok && out.title) say = out;
      }
    } catch (err) { /* the plain one, below */ }

    await self.registration.showNotification(say.title, {
      body: say.body || "",
      tag: say.tag || "bus",          /* one line per subject, replaced not stacked */
      renotify: true,
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      data: { url: say.url || "./", rid: say.rid || "" }
    });

    /* A coordinator's alert, from v1.96.6, after the Ushers app: the unread
       count on the home-screen icon where the phone allows it, and any open
       copy of the coordinator's app told at once, so its bell and strip do
       not wait for its next look. Nothing for a driver's own alerts. */
    if (String(say.tag || "").indexOf("c|") === 0) {
      try {
        const n = Number(say.unread);
        if (n > 0 && self.navigator.setAppBadge) await self.navigator.setAppBadge(n);
      } catch (err) {}
      try {
        const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        all.forEach((c) => c.postMessage({ type: "minibus:coordalert" }));
      } catch (err) {}
    }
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
  const full = (e.notification.data && e.notification.data.url) || "./";
  /* A screen to open, from v1.145.0: "./#stops" opens Stops and bookings.
     From v1.235.0 every alert names its screen: "./#rota", "./#check",
     and "coord/#open:bookings" for the Coordinator App. */
  const cut = full.indexOf("#");
  const hash = cut === -1 ? "" : full.slice(cut);
  const want = cut === -1 ? full : (full.slice(0, cut) || "./");
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    /* A coordinator's alert opens the coordinator's app. Bringing whatever
       window was open to the front, which is right for everything the driver
       app says, would leave him looking at the driver app instead. */
    const place = new URL(want, self.registration.scope).href;
    const elsewhere = want !== "./";
    /* The Driver App's own window for its own alerts (v1.235.0): an open
       Coordinator App or Sunday Bus sits inside this scope too, and was
       brought to the front with the driver's screen sent to it. */
    const other = (u) => /^(coord|sunday)\//.test(u.slice(self.registration.scope.length));
    for (const c of all) {
      if (c.url.indexOf(self.registration.scope) !== 0 || !("focus" in c)) continue;
      if (elsewhere ? c.url.indexOf(place) === 0 : !other(c.url)) {
        if (hash) { try { c.postMessage({ go: hash.slice(1) }); } catch (err) {} }
        return c.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(place + hash);
  })());
});
