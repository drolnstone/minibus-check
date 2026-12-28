/* THE PASSENGER PAGE, ON THE 27 SEPTEMBER RULINGS.

   The real page, in Chromium, at phone width, answered by a stand-in for the
   Worker built from the real stops. Each check fails on v1.74.10 and passes
   on v1.75.0.

     node tests/browser/passenger.mjs [P1,P2,...]

   Photographs go to $SHOTS (default: the system temp folder), for a person to
   look at. */
import { browser, done, KEY, REAL, OUT } from "./lib.mjs";
import { mkdirSync } from "node:fs";

const PORT = Number(process.env.MINIBUS_PORT || 8113);
const ONLY = (process.argv[2] || "").split(",").filter(Boolean);
const want = (id) => !ONLY.length || ONLY.includes(id);
const results = [];
function check(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok });
  console.log((ok ? "  ✓ " : "  ✗ ") + id + "  " + name + (ok ? "" : "   [" + detail + "]"));
}
try { mkdirSync(OUT, { recursive: true }); } catch (e) {}

const pub = (s) => ({ route: s.route, id: s.id, time: s.time, stop: s.stop, postcode: s.postcode,
                      arrival: s.kind === "arrival", depart: false });
const STOPS = REAL.stops.filter((s) => s.kind === "pickup").map(pub);
const ARRIVALS = REAL.stops.filter((s) => s.kind === "arrival").map(pub);
const S03 = STOPS.find((s) => s.id === "S03");

async function passenger(o) {
  o = o || {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, serviceWorkers: "block", userAgent: o.ua || undefined });
  const pg = await ctx.newPage();
  const errs = [], asked = [];
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  /* A phone that has never been asked about notifications, and has already
     seen the install sheet, so the alerts offer is the one that comes up.
     firstVisit: it has not seen the install sheet either. lookupNow: the
     subscription lookup answers at once, as it does on any visit after a
     service worker is installed, instead of after the four second wait. */
  await pg.addInitScript(`(() => {
    ${o.firstVisit ? "" : 'try { localStorage.setItem("bus.install.v1", "1"); } catch (e) {}'}
    ${o.lookupNow ? `try {
      const pm = { getSubscription: async () => null, subscribe: async () => { throw new Error("no"); } };
      Object.defineProperty(navigator.serviceWorker, "ready", { get: () => Promise.resolve({ pushManager: pm }), configurable: true });
      navigator.serviceWorker.register = async () => ({ pushManager: pm });
    } catch (e) {}` : ""}
    ${o.watch ? `try { localStorage.setItem("bus.watch.v1", JSON.stringify({ date: ${JSON.stringify(KEY)}, stopId: ${JSON.stringify(o.watch)} })); } catch (e) {}` : ""}
    ${o.theme ? `try { localStorage.setItem("bus.theme.v1", ${JSON.stringify(o.theme)}); } catch (e) {}` : ""}
    ${o.pid ? 'try { localStorage.setItem("bus.pid.v1", "pid-me"); localStorage.setItem("bus.phone.v1", "07700900123"); } catch (e) {}' : ""}
    try { Object.defineProperty(Notification, "permission", { get: () => "default", configurable: true }); } catch (e) {}
    if (window.PushManager) PushManager.prototype.getSubscription = async function () { return null; };
  })()`);
  await pg.route("**://*.workers.dev/**", async (route) => {
    const u = new URL(route.request().url());
    const p = u.searchParams;
    asked.push(u.search);
    if (route.request().method() === "POST") asked.push("POST " + (route.request().postData() || ""));
    let body = { ok: true, server: "w2.16.0", sheet: "v1.80.0" };
    if (p.get("bus")) {
      body = Object.assign(body, { date: KEY, closed: !!o.closed, rolled: false,
        cutoff: "Sunday 09:30", stops: STOPS, arrivals: ARRIVALS, off: [], counts: o.counts ? o.counts() : { S03: 3, N02: 2 },
        driver: o.driver || null, phone: o.booked ? "07700900123" : "", stopGone: "",
        mine: (o.mine ? o.mine() : o.booked) ? { stopId: "S03", seats: 2 } : null, seats: o.seats || {} });
      if (o.coordinator) body.coordinator = o.coordinator;
      if (o.specials) { body.specials = o.specials; body.sunday = KEY; if (p.get("date")) body.date = p.get("date");
                        body.homeAsk = o.specials.some((x) => x.date === body.date); }
    } else if (p.get("trip")) {
      body = Object.assign(body, (typeof o.trip === "function" ? o.trip(p) : o.trip) ||
                                 { live: false, why: "open", date: KEY });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  /* The live server's open line (v1.202.0): held here, pings answered. */
  const lines = [];
  await pg.routeWebSocket(/workers\.dev/, (ws) => {
    lines.push(ws);
    ws.onMessage((m) => { if (m === "ping") ws.send("pong"); });
  });
  await pg.goto("http://127.0.0.1:" + PORT + "/sunday/", { waitUntil: "networkidle" });
  /* The subscription lookup waits up to four seconds for a service worker
     that is blocked here, then the offer rises half a second later. */
  await pg.waitForTimeout(o.wait || 5200);
  await pg.addStyleTag({ content: 'img { visibility: hidden }' });
  const me = { pg, ctx, errs, asked, lines };
  me.text = (sel) => pg.$eval(sel, (n) => (n.innerText || n.textContent || "").trim()).catch(() => "");
  me.up = () => pg.$eval("#alertAsk", (n) => n.classList.contains("is-on")).catch(() => false);
  me.howUp = () => pg.$eval("#how", (n) => n.classList.contains("is-on")).catch(() => false);
  me.shot = (name) => pg.screenshot({ path: OUT + "/" + name + ".png" });
  return me;
}

/* P1: somebody with no seat is offered alerts, and told to book */
if (want("P1")) {
  const me = await passenger({});
  const up = await me.up();
  const line = await me.text("#alertAskLine");
  const title = await me.text("#alertAskTitle");
  await me.shot("P1-offer-no-booking");
  check("P1", "a phone with no booking is offered alerts and told to book",
        up && line === "No seat booked." && /alerts/i.test(title),
        "offer up " + up + ", title '" + title + "', line '" + line + "'");
  await me.ctx.close();
}

/* P2: somebody with a seat is offered alerts and told what they have booked */
if (want("P2")) {
  const me = await passenger({ booked: true, pid: true });
  const up = await me.up();
  const line = await me.text("#alertAskLine");
  await me.shot("P2-offer-booked");
  check("P2", "a booked phone is told its stop, seats and Sunday on the offer",
        up && line.indexOf("Booked for ") === 0 && line.indexOf(S03.stop) > -1 && /2 seats\.$/.test(line),
        "offer up " + up + ", line '" + line + "'");
  await me.ctx.close();
}

/* The live panel, once bookings have closed and the bus has left church. */
const leftChurch = (over) => Object.assign({
  live: true, date: KEY, now: Date.now(), route: "South", watching: false,
  stop: S03.stop, stopId: "S03", scheduled: S03.time, started: true, ended: false,
  startedAtWords: "10:25", lastStop: "", lastAgo: 2, lastAtWords: "10:25",
  mine: "eta", offset: 4, etaWords: "10:41", minutes: 12, imminent: false
}, over || {});

/* P3: the estimate is on the page from the moment the bus leaves church */
if (want("P3")) {
  const me = await passenger({ booked: true, pid: true, closed: true, trip: leftChurch() });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const big = await me.text("#live .live-big");
  const sub = await me.text("#live .live-sub");
  const bold = await me.pg.$$eval("#live .live-sub b", (bs) => bs.map((b) => b.textContent));
  const rowTime = await me.pg.$eval('[data-stop="S03"] .stop-time', (t) =>
    ({ text: t.textContent, weight: getComputedStyle(t).fontWeight })).catch(() => ({}));
  const other = await me.pg.$eval('[data-stop="S04"] .stop-time', (t) =>
    ({ text: t.textContent, weight: getComputedStyle(t).fontWeight })).catch(() => ({}));
  await me.shot("P3-estimate-leaving-church");
  check("P3", "straight out of church the panel gives the estimate, in bold, with no timetabled time",
        big === "12 min" && bold.indexOf("10:41") > -1 && sub.indexOf("timetabled") === -1 &&
        sub.indexOf("4 minutes behind schedule") > -1 && sub.indexOf("Left Church 10:25") > -1,
        "big '" + big + "', sub '" + sub + "', bold " + JSON.stringify(bold));
  /* v1.229.0 (Asim, 20 Dec 2026): after Start trip an unbooked stop shows a
     dash, never a timetable time. */
  check("P3b", "his own stop's row shows the estimate in bold, and an unbooked row a plain dash",
        rowTime.text === "10:41" && Number(rowTime.weight) >= 700 && other.text === "\u2013" && Number(other.weight) < 600,
        "own row " + JSON.stringify(rowTime) + ", next row " + JSON.stringify(other));
  await me.ctx.close();
}

/* P4: ahead of schedule, in those words */
if (want("P4")) {
  const me = await passenger({ booked: true, pid: true, closed: true,
    trip: leftChurch({ offset: -2, lastStop: "Vicar Road", lastAtWords: "10:31", minutes: 5, etaWords: "10:35" }) });
  const sub = await me.text("#live .live-sub");
  check("P4", "a bus in front of the timetable is 'minutes ahead of schedule'",
        sub.indexOf("2 minutes ahead of schedule") > -1 && sub.indexOf("early") === -1,
        "sub '" + sub + "'");
  await me.ctx.close();
}

/* P5: an estimate past its time still tells him to be at his stop */
if (want("P5")) {
  const me = await passenger({ booked: true, pid: true, closed: true,
    trip: leftChurch({ lastStop: "Vicar Road", lastAtWords: "10:33", minutes: -4, imminent: true }) });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const big = await me.text("#live .live-big");
  const sub = await me.text("#live .live-sub");
  await me.shot("P5-estimate-kept");
  check("P5", "four minutes past the estimate the panel still says be at your stop, and not that the bus is a minute away",
        big === "Be at your stop" && sub.indexOf("a minute or two away") === -1 && sub.indexOf("10:41") > -1,
        "big '" + big + "', sub '" + sub + "'");
  await me.ctx.close();
}

/* P7, P7b: from v1.88.0. On a first visit the install offer and the alerts
   question rose on timers of their own, and whenever the subscription lookup
   answered before the stops landed the alerts question won and "Add to your
   phone" was never offered. The install offer now comes first, then the
   alerts question as it closes; an iPhone just shown the Home Screen steps is
   not asked the same thing again on the same visit. */
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
if (want("P7")) {
  const me = await passenger({ firstVisit: true, lookupNow: true, wait: 2500 });
  const howFirst = await me.howUp(), askFirst = await me.up();
  await me.shot("P7-install-first");
  await me.pg.evaluate(() => document.getElementById("howDone").click());
  await me.pg.waitForTimeout(1500);
  const askAfter = await me.up(), howAfter = await me.howUp();
  await me.shot("P7-then-alerts");
  check("P7", "a first visit is offered Add to your phone first, then alerts as it closes",
        howFirst && !askFirst && askAfter && !howAfter,
        "install sheet " + howFirst + ", alerts " + askFirst + " at first; then alerts " + askAfter + ", install " + howAfter);
  await me.ctx.close();
}
if (want("P7b")) {
  const me = await passenger({ firstVisit: true, lookupNow: true, ua: IPHONE, wait: 2500 });
  const howFirst = await me.howUp(), askFirst = await me.up();
  await me.pg.evaluate(() => document.getElementById("howDone").click());
  await me.pg.waitForTimeout(1500);
  const askAfter = await me.up();
  const title = await me.text("#alertAskTitle");
  await me.shot("P7b-iphone");
  check("P7b", "an iPhone shown the Home Screen steps is not asked to add it again on the same visit",
        howFirst && !askFirst && !askAfter,
        "install sheet " + howFirst + ", alerts " + askFirst + " at first; alerts after " + askAfter + " ('" + title + "')");
  await me.ctx.close();
}

/* P8: from w2.28.0 the live server names the driver to a booked phone on the
   morning, and the page's Message button shows with his name and a WhatsApp
   link that says where the passenger is booked. From v1.206.0 (Asim, 6 Dec
   2026) only until Start trip: once the bus is on the road the button goes,
   and the Call for the coordinator stands in its place. */
if (want("P8")) {
  const DRIVER = { name: "Bro Trevor", wa: "447700900222", route: "South" };
  const waOf = async (me) => {
    await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
    await me.pg.waitForTimeout(300);
    return me.pg.$eval("#wa", (n) => ({ shown: n.style.display !== "none" && !!n.offsetParent,
      text: (n.textContent || "").trim(), href: n.getAttribute("href") || "" })).catch(() => ({ shown: false }));
  };
  const before = await passenger({ booked: true, pid: true, closed: true, driver: DRIVER,
    trip: leftChurch({ started: false, startedAtWords: "", lastAtWords: "", mine: "waiting" }) });
  const btn = await waOf(before);
  await before.shot("P8-message-driver-before-start");
  await before.ctx.close();
  const running = await passenger({ booked: true, pid: true, closed: true, driver: DRIVER,
    trip: leftChurch({ mine: "served", servedAt: "10:41" }) });
  const onRoad = await waOf(running);
  /* The coordinator in the driver's place (this page has no coordinator
     number, so the words "Ring the transport group"). */
  const call = await running.pg.evaluate(() => /Not on it\? Ring /.test(document.body.innerText) &&
                                               !/Message Bro/.test(document.body.innerText));
  await running.shot("P8-no-message-on-the-road");
  await running.ctx.close();
  const ended = await passenger({ booked: true, pid: true, closed: true, driver: DRIVER,
    trip: leftChurch({ ended: true, mine: "served", servedAt: "10:41" }) });
  const gone = await waOf(ended);
  await ended.ctx.close();
  const text = decodeURIComponent((btn.href || "").split("?text=")[1] || "");
  check("P8", "a booked passenger can message the driver until Start trip; then Call, no Message",
        btn.shown && btn.text === "Message Bro Trevor" && btn.href.indexOf("https://wa.me/447700900222?text=") === 0 &&
        text.indexOf(S03.stop) > -1 && !onRoad.shown && call && !gone.shown,
        "before start " + btn.shown + " '" + btn.text + "', says stop " + (text.indexOf(S03.stop) > -1) +
        "; on the road " + onRoad.shown + ", Call " + call + "; after the run " + gone.shown);
}

/* P11 — v1.127.0 (Asim, 17 Oct 2026). Picked up, the line under it gives
   the time at church: the estimate, then "Due at church" once it has
   passed, then the arrival, or "finished" with no time. */
if (want("P11")) {
  const got = [];
  for (const church of [{ state: "eta", words: "10:58" }, { state: "due", words: "10:58" },
                        { state: "at", words: "10:57" }, { state: "done" }]) {
    const me = await passenger({ booked: true, pid: true, closed: true, trip: leftChurch({
      mine: "served", servedEvent: "pickup", servedAt: "10:42", ended: church.state === "at" || church.state === "done",
      church }) });
    await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
    await me.pg.waitForTimeout(300);
    got.push((await me.text("#live .live-big")) + " | " + (await me.text("#liveChurch")));
    /* At Church, facts only (v1.203.0): no "Not on it?", no Call. */
    if (church.state === "at" || church.state === "done") {
      const t = await me.text("#live");
      if (/Not on it|Call/i.test(t)) got.push("still asks: " + t);
    }
    await me.shot("P11-church-" + church.state);
    await me.ctx.close();
  }
  const want11 = ["Picked up at 10:42 | Church about 10:58",
                  "Picked up at 10:42 | Due at Church 10:58. Arrival not recorded.",
                  "Picked up at 10:42 | Arrived at Church 10:57",
                  "Picked up at 10:42 | The bus has finished its run"];
  check("P11", "picked up: Church about, Due at church, At church at, or finished with no time",
        got.join("\n") === want11.join("\n"), got.join(" / "));
}

/* P9 — v1.96.3. Auto, Light, Dark and the green of this page's own icon,
   and nothing else. A phone left on navy from before follows the phone. */
if (want("P9")) {
  const me = await passenger({ theme: "navy", wait: 600 });
  const look = () => me.pg.evaluate(() => ({
    chips: Array.prototype.map.call(document.querySelectorAll("#themes [data-theme-set]"), (b) => b.getAttribute("data-theme-set")).join(),
    on: Array.prototype.map.call(document.querySelectorAll("#themes .on"), (b) => b.getAttribute("data-theme-set")).join(),
    theme: document.documentElement.getAttribute("data-theme"),
    bar: document.querySelector('meta[name="theme-color"]').getAttribute("content"),
    steel: getComputedStyle(document.documentElement).getPropertyValue("--steel").trim() }));
  const before = await look();
  await me.pg.evaluate(() => document.querySelector('#themes [data-theme-set="green"]').click());
  await me.pg.waitForTimeout(150);
  const after = await look();
  await me.shot("P9-green");
  await me.ctx.close();
  check("P9", "the passenger page offers Auto, Light, Dark and Green, the colour of its own icon",
        before.chips === "auto,light,dark,green" && before.on === "auto" && before.theme === "light" &&
        after.theme === "green" && after.on === "green" && after.steel.toUpperCase() === "#00923F" &&
        after.bar.toUpperCase() === "#00923F" && !me.errs.length,
        JSON.stringify({ before, after, errors: me.errs }));
}

/* P10 — v1.107.0 (Asim, 11 Oct). Bookings closed and no seat on this phone:
   a Call button for whoever takes the coordinator's calls today, where it
   said "tell the group". A booked phone gets no button there. */
if (want("P10")) {
  const today = { name: "Bro Calvin", phone: "07399671575" };
  const me = await passenger({ closed: true, coordinator: today });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const note = await me.pg.evaluate(() => {
    const n = Array.prototype.find.call(document.querySelectorAll(".note-warn"), (x) => /Bookings have closed/.test(x.textContent));
    const a = n && n.querySelector("a.callbtn");
    return { text: n ? n.textContent.trim() : "", href: a ? a.getAttribute("href") : "" };
  });
  await me.shot("P10-closed-call");
  await me.ctx.close();
  const seat = await passenger({ closed: true, booked: true, pid: true, coordinator: today });
  const seatNote = await seat.pg.evaluate(() => {
    const n = Array.prototype.find.call(document.querySelectorAll(".note-warn"), (x) => /Bookings have closed/.test(x.textContent));
    return n ? { text: n.textContent.trim(), call: !!n.querySelector("a.callbtn") } : null;
  });
  await seat.ctx.close();
  check("P10", "bookings closed with no seat shows Call for today's coordinator, not 'tell the group'",
        note.href === "tel:07399671575" && /Call Bro Calvin/.test(note.text) && !/group/i.test(note.text) &&
        seatNote && !seatNote.call,
        JSON.stringify({ note, seatNote }));
}

/* P12: a full route says "You may be on a second trip." in red under the
   line that ends "Bus full", in place of "Every seat is booked." (v1.190.0),
   and nothing about a second trip above Confirm. */
if (want("P12")) {
  const me = await passenger({ pid: true, seats: { North: { reg: "MB01", seats: 2, booked: 2 } } });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const line = await me.pg.evaluate(() => {
    const n = document.querySelector(".summary-full"), b = n && n.querySelector("b.room-full");
    return n ? { text: n.textContent.trim(), bold: b ? b.textContent : "", red: b ? getComputedStyle(b).color : "",
                 want: (() => { const t = document.createElement("span"); t.style.color = "var(--stop)"; document.body.appendChild(t);
                                const c = getComputedStyle(t).color; t.remove(); return c; })() } : null;
  });
  await me.shot("P12-full-second-trip");
  await me.pg.click('[data-stop="N05"]'); await me.pg.waitForTimeout(300);
  await me.pg.click("#seatsUp"); await me.pg.waitForTimeout(300);
  const box = await me.text("#seatsBox");
  check("P12", "a full route says 'You may be on a second trip.' in red, no 'Every seat is booked', nothing above Confirm",
        line && line.bold === "You may be on a second trip." && !/Every seat/.test(line.text) &&
        /Call /.test(line.text) && line.red === line.want && !/second trip/i.test(box),
        JSON.stringify({ line, box }));
  await me.ctx.close();
}

/* P13: no "N seats left" (v1.200.0, Asim 5 Dec 2026). Two seats left on
   North and South with room: tabs and summary give the people count only. */
if (want("P13")) {
  const me = await passenger({ pid: true, seats: { North: { reg: "MB01", seats: 16, booked: 14 },
                                                   South: { reg: "MB02", seats: 16, booked: 15 } } });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const page = await me.pg.evaluate(() => document.body.innerText);
  await me.shot("P13-no-seats-left");
  check("P13", "two seats left shows no 'seats left' on the tabs or the summary, and no 'Bus full'",
        !/seats? left/i.test(page) && !/Bus full/.test(page), page.slice(0, 300));
  await me.ctx.close();
}

/* P14: five seconds, whatever the state (v1.201.0, Asim 6 Dec 2026). After
   09:30, booked at S03, own stop already picked up and not on the bus: the
   page used to stop asking. A coordinator cancels the booking; the open page
   shows it inside about five seconds without being reopened. */
if (want("P14")) {
  let held = true;
  const me = await passenger({ pid: true, closed: true, mine: () => held,
    counts: () => (held ? { S03: 3, N02: 2 } : { S03: 1, N02: 2 }),
    trip: leftChurch({ mine: "served", servedEvent: "picked", church: { state: "done", words: "" } }) });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const before = await me.pg.evaluate(() => document.body.innerText);
  const n0 = me.asked.filter((q) => /[?&]bus=1/.test(q)).length;
  held = false;
  await me.pg.waitForTimeout(6500);
  const after = await me.pg.evaluate(() => document.body.innerText);
  const n1 = me.asked.filter((q) => /[?&]bus=1/.test(q)).length;
  const t0 = me.asked.filter((q) => /[?&]trip=1/.test(q)).length;
  await me.pg.waitForTimeout(5200);
  const t1 = me.asked.filter((q) => /[?&]trip=1/.test(q)).length;
  await me.shot("P14-cancel-shows");
  check("P14", "after 09:30 a cancelled booking shows within about five seconds, and the page keeps asking",
        before !== after && n1 > n0 && t1 > t0 && !me.errs.length,
        "changed " + (before !== after) + ", bus asks " + n0 + "->" + n1 + ", trip asks " + t0 + "->" + t1 + ", errors " + me.errs.join("; "));
  await me.ctx.close();
}

/* P15: server push (v1.202.0). The page holds a line to the live server;
   told "changed", it asks again at once, well inside the five seconds. */
if (want("P15")) {
  let held = true;
  const me = await passenger({ pid: true, closed: true, mine: () => held,
    counts: () => (held ? { S03: 3, N02: 2 } : { S03: 1, N02: 2 }),
    trip: leftChurch({ mine: "served", servedEvent: "picked", church: { state: "done", words: "" } }) });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const before = await me.pg.evaluate(() => document.body.innerText);
  const open = me.lines.length;
  held = false;
  const t0 = Date.now();
  if (open) me.lines[me.lines.length - 1].send(JSON.stringify({ t: "changed", what: "coord", at: Date.now() }));
  let after = before;
  while (Date.now() - t0 < 4000 && after === before) {
    await me.pg.waitForTimeout(100);
    after = await me.pg.evaluate(() => document.body.innerText);
  }
  const took = Date.now() - t0;
  await me.shot("P15-push");
  check("P15", "told 'changed' down the line, the open page shows a cancellation in about a second",
        open >= 1 && before !== after && took < 2000 && !me.errs.length,
        "lines " + open + ", changed " + (before !== after) + " in " + took + " ms, errors " + me.errs.join("; "));
  await me.ctx.close();
}

/* P16: the bus without tapping a stop (v1.203.0, Asim 6 Dec 2026). No
   booking, after 09:30: lands on North and shows the North bus; South on
   screen shows the South bus; no "Tap your stop" line. */
const routeTrip = (p) => {
  if (p.get("s")) return { live: true, date: KEY, watching: true, stop: S03.stop, stopId: "S03",
    route: "South", scheduled: S03.time, started: true, ended: true, mine: "served", servedEvent: "pickup",
    servedAt: "10:47", church: { state: "at", words: "11:19" } };
  if (p.get("rt") === "North") return { live: true, view: "route", date: KEY, route: "North",
    started: true, ended: false, bus: "running", startedAtWords: "09:56", lastStop: "Scarisbrick Drive",
    lastAtWords: "10:12", next: { stop: "Bedford Road", id: "N05", words: "10:18" } };
  if (p.get("rt") === "South") return { live: true, view: "route", date: KEY, route: "South",
    started: false, ended: false, bus: "notstarted", departWords: "09:50" };
  return { live: false, why: "nobooking", date: KEY };
};
if (want("P16")) {
  const me = await passenger({ closed: true, trip: routeTrip });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(600);
  const north = (await me.text("#live .live-eyebrow")) + " | " + (await me.text("#live .live-big")) + " | " + (await me.text("#live .live-sub"));
  const body = await me.pg.evaluate(() => document.body.innerText);
  await me.shot("P16-north");
  await me.pg.click('[data-route="South"]');
  await me.pg.waitForTimeout(800);
  const south = (await me.text("#live .live-eyebrow")) + " | " + (await me.text("#live .live-big")) + " | " + (await me.text("#live .live-sub"));
  await me.shot("P16-south");
  const want16n = /north bus \| Last stop: Scarisbrick Drive, 10:12 \| Next stop: Bedford Road, about 10:18/i;
  const want16s = /south bus \| Not started yet \| Leaves Church 09:50/i;
  check("P16", "no booking, no tap: the bus on the tab on screen, and it follows the tab",
        want16n.test(north) && want16s.test(south) && !/Tap your stop/i.test(body) &&
        me.asked.some((q) => /rt=North/.test(q)) && me.asked.some((q) => /rt=South/.test(q)) && !me.errs.length,
        north + " / " + south + ", errors " + me.errs.join("; "));
  await me.ctx.close();
}

/* P17: a stop watched on South. Opens on North with the North bus; on the
   South tab the watched stop, and after Church facts only, no Call in it. */
if (want("P17")) {
  const me = await passenger({ closed: true, watch: "S03", trip: routeTrip,
    coordinator: { name: "Bro Asim", phone: "07700900999" } });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(600);
  const tab = await me.pg.$eval('[data-route][aria-selected="true"]', (n) => n.getAttribute("data-route")).catch(() => "");
  const first = await me.text("#live .live-eyebrow");
  await me.pg.click('[data-route="South"]');
  await me.pg.waitForTimeout(800);
  const live = await me.text("#live");
  await me.shot("P17-watched-at-church");
  check("P17", "watching a South stop: opens on North; South shows the stop, Arrived at Church, no Call",
        tab === "North" && /north bus/i.test(first) && /Watching/i.test(live) &&
        /Arrived at Church 11:19/.test(live) && !/Not on it|Call/i.test(live) && !me.errs.length,
        "tab " + tab + ", first " + first + ", panel " + live.replace(/\s+/g, " ") + ", errors " + me.errs.join("; "));
  await me.ctx.close();
}

/* P18 (v1.218.0, Asim 13 Dec 2026): after the close a booked stop's time is
   bold, a stop nobody booked is faint, Church bold; before it all plain. */
if (want("P18")) {
  const look = async (o) => {
    const me = await passenger(o);
    await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
    await me.pg.click('[data-route="South"]').catch(() => {});
    await me.pg.waitForTimeout(500);
    const r = await me.pg.evaluate(() => {
      const row = (sel) => { const n = document.querySelector(sel + " .stop-time"); return n ? { w: getComputedStyle(n).fontWeight, o: getComputedStyle(n).opacity } : null; };
      const free = Array.prototype.find.call(document.querySelectorAll("#body [data-stop], #body [data-watch]"),
        (b) => !b.querySelector(".stop-n"));   /* no count line: nobody booked (v1.238.0) */
      const f = free && free.querySelector(".stop-time");
      return { booked: row('[data-stop="S03"],[data-watch="S03"]'), church: row(".stop-arrival"),
               free: f ? { w: getComputedStyle(f).fontWeight, o: getComputedStyle(f).opacity } : null };
    });
    if (o.closed) await me.shot("P18-planned-bold");
    await me.ctx.close();
    return r;
  };
  const open = await look({});
  const shut = await look({ closed: true });
  check("P18", "after the close: booked and Church times bold, unbooked faint; before it plain",
        open.booked && open.booked.w === "400" && open.free.o === "1" &&
        shut.booked.w === "700" && shut.church.w === "700" && shut.free.w === "400" && Number(shut.free.o) < 0.6,
        JSON.stringify({ open, shut }));
}

/* P19: a special service (v1.249.0, Asim 27 Dec 2026): the date line is a
   choice of the Sunday and the special service, and choosing it reloads the
   page for that date. */
if (want("P19")) {
  const SP = { date: "2026-12-31", name: "Crossover", church: "21:55", close: "18:00", closeDate: "2026-12-31", closed: false };
  const me = await passenger({ specials: [SP] });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  const opts = await me.pg.$$eval("#whenPick option", (l) => l.map((o) => o.textContent));
  const vals = await me.pg.$$eval("#whenPick option", (l) => l.map((o) => o.value));
  await me.shot("P19-date-line-choice");
  await me.pg.selectOption("#whenPick", SP.date);
  await me.pg.waitForTimeout(1200);
  const asked = me.asked.some((q) => q.indexOf("date=" + SP.date) !== -1);
  const chosen = await me.pg.$eval("#whenPick", (s) => s.value).catch(() => "");
  const kept = await me.pg.evaluate(() => { try { return JSON.parse(sessionStorage.getItem("mb_view")).v; } catch (e) { return ""; } });
  await me.shot("P19-crossover-chosen");
  check("P19", "a special service: the date line offers it beside the Sunday, and choosing it loads that date",
        opts.length === 2 && opts.some((o) => /^Crossover · Thu 31 Dec$/.test(o)) && vals.join() === vals.slice().sort().join() &&
        asked && chosen === SP.date && kept === SP.date && !me.errs.length,
        JSON.stringify({ opts, vals, asked, chosen, kept, errs: me.errs }));
  await me.ctx.close();
}

/* P20: Bus home too? (v1.250.0, Asim 27 Dec 2026): on a special service's
   booking, under How many of you, unanswered until tapped; Confirm waits for
   it and the answer goes with the booking. Not asked on a Sunday. */
if (want("P20")) {
  const SP = { date: "2026-12-31", name: "Crossover", church: "21:55", close: "18:00", closeDate: "2026-12-31", closed: false };
  const me = await passenger({ pid: true, specials: [SP] });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.click('[data-stop="N05"]'); await me.pg.waitForTimeout(300);
  await me.pg.click("#seatsUp"); await me.pg.waitForTimeout(300);
  const onSunday = await me.pg.$("#homeYes");
  await me.pg.selectOption("#whenPick", SP.date);
  await me.pg.waitForTimeout(1200);
  await me.pg.click('[data-stop="N05"]'); await me.pg.waitForTimeout(300);
  await me.pg.click("#seatsUp"); await me.pg.waitForTimeout(300);
  const waits = await me.pg.$eval("#save", (b) => b.disabled);
  const say = await me.text("#barSay");
  await me.pg.click("#homeYes"); await me.pg.waitForTimeout(300);
  await me.shot("P20-bus-home");
  const live = await me.pg.$eval("#save", (b) => !b.disabled);
  await me.pg.click("#save"); await me.pg.waitForTimeout(800);
  const sent = me.asked.filter((q) => q.indexOf("POST ") === 0 && q.indexOf('"booking"') !== -1).pop() || "";
  check("P20", "Bus home too? on a special service: unanswered until tapped, Confirm waits, the answer is sent; not on a Sunday",
        !onSunday && waits && say === "Drop-off too?" && live && /"home":true/.test(sent) && /"date":"2026-12-31"/.test(sent) && !me.errs.length,
        JSON.stringify({ onSunday: !!onSunday, waits, say, live, sent, errs: me.errs }));
  await me.ctx.close();
}

/* P21: Skip my stop (v1.267.0, Asim, 28 Dec 2026): on the live panel once
   the bus is on its way; one confirm; the ask is sent; skipped, the panel
   says "The bus will come back" with the time, and the button is gone. */
if (want("P21")) {
  let skipped = false;
  const me = await passenger({ booked: true, pid: true, closed: true,
    trip: () => leftChurch(skipped ? { skipped: true, skipLater: true, etaWords: "10:58", minutes: 29 } : {}) });
  await me.pg.evaluate(() => { const b = document.getElementById("alertAskNot"); if (b) b.click(); });
  await me.pg.waitForTimeout(300);
  const has = !!(await me.pg.$("#skipMe"));
  await me.pg.click("#skipMe"); await me.pg.waitForTimeout(200);
  const ask = await me.text("#live");
  await me.shot("P21-skip-confirm");
  skipped = true;
  await me.pg.click("#skipYes"); await me.pg.waitForTimeout(1200);
  const sent = me.asked.filter((q) => q.indexOf("POST ") === 0 && q.indexOf('"skipme"') !== -1).pop() || "";
  const big = await me.text("#live .live-big");
  const gone = !(await me.pg.$("#skipMe"));
  await me.shot("P21-skipped");
  check("P21", "Skip my stop: button on the live panel, one confirm, sent, then The bus will come back and no button",
        has && /Skip .+\?/.test(ask) && /"pid":"pid-me"/.test(sent) && big === "The bus will come back" && gone && !me.errs.length,
        JSON.stringify({ has, ask: ask.slice(0, 120), sent, big, gone, errs: me.errs }));
  await me.ctx.close();
}

const bad = results.filter((r) => !r.ok);
console.log("\n  " + results.length + " checks, " + (results.length - bad.length) + " passed, " + bad.length + " failed");
console.log("  photographs in " + OUT);
await done();
process.exit(bad.length ? 1 : 0);
