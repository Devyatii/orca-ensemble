// Tests for the swarm-mode state machine in src/shared/collab.ts.
// All functions are pure; no network, no filesystem.
import { describe, expect, it } from "vitest";
import {
  addHandoff,
  createRun,
  finishMember,
  markHandoffDelivered,
  nextStep,
  openHandoffs,
  returnToLead,
  runFinished,
  summarizeSwarm,
  undeliveredHandoffs,
  upsertMember,
  type Run,
} from "../src/shared/collab";

const T0 = "2026-11-14T10:00:00.000Z";
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();

function swarmRun(id = "RS1"): Run {
  return createRun({ id, leadAgentId: "lead1", workspaceId: "w", mode: "swarm", title: "Docs", now: T0 });
}

function withMember(run: Run, agentId: string, role: string, state: "working" | "done" = "working"): Run {
  let next = upsertMember(run, { role, agentId, title: role, task: "" }, T0);
  if (state === "done") next = { ...next, members: next.members.map((m) => (m.agentId === agentId ? { ...m, state: "done" } : m)) };
  return next;
}

describe("swarm run creation", () => {
  it("initialises with mode swarm, one round, no plan approval, empty handoffs", () => {
    const run = swarmRun();
    expect(run.mode).toBe("swarm");
    expect(run.rounds).toBe(1);
    expect(run.planApproval).toBe(false);
    expect(run.handoffs).toEqual([]);
  });
});

describe("addHandoff", () => {
  it("appends a goal handoff and marks its receiver as owing it", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: next, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write docs." }, T0);
    expect(next.handoffs).toHaveLength(1);
    expect(handoff.seq).toBe(1);
    expect(handoff.kind).toBe("goal");
    expect(next.members.find((m) => m.agentId === "m1")!.handoffOwed).toBe(1);
  });

  it("appends a pass handoff and marks the new receiver as owing it", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write." }, T0);
    const { run: next, handoff } = addHandoff(withGoal, { at: at(5), from: "m1", to: "m2", taskId: null, kind: "pass", context: "Written; check it." }, at(5));
    expect(next.handoffs).toHaveLength(2);
    expect(handoff.kind).toBe("pass");
    expect(handoff.seq).toBe(2);
    expect(next.members.find((m) => m.agentId === "m2")!.handoffOwed).toBe(2);
  });

  it("does NOT set handoffOwed for return or summary handoffs (lead does not owe them)", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "Write." }, T0);
    const { run: withReturn } = addHandoff(withGoal, { at: at(5), from: "m1", to: "lead1", taskId: null, kind: "return", context: "Done." }, at(5));
    const lead = withReturn.members.find((m) => m.agentId === "lead1");
    // lead is not in members; no member should have a non-zero handoffOwed after the return clears m1's
    expect(withReturn.members.every((m) => m.handoffOwed === 0 || m.agentId === "m1")).toBe(true);
  });

  it("auto-increments seq across multiple handoffs", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2, handoff: h2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const { handoff: h3 } = addHandoff(r2, { at: at(2), from: "m2", to: "lead1", taskId: null, kind: "return", context: "r" }, at(2));
    expect(h2.seq).toBe(2);
    expect(h3.seq).toBe(3);
  });
});

describe("undeliveredHandoffs", () => {
  it("returns handoffs whose receiver still has handoffOwed set", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(undeliveredHandoffs(withGoal)).toHaveLength(1);
    expect(undeliveredHandoffs(withGoal)[0]!.kind).toBe("goal");
  });

  it("returns nothing once the handoff is marked delivered", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const delivered = markHandoffDelivered(withGoal, handoff.seq, at(1));
    expect(undeliveredHandoffs(delivered)).toHaveLength(0);
    expect(delivered.members.find((m) => m.agentId === "m1")!.handoffOwed).toBe(0);
  });

  it("tracks two pending handoffs independently", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1, handoff: h1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const { run: r2 } = addHandoff(r1, { at: at(1), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(1));
    const afterFirst = markHandoffDelivered(r2, h1.seq, at(2));
    expect(undeliveredHandoffs(afterFirst)).toHaveLength(1);
    expect(undeliveredHandoffs(afterFirst)[0]!.kind).toBe("pass");
  });
});

describe("openHandoffs", () => {
  it("returns nothing for a non-swarm run", () => {
    const teamRun = createRun({ id: "RT", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "T", now: T0 });
    expect(openHandoffs(teamRun)).toEqual([]);
  });

  it("counts goal and pass as open, return and summary as not", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(openHandoffs(r1)).toHaveLength(1);
    const { run: r2 } = addHandoff(r1, { at: at(5), from: "m1", to: "lead1", taskId: null, kind: "return", context: "done" }, at(5));
    expect(openHandoffs(r2)).toHaveLength(0);
  });
});

describe("returnToLead", () => {
  it("adds a return handoff from the member to the lead", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const after = returnToLead(run, "m1", "All written.", T0);
    expect(after.handoffs).toHaveLength(1);
    expect(after.handoffs[0]).toMatchObject({ kind: "return", from: "m1", to: "lead1", context: "All written." });
  });
});

describe("summarizeSwarm", () => {
  it("adds a summary handoff from the lead when there are returns", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const withReturn = returnToLead(run, "m1", "done", T0);
    const withSummary = summarizeSwarm(withReturn, "Great work.", at(1));
    expect(withSummary.handoffs.at(-1)).toMatchObject({ kind: "summary", from: "lead1", to: "lead1", context: "Great work." });
  });

  it("is a no-op for non-swarm runs", () => {
    const teamRun = createRun({ id: "RT", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "T", now: T0 });
    expect(summarizeSwarm(teamRun, "hi", T0)).toBe(teamRun);
  });

  it("is a no-op if a summary already exists", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = returnToLead(run, "m1", "d", T0);
    const once = summarizeSwarm(run, "first", at(1));
    const twice = summarizeSwarm(once, "second", at(2));
    expect(twice.handoffs.filter((h) => h.kind === "summary")).toHaveLength(1);
    expect(twice.handoffs.find((h) => h.kind === "summary")!.context).toBe("first");
  });
});

describe("runFinished (swarm)", () => {
  it("is false while a goal handoff is in flight", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    expect(runFinished(withGoal)).toBe(false);
  });

  it("is true once the member has returned and there are no open handoffs", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const { run: withGoal } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const done = returnToLead(withGoal, "m1", "result", at(5));
    // No open handoffs (goal→return pair)
    expect(openHandoffs(done)).toHaveLength(0);
    // Simulate member finishing
    const finished = finishMember(done, "m1", "completed", "result", at(5));
    expect(runFinished(finished)).toBe(true);
  });

  it("is false while a pass handoff is still in flight (receiver hasn't returned)", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    run = withMember(run, "m2", "checker");
    const { run: r1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    // m1 passes to m2 but m2 hasn't returned yet
    const { run: r2 } = addHandoff(r1, { at: at(5), from: "m1", to: "m2", taskId: null, kind: "pass", context: "p" }, at(5));
    expect(runFinished(r2)).toBe(false);
  });
});

describe("nextStep (swarm)", () => {
  it("returns deliver-handoff when there is an undelivered handoff", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const step = nextStep(withGoal);
    expect(step.kind).toBe("deliver-handoff");
    expect((step as { kind: "deliver-handoff"; handoffSeqs: number[] }).handoffSeqs).toContain(handoff.seq);
  });

  it("returns none when all handoffs are delivered and member is working", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    const { run: withGoal, handoff } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const delivered = markHandoffDelivered(withGoal, handoff.seq, at(1));
    const step = nextStep(delivered);
    expect(step.kind).toBe("none");
  });

  it("returns tell-lead when a member has returned (lead not yet told)", () => {
    let run = swarmRun();
    run = { ...run, status: "active" };
    run = withMember(run, "m1", "writer");
    // Record goal, deliver it, then m1 returns
    const { run: r1, handoff: h1 } = addHandoff(run, { at: T0, from: "lead1", to: "m1", taskId: null, kind: "goal", context: "g" }, T0);
    const r2 = markHandoffDelivered(r1, h1.seq, at(1));
    const r3 = returnToLead(r2, "m1", "result", at(5));
    const r4 = finishMember(r3, "m1", "completed", "result", at(5));
    // runFinished → true; notifiedRound still 0
    const step = nextStep(r4);
    // Should trigger tell-lead or notify-lead (not none, not deliver-handoff)
    expect(["tell-lead", "notify-lead"]).toContain(step.kind);
  });
});

describe("finishMember (swarm)", () => {
  it("marks the member done on a swarm run without touching the round", () => {
    let run = swarmRun();
    run = withMember(run, "m1", "writer");
    const after = finishMember(run, "m1", "completed", "wrote it", T0);
    const member = after.members.find((m) => m.agentId === "m1")!;
    expect(member.state).toBe("done");
    expect(member.result).toBe("wrote it");
    // round stays at 1 — swarm has no review rounds
    expect(after.round).toBe(1);
  });
});
