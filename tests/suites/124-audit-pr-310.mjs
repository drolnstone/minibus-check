/* AUDIT OF PR 310. 29 December 2026. pages v1.281.0 · server w2.205.0.
   Bus back on told once for good; cheaper check; passenger lowers seats on
   an off bus; one fact per line; a called-off Sunday marked in the list.

   Built on suite 123: PUT BACK ON, TOLD AT ONCE. 29 December 2026. pages v1.280.0 · server w2.204.0.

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
const JD = "2027-01-30";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PR 310: back on once, fewer seats, called-off Sunday");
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
      ends: "22:00", closeDate: "2027-01-28", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde", bus3: 16 }));
    if (!sv.ok) throw new Error(JSON.stringify(sv));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-04T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    return { db, env, jy };
  }

  s.test("An event put back on weeks ahead is told Bus back on once, not every week", async (a) => {
    const { env, db, jy } = await journey();
    const ep = await atTime("2027-01-04T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", JD, "JC"));
    a.ok((await atTime("2027-01-04T12:01:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    await atTime("2027-01-04T12:01:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus: " + last(db, ep));
    a.ok((await atTime("2027-01-05T09:00:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    const tag = "bon|" + JD + "|North";
    a.eq(await minutes(env, db, ep, tag, "2027-01-05T09:00:30Z", 3), 1, "told once");
    a.eq(await minutes(env, db, ep, tag, "2027-01-14T09:00:30Z", 3), 0, "not again 9 days on (after the tidy-up)");
    a.eq(await minutes(env, db, ep, tag, "2027-01-22T09:00:30Z", 3), 0, "nor 17 days on");
    /* Called off and put back again: told again, once. */
    a.ok((await atTime("2027-01-22T10:00:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    await atTime("2027-01-22T10:00:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus again: " + last(db, ep));
    a.ok((await atTime("2027-01-22T10:05:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    a.eq(await minutes(env, db, ep, tag, "2027-01-22T10:05:30Z", 3), 1, "again, once");
  });

  s.test("Once-keys for a day that has gone are tidied", async (a) => {
    const { env, db } = await fresh();
    await db.prepare("INSERT INTO settings (k, v) VALUES ('spoff|2026-12-01|North|1|9','1'), ('bon1|2026-12-01|North|1|9','1'), ('bon1|2027-02-01|North|1|9','1')").run();
    await atTime("2027-01-04T03:00:00Z", () => W.forgetOldNumbers(env));
    a.eq(db._one("SELECT COUNT(*) AS n FROM settings WHERE k LIKE 'spoff|2026-12-01%' OR k LIKE 'bon1|2026-12-01%'").n, 0, "gone");
    a.eq(db._one("SELECT COUNT(*) AS n FROM settings WHERE k='bon1|2027-02-01|North|1|9'").n, 1, "a day to come is kept");
  });

  s.test("Church Bus: fewer seats on a Sunday route that is off go; more or another stop refused", async (a) => {
    const { env, db } = await fresh();
    await atTime("2026-12-28T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", SUN, "N03", 3));
    await atTime("2027-01-01T12:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    const bk = (seats, stopId) => atTime("2027-01-01T13:00:00Z", () => post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: SUN, stopId: stopId || "N03", seats } }));
    a.ok(!(await bk(4)).ok, "more refused");
    a.ok(!(await bk(2, "N04")).ok, "another stop refused");
    const down = await bk(2);
    a.ok(down.ok, JSON.stringify(down));
    a.eq(Number(db._one("SELECT seats FROM bookings WHERE sunday=? AND status='Booked'", SUN).seats), 2);
  });

  s.test("Church Bus: fewer seats on a called-off journey go, on the same bus; more refused", async (a) => {
    const { env, db, jy } = await journey();
    await atTime("2027-01-04T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", JD, "JC", 3));
    const was = db._one("SELECT stop_id FROM bookings WHERE sunday=? AND status='Booked'", JD).stop_id;
    a.ok((await atTime("2027-01-04T12:01:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    const bk = (seats) => atTime("2027-01-04T13:00:00Z", () => post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: JD, stopId: "JC", seats } }));
    a.eq((await bk(4)).error, "Festival of Life is called off.");
    const down = await bk(1);
    a.ok(down.ok, JSON.stringify(down));
    const row = db._one("SELECT seats, stop_id FROM bookings WHERE sunday=? AND status='Booked'", JD);
    a.eq(Number(row.seats), 1);
    a.eq(row.stop_id, was, "same bus");
  });

  s.test("Church Bus date list: a Sunday with both buses off is marked", async (a) => {
    const { env } = await fresh();
    const get = () => atTime("2027-01-01T12:00:00Z", () => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev9"), env, {}).then(J));
    a.ok(!((await get()).sundaysOff || []).includes(SUN), "running: not marked");
    await atTime("2027-01-01T12:00:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "North cancelled" } }));
    a.ok(!((await get()).sundaysOff || []).includes(SUN), "one route off: not marked");
    await atTime("2027-01-01T12:01:00Z", () => act(env, { kind: "rota", sunday: SUN, set: { status: "Cancelled/declined" } }));
    a.ok(((await get()).sundaysOff || []).includes(SUN), "both off: marked");
  });

  return s;
}
