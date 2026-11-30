// `orca-ensemble`: drives the Ensemble plugin in Orca from any shell, for other agents and people (see
// worker/client.ts for the commands). It sends one request to the plugin's worker over its socket and prints the answer.
//   orca-ensemble <command> [arguments] [--json]      orca-ensemble help
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { socketPath } from "../shared/paths";

function pluginRoot(): string | null {
  try {
    return realpathSync(join(dirname(realpathSync(process.argv[1] ?? __filename)), ".."));
  } catch {
    return null;
  }
}

/** The worker's socket: the one named, else this plugin folder's, else the one the running plugin wrote down. */
function socketOf(named: string | undefined): string | null {
  if (named) return named;
  if (process.env.ORCA_ENSEMBLE_SOCKET) return process.env.ORCA_ENSEMBLE_SOCKET;
  const root = pluginRoot();
  const own = root ? socketPath(root) : null;
  if (own && existsSync(own)) return own;
  try {
    const current = JSON.parse(readFileSync(join(homedir(), ".orca-ensemble", "current.json"), "utf8")) as { socket?: unknown };
    if (typeof current.socket === "string" && existsSync(current.socket)) return current.socket;
  } catch {
    // No running plugin wrote one.
  }
  return own;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

function send(path: string, request: unknown, timeoutMs: number): Promise<{ text: string; isError: boolean; data?: unknown } | "unreachable" | "dropped"> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let buffer = "";
    let connected = false;
    let settled = false;
    const finish = (value: { text: string; isError: boolean; data?: unknown } | "unreachable" | "dropped") => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish("dropped"));
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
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

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  let named: string | undefined;
  const args: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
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
  // `-` reads the rest (a long request or message) from stdin.
  const dash = args.indexOf("-");
  if (dash >= 0) args.splice(dash, 1, (await readStdin()).trim());
  const path = socketOf(named);
  // `wait` and `start --wait` may take as long as asked, and a little longer.
  const valueOf = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? Number(args[at + 1]) : Number.NaN;
  };
  const asked = Number.isFinite(valueOf("--timeout")) ? valueOf("--timeout") : valueOf("--wait");
  const timeoutMs = ((Number.isFinite(asked) && asked > 0 ? asked : 540) + 120) * 1000;
  const request = { command, input: { args }, terminalId: null, workspaceId: null, userDataPath: process.env.ORCA_USER_DATA_PATH ?? null, cwd: process.cwd(), client: true };
  const answer = path ? await send(path, request, timeoutMs) : "unreachable";
  if (answer === "unreachable") {
    const message = "orca-ensemble: Orca with the Ensemble plugin is not running (open Orca and enable the plugin in Settings → Plugins).";
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}\n` : `${message}\n`);
    return 2;
  }
  if (answer === "dropped") {
    const message = `orca-ensemble: the plugin stopped answering during "${command}" (Orca may have reloaded it). Check with \`orca-ensemble sessions\` before trying again.`;
    process.stderr.write(json ? `${JSON.stringify({ ok: false, error: message })}\n` : `${message}\n`);
    return 3;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: !answer.isError, ...((answer.data as object | undefined) ?? { text: answer.text }) }, null, 2)}\n`);
  else (answer.isError ? process.stderr : process.stdout).write(answer.text.endsWith("\n") ? answer.text : `${answer.text}\n`);
  return answer.isError ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`orca-ensemble: ${String(error)}\n`);
    process.exit(1);
  },
);
