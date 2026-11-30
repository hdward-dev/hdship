/**
 * process — channel adapter for hdshipd.
 *
 * Sits between "any source at all" and a real adapter: it spawns a command of
 * your choosing and treats every JSON line it prints on stdout as an inbound
 * message. That is enough to wire a mailbox poller, an MQTT bridge, a log
 * tailer, an RSS check, or a five-line shell script — with no JavaScript.
 *
 * Config: config.json → channels.process
 *   {
 *     "enabled": true,
 *     "command": ["/path/to/my-source.sh"],   // argv, no shell
 *     "restartMs": 5000,
 *     "env": { "ANY": "thing" }
 *   }
 *
 * Each line: {"body": "...", "thread": "?", "target": "?", "title": "?",
 *             "idempotency_key": "?"}
 * Blank lines and lines starting with # are ignored. Non-JSON lines are logged
 * and dropped rather than crashing the adapter.
 */
export const meta = {
  name: "process",
  description: "Spawn a command; each JSON line on stdout becomes an inbound message",
  mode: "pull",
  version: "1.0.0",
};

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function start(ctx) {
  const command = ctx.config.command;
  const restartMs = Number(ctx.config.restartMs ?? 5000);

  if (!Array.isArray(command) || command.length === 0) {
    ctx.log("no command (channels.process.command) — adapter idle");
    return;
  }

  for (;;) {
    if (ctx.signal.aborted) return ctx.log("aborted");
    await runOnce(ctx, command);
    if (ctx.signal.aborted) return ctx.log("aborted");
    ctx.log(`restarting in ${restartMs}ms`);
    await pause(restartMs, ctx.signal);
  }
}

function runOnce(ctx, command) {
  return new Promise((resolve) => {
    ctx.log(`spawn ${command.join(" ")}`);

    let child;
    try {
      child = spawn(command[0], command.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...(ctx.config.env ?? {}) },
      });
    } catch (e) {
      ctx.warn(`spawn threw: ${e.message}`);
      return resolve();
    }

    const rl = createInterface({ input: child.stdout });

    rl.on("line", (line) => {
      const t = line.trim();
      if (!t || t.startsWith("#")) return;
      let payload;
      try {
        payload = JSON.parse(t);
      } catch {
        ctx.warn(`not JSON, dropped: ${t.slice(0, 120)}`);
        return;
      }
      if (!payload || typeof payload !== "object") return;
      ctx.ingest(payload);
    });

    child.stderr.on("data", (d) => {
      const s = String(d).trim();
      if (s) ctx.warn(s.slice(0, 300));
    });

    child.on("error", (e) => { ctx.warn(`spawn failed: ${e.message}`); resolve(); });
    child.on("close", (code, sig) => {
      rl.close();
      ctx.log(`exited code=${code ?? "-"} sig=${sig ?? "-"}`);
      resolve();
    });

    // Do not leak the child when the daemon stops.
    ctx.signal.addEventListener("abort", () => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }, { once: true });
  });
}

function pause(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}