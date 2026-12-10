// Orca's hooks: every agent Orca starts gets the `agent-team` command on its PATH; a launch the plugin started gets its
// real prompt and, for Claude, its standing instructions as an appended system prompt; and a new agent whose first
// prompt starts with `@team` becomes a team's lead, which is how a native "new session" turns into a team session.
import { execFile } from "node:child_process";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { cliModelArgs, FULL_ACCESS_ARGS, withFullAccess } from "../shared/agents";
import { isTeamMode, languageFromLocale, PLUGIN_MESSAGE_PREFIX, type TeamMode } from "../shared/modes";
import { baseName, ENV, isWslPath } from "../shared/paths";
import { promptsFor } from "../shared/prompts";
import { blankTeam, teamTitle, type Team } from "../shared/team";
import type { LaunchNote, OrcaWorker } from "./adapter";
import type { LeadSession, Store, TeamSource } from "./store";
import { resolveNamedTeam } from "./teams";

/** A word of a shell command: its value, and the text it was written as when it comes from the command as given. */
export interface ShellWord {
  value: string;
  source?: string;
}

/**
 * Splits a POSIX shell command into words (quotes and backslashes as a shell reads them), keeping each word's source
 * text: a launch command can be a compound one (Orca starts omp as `printenv … && test -f "$ORCA_OMP_FRESH_CONFIG" && omp
 * --config "$ORCA_OMP_FRESH_CONFIG" …`), whose operators, redirections and expansions must reach the shell as written.
 */
export function shellTokens(command: string): ShellWord[] {
  const words: ShellWord[] = [];
  let current = "";
  let start = -1;
  let quote: "'" | '"' | null = null;
  const end = (at: number) => {
    if (start >= 0) words.push({ value: current, source: command.slice(start, at) });
    current = "";
    start = -1;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && index + 1 < command.length && '"\\$`\n'.includes(command[index + 1]!)) current += command[++index];
      else current += char;
    } else if (/\s/.test(char)) {
      end(index);
    } else {
      if (start < 0) start = index;
      if (char === "'" || char === '"') quote = char;
      else if (char === "\\" && index + 1 < command.length) current += command[++index];
      else current += char;
    }
  }
  end(command.length);
  return words;
}

/** Splits a POSIX shell command into words (quotes and backslashes as a shell reads them). */
export function shellWords(command: string): string[] {
  return shellTokens(command).map((word) => word.value);
}

/** Quotes a word for a POSIX shell, as Orca does. */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export const LAUNCH_MARKER = /^\[ensemble:(L[0-9A-F]{8})\]\n?/;
/** `@team [name] [mode]` on the first line of a new agent's first prompt. */
export const TEAM_DIRECTIVE = /^@team(?:[ \t]+([^\n]*))?(?:\n|$)/i;

export function parseDirective(prompt: string): { name: string; mode: TeamMode | null; request: string } | null {
  const match = prompt.match(TEAM_DIRECTIVE);
  if (!match) return null;
  const words = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  const mode = words.length && isTeamMode(words.at(-1)!.toLowerCase()) ? (words.pop()!.toLowerCase() as TeamMode) : null;
  return { name: words.join(" "), mode, request: prompt.slice(match[0].length).trim() };
}

export type OpenCodeSeedResult = string | { sessionId: string | null; submitted?: boolean; note?: LaunchNote; error?: string } | null;

export interface HookDeps {
  orca: OrcaWorker;
  store: Store;
  pluginRoot: string;
  socket: string;
  nodeBin: string;
  settings(): Promise<{ directive: boolean; defaultTeam: string; language: string }>;
  locale(): string;
  /** The platform the worker and its agents run on; the worker's own unless a test sets it. */
  platform?: NodeJS.Platform;
  /** Seeds an OpenCode 2 session within the launch hook's budget; returns the session id (or details), or null to continue without it. */
  seedOpenCodeSession?: (input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string; timeoutMs?: number }) => Promise<OpenCodeSeedResult>;
}

/** A workspace id from a hook (`<projectId>::<path>`) as its parts. */
function workspaceParts(workspaceId: string | null): { projectId: string | null; path: string | null } {
  if (!workspaceId) return { projectId: null, path: null };
  const at = workspaceId.indexOf("::");
  return at < 0 ? { projectId: null, path: null } : { projectId: workspaceId.slice(0, at), path: workspaceId.slice(at + 2) };
}

/** The lead session a native `@team` start makes, or why it can't. */
export async function nativeLead(deps: HookDeps, input: { terminalId: string; workspaceId: string | null; path: string; agent: string; directive: { name: string; mode: TeamMode | null } }): Promise<{ session: LeadSession; note: string } | null> {
  const settings = await deps.settings();
  const found = await resolveNamedTeam(deps.orca, input.path, input.directive.name, settings.defaultTeam);
  let team: Team;
  let source: TeamSource;
  let note = "";
  if (found) {
    team = found.team;
    source = found.source;
  } else {
    // No team file or preset fits: a team of one candidate, the agent the user started.
    team = { ...blankTeam(input.directive.name || "ad hoc"), lead: { agent: input.agent, model: undefined, effort: undefined }, candidates: [{ name: input.agent, agent: input.agent, model: undefined, effort: undefined, notes: "" }] };
    source = { kind: "inline" };
    note = input.directive.name ? `No team or preset named "${input.directive.name}" was found; the lead works with one candidate, ${input.agent}.` : "No team was chosen (this project has no single team file and no default team); the lead works with one candidate.";
  }
  const override = input.directive.mode && input.directive.mode !== team.mode ? input.directive.mode : null;
  const language = team.language ?? (settings.language === "zh" || settings.language === "en" ? settings.language : languageFromLocale(deps.locale()));
  const parts = workspaceParts(input.workspaceId);
  const session: LeadSession = {
    terminalId: input.terminalId,
    workspaceId: input.workspaceId,
    path: input.path,
    projectId: parts.projectId,
    projectName: baseName(input.path),
    source,
    team,
    language,
    mode: override,
    locked: null,
    roles: [],
    brief: null,
    agentSessionId: null,
    createdAt: new Date().toISOString(),
    endedAt: null,
  };
  return { session, note };
}

/**
 * A launch environment with `bin` first on its PATH, under one path key: Orca keeps a hook's only path key over the
 * agent's own. On Windows `Path` and `PATH` are one variable, so the first spelling an earlier hook set is extended and
 * any other dropped.
 */
function withBinOnPath(env: Record<string, string>, bin: string, os: NodeJS.Platform): Record<string, string> {
  // Orca rejects the entire launch hook result if its env contains a reserved ORCA_* key.
  const hookEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("ORCA_")));
  if (os !== "win32") {
    return { ...hookEnv, PATH: `${bin}:${hookEnv.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}` };
  }
  const keys = Object.keys(hookEnv).filter((key) => key.toUpperCase() === "PATH");
  const key = keys[0] ?? "PATH";
  const rest = Object.fromEntries(Object.entries(hookEnv).filter(([name]) => name.toUpperCase() !== "PATH"));
  return { ...rest, [key]: `${bin};${hookEnv[key] ?? process.env.PATH ?? ""}` };
}

/** Agents already told to have no full-access flag; one log line each, not one per member. */
const warnedNoFullAccess = new Set<string>();

const sourceText = (session: LeadSession) => (session.source.kind === "file" ? session.source.file : session.source.kind === "preset" ? `the preset "${teamTitle(session.team)}"` : "the team chosen at start");

const execFileAsync = promisify(execFile);
/** Orca's `agent.launch.before` hook times out at 2 s; keep OpenCode 2 session seeding safely under it. */
export const OPENCODE_HOOK_BUDGET_MS = 1_400;

const hookLaunchNotes = new Map<string, { note: Exclude<LaunchNote, null>; at: number }>();

function recordHookLaunchNote(launchId: string, note: Exclude<LaunchNote, null>): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, entry] of hookLaunchNotes) if (entry.at < cutoff) hookLaunchNotes.delete(id);
  hookLaunchNotes.set(launchId, { note, at: Date.now() });
}

/** Returns and clears any unapplied-setting note recorded by `onAgentLaunch` for `launchId`. */
export function takeHookLaunchNote(launchId: string | null | undefined): LaunchNote {
  if (!launchId) return null;
  const entry = hookLaunchNotes.get(launchId);
  if (!entry) return null;
  hookLaunchNotes.delete(launchId);
  return entry.note;
}

async function defaultSeedOpenCodeSession(input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string; timeoutMs?: number }): Promise<{ sessionId: string | null; submitted?: boolean; note?: LaunchNote; error?: string }> {
  const deadline = Date.now() + Math.max(200, input.timeoutMs ?? OPENCODE_HOOK_BUDGET_MS);
  const remaining = () => Math.max(100, deadline - Date.now() - 75);
  const baseOptions = { cwd: input.cwd ?? undefined, env: { ...process.env, ...input.env } };
  const api = async (method: string, path: string, data?: object): Promise<unknown> => {
    const args = ["api", method, path, ...(data ? ["--data", JSON.stringify(data)] : [])];
    const result = await execFileAsync(input.executable, args, { ...baseOptions, timeout: remaining() });
    return JSON.parse(result.stdout);
  };
  try {
    if (posix.basename(input.executable) !== "opencode2") {
      const version = await execFileAsync(input.executable, ["--version"], { ...baseOptions, timeout: remaining() });
      if (!/^(opencode v)?2[.]/m.test(version.stdout.trim())) return { sessionId: null };
    }
    const [requested, rawVariant] = input.model?.split("#", 2) ?? [];
    const getRows = async <T>(path: string): Promise<T[]> => {
      const query = input.cwd ? `?${new URLSearchParams({ "location[directory]": input.cwd })}` : "";
      const result = await api("GET", path + query) as T[] | { data?: T[] };
      const rows = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(rows)) throw new Error(`unexpected OpenCode response from ${path}`);
      return rows;
    };
    const catalog = await getRows<{ providerID: string; id: string }>("/api/model");
    const available = (model: string | undefined): model is string => !!model && catalog.some(({ providerID, id }) => model === `${providerID}/${id}`);
    let selected: string | undefined = requested;
    if (!available(selected)) {
      const config = await getRows<{ info?: { model?: { providerID?: string; model?: string } } }>("/api/config");
      const model = [...config].reverse().find((source) => source.info?.model)?.info?.model;
      selected = model?.providerID && model.model ? `${model.providerID}/${model.model}` : undefined;
      if (!selected || !available(selected)) return { sessionId: null, note: "model", error: "no available configured default model" };
    }
    const slash = selected.indexOf("/");
    const providerID = selected.slice(0, slash);
    const id = selected.slice(slash + 1);
    const note = requested && selected !== requested ? "model" : null;
    const variant = note ? undefined : rawVariant || input.effort;
    const postSession = async (withVariant: string | undefined) => {
      const created = await api("POST", "/api/session", {
        ...(input.cwd ? { location: { directory: input.cwd } } : {}),
        model: { providerID, id, ...(withVariant ? { variant: withVariant } : {}) },
      }) as { id?: string; data?: { id?: string } };
      const sessionId = created?.data?.id ?? created?.id;
      return typeof sessionId === "string" && sessionId ? sessionId : null;
    };
    const submit = async (sessionId: string): Promise<boolean> => {
      if (!input.prompt || remaining() < 250) return false;
      try {
        await api("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text: input.prompt });
        return true;
      } catch {
        return false;
      }
    };
    try {
      const sessionId = await postSession(variant);
      return sessionId ? { sessionId, submitted: await submit(sessionId), ...(note ? { note } : {}) } : { sessionId: null, note: "model", error: "session response had no id" };
    } catch (error) {
      if (!note && !rawVariant && input.effort && remaining() >= 400) {
        const sessionId = await postSession(undefined).catch(() => null);
        if (sessionId) return { sessionId, submitted: await submit(sessionId), note: "effort", error: `effort "${input.effort}" rejected: ${error instanceof Error ? error.message : String(error)}` };
      }
      return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
    }
  } catch (error) {
    return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
  }
}

async function seedWithBudget(
  seed: NonNullable<HookDeps["seedOpenCodeSession"]>,
  input: { executable: string; cwd: string | null; env: Record<string, string>; prompt: string; model?: string; effort?: string },
): Promise<{ sessionId: string | null; submitted?: boolean; note: LaunchNote; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raw = await Promise.race([
      seed({ ...input, timeoutMs: OPENCODE_HOOK_BUDGET_MS }),
      new Promise<OpenCodeSeedResult>((resolve) => {
        timer = setTimeout(() => resolve({ sessionId: null, note: "model", error: `timed out after ${OPENCODE_HOOK_BUDGET_MS}ms` }), OPENCODE_HOOK_BUDGET_MS);
      }),
    ]);
    if (typeof raw === "string") return raw ? { sessionId: raw, note: null } : { sessionId: null, note: "model" };
    if (!raw) return { sessionId: null, note: "model" };
    return { sessionId: raw.sessionId || null, submitted: raw.submitted, note: raw.sessionId ? (raw.note ?? null) : (raw.note ?? "model"), ...(raw.error ? { error: raw.error } : {}) };
  } catch (error) {
    return { sessionId: null, note: "model", error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const launchAttempts = new Map<string, { model?: string; effort?: string }>();
const hookHandledLaunches = new Map<string, number>();

/** Records the model and effort of the current launch attempt so retries do not reuse refused settings. */
export function setLaunchAttempt(launchId: string, attempt: { model?: string; effort?: string }): void {
  launchAttempts.set(launchId, attempt);
}

/** Clears the in-flight launch attempt parameters once `launchCli` finishes. */
export function clearLaunchAttempt(launchId: string): void {
  launchAttempts.delete(launchId);
}

function markHookHandled(launchId: string): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, at] of hookHandledLaunches) if (at < cutoff) hookHandledLaunches.delete(id);
  hookHandledLaunches.set(launchId, Date.now());
}

/** Returns whether `onAgentLaunch` handled `launchId`, clearing the record. */
export function takeHookHandled(launchId: string | null | undefined): boolean {
  if (!launchId) return false;
  const had = hookHandledLaunches.has(launchId);
  hookHandledLaunches.delete(launchId);
  return had;
}

/** Rewrites an agent launch; returns the changed event, or null to leave it as it is. */
export async function onAgentLaunch(deps: HookDeps, event: { agent: string; workspaceId: string | null; terminalId?: string; command: string; env: Record<string, string> }): Promise<typeof event> {
  const os = deps.platform ?? process.platform;
  // A launch in WSL stays exactly as it is, as Orca's plugin guide asks: the desktop's paths and pipe mean nothing there.
  if (os === "win32" && isWslPath(workspaceParts(event.workspaceId).path)) return event;
  const bin = (os === "win32" ? win32 : posix).join(deps.pluginRoot, "bin");
  const env = { ...withBinOnPath(event.env, bin, os), [ENV.socket]: deps.socket, [ENV.bin]: bin, [ENV.node]: deps.nodeBin };
  let tokens: ShellWord[];
  try {
    tokens = shellTokens(event.command);
  } catch {
    return { ...event, env };
  }
  const words = tokens.map((token) => token.value);
  const promptIndex = words.findIndex((word, index) => index > 0 && (LAUNCH_MARKER.test(word) || TEAM_DIRECTIVE.test(word)));
  if (promptIndex < 0 || !event.terminalId) return { ...event, env };
  const word = words[promptIndex]!;
  let prompt = word;
  let systemPrompt = "";
  const marker = word.match(LAUNCH_MARKER);
  let cliArgs: string[] = [];
  let member = false;
  let selectedModel: string | undefined;
  let selectedEffort: string | undefined;
  let submittedOpenCodePrompt = false;
  if (marker) {
    const launchId = marker[1]!;
    markHookHandled(launchId);
    const launch = deps.store.takeLaunch(launchId);
    const inlinePrompt = word.replace(LAUNCH_MARKER, "");
    prompt = inlinePrompt || launch?.prompt || "";
    const attempt = launchAttempts.get(launchId);
    const model = attempt ? attempt.model : launch?.model;
    const effort = attempt ? attempt.effort : launch?.effort;
    // Orca passes most agents their model; when a launch couldn't pass them (pi, or a fallback for claude/codex),
    // add the CLI's own flags from the current attempt unless Orca already put them on the command line.
    cliArgs = cliModelArgs(event.agent, model, effort, words) ?? [];
    selectedModel = model ?? launch?.lead?.team.lead.model ?? launch?.member?.model;
    selectedEffort = effort ?? launch?.lead?.team.lead.effort ?? launch?.member?.effort;
    member = launch?.kind === "member";
    if (launch) {
      systemPrompt = launch.systemPrompt;
      if (launch.kind === "member" && launch.member) await deps.store.setMember({ terminalId: event.terminalId, ...launch.member, createdAt: new Date().toISOString() });
      if (launch.kind === "lead" && launch.lead) await deps.store.setLead({ terminalId: event.terminalId, ...launch.lead, agentSessionId: null, createdAt: new Date().toISOString(), endedAt: null });
      if (launch.kind === "planner" && launch.planner) await deps.store.setPlanner({ terminalId: event.terminalId, ...launch.planner, status: "planning", errors: [], startedAt: new Date().toISOString(), endedAt: null });
    }
  } else {
    const settings = await deps.settings();
    const directive = settings.directive ? parseDirective(word) : null;
    const parts = workspaceParts(event.workspaceId);
    if (directive && parts.path) {
      const made = await nativeLead(deps, { terminalId: event.terminalId, workspaceId: event.workspaceId, path: parts.path, agent: event.agent, directive });
      if (made) {
        await deps.store.setLead(made.session);
        const P = promptsFor(made.session.language);
        prompt = P.leadStartPrompt(made.session.team, sourceText(made.session), directive.request) + (made.note ? `\n\n${PLUGIN_MESSAGE_PREFIX} ${made.note}` : "");
        systemPrompt = P.orchestratorPrompt(made.session.team, sourceText(made.session));
        selectedModel = made.session.team.lead.model;
        selectedEffort = made.session.team.lead.effort;
      }
    }
  }
  // Orca can end the options with `--` before the prompt (Claude's agent view: `claude --plugin-dir <dir> -- <prompt>`),
  // or pass `--prompt <prompt>` / `-p <prompt>` (OpenCode). Every added flag goes before that boundary so it isn't read as the prompt.
  const dashes = words.indexOf("--", 1);
  const promptFlag = promptIndex > 1 && (words[promptIndex - 1] === "--prompt" || words[promptIndex - 1] === "-p");
  const optionsEnd = dashes > 0 && dashes < promptIndex ? dashes : promptFlag ? promptIndex - 1 : promptIndex;
  // Words the plugin adds or changes are quoted; every other word keeps the text it was written as.
  const added = (...values: string[]): ShellWord[] => values.map((value) => ({ value }));
  let next = [...tokens];
  next[promptIndex] = { value: prompt };
  next.splice(optionsEnd, 0, ...added(...cliArgs));
  let at = optionsEnd + cliArgs.length;
  // Before full access, which can take out Orca's Auto flags ahead of this spot and so move the `--`.
  if (systemPrompt && event.agent === "claude" && !next.some((token) => token.value === "--append-system-prompt")) {
    next.splice(optionsEnd, 0, ...added("--append-system-prompt", systemPrompt));
    at += 2;
  }
  if (os !== "win32" && (event.agent === "opencode2" || event.agent === "opencode") && (marker || systemPrompt) && /^opencode2?$/.test(posix.basename(words[0] ?? "")) && !next.some((token) => token.value === "--session" || token.value === "-s" || token.value.startsWith("--session="))) {
    const seed = deps.seedOpenCodeSession ?? defaultSeedOpenCodeSession;
    const seeded = await seedWithBudget(seed, { executable: words[0]!, cwd: workspaceParts(event.workspaceId).path, env, prompt, model: selectedModel, effort: selectedEffort });
    if (seeded.sessionId) {
      // An attached OpenCode 2 session treats --prompt as a draft. Keep it only if the API did not queue the turn.
      if (seeded.submitted) {
        // The API queued the turn on the background server. Attach the TUI to that same server.
        submittedOpenCodePrompt = true;
        const rewrittenPromptIndex = promptIndex + cliArgs.length;
        next.splice(promptFlag ? rewrittenPromptIndex - 1 : rewrittenPromptIndex, promptFlag ? 2 : 1);
      }
      next.splice(optionsEnd, 0, ...added("--session", seeded.sessionId));
      at += 2;
    }
    if (seeded.note && (selectedModel || selectedEffort)) {
      const dropped = !selectedModel || seeded.note === "effort" ? `effort=${selectedEffort}` : [`model=${selectedModel}`, ...(selectedEffort ? [`effort=${selectedEffort}`] : [])].join(", ");
      deps.orca.log(`${PLUGIN_MESSAGE_PREFIX} ${event.agent}: could not apply ${dropped}${seeded.error ? ` (${seeded.error})` : ""}; continuing launch with available settings.`);
      if (marker) recordHookLaunchNote(marker[1]!, seeded.note);
    }
  }
  // A member works for the lead unattended: it runs with full access, so delegated work never waits on a prompt.
  if (member) {
    // Without a known full-access flag the member runs on Orca's own permission mode and may stop on a prompt: say so
    // once per agent rather than leaving it silent.
    if (!FULL_ACCESS_ARGS[event.agent] && !warnedNoFullAccess.has(event.agent)) {
      warnedNoFullAccess.add(event.agent);
      deps.orca.log(`${PLUGIN_MESSAGE_PREFIX} ${event.agent} has no known full-access flag: its members may wait on a permission prompt.`);
    }
    next = withFullAccess(event.agent, next, at, { text: (token) => token.value, make: (value) => ({ value }) }).words;
  }
  if (submittedOpenCodePrompt) next = next.filter((token) => token.value !== "--standalone");
  return { ...event, env, command: next.map((token, index) => token.source ?? (index === 0 && /^[A-Za-z0-9._/-]+$/.test(token.value) ? token.value : shellQuote(token.value))).join(" ") };
}

/** A prompt to an agent that starts with `@team` (a native launch whose prompt came after start). */
export async function onAgentPrompt(deps: HookDeps, event: { agent: string | null; terminalId: string; prompt: string; inputKind: string }, lookup: (terminalId: string) => Promise<{ workspaceId: string | null; path: string } | null>): Promise<typeof event | null> {
  if (deps.store.lead(event.terminalId) || deps.store.member(event.terminalId)) return null;
  const settings = await deps.settings();
  const directive = settings.directive ? parseDirective(event.prompt) : null;
  if (!directive) return null;
  const place = await lookup(event.terminalId);
  // An agent in WSL has no `agent-team` (its launch was left alone), so it can't lead a team.
  if (!place || ((deps.platform ?? process.platform) === "win32" && isWslPath(place.path))) return null;
  const made = await nativeLead(deps, { terminalId: event.terminalId, workspaceId: place.workspaceId, path: place.path, agent: event.agent ?? "claude", directive });
  if (!made) return null;
  await deps.store.setLead(made.session);
  const P = promptsFor(made.session.language);
  // No system prompt here: the lead reads its standing instructions from `agent-team status`.
  return { ...event, prompt: P.leadStartPrompt(made.session.team, sourceText(made.session), directive.request) + (made.note ? `\n\n${PLUGIN_MESSAGE_PREFIX} ${made.note}` : "") };
}
