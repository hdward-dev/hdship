#!/usr/bin/env node
/**
 * hdship-notify — herdr plugin that alerts on agent state transitions.
 *
 * Replaces `hdship notifyd`: notifyd forks a node process every 3 seconds and
 * diffs `herdr agent list` to notice a pane went blocked. This is driven by
 * herdr's own event hook instead, so it costs one process per transition and
 * lands in well under 100ms.
 *
 * Modes:
 *   event            called by herdr on pane.agent_status_changed
 *   enable|disable|toggle   flip the persisted switch
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STATE_DIR = process.env.HERDR_PLUGIN_STATE_DIR ?? path.join(process.env.HOME ?? ".", ".local/state/herdr-plugins/me.hdship.notify");
const FLAG = path.join(STATE_DIR, "enabled");
const LOG = path.join(STATE_DIR, "notify.log");

fs.mkdirSync(STATE_DIR, { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}\n`;
  try { fs.appendFileSync(LOG, line); } catch { /* never fail a notification */ }
}

/** Enabled unless the switch was explicitly turned off. */
function enabled() {
  try { return fs.readFileSync(FLAG, "utf8").trim() !== "off"; } catch { return true; }
}

function setEnabled(on) {
  fs.writeFileSync(FLAG, on ? "on" : "off");
  process.stdout.write(`hdship notify: ${on ? "enabled" : "disabled"}\n`);
}

function readJsonEnv(name) {
  const raw = process.env[name];
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { log(`invalid ${name}: ${e.message}`); return {}; }
}

/** Pull pane id / status out of whatever shape the event arrives in. */
function extract(event, context) {
  const status = String(
    event?.data?.agent_status ??
    event?.params?.agent_status ??
    event?.agent_status ??
    context?.agent_status ??
    "",
  ).toLowerCase();

  const pane = String(
    event?.data?.pane_id ??
    event?.params?.pane_id ??
    event?.pane_id ??
    context?.pane_id ??
    "?",
  );

  const title = String(
    event?.data?.terminal_title ??
    event?.params?.terminal_title ??
    context?.terminal_title ??
    "",
  ).slice(0, 60);

  const agent = String(
    event?.data?.agent ??
    event?.params?.agent ??
    context?.agent ??
    "",
  );

  return { status, pane, title, agent };
}

/**
 * notify-send is often absent on NixOS; fall back to the raw D-Bus call.
 * Never shell out with interpolated text: spawn with an argv array.
 */
function desktopNotify(title, body, urgency = 1) {
  const ns = spawnSync("notify-send", ["-a", "herdr", "-u", urgency === 2 ? "critical" : "normal", "-t", "8000", title, body], { stdio: "ignore" });
  if (ns.error == null && ns.status === 0) return true;

  const dbus = spawnSync("dbus-send", [
    "--session", "--type=method_call",
    "--dest=org.freedesktop.Notifications",
    "/org/freedesktop/Notifications",
    "org.freedesktop.Notifications.Notify",
    "string:herdr", "uint32:0", "string:",
    `string:${title}`, `string:${body}`,
    "array:string:", "dict:string:string:", "int32:8000",
  ], { stdio: "ignore" });
  if (dbus.error == null && dbus.status === 0) return true;

  log(`notification dropped (no notify-send/dbus-send): ${title}`);
  return false;
}

const mode = process.argv[2] ?? "event";

if (mode === "enable") { setEnabled(true); process.exit(0); }
if (mode === "disable") { setEnabled(false); process.exit(0); }
if (mode === "toggle") { setEnabled(!enabled()); process.exit(0); }

// ── event ──
if (!enabled()) {
  log("event ignored (disabled)");
  process.exit(0);
}

const event = readJsonEnv("HERDR_PLUGIN_EVENT_JSON");
const context = readJsonEnv("HERDR_PLUGIN_CONTEXT_JSON");
const { status, pane, title, agent } = extract(event, context);

log(`event ${pane} → ${status || "(none)"} ${agent}`);

// Only these two states deserve interrupting a human. `idle`/`working` do not.
if (status === "blocked") {
  desktopNotify("herdr: 权限申请待处理", `${pane}${agent ? ` (${agent})` : ""}${title ? ` — ${title}` : ""}`, 2);
  process.exit(0);
}

if (status === "done") {
  desktopNotify("herdr: agent 完成", `${pane}${agent ? ` (${agent})` : ""}${title ? ` — ${title}` : ""}`, 1);
  process.exit(0);
}

process.exit(0);