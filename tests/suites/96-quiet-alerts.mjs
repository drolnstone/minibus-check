/* WHAT BUZZES A COORDINATOR'S PHONE. sheet v1.156.0 · server w2.115.0
   (Asim, 29 Nov 2026).

   Quiet: on the Alerts list, no phone woken (an advisory or job from a
   check, mileage since parked). Nolist: neither, only the email to a
   coordinator with alerts on no phone (Still to arrange, due dates at 60
   and 30 days). The run report has its email and its EMAIL line only. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { loadCodeGs, call } from "../lib/codegs.mjs";

export default async function (root) {
  const s = new Suite("what buzzes a coordinator's phone");
  const L = loadCodeGs(root, {});
  const gs = readFileSync(join(root, "Code.gs"), "utf8");
  const w = readFileSync(join(root, "server", "worker.js"), "utf8");

  s.test("an advisory or a job from a check is quiet; a defect or stop is not", (a) => {
    const base = { id: "c1", reg: "YS70 PWE", driver: "Bro A" };
    a.ok(call(L, "checkPhoneAlert", Object.assign({ level: "ok", advisories: ["Wipers"] }, base), "", "").quiet);
    a.ok(call(L, "checkPhoneAlert", Object.assign({ level: "ok", jobs: ["Needs fuel"] }, base), "", "").quiet);
    a.not(call(L, "checkPhoneAlert", Object.assign({ level: "ok" }, base), "", "Lights: cracked").quiet);
    a.not(call(L, "checkPhoneAlert", Object.assign({ level: "stop", defects: ["Brakes"] }, base), "", "Brakes").quiet);
  });

  s.test("mileage since parked is quiet", (a) => {
    a.ok(call(L, "parkedAlert", "p1", "YS70 PWE", 12, { parked: 100, date: "1 Nov" }, "Walkaround.").quiet);
    a.ok(/kind: "mileage", reg: reg, quiet: true/.test(gs));
  });

  s.test("Still to arrange and due dates at 60 and 30 days go on no list", (a) => {
    a.ok(/kind: "arrange", nolist: true,\s*title: "Still to arrange"/.test(gs));
    a.ok(gs.includes('nolist: stage === "60" || stage === "30"'));
    a.ok(gs.includes("quiet: !!a.quiet, nolist: !!a.nolist"));
  });

  s.test("the run report sends no Coordinator App alert", (a) => {
    a.not(gs.includes('"runreport|"'));
  });

  s.test("the server lists a quiet alert, wakes no phone, still names who to email", (a) => {
    a.ok(w.includes("quiet: a.quiet === true"));
    a.ok(w.includes("if (!msg.nolist) { try { await coordLogAdd(env, msg)"));
    a.ok(w.includes("if (msg.quiet || msg.nolist) return json({ ok: true, sent: 0, quiet: true, unalerted })"));
  });

  return s;
}
