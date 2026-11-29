// Where the plugin keeps its state and how it reaches the agents' shell command. The worker and the `agent-team` command
// derive the same socket and data folder from the plugin folder, so they find each other without configuration.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

/** A short stable id for a plugin folder: a dev folder and an installed copy keep separate state. */
export function rootKey(pluginRoot: string): string {
  return createHash("sha256").update(pluginRoot).digest("hex").slice(0, 12);
}

/**
 * The id of a plugin folder as this platform sees it. Windows paths ignore case, and the worker and a command can spell
 * the folder differently (realpath keeps the caller's case), so there it is the id of the folder in lower case.
 */
function folderKey(pluginRoot: string, os: NodeJS.Platform): string {
  return rootKey(os === "win32" ? pluginRoot.toLowerCase() : pluginRoot);
}

/**
 * The local socket the worker serves `agent-team` on: a Unix socket in /tmp, short since socket paths are capped near
 * 104 bytes; on Windows a named pipe, which is what Node serves a local socket as there.
 */
export function socketPath(pluginRoot: string, os: NodeJS.Platform = process.platform): string {
  if (os === "win32") return `\\\\.\\pipe\\orca-ensemble-${folderKey(pluginRoot, os)}`;
  return `/tmp/orca-ensemble-${folderKey(pluginRoot, os)}.sock`;
}

/** The file Orca ships its CLI as: a shell script on macOS and Linux, a native launcher on Windows. */
export function orcaCliName(os: NodeJS.Platform = process.platform): string {
  return os === "win32" ? "orca.exe" : "orca";
}

/**
 * What to say when Windows refuses a command line as too long: it caps one near 32,000 characters, a long prompt
 * included, and Node throws ENAMETOOLONG before the call starts. Null for any other error.
 */
export function commandLineTooLong(error: { code?: unknown } | null | undefined, os: NodeJS.Platform = process.platform): string | null {
  return os === "win32" && error?.code === "ENAMETOOLONG" ? "The prompt is too long for a Windows command line (about 32,000 characters at most); shorten it." : null;
}

/**
 * The last part of a path: at `/`; on Windows at `\` too, since Orca gives Windows paths with either, and past a
 * trailing separator (`C:\repo\` is `repo`, `C:\` is `C:`).
 */
export function baseName(path: string, os: NodeJS.Platform = process.platform): string {
  if (os === "win32") return path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return path.split("/").pop() ?? "";
}

/**
 * Whether a Windows workspace path is inside WSL: `\\wsl.localhost\…` or `\\wsl$\…`, also as a device path
 * (`\\?\UNC\wsl$\…`, `\\.\UNC\…`), with either separator, in any case.
 * Orca's plugin guide asks a launch hook to leave those launches alone: the desktop's paths and the worker's pipe mean
 * nothing in Linux, so agents there get no `agent-team`. Only for Windows paths: on macOS and Linux `//wsl.localhost/…`
 * is a local path.
 */
export function isWslPath(path: string | null | undefined): boolean {
  return !!path && /^\\\\(?:[.?]\\UNC\\)?wsl(?:\.localhost|\$)\\/i.test(path.replace(/\//g, "\\"));
}

/** The plugin's state: sessions, runs, the agents' instruction files. */
export function dataDir(pluginRoot: string, os: NodeJS.Platform = process.platform): string {
  return join(homedir(), ".orca-ensemble", folderKey(pluginRoot, os));
}

/** Environment the plugin gives every agent Orca launches, so `agent-team` works in its shell. */
export const ENV = {
  socket: "AGENT_TEAM_SOCKET",
  bin: "AGENT_TEAM_BIN",
  node: "AGENT_TEAM_NODE",
} as const;
