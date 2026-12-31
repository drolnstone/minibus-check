/* AN EVENT'S OWN CLOSING TIME. 31 December 2026. server w2.220.0, pages
   v1.291.0. Asim: the Crossover's card in the Driver App read "Bookings
   close Sunday 06:00." An event names its own closing time, and once its
   bookings have closed, nothing. A Sunday is unchanged. */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const PIN = "1234";

export default async function (root) {
  const s = new Suite("an event's own closing time");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "q134-act-" + (++n) }, a) });

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-10", { north: "Bro Moses", south: "Bro Adebola" });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Moses", "Driver"], ["Pst Kehinde", "Minister in Charge"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator", "minister in charge"], sameHandBothWays: true }).run();
    await W.loadSpecials(env);
    const r = await act(env, { kind: "special", op: "save", name: "Tarry night", date: "2027-01-09", church: "21:00",
      closeDate: "2027-01-09", close: "18:00", ends: "01:00", north: "Bro Moses", south: "Pst Kehinde" });
    if (!r.ok) throw new Error("not saved: " + JSON.stringify(r).slice(0, 300));
    return env;
  }

  s.test("the server names the event's own closing time", async (a) => {
    await atTime("2027-01-09T13:00:00Z", async () => {
      const env = await fresh();
      a.eq(W.cutoffWordsFor("2027-01-09"), "Saturday 18:00");
      a.eq(W.cutoffWordsFor("2027-01-10"), W.cutoffWords(), "a Sunday keeps its words");
      const sp = W.specialsForDrivers().find((x) => x.date === "2027-01-09");
      a.ok(sp, "the driver list carries it");
      a.eq(sp.cutoff, "Saturday 18:00");
      a.eq(sp.closed, false);
      a.ok(sp.closeAt > Date.now(), "closes later today");
      const tp = await W.tripDriverPayload(env, "North");
      a.eq(tp.date, "2027-01-09", "the run day is the event's");
      a.eq(tp.cutoff, "Saturday 18:00", "not Sunday 06:00");
    });
    await atTime("2027-01-09T19:00:00Z", async () => {
      const sp = W.specialsForDrivers().find((x) => x.date === "2027-01-09");
      a.eq(sp.closed, true, "closed after 18:00");
    });
  });

  /* The Driver App's words, from the page itself. */
  const src = readFileSync(join(root, "index.html"), "utf8");
  const fn = src.match(/function tripCutoffShown\(\)\{[\s\S]*?\n\}/);
  function shown(sp, now, cutoff) {
    const ctx = { stopsViewSp: () => sp, tripNow: () => now, tripCutoff: cutoff };
    vm.createContext(ctx);
    vm.runInContext(fn[0] + "\nvar __r = tripCutoffShown();", ctx);
    return ctx.__r;
  }

  s.test("the Driver App card says the event's time, then nothing", async (a) => {
    a.ok(fn, "tripCutoffShown is in the page");
    const t = Date.parse("2027-01-09T13:00:00Z"), at = Date.parse("2027-01-09T18:00:00Z");
    a.eq(shown({ date: "2027-01-09", cutoff: "Saturday 18:00", closed: false, closeAt: at }, t, "Sunday 06:00"), "Saturday 18:00");
    a.eq(shown({ date: "2027-01-09", cutoff: "Saturday 18:00", closed: false, closeAt: at }, at + 1000, "Sunday 06:00"), "", "nothing once closed by the clock");
    a.eq(shown({ date: "2027-01-09", cutoff: "Saturday 18:00", closed: true, closeAt: at }, t, "Sunday 06:00"), "", "nothing once closed");
    a.eq(shown({ date: "2027-01-09" }, t, "Sunday 06:00"), "", "an old copy without the time says nothing, never the Sunday's");
    a.eq(shown(null, t, "Sunday 06:00"), "Sunday 06:00", "a Sunday as before");
    a.ok(!/Bookings close '\+esc\(tripCutoff\|\|/.test(src), "the card no longer prints the Sunday's words directly");
  });

  return s;
}
