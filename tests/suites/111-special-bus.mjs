/* A SPECIAL SERVICE'S BUS PER ROUTE, 28 December 2026. server w2.182.0.

   Asim: "what if it is just an event with one bus?" Change on each route's
   Bus line: any active bus, or back to the monthly bus; the bus on the
   other route swaps over; the named driver is told "Bus changed". */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("a special service's bus per route");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  let n = 0;

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-03");
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Moses", "Driver"], ["Bro Tunde", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', 'Bro Moses', ?, 'driver')")
      .bind("https://push.example/d/moses", Date.now()).run();
    const coord = (b) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, b));
    const sp = (await coord({ op: "load" })).specials[0];
    await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date,
      church: sp.church, closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" } });
    await W.pushWhat(env, "https://push.example/d/moses");   /* "You are driving", read */
    return { db, env, coord, sp };
  }
  const buses = async (env) => {
    await W.loadSpecials(env);
    const row = await W.getRotaRow(env, SP), b = await W.getBuses(env);
    return { North: (await W.busFor(env, SP, "North", b, row)).reg, South: (await W.busFor(env, SP, "South", b, row)).reg };
  };

  s.test("a bus put on each route; the other route's bus swaps over; the North driver is told; back to the monthly bus", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { env, coord, sp } = await fresh();
      const go = (route, reg) => coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route, reg } });
      a.ok((await go("North", "YS70 PWE")).ok);
      a.ok((await go("South", "NH56 FWP")).ok);
      const first = await W.pushWhat(env, "https://push.example/d/moses");
      a.eq(first.body, "Crossover, Thu 31 Dec, North: YS70 PWE.");
      a.eq(JSON.stringify(await buses(env)), JSON.stringify({ North: "YS70 PWE", South: "NH56 FWP" }));
      G.calls.length = 0;
      const out = await go("South", "YS70 PWE");
      a.ok(out.ok, JSON.stringify(out));
      a.eq(JSON.stringify(await buses(env)), JSON.stringify({ North: "NH56 FWP", South: "YS70 PWE" }));
      a.ok(G.calls.some((c) => c.url === "https://push.example/d/moses"), "Moses told");
      const w = await W.pushWhat(env, "https://push.example/d/moses");
      a.eq(w.title, "Bus changed");
      a.eq(w.body, "Crossover, Thu 31 Dec, North: NH56 FWP.");
      a.ok((await go("North", "")).ok);
      a.eq((await buses(env)).North, "");
    });
  });

  s.test("a bus not on the list is refused; the same bus is no change", async (a) => {
    await atTime("2026-12-28T11:00:00Z", async () => {
      const { env, coord, sp } = await fresh();
      await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: "YS70 PWE" } });
      const was = await buses(env);
      const bad = await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: "ZZ99 ZZZ" } });
      a.ok(!bad.ok && /Choose a bus/.test(bad.error), JSON.stringify(bad));
      const same = await coord({ op: "act", act: { id: "spbus-act-" + (++n), kind: "special", op: "bus", sid: sp.id, route: "North", reg: was.North } });
      a.ok(!same.ok && /No change/.test(same.error), JSON.stringify(same));
      a.eq((await buses(env)).North, was.North);
    });
  });

  return s;
}
