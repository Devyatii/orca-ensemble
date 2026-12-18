// The team editor's document session: immediate save after edits, native editor.flush, and listener cleanup on dispose.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTeam } from "../src/shared/team";
import { openDocument } from "../src/ui/team/doc";
import { toDraft, type Draft, type TeamDraft } from "../src/ui/team/draft";

const checked = checkTeam({
  version: 1,
  name: "initial",
  mode: "auto",
  lead: { agent: "claude" },
  roles: [{ name: "writer", agent: "claude", folders: ["notes"], instructions: "Write." }],
});
if (!checked.ok) throw new Error(checked.errors.join("; "));
const baseText = JSON.stringify(checked.team, null, 2);

const draft = (name: string): Draft => ({
  kind: "team",
  team: { ...toDraft(checked.team as unknown as Record<string, unknown>).team, name } as TeamDraft,
});

function fakeOrcaDocument(applyEditImpl?: (edit: { baseVersion: number; content: { kind: "text"; text: string } }) => Promise<void>) {
  const flushHandlers = new Set<() => unknown>();
  const changeHandlers = new Set<(doc: { version: number; readOnly: boolean; content: { kind: "text"; text: string } }) => void>();
  const edits: { baseVersion: number; text: string }[] = [];
  let current = { version: 1, readOnly: false, content: { kind: "text" as const, text: baseText } };
  const emitChange = (next: typeof current) => {
    current = next;
    for (const handler of changeHandlers) handler(current);
  };
  let flushDisposed = 0;
  let changeDisposed = 0;
  const orcaStub = {
    api: { major: 1, minor: 9 },
    locale: "en",
    host: { call: async () => ({}), has: () => true },
    plugin: { request: async () => ({}), on: () => ({ dispose() {} }) },
    on(event: string, handler: () => unknown) {
      if (event === "editor.flush") flushHandlers.add(handler);
      return {
        dispose() {
          if (event === "editor.flush" && flushHandlers.delete(handler)) flushDisposed += 1;
        },
      };
    },
    document: {
      async get() {
        return current;
      },
      onDidChange(handler: (doc: { version: number; readOnly: boolean; content: { kind: "text"; text: string } }) => void) {
        changeHandlers.add(handler);
        return {
          dispose() {
            if (changeHandlers.delete(handler)) changeDisposed += 1;
          },
        };
      },
      async applyEdit(edit: { baseVersion: number; content: { kind: "text"; text: string } }) {
        edits.push({ baseVersion: edit.baseVersion, text: edit.content.text });
        if (applyEditImpl) await applyEditImpl(edit);
        if (edit.baseVersion !== current.version) throw { code: "conflict" };
        emitChange({ ...current, version: current.version + 1, content: edit.content });
        return null;
      },
    },
  };
  return {
    orcaStub,
    edits,
    emitReadOnly(readOnly = true) {
      emitChange({ ...current, readOnly });
    },
    async emitFlush() {
      await Promise.all([...flushHandlers].map((handler) => handler()));
    },
    counts: () => ({ flushListeners: flushHandlers.size, changeListeners: changeHandlers.size, flushDisposed, changeDisposed }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { window?: unknown }).window;
});

describe("team editor document session", () => {
  it("flushes the latest edit immediately on flush() and native editor.flush even when an earlier edit is in flight", async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    const fake = fakeOrcaDocument(async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    });
    (globalThis as { window: unknown }).window = { orca: fake.orcaStub };

    const session = await openDocument();
    session.change(draft("first"));
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.edits).toHaveLength(1);

    // Edit again while the first write is still in flight, then immediately save.
    session.change(draft("second"));
    let flushed = false;
    const pending = session.flush().then(() => { flushed = true; });
    expect(flushed).toBe(false);

    releaseFirst();
    await pending;
    expect(flushed).toBe(true);
    expect(fake.edits.map((edit) => edit.baseVersion)).toEqual([1, 2]);
    expect(session.value).toEqual(draft("second"));
    const saved = await fake.orcaStub.document.get();
    expect(saved.version).toBe(3);
    expect(JSON.parse(saved.content.text).name).toBe("second");
    expect(JSON.parse(fake.edits[1]!.text).name).toBe("second");

    // Native Orca editor.flush writes an immediate edit right before save.
    session.change(draft("native-saved"));
    await fake.emitFlush();
    expect(fake.edits.map((edit) => edit.baseVersion)).toEqual([1, 2, 3]);
    expect(JSON.parse(fake.edits[2]!.text).name).toBe("native-saved");
    session.dispose?.();
  });

  it("settles a flush when a pending edit becomes read-only", async () => {
    const fake = fakeOrcaDocument();
    (globalThis as { window: unknown }).window = { orca: fake.orcaStub };
    const session = await openDocument();
    const replace = vi.fn();
    session.onReplace(replace);
    session.change(draft("pending"));
    fake.emitReadOnly();
    expect(session.readOnly).toBe(true);
    expect(replace).toHaveBeenCalledWith(draft("initial"));
    await fake.emitFlush();
    fake.emitReadOnly(false);
    expect(session.readOnly).toBe(false);
    await session.flush();
    expect(fake.edits).toHaveLength(0);
    session.dispose?.();
  });

  it("handles write failures in native editor.flush", async () => {
    const fake = fakeOrcaDocument(async () => { throw new Error("write failed"); });
    (globalThis as { window: unknown }).window = { orca: fake.orcaStub };
    const session = await openDocument();
    session.change(draft("pending"));
    await expect(fake.emitFlush()).resolves.toBeUndefined();
    expect(fake.edits).toHaveLength(1);
    session.dispose?.();
  });

  it("disposes editor.flush and onDidChange subscriptions when closed or replaced", async () => {
    const fake = fakeOrcaDocument();
    (globalThis as { window: unknown }).window = { orca: fake.orcaStub };

    const first = await openDocument();
    expect(fake.counts()).toMatchObject({ flushListeners: 1, changeListeners: 1 });
    first.change(draft("pending-before-close"));
    first.dispose?.();
    expect(fake.counts()).toMatchObject({ flushListeners: 0, changeListeners: 0, flushDisposed: 1, changeDisposed: 1 });

    // No pending debounce write fires after dispose, and re-opening registers clean listeners.
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.edits).toHaveLength(0);

    const second = await openDocument();
    expect(fake.counts()).toMatchObject({ flushListeners: 1, changeListeners: 1 });
    second.dispose?.();
    expect(fake.counts()).toMatchObject({ flushListeners: 0, changeListeners: 0, flushDisposed: 2, changeDisposed: 2 });
  });
});
