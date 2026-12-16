import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./client.mjs";
import { wave, sine } from "./studio-fixtures.mjs";
import { Engine } from "../src/engine.ts";
const dir = mkdtempSync(join(tmpdir(), "Logic Pilot Listen "));
after(() => rmSync(dir, { force: true, recursive: true }));
const mac = { skip: process.platform !== "darwin" };
const clips = [
  { label: "电钢琴", path: wave(dir, "A", 2, sine(997, 0.22)), start: 0.12 },
  { label: "更轻", path: wave(dir, "B", 1.4, sine(997, 0.055)), start: 0.2 },
];
const hash = (b) => createHash("sha256").update(b).digest("hex");
test("MCP audio order, real matched WAV levels and bounded headroom", mac, async () => {
  const c = await connect({ env: { LOGIC_PILOT_READ_ONLY: "1" } });
  try {
    const response = await c.client.callTool({
      name: "logic_listen",
      arguments: { action: "preview", clips, includeAudio: true, seconds: 2 },
    });
    const r = response.structuredContent;
    assert.equal(r.matched, true, JSON.stringify(r));
    assert.equal(r.seconds, 1.2);
    assert.ok(r.spreadLU <= 0.02);
    assert.deepEqual(JSON.parse(response.content[0].text), r);
    assert.equal(response.content.length, 3);
    assert.equal(r._clips, undefined);
    for (const [i, meta] of r.clips.entries()) {
      const block = response.content[i + 1];
      assert.equal(block.mimeType, "audio/wav");
      const bytes = Buffer.from(block.data, "base64");
      assert.equal(hash(bytes), meta.sha256);
      assert.equal(meta.label, clips[i].label);
      const path = join(dir, "delivered" + i + ".wav");
      writeFileSync(path, bytes);
      const measured = await c.call("audio", { action: "analyze", path });
      assert.equal(measured.frames, 57600);
      for (const key of ["integratedLUFS", "rmsDbFS", "samplePeakDbFS", "estimatedTruePeakDbTP"])
        assert.equal(measured[key], meta.preview[key]);
      assert.ok(meta.preview.estimatedTruePeakDbTP <= -1 && meta.gainDb <= 12);
    }
    const silent = { path: wave(dir, "silent", 1, () => 0, { channels: 1 }) };
    const skip = await c.call("listen", { action: "preview", clips: [...clips, silent] });
    assert.equal(skip.matched, false);
    assert.equal(skip.audioCount, 0);
    assert.equal(skip.clips[2].preview.integratedLUFS, undefined);
    const denied = await c.call("listen", { action: "blind", clips: [...clips, silent], includeAudio: true });
    assert.equal(denied.status, "refused");
    const unm = await c.call("listen", { action: "preview", clips, matchLoudness: false });
    assert.ok(!unm.matched && unm.spreadLU > 11);
  } finally {
    await c.close();
  }
});
test(
  "blind audio hides identities and only a valid, timestamped, same-connection assessment reveals them",
  mac,
  async () => {
    const c = await connect(),
      other = await connect();
    try {
      const r = await c.client.callTool({
        name: "logic_listen",
        arguments: { action: "blind", clips, seconds: 1, includeAudio: true },
      });
      const s = r.structuredContent;
      assert.equal(r.content.length, 3, JSON.stringify(s));
      assert.equal(s.matched, true);
      assert.ok(!/电钢琴|更轻|sha256|start|\.wav|LUFS|gainDb/.test(JSON.stringify(s)));
      const feedback = {
        action: "reveal",
        ticket: s.ticket,
        listener: "human",
        preference: "B",
        observations: [
          { id: "B", at: 0.4, end: 0.6, focus: "balance", comment: "Synthetic timestamp fixture" },
        ],
      };
      assert.equal((await other.call("listen", feedback)).status, "refused");
      assert.equal((await c.call("listen", { ...feedback, preference: "C" })).status, "refused");
      assert.equal(
        (await c.call("listen", { ...feedback, observations: [{ ...feedback.observations[0], at: 1.1 }] }))
          .status,
        "refused",
      );
      const revealed = await c.call("listen", feedback);
      assert.equal(revealed.mapping[1].sha256, hash(Buffer.from(r.content[2].data, "base64")));
      assert.equal(revealed.mapping[1].label, clips[revealed.chosenSource - 1].label);
      assert.equal(
        revealed.observations[0].sourceTime,
        +(0.4 + clips[revealed.chosenSource - 1].start).toFixed(5),
      );
      assert.equal((await c.call("listen", feedback)).status, "refused");
    } finally {
      await c.close();
      await other.close();
    }
  },
);
test(
  "offline listening page is self-contained, escapes metadata, immutable and rechecks source",
  mac,
  async () => {
    const c = await connect();
    try {
      const draft = {
        clips: [...clips, { path: wave(dir, "extra", 1.4, sine(314)), label: "含 <script> & 字符" }],
        title: "乐曲 $& 测试",
        seconds: 1,
      };
      const preview = await c.call("listen", { ...draft, action: "preview" });
      const spec = {
        ...draft,
        action: "export",
        plan: preview.plan,
        directory: join(dir, "输出"),
        confirm: true,
      };
      const saved = await c.call("listen", spec);
      assert.equal(saved.status, "verified", JSON.stringify(saved));
      assert.equal(saved.audioCount, 0);
      const page = readFileSync(saved.page, "utf8");
      assert.ok(page.includes("default-src 'none'") && !page.includes("含 <script>") && !page.includes(dir));
      const embedded = JSON.parse(page.match(/const data = (\{.*\});\n/)[1]);
      assert.equal(embedded.title, draft.title);
      assert.equal(embedded.clips[2].label, draft.clips[2].label);
      for (const [i, file] of saved.files.entries())
        assert.equal(hash(readFileSync(file)), preview.clips[i].sha256);
      assert.equal((await c.call("listen", spec)).status, "refused");
      writeFileSync(draft.clips[2].path, readFileSync(clips[0].path));
      const other = join(dir, "changed");
      assert.equal((await c.call("listen", { ...spec, directory: other })).status, "refused");
      assert.ok(!existsSync(other));
      assert.equal(hash(readFileSync(saved.page)), saved.htmlSHA256);
    } finally {
      await c.close();
    }
  },
);
test("read-only, capture consent, path and range constraints fail before side effects", async () => {
  const e = new Engine(true);
  const id = {
    instance: "au-1234567890abcdef",
    action: "sample",
    expectedTag: 1,
    expectedPID: 1,
    confirm: true,
    durationMs: 1000,
  };
  assert.equal((await e.call("logic_sample", id)).code, "invalid_arguments");
  assert.equal((await e.call("logic_sample", { ...id, allowCapture: true })).code, "read_only");
  assert.equal(
    (await e.call("logic_listen", { action: "export", clips, plan: "p", directory: dir, confirm: true })).code,
    "read_only",
  );
  assert.equal((await e.call("logic_listen", { action: "blind", clips })).code, "invalid_arguments");
});
