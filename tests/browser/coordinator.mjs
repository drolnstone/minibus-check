/* THE COORDINATOR'S APP, IN A BROWSER, AGAINST THE REAL LIVE SERVER.

   The real page, in Chromium at phone width. Every call it makes is answered
   by the real worker.js, loaded in this process over a real SQLite database
   seeded from the real export: the real stops, buses, drivers and rota
   pattern. Nothing between the page and the Worker is a stand-in; only the
   spreadsheet is absent, and where it would answer, the Worker is told what
   the sheet said through its own drain and drained calls.

     CHROMIUM=/opt/pw-browsers/chromium node tests/browser/coordinator.mjs [C1,C2,...]

   Photographs go to $SHOTS (default: the system temp folder). */
import { browser, done, REAL, OUT, ROOT } from "./lib.mjs";
import { join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals, cleanup } from "../lib/worker.mjs";

const PORT = Number(process.env.MINIBUS_PORT || 8113);
const ONLY = (process.argv[2] || "").split(",").filter(Boolean);
const want = (id) => !ONLY.length || ONLY.includes(id);
const results = [];
function check(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok });
  console.log((ok ? "  ✓ " : "  ✗ ") + id + "  " + name + (ok ? "" : "   [" + detail + "]"));
}
try { mkdirSync(OUT, { recursive: true }); } catch (e) {}

installGlobals();                     /* the Worker's own calls outwards go nowhere */
const { mod: W } = await loadWorker(ROOT);

/* The three numbers as this release's files carry them. */
const stampOf = (f, re) => (re.exec(readFileSync(join(ROOT, f), "utf8")) || [])[1] || "";
const PAGE_V = stampOf("coord/index.html", /PAGE_VERSION\s*=\s*"([^"]+)"/);
const WORKER_V = stampOf("server/worker.js", /SCRIPT_VERSION\s*=\s*"([^"]+)"/);
const SHEET_V = stampOf("Code.gs", /SCRIPT_VERSION\s*=\s*"([^"]+)"/);

const TODAY = W.runSunday();
const NEXT = W.keyAddWeeks(TODAY, 1);
const LAST = W.keyAddWeeks(TODAY, -1);
const PIN = "1234";
const NP = ["Bro Adrian", "Bro Abel", "Bro Martin", "Bro Arthur"], NA = "2026-08-02";
const SP = ["Bro Trevor", "Pst Oliver", "Bro Alfred"], SA = "2026-08-16";
const turn = (key, pat, anchor) => {
  const w = Math.round((Date.parse(key + "T12:00:00Z") - Date.parse(anchor + "T12:00:00Z")) / (7 * 86400000));
  return pat[((w % pat.length) + pat.length) % pat.length];
};
const northOf = (k) => turn(k, NP, NA), southOf = (k) => turn(k, SP, SA);
/* The monthly pairing, as the Buses tab's Route in odd months column says it
   and the sync leaves it on the live server (w2.25.0 has no pairing of its
   own to fall back on). */
const ODD_ROUTE = { "NH56 FWP": "North", "YS70 PWE": "South" };
let COVER_BY = "";
const PAIRED = REAL.buses.map((b) => ({ reg: b.reg, active: true, oddRoute: ODD_ROUTE[b.reg] || "" }));
const busesOf = (k) => W.busRule(k, PAIRED);
const CAL = W.londonKey(new Date());
const DAY = (n) => W.rnAddDays(CAL, n);

async function world() {
  const db = makeDB(join(ROOT, "server", "schema.sql"));
  const env = makeEnv(db, { SHEET_PUSH_MS: 400 });
  let i = 0;
  for (const s of REAL.stops.filter((x) => x.active)) {
    await db.prepare("INSERT INTO stops (stop_id, route, time, stop, postcode, place, kind, seq, lat, lng) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(s.id, s.route, s.time, s.stop, s.postcode || "", "", s.kind, i++, s.lat, s.lng).run();
  }
  for (const b of REAL.buses) {
    await db.prepare("INSERT INTO buses (reg, seats, active) VALUES (?,?,1)").bind(b.reg, b.seats).run();
  }
  for (const d of REAL.drivers) {
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,?,1,?)")
      .bind(d.name, d.role, d.route || "North", d.ord, await W.pinHashOf(env, d.name, PIN)).run();
  }
  const extra = {};
  for (const b of PAIRED) extra[b.reg.toUpperCase()] = { dates: {}, oddRoute: b.oddRoute };
  /* From v1.89.0 the Buses screen: YS70 PWE's MOT due in ten days, its
     service a month overdue. */
  extra["YS70 PWE"].dates = { mot: DAY(10), service: DAY(-30), insurance: DAY(200), permit: DAY(120) };
  await W.cachePut(env, "bus_extra", extra).run();
  await W.cachePut(env, "auth_rules", { roles: ["coordinator", "minister in charge"], sameHandBothWays: true }).run();
  /* The Crossover as these checks knew it, on the Thursday after the coming
     Sunday whatever today is (31 Dec 2026, audit PR 325): the built-in one is
     dated 31 Dec 2026, so on that day it was the run day and these checks
     read its times, and from 1 Jan it would be over. Bookings open. */
  const XO = W.rnAddDays(TODAY, 4);
  await W.cachePut(env, W.SPECIAL_KEY, [Object.assign({}, W.SPECIAL_DEFAULT[0],
    { key: XO, closeDate: XO, openAt: Date.now() - 86400000, stops: [] })]).run();
  await W.cachePut(env, "sheet_url", { url: "https://script.google.com/macros/s/TEST/exec" }).run();
  /* What the sheet's own sync leaves behind, so all three numbers can be read. */
  await db.prepare("INSERT INTO settings (k, v) VALUES ('sheet_version', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .bind(SHEET_V).run();

  const rows = [];
  for (let w = -12; w <= 60; w++) {
    const k = W.keyAddWeeks(TODAY, w);
    const bus = busesOf(k);
    const row = { date: k, primary: northOf(k), actual: northOf(k), status: "Confirmed",
                  primary2: southOf(k), actual2: "", notes: "", northBus: bus.North, southBus: bus.South,
                  swaps: [], locked: false, lockNote: "", requests: [] };
    if (k === NEXT) { row.status = "Change requested"; row.requests = [{ driver: northOf(k), type: "Request cover", status: "Pending" }]; }
    rows.push(row);
    if (w >= 0 && w < 8) {
      await db.prepare("INSERT INTO rota (sunday, north, north_cover, north_bus, south, south_cover, south_bus, status, notes) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(k, row.primary, "", row.northBus, row.primary2, "", row.southBus, row.status, "").run();
    }
  }
  const defects = [
    { checkId: "chk-a", reg: "YS70 PWE", date: LAST, driver: southOf(LAST), item: "Nearside rear tyre", crit: false,
      found: "Worn on the inside edge", status: "Open", action: "", kind: "Defect" },
    { checkId: "chk-b", reg: "NH56 FWP", date: LAST, driver: northOf(LAST), item: "Brake fluid level", crit: true,
      found: "Below the minimum mark", status: "Booked in", action: "Booked into Kwik Fit for Tuesday", kind: "Defect" },
    { checkId: "chk-b", reg: "NH56 FWP", date: LAST, driver: northOf(LAST), item: "Wiper blades", crit: false,
      found: "Smearing on the driver's side", status: "Open", action: "", kind: "Advisory",
      /* Its trail, for C32. C8 closes the first defect on the screen, so the
         trail is on one no other check changes. */
      trail: [{ when: Date.now() - 5 * 86400000, who: "Bro Arthur", where: "Coordinator's app", from: "Open", to: "Monitoring",
                why: "Blades on order", what: "Defect: Wiper blades" },
              { when: Date.now() - 2 * 86400000, who: "", where: "On the Defects tab", from: "Monitoring", to: "Open",
                why: "Edited on the Defects tab", what: "Defect: Wiper blades \u2014 Status" }] }];
  /* From v1.90.0, C39: one fault reported on two walkarounds, critical the
     first time and on the DVSA daily list. One card, closed in one go. */
  defects.push(
    { checkId: "chk-0", reg: "YS70 PWE", date: W.keyAddWeeks(LAST, -2), driver: southOf(W.keyAddWeeks(LAST, -2)), item: "Tyres",
      crit: true, found: "Nearside front wearing fast", status: "Monitoring", action: "", kind: "Defect" },
    { checkId: "chk-a", reg: "YS70 PWE", date: LAST, driver: southOf(LAST), item: "Tyres", crit: false,
      found: "Nearside front tread low", status: "Open", action: "", kind: "Defect" });
  const openDefects = {};
  for (const d of defects) {
    d.key = W.defectKeyOf(d);
    (openDefects[d.reg] = openDefects[d.reg] || []).push({ reg: d.reg, item: d.item, crit: d.crit, note: d.found,
      kind: d.kind, date: d.date, checkId: d.checkId, status: d.status });
  }
  await W.cachePut(env, "cache_rota", { builtAt: Date.now(), from: W.keyAddWeeks(TODAY, -12), to: W.keyAddWeeks(TODAY, 104),
    payload: { ok: true, rows, openDefects, drivers: REAL.drivers.map((d) => ({ name: d.name, role: d.role, hasPin: true })) } }).run();
  /* The last walkaround per bus, with its fuel (v1.157.0). One bus has no fuel reading. */
  const fuelBus = REAL.buses[0].reg;
  await W.cachePut(env, "cache_last", { builtAt: Date.now(), payload: { ok: true, last: Object.fromEntries(REAL.buses.map((b) =>
    [b.reg, Object.assign({ miles: 40000, date: "08/11/2026", time: "09:20", driver: "Bro Asim" },
      b.reg === fuelBus ? { fuel: { fuel: "1/4 tank", date: "08/11/2026", time: "09:20", driver: "Bro Asim" } } : {})])) } }).run();
  /* rq-real-1 names who covers, morning only (v1.153.0): kept on the live server. */
  COVER_BY = REAL.drivers.map((d) => d.name).find((n) => n !== northOf(NEXT) && n !== southOf(NEXT) && n !== "Bro Asim");
  await W.handleRotaRequest(env, { id: "rq-real-1", date: NEXT, driver: northOf(NEXT), type: "Request cover",
                                   reason: "Away at my sister's wedding in Leeds", coverBy: COVER_BY, morning: true });
  await W.cachePut(env, "coord_shelf", { builtAt: Date.now(), readAt: Date.now(),
    requests: [{ id: "rq-real-1", sunday: NEXT, driver: northOf(NEXT), type: "Request cover",
                 reason: "Away at my sister's wedding in Leeds", swapWith: "", theirSunday: "", bothAgreed: "",
                 status: "Pending", received: Date.now() - 2 * 86400000, decidedOn: 0, replacement: "" },
               { id: "rq-real-0", sunday: TODAY, driver: southOf(TODAY), type: "Request cover", reason: "Working",
                 status: "Approved", received: Date.now() - 9 * 86400000, decidedOn: Date.now() - 6 * 86400000,
                 replacement: "Bro Alfred" }],
    defects,
    /* The Vehicle Log as the sheet starts it, and the jobs the last walkaround asked for. */
    vehicles: {
      log: { "YS70 PWE": [
        { id: "S-YS70PWE-mot", what: "MOT", status: "Estimated", done: W.rnAddDays(W.rnAddMonths(DAY(10), -12), 1), was: "",
          next: DAY(10), how: "estimated: a year back from the due date on the Buses tab", by: "", source: "Started from the Buses tab",
          recorded: Date.now() - 86400000, correctedBy: "" },
        { id: "S-YS70PWE-service", what: "Service", status: "Estimated", done: W.rnAddMonths(DAY(-30), -12), was: "",
          next: DAY(-30), how: "estimated: a year back from the due date on the Buses tab", by: "", source: "Started from the Buses tab",
          recorded: Date.now() - 86400000, correctedBy: "" }],
        /* No permit needed (C77, v1.302.0). */
        "NH56 FWP": [
        { id: "S-NH56FWP-permit", what: "Parking permit", status: "Done", done: DAY(-5), was: "",
          next: "", how: "No permit needed", by: "Bro Asim", source: "Coordinator's app",
          recorded: Date.now() - 86400000, correctedBy: "" }] },
      /* From v1.188.0 a job stays open from its own newest report: Tyre
         pressures here is from the walkaround a week before (C29n). */
      jobs: { "YS70 PWE": { checkId: "chk-a", date: LAST, driver: southOf(LAST), jobs: ["Screenwash", "Tyre pressures"],
                            from: { Screenwash: { checkId: "chk-a", date: LAST, driver: southOf(LAST) },
                                    "Tyre pressures": { checkId: "chk-0", date: W.rnAddDays(LAST, -7), driver: "Bro Older" } } },
              /* Needs fuel (v1.158.0): the beacon and Fuel bought, C29h. */
              "NH56 FWP": { checkId: "chk-f", date: LAST, driver: northOf(LAST), jobs: ["Needs fuel", "Tyres need air", "Needs a wash"] } }
    },
    /* From v1.98.0: the Bus Stops tab, every row, in its order. */
    stops: REAL.stops.map((s) => ({ id: s.id, route: s.route, time: s.time, stop: s.stop, postcode: s.postcode || "",
      where: "", active: !!s.active, type: s.kind === "depart" ? "Depart" : s.kind === "arrival" ? "Arrival" : "Pickup",
      lat: s.lat, lng: s.lng, hasPin: s.lat != null && s.lng != null })) }).run();

  /* name: what the stop was called when the seat was taken, when that is not
     what its number is called now (C38, C40). */
  const book = async (key, stopId, seats, phone, name) => {
    const s = REAL.stops.find((x) => x.id === stopId);
    const pid = phone ? await W.passengerId(env, phone) : "";
    await db.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, synced) VALUES (?,?,?,?,?,?,?,?,?,?,1)")
      .bind(key, s.route, s.id, name || s.stop, seats, "dev-" + stopId + seats, pid, phone || "", "Booked", Date.now() - 3600000).run();
  };
  await book(NEXT, "N02", 2, "07700900123");
  await book(NEXT, "N02", 1, "07700900456");
  await book(NEXT, "N06", 3, "07700900789");
  await book(NEXT, "S04", 2, "07700900321");
  await book(NEXT, "S07", 1, "");
  await book(TODAY, "N01", 2, "07700900111");
  /* C40: a seat taken when N06 was another place. */
  await book(NEXT, "N06", 1, "07700900654", "Old Place by the Park");
  /* C38: last Sunday's seats. S03 booked and never tapped; S05 booked when
     it was another place, and never tapped; S02 nobody booked. */
  await book(LAST, "S03", 2, "07700900222");
  await book(LAST, "S05", 1, "07700900333", "Old Place by the Park");

  /* Last Sunday's North run: left church three minutes late, Wilburn Street
     tapped seven minutes behind, Westminster Road never tapped, and nobody
     at Fountains Road. In the driver app's own words: pickup and empty, what
     its buttons send (the live server read neither before w2.30.1). */
  const at = (key, t, plus) => W.londonMoment(key, t).getTime() + (plus || 0) * 60000;
  const n = (id) => REAL.stops.find((x) => x.id === id);
  const events = [{ event: "start", at: at(LAST, "10:05", 3) }];
  for (const [id, plus] of [["N01", 2], ["N02", 3], ["N03", 2], ["N04", 4], ["N06", 5], ["N07", 6], ["N08", 7]]) {
    events.push({ event: id === "N04" ? "empty" : "pickup", stopId: id, at: at(LAST, n(id).time, plus) });
  }
  events.push({ event: "end", at: at(LAST, "11:00", 9) });
  const bus = busesOf(LAST);
  await W.handleTrip(env, { trip: "trip-last-n", route: "North", driver: northOf(LAST), reg: bus.North,
                            sunday: LAST, events });
  await W.handleTrip(env, { trip: "trip-last-s", route: "South", driver: southOf(LAST), reg: bus.South,
                            sunday: LAST, events: [{ event: "start", at: at(LAST, "10:16", 1) },
                                                   { event: "pickup", stopId: "S01", at: at(LAST, "10:24", 1) },
                                                   { event: "pickup", stopId: "S04", at: at(LAST, "10:36", 2) },
                                                   { event: "end", at: at(LAST, "11:00", 4) }] });
  db._exec("UPDATE trip_events SET synced=1");
  return { db, env };
}

async function page(env, o) {
  o = o || {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, serviceWorkers: "block", colorScheme: o.dark ? "dark" : "light" });
  const pg = await ctx.newPage();
  const errs = [], knocks = [];
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  await pg.route("**://fonts.googleapis.com/**", (r) => r.abort());
  await pg.route("**://fonts.gstatic.com/**", (r) => r.abort());
  await pg.route("**://drolnstone.github.io/**", (r) => r.abort());
  await pg.route("**://*.workers.dev/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    const res = await W.default.fetch(new Request(req.url(), { method: req.method(),
      body: req.method() === "POST" ? req.postData() : undefined }), env, { waitUntil: (p) => knocks.push(p) });
    await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text(),
                          headers: { "access-control-allow-origin": "*" } });
  });
  /* The install guide opens by itself on a first visit and would sit over
     the sign-in screen. Said no to, as a returning coordinator would have,
     unless a check is about the guide itself. */
  if (!o.install) await pg.addInitScript(`try { localStorage.setItem("coord.install.v1", "1"); } catch (e) {}`);
  /* From v1.96.6 the first screen asks to turn alerts on, each time the app
     opens (v1.96.7). A phone that has refused alerts is never asked, so that
     is what every check is, unless it is about the question (C50). */
  if (!o.ask) await pg.addInitScript(`try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "denied", configurable: true }); } catch (e) {}`);
  if (o.theme) await pg.addInitScript(`try { localStorage.setItem("fleet.theme.v1", ${JSON.stringify(o.theme)}); } catch (e) {}`);
  /* A page an older worker was running, so a new one taking over counts. */
  if (o.ctl) await pg.addInitScript(`try { Object.defineProperty(navigator.serviceWorker, "controller", { get: () => ({}), configurable: true }); } catch (e) {}`);
  if (o.name) await pg.addInitScript(`try { localStorage.setItem("coord.name.v1", ${JSON.stringify(o.name)}); } catch (e) {}`);
  /* What the driver app's Coordinator button leaves in the tab, as it leaves
     it: once, before this page's own script runs. */
  if (o.hand) await pg.addInitScript(`try {
      if (!window.name) { window.name = "handed";
        sessionStorage.setItem("coord.hand.v1", JSON.stringify({ name: ${JSON.stringify(o.hand.name)},
          pin: ${JSON.stringify(o.hand.pin)}, at: Date.now() - ${Number(o.hand.ageMs || 0)} })); }
    } catch (e) {}`);
  await pg.goto("http://127.0.0.1:" + PORT + "/coord/" + (o.hash || ""), { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(300);
  const me = { pg, ctx, errs, knocks };
  /* textContent, not innerText: the buttons are set in capitals by the
     stylesheet, and the words being checked are the ones the page wrote. */
  me.text = (sel) => pg.$eval(sel, (el) => {
    const c = el.cloneNode(true);
    c.querySelectorAll("button, span, p, li, small, h1, h2, h3, div, b, a").forEach((n) => n.append(" "));
    return (c.textContent || "").replace(/\s+/g, " ").trim();
  }).catch(() => "");
  me.shot = (name) => pg.screenshot({ path: OUT + "/" + name + ".png" });
  me.wait = (ms) => pg.waitForTimeout(ms);
  me.tap = async (sel) => { await pg.click(sel); await pg.waitForTimeout(250); };
  me.tapText = async (text, within) => {
    const loc = pg.locator((within || "body") + " button", { hasText: text }).first();
    await loc.click(); await pg.waitForTimeout(250);
  };
  me.signIn = async (pin) => {
    await pg.selectOption("#signName", "Bro Arthur");
    await pg.fill("#signPin", "");
    await pg.type("#signPin", pin || PIN, { delay: 30 });
    await pg.waitForTimeout(1300);
  };
  me.on = (id) => pg.$eval("#s-" + id, (el) => el.classList.contains("is-on")).catch(() => false);
  me.sheetUp = () => pg.$eval("#sheet", (el) => el.classList.contains("is-on")).catch(() => false);
  me.go = async () => { await pg.click("#sheetGo"); await pg.waitForTimeout(900); };
  me.settle = async () => { await Promise.all(knocks.splice(0)); await pg.waitForTimeout(200); };
  return me;
}

const { db, env } = await world();
let me = null;

/* C1 — a wrong PIN says so, the right one opens it on the first screen */
if (want("C1") || true) {
  me = await page(env);
  await me.signIn("9999");
  const bad = await me.text("#signSay");
  await me.shot("C1a-wrong-pin");
  await me.signIn(PIN);
  const home = await me.on("home");
  const menu = await me.text("#homeBody .menu");
  await me.shot("C1-home");
  /* Since the alerts, due dates and emergency calls joined it (October), the
     first screen scrolls on a phone. What must hold: the Sunday is in view
     without scrolling, and nothing runs off the side. */
  const onScreen = await me.pg.evaluate(() => {
    /* The card in front: the coming Sunday's, or a special event's that
       comes first (stacked since v1.255.0); after Sunday 16:00 the next
       Sunday's, which is not "now" (fixed 28 Dec 2026, audit of PRs 278-281). */
    const card = document.querySelector("#homeBody .sun");
    const r = card ? card.getBoundingClientRect() : null;
    return !!r && r.top >= 0 && r.bottom <= window.innerHeight &&
           document.documentElement.scrollWidth <= window.innerWidth + 1;
  });
  check("C1", "a wrong PIN says so; the right one opens the first screen, the Sunday in view and nothing off the side",
        /not right/.test(bad) && /2 tries left/.test(bad) && home && /1 waiting/.test(menu) && /4 open/.test(menu) && onScreen,
        "bad '" + bad + "', home " + home + ", menu '" + menu.replace(/\n/g, " | ") + "', fits " + onScreen);
}

/* C2 — a cover on next Sunday, shown at once and taken by the live server */
if (want("C2")) {
  await me.pg.evaluate((k) => { location.hash = "sunday/" + k; }, NEXT);
  await me.wait(400);
  await me.shot("C2a-sunday");
  await me.pg.click('[data-do="driver"][data-slot="northCover"]');
  await me.wait(300);
  await me.shot("C2b-pick-cover");
  const free = await me.pg.$$eval('#sheetBody [data-pick]:not([disabled])', (els) => els.map((e) => e.getAttribute("data-pick")));
  const coverName = free[0];
  await me.pg.click('#sheetBody [data-pick="' + coverName + '"]');
  await me.wait(150);
  const label = await me.text("#sheetGo");
  await me.go();
  const knocked = me.knocks.length;
  await me.settle();
  const cover = await me.text("#sundayBody .route-card");
  const raw = db._one("SELECT north_cover, status FROM rota WHERE sunday=?", NEXT);
  /* The change, and since the Message centre (#83) the email telling
     the coordinators about it. */
  const acts = db._rows("SELECT kind, words FROM coord_actions WHERE kind='rota'");
  await me.shot("C2-sunday-covered");
  check("C2", "a cover put on next Sunday shows at once and is taken by the live server",
        label === coverName + " covers North" && cover.indexOf(coverName) !== -1 && raw.north_cover === coverName &&
        acts.length === 1 && knocked === 1,
        "label '" + label + "', card '" + cover.slice(0, 80) + "', raw " + JSON.stringify(raw) + ", acts " + acts.length);
}

/* C3 — North called off, then put back */
if (want("C3")) {
  await me.pg.click('[data-do="status"][data-mode="North"]');
  await me.wait(300);
  const line = await me.text("#sheetBody .line");
  await me.shot("C3a-call-off");
  await me.go();
  const off = db._one("SELECT status FROM rota WHERE sunday=?", NEXT).status;
  const seg = await me.text(".seg button.on");
  await me.shot("C3-north-off");
  await me.pg.click('[data-do="status"][data-mode="on"]');
  await me.wait(300);
  await me.go();
  const back = db._one("SELECT status FROM rota WHERE sunday=?", NEXT).status;
  check("C3", "North called off for the passengers and put back on again",
        off === "North cancelled" && /North off/i.test(seg) && /told it is not running/.test(line) && back === "Change requested",
        "off '" + off + "', seg '" + seg + "', back '" + back + "', line '" + line + "'");
}

/* C4 — the two buses swapped in one change */
if (want("C4")) {
  const was = db._one("SELECT north_bus, south_bus FROM rota WHERE sunday=?", NEXT);
  await me.pg.click('[data-do="bus"][data-route="North"]');
  await me.wait(300);
  await me.pg.click('#sheetBody [data-pick="' + was.south_bus + '"]');
  await me.wait(150);
  const label = await me.text("#sheetGo");
  await me.shot("C4a-swap");
  await me.go();
  const now = db._one("SELECT north_bus, south_bus FROM rota WHERE sunday=?", NEXT);
  check("C4", "choosing the other route's bus swaps the two",
        label === "Swap the two buses" && now.north_bus === was.south_bus && now.south_bus === was.north_bus,
        "label '" + label + "', was " + JSON.stringify(was) + ", now " + JSON.stringify(now));
}

/* C4b — the Swap buses button (v1.181.0): one confirm swaps them back */
if (want("C4b")) {
  const was = db._one("SELECT north_bus, south_bus FROM rota WHERE sunday=?", NEXT);
  await me.pg.click('[data-do="busswap"]');
  await me.wait(300);
  const title = await me.text("#sheetTitle");
  const line = await me.text("#sheetBody .line");
  const label = await me.text("#sheetGo");
  await me.shot("C4b-swap-buses");
  await me.go();
  const now = db._one("SELECT north_bus, south_bus FROM rota WHERE sunday=?", NEXT);
  check("C4b", "Swap buses: one confirm swaps the two buses",
        label === "Swap buses" && /Swap the buses/.test(title) &&
        line === "North: " + was.south_bus + " (was " + was.north_bus + "). South: " + was.north_bus + " (was " + was.south_bus + ")." &&
        now.north_bus === was.south_bus && now.south_bus === was.north_bus,
        "title '" + title + "', line '" + line + "', label '" + label + "', was " + JSON.stringify(was) + ", now " + JSON.stringify(now));
}

/* C5 — a note on the Sunday */
if (want("C5")) {
  await me.pg.click('[data-do="note"]');
  await me.wait(300);
  await me.pg.fill("#noteText", "Bus back by 12:30 for the youth trip.");
  await me.go();
  const notes = await me.text("#sundayBody .notes");
  await me.shot("C5-note");
  check("C5", "a note is added to the Sunday", /youth trip/.test(notes), "notes '" + notes + "'");
}

/* C6 — a rota request approved with a cover */
if (want("C6")) {
  await me.pg.evaluate(() => { location.hash = "requests"; });
  await me.wait(400);
  const card = await me.text("#requestsBody .req");
  await me.shot("C6a-requests");
  await me.pg.click('#requestsBody [data-do="approve"]');
  await me.wait(300);
  await me.shot("C6b-who-covers");
  const preset = await me.text("#sheetBody [data-pick].on");
  const presetGo = await me.text("#sheetGo");
  check("C6c", "a Cover request names who covers, morning only, and Approve comes with him chosen (v1.153.0)",
        card.indexOf("Covered by " + COVER_BY + " · Morning only") !== -1 && preset.indexOf(COVER_BY) === 0 &&
        presetGo === "Approve, " + COVER_BY + " covers",
        "card '" + card.slice(0, 120) + "', chosen '" + preset + "', go '" + presetGo + "'");
  const pickable = await me.pg.$$eval('#sheetBody [data-pick]:not([disabled])', (els) => els.map((e) => e.getAttribute("data-pick")));
  const who = pickable.find((n) => n !== "-") || "";
  await me.pg.click('#sheetBody [data-pick="' + who + '"]');
  await me.wait(150);
  const label = await me.text("#sheetGo");
  await me.go();
  const decided = await me.text("#requestsBody .list");
  await me.shot("C6-approved");
  check("C6", "a request is approved with a cover chosen from the people free that morning",
        /sister's wedding/.test(card) && label === "Approve, " + who + " covers" && /Approved/.test(decided) &&
        decided.indexOf(who) !== -1,
        "card '" + card.slice(0, 60) + "', label '" + label + "', decided '" + decided.slice(0, 120) + "'");
}

/* C7 — bookings with numbers to ring; one cancelled, one made */
if (want("C7")) {
  await me.pg.evaluate((k) => { location.hash = "bookings/" + k; }, NEXT);
  await me.wait(700);
  await me.shot("C7a-bookings");
  const tel = await me.pg.$$eval('#bookingsBody a[href^="tel:"]', (as) => as.map((a) => a.getAttribute("href")));
  const layout = await me.pg.evaluate(() => {
    const book = document.querySelector('#bookingsBody [data-do="book"]');
    const card = document.querySelector("#bookingsBody .card");
    return { bookFirst: !!(book && card && (book.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)),
             empty: document.querySelectorAll("#bookingsBody .bs.nobody").length,
             shown: document.querySelectorAll("#bookingsBody .bs").length,
             more: (document.querySelector("#bookingsBody .bs-more") || {}).textContent || "" };
  });
  await me.pg.click("#bookingsBody .bs-more");
  await me.wait(200);
  const every = await me.pg.$$eval("#bookingsBody .bs.nobody", (els) => els.length);
  await me.shot("C7c-every-stop");
  await me.pg.click("#bookingsBody .bs-more");
  await me.wait(200);
  const again = await me.pg.$$eval("#bookingsBody .bs.nobody", (els) => els.length);
  await me.pg.click('#bookingsBody [data-do="cancel"]');
  await me.wait(300);
  await me.go();
  const left = db._rows("SELECT status FROM bookings WHERE sunday=? AND status='Cancelled'", NEXT).length;
  const toastAfterAct = await me.pg.$eval("#toast", (el) => el.classList.contains("is-on"));
  await me.pg.click('#bookingsBody [data-do="book"]');
  await me.wait(300);
  const toastOverSheet = await me.pg.$eval("#toast", (el) => el.classList.contains("is-on"));
  await me.pg.selectOption("#bkStop", "N04");
  await me.pg.click("#bkMore");
  await me.pg.fill("#bkPhone", "07700 900999");
  const label = await me.text("#sheetGo");
  const oneLine = await me.pg.$eval("#sheetGo", (el) => el.getBoundingClientRect().height < 60);
  await me.shot("C7b-book");
  await me.go();
  await me.wait(600);
  const made = db._one("SELECT seats, phone, note FROM bookings WHERE stop_id='N04' AND sunday=?", NEXT);
  const after = await me.text("#bookingsBody");
  await me.shot("C7-bookings-after");
  check("C7", "bookings show the numbers to ring; one is cancelled and one made for somebody who rang",
        tel.indexOf("tel:07700900123") !== -1 && left === 1 && made && made.seats === 2 && made.phone === "07700900999" &&
        /Bro Arthur/.test(made.note) && /By Bro Arthur/.test(after) && !/By phone/i.test(after) && label === "Book 2 seats" && oneLine,
        "tel " + JSON.stringify(tel) + ", cancelled " + left + ", made " + JSON.stringify(made) + ", label '" + label + "'");
  check("C7a", "the booked stops come first, the empty ones a tap away, and the book button at the top",
        layout.bookFirst && layout.empty === 0 && layout.shown === 4 && /stops with nobody booked/.test(layout.more) &&
        every > 0 && again === 0,
        JSON.stringify(layout) + ", every stop " + every + ", folded again " + again);
  check("C7b", "a message from the last change goes when a sheet rises, so it never covers the sheet's buttons",
        toastAfterAct && !toastOverSheet, "after the change " + toastAfterAct + ", with the sheet up " + toastOverSheet);
}

/* C7e — Edit beside Cancel; seats changed on the same row (v1.152.0) */
if (want("C7e")) {
  await me.pg.evaluate((k) => { location.hash = "bookings/" + k; }, NEXT);
  await me.wait(700);
  const before = db._rows("SELECT id, seats, stop_id FROM bookings WHERE sunday=? AND status<>'Cancelled' ORDER BY id", NEXT);
  const edits = await me.pg.$$eval('#bookingsBody [data-do="bkedit"]', (b) => b.length);
  const cancels = await me.pg.$$eval('#bookingsBody .bk [data-do="cancel"]', (b) => b.length);
  const id = Number(await me.pg.$eval('#bookingsBody [data-do="bkedit"]', (b) => b.getAttribute("data-id")));
  const was = db._one("SELECT seats, stop_id FROM bookings WHERE id=?", id);
  await me.pg.click('#bookingsBody [data-do="bkedit"][data-id="' + id + '"]');
  await me.wait(300);
  const shut = await me.pg.$eval("#sheetGo", (b) => b.disabled);
  const pre = await me.pg.evaluate(() => ({ stop: document.getElementById("bkStop").value, n: document.getElementById("bkN").textContent }));
  await me.pg.click("#bkMore");
  const open = await me.pg.$eval("#sheetGo", (b) => !b.disabled);
  await me.wait(300);
  await me.shot("C7e-edit");
  await me.go();
  await me.wait(600);
  const now = db._one("SELECT seats, stop_id, status FROM bookings WHERE id=?", id);
  const after = db._rows("SELECT id FROM bookings WHERE sunday=? AND status<>'Cancelled'", NEXT);
  check("C7e", "Edit beside every Cancel opens the booking as it stands and saves it on the same row",
        edits > 0 && edits === cancels && shut && pre.stop === was.stop_id && Number(pre.n) === was.seats && open &&
        now.seats === was.seats + 1 && now.status === "Booked" && after.length === before.length,
        JSON.stringify({ edits, cancels, shut, pre, was, now, before: before.length, after: after.length }));
}

/* C7u — Record something on the first screen, and Bus used (v1.191.0) */
if (want("C7u")) {
  await me.pg.evaluate(() => { location.hash = "home"; });
  await me.wait(500);
  const order = await me.pg.$$eval("#homeBody .menu .t", (els) => els.map((e) => e.textContent));
  await me.pg.evaluate(() => { var b = document.querySelector('[data-do="recordpick"]'); b.scrollIntoView({ block: "center" }); });
  await me.wait(200);
  await me.shot("C7u-a-first-screen");
  await me.pg.click('[data-do="recordpick"]');
  await me.wait(300);
  const buses = await me.pg.$$eval("#vlBus button", (els) => els.map((e) => e.textContent));
  await me.pg.click('#vlBus button[data-reg="YS70 PWE"]');
  await me.wait(300);
  await me.pg.click('#vlWhat button[data-w="Bus used"]');
  await me.wait(300);
  await me.pg.click("#sheetGo");
  await me.wait(200);
  const refused = await me.text("#sheetSay");
  const dayKeys = await me.pg.$$eval("#buDay option", (o) => o.map((x) => x.value));
  await me.pg.selectOption("#buWho", { index: 1 });
  await me.pg.fill("#buTaken", "45130");
  await me.pg.fill("#buMiles", "45164");
  const box = await me.pg.$eval("#buFuel .fg-track", (t) => { const r = t.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  await me.pg.mouse.click(box.x + box.w * 6 / 16 - 2, box.y + box.h / 2);
  await me.wait(200);
  await me.shot("C7u-b-bus-used");
  await me.go();
  await me.wait(700);
  const row = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").map((r) => JSON.parse(r.body)).filter((b) => b.what === "Bus used")[0] || {};
  check("C7u", "Record something sits under Bookings; Bus used asks who drove and files the trip",
        order[1] === "Bookings" && order[2] === "Record something" && buses.length === 2 && /who drove/.test(refused) &&
        dayKeys[0] === CAL && dayKeys.length === (new Date(CAL + "T12:00:00Z").getUTCDay() || 7) && row.done === CAL &&
        row.reg === "YS70 PWE" && row.miles === 45164 && row.taken === 45130 && row.fuel === "3/8 tank" && !!row.drove,
        JSON.stringify({ order: order.slice(0, 4), buses, dayKeys, refused, row }));
  /* Taken back, so the checks after this one see the buses as they were. */
  await db.prepare("DELETE FROM coord_actions WHERE id=?").bind(row.logId ? row.logId.slice(2) : "").run();
  await me.pg.evaluate(() => { location.hash = "home"; refresh(); });
  await me.wait(300);
}

/* C7v — Bus used with the mileage when left only and Fuel not noted (v1.192.0) */
if (want("C7v")) {
  await me.pg.evaluate(() => { location.hash = "home"; });
  await me.wait(500);
  await me.pg.click('[data-do="recordpick"]');
  await me.wait(300);
  await me.pg.click('#vlBus button[data-reg="YS70 PWE"]');
  await me.wait(300);
  await me.pg.click('#vlWhat button[data-w="Bus used"]');
  await me.wait(300);
  await me.pg.selectOption("#buWho", { index: 1 });
  await me.pg.click("#sheetGo"); await me.wait(200);
  const noMiles = await me.text("#sheetSay");
  await me.pg.fill("#buMiles", "45164");
  await me.pg.click("#sheetGo"); await me.wait(200);
  const noFuel = await me.text("#sheetSay");
  await me.pg.click("#buNoFuel"); await me.wait(200);
  await me.shot("C7v-fuel-not-noted");
  await me.go();
  await me.wait(700);
  const row = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").map((r) => JSON.parse(r.body)).filter((b) => b.what === "Bus used")[0] || {};
  check("C7v", "Bus used: one reading is enough; Fuel not noted files blank fuel",
        /taken or when left/.test(noMiles) && /Fuel not noted/.test(noFuel) && row.miles === 45164 && row.taken === null && row.fuel === "",
        JSON.stringify({ noMiles, noFuel, row }));
  await db.prepare("DELETE FROM coord_actions WHERE id=?").bind(row.logId ? row.logId.slice(2) : "").run();
  await me.pg.evaluate(() => { location.hash = "home"; refresh(); });
  await me.wait(300);
}

/* C8 — a defect closed with what was done */
if (want("C8")) {
  await me.pg.evaluate(() => { location.hash = "defects"; });
  await me.wait(400);
  await me.shot("C8a-defects");
  const before = await me.pg.$$eval("#defectsBody .def", (els) => els.length);
  const pubOf = async () => { const m = (await W.cachedRota(env, TODAY, 1)).openDefects || {};
                              return Object.keys(m).reduce((n, k) => n + m[k].length, 0); };
  const pubBefore = await pubOf();
  await me.pg.click('#defectsBody [data-do="defect"]');
  await me.wait(300);
  await me.pg.click('#defStates [data-state="Fixed"]');
  const label = await me.text("#sheetGo");
  await me.pg.click("#sheetGo");
  await me.wait(300);
  const refusal = await me.text("#sheetSay");
  await me.pg.fill("#defDid", "Tyre replaced at Halfords, Walton");
  const cleared = await me.text("#sheetSay");
  await me.shot("C8b-close");
  await me.go();
  const after = await me.pg.$$eval("#defectsBody .def", (els) => els.length);
  const pubCount = await pubOf();
  await me.shot("C8-defects-after");
  check("C8", "a defect is closed only with what was done, and leaves every phone at once",
        label === "Close it" && /what was done/i.test(refusal) && cleared === "" && after === before - 1 && pubCount === pubBefore - 1,
        "label '" + label + "', refusal '" + refusal + "', then '" + cleared + "', " + before + " -> " + after + ", public " + pubBefore + " -> " + pubCount);
}

/* C9 — the Wilburn time put right, and a stop nobody tapped given its time */
if (want("C9")) {
  await me.pg.evaluate((k) => { location.hash = "runs/" + k; }, LAST);
  await me.wait(800);
  await me.shot("C9a-run-record");
  const wil = me.pg.locator("#runsBody .ev", { hasText: "Wilburn" }).first();
  const wasText = await wil.textContent();
  const emptyText = await me.pg.locator("#runsBody .ev", { hasText: "Fountains" }).first().textContent();
  await wil.locator("button").click();
  await me.wait(300);
  await me.pg.fill("#fixAt", "10:53");
  const label = await me.text("#sheetGo");
  await me.shot("C9b-fix");
  await me.go();
  await me.wait(700);
  const row = db._one("SELECT happened, status, fix_note, synced FROM trip_events WHERE trip='trip-last-n' AND stop_id='N08'");
  const nowText = await me.pg.locator("#runsBody .ev", { hasText: "Wilburn" }).first().textContent();
  const miss = me.pg.locator("#runsBody .ev", { hasText: "Westminster" }).first();
  await miss.locator("button").click();
  await me.wait(300);
  await me.pg.fill("#fixAt", "10:44");
  await me.go();
  await me.wait(700);
  const added = db._one("SELECT status, fix_note FROM trip_events WHERE trip='trip-last-n' AND stop_id='N05'");
  await me.shot("C9-run-record-after");
  check("C9", "the driver's taps are on the record, Nobody there said so; a stop time is put right and marked as a correction; a stop nobody tapped is given its time",
        /nobody there/i.test(emptyText) && !/not marked/i.test(wasText) &&
        /\+7/.test(wasText) && label === "Correct it to 10:53" && W.londonHHMM(new Date(row.happened)) === "10:53" &&
        /Corrected/.test(row.status) && /Recorded as 10:58/.test(row.fix_note) && row.synced === 0 &&
        /Corrected/.test(nowText) && added && added.status === "Corrected",
        "empty '" + emptyText.replace(/\n/g, " ") + "', was '" + wasText.replace(/\n/g, " ") + "', label '" + label + "', row " + JSON.stringify(row) +
        ", now '" + nowText.replace(/\n/g, " ") + "', added " + JSON.stringify(added));
}

/* C10 — the reports: from the live server, and from the sheet when it does not answer */
if (want("C10")) {
  await me.pg.evaluate(() => { location.hash = "look"; });
  await me.wait(300);
  await me.shot("C10a-look");
  await me.pg.evaluate(() => { location.hash = "report/seats"; });
  await me.wait(900);
  const seats = await me.text("#reportBody");
  await me.shot("C10b-seats");
  await me.pg.evaluate(() => { location.hash = "report/health"; });
  await me.wait(2500);
  const health = await me.text("#reportBody");
  await me.shot("C10-health-no-sheet");
  check("C10", "the reports answer from the live server, and say so when the sheet does not",
        /North: /.test(seats) && /booked/.test(seats) && /did not answer/.test(health) && /clock/.test(health),
        "seats '" + seats.slice(0, 120) + "', health '" + health.slice(0, 160) + "'");
}

/* C11 — what the sheet said about each change is what he sees */
if (want("C11")) {
  const d = await (await W.handleDrain(env, { limit: 300 })).json();
  const list = d.coord.map((a, i) => ({ id: a.id, ok: i !== 1, result: i !== 1 ? "On the Rota tab." : "The Rota tab has no Status column." }));
  await W.handleDrained(env, { claim: d.claim, coord: list });
  await me.pg.evaluate(() => { location.hash = "activity"; });
  await me.wait(300);
  await me.pg.evaluate(() => refresh());
  await me.wait(900);
  const body = await me.text("#activityBody");
  await me.shot("C11-activity");
  await me.pg.evaluate(() => { location.hash = "home"; });
  await me.wait(300);
  const home = await me.text("#homeBody");
  await me.shot("C11b-home-refused");
  check("C11", "a change the sheet filed carries no badge, and one the sheet refused says why",
        !/On the sheet|On the way/.test(body) && /Not taken/.test(body) && /no Status column/.test(body) &&
        /did not take a change/.test(home),
        "activity '" + body.slice(0, 200).replace(/\n/g, " | ") + "', home '" + home.slice(0, 120).replace(/\n/g, " | ") + "'");
}

/* C12 — left alone, it locks; keying the PIN opens the first screen (v1.140.0;
   it went back to the screen left open before) */
if (want("C12")) {
  await me.pg.evaluate(() => { location.hash = "defects"; });
  await me.wait(300);
  await me.pg.evaluate(() => { window.touched = 0; document.dispatchEvent(new Event("visibilitychange")); });
  await me.wait(300);
  const locked = await me.on("sign");
  const said = await me.text("#signSay");
  const pinGone = await me.pg.evaluate(() => pin === "");
  await me.shot("C12-locked");
  await me.signIn(PIN);
  const back = await me.on("home");
  check("C12", "left alone it forgets the PIN, and keying it again opens the first screen",
        locked && /Locked after 15 minutes/.test(said) && pinGone && back,
        "locked " + locked + ", said '" + said + "', pin gone " + pinGone + ", home " + back);
}

/* C13 — a bus stopped at the walkaround this morning is on the first screen, and can be authorised */
if (want("C13")) {
  const day = W.londonKey(new Date());
  await db.prepare("INSERT OR REPLACE INTO checks_today (reg, day, state, at, driver, check_id) VALUES (?,?,?,?,?,?)")
    .bind("YS70 PWE", day, "stopped", Date.now() - 600000, "Bro Trevor", "chk-today").run();
  await me.pg.evaluate(() => { location.hash = "home"; refresh(); });
  await me.wait(900);
  const home = await me.text("#homeBody");
  await me.shot("C13a-stopped");
  await me.pg.click('#homeBody [data-do="authorise"]');
  await me.wait(300);
  await me.go();
  await me.wait(600);
  const state = (await W.checksToday(env))["YS70 PWE"].state;
  check("C13", "a stopped bus is on the first screen and is authorised from it with the same PIN",
        /YS70 PWE was stopped/.test(home) && state === "authorised",
        "home '" + home.slice(0, 100) + "', state " + state);
}

/* C14 — the same screens in the dark theme the driver app keeps */
if (want("C14")) {
  const dark = await page(env, { theme: "dark" });
  await dark.signIn(PIN);
  await dark.shot("C14-home-dark");
  await dark.pg.evaluate((k) => { location.hash = "sunday/" + k; }, NEXT);
  await dark.wait(400);
  await dark.shot("C14b-sunday-dark");
  const bg = await dark.pg.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check("C14", "the dark theme the driver app keeps is the one this page opens in",
        bg === "rgb(14, 18, 22)" && !dark.errs.length, "background " + bg + ", errors " + JSON.stringify(dark.errs));
  await dark.ctx.close();
}

/* C15 — from the driver app with the PIN it checked: no second PIN */
if (want("C15")) {
  const p = await page(env, { hand: { name: "Bro Arthur", pin: PIN } });
  await p.wait(1500);
  const home = await p.on("home");
  const left = await p.pg.evaluate(() => { try { return sessionStorage.getItem("coord.hand.v1"); } catch (e) { return "unreadable"; } });
  const who = await p.text("#barSub");
  await p.shot("C15-carried");
  check("C15", "opened from the driver app with the PIN checked there, it goes straight to the first screen and keeps no copy",
        home && left === null && who === "Bro Arthur" && !p.errs.length,
        "home " + home + ", left " + left + ", bar '" + who + "', errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C16 — a stale copy is not used; the PIN box is where the cursor is */
if (want("C16")) {
  const p = await page(env, { name: "Bro Arthur", hand: { name: "Bro Arthur", pin: PIN, ageMs: 120000 } });
  await p.wait(900);
  const sign = await p.on("sign");
  const picked = await p.pg.$eval("#signName", (el) => el.value);
  const focus = await p.pg.evaluate(() => document.activeElement && document.activeElement.id);
  const left = await p.pg.evaluate(() => { try { return sessionStorage.getItem("coord.hand.v1"); } catch (e) { return "unreadable"; } });
  await p.shot("C16-asks");
  check("C16", "a PIN left more than a minute ago is not used: it asks, with his name in the box and the cursor in the PIN box",
        sign && picked === "Bro Arthur" && focus === "signPin" && left === null && !p.errs.length,
        "sign " + sign + ", name '" + picked + "', focus " + focus + ", left " + left);
  await p.ctx.close();
}

/* C17 — choosing a name moves the cursor to the PIN box */
if (want("C17")) {
  const p = await page(env);
  await p.wait(700);
  await p.pg.selectOption("#signName", "Bro Arthur");
  const focus = await p.pg.evaluate(() => document.activeElement && document.activeElement.id);
  check("C17", "choosing a name puts the cursor in the PIN box, as on the driver app",
        focus === "signPin" && !p.errs.length, "focus " + focus);
  await p.ctx.close();
}

/* C18 — the landing page: all three numbers, the report under them, the theme chips */
if (want("C18")) {
  const p = await page(env, { name: "Bro Arthur" });
  await p.wait(1200);
  const line = await p.text("#signVersion");
  const order = await p.pg.evaluate(() => {
    const v = document.getElementById("signVersion"), t = document.getElementById("themes");
    /* From v1.241.0 the chips come first and the numbers under them, in the
       Driver App's order. */
    return !!(v && t && (t.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING));
  });
  await p.pg.click("#signVersion");
  await p.wait(300);
  const report = await p.text("#sheetBody");
  await p.shot("C18a-report");
  await p.pg.click("#sheetNot");
  await p.pg.click('#themes [data-theme-set="indigo"]');
  await p.wait(150);
  const theme = await p.pg.evaluate(() => [document.documentElement.getAttribute("data-theme"),
                                           localStorage.getItem("fleet.theme.v1")]);
  await p.shot("C18b-landing-indigo");
  await p.signIn(PIN);
  const homeLine = await p.pg.evaluate(() => !!document.querySelector("#homeBody .version"));
  check("C18", "the landing page carries all three numbers and, under a tap, what decides whether it opens; the first screen does not",
        line.indexOf("app " + PAGE_V) !== -1 && line.indexOf("server " + WORKER_V) !== -1 &&
        line.indexOf("sheet " + SHEET_V) !== -1 && /Who can open this/.test(report) && /has a PIN/.test(report) &&
        /answered at/.test(report) && !homeLine && !p.errs.length,
        "line '" + line + "', report '" + report.slice(0, 160) + "', on the first screen " + homeLine);
  check("C18a", "the theme chips sit above the numbers and set the driver app's own setting",
        order && theme[0] === "indigo" && theme[1] === "indigo", "order " + order + ", theme " + JSON.stringify(theme));
  await p.ctx.close();
}

/* C20 — the other way: from here to the driver app's vehicle check, no second PIN */
if (want("C20")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.click('#homeBody [data-do="check"]');
  await p.pg.waitForURL((u) => !/\/coord\//.test(String(u)), { timeout: 8000 }).catch(() => {});
  await p.wait(3500);
  const onVehicle = await p.pg.$eval("#s-vehicle", (el) => el.classList.contains("is-on")).catch(() => false);
  const driver = await p.pg.evaluate(() => (typeof st !== "undefined" && st.driver) || "");
  const left = await p.pg.evaluate(() => { try { return sessionStorage.getItem("fleet.hand.v1"); } catch (e) { return "unreadable"; } });
  await p.shot("C20-to-check");
  check("C20", "Vehicle check on the first screen opens the driver app on choosing the bus, signed in, with no PIN typed and no copy left",
        onVehicle && driver === "Bro Arthur" && left === null && !p.errs.length,
        "vehicle " + onVehicle + ", driver '" + driver + "', left " + left + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C21 — the Driver app link, signed in: to the hub, signed in, PIN taken */
if (want("C21")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.click('#homeBody [data-do="driverapp"]');
  await p.pg.waitForURL((u) => !/\/coord\//.test(String(u)), { timeout: 8000 }).catch(() => {});
  await p.wait(3500);
  /* From v1.96.0 a driver on the default PIN is asked once, on the way to
     the hub, whether to keep it. Kept, against the live server. */
  const asked = await p.pg.$eval("#s-pin", (el) => el.classList.contains("is-on")).catch(() => false);
  if (asked) { await p.pg.evaluate(() => document.getElementById("pinKeep").click()); await p.wait(1500); }
  const onHub = await p.pg.$eval("#s-hub", (el) => el.classList.contains("is-on")).catch(() => false);
  const state = await p.pg.evaluate(() => typeof st !== "undefined" ? { driver: st.driver, pinOk: st.pinOk } : {});
  const left = await p.pg.evaluate(() => { try { return sessionStorage.getItem("fleet.hand.v1"); } catch (e) { return "unreadable"; } });
  await p.shot("C21-to-hub");
  check("C21", "the Driver app link on the first screen lands on the driver app's hub, signed in with the PIN taken, and no copy left",
        onHub && state.driver === "Bro Arthur" && state.pinOk === true && left === null && !p.errs.length,
        "hub " + onHub + ", state " + JSON.stringify(state) + ", left " + left + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C22 — the titles are the sheet's: change them there and the sign-in list follows */
if (want("C22")) {
  const names = async () => {
    const p = await page(env);
    await p.wait(1500);
    const list = await p.pg.$$eval("#signName option", (os) => os.map((o) => o.value).filter(Boolean));
    await p.ctx.close();
    return list;
  };
  const before = await names();
  await W.handleSync(env, { authRules: { roles: ["Coordinator"], sameHandBothWays: true } });
  const after = await names();
  await W.handleSync(env, { authRules: { roles: ["Coordinator", "Minister in Charge"], sameHandBothWays: true } });
  check("C22", "COORDINATOR_ROLES decides who may sign in: with Coordinator alone, the Minister in Charge is no longer offered",
        before.includes("Pst Kenneth") && before.includes("Bro Arthur") &&
        !after.includes("Pst Kenneth") && after.includes("Bro Arthur"),
        "before " + JSON.stringify(before) + ", after " + JSON.stringify(after));
}

/* C23 — the names are kept on the phone: no answer yet, and the name and the cursor are there */
if (want("C23")) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const pg = await ctx.newPage();
  await pg.addInitScript(`try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "denied", configurable: true }); } catch (e) {}`);
  const errs = [];
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  await pg.route("**://fonts.googleapis.com/**", (r) => r.abort());
  await pg.route("**://fonts.gstatic.com/**", (r) => r.abort());
  await pg.route("**://*.workers.dev/**", () => {});          /* never answers */
  const reg = REAL.drivers.map((d) => ({ name: d.name, role: d.role, hasPin: true }));
  await pg.addInitScript(`try {
      localStorage.setItem("coord.register.v1", ${JSON.stringify(JSON.stringify(reg))});
      localStorage.setItem("coord.name.v1", "Bro Arthur");
    } catch (e) {}`);
  await pg.goto("http://127.0.0.1:" + PORT + "/coord/", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(600);
  const picked = await pg.$eval("#signName", (el) => el.value).catch(() => "");
  const offered = await pg.$$eval("#signName option", (os) => os.map((o) => o.value).filter(Boolean));
  const focus = await pg.evaluate(() => document.activeElement && document.activeElement.id);
  check("C23", "with the live server silent, the kept Drivers tab gives the sign-in list, the remembered name and the cursor in the PIN box at once",
        picked === "Bro Arthur" && offered.includes("Pst Kenneth") && focus === "signPin" && !errs.length,
        "picked '" + picked + "', offered " + JSON.stringify(offered) + ", focus " + focus + ", errors " + JSON.stringify(errs));
  await ctx.close();
}

/* C24 — the install guide, as the other two apps have it */
if (want("C24")) {
  const p = await page(env, { install: true });
  await p.wait(1200);
  const up = await p.pg.$eval("#howModal", (el) => el.classList.contains("is-on"));
  const said = await p.text("#howModal");
  const button = await p.text("#howDone");
  await p.shot("C24-install");
  await p.pg.click("#howDone");
  await p.wait(200);
  const gone = !(await p.pg.$eval("#howModal", (el) => el.classList.contains("is-on")));
  await p.pg.click("#howLink");
  await p.wait(200);
  const again = await p.pg.$eval("#howModal", (el) => el.classList.contains("is-on"));
  const again2 = await p.text("#howDone");
  await p.ctx.close();
  const q = await page(env, { install: true });
  await q.wait(1200);
  const second = await q.pg.evaluate(() => { try { return localStorage.getItem("coord.install.v1"); } catch (e) { return "x"; } });
  await q.ctx.close();
  check("C24", "a first visit offers Add to your phone with the steps, Not now closes it, and the link under the appearance brings it back as Done",
        up && /Add to your phone/.test(said) && /Install|Add to Home Screen|Share/.test(said) &&
        button === "Not now" && gone && again && again2 === "Done" && !p.errs.length,
        "up " + up + ", button " + button + ", gone " + gone + ", again " + again + " (" + again2 + "), stored " + second);
}

/* C25 — the bell: coordinator alerts turned on from here, under the name signed in */
if (want("C25")) {
  const p = await page(env);
  /* A phone that can take alerts, and has never opened the driver app: no
     service worker yet, so the bell has to register one. */
  await p.pg.addInitScript(() => {
    const sub = { endpoint: "https://push.example/coord-phone",
                  toJSON() { return { endpoint: this.endpoint, keys: { p256dh: "x", auth: "y" } }; } };
    let have = null;
    const reg = { active: {}, pushManager: { getSubscription: async () => have, subscribe: async () => { have = sub; return sub; } } };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      getRegistration: async () => window.__reg || null,
      /* From v1.96.4 the page registers its own offline worker, sw.js in its
         own folder, as it loads. That is not the bell's, and is not counted. */
      register: async (url, o) => { if (url === "sw.js") return { update: async () => {} };
                                    window.__registered = url + " " + (o && o.scope); window.__reg = reg; return reg; },
      addEventListener: () => {} } });
    if (!window.PushManager) window.PushManager = function () {};
    try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "default", configurable: true }); } catch (e) {}
    Notification.requestPermission = async () => { window.__perm = "granted"; return "granted"; };
  });
  await p.pg.reload({ waitUntil: "domcontentloaded" });
  await p.wait(400);
  const hiddenSignedOut = await p.pg.$eval("#barBell", (el) => el.hidden);
  await p.signIn(PIN);
  /* From v1.96.7 this phone is asked on every opening; the bell is the test. */
  await p.wait(400);
  if (await p.sheetUp()) { await p.pg.click("#sheetNot"); await p.wait(300); }
  const shown = !(await p.pg.$eval("#barBell", (el) => el.hidden));
  /* Far right of the bar from v1.115.0, as in the driver and passenger apps. */
  const farRight = await p.pg.evaluate(() => {
    const shownIn = [...document.querySelectorAll(".bar-in > *")].filter((el) => !el.hidden);
    return shownIn[shownIn.length - 1].id;
  });
  await p.pg.click("#barBell");
  await p.wait(1500);
  const first = await p.text("#toast");
  const row = db._one("SELECT role, driver FROM push_subs WHERE endpoint=?", "https://push.example/coord-phone");
  const registered = await p.pg.evaluate(() => window.__registered || "");
  const on = await p.pg.$eval("#barBell", (el) => el.classList.contains("on"));
  await p.shot("C25-bell-on");
  /* From v1.96.6 the filled bell opens Alerts, and the test is there. */
  await p.pg.click("#barBell");
  await p.wait(800);
  const onAlerts = await p.on("alerts");
  await p.pg.click('[data-do="alerttest"]');
  await p.wait(1500);
  const second = await p.text("#toast");
  const test = db._one("SELECT v FROM settings WHERE k=?", "test:https://push.example/coord-phone");
  await p.ctx.close();
  check("C25", "the bell is there once signed in, at the far right, turns coordinator alerts on for this phone under the signed-in name, then opens Alerts, where the test is",
        hiddenSignedOut && shown && farRight === "barBell" && /alerts are on/i.test(first) && row && row.role === "driver" && row.driver === "Bro Arthur" &&
        /^\.\.\/sw\.js \.\.\/$/.test(registered) && on && onAlerts && /^Sent\.$/.test(second) && !!test && !p.errs.length,
        "hidden before sign-in " + hiddenSignedOut + ", shown " + shown + ", far right " + farRight + ", first '" + first + "', row " + JSON.stringify(row) +
        ", registered '" + registered + "', on " + on + ", alerts " + onAlerts + ", second '" + second + "', test " + !!test + ", errors " + JSON.stringify(p.errs));
}

/* C20b — a PIN handed over that is wrong is still refused by the driver app */
if (want("C20b")) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const pg = await ctx.newPage();
  await pg.addInitScript(`try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "denied", configurable: true }); } catch (e) {}`);
  const errs = [];
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  await pg.route("**://fonts.googleapis.com/**", (r) => r.abort());
  await pg.route("**://fonts.gstatic.com/**", (r) => r.abort());
  await pg.route("**://script.google.com/**", (r) => r.abort());
  await pg.route("**://*.workers.dev/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    const res = await W.default.fetch(new Request(req.url(), { method: req.method(),
      body: req.method() === "POST" ? req.postData() : undefined }), env, { waitUntil: () => {} });
    await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text(),
                          headers: { "access-control-allow-origin": "*" } });
  });
  await pg.addInitScript(`try { if (!window.name) { window.name = "handed";
      sessionStorage.setItem("fleet.hand.v1", JSON.stringify({ name: "Bro Arthur", pin: "9999", at: Date.now() })); } } catch (e) {}`);
  await pg.goto("http://127.0.0.1:" + PORT + "/", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const onDriver = await pg.$eval("#s-driver", (el) => el.classList.contains("is-on")).catch(() => false);
  const onVehicle = await pg.$eval("#s-vehicle", (el) => el.classList.contains("is-on")).catch(() => false);
  const pinOk = await pg.evaluate(() => typeof st !== "undefined" && st.pinOk);
  await pg.screenshot({ path: OUT + "/C20b-wrong-pin.png" });
  check("C20b", "a wrong PIN handed over is refused: the driver app stays on the name screen and does not open the check",
        onDriver && !onVehicle && !pinOk && !errs.length,
        "driver " + onDriver + ", vehicle " + onVehicle + ", pinOk " + pinOk + ", errors " + JSON.stringify(errs));
  await ctx.close();
}

/* C26 — turned on its side, it asks to be turned upright, as the driver app does */
if (want("C26")) {
  const p = await page(env);
  const shown = () => p.pg.$eval(".upright", (el) => getComputedStyle(el).display !== "none").catch(() => false);
  const upright = await shown();
  await p.pg.setViewportSize({ width: 844, height: 390 });
  await p.wait(300);
  const side = await shown();
  await p.shot("C26-sideways");
  check("C26", "on its side the page says Turn your phone upright; upright it does not",
        !upright && side && !p.errs.length, "upright " + upright + ", sideways " + side + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C27 — back from the driver app on a Home Screen iPhone, the bar clears the status bar.
   Safari says the top safe area is nothing on the way back; the page puts back
   the inset it measured when it was right. Chromium has no inset, so it stands
   in for the way back, and a page not on the Home Screen is left alone. */
if (want("C27")) {
  const run = async (standalone, kept) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    const pg = await ctx.newPage();
    await pg.addInitScript(`try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "denied", configurable: true }); } catch (e) {}`);
    const errs = [];
    pg.on("pageerror", (e) => errs.push(String(e.message)));
    await pg.route("**://*.workers.dev/**", (r) => r.abort());
    await pg.route("**://fonts.g*/**", (r) => r.abort());
    await pg.addInitScript(`try { localStorage.setItem("coord.install.v1", "1"); } catch (e) {}`);
    if (standalone) await pg.addInitScript(`Object.defineProperty(Navigator.prototype, "standalone", { get: () => true });`);
    if (kept) await pg.addInitScript(`try { localStorage.setItem("coord.safeTop.v1", "${kept}"); } catch (e) {}`);
    await pg.goto("http://127.0.0.1:" + PORT + "/coord/", { waitUntil: "load" });
    await pg.waitForTimeout(300);
    const pad = await pg.$eval(".bar", (el) => getComputedStyle(el).paddingTop);
    await ctx.close();
    return { pad, errs };
  };
  const back = await run(true, 47), browserTab = await run(false, 47), never = await run(true, 0);
  check("C27", "on the Home Screen with the inset gone, the bar is pushed down by the one last measured and 40px for the frost and 16px for the soft edge; in a browser tab, or with none kept, it is not",
        back.pad === "103px" && browserTab.pad === "0px" && never.pad === "0px" && ![...back.errs, ...browserTab.errs, ...never.errs].length,
        "home screen " + back.pad + ", tab " + browserTab.pad + ", none kept " + never.pad);
}

/* C28 — Have a look: the bus link to send on WhatsApp, and reminders only after asking */
if (want("C28")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.click('#homeBody [data-go="look"]');
  await p.wait(300);
  await p.pg.click('#lookBody [data-go="report/link"]');
  await p.wait(300);
  const wa = await p.pg.$eval('#reportBody a[href^="https://wa.me/"]', (el) => el.getAttribute("href")).catch(() => "");
  const shown = await p.pg.$eval("#reportBody", (el) => el.textContent).catch(() => "");
  await p.shot("C28-bus-link");
  const text = decodeURIComponent(wa.replace("https://wa.me/?text=", ""));
  await p.pg.goBack();
  await p.wait(300);
  const asked = [];
  p.pg.on("request", (r) => { if (/workers\.dev/.test(r.url()) && /"report"/.test(r.postData() || "")) asked.push(r.postData()); });
  await p.pg.click('#lookBody [data-do="remind"]');
  await p.wait(300);
  const title = await p.pg.$eval("#sheetTitle", (el) => el.textContent).catch(() => "");
  const beforeSend = asked.length;
  await p.shot("C28-remind-asks");
  await p.pg.click("#sheetNot");
  await p.wait(200);
  check("C28", "Bus link for this Sunday gives the passenger page to send on WhatsApp; Send duty reminders asks before anything is sent",
        /\/sunday\/$/.test(text.split(" ").pop()) && /Book your seat/.test(text) && shown.indexOf("/sunday/") !== -1 &&
        title === "Send the duty reminders due today?" && beforeSend === 0 && !p.errs.length,
        "whatsapp '" + text + "', sheet '" + title + "', asked " + beforeSend + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29 — Buses: each bus's four dates, and an MOT recorded moves its date at once */
if (want("C29")) {
  const p = await page(env);
  await p.signIn(PIN);
  const menu = await p.text("#homeBody .menu");
  /* Under each route line on the Sunday card, that bus's fuel (v1.157.0). */
  const legs = await p.pg.$$eval("#homeBody .sun .leg", (e) => e.map((x) => !!x.querySelector(".plate") === !!x.querySelector(".fuelbar,.leg-fuel")));
  await p.shot("C29e-home-fuel");
  check("C29e", "First screen: every route line with a bus has its fuel underneath", legs.length > 0 && legs.every(Boolean),
        JSON.stringify(legs));
  await p.pg.click('#homeBody [data-go="buses"]');
  await p.wait(300);
  const list = await p.text("#busesBody");
  await p.shot("C29a-buses");
  /* Fuel (v1.157.0): the last reading on each card, in the driver app's colours. */
  const fuelLit = await p.pg.$$eval("#busesBody .fuelbar .fg-knob", (e) => e.map((x) => x.style.left));
  const fuelOk = /Fuel 1\/4 tank/.test(list) && /Fuel Not set/.test(list) &&
                 fuelLit.join("|") === "25%" && /Sun 8 Nov 09:20, Bro Asim/.test(list);
  check("C29f", "Buses: each bus shows its last fuel reading as the driver tapped it, or Not recorded", fuelOk,
        "list '" + list.slice(0, 300) + "', lit " + JSON.stringify(fuelLit));
  await p.pg.click('#busesBody [data-go="bus/YS70%20PWE"]');
  await p.wait(300);
  const before = await p.text("#busBody .bus-dates");
  await p.pg.click('#busBody [data-do="vlog"]');
  await p.wait(250);
  await p.tapText("MOT", "#vlWhat");
  const preview = await p.text("#vlNext");
  await p.pg.fill("#vlMiles", "45,180");
  await p.pg.fill("#vlGarage", "Walton Garage");
  await p.pg.locator("#vlDefs label", { hasText: "Nearside rear tyre" }).locator("input").click();
  await p.shot("C29b-record-mot");
  const expect = W.rnNextDue("mot", CAL, DAY(10), "");
  /* "Wed 30 Dec", the year only when not this year (v1.238.0). */
  const uk = (k) => { const t = new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)));
    return ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][t.getUTCDay()] + " " + t.getUTCDate() + " " +
      ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][t.getUTCMonth()] +
      (k.slice(0, 4) !== CAL.slice(0, 4) ? " " + k.slice(0, 4) : ""); };
  await p.go();
  await p.settle();
  await p.wait(400);
  const after = await p.text("#busBody .bus-dates");
  const acts = db._rows("SELECT kind, body FROM coord_actions WHERE kind='vlog'");
  const body = acts.length ? JSON.parse(acts[0].body) : {};
  const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth);
  await p.shot("C29c-bus-after");
  check("C29", "Buses shows each bus's dates; an MOT recorded is worked out before Save, kept, and shown at once",
        /Buses/.test(menu) && /5 jobs to arrange/.test(menu) && /YS70 PWE/.test(list) && /overdue/.test(list) &&
        before.indexOf(uk(DAY(10))) !== -1 && preview.indexOf("Next due " + uk(expect.next)) !== -1 && !/kept its date/.test(preview) &&
        after.indexOf(uk(expect.next)) !== -1 && body.miles === 45180 && body.garage === "Walton Garage" &&
        (body.defects || []).length === 1 && wide <= 390 && !p.errs.length,
        "menu '" + menu + "', list '" + list.slice(0, 120) + "', preview '" + preview + "', after '" + after.slice(0, 120) +
        "', body " + JSON.stringify(body).slice(0, 200) + ", width " + wide + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29g — Fuel bought (v1.158.0): Record something, Fuel, Full unless tapped;
   the Sunday card and Buses show it in place of the older walkaround reading. */
if (want("C29g")) {
  const p = await page(env);
  await p.signIn(PIN);
  const reg = REAL.buses[0].reg;
  await p.pg.evaluate((r) => { location.hash = "bus/" + encodeURIComponent(r); }, reg);
  await p.wait(400);
  await p.pg.click('#busBody [data-do="vlog"]');
  await p.wait(250);
  await p.tapText("Fuel", "#vlWhat");
  const knobAt = () => p.pg.$eval("#vlFuel .fg-knob", (x) => x.style.left).catch(() => "");
  const shown = await knobAt();
  const tr = p.pg.locator("#vlFuel .fg-track");
  await tr.scrollIntoViewIfNeeded();
  const bb = await tr.boundingBox();
  await tr.click({ position: { x: bb.width * 8 / 16, y: bb.height / 2 } });
  const half = await knobAt() + " " + await p.text("#vlFuel .fg-read");
  await p.shot("C29g-record-fuel");
  await p.go();
  await p.settle();
  await p.wait(400);
  const acts = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").map((r) => JSON.parse(r.body)).filter((b) => b.what === "Fuel");
  const busCard = await p.text("#busBody .bus-dates");
  await p.pg.evaluate(() => { location.hash = "home"; });
  await p.wait(400);
  const legs = await p.pg.$$eval("#homeBody .sun .leg", (e, r) => e.filter((x) => x.querySelector(".plate") && x.querySelector(".plate").textContent === r)
                                                        .map((x) => (x.querySelector(".fuelbar .fg-knob") || { style: {} }).style.left), reg);
  await p.shot("C29g-home-after");
  check("C29g", "Fuel bought: Full unless slid; 1/2 tank recorded shows on the bus and under its Sunday line",
        shown === "100%" && half === "50% 1/2" && acts.length === 1 && acts[0].fuel === "1/2 tank" &&
        /Fuel 1\/2 tank/.test(busCard) && /Bought/.test(busCard) && legs.length > 0 && legs.every((n) => n === "50%") && !p.errs.length,
        "shown " + shown + ", half " + half + ", acts " + JSON.stringify(acts).slice(0, 200) + ", card '" + busCard.slice(0, 160) +
        "', legs " + JSON.stringify(legs) + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29q — Who bought fuel (v1.162.0, Asim, 14 Nov 2026): Bought by, the
   signed-in coordinator unless changed, Someone else opens a Name box; Paid
   by Church or Gift; Litres. The entry reads "Bought by X · Gift · 14 litres". */
if (want("C29q")) {
  const p = await page(env);
  await p.signIn(PIN);
  const reg = REAL.buses[0].reg;
  await p.pg.evaluate((r) => { location.hash = "bus/" + encodeURIComponent(r); }, reg);
  await p.wait(400);
  await p.pg.click('#busBody [data-do="vlog"]');
  await p.wait(250);
  await p.tapText("Fuel", "#vlWhat");
  const first = await p.pg.$eval("#vlBuyer", (e) => e.value);
  const nameHid = await p.pg.$eval("#vlOtherF", (e) => e.hidden);
  const paid0 = await p.pg.$eval('input[name="vlPaid"]:checked', (e) => e.value);
  const samples = await p.pg.$$eval("#vlOther, #vlLitres", (e) => e.map((x) => x.placeholder).join("|"));
  await p.pg.selectOption("#vlBuyer", "");
  await p.wait(100);
  const nameShown = await p.pg.$eval("#vlOtherF", (e) => !e.hidden);
  await p.go();
  const refused = await p.text("#sheetSay");
  await p.pg.fill("#vlOther", "Bro Solomon");
  await p.pg.check('input[name="vlPaid"][value="Gift"]');
  await p.pg.fill("#vlLitres", "14");
  await p.pg.fill("#vlCost", "20");
  await p.shot("C29q-bought-by");
  await p.go();
  await p.settle();
  await p.wait(500);
  const acts = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").map((r) => JSON.parse(r.body)).filter((b) => b.what === "Fuel" && b.reg === reg && b.boughtBy === "Bro Solomon");
  const card = await p.pg.$$eval("#busBody .vlog", (e) => e.map((x) => x.textContent).join(" | "));
  check("C29q", "Fuel: Bought by (signed-in coordinator first, Someone else asks a name), Paid by Church or Gift, Litres, shown on the entry",
        first === "Bro Arthur" && nameHid && paid0 === "Church" && samples === "e.g. Bro Solomon|e.g. 62" && nameShown &&
        /Say who bought it/.test(refused) && acts.length === 1 && acts[0].boughtBy === "Bro Solomon" && acts[0].paidBy === "Gift" &&
        acts[0].litres === 14 && /Bought by Bro Solomon · Gift · 14 litres/.test(card) && !p.errs.length,
        "first " + first + ", paid " + paid0 + ", samples " + samples + ", refused '" + refused + "', acts " + JSON.stringify(acts).slice(0, 300) +
        ", card '" + card.slice(0, 200) + "', errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29h — Needs fuel (v1.158.0): a flashing beacon on the first screen; Fuel
   bought opens Record something with Fuel and Full chosen, asks Filling
   station, and closes the job with the entry. */
if (want("C29h")) {
  const p = await page(env);
  await p.signIn(PIN);
  const beacon = await p.pg.evaluate(() => { const n = document.querySelector("#homeBody .need.beacon"); return n ? n.textContent + "|" + getComputedStyle(n).animationName : ""; });
  await p.shot("C29h-beacon");
  await p.pg.click('#homeBody [data-do="fuelbuy"][data-reg="NH56 FWP"]');
  await p.wait(300);
  const chosen = await p.text("#vlWhat .on");
  const lit = await p.text("#vlFuel .fg-read");
  const station = await p.text("#vlGarageL");
  await p.pg.fill("#vlGarage", "Shell, Church Road");
  await p.pg.fill("#vlCost", "92.40");
  await p.shot("C29h-fuel-bought");
  await p.go();
  await p.settle();
  await p.wait(500);
  const acts = db._rows("SELECT kind, body FROM coord_actions WHERE kind IN ('vlog','job')").map((r) => [r.kind, JSON.parse(r.body)])
               .filter((x) => x[1].reg === "NH56 FWP");
  const fuel = acts.find((x) => x[0] === "vlog" && x[1].what === "Fuel"), job = acts.find((x) => x[0] === "job");
  await p.pg.evaluate(() => { location.hash = "home"; });
  await p.wait(400);
  const left = await p.pg.$$eval("#homeBody .need.beacon", (e) => e.length);
  check("C29h", "Needs fuel: a beacon; Fuel bought records Fuel, Full, at a filling station, and the beacon goes",
        /NH56 FWP needs fuel\./.test(beacon) && /beacon/.test(beacon) && chosen === "Fuel" && lit === "Full" && station === "Filling station" &&
        fuel && fuel[1].fuel === "Full" && fuel[1].garage === "Shell, Church Road" && fuel[1].cost === 92.4 &&
        job && job[1].job === "Needs fuel" && left === 0 && !p.errs.length,
        "beacon '" + beacon + "', chosen '" + chosen + "', lit " + lit + ", station '" + station + "', acts " +
        JSON.stringify(acts).slice(0, 300) + ", left " + left + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29i — the other jobs (v1.159.0): tyres in red, a wash in amber, each with
   Done on the first screen; tyres Done needs the pressure or where. */
if (want("C29i")) {
  const p = await page(env);
  await p.signIn(PIN);
  const lines = await p.pg.$$eval("#homeBody .need", (e) => e.map((x) => x.className + "|" + x.textContent));
  const tyres = lines.find((x) => /NH56 FWP tyres need air\./.test(x)) || "", wash = lines.find((x) => /NH56 FWP needs a wash\./.test(x)) || "";
  await p.shot("C29i-jobs-home");
  await p.pg.click('#homeBody [data-do="job"][data-job="Tyres need air"]');
  await p.wait(250);
  const label = await p.text('label[for="jobNote"]');
  await p.pg.click("#sheetGo");
  await p.wait(250);
  const refused = await p.text("#sheetSay").catch(() => "");
  const before = db._rows("SELECT body FROM coord_actions WHERE kind='job'").filter((r) => JSON.parse(r.body).job === "Tyres need air").length;
  await p.pg.fill("#jobNote", "65 psi all round");
  await p.go();
  await p.settle();
  await p.wait(400);
  const sent = db._rows("SELECT body FROM coord_actions WHERE kind='job'").map((r) => JSON.parse(r.body)).filter((b) => b.job === "Tyres need air");
  const left = await p.pg.$$eval("#homeBody .need", (e) => e.filter((x) => /tyres need air/.test(x.textContent)).length);
  /* Rota shows no fuel (v1.159.0, Asim): it is for the first screen. */
  await p.pg.evaluate(() => { location.hash = "rota"; });
  await p.wait(400);
  const rotaFuel = await p.pg.$$eval(".sun .fuelbar, .sun .leg-fuel", (e) => e.filter((x) => x.offsetParent).length);
  const rotaCards = await p.pg.$$eval(".sun", (e) => e.filter((x) => x.offsetParent).length);
  check("C29j", "Rota: the Sunday cards carry no fuel", rotaCards > 0 && rotaFuel === 0, "cards " + rotaCards + ", fuel " + rotaFuel);
  check("C29i", "Tyres need air in red and a wash in amber on the first screen; tyres Done asks the pressure or where",
        /stop/.test(tyres) && !/stop/.test(wash) && wash && /PRESSURE OR WHERE|Pressure or where/i.test(label) &&
        /pressure or where/.test(refused) && before === 0 && sent.length === 1 && sent[0].note === "65 psi all round" && left === 0 && !p.errs.length,
        "tyres '" + tyres + "', wash '" + wash + "', label '" + label + "', refused '" + refused + "', sent " + JSON.stringify(sent) +
        ", left " + left + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29m — Set aside (v1.184.0, Asim, 22 Nov 2026): a wash leaves the first
   screen and the Buses count, stays on the bus page with Bring back; tyres
   have no Set aside. */
if (want("C29m")) {
  const p = await page(env);
  await p.signIn(PIN);
  const washLine = '#homeBody .need:has([data-do="jobaside"][data-job="Needs a wash"])';
  const hasSetAside = await p.pg.$$eval(washLine, (e) => e.length);
  const tyresAside = await p.pg.$$eval('#homeBody [data-do="jobaside"][data-job="Tyres need air"]', (e) => e.length);
  const countBefore = await p.text('#homeBody [data-go="buses"]').catch(() => "");
  await p.pg.click('#homeBody [data-do="jobaside"][data-job="Needs a wash"]');
  await p.wait(250);
  const go = await p.text("#sheetGo");
  await p.go();
  await p.settle();
  await p.wait(400);
  const sent = db._rows("SELECT body FROM coord_actions WHERE kind='job'").map((r) => JSON.parse(r.body)).filter((b) => b.job === "Needs a wash");
  const washLeft = await p.pg.$$eval("#homeBody .need", (e) => e.filter((x) => /needs a wash/.test(x.textContent)).length);
  const countAfter = await p.text('#homeBody [data-go="buses"]').catch(() => "");
  await p.shot("C29m-home-after");
  await p.pg.evaluate(() => { location.hash = "bus/NH56%20FWP"; });
  await p.wait(400);
  const row = await p.pg.$$eval("#busBody .row", (e) => (e.find((x) => /Needs a wash/.test(x.textContent)) || {}).textContent || "");
  await p.shot("C29m-bus-page");
  await p.pg.click('#busBody [data-do="jobback"][data-job="Needs a wash"]');
  await p.wait(250);
  await p.go();
  await p.settle();
  await p.wait(400);
  await p.pg.evaluate(() => { location.hash = ""; });
  await p.wait(400);
  const back = await p.pg.$$eval("#homeBody .need", (e) => e.filter((x) => /needs a wash/.test(x.textContent)).length);
  check("C29m", "Set aside takes a wash off the first screen and the Buses count; the bus page tags it with Bring back; tyres cannot",
        hasSetAside === 1 && tyresAside === 0 && go === "Set aside" && sent.length === 1 && sent[0].how === "aside" && washLeft === 0 &&
        /Set aside/.test(row) && /Bring back/.test(row) && /Done/.test(row) && countBefore !== countAfter && back === 1 && !p.errs.length,
        "aside " + hasSetAside + ", tyres " + tyresAside + ", go '" + go + "', sent " + JSON.stringify(sent) + ", left " + washLeft +
        ", count '" + countBefore + "' -> '" + countAfter + "', row '" + row + "', back " + back + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C29k — parked fuel (v1.160.0): newer than the walkaround, it is the one
   shown. From v1.169.0 (Asim, 15 Nov 2026) 1/4 or less needs fuel, not 3/8,
   and a sixteenth shows as it was slid. */
if (want("C29k")) {
  const p = await page(env);
  await p.signIn(PIN);
  const out = await p.pg.evaluate(() => {
    const regs = (D.buses || []).map((b) => b.reg), r = regs[regs.length - 1];
    const now = Date.now(), d = new Date(now);
    const key = d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
    D.parked = D.parked || {};
    const at = (fuel) => {
      D.parked[r] = { miles: 40100, fuel: fuel, driver: "Bro Test", at: now + 60000, date: key, time: "16:05" };
      paintHome();
      const f = fuelOf(r);
      const beacon = Array.prototype.some.call(document.querySelectorAll("#homeBody .need.beacon"), (n) => n.textContent.indexOf(r + " needs fuel.") !== -1);
      const leg = Array.prototype.filter.call(document.querySelectorAll("#homeBody .sun .leg"), (x) => x.querySelector(".plate") && x.querySelector(".plate").textContent === r)[0];
      const knob = leg && leg.querySelector(".fuelbar .fg-knob");
      return { fuel: f && f.fuel, parked: !!(f && f.parked), beacon, knob: knob ? knob.style.left : "" };
    };
    return { r, eighth: at("3/8 tank"), sixteenth: at("7/16 tank"), quarter: at("1/4 tank") };
  });
  await p.shot("C29k-quarter");
  check("C29k", "Parked fuel is shown when newer than the walkaround; 3/8 and 7/16 do not need fuel, 1/4 does",
        out.eighth.fuel === "3/8 tank" && out.eighth.parked && !out.eighth.beacon &&
        out.sixteenth.fuel === "7/16 tank" && !out.sixteenth.beacon &&
        out.quarter.fuel === "1/4 tank" && out.quarter.beacon && !p.errs.length, JSON.stringify(out) + " " + JSON.stringify(p.errs));
  await p.ctx.close();
}

/* C30 — an entry put right: a correction, with the date worked out again */
if (want("C30")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
  await p.wait(400);
  await p.pg.click('#busBody [data-do="vfix"][data-id="S-YS70PWE-service"]');
  await p.wait(250);
  const day = W.rnAddDays(CAL, -3);
  await p.pg.fill("#vfDay", day);
  await p.pg.dispatchEvent("#vfDay", "change");
  const preview = await p.text("#vfNext");
  await p.pg.fill("#vfWhy", "The real date from the invoice");
  await p.shot("C30a-correct");
  await p.go();
  await p.settle();
  await p.wait(400);
  const acts = db._rows("SELECT body FROM coord_actions WHERE kind='vfix'");
  const body = acts.length ? JSON.parse(acts[0].body) : {};
  const next = W.rnAddMonths(day, 12);
  /* "Wed 30 Dec", the year only when not this year (v1.238.0). */
  const uk = (k) => { const t = new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)));
    return ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][t.getUTCDay()] + " " + t.getUTCDate() + " " +
      ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][t.getUTCMonth()] +
      (k.slice(0, 4) !== CAL.slice(0, 4) ? " " + k.slice(0, 4) : ""); };
  const card = await p.text("#busBody .bus-dates");
  const struck = await p.pg.$$eval("#busBody .vlog.gone", (els) => els.length);
  await p.shot("C30b-corrected");
  check("C30", "Correct: the new day gives a new next due date, the old entry stays struck through",
        preview.indexOf(uk(next)) !== -1 && body.corrects === "S-YS70PWE-service" && body.next === next &&
        body.why === "The real date from the invoice" && card.indexOf(uk(next)) !== -1 && struck >= 1 && !p.errs.length,
        "preview '" + preview + "', body " + JSON.stringify(body).slice(0, 200) + ", card '" + card.slice(0, 160) + "', struck " + struck);
  await p.ctx.close();
}

/* C30u — a Bus used put right with its own form (v1.193.0) */
if (want("C30u")) {
  const p = await page(env);
  await p.signIn(PIN);
  /* Filed on the sheet already, as Asim's was, so it can be put right. */
  const shelf = (await W.cacheGet(env, "coord_shelf")) || {};
  shelf.vehicles = shelf.vehicles || { log: {}, jobs: {} }; shelf.vehicles.log = shelf.vehicles.log || {};
  const keep = JSON.stringify(shelf);
  (shelf.vehicles.log["NH56 FWP"] = shelf.vehicles.log["NH56 FWP"] || []).unshift({ id: "L-bu-c30u-0001", what: "Bus used", status: "Done",
    done: CAL, miles: null, taken: 53914, fuel: "3/8 tank", drove: "Bro Asim", notes: "Food Bank", by: "Bro Asim",
    source: "Coordinator's app", recorded: Date.now() - 60000, correctedBy: "" });
  await W.cachePut(env, "coord_shelf", shelf).run();
  const made = { ok: true };
  await p.pg.evaluate(() => { refresh(); location.hash = "bus/NH56%20FWP"; });
  await p.wait(800);
  await p.pg.click('#busBody [data-do="vfix"][data-id="L-bu-c30u-0001"]');
  await p.wait(250);
  const form = await p.pg.evaluate(() => ({ taken: $("buTaken").value, left: $("buMiles").value, garage: !!$("vfGarage"), cost: !!$("vfCost"),
    days: [...document.querySelectorAll("#buDay option")].map((o) => o.value), fuelOn: !$("buNoFuel").classList.contains("on") }));
  const pick = form.days[1] || form.days[0];
  await p.pg.selectOption("#buDay", pick);
  await p.pg.fill("#vfWhy", "Wrong date");
  await p.shot("C30u-bus-used-correct");
  await p.go();
  await p.wait(700);
  const row = db._rows("SELECT body FROM coord_actions WHERE kind='vfix'").map((r) => JSON.parse(r.body)).filter((b) => b.corrects === "L-bu-c30u-0001")[0] || {};
  const said = await p.text("#sheetSay").catch(() => "");
  check("C30u", "Bus used put right: its own fields, no garage or cost; a blank mileage left stays blank",
        made && made.ok && form.taken === "53914" && form.left === "" && !form.garage && !form.cost && form.fuelOn &&
        row.done === pick && row.miles === null && row.taken === 53914 && row.fuel === "3/8 tank" && !p.errs.length,
        JSON.stringify({ made, form, row, said, errs: p.errs }));
  await W.cachePut(env, "coord_shelf", JSON.parse(keep)).run();
  await db.prepare("DELETE FROM coord_actions WHERE kind='vfix' AND body LIKE '%L-bu-c30u-0001%'").run();
  await p.ctx.close();
}

/* C30f — a Fuel entry put right asks Fuel's own questions (v1.194.0) */
if (want("C30f")) {
  const p = await page(env);
  await p.signIn(PIN);
  const shelf = (await W.cacheGet(env, "coord_shelf")) || {};
  shelf.vehicles = shelf.vehicles || { log: {}, jobs: {} }; shelf.vehicles.log = shelf.vehicles.log || {};
  const keep = JSON.stringify(shelf);
  (shelf.vehicles.log["NH56 FWP"] = shelf.vehicles.log["NH56 FWP"] || []).unshift({ id: "L-fu-c30f-0001", what: "Fuel", status: "Done",
    done: CAL, miles: null, cost: 90, garage: "Shell", fuel: "Full", boughtBy: "Bro Asim", paidBy: "Church", litres: 62,
    by: "Bro Asim", source: "Coordinator's app", recorded: Date.now() - 60000, correctedBy: "" });
  await W.cachePut(env, "coord_shelf", shelf).run();
  await p.pg.evaluate(() => { refresh(); location.hash = "bus/NH56%20FWP"; });
  await p.wait(800);
  await p.pg.click('#busBody [data-do="vfix"][data-id="L-fu-c30f-0001"]');
  await p.wait(250);
  const form = await p.pg.evaluate(() => ({ buyer: $("vfBuyer").value, paid: (document.querySelector('input[name="vfPaid"]:checked') || {}).value,
    litres: $("vfLitres").value, garageLabel: document.querySelector('label[for="vfGarage"]').textContent, gauge: !!document.querySelector("#vfFuel .fg-track"),
    taken: !!$("buTaken") }));
  await p.pg.fill("#vfLitres", "");
  await p.pg.check('input[name="vfPaid"][value="Gift"]');
  await p.pg.fill("#vfWhy", "Paid as a gift");
  await p.shot("C30f-fuel-correct");
  await p.go();
  await p.wait(700);
  const row = db._rows("SELECT body FROM coord_actions WHERE kind='vfix'").map((r) => JSON.parse(r.body)).filter((b) => b.corrects === "L-fu-c30f-0001")[0] || {};
  check("C30f", "Fuel put right: the tank, who bought it, Church or Gift, the litres; a cleared box stays blank",
        form.buyer === "Bro Asim" && form.paid === "Church" && form.litres === "62" && form.garageLabel === "Filling station" && form.gauge && !form.taken &&
        row.fuel === "Full" && row.paidBy === "Gift" && row.litres === null && row.boughtBy === "Bro Asim" && row.cost === 90 && !p.errs.length,
        JSON.stringify({ form, row, errs: p.errs }));
  await W.cachePut(env, "coord_shelf", JSON.parse(keep)).run();
  await db.prepare("DELETE FROM coord_actions WHERE kind='vfix' AND body LIKE '%L-fu-c30f-0001%'").run();
  await p.ctx.close();
}

/* C30g — one Sunday card at a time (v1.195.0, Asim, 29 Nov 2026): today's
   until both runs have ended with their parked mileage in, then next
   Sunday's in its place; one still owed keeps today's. */
if (want("C30g")) {
  const p = await page(env);
  await p.signIn(PIN);
  const cards = (runs, at) => p.pg.evaluate((o) => {
    /* The Sunday's card alone: no special event stacked in front (v1.255.0). */
    D.londonToday = D.today; D.open = o.next; D.runs = o.runs; D.specials = [];
    const realHhmm = hhmm; hhmm = function(){ return o.at; };
    paintHome();
    hhmm = realHhmm;
    return Array.from(document.querySelectorAll("#homeBody button.sun")).map((b) => b.getAttribute("data-go"));
  }, { next: NEXT, runs, at: at || "12:00" });
  const ended = (owed) => ({ started: 1, ended: 1, driver: "Bro Asim", parkedOwed: owed });
  const onRoad = await cards({ North: { started: 1, ended: 0, driver: "Bro Asim" }, South: ended(false) });
  const owed = await cards({ North: ended(false), South: ended(true) });
  const done = await cards({ North: ended(false), South: ended(false) });
  /* From v1.239.0 (Asim, 21 Dec 2026) 16:00 does what midnight did: next
     Sunday's card, even with parked mileage owed or D.open still today. */
  const owed16 = await cards({ North: ended(false), South: ended(true) }, "16:00");
  const owed1559 = await cards({ North: ended(false), South: ended(true) }, "15:59");
  await p.shot("C30g-next-sunday-card");
  check("C30g", "one Sunday card: today's while a run is out or parked mileage is owed until 16:00, then next Sunday's alone",
        onRoad.join() === "sunday/" + TODAY && owed.join() === "sunday/" + TODAY && done.join() === "sunday/" + NEXT &&
        owed1559.join() === "sunday/" + TODAY && owed16.join() === "sunday/" + NEXT && !p.errs.length,
        JSON.stringify({ onRoad, owed, done, owed1559, owed16, errs: p.errs }));
  await p.ctx.close();
}

/* C31 — a job from the walkaround, marked done */
if (want("C31")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
  await p.wait(400);
  await p.pg.click('#busBody [data-do="job"][data-job="Screenwash"]');
  await p.wait(250);
  const title = await p.pg.$eval("#sheetTitle", (el) => el.textContent).catch(() => "");
  await p.go();
  await p.settle();
  await p.wait(400);
  const left = await p.pg.$$eval('#busBody [data-do="job"]', (els) => els.map((e) => e.getAttribute("data-job")));
  const acts = db._rows("SELECT body FROM coord_actions WHERE kind='job'").filter((r) => JSON.parse(r.body).reg === "YS70 PWE");
  await p.shot("C31-job-done");
  check("C31", "a job the walkaround asked for is marked done and leaves the list",
        title === "Screenwash" && JSON.stringify(left) === JSON.stringify(["Tyre pressures"]) && acts.length === 1 && !p.errs.length,
        "title '" + title + "', left " + JSON.stringify(left) + ", acts " + acts.length);
  await p.ctx.close();
}

/* C29n — jobs from two walkarounds (v1.188.0): each row names its own, and
   Done names that walkaround. After C31, which marks Screenwash done. */
if (want("C29n")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
  await p.wait(400);
  const rows = await p.pg.$$eval("#busBody .row", (e) => e.map((x) => x.textContent).filter((t) => /Screenwash|Tyre pressures/.test(t)));
  const header = await p.pg.$$eval("#busBody .card p.tiny", (e) => e.filter((x) => /From the walkaround/.test(x.textContent)).map((x) => x.textContent).join(""));
  await p.shot("C29n-two-walkarounds");
  await p.pg.click('#busBody [data-do="job"][data-job="Tyre pressures"]');
  await p.wait(250);
  await p.go();
  await p.settle();
  await p.wait(400);
  const sent = db._rows("SELECT body FROM coord_actions WHERE kind='job'").map((r) => JSON.parse(r.body)).filter((b) => b.job === "Tyre pressures");
  check("C29n", "Jobs from two walkarounds: each row names its own; Done sends that walkaround",
        (rows.length === 1 ? /Bro Older/.test(header) : (/Bro Older/.test(rows.find((t) => /Tyre/.test(t)) || "") && !/Bro Older/.test(rows.find((t) => /Screenwash/.test(t)) || "") && !header)) && sent.length === 1 && sent[0].checkId === "chk-0" && !p.errs.length,
        "rows " + JSON.stringify(rows) + ", header " + header + ", sent " + JSON.stringify(sent) + ", errors " + JSON.stringify(p.errs));
  await p.ctx.close();
}


/* C32 — a defect's trail: every status it has had, a reopening included */
if (want("C32")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "defects"; });
  await p.wait(400);
  const summary = await p.text("#defectsBody details.trail summary");
  /* Opened only if it is there, so a page without it fails this check
     rather than stopping the run. */
  await p.pg.click("#defectsBody details.trail summary", { timeout: 3000 }).catch(() => {});
  await p.wait(200);
  const trail = await p.text("#defectsBody details.trail");
  await p.shot("C32-defect-trail");
  check("C32", "a defect shows every status it has been given, by whom and where",
        /What has happened to it \(2\)/.test(summary) && /Open → Monitoring/.test(trail) && /Status: Monitoring → Open/.test(trail) && /Blades on order/.test(trail) &&
        /Bro Arthur/.test(trail) && /On the Defects tab/.test(trail) && !p.errs.length,
        "summary '" + summary + "', trail '" + trail + "'");
  await p.ctx.close();
}

/* C33 — the sign-in opens on the logo with no bar, as the passenger page and
   the driver app do; signed in, the bar says Coordinator over who it is. */
if (want("C33")) {
  const p = await page(env);
  const look = () => p.pg.evaluate(() => {
    const bar = document.querySelector(".bar");
    const brand = document.querySelector("#s-sign .brand");
    return { bar: !!(bar && getComputedStyle(bar).display !== "none" && bar.getBoundingClientRect().height > 0),
             brand: !!(brand && brand.offsetParent !== null),
             eyebrow: (document.querySelector("#s-sign .eyebrow") || {}).textContent || "",
             title: document.getElementById("barTitle").textContent, sub: document.getElementById("barSub").textContent };
  });
  const signin = await look();
  await p.shot("C33a-sign-in");
  await p.signIn(PIN);
  const home = await look();
  await p.shot("C33b-home");
  check("C33", "the sign-in opens on the logo with no bar over it; signed in, the bar is Coordinator over who it is",
        !signin.bar && signin.brand && signin.eyebrow === "Coordinator App" &&
        home.bar && home.title === "Coordinator" && home.sub === "Bro Arthur" && !p.errs.length,
        JSON.stringify({ signin, home, errors: p.errs }));
  await p.ctx.close();
}

/* ---- v1.90.0, the tidy-up ------------------------------------------------- */

const screenIs = (p) => p.pg.evaluate(() => (document.querySelector(".screen.is-on") || {}).id || "");
/* A check that cannot finish, because what it taps is not there, is a failed
   check and not a crashed run: the sabotages need to see it fail. */
const stopped = (id, e) => check(id, "could not finish", false, String((e && e.message) || e).split("\n")[0]);
const back = async (p) => { await p.pg.click("#barBack"); await p.wait(450); };

/* C34 — the row of Sundays stays under the bar while the list scrolls */
if (want("C34")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate((k) => { location.hash = "runs/" + k; }, LAST);
    await p.wait(900);
    const pin = () => p.pg.evaluate(() => {
      const bar = document.querySelector(".bar").getBoundingClientRect();
      const chips = document.querySelector("#runsBody .chips");
      return chips ? { gap: Math.round(chips.getBoundingClientRect().top - bar.bottom), y: window.scrollY,
                       lit: (chips.querySelector(".on") || {}).textContent || "" } : null;
    });
    const top = await pin();
    await p.pg.evaluate(() => window.scrollTo(0, 700));
    await p.wait(300);
    const down = await pin();
    await p.shot("C34-dates-stay");
    await p.pg.evaluate((k) => { location.hash = "bookings/" + k; }, NEXT);
    await p.wait(900);
    const bk = await p.pg.evaluate(() => { const c = document.querySelector("#bookingsBody .chips");
                                           return c ? getComputedStyle(c).position : ""; });
    check("C34", "on the Run record and Bookings, the row of Sundays stays under the bar while the list scrolls",
          top && down && down.y > 300 && Math.abs(down.gap) <= 2 && down.lit && bk === "sticky" && !p.errs.length,
          JSON.stringify({ top, down, bookings: bk, errors: p.errs }));
  } catch (e) { stopped("C34", e); }
  await p.ctx.close();
}

/* C35 — however many Sundays were looked at, one Back leaves the screen */
if (want("C35")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.click('#homeBody [data-go^="bookings/"]');
    await p.wait(700);
    /* The chips on screen, read again before each tap: after Sunday 16:00
       the row starts at the next Sunday, not today (fixed 28 Dec 2026). */
    const bchips = () => p.pg.$$eval("#bookingsBody .chips button", (bs) => bs.map((b) => b.getAttribute("data-go")));
    let lastB = "";
    for (let i = 0; i < 4; i++) { const now = await bchips(); const g = now[i % Math.min(2, now.length)]; lastB = g;
      await p.pg.click('#bookingsBody .chips [data-go="' + g + '"]'); await p.wait(500); }
    const lit = await p.pg.$eval("#bookingsBody .chips .on", (b) => b.getAttribute("data-go")).catch(() => "");
    await back(p);
    const afterBookings = await screenIs(p);
    await p.pg.click('#homeBody [data-go="runs"]');
    await p.wait(900);
    const chips = () => p.pg.$$eval("#runsBody .chips button", (bs) => bs.map((b) => b.getAttribute("data-go")));
    const dates = await chips();
    /* The row is read again before each tap: on a Sunday before any run,
       today's chip is there only while today is the one shown. */
    for (let i = 0; i < 4; i++) { const now = await chips(); const g = now[i % now.length];
      await p.pg.click('#runsBody .chips [data-go="' + g + '"]'); await p.wait(600); }
    /* And the phone's own back gesture, which is the browser's. */
    await p.pg.goBack(); await p.wait(450);
    const afterRuns = await screenIs(p);
    check("C35", "five Sundays looked at on Bookings or the Run record, and one Back still leaves the screen",
          lit === lastB &&
          afterBookings === "s-home" && dates.length >= 1 && afterRuns === "s-home" && !p.errs.length,
          JSON.stringify({ lit, afterBookings, dates, afterRuns, errors: p.errs }));
  } catch (e) { stopped("C35", e); }
  await p.ctx.close();
}

/* C36 — the Sunday card opens the Sunday: Back goes to the list of Sundays,
   then home. From v1.180.0 (Asim, 20 Nov 2026) the first screen's list has a
   Rota line too, and Back says where it goes ("Rota", then "Home"). */
if (want("C36")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    const menu = await p.text("#homeBody .menu");
    const rotaItem = await p.pg.$$eval('#homeBody .menu [data-go="rota"]', (x) => x.length);
    /* With a special event stacked in front (v1.255.0), the Sunday's edge brings it forward first. */
    if (await p.pg.$('#homeBody .peek[data-front="sun"]')) { await p.pg.click('#homeBody .peek[data-front="sun"]'); await p.wait(300); }
    const cue = await p.text("#homeBody .sun .sun-cue");
    await p.pg.click("#homeBody .sun");
    await p.wait(500);
    const first = await screenIs(p), firstTitle = await p.text("#barTitle"), backSays1 = await p.text("#barBackT");
    await back(p);
    const backSays2 = await p.text("#barBackT");
    const second = await screenIs(p), list = await p.pg.$$eval("#rotaBody .sun", (x) => x.length);
    await back(p);
    const third = await screenIs(p);
    await p.shot("C36-rota-way");
    check("C36", "the Sunday card opens the Sunday; Back (\"Rota\") is the Rota list, then (\"Home\") home; a Rota line, and What has been done",
          rotaItem === 1 && backSays1 === "Rota" && backSays2 === "Home" && /^Rota › Bookings/.test(menu) && /Open/.test(cue) && first === "s-sunday" && (firstTitle === "Sunday" || firstTitle === "Today") && second === "s-rota" &&
          list > 2 && third === "s-home" && /What has been done/.test(menu) && !/What I have done/.test(menu) && !p.errs.length,
          JSON.stringify({ rotaItem, backSays1, backSays2, cue, first, firstTitle, second, list, third, menu, errors: p.errs }));
  } catch (e) { stopped("C36", e); }
  await p.ctx.close();
}

/* C37 — no screen says its own name twice */
if (want("C37")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    const seen = [];
    for (const h of ["rota", "requests", "bookings/" + NEXT, "defects", "buses", "runs/" + LAST, "look", "activity",
                     "sunday/" + NEXT, "bus/YS70%20PWE"]) {
      await p.pg.evaluate((x) => { location.hash = x; }, h);
      await p.wait(700);
      await p.shot("C37-" + h.split("/")[0]);
      seen.push(await p.pg.evaluate((x) => {
        const title = document.getElementById("barTitle").textContent.trim().toLowerCase();
        const scr = document.querySelector(".screen.is-on");
        const hs = Array.prototype.map.call(scr ? scr.querySelectorAll("h1") : [], (e) => e.textContent.trim().toLowerCase());
        return { at: x, title, twice: hs.filter((t) => t === title).length, h1: hs.length };
      }, h));
    }
    const twice = seen.filter((x) => x.twice);
    const sunday = seen.find((x) => /^sunday/.test(x.at)), bus = seen.find((x) => /^bus\//.test(x.at));
    check("C37", "no screen says its own name twice; the Sunday keeps its date and the bus its plate",
          !twice.length && sunday.h1 === 1 && bus.h1 === 1 && seen.find((x) => x.at === "activity").title === "what has been done" &&
          !p.errs.length, JSON.stringify({ twice, seen, errors: p.errs }));
  } catch (e) { stopped("C37", e); }
  await p.ctx.close();
}

/* C38 — the Run record: seats booked and no tap stand out; nobody booked does not */
if (want("C38")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate((k) => { location.hash = "runs/" + k; }, LAST);
    await p.wait(900);
    const row = (id) => p.pg.evaluate((x) => {
      const r = Array.prototype.find.call(document.querySelectorAll("#runsBody .ev"),
        (e) => ((e.querySelector(".sid") || {}).textContent || "") === x);
      return r ? { cls: r.className, text: r.textContent.replace(/\s+/g, " ").trim(),
                   add: ((r.querySelector("button") || {}).textContent || "").trim() } : null;
    }, id);
    const s03 = await row("S03"), s02 = await row("S02"), s05 = await row("S05"), n01 = await row("N01");
    const numbered = await p.pg.$$eval("#runsBody .ev", (rs) => rs.filter((r) => r.querySelector(".sid")).length);
    await p.shot("C38-run-record-booked");
    check("C38", "on the Run record a booked stop with no tap says so in amber; a stop nobody booked is quiet; each by its number",
          s03 && /missed/.test(s03.cls) && /2 seats booked, not marked/.test(s03.text) && /add/i.test(s03.add) &&
          s02 && /quiet/.test(s02.cls) && /nobody booked/.test(s02.text) && !/missed/.test(s02.cls) && /add/i.test(s02.add) &&
          s05 && /was Old Place by the Park/.test(s05.text) && /1 seat booked, not marked/.test(s05.text) &&
          n01 && !/miss/.test(n01.cls) && numbered >= 14 && !p.errs.length,
          JSON.stringify({ s03, s02, s05, n01, numbered, errors: p.errs }));
  } catch (e) { stopped("C38", e); }
  await p.ctx.close();
}

/* C39 — one fault on two walkarounds is one card, closed in one go */
if (want("C39")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "defects"; });
    await p.wait(600);
    const cards = await p.pg.$$eval("#defectsBody .def", (ds) => ds.map((d) => d.textContent.replace(/\s+/g, " ").trim()));
    const tyres = cards.filter((t) => /^Tyres/.test(t));
    await p.pg.click("#defectsBody details.earlier summary", { timeout: 3000 }).catch(() => {});
    await p.pg.click("#defectsBody details.trail summary", { timeout: 3000 }).catch(() => {});
    await p.shot("C39a-defects-grouped");
    const card = p.pg.locator("#defectsBody .def", { hasText: "Nearside front tread low" }).first();
    await card.locator('[data-do="defect"]').click();
    await p.wait(300);
    const ticks = await p.pg.$$eval("#defReps input[data-rep]", (xs) => xs.length);
    await p.pg.click('#defStates [data-state="Fixed"]');
    const all = await p.text("#sheetGo");
    await p.pg.fill("#defDid", "Both front tyres replaced at Walton Tyres");
    await p.shot("C39b-close-all");
    await p.go();
    await p.wait(600);
    const sent = JSON.parse(db._one("SELECT body FROM coord_actions WHERE kind='defect' ORDER BY seq DESC LIMIT 1").body);
    const left = await p.pg.$$eval("#defectsBody .def", (ds) => ds.filter((d) => /^Tyres/.test(d.textContent.trim())).length);
    check("C39", "one fault reported twice is one card with the earlier report under it, the DVSA tag and how long it has been open; Close closes both",
          tyres.length === 1 && /2 reports since/.test(tyres[0]) && /DVSA daily check/.test(tyres[0]) && !/Critical/.test(tyres[0].split("Earlier reports")[0]) &&
          /open \d+ days/.test(tyres[0]) && /tread low/.test(tyres[0]) &&
          /Earlier reports \(1\)/.test(tyres[0]) && ticks === 0 && all === "Close it" &&
          sent.keys && sent.keys.length === 2 && left === 0 && !p.errs.length,
          JSON.stringify({ tyres, ticks, all, keys: sent.keys, left, errors: p.errs }));
  } catch (e) { stopped("C39", e); }
  await p.ctx.close();
}

/* C40 — a seat taken when its stop number was another place is marked */
if (want("C40")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate((k) => { location.hash = "bookings/" + k; }, NEXT);
    await p.wait(900);
    const n06 = await p.pg.evaluate(() => {
      const r = Array.prototype.find.call(document.querySelectorAll("#bookingsBody .bs"),
        (e) => ((e.querySelector(".sid") || {}).textContent || "") === "N06");
      return r ? r.textContent.replace(/\s+/g, " ").trim() : "";
    });
    const marks = await p.pg.$$eval("#bookingsBody .moved", (ts) => ts.map((t) => t.textContent));
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    await p.shot("C40-booked-at-old-place");
    check("C40", "on Bookings each stop shows its number, and a seat taken when the number was another place says so",
          /Booked when N06 was Old Place by the Park/.test(n06) && marks.filter((t) => /Booked when/.test(t)).length === 1 &&
          !wide && !p.errs.length, JSON.stringify({ n06, marks, wide, errors: p.errs }));
  } catch (e) { stopped("C40", e); }
  await p.ctx.close();
}

/* C41 — Critical and Kind changed on a defect card, from v1.91.0 */
if (want("C41")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "defects"; });
    await p.wait(600);
    const item = await p.text('#defectsBody .def .def-head b');
    await p.pg.click('#defectsBody [data-do="defect"]');
    await p.wait(300);
    const has = await p.pg.$$eval("#defCrit button, #defKind button", (bs) => bs.map((b) => b.textContent));
    /* The other choice from the one each row starts on. */
    const to = await p.pg.evaluate(() => {
      const flip = (sel) => { const off = document.querySelector(sel + " button:not(.on)"); off.click(); return off.textContent; };
      return { crit: flip("#defCrit"), kind: flip("#defKind") };
    });
    await p.shot("C41a-judged");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const card = await p.pg.evaluate((it) => {
      const c = Array.prototype.find.call(document.querySelectorAll("#defectsBody .def"),
        (e) => ((e.querySelector(".def-head b") || {}).textContent || "") === it);
      return c ? c.querySelector(".def-head").textContent.replace(/\s+/g, " ") : "";
    }, item);
    const view = (await W.coordDefectsView(env)).filter((d) => d.item === item);
    await p.shot("C41b-after");
    const wantAdv = to.kind === "Advisory";
    check("C41", "Critical and Kind are set from a defect's Update, and the card and the live server follow",
          has.join("|") === "Critical|Not critical|Defect|Advisory" && view.length > 0 &&
          view.every((d) => (d.kind === "Advisory") === wantAdv && d.crit === (to.crit === "Critical")) &&
          (wantAdv ? /Advisory/.test(card) : !/Advisory/.test(card)) && !p.errs.length,
          JSON.stringify({ item, has, to, card, view: view.map((d) => [d.crit, d.kind]), errors: p.errs }));
  } catch (e) { stopped("C41", e); }
  await p.ctx.close();
}

/* C42 — the Drivers screen: a driver edited and one added, from v1.92.0 */
if (want("C42")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "drivers"; });
    await p.wait(600);
    /* The first under Drivers: since v1.237.0 coordinators come first, and
       one of them is the person signed in. */
    const first = await p.pg.evaluate(() => {
      const h = Array.prototype.find.call(document.querySelectorAll("#driversBody h3"), (x) => x.textContent === "Drivers");
      let n = h && h.nextElementSibling;
      while (n && !n.classList.contains("drv")) n = n.nextElementSibling;
      return n ? n.querySelector(".def-head b").textContent : "";
    });
    const before = await env.DB.prepare("SELECT active FROM drivers WHERE name=?").bind(first).first();
    /* v1.237.0: one list, headed Coordinators / Drivers / Not active, and
       no Route or Primary order to fill in. */
    const heads0 = await p.pg.$$eval("#driversBody h3", (hs) => hs.map((h) => h.textContent));
    await p.pg.click('#driversBody [data-do="editdriver"][data-name="' + first + '"]');
    await p.wait(300);
    const noRoute = !(await p.pg.$("#drRoute")) && !(await p.pg.$("#drOrder"));
    await p.pg.click('#drActive [data-v="NO"]');
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const after = await env.DB.prepare("SELECT active FROM drivers WHERE name=?").bind(first).first();
    await p.pg.click('#driversBody [data-do="adddriver"]');
    await p.wait(300);
    await p.pg.click("#sheetGo");
    const noName = await p.text("#sheetSay");
    await p.pg.fill("#drName", "Sis Newcomer");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const added = await env.DB.prepare("SELECT active, pin_hash FROM drivers WHERE name=?").bind("Sis Newcomer").first();
    const heads = await p.pg.$$eval("#driversBody h3", (hs) => hs.map((h) => h.textContent));
    const offLast = await p.pg.$$eval("#driversBody h3:last-of-type ~ .drv .def-head b", (bs) => bs.map((b) => b.textContent));
    const listed = await p.pg.$$eval("#driversBody .drv .def-head b", (bs) => bs.map((b) => b.textContent));
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    await p.shot("C42-drivers");
    check("C42", "on Drivers a driver is edited and one added, and the live server has both at once",
          Number(before.active) === 1 && Number(after.active) === 0 && /name/i.test(noName) && noRoute &&
          heads0.indexOf("North") === -1 && heads0.indexOf("South") === -1 &&
          heads[heads.length - 1] === "Not active" && offLast.indexOf(first) !== -1 &&
          added && Number(added.active) === 1 && added.pin_hash === "" &&
          listed.indexOf("Sis Newcomer") !== -1 && !wide && !p.errs.length,
          JSON.stringify({ first, before, after, noName, noRoute, heads0, heads, offLast, added, listed, wide, errors: p.errs }));
  } catch (e) { stopped("C42", e); }
  await p.ctx.close();
}

/* C43 — the Buses screens: a bus added and one edited, from v1.93.0 */
if (want("C43")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    const extra = (await W.cacheGet(env, "bus_extra")) || {};
    for (const k of Object.keys(extra)) extra[k].notes = extra[k].notes || "";
    await W.cachePut(env, "bus_extra", extra).run();
    const northBus = Object.keys(ODD_ROUTE).find((r) => ODD_ROUTE[r] === "North");
    await p.pg.evaluate(() => { location.hash = "buses"; });
    await p.wait(600);
    await p.pg.click('#busesBody [data-do="addbus"]');
    await p.wait(300);
    await p.pg.click("#sheetGo");
    const noReg = await p.text("#sheetSay");
    await p.pg.fill("#buReg", "ab12 cde");
    await p.pg.fill("#buSeats", "16");
    await p.pg.click('#buRoute [data-v="North"]');
    const swap = await p.text("#buSwap");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const added = (await W.getBuses(env)).find((b) => b.reg === "AB12 CDE");
    const gave = (await W.getBuses(env)).find((b) => b.reg === northBus);
    await p.pg.click('#busesBody [data-go="bus/' + encodeURIComponent(northBus) + '"]');
    await p.wait(500);
    await p.pg.click('#busBody [data-do="editbus"]');
    await p.wait(300);
    await p.pg.fill("#buSeats", "13");
    await p.pg.fill("#buNotes", "Rear door sticks\nhttps://example.org/" + "x".repeat(120));
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const edited = (await W.getBuses(env)).find((b) => b.reg === northBus);
    const facts = await p.text("#busBody .bus-facts");
    /* Against the phone's own width: a page too wide makes innerWidth grow with it. */
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    await p.shot("C43-buses");
    check("C43", "on Buses a bus is added and one edited, and the live server has both at once",
          /registration/i.test(noReg) && swap.indexOf(northBus + ": standby.") !== -1 &&
          added && added.seats === 16 && added.oddRoute === "North" && added.active && gave.oddRoute === "" &&
          edited.seats === 13 && /^Rear door sticks\nhttps/.test(edited.notes) && /13 seats/.test(facts) && /Rear door sticks/.test(facts) &&
          !wide && !p.errs.length,
          JSON.stringify({ noReg, swap, added, gave, edited, facts, wide, errors: p.errs }));
  } catch (e) { stopped("C43", e); }
  await p.ctx.close();
}

/* C44 — a note on the rota changed, then taken off, from v1.93.0 */
if (want("C44")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, NEXT);
    await p.wait(600);
    await p.pg.click('#sundayBody [data-do="note"]');
    await p.wait(300);
    await p.pg.fill("#noteText", "Ramp in the shed");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    /* Other notes may be on that Sunday already: this one by its words. */
    await p.pg.locator("#sundayBody .notes li", { hasText: "Ramp in the shed" }).locator('[data-do="noteedit"]').click();
    await p.wait(300);
    await p.pg.fill("#noteText", "Ramp in the vestry");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const changed = String((await W.getRotaRow(env, NEXT)).notes || "");
    const shown = await p.text("#sundayBody .notes");
    await p.shot("C44-note-changed");
    await p.pg.locator("#sundayBody .notes li", { hasText: "Ramp in the vestry" }).locator('[data-do="noteoff"]').click();
    await p.wait(300);
    const asks = await p.text("#sheet .line");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const after = String((await W.getRotaRow(env, NEXT)).notes || "");
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    check("C44", "a note on the rota is changed and then taken off, and the live server has each at once",
          changed.split("\n").indexOf("Ramp in the vestry") !== -1 && !/shed/.test(changed) && /vestry/.test(shown) &&
          /vestry/.test(asks) && !/vestry|shed/.test(after) && !wide && !p.errs.length,
          JSON.stringify({ changed, shown, asks, after, wide, errors: p.errs }));
  } catch (e) { stopped("C44", e); }
  await p.ctx.close();
}

/* C45 — the Bus stops screen: a stop edited and one added, from v1.93.0 */
if (want("C45")) {
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "stops"; });
    await p.wait(600);
    const s03 = REAL.stops.find((x) => x.id === "S03");
    await p.pg.click('#stopsBody [data-do="editstop"][data-id="S03"]');
    await p.wait(300);
    await p.pg.fill("#stTime", "10:33");
    await p.pg.fill("#stWhere", "Outside 14 Pinehurst Avenue");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const edited = (await W.getStops(env, TODAY)).find((x) => x.id === "S03");
    await p.pg.click('#stopsBody [data-do="addstop"]');
    await p.wait(300);
    await p.pg.click('#stRoute [data-v="South"]');
    await p.pg.fill("#stTime", "11:30");
    await p.pg.fill("#stName", "Late Road");
    await p.pg.click("#sheetGo");
    await p.wait(700);
    const late = await p.text("#sheetSay");
    await p.pg.fill("#stTime", "10:42");
    await p.pg.fill("#stName", "Breck Road Shops");
    await p.pg.fill("#stPost", "l6 5bj");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const south = (await W.getStops(env, TODAY)).filter((x) => x.route === "South");
    const added = south.find((x) => x.stop === "Breck Road Shops");
    const at = south.indexOf(added);
    const listed = await p.pg.$$eval("#stopsBody .stp .stp-name", (bs) => bs.map((b) => b.textContent));
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    await p.shot("C45-stops");
    check("C45", "on Bus stops a stop is edited and one added in its place, and the live server has both at once",
          s03 && edited.time === "10:33" && edited.where === "Outside 14 Pinehurst Avenue" && /Pick a time/.test(late) &&
          added && added.id === "S10" && added.postcode === "L6 5BJ" && south[at - 1].time <= "10:42" && south[at + 1].time >= "10:42" &&
          listed.indexOf("Breck Road Shops") !== -1 && !wide && !p.errs.length,
          JSON.stringify({ edited, late, added, around: [south[at - 1], south[at + 1]], wide, errors: p.errs }));
  } catch (e) { stopped("C45", e); }
  await p.ctx.close();
}

/* C46 — a stop's postcode written without its space, or a Where over two
   lines, is not changed by saving its time, so the pin stays; a long Where
   wraps. From v1.93.0. */
if (want("C46")) {
  const shelf = await W.cacheGet(env, "coord_shelf");
  for (const x of shelf.stops) if (x.id === "S07") { x.postcode = "l66an"; x.where = "Hannan Road\nby the cafe"; }
  await W.cachePut(env, "coord_shelf", shelf).run();
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "stops"; });
    await p.wait(600);
    await p.pg.click('#stopsBody [data-do="editstop"][data-id="S07"]');
    await p.wait(300);
    await p.pg.fill("#stTime", "10:47");
    await p.pg.click("#sheetGo");
    await p.wait(900);
    const last = async () => JSON.parse((await env.DB.prepare("SELECT body FROM coord_actions WHERE kind='stop' ORDER BY seq DESC LIMIT 1").first()).body);
    const b1 = await last();
    const s07 = (await W.getStops(env, TODAY)).find((x) => x.id === "S07");
    const url = "https://www.google.com/maps/place/53.414313,-2.949187/@53.414313,-2.949187,19z/data=!3m1!1e3";
    await p.pg.click('#stopsBody [data-do="editstop"][data-id="S08"]');
    await p.wait(300);
    await p.pg.fill("#stWhere", url);
    await p.pg.click("#sheetGo");
    await p.wait(1200);
    const b2 = await last();
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    await p.shot("C46-stops-wrap");
    check("C46", "saving a stop's time leaves a postcode without its space and its pin alone, and a long Where wraps",
          JSON.stringify(Object.keys(b1.set)) === '["time"]' && !b1.pinCleared && s07 && s07.time === "10:47" && s07.lat != null &&
          b2.set.where === url && !wide && !p.errs.length,
          JSON.stringify({ b1, s07, b2, wide, errors: p.errs }));
  } catch (e) { stopped("C46", e); }
  await p.ctx.close();
}

/* C47 — v1.95.4: the back to top button the driver app and the passenger
   page have, on the coordinator's long screens too. Not on the sign-in, not
   until the page is well down, and one tap is the top again. */
if (want("C47")) {
  const p = await page(env);
  try {
    const onSign = await p.pg.evaluate(() => { window.scrollTo(0, 99999); window.dispatchEvent(new Event("scroll"));
                                                 return document.getElementById("toTop").classList.contains("is-on"); });
    await p.signIn(PIN);
    await p.pg.click('#homeBody [data-go="runs"]');
    await p.wait(900);
    /* Last Sunday's runs make the long screen; on a Sunday the record opens
       on today, which has none yet. */
    await p.pg.click('#runsBody .chips [data-go="runs/' + LAST + '"]');
    await p.wait(900);
    const atTop = await p.pg.$eval("#toTop", (b) => getComputedStyle(b).display);
    await p.pg.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await p.wait(300);
    const down = await p.pg.evaluate(() => ({ y: window.scrollY, shown: getComputedStyle(document.getElementById("toTop")).display }));
    await p.shot("C47-runs-totop");
    await p.pg.click("#toTop");
    await p.wait(1200);
    const after = await p.pg.evaluate(() => ({ y: window.scrollY, shown: getComputedStyle(document.getElementById("toTop")).display }));
    check("C47", "on a long screen the back to top button shows once well down and one tap is the top; never on the sign-in",
          !onSign && atTop === "none" && down.y > 460 && down.shown === "flex" &&
          after.y === 0 && after.shown === "none" && !p.errs.length,
          JSON.stringify({ onSign, atTop, down, after, errors: p.errs }));
  } catch (e) { stopped("C47", e); }
  await p.ctx.close();
}

/* C49 — v1.96.4. With no connection the app still opens, from its own
   worker's cache, and says so plainly; signing in says there is no
   connection rather than anything about the PIN; and when the signal comes
   back the page carries on by itself, and signing in works. The only check
   here run with service workers allowed, because the worker is the point. */
if (want("C49")) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pg = await ctx.newPage();
  await pg.addInitScript(`try { Object.defineProperty(Notification, "permission", { get: () => window.__perm || "denied", configurable: true }); } catch (e) {}`);
  const errs = [];
  let down = false;                   /* a route answers even offline, so it is told */
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  await ctx.route("**://fonts.googleapis.com/**", (r) => r.abort());
  await ctx.route("**://fonts.gstatic.com/**", (r) => r.abort());
  await ctx.route("**://drolnstone.github.io/**", (r) => r.abort());
  await ctx.route("**://*.workers.dev/**", async (route) => {
    const req = route.request();
    if (down) return route.abort("internetdisconnected");
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    const res = await W.default.fetch(new Request(req.url(), { method: req.method(),
      body: req.method() === "POST" ? req.postData() : undefined }), env, { waitUntil: () => {} });
    await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text(),
                          headers: { "access-control-allow-origin": "*" } });
  });
  await pg.addInitScript(`try { localStorage.setItem("coord.install.v1", "1"); } catch (e) {}`);
  const url = "http://127.0.0.1:" + PORT + "/coord/";
  await pg.goto(url, { waitUntil: "load" });
  /* The first visit, online: the worker installs and takes charge. */
  const scope = await pg.evaluate(() => Promise.race([navigator.serviceWorker.ready.then((r) => r.scope),
    new Promise((ok) => setTimeout(() => ok("no worker"), 8000))]));
  await pg.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 10000 }).catch(() => {});
  await pg.waitForTimeout(800);

  await ctx.setOffline(true); down = true;
  let opened = true;
  await pg.reload({ waitUntil: "load" }).catch(() => { opened = false; });
  await pg.waitForTimeout(800);
  /* Before v1.96.4 this is where it ended: the browser's own "no internet"
     page, with none of the app on it. */
  const page = await pg.evaluate(() => !!document.getElementById("s-sign"));
  if (!page) {
    check("C49", "with no connection the app opens, says so, and carries on by itself when the signal is back",
          false, "offline, the app did not open at all (worker: " + scope + ")");
  } else {
  const off = await pg.evaluate(() => ({
    sign: document.getElementById("s-sign").classList.contains("is-on"),
    banner: document.getElementById("banner").textContent,
    /* From v1.100.1 the passenger page's card, in the page under "Who is
       it?", not a strip along the top. */
    note: document.getElementById("signNote").hidden ? "" : document.getElementById("signNote").textContent,
    noteBelowTitle: document.getElementById("signNote").getBoundingClientRect().top >
                    document.querySelector("#s-sign h1").getBoundingClientRect().bottom,
    names: document.querySelectorAll("#signName option").length }));
  await pg.screenshot({ path: OUT + "/C49-offline.png" });
  await pg.selectOption("#signName", "Bro Arthur");
  await pg.type("#signPin", PIN, { delay: 30 });
  await pg.waitForTimeout(1300);
  const tried = await pg.evaluate(() => ({ say: document.getElementById("signSay").textContent,
    bad: document.getElementById("signSay").classList.contains("bad"),
    sign: document.getElementById("s-sign").classList.contains("is-on") }));

  await ctx.setOffline(false); down = false;
  await pg.waitForTimeout(1500);
  const back = await pg.evaluate(() => document.getElementById("banner").textContent +
    (document.getElementById("signNote").hidden ? "" : document.getElementById("signNote").textContent));
  await pg.fill("#signPin", "");
  await pg.type("#signPin", PIN, { delay: 30 });
  await pg.waitForTimeout(1500);
  const home = await pg.evaluate(() => document.getElementById("s-home").classList.contains("is-on"));
  check("C49", "with no connection the app opens, says so, and carries on by itself when the signal is back",
        scope === url && opened && off.sign && off.banner === "" && off.note === "No signal just now." &&
        off.noteBelowTitle && off.names > 1 &&
        /^No signal\.$/.test(tried.say) && tried.bad && tried.sign &&
        back === "" && home && !errs.length,
        JSON.stringify({ scope, opened, off, tried, back, home, errors: errs }));
  }
  await ctx.close();
}

/* C50 — v1.96.7. Asked to turn alerts on each time the app is opened, until
   they are on, as the driver app asks drivers. Once per opening: signing in
   again after Lock does not ask twice. */
if (want("C50")) {
  const p = await page(env, { ask: true });
  await p.pg.addInitScript(() => {
    const reg = { active: {}, pushManager: { getSubscription: async () => null, subscribe: async () => null } };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      getRegistration: async () => reg, register: async () => reg, addEventListener: () => {} } });
    if (!window.PushManager) window.PushManager = function () {};
    try { Object.defineProperty(Notification, "permission", { get: () => "default", configurable: true }); } catch (e) {}
  });
  await p.pg.reload({ waitUntil: "domcontentloaded" });
  await p.wait(400);
  await p.signIn(PIN);
  await p.wait(500);
  const asked = await p.sheetUp();
  const title = await p.text("#sheetTitle");
  await p.shot("C50-asked");
  if (asked) await p.pg.click("#sheetNot");
  await p.wait(300);
  await p.pg.click("#barLock");
  await p.wait(300);
  await p.signIn(PIN);
  await p.wait(800);
  const twice = await p.sheetUp();
  await p.pg.reload({ waitUntil: "domcontentloaded" });
  await p.wait(400);
  await p.signIn(PIN);
  await p.wait(800);
  const again = await p.sheetUp();
  await p.ctx.close();
  check("C50", "a coordinator without alerts is asked on the first screen each time the app opens, once per opening",
        asked && /turn on alerts/i.test(title) && !twice && again && !p.errs.length,
        JSON.stringify({ asked, title, twice, again, errors: p.errs }));
}

/* C51 — v1.96.6. A new coordinator alert while the app is open: the count on
   the bell and the first screen, a strip at the foot, and Alerts reads it. */
if (want("C51")) {
  const p = await page(env);
  await p.signIn(PIN);
  await W.default.fetch(new Request("https://worker.test/", { method: "POST", body: JSON.stringify({
    action: "coordAlert", token: "minibusapp", alert: { id: "c51-" + Date.now(), kind: "stopped", urgent: true,
      title: "BUS STOPPED: YS70 PWE", body: "Critical defect on Bro Trevor's check." } }) }), env, {});
  await p.pg.evaluate(() => refresh());
  await p.wait(1200);
  const count = await p.text("#bellN");
  const menu = await p.text("#homeBody .menu");
  const strip = await p.pg.$eval("#aStrip", (el) => el.classList.contains("is-on"));
  const stripText = await p.text("#aStrip");
  const pad = await p.pg.evaluate(() => document.body.classList.contains("strip-on"));
  await p.shot("C51-strip");
  await p.pg.click("#aStripOpen");
  await p.wait(1200);
  const onAlerts = await p.on("alerts");
  const list = await p.text("#alertsBody");
  const after = await p.pg.$eval("#bellN", (el) => el.hidden);
  await p.shot("C51-alerts");
  const read = await (await W.default.fetch(new Request("https://worker.test/", { method: "POST", body: JSON.stringify({
    action: "coord", token: "minibusapp", who: "Bro Arthur", pin: PIN, op: "alerts" }) }), env, {})).json();
  await p.ctx.close();
  check("C51", "a new alert shows a count on the bell and the first screen and a strip at the foot; opening it reads it",
        count === "1" && /Alerts 1 new/.test(menu) && strip && /BUS STOPPED/.test(stripText) && pad &&
        onAlerts && /BUS STOPPED/.test(list) && /New/.test(list) && after && read.alerts.unread === 0 && !p.errs.length,
        JSON.stringify({ count, menu: menu.slice(-40), strip, stripText, pad, onAlerts, list: list.slice(0, 80), after, unread: read.alerts && read.alerts.unread, errors: p.errs }));
}

/* C52 — v1.96.8 · w2.41.0. Who takes emergency calls, picked on the first
   screen: the live server's answer carries the person picked until midnight,
   and picking the usual person puts it back. */
if (want("C52")) {
  const shelf = await W.cacheGet(env, "coord_shelf");
  const was = shelf.drivers;
  shelf.drivers = REAL.drivers.map((d) => ({ name: d.name, role: d.role, active: true, order: 0, route: "North",
    email: "", phone: d.name === "Bro Arthur" ? "07700 900001" : d.name === "Pst Kenneth" ? "+44 7700 900002" : "07700 900003", hasPin: true }));
  await W.cachePut(env, "coord_shelf", shelf).run();
  await W.handleSync(env, { coordinator: { name: "Bro Arthur", phone: "07700900001" } });
  const ring = async () => (await (await W.default.fetch(new Request("https://worker.test/?rota=1&weeks=1"), env, {})).json()).coordinator;
  const p = await page(env);
  try {
    await p.signIn(PIN);
    await p.wait(600);
    const before = await p.text("#homeBody");
    await p.pg.click('#homeBody [data-do="contact"]');
    await p.wait(300);
    const names = await p.pg.$$eval("#ctName option", (o) => o.map((x) => x.textContent));
    await p.pg.selectOption("#ctName", "Pst Kenneth");
    await p.shot("C52-pick");
    await p.pg.click("#sheetGo");
    await p.wait(1500);
    const picked = await p.text("#homeBody");
    const r1 = await ring();
    await p.shot("C52-picked");
    await p.pg.click('#homeBody [data-do="contact"]');
    await p.wait(300);
    await p.pg.selectOption("#ctName", "");
    await p.pg.click("#sheetGo");
    await p.wait(1500);
    const back = await p.text("#homeBody");
    const r2 = await ring();
    check("C52", "who takes emergency calls is picked on the first screen, lasts until midnight, and goes back",
          /Emergency calls go to Bro Arthur/.test(before) &&
          names.length === 2 && /Bro Arthur \(usual\)/.test(names[0]) && /Pst Kenneth/.test(names[1]) &&
          /Emergency calls go to Pst Kenneth · 07700 900002, until midnight/.test(picked) &&
          r1.name === "Pst Kenneth" && r1.phone === "07700900002" &&
          /Emergency calls go to Bro Arthur/.test(back) && r2.name === "Bro Arthur" && !p.errs.length,
          JSON.stringify({ before: before.slice(0, 0), names, picked: (picked.match(/Emergency[^.]*\./) || [""])[0],
                           r1, r2, back: (back.match(/Emergency[^.]*\./) || [""])[0], errors: p.errs }));
  } catch (e) { check("C52", "could not finish", false, e.message); }
  await p.ctx.close();
  shelf.drivers = was;
  await W.cachePut(env, "coord_shelf", shelf).run();
}

/* C48 — v1.96.2: Change your PIN in the coordinator app, the driver app's
   one PIN on the live server. The boxes hand on, the last one sends, a
   mismatch is bold red and empties the new boxes, and the app goes on
   working with the new PIN. Once ran last, because it changes the PIN; the
   checks added after it since sign in with the first PIN, so it is put
   back afterwards (wrap up audit, 16 Oct). */
if (want("C48")) {
  const pinsWere = db._rows("SELECT * FROM driver_pins");
  const p = await page(env);
  try {
    await p.signIn(PIN);
    await p.pg.click('#homeBody [data-do="mypin"]');
    await p.wait(400);
    const focused = () => p.pg.evaluate(() => document.activeElement && document.activeElement.id);
    const f0 = await focused();
    await p.pg.keyboard.type(PIN); const a1 = await focused();
    await p.pg.keyboard.type("9137"); const a2 = await focused();
    await p.pg.keyboard.type("9138"); await p.wait(300);
    const a3 = await focused();
    const wrong = await p.pg.evaluate(() => {
      const e = document.getElementById("sheetSay"), cs = getComputedStyle(e);
      return { t: e.textContent, w: Number(cs.fontWeight), bad: e.classList.contains("bad"),
               vals: ["myPinOld", "myPinNew", "myPinAgain"].map((id) => document.getElementById(id).value) };
    });
    await p.shot("C48-mismatch");
    await p.pg.keyboard.type("9137");
    await p.pg.keyboard.type("9137");
    await p.wait(1500);
    const toast = await p.text("#toast");
    const open = await p.pg.evaluate(() => document.getElementById("sheet").classList.contains("is-on"));
    await p.pg.click('#homeBody [data-go="drivers"]');
    await p.wait(900);
    const still = await p.pg.evaluate(() => ({ hash: location.hash, sign: getComputedStyle(document.getElementById("s-sign") || document.body).display }));
    check("C48", "Change your PIN: the boxes hand on, the last sends, a mismatch is bold red, and the new PIN carries on",
          f0 === "myPinOld" && a1 === "myPinNew" && a2 === "myPinAgain" && a3 === "myPinNew" &&
          /do not match/.test(wrong.t) && wrong.bad && wrong.w >= 700 && wrong.vals.join() === PIN + ",," &&
          /PIN changed/.test(toast) && !open && still.hash === "#drivers" && !p.errs.length,
          JSON.stringify({ f0, a1, a2, a3, wrong, toast, open, still, errors: p.errs }));
  } catch (e) { stopped("C48", e); }
  await p.ctx.close();
  await env.DB.prepare("DELETE FROM driver_pins").run();
  for (const r of pinsWere) {
    const k = Object.keys(r);
    await env.DB.prepare("INSERT INTO driver_pins (" + k.join(",") + ") VALUES (" + k.map(() => "?").join(",") + ")")
      .bind(...k.map((x) => r[x])).run();
  }
}

check("C0", "no script error on the page throughout", me && !me.errs.length, JSON.stringify(me && me.errs));
if (me) await me.ctx.close();
/* C48 — v1.96.3. Auto, Light, Dark and the indigo of this app's own icon,
   and nothing else. The driver app's navy, kept under the same key, reads as
   Auto here and is left where it is for the driver app. */
if (want("C48")) {
  const p = await page(env, { theme: "navy" });
  await p.wait(400);
  const look = () => p.pg.evaluate(() => ({
    chips: Array.prototype.map.call(document.querySelectorAll("#themes [data-theme-set]"), (b) => b.getAttribute("data-theme-set")).join(),
    on: Array.prototype.map.call(document.querySelectorAll("#themes .on"), (b) => b.getAttribute("data-theme-set")).join(),
    theme: document.documentElement.getAttribute("data-theme"),
    kept: localStorage.getItem("fleet.theme.v1"),
    bar: document.querySelector('meta[name="theme-color"]').getAttribute("content"),
    steel: getComputedStyle(document.documentElement).getPropertyValue("--steel").trim() }));
  const before = await look();
  await p.pg.click('#themes [data-theme-set="indigo"]');
  await p.wait(150);
  const after = await look();
  await p.shot("C48-indigo");
  check("C48", "the coordinator's app offers Auto, Light, Dark and Indigo, the colour of its own icon",
        before.chips === "auto,light,dark,indigo" && before.on === "auto" && before.theme === "light" &&
        before.kept === "navy" && after.theme === "indigo" && after.on === "indigo" &&
        after.steel.toUpperCase() === "#28166F" && after.bar.toUpperCase() === "#28166F" && !p.errs.length,
        JSON.stringify({ before, after, errors: p.errs }));
  await p.ctx.close();
}

/* C53 — v1.100.0 (Asim). As on the driver app: no name, the name box has the
   whole width and there is no PIN box; a name chosen, the PIN box comes in
   and has the cursor; back to no name, it goes again. */
if (want("C53")) {
  const p = await page(env);
  await p.wait(700);
  const look = () => p.pg.evaluate(() => {
    const row = document.querySelector("#s-sign .idrow").getBoundingClientRect();
    const name = document.getElementById("signName").getBoundingClientRect();
    return { name: document.getElementById("signName").value,
             pin: getComputedStyle(document.getElementById("signPinF")).display !== "none",
             full: Math.abs(row.width - name.width) < 2,
             focus: document.activeElement && document.activeElement.id };
  });
  const before = await look();
  await p.shot("C53-no-name");
  await p.pg.selectOption("#signName", "Bro Arthur");
  const chosen = await look();
  await p.shot("C53-name");
  await p.pg.type("#signPin", "12", { delay: 30 });
  await p.pg.selectOption("#signName", "");
  const back = await look();
  const kept = await p.pg.$eval("#signPin", (el) => el.value);
  check("C53", "no name chosen: the name box has the whole width and no PIN box; a name chosen: the PIN box shows with the cursor in it",
        before.name === "" && !before.pin && before.full &&
        chosen.pin && !chosen.full && chosen.focus === "signPin" &&
        !back.pin && back.full && kept === "" && !p.errs.length,
        JSON.stringify({ before, chosen, back, kept, errors: p.errs }));
  await p.ctx.close();
}

/* C54 — v1.104.0 (Asim). A photo the driver took shows on its defect's
   card as a thumbnail, and opens in full on a tap. */
if (want("C54")) {
  const JPEG = "data:image/jpeg;base64,";
  const tiny = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
  await W.handlePhoto(env, { id: "chk-b-wipers-1", checkId: "chk-b", item: "Wiper blades", n: 1, reg: "NH56 FWP",
                             data: JPEG + tiny, thumb: JPEG + tiny.slice(0, 64) });
  const p = await page(env, { hash: "#defects" });
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "defects"; });
  await p.wait(1500);
  const card = await p.pg.evaluate(() => {
    const c = [...document.querySelectorAll("#defectsBody .def")].find((x) => /Wiper blades/.test(x.textContent));
    const img = c && c.querySelector(".def-pic img");
    const others = [...document.querySelectorAll("#defectsBody .def")].filter((x) => x !== c && x.querySelector(".def-pic")).length;
    return { img: img ? img.getAttribute("src") || "" : null, others };
  });
  await p.shot("C54a-photo-thumb");
  await p.pg.click('#defectsBody [data-do="photo"]');
  await p.wait(800);
  const big = await p.pg.evaluate(() => ({ on: document.getElementById("photoView").classList.contains("is-on"),
                                           src: document.getElementById("photoBig").getAttribute("src") || "" }));
  await p.shot("C54b-photo-full");
  await p.pg.click("#photoView");
  await p.wait(200);
  const shut = await p.pg.evaluate(() => !document.getElementById("photoView").classList.contains("is-on"));
  const sheetUp = await p.sheetUp();
  check("C54", "a defect's photo shows on its card, opens in full on a tap and closes on another",
        card.img === JPEG + tiny.slice(0, 64) && card.others === 0 && big.on && big.src === JPEG + tiny && shut && !sheetUp && !p.errs.length,
        JSON.stringify({ img: card.img && card.img.length, others: card.others, big: [big.on, big.src.length], shut, sheetUp, errs: p.errs }));
  await p.ctx.close();
}

/* C55 — v1.105.0 (Asim, 11 Oct). Several things recorded at once: an MOT
   and a service on one visit are two entries, each with its own cost and its
   own next due date, the rest shared; the defect ticked goes on one. */
if (want("C55")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.pg.evaluate(() => { location.hash = "bus/NH56%20FWP"; });
  await p.wait(400);
  const before = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").length;
  await p.pg.click('#busBody [data-do="vlog"]');
  await p.wait(250);
  await p.tapText("MOT", "#vlWhat");
  await p.tapText("Service", "#vlWhat");
  await p.tapText("Tyres", "#vlWhat");
  await p.tapText("Tyres", "#vlWhat");
  const on = await p.pg.evaluate(() => [...document.querySelectorAll("#vlWhat button.on")].map((b) => b.textContent));
  const labels = await p.pg.evaluate(() => [...document.querySelectorAll("#vlCosts label, #vlGivens label")].map((l) => l.textContent));
  const preview = await p.text("#vlNext");
  await p.pg.fill("#vlMiles", "53,800");
  await p.pg.fill("#vlCost_1", "54.85");
  await p.pg.fill("#vlCost_2", "x");
  await p.pg.click("#sheetGo");
  await p.wait(300);
  const refused = await p.text("#sheetSay");
  await p.pg.fill("#vlCost_2", "189.00");
  await p.pg.fill("#vlGarage", "Walton Garage");
  const box = await p.pg.$("#vlDefs input");
  if (box) await box.click();
  await p.shot("C55a-record-two");
  await p.pg.click("#sheetGo");
  await p.wait(1500);
  const rows = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'").slice(before).map((r) => JSON.parse(r.body));
  const by = (w) => rows.find((r) => r.what === w) || {};
  const mot = by("MOT"), svc = by("Service");
  const sheetUp = await p.sheetUp();
  await p.shot("C55b-bus-after");
  check("C55", "an MOT and a service recorded together: two entries, each its own cost and next due, mileage and garage on both",
        on.join(",") === "MOT,Service" && labels.indexOf("MOT cost (£)") !== -1 && labels.indexOf("Service cost (£)") !== -1 &&
        labels.indexOf("MOT: expiry date on the certificate") !== -1 && /MOT: .*Next due/.test(preview) && /Service: .*Next due/.test(preview) &&
        /Service: the cost is not an amount in pounds/.test(refused) &&
        rows.length === 2 && mot.cost === 54.85 && svc.cost === 189 && mot.miles === 53800 && svc.miles === 53800 &&
        mot.garage === "Walton Garage" && svc.garage === "Walton Garage" && mot.next && svc.next &&
        (svc.defects || []).length === 0 && !sheetUp && !p.errs.length,
        JSON.stringify({ on, labels, preview, refused, rows, sheetUp, errs: p.errs }).slice(0, 900));
  await p.ctx.close();
}

/* C56 — a message from a coordinator (v1.109.0): ready-made words fill the
   box and pick passengers not booked; nothing picked is refused in red. */
if (want("C56")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.tap('[data-do="message"]');
  const up = await p.sheetUp();
  await p.pg.fill("#msgText", "Hello.");
  await p.pg.click("#sheetGo");
  await p.wait(300);
  const refused = await p.text("#sheetSay");
  const opt = await p.pg.$eval("#msgPick option:nth-child(2)", (o) => o.value);
  await p.pg.selectOption("#msgPick", opt);
  await p.wait(150);
  const words = await p.pg.$eval("#msgText", (el) => el.value);
  const on = await p.pg.$$eval("#msgTo button.on", (els) => els.map((e) => e.getAttribute("data-v")));
  await p.shot("C56a-message");
  await p.pg.click("#sheetGo");
  await p.wait(1500);
  const row = db._one("SELECT words FROM coord_actions WHERE kind='message' ORDER BY seq DESC LIMIT 1");
  const sheetUp = await p.sheetUp();
  await p.shot("C56b-sent");
  check("C56", "Send a message: ready-made words pick passengers not booked; nobody picked is refused",
        up && /Pick who it goes to/.test(refused) && /^Book your seat for /.test(words) && on.join(",") === "unbooked" &&
        row && /^Message to passengers not booked for .*: Book your seat for /.test(row.words) && !sheetUp && !p.errs.length,
        JSON.stringify({ up, refused, words, on, row, sheetUp, errs: p.errs }).slice(0, 900));
  await p.ctx.close();
}

/* C56c — Sent (v1.285.0, Asim, 30 Dec 2026): Send a message's Sent button
   opens every message sent, newest first, with who it went to, the words,
   the sender and the phones it reached. */
if (want("C56c")) {
  const p = await page(env);
  await p.signIn(PIN);
  await p.tap('[data-do="message"]');
  await p.pg.fill("#msgText", "North leaves at 10:20 today.");
  await p.pg.click('#msgTo button[data-v="drivers"]');
  await p.pg.click("#sheetGo");
  await p.wait(1500);
  await p.tap('[data-do="message"]');
  await p.pg.click("#msgSent");
  await p.wait(1200);
  const hash = await p.pg.evaluate(() => location.hash);
  const first = await p.text("#sentBody li");
  const sheetUp = await p.sheetUp();
  const me = await p.pg.evaluate(() => who);
  const chips = await p.pg.$$eval("#sentBy button", (els) => els.map((e) => e.textContent + (e.classList.contains("on") ? "*" : "")));
  await p.shot("C56c-sent-folder");
  await p.pg.click('#sentBy button:nth-child(2)');
  await p.wait(1200);
  const mineOn = await p.pg.$$eval("#sentBy button.on", (els) => els.map((e) => e.textContent).join(","));
  const mineFirst = await p.text("#sentBody li");
  check("C56c", "Send a message: Sent lists the message just sent first, to drivers, with phones, no own name; All and Mine",
        hash === "#sent" && /^To Drivers/.test(first) && /North leaves at 10:20 today\./.test(first) && /phones?/.test(first) &&
        first.indexOf(me) === -1 && chips[0] === "All*" && chips[1] === "Mine" && mineOn === "Mine" && /North leaves/.test(mineFirst) &&
        !sheetUp && !p.errs.length,
        JSON.stringify({ hash, first, me, chips, mineOn, mineFirst, sheetUp, errs: p.errs }).slice(0, 900));
  await p.ctx.close();
}

/* C57 — every driver's phone number on Drivers, one tap to ring (v1.111.0,
   Asim, 11 Oct 2026). */
if (want("C57")) {
  const held = await W.cacheGet(env, "coord_shelf");
  const rows = (await env.DB.prepare("SELECT name, role, route, ord, active, pin_hash FROM drivers").all()).results;
  await W.cachePut(env, "coord_shelf", Object.assign({}, held || {}, { builtAt: Date.now(), readAt: Date.now(),
    drivers: rows.map((x, i) => ({ name: x.name, role: x.role, route: x.route, order: x.ord, active: Number(x.active) !== 0,
      email: "", phone: i === 0 ? "" : i === 1 ? "+44 7700 900 123" : "077009001" + String(i).padStart(2, "0"), hasPin: !!x.pin_hash })) })).run();
  const p = await page(env);
  await p.signIn(PIN);
  try {
    await p.pg.evaluate(() => { location.hash = "drivers"; });
    await p.wait(600);
    const cards = await p.pg.$$eval("#driversBody .drv", (els) => els.map((el) => {
      const a = el.querySelector("a.drv-tel");
      return { name: el.querySelector(".def-head b").textContent,
               href: a ? a.getAttribute("href") : "", shown: a ? a.textContent : "" };
    }));
    const reg = await p.pg.evaluate(() => (D.register.drivers || []).map((x) => ({ name: x.name, phone: x.phone || "" })));
    const phones = reg.filter((x) => x.phone);
    const ok = phones.length > 0 && phones.every((x) => {
      const c = cards.find((k) => k.name === x.name), d = x.phone.replace(/\D/g, "").replace(/^44/, "0");
      return c && c.href === "tel:" + d && c.shown.replace(/\D/g, "") === d && /^\d{5} \d{6}$/.test(c.shown);
    }) && cards.filter((c) => c.href).length === phones.length;
    await p.shot("C57-driver-phones");
    check("C57", "Drivers shows each driver's phone number as a tap-to-call link",
          ok && !p.errs.length, JSON.stringify({ cards, phones, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C57", e); }
  await p.ctx.close();
  await W.cachePut(env, "coord_shelf", held).run();
}

/* C58 — Home at the top right on every screen but the first, one tap home
   however deep; and every sign-in opens on the first screen, never the one
   left open (v1.140.0, Asim, 31 Oct 2026). */
if (want("C58")) {
  const p = await page(env, { hash: "#bookings" });
  try {
    await p.signIn(PIN);
    const on = () => p.pg.evaluate(() => ({ screen: (document.querySelector(".screen.is-on") || {}).id,
      home: !document.getElementById("barHome").hidden, hash: location.hash }));
    const first = await on();
    await p.pg.evaluate(() => go("buses"));
    await p.wait(400);
    const bus = await p.pg.evaluate(() => (D.register.buses || D.buses || [])[0]);
    await p.pg.evaluate((b) => go("bus/" + encodeURIComponent((b && (b.reg || b.name)) || "x")), bus);
    await p.wait(400);
    const deep = await on();
    await p.shot("C58a-home-button");
    await p.pg.click("#barHome");
    await p.wait(600);
    const back = await on();
    const n = await p.pg.evaluate(() => history.state && history.state.n);
    await p.pg.evaluate(() => go("bookings"));
    await p.wait(400);
    await p.pg.evaluate(() => lock("Locked after 10 minutes. Key your PIN."));
    await p.wait(300);
    await p.signIn(PIN);
    const again = await on();
    const ok = first.screen === "s-home" && !first.home && deep.home && deep.screen !== "s-home" &&
               back.screen === "s-home" && !back.home && n === 0 && again.screen === "s-home" && again.hash === "#home";
    check("C58", "Home shows off the first screen and goes home in one tap; a sign-in opens on the first screen",
          ok && !p.errs.length, JSON.stringify({ first, deep, back, n, again, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C58", e); }
  await p.ctx.close();
}

/* C59 — Hand over (v1.144.0, Asim, 2 Nov 2026): today's run on the Sunday
   screen, a Run row with Hand over, the man holding it greyed, and the act
   sent as a cover change carrying the route. The server half is suite 81. */
if (want("C59")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    /* The Sunday screen's first Sunday stands in for today, whatever day the
       check runs on. */
    const key = await p.pg.evaluate(() => { const r = rows().filter((x) => x.date >= D.today)[0]; D.today = r.date; return r.date; });
    const holder = await p.pg.evaluate(() => activeDrivers()[0].name);
    await p.pg.evaluate((h) => {
      D.runs = { North: { trip: "t-hand", driver: h, reg: "X", started: Date.now() - 600000, ended: 0 } };
      window.__sent = [];
      api = function(op, extra){ window.__sent.push({ op: op, extra: extra });
        return Promise.resolve({ ok: true, action: { words: "Done." } }); };
    }, holder);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, key);
    await p.wait(600);
    const row = await p.pg.evaluate(() => {
      const b = document.querySelector('#sundayBody [data-do="handover"][data-route="North"]');
      return b ? b.closest(".row").textContent : "";
    });
    if (!row) throw new Error("no Run row: " + (await p.pg.evaluate(() => location.hash + " " + document.querySelector("#sundayBody").textContent.slice(0, 300))));
    await p.pg.evaluate(() => document.querySelector('#sundayBody [data-do="handover"][data-route="North"]').click());
    await p.wait(300);
    const greyed = await p.pg.evaluate((h) => {
      const b = Array.prototype.find.call(document.querySelectorAll("#sheetBody [data-pick]"), (x) => x.getAttribute("data-pick") === h);
      return !!(b && b.disabled);
    }, holder);
    const taker = await p.pg.evaluate((h) => {
      const b = Array.prototype.find.call(document.querySelectorAll("#sheetBody [data-pick]"), (x) => !x.disabled && x.getAttribute("data-pick") !== h);
      b.click(); return b.getAttribute("data-pick");
    }, holder);
    const next = await p.pg.textContent("#sheetGo");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    /* The bus step (v1.147.0): the same bus. */
    await p.pg.evaluate(() => document.querySelector('#sheetBody [data-pick="="]').click());
    const go = await p.pg.textContent("#sheetGo");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    /* The confirm (v1.176.0). */
    const ask = await p.pg.evaluate(() => [document.getElementById("sheetTitle").textContent, document.getElementById("sheetNot").textContent,
      document.getElementById("sheetGo").textContent, window.__sent.filter((x) => x.op === "act").length]);
    await p.shot("C59-hand-over");
    /* Morning only or Full day (v1.186.0). */
    await p.pg.evaluate(() => document.querySelector('#sheetBody [data-pick="morning"]').click());
    const go2 = await p.pg.textContent("#sheetGo");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    const sent = await p.pg.evaluate(() => window.__sent.filter((x) => x.op === "act").map((x) => x.extra.act));
    const a = sent[0] || {};
    const ok = row.indexOf(holder) !== -1 && /on the road/.test(row) && !greyed && next === "Next: bus" && go === "Hand North to " + taker &&
               ask[0] === "Hand North to " + taker + "?" && ask[1] === "Not now" && ask[2] === "Choose" && ask[3] === 0 && go2 === "Hand over" &&
               a.kind === "rota" && a.handover === "North" && a.set && a.set.northCover === taker && a.sunday === key && !a.bus &&
               a.span === "morning";
    check("C59", "Hand over: today's run on the Sunday screen goes to the driver picked, as a cover change with the route",
          ok && !p.errs.length, JSON.stringify({ row, greyed, next, go, go2, ask, sent, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C59", e); }
  await p.ctx.close();
}

/* C60 — a driver's hand over waiting: on the first screen, answered with
   Approve as a hand over carrying the ask (v1.145.0). */
if (want("C60")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => {
      D.handAsks = [{ id: "h1", sunday: D.today, route: "North", trip: "t", from: "Bro Moses", to: "Bro Adesina", status: "pending" }];
      window.__sent = [];
      api = function(op, extra){ window.__sent.push({ op: op, extra: extra });
        return Promise.resolve({ ok: true, action: { words: "Done." } }); };
      paintHome();
    });
    const notice = await p.pg.evaluate(() => { const b = document.querySelector('[data-do="handask"]'); return b ? b.closest(".need").textContent : ""; });
    await p.pg.evaluate(() => document.querySelector('[data-do="handask"]').click()); await p.wait(300);
    await p.pg.evaluate(() => document.querySelector('#sheetBody [data-pick="yes"]').click());
    const go = await p.pg.textContent("#sheetGo");
    await p.shot("C60-hand-over-asked");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click()); await p.wait(300);
    const ask = await p.pg.textContent("#sheetTitle");
    await p.pg.evaluate(() => document.querySelector('#sheetBody [data-pick="day"]').click());
    await p.pg.evaluate(() => document.getElementById("sheetGo").click()); await p.wait(300);
    const a = (await p.pg.evaluate(() => window.__sent.filter((x) => x.op === "act").map((x) => x.extra.act)))[0] || {};
    const ok = /Bro Moses asks to hand the North run to Bro Adesina\./.test(notice) && go === "Hand North to Bro Adesina" && ask === "Hand North to Bro Adesina?" &&
               a.kind === "rota" && a.handover === "North" && a.ask === "h1" && a.set && a.set.northCover === "Bro Adesina" && a.span === "day";
    check("C60", "a driver's hand over shows on the first screen; Approve hands the run over",
          ok && !p.errs.length, JSON.stringify({ notice, go, ask, a, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C60", e); }
  await p.ctx.close();
}

/* C61 — breakdown (v1.147.0, Asim, 3 Nov 2026): the driver keeps the run,
   the bus is hired: reg and seats, sent with the hand over. */
if (want("C61")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    const key = await p.pg.evaluate(() => { const r = rows().filter((x) => x.date >= D.today)[0]; D.today = r.date; return r.date; });
    const holder = await p.pg.evaluate(() => activeDrivers()[0].name);
    await p.pg.evaluate((h) => {
      D.runs = { North: { trip: "t-hand", driver: h, reg: "X", started: Date.now() - 600000, ended: 0 } };
      window.__sent = [];
      api = function(op, extra){ window.__sent.push({ op: op, extra: extra });
        return Promise.resolve({ ok: true, action: { words: "Done." } }); };
    }, holder);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, key);
    await p.wait(600);
    await p.pg.evaluate(() => document.querySelector('#sundayBody [data-do="handover"][data-route="North"]').click());
    await p.wait(300);
    await p.pg.evaluate((h) => Array.prototype.find.call(document.querySelectorAll("#sheetBody [data-pick]"), (x) => x.getAttribute("data-pick") === h).click(), holder);
    const next = await p.pg.textContent("#sheetGo");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    const noSame = await p.pg.evaluate(() => !document.querySelector('#sheetBody [data-pick="="]'));
    await p.pg.evaluate(() => document.querySelector('#sheetBody [data-pick="+"]').click());
    const shown = await p.pg.evaluate(() => document.getElementById("hireF").style.display !== "none");
    const samples = await p.pg.evaluate(() => [document.getElementById("hireReg").placeholder, document.getElementById("hireSeats").placeholder]);
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    const refused = await p.pg.textContent("#sheetSay");
    await p.pg.fill("#hireReg", "AB12 CDE");
    await p.pg.fill("#hireSeats", "14");
    const go = await p.pg.textContent("#sheetGo");
    await p.shot("C61-hired-bus");
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    const ask = await p.pg.evaluate(() => [document.getElementById("sheetTitle").textContent, document.getElementById("sheetGo").textContent]);
    await p.pg.evaluate(() => document.getElementById("sheetGo").click());
    await p.wait(300);
    const a = (await p.pg.evaluate(() => window.__sent.filter((x) => x.op === "act").map((x) => x.extra.act)))[0] || {};
    const ok = next === "Change the bus" && noSame && shown && samples[0] === "e.g. AB12 CDE" && samples[1] === "e.g. 16" &&
               /Type the reg\./.test(refused) && go === "Put the hired bus on North" &&
               ask[0] === "Put the hired bus on North?" && ask[1] === "Change the bus" &&
               a.handover === "North" && a.set && a.set.northCover === holder &&
               a.bus && a.bus.hired === true && a.bus.reg === "AB12 CDE" && a.bus.seats === 14;
    check("C61", "breakdown: a hired bus, reg and seats, sent with the hand over",
          ok && !p.errs.length, JSON.stringify({ next, noSame, shown, samples, refused, go, ask, a, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C61", e); }
  await p.ctx.close();
}

/* C62 — Due dates on the first screen (v1.168.0, Asim, 15 Nov 2026): MOT,
   service and insurance from 60 days, a parking permit from 30 days. */
if (want("C62")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    const r = await p.pg.evaluate(() => {
      const t = calToday(), on = (n) => rnAddDays(t, n);
      const card = (dates) => { D.buses = [{ reg: "AA11 AAA", active: true, dates: dates }];
        const d = document.createElement("div"); d.innerHTML = renewalsHtml(); return d.textContent; };
      return { mot48: card({ mot: on(48) }), permit30: card({ permit: on(30) }), permit31: card({ permit: on(31) }) };
    });
    const ok = /MOT/.test(r.mot48) && /Parking permit/.test(r.permit30) && !/Parking permit/.test(r.permit31) && /Nothing due/.test(r.permit31);
    check("C62", "first screen Due dates: an MOT 48 days off and a parking permit 30 days off show; a permit 31 days off does not",
          ok && !p.errs.length, JSON.stringify({ r, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C62", e); }
  await p.ctx.close();
}

/* C63 — Hand over asks once more (v1.176.0): Not now sends nothing and
   closes; the bus picked shows on a line. */
if (want("C63")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    const key = await p.pg.evaluate(() => { const r = rows().filter((x) => x.date >= D.today)[0]; D.today = r.date; return r.date; });
    const r = await p.pg.evaluate((k) => {
      const holder = activeDrivers()[0].name, taker = activeDrivers()[1].name;
      D.runs = { North: { trip: "t-hand", driver: holder, reg: "X", started: Date.now() - 600000, ended: 0 } };
      window.__sent = [];
      api = function(op, extra){ window.__sent.push({ op: op, extra: extra }); return Promise.resolve({ ok: true, action: { words: "Done." } }); };
      handoverGo(k, "North", taker, { reg: "CD34 EFG" }, null);
      const shown = { title: document.getElementById("sheetTitle").textContent, line: document.getElementById("sheetBody").textContent,
        not: document.getElementById("sheetNot").textContent, go: document.getElementById("sheetGo").textContent };
      document.getElementById("sheetNot").click();
      return { taker, shown, open: document.getElementById("sheet").classList.contains("is-on"), sent: window.__sent.length };
    }, key);
    const ok = r.shown.title === "Hand North to " + r.taker + "?" && r.shown.line.indexOf("Bus: CD34 EFG.") === 0 &&
               /Morning only/.test(r.shown.line) && /Full day/.test(r.shown.line) &&
               r.shown.not === "Not now" && r.shown.go === "Choose" && !r.open && r.sent === 0;
    check("C63", "Hand over asks first: \"Hand North to (name)?\", the bus on a line; Not now sends nothing",
          ok && !p.errs.length, JSON.stringify({ r, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C63", e); }
  await p.ctx.close();
}

/* C64 — Parked mileage not received (v1.177.0, Asim, 19 Nov 2026): the
   first-screen line shows on its Sunday and is gone after midnight; the bus
   page keeps Record. */
if (want("C64")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    const r = await p.pg.evaluate(() => {
      const t = calToday(), reg = (D.buses || [])[0] ? D.buses[0].reg : "AB12 CDE";
      const line = () => needs().some((x) => /parked mileage not received/.test(x.text || ""));
      D.parkKey = [{ reg: reg, day: t, checkId: "c-park", miles: 57000 }];
      const realHhmm = hhmm; hhmm = function(){ return "15:00"; };
      const sameDay = line();
      /* v1.239.0: gone at 16:00 on its Sunday, as it was at midnight. */
      D.londonToday = D.today; const t2 = calToday();
      D.parkKey = [{ reg: reg, day: t2, checkId: "c-park", miles: 57000 }];
      hhmm = function(){ return "16:00"; };
      const at16 = line();
      D.specials = [];   /* Sundays only here; a special event adds its own chip (v1.249.0) */
      const chips = (paintBookings(bookDay()), Array.from(document.querySelectorAll("#bookingsBody .chips [data-go]")).map((b) => b.getAttribute("data-go")));
      hhmm = function(){ return "15:00"; };
      D.parkKey = [{ reg: reg, day: rnAddDays(t, -1), checkId: "c-park", miles: 57000 }];
      const nextDay = line(), stillOwed = parkOwed().length;
      hhmm = realHhmm;
      return { sameDay, at16, chips, nextDay, stillOwed };
    });
    const ok = r.sameDay && !r.at16 && !r.nextDay && r.stillOwed === 1 &&
               r.chips.join() === "bookings/" + NEXT + ",bookings/" + W.keyAddWeeks(TODAY, 2);
    check("C64", "parked mileage line: on its Sunday 14:00-16:00; gone at 16:00; Bookings offer the next two Sundays; Record still owed for the bus page",
          ok && !p.errs.length, JSON.stringify({ r, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C64", e); }
  await p.ctx.close();
}

/* C65 — Plan the rota (v1.179.0, Asim, 19 Nov 2026): lists per route, a
   name taken off and another added, two Sundays swapped by tapping, a clash
   refused in bold red, and Save writes the Sundays; the Sunday with a
   request is kept. */
if (want("C65")) {
  /* A world of its own: earlier checks take drivers off and add covers. */
  const w65 = await world();
  await w65.db.prepare("UPDATE drivers SET active=0 WHERE name='Bro Alfred'").run();
  const p = await page(w65.env, { name: "Bro Arthur" });
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => go("rota"));
    await p.wait(300);
    const entry = await p.text("#rotaBody");
    await p.tapText("Plan the rota", "#rotaBody");
    await p.shot("C65a-plan");
    const south0 = await p.pg.evaluate(() => PLAN.South.join(","));
    const offTag = /Bro Alfred Not active/.test(await p.text('#planBody'));
    await p.tapText("Save", "#planBody");
    const offSaid = await p.pg.$eval("#plSay", (e) => ({ t: e.textContent, bad: e.classList.contains("bad") }));
    const alfred = await p.pg.evaluate(() => PLAN.South.indexOf("Bro Alfred"));
    await p.pg.click('#planBody [data-do="pldel"][data-rt="South"][data-i="' + alfred + '"]'); await p.wait(150);
    await p.pg.selectOption('#planBody .pl-add[data-rt="South"]', "Bro Cedric"); await p.wait(150);
    /* The North name of the fourth Sunday, fourth on South too. */
    await p.pg.selectOption('#planBody .pl-add[data-rt="South"]', await p.pg.evaluate(() => PLAN.North[3])); await p.wait(150);
    const clash = await p.pg.$eval("#plSay", (e) => ({ t: e.textContent, bad: e.classList.contains("bad") }));
    await p.shot("C65b-clash");
    await p.pg.click('#planBody [data-do="pldel"][data-rt="South"][data-i="3"]'); await p.wait(150);
    const cells = await p.pg.$$('#planBody .pl-cell[data-rt="South"]:not([disabled])');
    const k3 = await cells[1].getAttribute("data-key"), k4 = await cells[2].getAttribute("data-key");
    const before = await p.pg.evaluate(([a, b]) => [planName(a, "South"), planName(b, "South")], [k3, k4]);
    await cells[1].click(); await p.wait(150);
    await p.pg.click('#planBody .pl-cell[data-rt="South"][data-key="' + k4 + '"]'); await p.wait(150);
    const after = await p.pg.evaluate(([a, b]) => [planName(a, "South"), planName(b, "South")], [k3, k4]);
    const kept = await p.text('#planBody .pl-sun.kept');
    await p.shot("C65c-swapped");
    await p.tapText("Save", "#planBody");
    const line = await p.text("#sheetBody");
    await p.shot("C65d-save");
    await p.go();
    await p.wait(400);
    const said = await p.text("#sheetSay");
    const row4 = await W.currentRota(w65.env, k4), rowN = await W.currentRota(w65.env, NEXT);
    const ok = offTag && offSaid.bad && offSaid.t === "Bro Alfred is not active." && /Plan the rota/.test(entry) && south0.split(",").sort().join(",") === SP.slice().sort().join(",") &&
               /on both routes on/.test(clash.t) && clash.bad &&
               after[0] === before[1] && after[1] === before[0] &&
               /Request/.test(kept) && /Sundays? change/.test(line) &&
               row4 && row4.south === before[0] && rowN && rowN.south === southOf(NEXT) && await p.on("rota");
    check("C65", "Plan the rota: names off and on, a clash in bold red, two Sundays swapped by tapping, Save writes them; a Sunday with a request kept",
          ok && !p.errs.length, JSON.stringify({ offTag, offSaid, said, entry: entry.slice(0, 40), south0, clash, before, after, kept, line, row4, rowN, errs: p.errs }).slice(0, 1200));
  } catch (e) { stopped("C65", e); }
  await p.ctx.close();
}

/* C66 — a stop on the other route for one Sunday (v1.182.0, Asim, 22 Nov
   2026), from the stop's own line on Bookings since v1.245.0 (Asim, 27 Dec
   2026: "I should have found it in bookings"). Bus stops has no Move any
   more. After a South stop, the time worked out, or one typed with Change
   time between it and the next; Put back on the Sunday page undoes it. */
if (want("C66")) {
  const w66 = await world();
  const p = await page(w66.env, { name: "Bro Arthur" });
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => { location.hash = "stops"; });
    await p.wait(600);
    const onStops = await p.pg.$$eval('#stopsBody [data-do="stopmove"]', (l) => l.length);
    await p.pg.evaluate((k) => { location.hash = "bookings/" + k; }, TODAY);
    await p.wait(1200);
    const btn = await p.text('#bookingsBody [data-do="stopmove"][data-id="N01"]');
    const msg = await p.text('#bookingsBody [data-do="msgstop"][data-id="N01"]');
    await p.pg.click('#bookingsBody [data-do="stopmove"][data-id="N01"]');
    await p.wait(300);
    await p.pg.selectOption("#mvAfter", "S03");
    await p.wait(1200);
    const calc = await p.text("#mvCalc");
    await p.pg.click("#mvOwn");
    await p.wait(100);
    const range = await p.text("#mvRange");
    await p.pg.fill("#mvTime", "10:40");
    await p.pg.click("#sheetGo");
    await p.wait(300);
    const refused = await p.pg.$eval("#sheetSay", (e) => ({ t: e.textContent, bad: e.classList.contains("bad") }));
    await p.pg.fill("#mvTime", "10:34");
    await p.shot("C66a-move-stop");
    await p.go();
    await p.wait(900);
    const south = W.pickupsAndArrivals(await W.getStops(w66.env, TODAY)).filter((x) => x.route === "South").map((x) => x.id);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, TODAY);
    await p.wait(1200);
    const card = await p.text('#sundayBody');
    const title = await p.text('#barTitle');
    await p.shot("C66b-today");
    await p.pg.click('#sundayBody [data-do="stopback"][data-id="N01"]');
    await p.wait(300);
    await p.go();
    await p.wait(900);
    const north = W.pickupsAndArrivals(await W.getStops(w66.env, TODAY)).filter((x) => x.route === "North").map((x) => x.id);
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    /* Message is on the line of the Sunday messages go to: after Sunday
       16:00 that is the next one (fixed 28 Dec 2026, audit of PRs 278-281). */
    const msgWant = W.messageSunday() === TODAY ? "Message" : "";
    check("C66", "Bookings: Move to South on the stop's line, time worked out or typed; Today page lists it with Put back; Bus stops has no Move",
          onStops === 0 && btn === "Move to South" && msg === msgWant && /^About \d\d:\d\d\./.test(calc) && range === "From 10:32 to 10:36." &&
          refused.bad && refused.t === "Pick a time from 10:32 to 10:36." &&
          south.indexOf("N01") === south.indexOf("S03") + 1 && /Stops moved/.test(card) && /Put back/.test(card) &&
          (title === "Today" || title === "Sunday") && north.indexOf("N01") !== -1 && !wide && !p.errs.length,
          JSON.stringify({ onStops, btn, msg, calc, range, refused, south, north, title, wide, errs: p.errs }));
  } catch (e) { stopped("C66", e); }
  await p.ctx.close();
}

/* C67 — Move a stop from the Sunday card (v1.183.0): pick the stop there,
   the After list follows its other route; the move shows on the card with
   Put back. */
if (want("C67")) {
  const w67 = await world();
  const p = await page(w67.env, { name: "Bro Arthur" });
  try {
    await p.signIn(PIN);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, TODAY);
    await p.wait(700);
    await p.pg.click('#sundayBody [data-do="stopmove"][data-id=""]');
    await p.wait(300);
    const title = await p.text("#sheetTitle");
    await p.pg.selectOption("#mvStop", "S05");
    await p.wait(150);
    const goWord = await p.text("#sheetGo");
    const afterL = await p.text("#mvAfterL");
    await p.pg.selectOption("#mvAfter", "N05");
    await p.wait(100);
    await p.wait(1200);
    const calc = await p.text("#mvCalc");
    await p.shot("C67a-sunday-move");
    await p.go();
    await p.wait(1200);
    const north = W.pickupsAndArrivals(await W.getStops(w67.env, TODAY)).filter((x) => x.route === "North").map((x) => x.id);
    const card = await p.text("#sundayBody");
    await p.shot("C67b-sunday-moved");
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    check("C67", "Sunday card: Move a stop picks the stop, After follows the other route, the move shows with Put back",
          title === "Move a stop" && goWord === "Move to North" && afterL === "After, on North" && /^About \d\d:\d\d\./.test(calc) &&
          north.indexOf("S05") === north.indexOf("N05") + 1 && /Stops moved/.test(card) && /Put back/.test(card) && !wide && !p.errs.length,
          JSON.stringify({ title, goWord, afterL, calc, north, card: card.slice(-200), wide, errs: p.errs }));
  } catch (e) { stopped("C67", e); }
  await p.ctx.close();
}

/* C68 — Move a stop onto a split route (v1.187.0, Asim, 22 Nov 2026): the
   sheet asks Trip 1 or Trip 2; Trip 2 lists only Trip 2's stops and has no
   time to type; the stop goes into Trip 2. */
if (want("C68")) {
  const w68 = await world();
  await W.splitPatch(w68.env, TODAY, "North", () => ({ at: Date.now(), seats: 16, booked: 20, reg: "YS70 PWE",
    t1: ["N01", "N02", "N03", "N04"], t2: ["N05", "N06", "N07", "N08"], b1: 14, b2: 6, stopped: null, moves: [],
    told: 0, reminded: 0, frozen: 0, times: { N05: "11:12", N06: "11:16", N07: "11:19", N08: "11:22" },
    dep: "11:05", arr: "11:30", legs: {}, legsAt: Date.now() }));
  const p = await page(w68.env, { name: "Bro Arthur" });
  try {
    await p.signIn(PIN);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, TODAY);
    await p.wait(700);
    await p.pg.click('#sundayBody [data-do="stopmove"][data-id=""]');
    await p.wait(300);
    await p.pg.selectOption("#mvStop", "S02");
    await p.wait(150);
    const trips = await p.pg.$eval("#mvTripF", (e) => ({ hidden: e.hidden, opts: [...e.querySelectorAll("option")].map((o) => o.textContent) }));
    await p.pg.selectOption("#mvTrip", "2");
    await p.wait(150);
    const after = await p.pg.$$eval("#mvAfter option", (l) => l.map((o) => o.value || o.textContent));
    const timeHidden = await p.pg.$eval("#mvTimeF", (e) => e.hidden);
    await p.pg.selectOption("#mvAfter", "N06");
    await p.shot("C68a-move-to-trip-2");
    await p.go();
    await p.wait(1200);
    const rec = (await W.splitDay(w68.env, TODAY)).North;
    const card = await p.text("#sundayBody");
    const wide = await p.pg.evaluate(() => document.documentElement.scrollWidth > 392);
    check("C68", "Move a stop onto a split route: Trip 1 or Trip 2; Trip 2 lists its own stops, no time; the stop joins Trip 2",
          !trips.hidden && trips.opts.join(",") === "Trip 1,Trip 2" && after.join(",") === "First on Trip 2,N05,N06,N07,N08" && timeHidden &&
          rec.t2.join(",") === "N05,N06,S02,N07,N08" && /North, Trip 2/.test(card) && !wide && !p.errs.length,
          JSON.stringify({ trips, after, timeHidden, t2: rec.t2, card: card.slice(-300), wide, errs: p.errs }));
  } catch (e) { stopped("C68", e); }
  await p.ctx.close();
}

/* C69 — a new version takes over without signing out (v1.209.0, Asim, 11 Dec
   2026): not while a pop-up is open and in use; out of view it reloads, still
   signed in, on the same screen, and the carried PIN is gone from the tab. */
if (want("C69")) {
  const w69 = await world();
  const p = await page(w69.env, { name: "Bro Arthur", ctl: true });
  try {
    await p.signIn(PIN);
    await p.pg.evaluate((k) => { location.hash = "sunday/" + k; }, TODAY);
    await p.wait(700);
    await p.pg.evaluate(() => { window.__before = 1; });
    await p.pg.click('#sundayBody [data-do="stopmove"][data-id=""]');
    await p.wait(300);
    await p.pg.evaluate(() => navigator.serviceWorker.dispatchEvent(new Event("controllerchange")));
    await p.wait(5600);
    const stayed = await p.pg.evaluate(() => window.__before === 1);
    await p.pg.click("#sheetNot");
    await p.wait(200);
    const nav = p.pg.waitForNavigation({ timeout: 8000 }).catch(() => null);
    await p.pg.evaluate(() => { Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
                                document.dispatchEvent(new Event("visibilitychange")); });
    const went = !!(await nav);
    await p.wait(1500);
    const state = await p.pg.evaluate(() => ({ hash: location.hash, before: window.__before === 1,
      left: sessionStorage.getItem("coord.reload.v1"), title: document.getElementById("barTitle").textContent }));
    const onSunday = await p.on("sunday"), onSign = await p.on("sign");
    await p.shot("C69-after-update");
    check("C69", "a new version waits while a pop-up is open; out of view it reloads, signed in, on the same Sunday screen",
          stayed && went && !state.before && state.hash === "#sunday/" + TODAY && onSunday && !onSign && state.left === null && !p.errs.length,
          JSON.stringify({ stayed, went, state, onSunday, onSign, errs: p.errs }));
  } catch (e) { stopped("C69", e); }
  await p.ctx.close();
}

/* C70 — a tap on an alert opens its screen (v1.235.0, Asim, 20 Dec 2026):
   signed out it opens after the PIN, Back goes to the first screen; already
   open, the worker's message moves it; a plain #requests still opens home;
   the Alerts list row opens its screen too. */
if (want("C70")) {
  await W.handleCoordAlert(env, { alert: { id: "c70", kind: "overbooked", title: "North is over by 2", body: "Sun." } });
  const p = await page(env, { hash: "#open:requests" });
  try {
    const gone = await p.pg.evaluate(() => location.hash);
    await p.signIn(PIN);
    const onReq = await p.on("requests");
    const backT = await p.text("#barBackT");
    await p.shot("C70a-opened-on-requests");
    await p.pg.click("#barBack");
    await p.wait(400);
    const thenHome = await p.on("home");
    await p.pg.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { go: "open:defects" } })));
    await p.wait(500);
    const onDef = await p.on("defects");
    await p.pg.evaluate(() => { location.hash = "alerts"; });
    await p.wait(1800);
    await p.shot("C70b-alerts-row");
    const row = await p.pg.$eval('#alertsBody li[data-go="bookings"]', (el) => el.textContent).catch(() => "");
    if (row) await p.pg.click('#alertsBody li[data-go="bookings"]');
    await p.wait(600);
    const onBook = await p.on("bookings");
    check("C70", "an alert opens its screen: after the PIN with Back home, or at once when open; Alerts rows open theirs",
          !/open/.test(gone) && onReq && backT === "Home" && thenHome && onDef && /North is over/.test(row) && onBook && !p.errs.length,
          JSON.stringify({ gone, onReq, backT, thenHome, onDef, row, onBook, errs: p.errs }));
  } catch (e) { stopped("C70", e); }
  await p.ctx.close();
  const q = await page(env, { hash: "#requests" });
  try {
    await q.signIn(PIN);
    check("C70b", "a plain screen in the address still opens on the first screen after the PIN",
          await q.on("home"), "not home");
  } catch (e) { stopped("C70b", e); }
  await q.ctx.close();
}

/* C71 — Special event (v1.249.0, Asim, 27 Dec 2026): made from the first
   screen with a date, Church time, open now and close; a stop for that night
   added; its card says so. */
if (want("C71")) {
  const w71 = await world();
  const p = await page(w71.env);
  try {
    await p.signIn(PIN);
    const onMenu = await p.text('#homeBody [data-go="special"]');
    await p.tap('#homeBody [data-go="special"]');
    await p.tap('#specialBody [data-do="spnew"]');
    const day = W.keyAddWeeks(TODAY, 1).slice(0, 8) + String(Number(W.keyAddWeeks(TODAY, 1).slice(8)) - 2).padStart(2, "0");
    await p.pg.fill("#spName", "Vigil");
    await p.pg.fill("#spDate", day);
    await p.pg.fill("#spChurch", "21:55");
    await p.pg.fill("#spCloseDate", day);
    await p.pg.fill("#spClose", "18:00");
    await p.shot("C71a-new-special");
    await p.go();
    await p.wait(600);
    /* From v1.256.0 the list holds each one's card, and the card opens its own page. */
    await p.pg.click('#specialBody .sun:has-text("Vigil")');
    await p.wait(500);
    const vig = () => p.text("#specialBody");
    const card = await vig();
    await p.pg.click('#specialBody [data-do="spstop"]');
    await p.wait(300);
    await p.pg.fill("#ssName", "Tesco Old Swan");
    await p.go();
    await p.wait(600);
    const card2 = await vig();
    await p.shot("C71-special-card");
    check("C71", "Special event: made with date, Church time and close; a stop for that night shows on its card",
          /Special event/.test(onMenu) && /At Church 21:55/.test(card) && /Bookings close/.test(card) &&
          /Tesco Old Swan/.test(card2) && !p.errs.length, JSON.stringify({ onMenu, card, card2, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C71", e); }
  await p.ctx.close();
}

/* C71b — A special's route over its seats (v1.286.0, audit PR 1-318, Asim
   30 Dec 2026): the first screen has the same red "over by" line a Sunday
   gets, and it opens the event's page. */
if (want("C71b")) {
  const w = await world();
  const p = await page(w.env);
  try {
    await p.signIn(PIN);
    await p.tap('#homeBody [data-go="special"]');
    await p.tap('#specialBody [data-do="spnew"]');
    const day = W.keyAddWeeks(TODAY, 1).slice(0, 8) + String(Number(W.keyAddWeeks(TODAY, 1).slice(8)) - 2).padStart(2, "0");
    await p.pg.fill("#spName", "Vigil");
    await p.pg.fill("#spDate", day);
    await p.pg.fill("#spChurch", "21:55");
    await p.pg.fill("#spCloseDate", day);
    await p.pg.fill("#spClose", "18:00");
    await p.go();
    await p.wait(600);
    const north = REAL.stops.filter((x) => x.active && x.route === "North" && x.kind !== "arrival")[0];
    for (let i = 0; i < 10; i++) {
      await w.db.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(day, "North", north.id, north.stop, 2, "dev-c71b-" + i, "pidc71b" + i, "", "Booked", Date.now()).run();
    }
    await p.pg.reload({ waitUntil: "domcontentloaded" });
    await p.wait(400);
    await p.signIn(PIN);
    await p.wait(800);
    if (await p.sheetUp()) { await p.pg.click("#sheetNot"); await p.wait(300); }
    const home = await p.text("#homeBody");
    const line = await p.pg.$$eval("#homeBody [data-go^='special/']", (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()).filter((t) => /over by/.test(t)));
    await p.shot("C71b-special-over-seats");
    check("C71b", "A special's route over its seats: red 'North is over by' line on the first screen, opening its page",
          line.length === 1 && /North is over by \d+ on /.test(line[0]) && !p.errs.length,
          JSON.stringify({ line, home: home.slice(0, 600), errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C71b", e); }
  await p.ctx.close();
}

/* C72 — The first screen's cards stacked like Apple Wallet (v1.255.0, Asim,
   27 Dec 2026): a special event's card with the Sunday's, the earliest in
   front, the other's edge under it; a tap brings it forward. */
if (want("C72")) {
  const w72 = await world();
  const p = await page(w72.env);
  try {
    await p.signIn(PIN);
    const front = () => p.pg.$eval("#homeBody .stack > .sun", (e) => e.textContent).catch(() => "");
    const peeks = () => p.pg.$$eval("#homeBody .stack .peek", (l) => l.map((e) => e.textContent)).catch(() => []);
    const f1 = await front(), k1 = await peeks();
    await p.shot("C72a-stack");
    await p.pg.click("#homeBody .stack .peek");
    await p.wait(300);
    const f2 = await front(), k2 = await peeks();
    await p.shot("C72b-stack-swapped");
    const spFront = /Crossover/.test(f1);
    check("C72", "first screen: the Crossover's card stacked with the Sunday's, one in front, a tap on the other's edge brings it forward",
          f1 && k1.length === 1 && f2 && k2.length === 1 && /Crossover/.test(f2) !== spFront &&
          /No driver yet/.test(spFront ? f1 : f2) && !p.errs.length,
          JSON.stringify({ f1, k1, f2, k2, errs: p.errs }).slice(0, 900));
  } catch (e) { stopped("C72", e); }
  await p.ctx.close();
}

/* C73 — One day, one page (v1.256.0, Asim, 27 Dec 2026): the Sunday card
   and the Crossover card open pages laid out alike: the day, a wide
   Bookings at the top, North and South blocks, the day's own controls under. */
if (want("C73")) {
  const w73 = await world();
  const p = await page(w73.env);
  try {
    await p.signIn(PIN);
    const look = async () => p.pg.evaluate(() => {
      const s = document.querySelector(".screen.is-on"), body = s && s.querySelector("[id$=Body]");
      const firstBtn = body && body.querySelector("button");
      return { screen: s && s.id, title: document.querySelector("#barTitle").textContent,
               h1: (body.querySelector("h1") || {}).textContent || "",
               top: firstBtn ? firstBtn.textContent + "|" + (firstBtn.getAttribute("data-go") || "") : "",
               routes: Array.prototype.map.call(body.querySelectorAll(".route-card h3"), (h) => h.textContent),
               text: body.textContent };
    });
    const card = (sp) => p.pg.click(sp ? "#homeBody .stack .sun, #homeBody .stack .peek" : "#homeBody .sun");
    /* The Crossover is in front; its card opens its page. */
    await p.pg.click('#homeBody .stack > .sun');
    await p.wait(600);
    const a = await look();
    await p.shot("C73a-crossover-page");
    /* Home, whichever card was in front: the Sunday's page goes Back to Rota
       when the Sunday is not today. */
    if (await p.pg.$eval("#barHome", (e) => !e.hidden)) { await p.pg.click("#barHome"); await p.wait(450); }
    else await back(p);
    await p.pg.click("#homeBody .stack .peek");
    await p.wait(300);
    await p.pg.click('#homeBody .stack > .sun');
    await p.wait(600);
    const b = await look();
    await p.shot("C73b-sunday-page");
    const sunFirst = /Crossover/.test(a.title);
    const sp = sunFirst ? a : b, su = sunFirst ? b : a;
    check("C73", "Sunday and Crossover cards open alike: the day, a wide Bookings at the top, North and South, the day's own controls under",
          sp.screen === "s-special" && sp.title === "Crossover" && /^Bookings\|bookings\//.test(sp.top) &&
          sp.routes.join() === "North,South" && /Add a stop/.test(sp.text) && /Take off/.test(sp.text) &&
          su.screen === "s-sunday" && (su.title === "Sunday" || su.title === "Today") && /^Bookings\|bookings\//.test(su.top) &&
          /^North/.test(su.routes[0] || "") && /Both running/.test(su.text) &&
          su.text.indexOf("Both running") > su.text.indexOf("South") && !p.errs.length,
          JSON.stringify({ a: Object.assign({}, a, { text: a.text.slice(0, 300) }), b: Object.assign({}, b, { text: b.text.slice(0, 300) }), errs: p.errs }).slice(0, 1400));
  } catch (e) { stopped("C73", e); }
  await p.ctx.close();
}

/* C74 — Choose on a special event's Driver line (v1.263.0, Asim, 28 Dec
   2026: "no button to assign a driver"): a list of drivers, Save, the name
   shows on the line and the rest of the special is unchanged. */
if (want("C74")) {
  const w74 = await world();
  const p = await page(w74.env);
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => { location.hash = "#special/" + (window.D && D.specials && D.specials[0] ? D.specials[0].id : "sp1"); });
    await p.wait(800);
    const btn = await p.pg.$('[data-do="spdriver"][data-route="North"]');
    const word = btn ? await btn.textContent() : "";
    if (btn) await btn.click();
    await p.wait(400);
    const opts = await p.pg.$$eval("#spOne option", (l) => l.map((o) => o.value)).catch(() => []);
    const pick = opts.filter(Boolean)[0] || "";
    if (pick) await p.pg.selectOption("#spOne", pick);
    await p.shot("C74a-north-driver");
    await p.pg.evaluate(() => { const b = document.querySelector("#sheetGo, .sheet .btn-main"); if (b) b.click(); });
    await p.wait(1500);
    const line = await p.pg.evaluate(() => {
      const c = Array.prototype.filter.call(document.querySelectorAll("#specialBody .route-card"), (x) => /^North/.test(x.querySelector("h3").textContent))[0];
      return c ? c.textContent : "";
    });
    await p.shot("C74b-named");
    check("C74", "a special event's Driver line has Choose; picking a driver and Save shows the name",
          word === "Choose" && !!pick && line.indexOf(pick) !== -1 && /Change/.test(line) && !p.errs.length,
          JSON.stringify({ word, pick, line: line.slice(0, 200), errs: p.errs }));
  } catch (e) { stopped("C74", e); }
  await p.ctx.close();
}

/* C75 — Change on a special event's Bus line (v1.264.0, Asim, 28 Dec
   2026): the list of buses, the other route's marked "swap them"; choosing it
   swaps the two on the page. */
if (want("C75")) {
  const w75 = await world();
  const p = await page(w75.env);
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => { location.hash = "#special/" + (window.D && D.specials && D.specials[0] ? D.specials[0].id : "sp1"); });
    await p.wait(800);
    const regs = async () => p.pg.$$eval('[data-do="spbus"]', (l) => l.map((b) => b.getAttribute("data-route") + "=" + b.getAttribute("data-reg")));
    const was = await regs();
    await p.pg.click('[data-do="spbus"][data-route="North"]');
    await p.wait(400);
    const hints = await p.pg.$$eval("#sheetBody [data-pick] small", (l) => l.map((x) => x.textContent));
    const swapBtn = await p.pg.$('#sheetBody [data-pick]:not([disabled]):not([data-pick="-"])');
    const pick = swapBtn ? await swapBtn.getAttribute("data-pick") : "";
    if (swapBtn) await swapBtn.click();
    await p.shot("C75a-north-bus");
    await p.pg.evaluate(() => { const b = document.querySelector("#sheetGo"); if (b) b.click(); });
    await p.wait(1500);
    const now = await regs();
    await p.shot("C75b-swapped");
    check("C75", "a special event's Bus line has Change; the other route's bus says swap them; choosing it swaps the two",
          was.length === 2 && hints.some((h) => /swap them/.test(h)) && !!pick && now[0] === "North=" + pick &&
          now[1] === "South=" + was[0].split("=")[1] && !p.errs.length,
          JSON.stringify({ was, hints, pick, now, errs: p.errs }));
  } catch (e) { stopped("C75", e); }
  await p.ctx.close();
}

/* C76 — a due row on a bus's page opens Record something with it chosen, and
   No permit needed goes to the live server (v1.300.0 · v1.301.0, Asim 1 Jan
   2027: "none of the top 5 rows are tappable"). */
if (want("C76")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
    await p.wait(400);
    await p.pg.click('#busBody .due-tap[data-w="Parking permit"]');
    await p.wait(300);
    const on = await p.pg.$$eval("#vlWhat button.on", (l) => l.map((b) => b.getAttribute("data-w")));
    await p.pg.check("#vlNone");
    await p.wait(150);
    const dateHidden = await p.pg.$eval("#vlGiven_permit", (x) => x.hidden);
    const preview = await p.text("#vlNext");
    await p.shot("C76-no-permit");
    await p.go();
    await p.settle();
    await p.wait(400);
    const acts = db._rows("SELECT body FROM coord_actions WHERE kind='vlog'");
    const body = acts.length ? JSON.parse(acts[acts.length - 1].body) : {};
    check("C76", "tapping Parking permit opens Record something with it chosen; No permit needed is sent",
          on.length === 1 && on[0] === "Parking permit" && dateHidden && /No permit needed/.test(preview) &&
          body.what === "Parking permit" && body.none === true && !p.errs.length,
          JSON.stringify({ on, dateHidden, preview, body: JSON.stringify(body).slice(0, 200), errs: p.errs }));
  } catch (e) { stopped("C76", e); }
  await p.ctx.close();
}

/* C77 - the Fuel row on a bus's page opens Record something with Fuel
   chosen; Correct it on the No permit needed entry keeps it so: the
   tick is ticked and the correction sends none, no date (v1.302.0 ·
   w2.230.0, audit PRs 336-338). */
if (want("C77")) {
  const p = await page(env);
  try {
    await p.signIn(PIN);
    await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
    await p.wait(400);
    await p.pg.click('#busBody .due-tap[data-do="fuelbuy"]');
    await p.wait(300);
    const on = await p.pg.$$eval("#vlWhat button.on", (l) => l.map((b) => b.getAttribute("data-w")));
    await p.pg.evaluate(() => { if (typeof closeSheet === "function") closeSheet(); });
    await p.wait(200);
    await p.pg.evaluate(() => { location.hash = "bus/YS70%20PWE"; });
    await p.wait(400);
    await p.pg.evaluate(() => { location.hash = "bus/NH56%20FWP"; });
    await p.wait(400);
    await p.pg.click('#busBody [data-do="vfix"][data-id="S-NH56FWP-permit"]');
    await p.wait(300);
    const ticked = await p.pg.isChecked("#vfNone");
    const dateHidden = await p.pg.$eval("#vfGiven", (x) => x.hidden);
    const preview = await p.text("#vfNext");
    await p.pg.fill("#vfWhy", "Day typed wrong");
    await p.shot("C77-correct-no-permit");
    await p.go();
    await p.settle();
    await p.wait(400);
    const acts = db._rows("SELECT body FROM coord_actions WHERE kind='vfix'");
    const body = acts.length ? JSON.parse(acts[acts.length - 1].body) : {};
    check("C77", "the Fuel row opens Record something with Fuel; Correct it on No permit needed keeps it, no date",
          on.length === 1 && on[0] === "Fuel" && ticked === true && dateHidden === true &&
          /No permit needed/.test(preview) && body.none === true && !body.next && body.how === "No permit needed" &&
          (body.targets || []).some((t) => t.item === "permit" && t.next === "none") && !p.errs.length,
          JSON.stringify({ on, preview, ticked, dateHidden, body: JSON.stringify(body).slice(0, 300), errs: p.errs }));
  } catch (e) { stopped("C77", e); }
  await p.ctx.close();
}

await done();
cleanup(ROOT);
const bad = results.filter((r) => !r.ok);
console.log("\n  " + results.length + " checks, " + (results.length - bad.length) + " passed, " + bad.length + " failed");
process.exit(bad.length ? 1 : 0);
