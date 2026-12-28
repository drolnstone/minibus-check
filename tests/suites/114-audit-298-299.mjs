/* AUDIT OF PRs 298-299. 28 December 2026. pages v1.274.0 · server w2.194.0.

   Asim: "Remember your bus immediately after service" at the end of every
   service (Sunday 13:00; a special at its end, those going home only);
   Record Bus used at the end and 30 minutes after; a journey's empty Bus 2
   is left alone; "at Church" once. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2026-12-27T13:00:00Z";
const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit of PRs 298-299: remember your bus, Bus used twice, empty Bus 2");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh(sun) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, sun || "2026-12-27");
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a298-" + (++n) }, a) });
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  async function passenger(env, db, ref, phone, ep) {
    const pid = await W.passengerId(env, W.normalisePhone(phone));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)").bind(ep, ref, pid, Date.now()).run();
  }
  const lastOf = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;

  s.test("Crossover with Service ends blank: at 00:00 drop-off passengers are told, the rest are not", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      const sp = (await coord(env, { op: "load" })).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses" });
      await W.cachePut(env, "coord_shelf", { builtAt: Date.now() - 60000, readAt: Date.now() - 60000, requests: [], defects: [],
        vehicles: { log: {}, jobs: {} } }).run();
      a.ok((await book(env, "dev1", "07700 900111", { date: SP, stopId: "N03", seats: 2, home: true })).ok);
      a.ok((await book(env, "dev2", "07700 900112", { date: SP, stopId: "N03", seats: 1, home: false })).ok);
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      await passenger(env, db, "dev2", "07700 900112", "https://push.example/p2");
    });
    await atTime("2026-12-31T20:30:00Z", async () => {
      const key = await W.keyFor(env, "Bro Moses");
      const r = await post(env, { action: "trip", key, trip: { trip: "x-t1", route: "North", driver: "Bro Moses", reg: "YS70 PWE",
        sunday: SP, events: [{ event: "start", at: Date.now() }] } });
      a.ok(r.ok, JSON.stringify(r));
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2026-12-31T23:59:00Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "not before 00:00 " + lastOf(db, "https://push.example/p1"));
    await atTime("2027-01-01T00:00:30Z", async () => {
      await W.wakeAfterService(env);
      a.eq(lastOf(db, "https://push.example/p1"), "after|" + SP + "|North", "drop-off passenger told");
      a.eq(lastOf(db, "https://push.example/p2"), "", "no drop-off: not told");
      const w = await W.pushWhat(env, "https://push.example/p1");
      a.eq(w.title, "Remember your bus immediately after service");
      a.eq(w.body, "The North bus home.");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-01T00:05:00Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "once only");
  });

  s.test("a Sunday: everyone booked on a bus that went out is told at 13:00; a route that did not go is not", async (a) => {
    const SUN = "2027-01-03";
    let env, db;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ db, env } = await fresh(SUN));
      await W.loadSpecials(env);
      a.ok((await book(env, "dev1", "07700 900111", { date: SUN, stopId: "N03", seats: 1 })).ok);
      a.ok((await book(env, "dev3", "07700 900113", { date: SUN, stopId: "S03", seats: 1 })).ok);
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      await passenger(env, db, "dev3", "07700 900113", "https://push.example/p3");
    });
    await atTime("2027-01-03T09:50:00Z", async () => {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',3,1,?)")
        .bind("Bro Adrian", await W.pinHashOf(env, "Bro Adrian", "4321")).run();
      const key = await W.keyFor(env, "Bro Adrian");
      const r = await post(env, { action: "trip", key, trip: { trip: "s-t1", route: "North", driver: "Bro Adrian", reg: "YS70 PWE",
        sunday: SUN, events: [{ event: "start", at: Date.now() }] } });
      a.ok(r.ok, JSON.stringify(r));
      a.ok((await W.tripState(env, SUN, "North", "latest")).started, "North went out");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-03T12:59:00Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "not before 13:00");
    await atTime("2027-01-03T13:00:30Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p1"), "after|" + SUN + "|North");
    a.eq(lastOf(db, "https://push.example/p3"), "", "South never went out");
  });

  s.test("a Sunday stop moved to the other route: told only of its own bus home (audit of PR 300)", async (a) => {
    const SUN = "2027-01-03";
    let env, db;
    await atTime("2026-12-29T10:00:00Z", async () => {
      ({ db, env } = await fresh(SUN));
      await W.loadSpecials(env);
      a.ok((await book(env, "dev3", "07700 900113", { date: SUN, stopId: "S03", seats: 1 })).ok);
      await passenger(env, db, "dev3", "07700 900113", "https://push.example/p3");
      await W.cachePut(env, "stop_moves", [{ sunday: SUN, id: "S03", to: "North", after: "", by: "Bro Asim", at: Date.now() }]).run();
    });
    await atTime("2027-01-03T09:50:00Z", async () => {
      a.eq((await W.getStops(env, SUN, { noSplit: true })).find((x) => x.id === "S03").route, "North", "moved for the day");
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',3,1,?)")
        .bind("Bro Adrian", await W.pinHashOf(env, "Bro Adrian", "4321")).run();
      const key = await W.keyFor(env, "Bro Adrian");
      a.ok((await post(env, { action: "trip", key, trip: { trip: "m-t1", route: "North", driver: "Bro Adrian", reg: "YS70 PWE",
        sunday: SUN, events: [{ event: "start", at: Date.now() }] } })).ok);
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-03T13:00:30Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p3"), "", "not told of the North bus: South takes it home");
    await atTime("2027-01-03T09:55:00Z", async () => {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','South',3,1,?)")
        .bind("Bro Femi", await W.pinHashOf(env, "Bro Femi", "4321")).run();
      const key = await W.keyFor(env, "Bro Femi");
      a.ok((await post(env, { action: "trip", key, trip: { trip: "m-t2", route: "South", driver: "Bro Femi", reg: "NH56 FWP",
        sunday: SUN, events: [{ event: "start", at: Date.now() }] } })).ok);
    });
    await atTime("2027-01-03T13:01:00Z", () => W.wakeAfterService(env));
    a.eq(lastOf(db, "https://push.example/p3"), "after|" + SUN + "|South", "told of the South bus");
  });

  s.test("a journey's Bus 2 with nobody on it: no You are driving, Driver App told it is empty; a move says Church once", async (a) => {
    const JD = "2027-01-08";
    let env, db;
    await atTime("2027-01-04T13:00:00Z", async () => {
      ({ db, env } = await fresh("2027-01-03"));
      await act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00", ends: "22:00",
                       closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" });
      await W.loadSpecials(env);
      a.ok((await book(env, "dev1", "07700 900111", { date: JD, stopId: "JC", seats: 3, home: true })).ok);
      const d = (await W.specialsForDriversBuses(env, W.specialsForDrivers())).find((x) => x.date === JD);
      a.eq(d.bus2Booked, false);
    });
    await atTime("2027-01-08T05:05:00Z", async () => { await W.loadSpecials(env); await W.wakeSpecialDuty(env); });
    const keys = db._rows("SELECT k FROM settings").map((r) => r.k).join(" ");
    a.ok(/spduty\|2027-01-08\|North/.test(keys), "Bus 1 driver told");
    a.ok(!/spduty\|2027-01-08\|South/.test(keys), "empty Bus 2: not told");
    await atTime("2027-01-04T13:10:00Z", async () => {
      await W.loadSpecials(env);
      await book(env, "dev2", "07700 900112", { date: JD, stopId: "JC", seats: 12 });
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      const list = await coord(env, { op: "bookings", sunday: JD });
      const mine = list.routes.flatMap((r) => r.stops).flatMap((x) => x.bookings).find((x) => x.seats === 3);
      const ed = await act(env, { kind: "booking", op: "edit", bookingId: mine.id, stopId: "JC", seats: 5 });
      a.ok(ed.ok !== false, JSON.stringify(ed));
      const said = JSON.stringify(db._rows("SELECT * FROM settings"));
      a.ok(/3 seats at Church, now 5 seats, Bus 2\./.test(said), "told: " + (said.match(/Booking changed[^"]*"[^"]*"[^"]*/) || [""])[0]);
      a.ok(!/now 5 seats at Church/.test(said), "Church once");
    });
  });

  return s;
}
