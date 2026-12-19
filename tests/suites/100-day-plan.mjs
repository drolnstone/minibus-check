/* THE DAY'S PLAN FROM BOOKED STOPS. 13 December 2026. server w2.127.0.

   Asim: the last booked stop keeps its timetable time, earlier booked stops
   are worked back with drive times and their stand, leaving Church the same
   way, and no stop is ever earlier than its timetable time. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-12-13";
const LINE = [
  { id: "N00", route: "North", time: "09:55", depart: true, stop: "Church" },
  { id: "N01", route: "North", time: "10:07", stop: "One", lat: 53.449234, lng: -2.936301 },
  { id: "N02", route: "North", time: "10:16", stop: "Two", lat: 53.463563, lng: -2.959062 },
  { id: "N06", route: "North", time: "10:42", stop: "Six", lat: 53.446071, lng: -2.970485 },
  { id: "N08", route: "North", time: "10:48", stop: "Eight", lat: 53.441187, lng: -2.970688 },
  { id: "N09", route: "North", time: "11:00", arrival: true, stop: "Church", lat: 53.424169, lng: -2.936799 }
];
const SET = { dwellSeconds: 60, speedMph: 18, dwellLearned: {} };

export default async function (root) {
  const s = new Suite("day plan from booked stops");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const mins = (h) => { const [a, b] = h.split(":").map(Number); return a * 60 + b; };

  s.test("last booked stop keeps its time, earlier ones later, Church worked back", (a) => {
    const legs = { "N01>N06": 600, "N06>N08": 120, "N09>N01": 480 };
    const p = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N06", "N08"]), legs, SET);
    a.eq(p.times.N08, "10:48");
    /* Each leg Google's time x 1.5 + 1 min, then the stand (w2.132.0). */
    a.eq(p.times.N06, "10:43");            /* 10:48 - (3 + 1) min - 1 min */
    a.eq(p.times.N01, "10:26");            /* 10:43 - (15 + 1) min - 1 min */
    a.eq(p.dep, "10:13");                  /* 10:26 - (12 + 1) min */
    a.eq(p.times.N02, "10:26", "an unbooked stop between takes the planned time before it");
  });

  s.test("time in hand: 13 Dec North took 32 min Church to the last stop, the plan now allows more", (a) => {
    const legs = { "N01>N06": 600, "N06>N08": 120, "N09>N01": 480 };
    const p = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N06", "N08"]), legs, SET);
    a.ok(mins(p.times.N08) - mins(p.dep) >= 32, p.dep + " to " + p.times.N08);
  });

  s.test("never earlier than the timetable", (a) => {
    const legs = { "N06>N08": 1800, "N09>N06": 3600 };
    const p = W.dayPlanTimes(KEY, LINE, new Set(["N06", "N08"]), legs, SET);
    a.eq(p.times.N06, "10:42");
    a.eq(p.dep, "09:55");
    for (const x of LINE) if (p.times[x.id]) a.ok(mins(p.times[x.id]) >= mins(x.time), x.id + " earlier than timetable");
  });

  s.test("laid over the list, Church arrival untouched", (a) => {
    const p = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N08"]), { "N01>N08": 600, "N09>N01": 480 }, SET);
    const out = W.applyDayPlan(LINE, "North", p);
    a.eq(out.find((x) => x.id === "N09").time, "11:00");
    a.eq(out.find((x) => x.id === "N00").time, p.dep);
    a.ok(out.find((x) => x.id === "N01").planned);
  });

  s.test("once told, a time never moves earlier: the last booked stop given up (w2.136.0)", (a) => {
    const legs = { "N01>N06": 600, "N06>N08": 120, "N09>N01": 480, "N01>N06x": 0 };
    const was = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N06", "N08"]), legs, SET);
    const bare = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N06"]), legs, SET);
    a.ok(mins(bare.times.N01) < mins(was.times.N01), "without the floor it moves earlier");
    const p = W.dayPlanTimes(KEY, LINE, new Set(["N01", "N06"]), legs, SET, { stops: was.times, dep: was.dep });
    a.eq(p.times.N06, was.times.N06); a.eq(p.times.N01, was.times.N01); a.eq(p.dep, was.dep);
  });

  s.test("nobody booked: no plan", (a) => {
    a.eq(W.dayPlanTimes(KEY, LINE, new Set(), {}, SET), null);
  });

  s.test("a tap on a planned stop is early or late against its planned time, not the booked one", async (a) => {
    const K = "2026-11-22", TT = (h) => K + "T" + h + ":00Z", at = (h) => new Date(TT(h)).getTime();
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, K);
    await seedBookings(db, K, [{ route: "North", stopId: "N01", seats: 2 }]);
    const n01 = (await W.getStops(env, K)).find((x) => x.id === "N01");
    const planned = W.hhmmOf(new Date(TT(n01.time)).getTime() + 30 * 60000);
    await W.cachePut(env, "day_plan", { [K]: { North: { times: { N01: planned }, dep: "", called: ["N01"], frozen: 1 } } }).run();
    await atTime(TT(planned), () => W.handleTrip(env, { trip: "t1", route: "North", driver: "Bro Adrian", reg: "YS70 PWE",
      sunday: K, phone: "p1", events: [{ event: "pickup", stopId: "N01", at: at(planned) + 2 * 60000 }] }));
    const r = db._rows("SELECT off_min, scheduled FROM trip_events WHERE stop_id='N01'")[0] || {};
    a.eq(Number(r.off_min), 2, JSON.stringify(r));
  });

  return s;
}
