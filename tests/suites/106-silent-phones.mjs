/* SILENT PASSENGER PHONES. server w2.155.0 · sheet v1.167.0 (audit, 22 Dec
   2026: Sunday's 15:01 booking reminder showed on 8 of 24 phones).

   A passenger phone signed up four weeks or more that has shown no alert in
   four weeks is counted, and the health check says how many. A phone that
   shows one, now or in a receipt kept before this release, is not.

   Fails on w2.154.0 (no count) and sheet v1.166.0 (no line). */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { loadCodeGs, call } from "../lib/codegs.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2026-12-22T12:00:00+00:00";
const DAY = 86400000;

export default async function (root) {
  const s = new Suite("silent passenger phones");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const EP = (w) => "https://push.example/0123456789abcdefghijklmnop-" + w;

  s.test("counted after four weeks with nothing shown; a shown alert or an old receipt clears it", async (a) => {
    await atTime(NOW, async () => {
      const db = makeDB(join(root, "server", "schema.sql"));
      const env = makeEnv(db);
      const now = Date.now();
      const add = (w, role, madeAgo) => db.prepare("INSERT INTO push_subs (endpoint, role, driver, made) VALUES (?,?,?,?)")
        .bind(EP(w), role, role === "driver" ? "Bro Trevor" : "", now - madeAgo).run();
      await add("old-silent", "passenger", 60 * DAY);
      await add("old-shows", "passenger", 60 * DAY);
      await add("old-receipt", "passenger", 60 * DAY);
      await add("new", "passenger", 3 * DAY);
      await add("driver", "driver", 60 * DAY);
      await W.cachePut(env, W.rcptKey(EP("old-receipt")), { q: [], done: [{ g: "p|x", shown: now - 2 * DAY }] }).run();
      a.eq(await W.silentPhones(env), 2, "before any alert is shown");
      await W.shownStamp(env, EP("old-shows"));
      a.eq(await W.silentPhones(env), 1, "a phone that showed one is still counted");
      const ping = await J(await W.default.fetch(new Request("https://worker.test/", {
        method: "POST", body: JSON.stringify({ action: "ping", token: "minibusapp" }) }), env, {}));
      a.eq(ping.passengersSilent, 1, "the ping does not carry the count");
      a.eq(ping.passengers, 4);
    });
  });

  s.test("the health check says how many", (a) => {
    const L = loadCodeGs(root, { tabs: {}, props: {} });
    a.eq(call(L, "silentPhonesLine", { passengers: 24, passengersSilent: 16 }), "16 of 24 passenger phones: no alert shown in 4 weeks.");
    a.eq(call(L, "silentPhonesLine", { passengers: 24, passengersSilent: 0 }), "");
    a.eq(call(L, "silentPhonesLine", { passengers: 24 }), "", "an older server with no count");
  });

  return s;
}
