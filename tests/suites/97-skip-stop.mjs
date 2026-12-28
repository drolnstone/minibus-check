/* SKIP A STOP. 29 November 2026. server w2.116.0 · sheet v1.157.0.

   Asim, after the 29 Nov North run: the people at Fountains Road phoned the
   driver to say skip them, and the app held him at that stop for the rest of
   the run. A skipped stop goes to the end of the run, before Church, and
   stays in the queue: its estimate, and Church's, come after the other
   booked stops. When it is the last one left the driver chooses Continue or
   Go to Church; Go to Church tells its people "The bus is on its way to
   Church." Coordinators see "Skipped". The clock is fixed in every check. */

import { join } from "node:path";
import vm from "node:vm";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { loadCodeGs, call } from "../lib/codegs.mjs";
import { tab, TABS } from "../lib/tabs.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-11-22";                                /* November: London is UTC */
const T = (hhmm) => KEY + "T" + hhmm + ":00Z";
const at = (hhmm) => new Date(T(hhmm)).getTime();
const PIN = "1234";

export default async function (root) {
  const s = new Suite("skip a stop");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  /* North: Scarisbrick 7, Fountains 1, Bedford 6, Pym 2, as on 29 Nov. */
  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY);
    await W.cachePut(env, "passenger_rules",
      { resendMinutes: 3, morningMessage: true, quietFrom: 21, quietTo: 8 }).run();
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await seedBookings(db, KEY, [
      { route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N04", seats: 1 },
      { route: "North", stopId: "N05", seats: 6 }, { route: "North", stopId: "N06", seats: 2 }
    ]);
    for (const id of ["N04", "N06"]) {
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made, seen, fails, last) " +
                       "VALUES (?,?,?,?,?,?,?,0,0,'')")
        .bind("https://push.test/" + id, "p", "a", "passenger", "dev-" + id, "pid-" + id, Date.now()).run();
    }
    return { db, env };
  }
  const tap = (env, events) => W.handleTrip(env, {
    trip: "t1", route: "North", driver: "Bro Adrian", reg: "YS70 PWE", sunday: KEY, phone: "p1", events });
  const lastOf = (db, id) => String((db._rows("SELECT last FROM push_subs WHERE ref=?", "dev-" + id)[0] || {}).last || "");
  const board = async (env) => J(await W.default.fetch(new Request("https://worker.test/?board=1&route=North&token=minibusapp"), env, {}));
  const pax = (env, id) => W.tripPayload(env, "dev-" + id, "", "", "pid-" + id);

  async function morning(env, db) {
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    await atTime(T("10:06"), () => tap(env, [{ event: "skip", stopId: "N04", at: at("10:06") }]));
    db.prepare("UPDATE push_subs SET last=''").run();
  }

  s.test("Skip: off the order, not where the bus has been, and its people are told once (w2.184.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    db.prepare("UPDATE push_subs SET last=''").run();
    await atTime(T("10:06"), () => tap(env, [{ event: "skip", stopId: "N04", at: at("10:06") }]));
    const st = await atTime(T("10:07"), () => W.tripState(env, KEY, "North"));
    a.ok(st.skipped.N04 && st.skipped.N04.at === at("10:06"), JSON.stringify(st.skipped));
    a.ok(!st.served.N04, "not served");
    a.eq(st.lastStopId, "N01", "the bus is still last seen at Scarisbrick");
    /* From w2.184.0 (Asim, 28 Dec 2026): told once, "The bus will come back". */
    a.has(lastOf(db, "N04"), "skip|", "told once at the skip");
  });

  s.test("its estimate, and Church's, come after the last booked stop", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    const b = await atTime(T("10:10"), () => board(env));
    a.ok(b.etas, JSON.stringify(b.etaError || ""));
    a.ok(b.etas.N04 > b.etas.N06, "Fountains after Pym: " + JSON.stringify(b.etas));
    a.ok(b.etas.N09 > b.etas.N04, "Church after Fountains");
    a.ok(b.trip.skipped && b.trip.skipped.N04, "the board carries it for the Driver App");
  });

  s.test("later taps: never \"gone past\"; told when it is next", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    await atTime(T("10:35"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:35") }]));
    a.hasnt(lastOf(db, "N04"), "past|", "not told the bus has gone past");
    const p = await atTime(T("10:36"), () => pax(env, "N04"));
    a.eq(p.mine, "eta", JSON.stringify(p));
    await atTime(T("10:40"), () => tap(env, [{ event: "pickup", stopId: "N06", at: at("10:40") }]));
    a.has(lastOf(db, "N04"), "next|" + KEY + "|N04|", "the last booked stop answered: Fountains is next");
    const w = await atTime(T("10:41"), () => W.pushWhat(env, "https://push.test/N04"));
    a.has(w.title, "Be at your stop");
  });

  s.test("Go to Church: \"The bus is on its way to Church.\" to its people", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    await atTime(T("10:35"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:35") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "pickup", stopId: "N06", at: at("10:40") }]));
    await atTime(T("10:41"), () => tap(env, [{ event: "tochurch", stopId: "N04", at: at("10:41") }]));
    a.eq(lastOf(db, "N04"), "tochurch|" + KEY + "|N04");
    /* Coordinators told once (w2.185.0, Asim, 28 Dec 2026: yes). */
    const log = ((await W.cacheGet(env, "calert_log")) || []).filter((x) => /left behind/.test(x.title));
    a.eq(log.length, 1, "one coordinator line");
    a.has(log[0] && log[0].title, "North: ");
    a.has(log[0] && log[0].title, " left behind");
    a.has(log[0] && log[0].body, " booked.");
    await atTime(T("10:41"), () => tap(env, [{ event: "tochurch", stopId: "N04", at: at("10:41") }]));
    a.eq(((await W.cacheGet(env, "calert_log")) || []).filter((x) => /left behind/.test(x.title)).length, 1, "once");
    const p = await atTime(T("10:42"), () => pax(env, "N04"));
    a.eq(p.mine, "church");
    const w = await atTime(T("10:42"), () => W.pushWhat(env, "https://push.test/N04"));
    a.eq(w.title, "The bus is on its way to Church");
    const st = await atTime(T("10:42"), () => W.tripState(env, KEY, "North"));
    a.ok(st.skipped.N04.gone, "on the record");
    a.eq(st.lastStopId, "N06");
  });

  s.test("Continue: picked up later, its own answer stands, and Pym is not told again", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    await atTime(T("10:35"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:35") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "pickup", stopId: "N06", at: at("10:40") }]));
    db.prepare("UPDATE push_subs SET last=''").run();
    await atTime(T("10:50"), () => tap(env, [{ event: "pickup", stopId: "N04", at: at("10:50") }]));
    const p = await atTime(T("10:51"), () => pax(env, "N04"));
    a.eq(p.mine, "served"); a.eq(p.servedAt, "10:50");
    a.eq(lastOf(db, "N06"), "", "a stop already answered is not woken again");
    const b = await atTime(T("10:51"), () => board(env));
    a.ok(b.etas.N09 >= at("10:51"), "Church from Fountains, not the timetable walk");
  });

  s.test("bookings and the Run record say Skipped", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    const post = (body) => W.default.fetch(new Request("https://worker.test/", {
      method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {});
    const bk = await atTime(T("10:10"), async () => J(await post({ op: "bookings", sunday: KEY })));
    const n4 = bk.routes.find((r) => r.route === "North").stops.find((x) => x.id === "N04");
    a.ok(n4 && n4.skipped && !n4.passed, JSON.stringify(n4));
    const rr = await atTime(T("10:10"), async () => J(await post({ op: "runs", sunday: KEY })));
    const st = rr.routes.find((r) => r.route === "North").runs[0].stops.find((x) => x.id === "N04");
    a.eq(st.skip.at, at("10:06")); a.eq(st.skip.church, false);
  });

  s.test("the run report: Skipped, then what followed", async (a) => {
    const D = (hhmm) => new Date(T(hhmm));
    const stopRow = (id, time, name, type) => ({ Route: "North", "Stop ID": id, Time: time, Stop: name, Active: "YES", Type: type || "Pickup" });
    const ev = (o) => Object.assign({ Sunday: KEY, Route: "North", Trip: "t1", Driver: "Bro Adrian", Reg: "AB12 CDE", Status: "Logged" }, o);
    const L = await atTime(T("16:02"), () => {
      const L = loadCodeGs(root, { tabs: {
        "Trip Events": tab("Trip Events", [
          ev({ Event: "start", Happened: D("09:52"), Offset: 0 }),
          ev({ Event: "pickup", "Stop ID": "N01", Stop: "Scarisbrick", Happened: D("10:05"), Offset: 0 }),
          ev({ Event: "skip", "Stop ID": "N04", Stop: "Fountains", Happened: D("10:06"), Offset: -26 }),
          ev({ Event: "skip", "Stop ID": "N05", Stop: "Bedford", Happened: D("10:30"), Offset: 0 }),
          ev({ Event: "pickup", "Stop ID": "N06", Stop: "Pym", Happened: D("10:40"), Offset: 0 }),
          ev({ Event: "pickup", "Stop ID": "N04", Stop: "Fountains", Happened: D("10:50"), Offset: 18 }),
          ev({ Event: "tochurch", "Stop ID": "N05", Stop: "Bedford", Happened: D("10:52"), Offset: 0 }),
          ev({ Event: "end", Happened: D("11:00"), Status: "Logged (auto)" })
        ]),
        "Bus Stops": tab("Bus Stops", [stopRow("N01", "10:05", "Scarisbrick"), stopRow("N04", "10:32", "Fountains"),
                                       stopRow("N05", "10:39", "Bedford"), stopRow("N06", "10:42", "Pym"),
                                       stopRow("N09", "11:00", "Church", "Arrival")]),
        "Bus Bookings": tab("Bus Bookings", ["N01", "N04", "N05", "N06"].map((id) =>
          ({ Sunday: KEY, Route: "North", "Stop ID": id, Stop: id, Seats: 1, Status: "Booked" }))),
        "Checks": [TABS["Checks"].concat(["Parked mileage", "Parked at", "Parked fuel"])],
        "Drivers": tab("Drivers", [])
      }, props: { COORDINATOR_EMAIL: "coord@b.c" } });
      call(L, "runReport");
      return L;
    });
    a.eq(L.gas.mail.length, 1);
    const body = L.gas.mail[0].body;
    a.has(body, "Fountains: Skipped 10:06. 10:50, 18 min late. Picked up (1 booked).");
    a.has(body, "Bedford: Skipped 10:30. Went to Church (1 booked).");
    a.has(body, "Pym: 10:40, on time. Picked up (1 booked).");
  });

  /* Audit 30 Nov 2026 (w2.120.0 · v1.199.0). */
  s.test("Continue is on the record: the run's skipped stop carries it", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    await atTime(T("10:30"), () => tap(env, [{ event: "skipgo", stopId: "N04", at: at("10:30") }]));
    const st = await atTime(T("10:31"), () => W.tripState(env, KEY, "North"));
    a.eq(st.skipped.N04.cont, at("10:30"));
    a.eq(st.skipped.N04.gone, 0);
    a.ok(!st.served.N04, "Continue marked the stop");
    a.eq(st.lastStopId, "N01", "Continue moved where the bus has been");
  });

  s.test("ended at Church with a skipped stop open: its people told the bus is on its way to Church", async (a) => {
    const { db, env } = await fresh();
    await morning(env, db);
    await atTime(T("10:40"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:20") },
                                             { event: "pickup", stopId: "N06", at: at("10:30") }]));
    db.prepare("UPDATE push_subs SET last=''").run();
    await atTime(T("10:50"), () => tap(env, [{ event: "tochurch", stopId: "N04", at: at("10:50") },
                                             { event: "end", at: at("10:50"), auto: 1 }]));
    a.ok(lastOf(db, "N04").indexOf("tochurch|") === 0, lastOf(db, "N04"));
    const p = await atTime(T("10:51"), () => pax(env, "N04"));
    a.eq(p.mine, "church");
    const log = (await W.cacheGet(env, "sent_log")) || [];
    a.ok(log.some((m) => m.title === "North: The bus is on its way to Church"), JSON.stringify(log.map((m) => m.title)));
  });

  const page = (await import("node:fs")).readFileSync(join(root, "index.html"), "utf8");
  const coord = (await import("node:fs")).readFileSync(join(root, "coord", "index.html"), "utf8");
  s.test("the pages: Church end sends Go to Church for a skipped stop; Continue is sent; coordinator boxes not redrawn", (a) => {
    const end = page.slice(page.indexOf("function tripAutoEnd(){"), page.indexOf("function tripAutoEnd(){") + 1400);
    a.ok(end.indexOf('tripQueue({ event:"tochurch", stopId:id, at:goneAt });') !== -1);
    a.ok(end.indexOf('tochurch') < end.indexOf('event:"end"'), "Go to Church after the end");
    a.ok(page.includes('tripQueue({ event:"skipgo", stopId:s.id, at:at });'));
    a.ok(coord.includes('if(ae && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName) && ae.id !== "signPin") return;'));
  });

  /* v1.221.0 (Asim, 19 Dec 2026): Halsbury Road and Hannan Road are 155 m
     apart, closer than the 150 m "stopped at its pin" allows for GPS drift.
     A Skip pressed on Hannan while still standing at Halsbury must not bring
     Hannan's pop-up straight back; stopping at Hannan still does. Live pins. */
  s.test("the pages: a skipped stop comes back only once clear of the stop last marked", (a) => {
    const grab = (name) => {
      const i = page.indexOf("function " + name + "(");
      let depth = 0;
      for (let k = page.indexOf("{", i); k < page.length; k++) {
        if (page[k] === "{") depth++;
        else if (page[k] === "}") { depth--; if (!depth) return page.slice(i, k + 1); }
      }
      return "";
    };
    let now = 1e12;
    const HALS = { id: "S03", route: "South", lat: 53.414732, lng: -2.946951 };
    const HANN = { id: "S04", route: "South", lat: 53.414313, lng: -2.949187 };
    const ctx = vm.createContext({
      Number, Math, isFinite, Object,
      Date: { now: () => now },
      PICK_NEAR_M: 150, PICK_CLEAR_M: 150, TRIP_MOVING_MS: 2.2,
      tripMoving: () => false, skipNear: { id: "", since: 0 },
      rotaStops: [HALS, HANN],
      trip: { started: 1, ended: 0, route: "South", served: { S03: { at: 5 } }, skipped: { S04: { at: 6 } } },
      pickFix: null,
      geoTo: (lat, lng, b) => {
        const r = Math.PI / 180, dLat = (b.lat - lat) * r, dLng = (b.lng - lng) * r;
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
        return 2 * 6371000 * Math.asin(Math.sqrt(h));
      }
    });
    vm.runInContext(["pickAtPin", "pickCleared", "skipHereStop"].map(grab).join("\n"), ctx);
    const stopAt = (lat, lng) => {
      ctx.skipNear = { id: "", since: 0 };
      ctx.pickFix = { lat, lng, acc: 10, speed: 0, at: now };
      ctx.skipHereStop(); now += 3500; ctx.pickFix.at = now;
      return ctx.skipHereStop();
    };
    /* Standing at Halsbury, the fix drifted 10 m towards Hannan: 145 m off its pin. */
    const drift = 10 / 155;
    const r1 = stopAt(HALS.lat + (HANN.lat - HALS.lat) * drift, HALS.lng + (HANN.lng - HALS.lng) * drift);
    a.eq(r1, null, "still at Halsbury: Hannan stays skipped");
    const r2 = stopAt(HANN.lat, HANN.lng);
    a.ok(r2 && r2.id === "S04", "stopped at Hannan: it comes back");
  });

  /* Asim, 28 Dec 2026 (w2.187.0): "please skip me", from Church Bus. */
  s.test("Skip my stop from Church Bus: the stop goes to the end, its people told, the driver told; refused once passed", async (a) => {
    const { db, env } = await fresh();
    const me = (id) => W.handleSkipMe(env, { ref: "dev-" + id, pid: "pid-" + id });
    const before = await atTime(T("09:40"), () => me("N04"));
    a.ok(!before.ok && /not on its way/.test(before.error), JSON.stringify(before));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    db.prepare("UPDATE push_subs SET last=''").run();
    const r = await atTime(T("10:06"), () => me("N04"));
    a.ok(r.ok, JSON.stringify(r));
    const st = await atTime(T("10:07"), () => W.tripState(env, KEY, "North"));
    a.ok(st.skipped.N04 && !st.served.N04, JSON.stringify(st.skipped));
    a.has(lastOf(db, "N04"), "skip|", "its people told");
    const p = await atTime(T("10:07"), () => pax(env, "N04"));
    a.ok(p.skipped, "the page knows");
    const again = await atTime(T("10:08"), () => me("N04"));
    a.ok(again.ok && again.already, JSON.stringify(again));
    await atTime(T("10:20"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:20") }]));
    await atTime(T("10:30"), () => tap(env, [{ event: "pickup", stopId: "N06", at: at("10:30") }]));
    const late = await atTime(T("10:31"), () => me("N06"));
    a.ok(!late.ok && /Too late/.test(late.error), JSON.stringify(late));
    const none = await atTime(T("10:31"), () => W.handleSkipMe(env, { ref: "nobody", pid: "" }));
    a.ok(!none.ok, JSON.stringify(none));
  });

  return s;
}
