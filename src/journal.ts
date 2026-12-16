import { randomUUID } from "node:crypto";
import { link, readdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { insist, readLocal, sha, stable } from "./local.ts";

export type RecordOf<T> = {
  format: 1;
  sequence: number;
  previous: string;
  at: string;
  event: string;
  data: T;
  key: string;
};
export const limit = 512;
const file = (sequence: number) => String(sequence).padStart(6, "0") + ".json";
const maxEntry = 128 * 1024;

// Publish each immutable record with a no-clobber link. Competing clients
// deliberately contend for exactly the same next sequence number. No shared
// mutable cursor, deletion of another process's lock or partial JSON reads.
export async function append<T>(
  directory: string,
  prior: Pick<RecordOf<T>, "sequence" | "key"> | undefined,
  event: string,
  data: T,
) {
  const sequence = 1 + (prior?.sequence ?? 0);
  insist(sequence <= limit, "Workspace journal is full. Start a new workspace from the current project.");
  const row = {
    format: 1 as const,
    sequence,
    previous: prior?.key ?? "",
    at: new Date().toISOString(),
    event,
    data,
  };
  const record: RecordOf<T> = { ...row, key: sha(stable(row)) };
  const bytes = JSON.stringify(record) + "\n";
  insist(Buffer.byteLength(bytes) <= maxEntry, "Workspace record too large. Reduce the number of targets.");
  const staging = join(directory, ".pilot-" + randomUUID());
  const h = await open(staging, "wx", 0o600);
  try {
    await h.writeFile(bytes);
    await h.sync();
    await link(staging, join(directory, file(sequence)));
  } finally {
    await h.close();
    await unlink(staging).catch(() => {});
  }
  const check = await readLocal(join(directory, file(sequence)), [".json"], maxEntry);
  insist(check.equals(Buffer.from(bytes)), "Workspace journal write did not verify.");
  return record;
}
export async function readJournal<T>(directory: string, signal?: AbortSignal) {
  const entries = (await readdir(directory)).filter((x) => /^[0-9]{6}\.json$/.test(x)).sort();
  insist(entries.length > 0 && entries.length <= limit, "Choose a Logic Pilot workspace with a valid journal.");
  const rows: RecordOf<T>[] = [];
  let prior = "",
    budget = 0;
  for (const [i, n] of entries.entries()) {
    insist(n === file(i + 1), "Missing entry in the workspace journal.");
    const bytes = await readLocal(join(directory, n), [".json"], maxEntry, signal);
    budget += bytes.length;
    insist(budget <= 64 * 1024 * 1024, "Workspace journal exceeds 64 MiB.");
    const record = JSON.parse(bytes.toString("utf8")) as RecordOf<T>;
    const { key, ...row } = record;
    insist(
      row.format === 1 && row.sequence === i + 1 && row.previous === prior && key === sha(stable(row)),
      "Workspace contents changed. Do not replay this journal.",
    );
    prior = key;
    rows.push(record);
  }
  return rows;
}
