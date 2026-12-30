/* AUDIT OF PR 1 TO 318. 30 December 2026. server w2.214.0, pages v1.286.0.
   Asim: "Do all". A special has no second trip: a route booked past its
   bus's seats tells every coordinator once, and the Coordinator App's first
   screen has its seats for the red "over by" line. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SUN = "2027-01-03";
const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PR 1-318: a special's route over its seats");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  const overs = (list) => (list || []).filter((x) => / booked, \d+ seats$/.test(String(x.title || "")));

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    let sp = null;
    await atTime("2026-12-28T18:00:00Z", async () => {
      await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
      await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
      /* The Buses tab's pairing, as live: December is odd-month's swap. */
      await W.cachePut(env, "bus_extra", { "YS70 PWE": { dates: {}, oddRoute: "North" }, "NH56 FWP": { dates: {}, oddRoute: "South" } }).run();
      await W.loadSpecials(env);
      sp = (await coord(env, { op: "load" })).specials[0];
    });
    return { db, env, sp };
  }
  async function book(env, i, stopId, seats) {
    return post(env, { action: "booking", booking: { ref: "q131-" + i, phone: "07700 9003" + String(10 + i), date: SP, stopId, seats } });
  }

  s.test("Over its seats: coordinators told once, opening the event's page", async (a) => {
    const { env, sp } = await fresh();
    a.ok(sp && sp.date === SP, "the Crossover is there");
    let seats = 0;
    await atTime("2026-12-29T12:00:00Z", async () => {
      const load = await coord(env, { op: "load" });
      const s0 = (load.specialSeats || {})[sp.id] || {};
      a.ok(s0.South && s0.South.seats > 0, "first screen has the special's South seats ");
      seats = s0.South.seats;
      for (let i = 0; i < seats; i++) await book(env, i, "S03", 1);
      await tick(env);
      a.eq(overs((await coord(env, { op: "alerts" })).alerts.list).length, 0, "full is not over: nothing");
      await book(env, 50, "S04", 1);
    });
    await atTime("2026-12-29T12:01:00Z", async () => {
      await tick(env);
      const got = overs((await coord(env, { op: "alerts" })).alerts.list);
      a.eq(got.length, 1, "one alert");
      a.eq(got[0].title, "South: " + (seats + 1) + " booked, " + seats + " seats", "its words");
      a.ok(/Crossover, Thu 31 Dec\./.test(got[0].body), "event and day: " + got[0].body);
      a.eq(got[0].go, "special/" + sp.id, "opens the event's page");
      const load = await coord(env, { op: "load" });
      a.eq(load.specialSeats[sp.id].South.booked, seats + 1, "first screen sees it over");
    });
    await atTime("2026-12-29T12:02:00Z", async () => {
      await book(env, 51, "S04", 1);
      await tick(env);
      a.eq(overs((await coord(env, { op: "alerts" })).alerts.list).length, 1, "still one: told once");
    });
  });

  s.test("A journey and the coming Sunday are left alone", async (a) => {
    const { env, sp } = await fresh();
    await atTime("2026-12-29T12:00:00Z", async () => {
      const load = await coord(env, { op: "load" });
      a.ok(!(load.specialSeats || {})[SUN], "a Sunday is not a special");
      a.ok(Object.keys(load.specialSeats || {}).every((id) => id === sp.id), "only the special");
    });
  });

  s.test("First-screen seats kept 30 s while bookings stand still (w2.216.0, audit of PRs 319-320)", async (a) => {
    const { env, sp } = await fresh();
    await atTime("2026-12-29T12:00:00Z", async () => {
      const L0 = (await coord(env, { op: "load" })).specialSeats[sp.id];
      await env.DB.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, status, received) VALUES (?,?,?,?,?,?,1)")
        .bind(SP, "South", "S03", "x", 3, "Booked").run();
      const L1 = (await coord(env, { op: "load" })).specialSeats[sp.id];
      a.eq(L1.South.booked, L0.South.booked + 3, "a seat put in by any road shows at once");
      await book(env, 70, "S04", 1);
      const L2 = (await coord(env, { op: "load" })).specialSeats[sp.id];
      a.eq(L2.South.booked, L0.South.booked + 4, "a booking shows at once");
    });
    await atTime("2026-12-29T12:00:31Z", async () => {
      await env.DB.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, status, received) VALUES (?,?,?,?,?,?,1)")
        .bind(SP, "South", "S03", "x", 1, "Booked").run();
      const L3 = (await coord(env, { op: "load" })).specialSeats[sp.id];
      a.eq(L3.South.booked, 5, "after 30 s it is read again");
    });
  });

  s.test("Edit Drop-off on a booking never asked says No drop-off (w2.216.0)", async (a) => {
    const { env, db } = await fresh();
    let k = 0;
    const act = async (x) => coord(env, { op: "act", act: Object.assign({ id: "audit-131-act-" + (++k) }, x) });
    await atTime("2026-12-29T12:00:00Z", async () => {
      await book(env, 80, "N03", 1);
      const row = await db.prepare("SELECT id FROM bookings ORDER BY id DESC").first();
      await W.cachePut(env, "sphome|" + SP, {}).run();
      const e = await act({ kind: "booking", op: "edit", bookingId: row.id, stopId: "N03", seats: 1, home: false });
      a.ok(e.ok && /No drop-off for 1 seat/.test(e.action.words), JSON.stringify(e).slice(0, 300));
      const e2 = await act({ kind: "booking", op: "edit", bookingId: row.id, stopId: "N03", seats: 1, home: true });
      a.ok(e2.ok && /Drop-off added/.test(e2.action.words), e2.action && e2.action.words);
      const e3 = await act({ kind: "booking", op: "edit", bookingId: row.id, stopId: "N03", seats: 1, home: false });
      a.ok(e3.ok && /Drop-off taken off/.test(e3.action.words), e3.action && e3.action.words);
    });
  });

  s.test("Call ahead on an event before its night: its named driver, its own bookings, Drop-off (w2.216.0)", async (a) => {
    const { env, db, sp } = await fresh();
    await atTime("2026-12-30T14:00:00Z", async () => {
      await post(env, { action: "booking", booking: { ref: "q131-ca1", phone: "07700 900501", date: SP, stopId: "N03", seats: 2, home: true } });
      await post(env, { action: "booking", booking: { ref: "q131-ca2", phone: "07700 900502", date: SUN, stopId: "N03", seats: 1 } });
      const live = W.specialList().find((x) => x.key === SP);
      live.north = "Bro Moses";
      const named = String(live.north || "");
      a.ok(named, "the Crossover names a North driver: " + named);
      const pinOf = async (n) => { const r = await db.prepare("SELECT name FROM drivers WHERE lower(name)=lower(?)").bind(n).first(); return r; };
      if (!(await pinOf(named))) await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES (?,?,?,5,1)").bind(named, "Driver", "North").run();
      const r = await post(env, { action: "stoppeople", who: { driver: named, pin: "", route: "North", date: SP } });
      a.ok(r.ok, JSON.stringify(r));
      const p = (r.people || {}).N03 || [];
      a.eq(p.length, 1, "only the event's booking, not Sunday's");
      a.eq(p[0] && p[0].home, true, "Drop-off carried");
      const other = await post(env, { action: "stoppeople", who: { driver: "Bro Tunde", pin: "", route: "North", date: SP } });
      a.eq(other.ok, false, "a driver not named on it is refused");
    });
  });

  return s;
}
