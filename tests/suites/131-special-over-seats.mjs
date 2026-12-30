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

  return s;
}
