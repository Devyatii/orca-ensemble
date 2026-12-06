// Orca's model lists, read through Orca's own CLI (`orca agent models`, Orca 1.4.288+): the models and efforts its model
// picker shows, and the fallbacks when the command is missing or the provider can't list.
import { describe, expect, it, vi } from "vitest";
import { modelChoices } from "../src/worker/model-choices";
import { modelListOf, OrcaModels, type OrcaModelList } from "../src/worker/orca-models";

// What Orca 1.4.274 answered for `agentSession.modelCatalog`, in the shape `agent models --json` returns (trimmed):
// ids are what `--model` takes.
const CLAUDE = {
  origin: "probe",
  fetchedAt: 1795626928429,
  listingNamesConfiguredModel: false,
  models: [
    { id: "group/auto-claude-opus[1m]", label: "Claude Opus · routing group", isDefault: false, efforts: [{ value: "low", label: "Low" }, { value: "high", label: "High" }, { value: "max", label: "Max" }] },
    { id: "sidrune/claude-haiku-4-5", label: "Claude Haiku 4.5 (latest) · Sidrune", isDefault: true, efforts: [] },
    { id: "token/x", label: "Token X", isDefault: false, effortsKnown: false, efforts: [] },
    { id: "", label: "Model not reported", isDefault: false, efforts: [] },
    { id: "group/auto-claude-opus[1m]", label: "again", isDefault: false, efforts: [] },
  ],
};

describe("Orca's answer to a model list read", () => {
  it("keeps each model once with its label and efforts, and drops rows without an id", () => {
    expect(modelListOf(CLAUDE)).toEqual({
      listing: false,
      models: [
        { id: "group/auto-claude-opus[1m]", label: "Claude Opus · routing group", isDefault: false, efforts: ["low", "high", "max"] },
        { id: "sidrune/claude-haiku-4-5", label: "Claude Haiku 4.5 (latest) · Sidrune", isDefault: true, efforts: [] },
        // Efforts Orca says it doesn't know are unknown, not none.
        { id: "token/x", label: "Token X", isDefault: false, efforts: null },
      ],
    });
  });

  it("knows an empty answer, a list still being made, and something that isn't an answer", () => {
    expect(modelListOf({ origin: "unknown" })).toEqual({ models: [], listing: false });
    expect(modelListOf({ origin: "probe", listingInProgress: true, models: [{ id: "a", label: "A", isDefault: false, efforts: [] }] })).toMatchObject({ listing: true, models: [{ id: "a" }] });
    expect(modelListOf(null)).toBeNull();
    expect(modelListOf("no")).toBeNull();
  });
});

describe("reading Orca's model lists through its CLI", () => {
  it("runs `orca agent models` for the agent and keeps what it lists", async () => {
    const calls: { args: string[]; timeout?: number }[] = [];
    const models = new OrcaModels(async (args, timeoutMs) => {
      calls.push({ args, timeout: timeoutMs });
      return CLAUDE;
    });
    const list = await models.list("claude");
    expect(list?.models.map((model) => model.id)).toEqual(["group/auto-claude-opus[1m]", "sidrune/claude-haiku-4-5", "token/x"]);
    expect(calls).toEqual([{ args: ["agent", "models", "--agent", "claude"], timeout: 60_000 }]);
  });

  it("gives a second wait more room", async () => {
    const calls: (number | undefined)[] = [];
    const models = new OrcaModels(async (_args, timeoutMs) => (calls.push(timeoutMs), CLAUDE));
    await models.list("claude", true);
    expect(calls).toEqual([90_000]);
  });

  it("keeps a list for a minute, then asks again", async () => {
    let now = 0;
    const run = vi.fn(async () => CLAUDE);
    const models = new OrcaModels(run, () => now);
    await models.list("claude");
    await models.list("claude");
    expect(run).toHaveBeenCalledTimes(1);
    now = 61_000;
    await models.list("claude");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("stops asking an Orca that has no agent models command", async () => {
    const run = vi.fn(async () => {
      throw new Error("Unknown command: agent models");
    });
    const models = new OrcaModels(run);
    expect(await models.list("claude")).toBeNull();
    expect(await models.list("codex")).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks again after a failure that may pass, and never for a name that isn't an agent id", async () => {
    let fail = true;
    const run = vi.fn(async () => {
      if (fail) throw Object.assign(new Error("The provider account is signed out."), { code: "model_catalog_unavailable" });
      return CLAUDE;
    });
    const models = new OrcaModels(run);
    expect(await models.list("claude")).toBeNull();
    fail = false;
    expect((await models.list("claude"))?.models).toHaveLength(3);
    expect(await models.list("../etc")).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not let one agent's refusal stop the others", async () => {
    const run = vi.fn(async (args: string[]) => {
      if (args.includes("pi")) throw Object.assign(new Error("The host model catalog does not support discovery for pi."), { code: "capability_unsupported" });
      return CLAUDE;
    });
    const models = new OrcaModels(run);
    expect(await models.list("pi")).toBeNull();
    expect((await models.list("claude"))?.models).toHaveLength(3);
  });
});

describe("the models the editor offers", () => {
  const list = (ids: string[], listing = false): OrcaModelList => ({ listing, models: ids.map((id) => ({ id, label: id.toUpperCase(), isDefault: false, efforts: ["low"] })) });

  it("prefers Orca's list, then the agent's CLI (pi, omp), then the built-in suggestions", async () => {
    const none = { orca: async () => null, cli: async () => [] as string[] };
    expect(await modelChoices("claude", false, { ...none, orca: async () => list(["a/b"]) })).toEqual({ source: "orca", listing: false, models: [{ id: "a/b", label: "A/B", isDefault: false, efforts: ["low"] }] });
    expect(await modelChoices("pi", false, { orca: async () => list([], true), cli: async () => ["deepseek/v4"] })).toEqual({ source: "cli", listing: true, models: [{ id: "deepseek/v4", label: "deepseek/v4", isDefault: false, efforts: null }] });
    expect((await modelChoices("codex", false, none)).source).toBe("builtin");
    expect((await modelChoices("codex", false, none)).models.map((model) => model.id)).toContain("gpt-5.5");
    // The CLI is asked only for agents that print their models.
    let asked = false;
    await modelChoices("gemini", false, { orca: async () => null, cli: async () => ((asked = true), ["x"]) });
    expect(asked).toBe(false);
  });

  it("survives a failing source", async () => {
    const choices = await modelChoices("omp", true, { orca: async () => Promise.reject(new Error("down")), cli: async () => Promise.reject(new Error("no omp")) });
    expect(choices).toEqual({ source: "builtin", listing: false, models: [] });
  });
});
