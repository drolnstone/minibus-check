/* HAND OVER ON AN EVENT'S NIGHT. 31 December 2026. server w2.222.0, pages
   v1.293.0. Asim: "I need to formally hand it over to him" (Crossover, he
   drives South to Church, Bro Abiodun drives the drop-off). The run, open
   or over with Bus used still to record, goes to another driver; its record
   and the Bus used ask follow him. A Sunday is unchanged. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const PIN = "1234";
const SP = "2027-01-09";

export default async function (root) {
  const s = new Suite("hand over on an event's night");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "q135-act-" + (++n) }, a) });

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-10", { north: "Bro Moses", south: "Bro Adebola" });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Moses", "Driver"], ["Bro Abiodun", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await W.loadSpecials(env);
    const r = await act(env, { kind: "special", op: "save", name: "Tarry night", date: SP, church: "21:00",
      closeDate: SP, close: "18:00", ends: "01:00", north: "Bro Moses", south: "Bro Asim" });
    if (!r.ok) throw new Error("not saved: " + JSON.stringify(r).slice(0, 300));
    return { db, env };
  }
  const run = (env, ev, t) => W.handleTrip(env, { trip: "tSouth", route: "South", driver: "Bro Asim",
    reg: "NH56 FWP", sunday: SP, phone: "", events: [{ event: ev, at: Date.parse(t) }] });

  s.test("after the run: handed to Bro Abiodun, the record and the Bus used ask follow him", async (a) => {
    let env, db;
    await atTime("2027-01-09T13:00:00Z", async () => { ({ db, env } = await fresh()); });
    await atTime("2027-01-09T20:20:00Z", () => run(env, "start", "2027-01-09T20:20:00Z"));
    await atTime("2027-01-09T20:59:00Z", async () => {
      const early = await act(env, { kind: "sphand", route: "North", to: "Bro Abiodun" });
      a.ok(!early.ok && /not started/.test(early.error), "North not started: " + JSON.stringify(early));
      await run(env, "end", "2027-01-09T20:59:00Z");
    });
    await atTime("2027-01-09T21:05:00Z", async () => {
      const load = await coord(env, { op: "load" });
      const nr = load.night && load.night.runs && load.night.runs.South;
      a.ok(nr && nr.ended && nr.usedOwed, "the card offers Hand over: " + JSON.stringify(nr));
      const self = await act(env, { kind: "sphand", route: "South", to: "Bro Asim" });
      a.ok(!self.ok, "not to the man who has it");
      const r = await act(env, { kind: "sphand", route: "South", to: "Bro Abiodun" });
      a.ok(r.ok, JSON.stringify(r));
      const t = await W.tripState(env, SP, "South");
      a.eq(t.driver, "Bro Abiodun", "the run is his");
      const st = db._rows("SELECT fix_note FROM trip_events WHERE trip='tSouth' AND event='start'")[0];
      a.ok(/handed to Bro Abiodun/.test(st.fix_note), "Trip Events start row says so: " + st.fix_note);
      const w = await W.handedWords(env, SP, "South", "Bro Abiodun", []);
      a.eq(w && w.body, W.USED_ASK_TITLE + ".", "his push names Bus used, not parked mileage");
    });
    await atTime("2027-01-10T01:00:30Z", async () => {
      await W.wakeUsedAsk(env);
      const row = db._rows("SELECT v FROM settings WHERE k LIKE 'usedask:" + SP + "|%'")[0];
      a.ok(row && /Bro Abiodun/.test(row.v), "the Bus used ask is his: " + (row && row.v));
    });
  });

  s.test("the driver asks in the Driver App; a coordinator approves; the run is Bro Abiodun's", async (a) => {
    let env;
    await atTime("2027-01-09T13:00:00Z", async () => { ({ env } = await fresh()); });
    await atTime("2027-01-09T20:20:00Z", () => run(env, "start", "2027-01-09T20:20:00Z"));
    await atTime("2027-01-09T21:01:00Z", () => run(env, "end", "2027-01-09T21:01:00Z"));
    await atTime("2027-01-09T21:05:00Z", async () => {
      const all = await W.getStops(env);
      const h = await W.handableRun(env, SP, "Bro Asim", all);
      a.ok(h && h.route === "South", "his to hand over: " + JSON.stringify(h));
      const r = await W.handleHandAsk(env, { driver: "Bro Asim", key: await W.keyFor(env, "Bro Asim"), route: "South", to: "Bro Abiodun" });
      a.ok(r.ok, JSON.stringify(r));
      const load = await coord(env, { op: "load" });
      const q = (load.handAsks || [])[0];
      a.ok(q && q.to === "Bro Abiodun", "the coordinator sees it: " + JSON.stringify(load.handAsks));
      const ok = await act(env, { kind: "sphand", route: "South", to: "Bro Abiodun", ask: q.id });
      a.ok(ok.ok, JSON.stringify(ok));
      a.eq((await W.tripState(env, SP, "South")).driver, "Bro Abiodun");
      a.ok(/asked by Bro Asim/.test(ok.action.words), ok.action.words);
    });
  });

  s.test("no event running: refused", async (a) => {
    await atTime("2027-01-09T11:00:00Z", async () => {
      const { env } = await fresh();
      const r = await act(env, { kind: "sphand", route: "South", to: "Bro Abiodun" });
      a.ok(!r.ok, JSON.stringify(r));
    });
  });

  return s;
}
