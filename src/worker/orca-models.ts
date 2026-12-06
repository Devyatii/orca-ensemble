// Orca's own model lists, the ones its model picker shows for each agent (Claude, Codex, pi, OpenCode…), as Orca has
// them set up: the models of the account or gateway each agent runs on, with the efforts each model takes.
//
// Orca offers plugins no host method for these. Since Orca 1.4.288 its own CLI lists them (`orca agent models --agent
// <id> --json`), so the worker runs that command like any other Orca command. The plugin reads no file of Orca's and
// no token. On an older Orca the command does not exist, and the editor keeps the plugin's own suggestions.

/** A model as Orca lists it: the id `orca agent launch --model` takes, its label, and its efforts (null: unknown). */
export type OrcaModel = { id: string; label: string; isDefault: boolean; efforts: string[] | null; defaultEffort?: string };

/** An agent's models; `listing`: Orca is still listing them, so a later read may hold more. */
export type OrcaModelList = { models: OrcaModel[]; listing: boolean };

/** Agent ids Orca takes: a short lowercase name. */
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The models of an answer to `agent models`, without rows it can't use; null when it isn't one. */
export function modelListOf(answer: unknown): OrcaModelList | null {
  if (!answer || typeof answer !== "object") return null;
  const raw = answer as { models?: unknown; listingInProgress?: unknown };
  const listing = raw.listingInProgress === true;
  if (!Array.isArray(raw.models)) return { models: [], listing };
  const seen = new Set<string>();
  const models: OrcaModel[] = [];
  for (const row of raw.models as { id?: unknown; label?: unknown; isDefault?: unknown; efforts?: unknown; effortsKnown?: unknown; defaultEffort?: unknown }[]) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : id;
    const efforts =
      row.effortsKnown === false || !Array.isArray(row.efforts)
        ? null
        : (row.efforts as { value?: unknown }[]).flatMap((effort) => (typeof effort?.value === "string" && effort.value ? [effort.value] : []));
    const defaultEffort = typeof row.defaultEffort === "string" && row.defaultEffort ? row.defaultEffort : undefined;
    models.push({ id, label, isDefault: row.isDefault === true, efforts, ...(defaultEffort ? { defaultEffort } : {}) });
  }
  return { models, listing };
}

/** Whether this Orca has no `agent models` command (before 1.4.288), or its runtime no longer answers one. */
function noModelCommand(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const message = error instanceof Error ? error.message : String(error);
  return /unknown command|unknown option|incompatible_runtime|method_not_found/i.test(`${code} ${message}`);
}

/**
 * Orca's model lists per agent, through Orca's own CLI. It is asked once per agent and kept for a minute; a CLI without
 * the command is asked once in all, and every later read answers null (the editor's suggestions take over).
 */
export class OrcaModels {
  private readonly lists = new Map<string, { at: number; list: OrcaModelList }>();
  /** Set once the CLI says it has no `agent models` command: no reason to keep asking an older Orca. */
  private missing = false;

  constructor(
    private readonly run: (args: string[], timeoutMs?: number) => Promise<unknown>,
    private readonly now: () => number = Date.now,
  ) {}

  async list(agent: string, wait = false): Promise<OrcaModelList | null> {
    const name = agent.trim();
    if (!AGENT_ID.test(name) || this.missing) return null;
    const kept = this.lists.get(name);
    if (kept && kept.list.models.length && !kept.list.listing && this.now() - kept.at < 60_000) return kept.list;
    let list: OrcaModelList | null = null;
    try {
      // Without a workspace the command answers Orca's own saved catalog, waiting for a listing in progress the way
      // Orca's model picker does; `wait` gives that wait more room.
      list = modelListOf(await this.run(["agent", "models", "--agent", name], wait ? 90_000 : 60_000));
    } catch (error) {
      if (noModelCommand(error)) this.missing = true;
      list = null;
    }
    if (list) this.lists.set(name, { at: this.now(), list });
    return list;
  }
}
