// How `orca-ensemble` and `agent-team` find the running plugin from any shell: the plugin writes where it listens
// (current.json), and the commands installed in ~/.local/bin read it, so they keep working when an update moves the
// plugin's folder.
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TEAM_BIN } from "../shared/modes";
import { currentFile } from "../shared/paths";
import { CLIENT_BIN } from "./client";

export { currentFile };

/** Records the running plugin: its socket, its `orca-ensemble` and `agent-team`, and a Node to run them with (Orca's own, as Node). */
export function writeCurrent(home: string, info: { socket: string; pluginRoot: string; node: string; pid: number }): void {
  const file = currentFile(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${info.pid}.tmp`;
  const record = { socket: info.socket, bin: join(info.pluginRoot, "bin", CLIENT_BIN), team: join(info.pluginRoot, "bin", TEAM_BIN), node: info.node, pluginRoot: info.pluginRoot, pid: info.pid, startedAt: new Date().toISOString() };
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** Removes the record when this process wrote it (a newer plugin's stays). */
export function removeCurrent(home: string, pid: number): void {
  try {
    const file = currentFile(home);
    if ((JSON.parse(readFileSync(file, "utf8")) as { pid?: number }).pid === pid) unlinkSync(file);
  } catch {
    // Not ours, or gone.
  }
}

/** The script installed as ~/.local/bin/orca-ensemble. */
export const CLIENT_SCRIPT = [
  "#!/bin/sh",
  "# Installed by the Ensemble plugin for Orca: runs the orca-ensemble command of the plugin Orca is running now.",
  'info="$HOME/.orca-ensemble/current.json"',
  'field() { sed -n "s/.*\\"$1\\": *\\"\\([^\\"]*\\)\\".*/\\1/p" "$info" 2>/dev/null | head -n 1; }',
  "bin=$(field bin)",
  'if [ -z "$bin" ] || [ ! -x "$bin" ]; then',
  '  echo "orca-ensemble: Orca with the Ensemble plugin is not running (open Orca and enable the plugin)." >&2',
  "  exit 2",
  "fi",
  'ORCA_ENSEMBLE_SOCKET="${ORCA_ENSEMBLE_SOCKET:-$(field socket)}" AGENT_TEAM_NODE="${AGENT_TEAM_NODE:-$(field node)}" exec "$bin" "$@"',
  "",
].join("\n");

/** The script installed as ~/.local/bin/agent-team. A chat has no PATH from the launch hook, so its first message names
 * this stable path; the script runs the plugin's own `agent-team` (see `team` in current.json) whichever version runs. */
export const TEAM_SCRIPT = [
  "#!/bin/sh",
  "# Installed by the Ensemble plugin for Orca: runs the agent-team command of the plugin Orca is running now.",
  'info="$HOME/.orca-ensemble/current.json"',
  'field() { sed -n "s/.*\\"$1\\": *\\"\\([^\\"]*\\)\\".*/\\1/p" "$info" 2>/dev/null | head -n 1; }',
  "team=$(field team)",
  '[ -n "$team" ] || team="$(dirname "$(field bin)")/agent-team"',
  'if [ ! -x "$team" ]; then',
  '  echo "agent-team: Orca with the Ensemble plugin is not running (open Orca and enable the plugin)." >&2',
  "  exit 2",
  "fi",
  'AGENT_TEAM_SOCKET="${AGENT_TEAM_SOCKET:-$(field socket)}" AGENT_TEAM_NODE="${AGENT_TEAM_NODE:-$(field node)}" exec "$team" "$@"',
  "",
].join("\n");

/** Writes ~/.local/bin/orca-ensemble; returns its path. */
export function installClientCommand(home: string): string {
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, CLIENT_BIN);
  writeFileSync(path, CLIENT_SCRIPT, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

/** Writes ~/.local/bin/agent-team; returns its path. POSIX only (Windows chats get the plugin's full path in the prompt). */
export function installAgentTeamCommand(home: string): string {
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, TEAM_BIN);
  writeFileSync(path, TEAM_SCRIPT, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}
