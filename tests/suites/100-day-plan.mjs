/* THE DAY'S PLAN FROM BOOKED STOPS. 13 December 2026. server w2.127.0.

   Asim: the last booked stop keeps its timetable time, earlier booked stops
   are worked back with drive times and their stand, leaving Church the same
   way, and no stop is ever earlier than its timetable time. */

import { Suite } from "../lib/t.mjs";
import { loadWorker, installGlobals } from "../lib/worker.mjs";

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
    a.eq(p.times.N06, "10:45");            /* 10:48 - 2 min - 1 min */
    a.eq(p.times.N01, "10:34");            /* 10:45 - 10 min - 1 min */
    a.eq(p.dep, "10:26");                  /* 10:34 - 8 min */
    a.eq(p.times.N02, "10:34", "an unbooked stop between takes the planned time before it");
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

  s.test("nobody booked: no plan", (a) => {
    a.eq(W.dayPlanTimes(KEY, LINE, new Set(), {}, SET), null);
  });

  return s;
}
