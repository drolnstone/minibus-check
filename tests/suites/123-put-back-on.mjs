/* PUT BACK ON, TOLD AT ONCE. 29 December 2026. pages v1.280.0 · server w2.204.0.

   Audit of PR 309, Asim: "All please". A bus called off days ahead and put
   back on: each phone told "No bus" hears "Bus back on" at once, once each
   putting back, any day before. The date list marks a called-off special.
   A coordinator may lower seats on a booking on a bus that is off. */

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
  const s = new Suite("put back on: told at once");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a123-" + (++n) }, a) });
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  const last = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;

  async function fresh() {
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
    return { db, env };
  }
  async function phone(env, db, ref, num, day, stop, seats) {
    const r = await post(env, { action: "booking", booking: { ref, phone: num, date: day, stopId: stop, seats: seats || 1 } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const pid = await W.passengerId(env, W.normalisePhone(num));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)")
      .bind("https://push.example/" + ref, ref, pid, Date.now()).run();
    return "https://push.example/" + ref;
  }
  /* How many times, minute by minute, the phone's last line became tag. */
  async function minutes(env, db, ep, tag, fromIso, count) {
    let got = 0;
    for (let m = 0; m < count; m++) {
      await db.prepare("UPDATE push_subs SET last='other' WHERE endpoint=? AND last=?").bind(ep, tag).run();
      await atTime(new Date(Date.parse(fromIso) + m * 60000).toISOString(), () => tick(env));
      if (last(db, ep) === tag) got++;
    }
    return got;
  }
  async function journey() {
    const { db, env } = await fresh();
    const sv = await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde", bus3: 16 }));
    if (!sv.ok) throw new Error(JSON.stringify(sv));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-04T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    return { db, env, jy };
  }

  s.test("Journey All off on Monday, put back on Tuesday: told Bus back on at once, once", async (a) => {
    const { env, db, jy } = await journey();
    const ep = await atTime("2027-01-04T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", JD, "JC"));
    a.ok((await atTime("2027-01-04T12:01:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    await atTime("2027-01-04T12:01:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus: " + last(db, ep));
    const list = (await atTime("2027-01-04T12:02:00Z", () => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev1"), env, {}).then(J))).specials;
    a.ok((list || []).find((x) => x.date === JD).off, "date list marks it");
    a.ok((await atTime("2027-01-05T09:00:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    const tag = "bon|" + JD + "|North";
    a.eq(await minutes(env, db, ep, tag, "2027-01-05T09:00:30Z", 4), 1, "once");
    const sub = db._one("SELECT * FROM push_subs WHERE endpoint=?", ep);
    const w = await atTime("2027-01-05T09:05:00Z", () => W.backOnWords(env, sub, JD, "North"));
    a.eq(w.title, "Festival of Life is running");
    a.eq(w.body, "Sat 9 Jan, 07:00, Church. Bus 1.");
    /* Called off and put back again: told again, once. */
    a.ok((await atTime("2027-01-05T10:00:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    await atTime("2027-01-05T10:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus again: " + last(db, ep));
    a.ok((await atTime("2027-01-05T10:05:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    a.eq(await minutes(env, db, ep, tag, "2027-01-05T10:05:30Z", 3), 1, "again, once");
  });

  s.test("A phone never told No bus is not woken", async (a) => {
    const { env, db, jy } = await journey();
    a.ok((await atTime("2027-01-04T12:01:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "North" }))).ok);
    a.ok((await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    const ep = await atTime("2027-01-04T12:03:00Z", () => phone(env, db, "dev2", "07700 900222", JD, "JC"));
    await db.prepare("UPDATE push_subs SET last='other' WHERE endpoint=?").bind(ep).run();
    await atTime("2027-01-04T12:04:00Z", () => tick(env));
    a.eq(last(db, ep), "other");
  });

  s.test("Coordinator lowers seats on a called-off journey booking; more refused", async (a) => {
    const { env, db, jy } = await journey();
    await atTime("2027-01-04T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", JD, "JC", 3));
    const row = db._one("SELECT id, stop_id FROM bookings WHERE sunday=? AND status='Booked'", JD);
    a.ok((await atTime("2027-01-04T12:01:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    const up = await atTime("2027-01-04T12:02:00Z", () => act(env, { kind: "booking", op: "edit", bookingId: row.id, seats: 4, stopId: "JC" }));
    a.eq(up.error, "Festival of Life is called off.");
    const down = await atTime("2027-01-04T12:03:00Z", () => act(env, { kind: "booking", op: "edit", bookingId: row.id, seats: 2, stopId: "JC" }));
    a.ok(down.ok, JSON.stringify(down));
    const now = db._one("SELECT seats, stop_id FROM bookings WHERE id=?", row.id);
    a.eq(Number(now.seats), 2);
    a.eq(now.stop_id, row.stop_id, "same bus");
  });

  s.test("Sunday North called off on Friday, put back Saturday: told at once, once; Sunday 07:00 as usual", async (a) => {
    const { env, db } = await fresh();
    const ep = await atTime("2026-12-28T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", SUN, "N03"));
    await atTime("2027-01-01T12:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await atTime("2027-01-01T12:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus: " + last(db, ep));
    await atTime("2027-01-02T09:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "running" } }));
    const tag = "bon|" + SUN + "|North";
    a.eq(await minutes(env, db, ep, tag, "2027-01-02T09:00:30Z", 4), 1, "once");
    const sub = db._one("SELECT * FROM push_subs WHERE endpoint=?", ep);
    const w = await atTime("2027-01-02T09:06:00Z", () => W.backOnWords(env, sub, SUN, "North"));
    a.ok(/^Bus to .+ on Sunday$/.test(w.title), w.title);
    a.eq(w.body, "The North bus is running this Sunday.");
    /* Called off again: No bus goes again. */
    await atTime("2027-01-02T10:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    await atTime("2027-01-02T10:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus again: " + last(db, ep));
  });

  return s;
}
