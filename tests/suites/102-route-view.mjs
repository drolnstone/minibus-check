/* THE BUS WITHOUT TAPPING A STOP. 6 December 2026. server w2.123.0, pages v1.203.0.

   Asim watches the runs on Sunday Bus with no booking and kept forgetting to
   tap a stop first. A phone with no booking and no stop tapped now asks with
   rt=<route on screen> and is told where that route's bus was last marked and
   the next BOOKED stop it is going to. A tapped stop and a booking answer as
   before. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-11-22";                                /* November: London is UTC */
const T = (hhmm) => KEY + "T" + hhmm + ":00Z";
const at = (hhmm) => new Date(T(hhmm)).getTime();

export default async function (root) {
  const s = new Suite("route view");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh(over) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY, over);
    await seedBookings(db, KEY, [
      { route: "North", stopId: "N01", seats: 3 }, { route: "North", stopId: "N04", seats: 1 },
      { route: "North", stopId: "N06", seats: 2 }
    ]);
    return { db, env };
  }
  const tap = (env, events) => W.handleTrip(env, {
    trip: "t1", route: "North", driver: "Bro Adrian", reg: "YS70 PWE", sunday: KEY, phone: "p1", events });
  const ask = async (env, hhmm, rt, stop) => atTime(T(hhmm), async () => J(await W.default.fetch(new Request(
    "https://worker.test/?trip=1&pid=nobody" + (stop ? "&s=" + stop : "") + (rt ? "&rt=" + rt : "")), env, {})));

  s.test("before 06:00 nothing, as before", async (a) => {
    const { env } = await fresh();
    const out = await ask(env, "05:30", "North");
    a.eq(out.live, false); a.eq(out.why, "open");
  });

  s.test("no tap, no booking, no route: nothing, as before", async (a) => {
    const { env } = await fresh();
    const out = await ask(env, "09:40", "");
    a.eq(out.live, false); a.eq(out.why, "nobooking");
  });

  s.test("not started: leaves Church at the timetabled time", async (a) => {
    const { env } = await fresh();
    const out = await ask(env, "09:40", "North");
    a.eq(out.view, "route"); a.eq(out.route, "North");
    a.eq(out.bus, "notstarted"); a.eq(out.departWords, "09:52");
    a.ok(!("seats" in out) && !("driver" in out), "no seats, no driver");
  });

  s.test("left Church: next is the first booked stop, with an estimate", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    const out = await ask(env, "09:55", "North");
    a.eq(out.bus, "running"); a.eq(out.startedAtWords, "09:52"); a.eq(out.lastStop, "");
    a.eq(out.next && out.next.stop, "Scarisbrick Dr");
    a.ok(/^\d\d:\d\d$/.test(out.next.words), "estimate " + out.next.words);
    /* Every booked stop ahead and Church carry a live time (w2.145.0). */
    a.eq(out.ahead[out.next.id], out.next.words);
    const times = Object.values(out.ahead || {});
    a.ok(times.length >= 2 && times.every((w) => /^\d\d:\d\d$/.test(w)), JSON.stringify(out.ahead));
    /* Unbooked stops too, and Church (w2.146.0). */
    const all = (await W.getStops(env, KEY)).filter((x) => x.route === "North" && !x.depart);
    a.eq(Object.keys(out.ahead).length, all.length, JSON.stringify(out.ahead));
  });

  s.test("after a pickup: last stop and time, next skips stops nobody booked", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    const out = await ask(env, "10:07", "North");
    a.eq(out.lastStop, "Scarisbrick Dr"); a.eq(out.lastAtWords, "10:05");
    a.eq(out.next.stop, "Fountains Rd", "Grace Rd and Litherland Rd are not booked");
    a.eq(out.next.id, "N04");
  });

  s.test("every booked stop done: on its way to Church", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    await atTime(T("10:30"), () => tap(env, [{ event: "pickup", stopId: "N04", at: at("10:30") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "pickup", stopId: "N06", at: at("10:40") }]));
    const out = await ask(env, "10:42", "North");
    a.eq(out.bus, "church");
    a.ok(out.church && out.church.state === "eta", JSON.stringify(out.church));
  });

  s.test("ended at the Church fence: arrived, with the time", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    await atTime(T("10:58"), () => tap(env, [{ event: "end", at: at("10:58"), auto: 1 }]));
    const out = await ask(env, "11:05", "North");
    a.eq(out.bus, "ended");
    a.ok(out.church && out.church.state === "at" && out.church.words === "10:58", JSON.stringify(out.church));
  });

  s.test("a tapped stop answers for that stop, as before", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    const out = await ask(env, "09:55", "North", "N04");
    a.eq(out.watching, true); a.eq(out.stopId, "N04"); a.ok(!out.view, "not the route view");
  });

  s.test("South on screen: the South bus, not North's", async (a) => {
    const { env } = await fresh();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    const out = await ask(env, "09:55", "South");
    a.eq(out.route, "South"); a.eq(out.bus, "notstarted");
  });

  s.test("a route called off: nothing to draw", async (a) => {
    const { env } = await fresh({ status: "North cancelled" });
    const out = await ask(env, "09:55", "North");
    a.eq(out.live, false); a.eq(out.why, "off");
  });

  s.test("an unknown route: nothing, as before", async (a) => {
    const { env } = await fresh();
    const out = await ask(env, "09:55", "East");
    a.eq(out.live, false); a.eq(out.why, "nobooking");
  });

  return s;
}
