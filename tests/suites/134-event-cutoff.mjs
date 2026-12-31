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

  /* Audit PRs 326-327 (w2.221.0): an event listed before its bookings open
     names its own time too, and is closed by its own clock. */
  s.test("an event not yet open for bookings names its own time", async (a) => {
    await atTime("2027-01-05T12:00:00Z", async () => {
      const env = await fresh();
      const list = (await W.cacheGet(env, W.SPECIAL_KEY)).map((x) => x.key === "2027-01-09"
        ? Object.assign({}, x, { openAt: Date.parse("2027-01-07T09:00:00Z") }) : x);
      await W.cachePut(env, W.SPECIAL_KEY, list).run();
      await W.loadSpecials(env);
      a.eq(W.specialFor("2027-01-09"), null, "not open yet");
      a.eq(W.cutoffWordsFor("2027-01-09"), "Saturday 18:00", "not Sunday 06:00");
      const sp = W.specialsForDrivers().find((x) => x.date === "2027-01-09");
      a.ok(sp, "the driver list carries it");
      a.eq(sp.cutoff, "Saturday 18:00");
      a.eq(sp.closed, false);
    });
    await atTime("2027-01-09T07:00:00Z", async () => {
      const sp = W.specialsForDrivers().find((x) => x.date === "2027-01-09");
      a.eq(sp.closed, false, "06:00 on its day is not its close");
    });
  });

  /* Asim 31 Dec 2026, "let the server hold it" (w2.221.0): the mileage keyed
     at Start trip reaches Bus used on any phone. */
  s.test("mileage when taken is held by the server", async (a) => {
    await atTime("2027-01-09T19:45:00Z", async () => {
      const env = await fresh();
      const key = await W.keyFor(env, "Bro Moses");
      const before = await W.specialsForDriversBuses(env, W.specialsForDrivers());
      const sp0 = before.find((x) => x.date === "2027-01-09");
      const REG = "YS70 PWE";
      a.ok(sp0, "the night is listed");
      a.eq(sp0.taken.length, 0, "nothing keyed yet");
      const r = await post(env, { action: "trip", key, trip: { trip: "q134-t1", route: "North", driver: "Bro Moses",
        reg: REG, sunday: "2027-01-09", events: [{ event: "start", at: Date.now(), reg: REG, taken: 57400 }] } });
      a.ok(r.ok, "start filed: " + JSON.stringify(r).slice(0, 200));
      const sp1 = (await W.specialsForDriversBuses(env, W.specialsForDrivers())).find((x) => x.date === "2027-01-09");
      a.eq(JSON.stringify(sp1.taken), JSON.stringify([{ reg: REG, miles: 57400, driver: "Bro Moses" }]));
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

  /* Start trip refused for the real reason (v1.292.0, audit PRs 326-327). */
  const gate = src.match(/  if\(!tripClosed\)\{\n[\s\S]*?\n    return;\n  \}/);
  function refusal(sp, now, cutoff) {
    const said = [];
    const ctx = { tripClosed: false, tripCutoff: cutoff, stopsViewSp: () => sp, tripNow: () => now,
                  toast: (m) => said.push(m),
                  tripClock: (ms) => new Date(ms).toISOString().slice(11, 16) };
    vm.createContext(ctx);
    vm.runInContext(fn[0] + "\nfunction go(){\n" + gate[0] + "\n}\ngo();", ctx);
    return said[0];
  }
  s.test("Start trip before the run day says why", async (a) => {
    a.ok(gate, "the gate is in tripStart");
    const at = Date.parse("2027-01-08T18:00:00Z"), from = Date.parse("2027-01-09T12:00:00Z");
    const sp = { date: "2027-01-09", cutoff: "Friday 18:00", closed: true, closeAt: at, from };
    a.eq(refusal(sp, Date.parse("2027-01-09T09:00:00Z"), "Sunday 06:00"), "Start trip from 12:00.");
    a.eq(refusal(sp, from + 5000, "Sunday 06:00"), "Not yet.", "never 'Bookings closed.'");
    a.eq(refusal(Object.assign({}, sp, { closed: false }), at - 1000, "Sunday 06:00"), "Bookings close Friday 18:00.");
    a.eq(refusal(null, at, "06:00"), "Bookings close 06:00.", "a Sunday as before");
  });

  return s;
}
