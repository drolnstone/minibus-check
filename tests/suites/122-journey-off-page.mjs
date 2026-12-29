/* A JOURNEY CALLED OFF ON CHURCH BUS. 29 December 2026. pages v1.279.0 · server w2.203.0.

   Asim ("whatever you suggest"): a journey's "All off" showed only in the
   alert. Church Bus now says "<name> is called off." and takes no seat, the
   hired Bus 3 included. One bus off with no room elsewhere: that phone reads
   its bus "is not running". */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SUN = "2027-01-03";
const JD = "2027-01-09";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("journey called off on Church Bus");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a122-" + (++n) }, a) });
  const page = (env, pid) => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev1&date=" + JD + (pid ? "&pid=" + pid : "")), env, {}).then(J);
  const book = (env, ref, num, seats) => post(env, { action: "booking", booking: { ref, phone: num, date: JD, stopId: "JC", seats: seats || 1 } });

  async function journey(bus3) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    const sv = await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde", bus3: bus3 || 0 }));
    if (!sv.ok) throw new Error(JSON.stringify(sv));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-03T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    return { db, env, jy };
  }

  s.test("All off: the page says so, the seat is not taken, Bus 3 too", async (a) => {
    const { env, jy } = await journey(16);
    await atTime("2027-01-04T12:00:00Z", () => book(env, "dev1", "07700 900111"));
    const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
    const on = await atTime("2027-01-04T12:01:00Z", () => page(env, pid));
    a.eq(JSON.stringify(on.off), "[]");
    a.ok(!on.journeyOff);
    a.eq(on.mine.bus, "Bus 1");
    a.ok(!on.mine.busOff);
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    const off = await atTime("2027-01-04T12:03:00Z", () => page(env, pid));
    a.ok(off.journeyOff, "journeyOff");
    a.eq(JSON.stringify(off.off), JSON.stringify([off.stops[0].route]), "its one stop greyed");
    a.ok(off.mine.busOff);
    const r = await atTime("2027-01-04T12:04:00Z", () => book(env, "dev2", "07700 900222"));
    a.eq(r.error, "Festival of Life is called off.", "not put on Bus 3");
    const r2 = await atTime("2027-01-04T12:05:00Z", () => act(env, { kind: "booking", op: "add", sunday: JD, phone: "07700 900333", seats: 1, stopId: "JC" }));
    a.eq(r2.error, "Festival of Life is called off.", JSON.stringify(r2));
    a.eq((await atTime("2027-01-04T12:06:00Z", () => W.journeyBuses(env, W.specialFor(JD), "", ""))).list.length, 0, "no bus to fill");
    a.ok((await atTime("2027-01-04T12:07:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    const back = await atTime("2027-01-04T12:08:00Z", () => page(env, pid));
    a.ok(!back.journeyOff);
    a.eq(JSON.stringify(back.off), "[]");
    a.ok((await atTime("2027-01-04T12:09:00Z", () => book(env, "dev2", "07700 900222"))).ok, "books again");
  });

  s.test("All off with no Bus 3: called off, not Bus full", async (a) => {
    const { env, jy } = await journey(0);
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    a.eq((await atTime("2027-01-04T12:04:00Z", () => book(env, "dev2", "07700 900222"))).error, "Festival of Life is called off.");
    a.ok((await atTime("2027-01-04T12:05:00Z", () => page(env))).journeyOff);
  });

  s.test("Bus 1 off, no room on Bus 2: that phone's bus is not running; the journey is not", async (a) => {
    const { env, db, jy } = await journey(0);
    const { list } = await atTime("2027-01-04T12:00:00Z", () => W.journeyBuses(env, W.specialFor(JD), "", ""));
    const b2 = list.find((x) => x.route === "South");
    await db.prepare("INSERT INTO bookings (sunday, route, stop_id, stop, seats, device, pid, phone, status, received, synced) VALUES (?,?,?,?,?,?,?,?,'Booked',?,0)")
      .bind(JD, "South", b2.id, "Church", b2.seats, "coord-fill", "", "", Date.now()).run();
    await atTime("2027-01-04T12:01:00Z", () => book(env, "dev1", "07700 900111"));
    const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }))).ok);
    const p = await atTime("2027-01-04T12:03:00Z", () => page(env, pid));
    a.ok(!p.journeyOff);
    a.eq(JSON.stringify(p.off), "[]");
    a.eq(p.mine.bus, "Bus 1");
    a.ok(p.mine.busOff, "its bus is off");
  });

  s.test("Audit PR 308 point 1: All off, then only Bus 1 off: Bus 1's passengers move to Bus 2", async (a) => {
    const { env, db, jy } = await journey(0);
    await atTime("2027-01-04T12:00:00Z", () => book(env, "dev1", "07700 900111"));
    const rowOf = async () => (await atTime("2027-01-04T12:30:00Z", () => W.liveBookings(env, JD))).find((r) => r.pid);
    a.eq((await rowOf()).stopId, "JB1");
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    a.eq((await rowOf()).stopId, "JB1", "All off moves nobody");
    a.ok((await atTime("2027-01-04T12:05:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }))).ok);
    a.eq((await rowOf()).stopId, "JB2", "moved to Bus 2");
  });

  s.test("Audit PR 308 point 2: no Bus 3, All off: \"<name> is called off.\"", async (a) => {
    const { env, db, jy } = await journey(0);
    await atTime("2027-01-04T12:00:00Z", () => book(env, "dev1", "07700 900111"));
    const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)")
      .bind("https://push.example/dev1", "dev1", pid, Date.now()).run();
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    const sub = db._one("SELECT * FROM push_subs WHERE endpoint=?", "https://push.example/dev1");
    const w = await atTime("2027-01-04T12:03:00Z", () => W.specialOffWords(env, sub, JD, "North"));
    a.eq(w.body, "Festival of Life is called off.");
  });

  return s;
}
