import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { insist } from "./local.ts";

// Only a verified in-memory take may reach here. The caller cannot choose a
// destination or extend the lifetime. Do not follow replacements on cleanup.
export class AnalysisFile {
  readonly directory: string;
  readonly path: string;
  private fileID?: bigint;
  private dirID: bigint;
  private hash: string;
  constructor(bytes: Buffer, sha256: string) {
    this.hash = sha256;
    this.directory = mkdtempSync(join(realpathSync(tmpdir()), "logic-pilot-analysis-"));
    this.dirID = lstatSync(this.directory, { bigint: true }).ino;
    this.path = join(this.directory, "take.wav");
    try {
      writeFileSync(this.path, bytes, { mode: 0o600, flag: "wx" });
      this.fileID = lstatSync(this.path, { bigint: true }).ino;
      this.check();
    } catch (e) {
      this.remove();
      throw e;
    }
  }
  private same() {
    const d = lstatSync(this.directory, { bigint: true });
    if (!d.isDirectory() || d.ino !== this.dirID || d.mode & 0o077n) return false;
    const f = lstatSync(this.path, { bigint: true });
    return f.isFile() && f.ino === this.fileID && f.nlink === 1n && !(f.mode & 0o077n);
  }
  check() {
    insist(
      this.same() && createHash("sha256").update(readFileSync(this.path)).digest("hex") === this.hash,
      "Temporary WAV changed. Discard its analysis.",
    );
  }
  remove() {
    try {
      if (this.same()) unlinkSync(this.path);
    } catch {}
    try {
      if (lstatSync(this.directory, { bigint: true }).ino === this.dirID) rmdirSync(this.directory);
    } catch {}
  }
}
