"use strict";

// src/cli/orca-ensemble.ts
var import_node_fs = require("node:fs");
var import_node_net = require("node:net");
var import_node_os = require("node:os");
var import_node_path = require("node:path");

// src/shared/paths.ts
var import_node_crypto = require("node:crypto");
function rootKey(pluginRoot2) {
  return (0, import_node_crypto.createHash)("sha256").update(pluginRoot2).digest("hex").slice(0, 12);
}
function folderKey(pluginRoot2, os) {
  return rootKey(os === "win32" ? pluginRoot2.toLowerCase() : pluginRoot2);
}
function socketPath(pluginRoot2, os = process.platform) {
  if (os === "win32") return `\\\\.\\pipe\\orca-ensemble-${folderKey(pluginRoot2, os)}`;
  return `/tmp/orca-ensemble-${folderKey(pluginRoot2, os)}.sock`;
}

// src/cli/orca-ensemble.ts
function pluginRoot() {
  try {
    return (0, import_node_fs.realpathSync)((0, import_node_path.join)((0, import_node_path.dirname)((0, import_node_fs.realpathSync)(process.argv[1] ?? __filename)), ".."));
  } catch {
    return null;
  }
}
function socketOf(named) {
  if (named) return named;
  if (process.env.ORCA_ENSEMBLE_SOCKET) return process.env.ORCA_ENSEMBLE_SOCKET;
  const root = pluginRoot();
  const own = root ? socketPath(root) : null;
  if (own && (0, import_node_fs.existsSync)(own)) return own;
  try {
    const current = JSON.parse((0, import_node_fs.readFileSync)((0, import_node_path.join)((0, import_node_os.homedir)(), ".orca-ensemble", "current.json"), "utf8"));
    if (typeof current.socket === "string" && (0, import_node_fs.existsSync)(current.socket)) return current.socket;
  } catch {
  }
  return own;
}
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => text += chunk);
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}
function send(path, request, timeoutMs) {
  return new Promise((resolve) => {
    const socket = (0, import_node_net.connect)(path);
    let buffer = "";
    let connected = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish("dropped"));
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}
`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, end)));
      } catch {
        finish({ text: "The plugin sent an answer that is not JSON.", isError: true });
      }
    });
    socket.on("error", () => finish(connected ? "dropped" : "unreachable"));
    socket.on("close", () => finish(connected ? "dropped" : "unreachable"));
  });
}
async function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  let named;
  const args = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--json") continue;
    if (item === "--socket" && index + 1 < argv.length) {
      named = argv[++index];
      continue;
    }
    if (item.startsWith("--socket=")) {
      named = item.slice("--socket=".length);
      continue;
    }
    args.push(item);
  }
  const command = args.shift() ?? "help";
  const dash = args.indexOf("-");
  if (dash >= 0) args.splice(dash, 1, (await readStdin()).trim());
  const path = socketOf(named);
  const valueOf = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? Number(args[at + 1]) : Number.NaN;
  };
  const asked = Number.isFinite(valueOf("--timeout")) ? valueOf("--timeout") : valueOf("--wait");
  const timeoutMs = ((Number.isFinite(asked) && asked > 0 ? asked : 540) + 120) * 1e3;
  const request = { command, input: { args }, terminalId: null, workspaceId: null, userDataPath: process.env.ORCA_USER_DATA_PATH ?? null, cwd: process.cwd(), client: true };
  const answer = path ? await send(path, request, timeoutMs) : "unreachable";
  if (answer === "unreachable") {
    const message = "orca-ensemble: Orca with the Ensemble plugin is not running (open Orca and enable the plugin in Settings \u2192 Plugins).";
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}
` : `${message}
`);
    return 2;
  }
  if (answer === "dropped") {
    const message = `orca-ensemble: the plugin stopped answering during "${command}" (Orca may have reloaded it). Check with \`orca-ensemble sessions\` before trying again.`;
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}
` : `${message}
`);
    return 3;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: !answer.isError, ...answer.data ?? { text: answer.text } }, null, 2)}
`);
  else (answer.isError ? process.stderr : process.stdout).write(answer.text.endsWith("\n") ? answer.text : `${answer.text}
`);
  return answer.isError ? 1 : 0;
}
main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`orca-ensemble: ${String(error)}
`);
    process.exit(1);
  }
);
