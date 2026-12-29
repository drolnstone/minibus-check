/* AUDIT OF PRS 311 AND 312. 29 December 2026. pages v1.281.0 · server w2.207.0.
   Asim: "Yes" to all four. On the event's own day the back-on check reads
   two small lists per route (not the whole table per phone) and still tells
   once; "Bus back on" with no booking names the route; one title for the
   Bus used ask everywhere. */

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
  const s = new Suite("audit PRs 311-312: back on on the day, route named");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a125-" + (++n) }, a) });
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
  async function minutes(env, db, ep, tag, fromIso, count) {
    let got = 0;
    for (let m = 0; m < count; m++) {
      await db.prepare("UPDATE push_subs SET last='other' WHERE endpoint=? AND last=?").bind(ep, tag).run();
      await atTime(new Date(Date.parse(fromIso) + m * 60000).toISOString(), () => tick(env));
      if (last(db, ep) === tag) got++;
    }
    return got;
  }

  s.test("On the journey's day: called off after the morning line and put back on, told once", async (a) => {
    const { db, env } = await fresh();
    const sv = await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Festival of Life", date: JD, church: "07:00",
      ends: "22:00", closeDate: "2027-01-28", close: "18:00", spKind: "journey", north: "Bro Moses", south: "Bro Tunde" }));
    a.ok(sv.ok, JSON.stringify(sv));
    await W.loadSpecials(env);
    const jy = (await atTime("2027-01-04T12:00:00Z", () => coord(env, { op: "load" }))).specials.find((x) => x.date === JD);
    const ep = await atTime("2027-01-04T12:00:00Z", () => phone(env, db, "dev1", "07700 900111", JD, "JC"));
    await atTime("2027-01-30T05:01:00Z", () => tick(env));
    const tag = "morn|" + JD + "|North";
    a.eq(last(db, ep), tag, "morning line");
    a.ok((await atTime("2027-01-30T05:10:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "all" }))).ok);
    await atTime("2027-01-30T05:10:30Z", () => tick(env));
    a.ok(/^off\|/.test(last(db, ep)), "told No bus: " + last(db, ep));
    a.ok((await atTime("2027-01-30T05:20:00Z", () => act(env, { kind: "special", op: "status", sid: jy.id, mode: "on" }))).ok);
    a.eq(await minutes(env, db, ep, tag, "2027-01-30T05:20:30Z", 4), 1, "back on, once");
    /* No LIKE over the whole table per phone. */
    a.ok(!/spoff\|" \+ sp\.key \+ "\|" \+ route \+ "\|%\|/.test(String(W.wakeSpecialBackOn)), "range reads");
  });

  s.test("Bus back on with no booking found names the route", async (a) => {
    const { env } = await fresh();
    const w = await atTime("2027-01-01T12:00:00Z", () => W.backOnWords(env, { pid: "", ref: "nobody" }, SUN, "North"));
    a.eq(w.title, "Bus back on");
    a.eq(w.body, "North bus, Sunday.");
  });

  return s;
}
