// The preset editor's session: debounced writes, ⌘S, failed writes and edits that arrive while a write is in flight.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTeam, type Preset, type Team } from "../src/shared/team";
import { presetSession } from "../src/ui/panel/preset-session";
import { toDraft, type Draft, type TeamDraft } from "../src/ui/team/draft";

const parsed = (value: unknown): Team => {
  const checked = checkTeam(value);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return checked.team;
};

const base = parsed({
  version: 1,
  name: "common",
  mode: "auto",
  lead: { agent: "claude" },
  roles: [],
  candidates: [{ name: "claude", agent: "claude", notes: "" }],
});

const preset = (team: Team = base): Preset => ({ id: "p-1", team, updatedAt: "" });

/** The base team as the editor holds it, with `patch` applied. */
const draft = (patch: Partial<TeamDraft> = {}): Draft => ({ kind: "team", team: { ...toDraft(base as unknown as Record<string, unknown>).team, ...patch } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a preset in the team editor", () => {
  it("writes a changed preset once the delay passes, and only the latest edit", async () => {
    const writes: { id: string; team: TeamDraft }[] = [];
    const session = presetSession(preset(), async (id, team) => {
      writes.push({ id, team });
    });
    session.change(draft({ name: "first" }));
    session.change(draft({ name: "second" }));
    await vi.advanceTimersByTimeAsync(499);
    expect(writes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.id).toBe("p-1");
    expect(writes[0]!.team.name).toBe("second");
  });

  it("writes now on flush and cancels the pending write", async () => {
    const writer = vi.fn(async () => {});
    const session = presetSession(preset(), writer);
    session.change(draft({ name: "now" }));
    await session.flush();
    expect(writer).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when nothing changed or the draft is broken", async () => {
    const writer = vi.fn(async () => {});
    const session = presetSession(preset(), writer);
    await session.flush();
    session.change({ kind: "broken", text: "{", problems: ["json"], salvage: null });
    await session.flush();
    await vi.advanceTimersByTimeAsync(600);
    expect(writer).not.toHaveBeenCalled();
  });

  it("reports a failed write from flush, and retries after the next change", async () => {
    const writer = vi.fn(async (): Promise<void> => {
      throw new Error("name: another preset is also called \"common\"");
    });
    const session = presetSession(preset(), writer);
    session.change(draft({ name: "taken" }));
    await expect(session.flush()).rejects.toThrow("name: another preset");
    writer.mockImplementationOnce(async () => {});
    session.change(draft({ name: "free" }));
    await session.flush();
    expect(writer).toHaveBeenCalledTimes(2);
  });

  it("does not store the preset origin on the preset itself", async () => {
    const writes: TeamDraft[] = [];
    const session = presetSession(preset(), async (_id, team) => {
      writes.push(team);
    });
    session.change(draft({ preset: { id: "p-0", name: "origin" } }));
    await session.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toHaveProperty("preset");
  });

  it("sends the next edit after the write in flight finishes", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const names: string[] = [];
    const session = presetSession(preset(), async (_id, team) => {
      names.push(team.name);
      if (names.length === 1) await blocked;
    });
    session.change(draft({ name: "one" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(names).toEqual(["one"]);
    session.change(draft({ name: "two" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(names).toEqual(["one"]);
    release();
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(names).toEqual(["one", "two"]);
  });
});

describe("auto-approve in a team file", () => {
  it("is read, kept through the editor's draft, and left out when off", async () => {
    const { decodeTeam, encodeTeam } = await import("../src/ui/team/draft");
    const on = decodeTeam({ kind: "text", text: JSON.stringify({ ...base, autoApprove: true }) });
    expect(on.kind === "team" && on.team.autoApprove).toBe(true);
    const text = encodeTeam(on).text;
    expect(JSON.parse(text).autoApprove).toBe(true);
    const checked = checkTeam(JSON.parse(text));
    expect(checked.ok && checked.team.autoApprove).toBe(true);
    const off = decodeTeam({ kind: "text", text: JSON.stringify(base) });
    expect(off.kind === "team" && off.team.autoApprove).toBeUndefined();
    expect(encodeTeam(off).text).not.toContain("autoApprove");
    expect(decodeTeam({ kind: "text", text: JSON.stringify({ ...base, autoApprove: "yes" }) }).kind).toBe("broken");
  });
});
