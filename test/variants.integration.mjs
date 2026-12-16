import { connect } from "./client.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const c = await connect(),
  tmp = mkdtempSync(join(tmpdir(), "pilot-patches-"));
const digest = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
try {
  for (const instrument of ["alchemy", "vital"]) {
    const list = await c.call("synth", { action: "presets", instrument, limit: 160 });
    const src = list.presets.find((x) => !x.system && (instrument !== "vital" || x.source === "vital"));
    if (!src) {
      console.log("Skipped (no local content)", instrument);
      continue;
    }
    const a = { instrument, preset: src.preset };
    const r = await c.call("patch", { action: "fields", ...a, limit: 160 });
    assert.equal(r.status, "observed", JSON.stringify(r).slice(0, 400));
    assert.ok(r.fields.length > 5);
    assert.equal(digest(src.path), r.source.sha256);
    const changes = r.fields
      .filter((f) => f.min === 0 && f.max === 1)
      .slice(0, 4)
      .map((f) => ({ field: f.field, expected: f.raw, raw: f.raw === 0.51 ? 0.43 : 0.51 }));
    assert.equal(changes.length, 4);
    const input = { ...a, changes, directory: join(tmp, instrument), name: "拨弦音色" };
    const preview = await c.call("patch", { ...input, action: "preview" });
    assert.equal(preview.status, "observed", JSON.stringify(preview));
    assert.equal(
      (await c.call("patch", { ...input, action: "preview", changes: [...changes, changes[0]] })).status,
      "refused",
    );
    const wanted = { ...input, action: "export", plan: preview.plan, confirm: true };
    assert.equal((await c.call("patch", { ...wanted, name: "Test" })).status, "refused");
    const write = await c.call("patch", wanted);
    assert.equal(write.status, "verified", JSON.stringify(write));
    assert.equal(write.loaded, false);
    assert.equal(digest(write.file), preview.sha256);
    assert.equal((await c.call("patch", wanted)).status, "refused");
    assert.equal(digest(src.path), r.source.sha256);
    console.log(instrument, "variant: edits to four fields, copy digest and original preservation verified");
  }
} finally {
  await c.close();
  rmSync(tmp, { recursive: true, force: true });
}
