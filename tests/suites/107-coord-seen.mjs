/* SHOWN AND OPENED ON COORDINATOR ALERTS (server w2.156.0, Asim, 27 Dec
   2026: he could not tell whether "North: Two trips" reached his phone).
   A coordinator alert's line on the Alerts list says who was shown it and
   who opened it, as What went out does for drivers and passengers. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { atTime } from "../lib/clock.mjs";

const EP = (who) => "https://push.test/" + who;

export default async function (root) {
  const s = new Suite("coordinator alerts shown and opened");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  /* Today, 14:00 London: inside the Alerts list's week whenever this runs. */
  const AT = new Date().toISOString().slice(0, 10) + "T14:00:00+00:00";

  async function fresh() {
    G.reset();
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    for (const d of [["Bro Arthur", "Coordinator"], ["Bro Ben", "Coordinator"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(d[0], d[1], "North", await W.pinHashOf(env, d[0], "1234")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["Coordinator"], sameHandBothWays: true }).run();
    for (const [ep, who] of [[EP("arthur"), "Bro Arthur"], [EP("ben"), "Bro Ben"]]) {
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, driver, made) VALUES (?,?,?,?,?,?)")
        .bind(ep, "p", "a", "driver", who, Date.now()).run();
    }
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {});

  s.test("shown when the phone asks for the words, opened when tapped, by name", async (a) => {
    const { env } = await fresh();
    await atTime(AT, async () => {
      await post(env, { action: "coordAlert", alert: { id: "s1", kind: "split", title: "North: 17 booked, 16 seats. Two trips", body: "Trip 1." } });
      const said = await J(await post(env, { action: "pushwhat", endpoint: EP("arthur") }));
      a.eq(said.tag, "c|s1");
      a.eq(said.rid, "c:s1", "a receipt the phone keeps for Opened");
      let m = (await W.coordAlertsFor(env, "Bro Arthur")).list.find((x) => x.id === "s1");
      a.ok(m && /^Bro Arthur: shown 14:00\.$/.test(m.seen), m && m.seen);
      await post(env, { action: "pushopen", endpoint: EP("arthur"), rid: said.rid });
      await J(await post(env, { action: "pushwhat", endpoint: EP("ben") }));
      m = (await W.coordAlertsFor(env, "Bro Ben")).list.find((x) => x.id === "s1");
      a.eq(m.seen, "Bro Arthur: shown 14:00, opened 14:00. Bro Ben: shown 14:00.");
    });
  });

  s.test("an alert nobody's phone asked for has no Shown line", async (a) => {
    const { env } = await fresh();
    await atTime(AT, async () => {
      await post(env, { action: "coordAlert", alert: { id: "s2", kind: "split", title: "South: Two trips", body: "x" } });
      const m = (await W.coordAlertsFor(env, "Bro Arthur")).list.find((x) => x.id === "s2");
      a.ok(m && !m.seen, m && m.seen);
    });
  });

  return s;
}
