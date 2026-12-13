/* EVERY STOP 5 MINUTES EARLIER, once. server w2.131.0 (Asim, 13 Dec 2026).

   Five minutes in hand before Church: each route's Depart, every pickup and
   the Arrival move back 5 minutes, saved as the Coordinator App saves a stop
   time, told to nobody. A booking's time follows without a "New time at".
   Not on a Sunday morning; a stop switched off is left; run twice, moves
   nothing twice. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, STOPS } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-10-18";
const WED = (hhmm) => "2026-10-14T" + hhmm + ":00+01:00";
const SUN = (hhmm) => "2026-10-11T" + hhmm + ":00+01:00";
const TYPE = { depart: "Depart", arrival: "Arrival", pickup: "Pickup" };
const less5 = (t) => { const [h, m] = t.split(":").map(Number); const n = h * 60 + m - 5;
  return String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0"); };

export default async function (root) {
  const s = new Suite("every stop 5 minutes earlier");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const EP = (w) => "https://push.test/" + w;
  const SHELF = STOPS.map((x) => ({ id: x.id, route: x.route, time: x.time, stop: x.stop, postcode: "L4 1AA", where: "",
    active: true, type: TYPE[x.kind], lat: x.lat, lng: x.lng, hasPin: true }));
  SHELF.splice(SHELF.findIndex((x) => x.id === "N05"), 0,
    { id: "N11", route: "North", time: "10:36", stop: "Old Stop", postcode: "", where: "", active: false, type: "Pickup", lat: "", lng: "", hasPin: false });

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY, { north: "Bro Moses", south: "Bro Arthur" });
    await db.prepare("DELETE FROM drivers").run();
    for (const [n, r] of [["Bro Asim", "Coordinator"], ["Bro Arthur", "Coordinator"], ["Bro Moses", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,?,1,?)")
        .bind(n, r, "North", 1, await W.pinHashOf(env, n, "1234")).run();
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, driver, made) VALUES (?,?,?,?,?,?)")
        .bind(EP(n), "p", "a", "driver", n, Date.now()).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await W.cachePut(env, "coord_shelf", { builtAt: Date.now(), readAt: Date.now(), requests: [], defects: [],
      stops: SHELF.map((x) => Object.assign({}, x)) }).run();
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made) VALUES (?,?,?,?,?,?,?)")
      .bind(EP("A"), "p", "a", "passenger", "devA", "", Date.now()).run();
    return { db, env };
  }
  const times = async (env) => {
    const o = {};
    for (const x of await W.getStopsRaw(env)) o[x.id] = x.time;
    return o;
  };
  const box = async (env, p) => ((await W.cacheGet(env, "calert:" + EP(p))) || []).filter((m) => m.kind === "message");

  s.test("every active stop 5 minutes earlier, Depart and Arrival too, told to nobody", async (a) => {
    const { db, env } = await fresh();
    const before = await times(env);
    await atTime(WED("09:00"), () => W.stopTimesFix(env));
    const after = await times(env);
    for (const id of Object.keys(before)) a.eq(after[id], less5(before[id]), id + " did not move 5 minutes earlier");
    a.ok(await W.cacheGet(env, "fix_w2131_times"), "not marked done");
    const acts = db._rows("SELECT id, words FROM coord_actions WHERE kind='stop'");
    a.eq(acts.length, Object.keys(before).length, "one saved change per stop");
    a.ok(!acts.some((x) => x.id === "fix-w2131-N11"), "a switched-off stop was moved");
    for (const n of ["Bro Arthur", "Bro Moses"]) {
      const b = ((await W.cacheGet(env, "calert:" + EP(n))) || []).filter((m) => m.kind === "change");
      a.eq(b.length, 0, n + " was told");
    }
    /* Run again: nothing moves twice. */
    await W.cachePut(env, "fix_w2131_times", null).run();
    await db.prepare("DELETE FROM settings WHERE key='fix_w2131_times'").run().catch(() => {});
    await atTime(WED("09:05"), () => W.stopTimesFix(env));
    a.eq(JSON.stringify(await times(env)), JSON.stringify(after), "a second run moved stops again");
  });

  s.test("not on a Sunday morning", async (a) => {
    const { env } = await fresh();
    const before = await times(env);
    await atTime(SUN("09:00"), () => W.stopTimesFix(env));
    a.eq(JSON.stringify(await times(env)), JSON.stringify(before), "moved on a Sunday morning");
    a.eq(await W.cacheGet(env, "fix_w2131_times"), null);
  });

  s.test("a booking's time follows with no New time at", async (a) => {
    const { db, env } = await fresh();
    await atTime(WED("08:00"), async () => {
      const r = await J(await W.handleBooking(env, { date: KEY, ref: "devA", stopId: "N02", seats: 1, phone: "07700900111" }));
      a.ok(r.ok, "booking: " + JSON.stringify(r));
    });
    const was = db._rows("SELECT sched FROM bookings WHERE device='devA'")[0].sched;
    await atTime(WED("09:00"), () => W.stopTimesFix(env));
    await atTime(WED("09:01"), () => W.fitBookingsToStops(env));
    await atTime(WED("09:12"), () => W.fitBookingsToStops(env));
    a.eq(db._rows("SELECT sched FROM bookings WHERE device='devA'")[0].sched, less5(was), "the booking kept the old time");
    a.eq((await box(env, "A")).length, 0, "the passenger was told a new time");
    /* A later change of Asim's own is told as ever. */
    await db.prepare("UPDATE stops SET time='10:00' WHERE stop_id='N02'").run();
    await atTime(WED("09:20"), () => W.fitBookingsToStops(env));
    await atTime(WED("09:31"), () => W.fitBookingsToStops(env));
    a.eq((await box(env, "A")).length, 1, "a later change was not told");
  });

  return s;
}
