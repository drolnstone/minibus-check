/* OVER THE SEATS AT 06:01, THE APP'S OWN FIX. 27 December 2026. server w2.159.0.

   Asim: "I want the system to be as automated as possible. I won't always be
   here." When bookings close and one route is over its bus's seats, the app
   swaps buses when that fits both, else moves one whole stop to the other
   route when both buses then hold their bookings and the run still reaches
   Church on time, else makes two trips as before. Once a Sunday; the
   coordinators are told once. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-11-22";
const T = (hhmm) => KEY + "T" + hhmm + ":00Z";
const PIN = "1234";
const EXEC = "https://script.google.com/macros/s/LIVE/exec";

export default async function (root) {
  const s = new Suite("over the seats at 06:01: the app's own fix");
  const G = installGlobals();
  /* Google, through the sheet: every leg asked for, 5 minutes. */
  const google = (on) => {
    G.reset();
    G.reply((url, opts) => {
      if (!on) return new Response("no", { status: 500 });
      const q = JSON.parse(opts.body);
      const back = {};
      for (const l of q.legs || []) back[l.key] = { sec: 300, traffic: true };
      return new Response(JSON.stringify({ ok: true, next: { sec: 300, traffic: true }, legs: back }), { status: 200 });
    });
  };
  const { mod: W } = await loadWorker(root);

  async function fresh(bookings, rota) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY, rota);
    for (const d of [["Bro Asim", "Coordinator", "North"], ["Bro Adrian", "Driver", "North"], ["Bro Trevor", "Driver", "South"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(d[0], d[1], d[2], await W.pinHashOf(env, d[0], PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await seedBookings(db, KEY, bookings);
    await W.cachePut(env, "sheet_url", { url: EXEC }).run();
    google(true);
    return { db, env };
  }
  const routeOf = async (env, id) => (W.pickupsAndArrivals(await W.getStops(env, KEY, { noSplit: true })).find((x) => x.id === id) || {}).route;

  s.test("North 17 on 16, South 4 on 14: one stop that fits goes to South, no second trip", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 4 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 5 }, { route: "North", stopId: "N05", seats: 3 },
      { route: "South", stopId: "S03", seats: 4 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const moves = await W.stopMovesOn(env, KEY);
    a.eq(moves.length, 1, JSON.stringify(moves));
    a.eq(moves[0].to, "South");
    a.eq(moves[0].by, "The app");
    a.ok(/^\d\d:\d\d$/.test(moves[0].time), "a time worked out: " + moves[0].time);
    a.eq(await routeOf(env, moves[0].id), "South");
    const rec = (await W.splitDay(env, KEY) || {}).North;
    a.ok(!W.splitOn(rec), "no second trip: " + JSON.stringify(rec));
    const al = (await atTime(T("06:02"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => / to South$/.test(x.title));
    a.eq(al.length, 1, "coordinators told once: " + JSON.stringify(al));
    a.eq(al[0].go, "sunday/" + KEY);
    /* Once a Sunday. */
    await atTime(T("06:02"), () => W.sweepTripSplit(env));
    a.eq((await W.stopMovesOn(env, KEY)).length, 1);
  });

  s.test("the bigger bus on the full route when the other still fits: buses swapped", async (a) => {
    const { env } = await fresh([
      { route: "South", stopId: "S02", seats: 8 }, { route: "South", stopId: "S03", seats: 7 },
      { route: "North", stopId: "N01", seats: 3 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const row = await W.getRotaRow(env, KEY);
    const buses = await W.getBuses(env);
    const south = await W.busFor(env, KEY, "South", buses, row);
    a.eq(south.reg, "YS70 PWE", JSON.stringify(row));
    a.eq((await W.stopMovesOn(env, KEY)).length, 0);
    const al = (await atTime(T("06:02"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /buses swapped/.test(x.title));
    a.eq(al.length, 1, JSON.stringify(al));
  });

  s.test("the stop adding least driving to South goes, checked with Google (w2.160.0)", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 4 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 5 }, { route: "North", stopId: "N05", seats: 3 },
      { route: "South", stopId: "S03", seats: 4 }]);
    const stops = W.pickupsAndArrivals(await W.getStops(env, KEY, { noSplit: true }));
    const set = await W.etaSettings(env);
    const church = stops.find((x) => x.route === "South" && x.arrival), s3 = stops.find((x) => x.id === "S03");
    const extra = (id) => { const x = stops.find((y) => y.id === id);
      return Math.min(W.driveMinutes(church, x, set) + W.driveMinutes(x, s3, set) - W.driveMinutes(church, s3, set),
                      W.driveMinutes(s3, x, set) + W.driveMinutes(x, church, set) - W.driveMinutes(s3, church, set)); };
    const least = ["N01", "N02", "N03", "N05"].sort((p, q) => extra(p) - extra(q))[0];
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const moves = await W.stopMovesOn(env, KEY);
    a.eq(moves.length, 1, JSON.stringify(moves));
    a.eq(moves[0].id, least, "least extra driving: " + JSON.stringify(["N01", "N02", "N03", "N05"].map((i) => [i, extra(i)])));
    a.ok(G.calls.some((c) => c.url === EXEC && JSON.parse(c.opts.body).action === "route"), "Google asked");
  });

  s.test("Google does not answer: no stop moves, two trips", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 4 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 5 }, { route: "North", stopId: "N05", seats: 3 },
      { route: "South", stopId: "S03", seats: 4 }]);
    google(false);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    a.eq((await W.stopMovesOn(env, KEY)).length, 0);
    a.ok(W.splitOn((await W.splitDay(env, KEY)).North), "second trip made");
  });

  s.test("nothing fits the other bus: two trips, as before", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 3 }, { route: "North", stopId: "N05", seats: 4 },
      { route: "North", stopId: "N06", seats: 3 }, { route: "South", stopId: "S02", seats: 12 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    a.eq((await W.stopMovesOn(env, KEY)).length, 0);
    a.ok(W.splitOn((await W.splitDay(env, KEY)).North), "second trip made");
  });

  s.test("no coordinator phone with alerts on: the alert goes by email with its screen, for a one-tap button", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 4 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 5 }, { route: "North", stopId: "N05", seats: 3 },
      { route: "South", stopId: "S03", seats: 4 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const mail = await atTime(T("06:03"), () => W.takeTrailMail(env));
    const m = mail.find((x) => / to South$/.test(x.title));
    a.ok(m, JSON.stringify(mail));
    a.eq(m && m.go, "sunday/" + KEY);
  });

  return s;
}
