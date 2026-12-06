// Versions before 0.5.15 kept their state in a folder per installed version, so an update started over with no teams.
// Now every installed version shares one folder (see dataDir); on its first start there it takes in what the versions
// Orca still keeps beside it left in theirs, once each.
import { mkdirSync } from "node:fs";
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const SECTIONS = ["leads", "members", "launches", "planners"] as const;
type Index = Record<(typeof SECTIONS)[number], Record<string, unknown>>;

/** The folders already taken in, by name. */
const ADOPTED = "adopted.json";

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

const readText = (file: string) => readFile(file, "utf8").catch(() => "");
const readJson = async <T,>(file: string): Promise<T | null> => parse<T>(await readText(file));

async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, text);
  await rename(temp, file);
}

const modified = (file: string) => stat(file).then((info) => info.mtimeMs, () => 0);

/**
 * Takes the runs and sessions of earlier versions' folders into `dir`, before the store loads it: a run when `dir` has
 * none by its id or an older copy, a session or launch when `dir` has none by its key (the newest folder's first). Each
 * folder is taken in once. Returns the folders taken in.
 */
export async function adoptEarlierState(dir: string, earlier: readonly string[]): Promise<string[]> {
  mkdirSync(join(dir, "runs"), { recursive: true });
  const adopted = new Set((await readJson<{ folders?: string[] }>(join(dir, ADOPTED)))?.folders ?? []);
  const found: { folder: string; at: number }[] = [];
  for (const folder of earlier) {
    if (folder === dir || adopted.has(basename(folder))) continue;
    const at = Math.max(await modified(join(folder, "index.json")), await modified(join(folder, "runs")));
    if (at) found.push({ folder, at });
  }
  if (!found.length) return [];
  found.sort((a, b) => b.at - a.at);

  const index: Index = { leads: {}, members: {}, launches: {}, planners: {}, ...(await readJson<Partial<Index>>(join(dir, "index.json"))) };
  for (const { folder } of found) {
    const theirs = await readJson<Partial<Index>>(join(folder, "index.json"));
    for (const section of SECTIONS) {
      for (const [key, value] of Object.entries(theirs?.[section] ?? {})) if (!(key in (index[section] ??= {}))) index[section][key] = value;
    }
    for (const name of await readdir(join(folder, "runs")).catch(() => [] as string[])) {
      if (!name.endsWith(".json")) continue;
      const text = await readText(join(folder, "runs", name));
      const run = parse<{ updatedAt?: string }>(text);
      if (!run) continue;
      const ours = await readJson<{ updatedAt?: string }>(join(dir, "runs", name));
      if (ours && (ours.updatedAt ?? "") >= (run.updatedAt ?? "")) continue;
      await writeAtomic(join(dir, "runs", name), text);
    }
    adopted.add(basename(folder));
  }
  await writeAtomic(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n");
  await writeAtomic(join(dir, ADOPTED), JSON.stringify({ folders: [...adopted].sort() }, null, 2) + "\n");
  return found.map((entry) => entry.folder);
}
