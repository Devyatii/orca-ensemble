// #35: a team file can set how many members a run may have at once (`maxMembers`), and the team editor edits it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTeam, DEFAULT_MAX_MEMBERS, MAX_MEMBERS_LIMIT, maxMembersOf } from "../src/shared/team";
import { decodeTeam, encodeTeam, toDraft } from "../src/ui/team/draft";
import { checkDraft } from "../src/ui/team/validate";

const base = { version: 1, name: "web", lead: { agent: "claude" }, roles: [{ name: "api", agent: "codex" }] };

afterEach(() => vi.unstubAllGlobals());

describe("a team's size", () => {
  it("is the plugin's default unless the team file names one from 1 to the limit", () => {
    const plain = checkTeam(base);
    expect(plain.ok && maxMembersOf(plain.team)).toBe(DEFAULT_MAX_MEMBERS);
    const twelve = checkTeam({ ...base, maxMembers: 12 });
    expect(twelve.ok && maxMembersOf(twelve.team)).toBe(12);
    for (const wrong of [0, MAX_MEMBERS_LIMIT + 1, 2.5, "9"]) expect(checkTeam({ ...base, maxMembers: wrong }).ok).toBe(false);
    expect(checkTeam({ ...base, maxMembers: MAX_MEMBERS_LIMIT }).ok).toBe(true);
  });

  it("goes through the editor's draft and back into the file, and a wrong value is flagged on its field", () => {
    const decoded = decodeTeam({ kind: "text", text: JSON.stringify({ ...base, maxMembers: 10 }) });
    expect(decoded.kind === "team" && decoded.team.maxMembers).toBe(10);
    expect(JSON.parse(encodeTeam(decoded).text).maxMembers).toBe(10);
    // Left out: the file doesn't gain the field.
    expect(JSON.parse(encodeTeam(decodeTeam({ kind: "text", text: JSON.stringify(base) })).text)).not.toHaveProperty("maxMembers");
    // A string can't be edited as a number: the file opens as broken, as it is.
    expect(decodeTeam({ kind: "text", text: JSON.stringify({ ...base, maxMembers: "10" }) }).kind).toBe("broken");
    // The editor's messages read Orca's locale.
    vi.stubGlobal("window", { orca: { locale: "en" } });
    const tooMany = checkDraft(toDraft({ ...base, maxMembers: 40 }).team);
    expect(tooMany.team).toBeNull();
    expect(tooMany.issues).toContainEqual(expect.objectContaining({ field: "maxMembers", level: "error" }));
  });
});
