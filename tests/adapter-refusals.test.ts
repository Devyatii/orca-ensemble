// Two Orca refusals the adapter must absorb: a launch refused for its effort is retried without the effort (the model
// stays), and mail to a chat that belongs to an Orca bot is resent as a question, with unknown failures logged. Also the
// terminal that mail is sent from, and what is logged of a member terminal found gone.
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrcaAdapter, launchRefusal, senderCommand, type OrcaWorker } from "../src/worker/adapter";
import { workedFor } from "../src/worker/collab";

const worker: OrcaWorker = {
  api: { major: 1, minor: 9 },
  host: { call: async <T,>() => ({}) as T, has: () => true },
  commands: { register: () => ({ dispose() {} }) },
  events: { on: () => ({ dispose() {} }) },
  hooks: { on: () => ({ dispose() {} }) },
  panels: { handle: () => ({ dispose() {} }), post() {} },
  storage: { get: async () => null, set: async () => undefined },
  settings: { get: async () => null },
  log() {},
};

const effortRefusal = "Agent opencode model aihub-glm/glm-5.4 does not support effort xhigh.";
const zcodeRefusal = "Agent zcode does not support launch-time model selection. Omit --model to run the model from its own config.";
const botRefusal = "A bot takes --type question (it answers you), --type handoff (it takes over the job) or --type status (information with no job), so send it again as one of those.";

afterEach(() => vi.restoreAllMocks());

describe("a launch refused for its effort", () => {
  function launchOrca(refuse: (args: string[]) => string | null) {
    const adapter = new OrcaAdapter(worker);
    const calls: string[][] = [];
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      calls.push(args);
      const message = refuse(args);
      if (message) throw new Error(message);
      return { outcome: { kind: "terminal", handle: "term_1" } };
    }) as never);
    return { adapter, calls };
  }

  it("knows the refusal", () => {
    expect(launchRefusal(effortRefusal)).toBe("effort");
  });

  it("retries without the effort, keeps the model and says so", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--effort") ? effortRefusal : null));
    const started = await adapter.launch({ path: "/repo", agent: "opencode", model: "aihub-glm/glm-5.4", effort: "xhigh", prompt: "the task" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--model");
    expect(calls[1]).not.toContain("--effort");
    expect(started.note).toBe("effort");
  });

  it("still drops the model when the retry is refused for it", async () => {
    const { adapter, calls } = launchOrca((args) => (args.includes("--effort") ? effortRefusal : args.includes("--model") ? zcodeRefusal : null));
    const started = await adapter.launch({ path: "/repo", agent: "opencode", model: "m", effort: "xhigh", prompt: "the task" });
    expect(calls).toHaveLength(3);
    expect(calls[2]).not.toContain("--model");
    expect(started.note).toBe("model");
  });
});

describe("a launch refused for its model outside a chat", () => {
  const dshRefusal = "Agent dsh only supports --model and --effort in chat mode.";
  it("retries as a chat without the effort when the chat refuses the effort, and keeps the model", async () => {
    const adapter = new OrcaAdapter(worker);
    const calls: string[][] = [];
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      calls.push(args);
      if (args.includes("terminal") || !args.includes("chat")) throw new Error(dshRefusal);
      if (args.includes("--effort")) throw new Error(effortRefusal);
      return { outcome: { kind: "structured", handle: "structured-agent-session-s1" } };
    }) as never);
    const started = await adapter.launch({ path: "/repo", agent: "dsh", model: "m", effort: "high", prompt: "the task", chatPrompt: "chat task" });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("chat");
    expect(calls[2]).toContain("--model");
    expect(calls[2]).not.toContain("--effort");
    expect(started.surface).toBe("chat");
    expect(started.note).toBe("chat");
  });
});

describe("mail to a chat that belongs to a bot", () => {
  function mailOrca(fail: (args: string[]) => (Error & { code?: string }) | null) {
    const adapter = new OrcaAdapter(worker);
    const sends: string[][] = [];
    adapter.chatHome = () => "/repo";
    (adapter as unknown as { sender: () => Promise<string> }).sender = async () => "term_sender";
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      sends.push(args);
      const error = fail(args);
      if (error) throw error;
      return { ok: true };
    }) as never);
    return { adapter, sends };
  }
  const refusal = (message: string, code: string) => Object.assign(new Error(message), { code });

  it("resends once as a question when the bot refuses an untyped message", async () => {
    const { adapter, sends } = mailOrca((args) => (args.includes("--type") ? null : refusal(botRefusal, "runtime_error")));
    expect(await adapter.mail("chat:session-1", "[x] hello")).toBe(true);
    expect(sends).toHaveLength(2);
    expect(sends[0]).not.toContain("--type");
    expect(sends[1]!.slice(-2)).toEqual(["--type", "question"]);
  });

  it("logs a failure with a code it does not handle", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { adapter } = mailOrca(() => refusal("boom", "runtime_error"));
    expect(await adapter.mail("chat:session-1", "hello")).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toMatch(/^\[ensemble\].*runtime_error.*boom/);
  });

  it("keeps the gone-chat handling and does not log it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { adapter } = mailOrca(() => refusal("no such session", "session_not_found"));
    expect(await adapter.mail("chat:session-1", "hello")).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});

// #32: Orca types the Ensemble terminal's command into the terminal's own shell, which on Windows is PowerShell by
// default: there printf, exec and tail don't exist, and the terminal opened on an error.
describe("the Ensemble terminal mail to chats is sent from", () => {
  it("starts with one echo on Windows, which PowerShell, cmd and Git Bash all run", () => {
    const command = senderCommand("win32");
    expect(command).toMatch(/^echo '[^'\n]+'$/);
    expect(command).not.toMatch(/printf|exec|tail|\/dev\/null|;\s*exec/);
    expect(command).toContain("Ensemble: this terminal carries team messages");
    expect(command).toContain("Ensemble：这个终端");
  });

  it("stays a quiet POSIX command on macOS and Linux", () => {
    for (const os of ["darwin", "linux"] as const) {
      const command = senderCommand(os);
      expect(command).toMatch(/^printf '%b\n' '[^']+'; exec tail -f \/dev\/null$/);
      expect(command).toContain("Ensemble: this terminal carries team messages");
    }
  });

  it("is what the adapter creates the terminal with", async () => {
    const adapter = new OrcaAdapter(worker);
    adapter.chatHome = () => "/repo";
    const calls: string[][] = [];
    vi.spyOn(adapter, "runCli").mockImplementation((async (args: string[]) => {
      calls.push(args);
      return args[1] === "create" ? { terminal: { handle: "term_sender" } } : { ok: true };
    }) as never);
    expect(await adapter.mail("chat:session-1", "hello")).toBe(true);
    const create = calls.find((args) => args[0] === "terminal" && args[1] === "create")!;
    expect(create[create.indexOf("--command") + 1]).toBe(senderCommand());
  });
});

describe("a member terminal found gone", () => {
  const shown = (terminal: unknown) => {
    const adapter = new OrcaAdapter(worker);
    vi.spyOn(adapter, "runCli").mockResolvedValue({ terminal } as never);
    return adapter;
  };

  it("keeps what Orca said of it, for the plugin's log", async () => {
    const closed = shown({ orphaned: true, connected: false, exitCause: { kind: "operator_close" } });
    expect(await closed.terminalAlive("term_a")).toBe(false);
    expect(closed.goneReason("term_a")).toBe("terminal show: exit cause operator_close");

    const orphaned = shown({ orphaned: true, connected: false });
    expect(await orphaned.terminalAlive("term_b")).toBe(false);
    expect(orphaned.goneReason("term_b")).toBe("terminal show: orphaned true, connected false");

    const missing = new OrcaAdapter(worker);
    vi.spyOn(missing, "runCli").mockRejectedValue(Object.assign(new Error("Terminal not found"), { code: "terminal_not_found" }));
    expect(await missing.terminalAlive("term_c")).toBe(false);
    expect(missing.goneReason("term_c")).toBe("terminal show: terminal_not_found: Terminal not found");
  });

  it.each([
    ["runtime_unavailable", "The process that last served this profile has exited"],
    [undefined, "The orca CLI was not found"],
    ["terminal_handle_stale", "The handle does not belong to this runtime"],
    ["unknown_command", "Unknown command"],
  ])("does not infer that an agent is gone from %s", async (code, message) => {
    const adapter = new OrcaAdapter(worker);
    vi.spyOn(adapter, "runCli").mockRejectedValue(Object.assign(new Error(message), { code }));
    expect(await adapter.terminalAlive("term_live")).toBe(true);
    expect(adapter.goneReason("term_live")).toBeNull();
  });

  it("has no reason while it runs", async () => {
    const live = shown({ orphaned: false, connected: true });
    expect(await live.terminalAlive("term_d")).toBe(true);
    expect(live.goneReason("term_d")).toBeNull();
  });

  it("says how long the member had worked", () => {
    const at = Date.parse("2026-12-13T10:00:00Z");
    expect(workedFor("2026-12-13T09:59:18Z", at)).toBe("42 s");
    expect(workedFor("2026-12-13T09:50:12Z", at)).toBe("9.8 min");
    expect(workedFor("not a date", at)).toBe("an unknown time");
  });

  it("says how long it has been silent only when Orca saw it print, counting what the plugin typed into it (#37)", async () => {
    const silent = shown({ connected: true, lastOutputAt: Date.now() - 90_000 });
    expect(await silent.quietFor("term_e")).toBeGreaterThanOrEqual(90_000);
    silent.noteWorking("term_e");
    expect(await silent.quietFor("term_e")).toBeLessThan(1_000);
    // No output since Orca attached the terminal, an Orca that doesn't say, a lost connection, a chat: unknown.
    expect(await shown({ connected: true, lastOutputAt: null }).quietFor("term_f")).toBeNull();
    expect(await shown({ connected: true }).quietFor("term_f")).toBeNull();
    expect(await shown({ connected: false, lastOutputAt: Date.now() - 90_000 }).quietFor("term_f")).toBeNull();
    expect(await shown({ connected: true, lastOutputAt: Date.now() - 90_000 }).quietFor("structured-agent-session-1")).toBeNull();
  });
});
