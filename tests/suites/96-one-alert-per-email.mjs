/* ONE ALERT FOR AN EMAIL. sheet v1.156.0 · server w2.115.0 (Asim, 29 Nov
   2026: "let my email go and my phone buzz that an email has gone").

   The Sunday run report's own Email line buzzes the coordinators' phones;
   the separate "run report, Sent by email." alert is gone. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { loadCodeGs, call } from "../lib/codegs.mjs";

export default async function (root) {
  const s = new Suite("one alert for an email");
  const gs = readFileSync(join(root, "Code.gs"), "utf8");
  const w = readFileSync(join(root, "server", "worker.js"), "utf8");

  s.test("buzz is kept off the email itself", (a) => {
    const L = loadCodeGs(root, {});
    call(L, "sendMail", { to: "a@b.c", subject: "North run, 29/11/2026", body: "x", buzz: true });
    a.eq(L.gas.mail.length, 1);
    a.not("buzz" in L.gas.mail[0]);
  });

  s.test("the run report asks for its line to buzz, and sends no second alert", (a) => {
    a.ok(gs.includes("body: runReportText(r, key), buzz: true"));
    a.not(gs.includes('"runreport|"'));
    a.ok(gs.includes("if (buzz === true) mail.buzz = true;"));
  });

  s.test("the server makes a buzzing email one coordinator alert with the Email tag", (a) => {
    a.ok(w.includes('id: "mail|" + subject, kind: "mail"'));
    a.ok(w.includes('kind: m.kind === "mail" ? "sent"'));
    a.ok(w.includes('mail: m.kind === "mail"'));
  });

  return s;
}
