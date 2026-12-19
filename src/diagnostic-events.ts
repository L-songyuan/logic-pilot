import { AsyncLocalStorage } from "node:async_hooks";
import { decisions, descriptors, editSpec, stages, type Args } from "./catalog.ts";
import type { Outcome } from "./bridge.ts";

declare const __PILOT_DIAGNOSTIC_CODES__: string[];
const codes = new Set([
  ...(typeof __PILOT_DIAGNOSTIC_CODES__ === "undefined" ? [] : __PILOT_DIAGNOSTIC_CODES__),
  "invalid_arguments",
  "project_end",
  "score_guard",
  "cancelled",
  "timeout",
  "busy",
  "queue_expired",
  "background_only",
  "user_input",
  "read_only",
  "engine_exception",
  "unverified_move",
  "document_check",
  "set_interrupted",
  "protocol_error",
  "bounce_handoff",
  "bounce_expired",
  "bounce_frames",
  "bounce_decode",
  "bounce_format",
  "bounce_pending",
  "bounce_changed",
  "bounce_ambiguous",
  "bounce_short",
  "bounce_replaced",
  "bounce_removed",
  "bounce_entry",
  "bounce_missing",
  "bounce_stat",
  "bounce_not_sent",
  "bounce_id",
  "bounce_cache",
  "bounce_range",
  "bounce_output",
  "probe_interrupted",
  "probe_preflight",
  "inconclusive_response",
  "storage",
]);
const tools = new Map(
  descriptors.map((d) => [
    d.name,
    (d.inputSchema.properties?.action as { enum: string[] } | undefined)?.enum ?? [],
  ]),
);
const object = (v: unknown): Args => (v && typeof v === "object" && !Array.isArray(v) ? (v as Args) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const pick = (v: unknown, allowed: string[]) => (typeof v === "string" && allowed.includes(v) ? v : undefined);
const count = (v: unknown) =>
  Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 1e10 ? Number(v) : undefined;
const code = (v: unknown) => (typeof v === "string" && codes.has(v) ? v : undefined);
const statuses = [
  "observed",
  "verified",
  "preview",
  "refused",
  "uncertain",
  "partial",
  "failed",
  "unverified",
  "pending",
  "other",
];
const pauses = [
  "editor_pause",
  "editor_takeover",
  "editor_continue",
  "editor_restore",
  "editor_compare",
  "editor_disconnected",
  "transport_busy",
  "manual",
  "user_edit",
  "project_unavailable",
  "incomplete_snapshot",
  "audition_review",
  "readback_needed",
];
const origins = [
  "logic_process_output",
  "retained_logic_output",
  "pilot_bridge_output",
  "audio_file",
  "reference_file",
  "offline_render",
  "offline_mix",
  "isolated_vital",
  "synthetic_test",
  "mixed_sources",
];
// Shared with MCP response formatting so provenance never depends on the logging mode.
export function audioOrigin(out: Outcome) {
  return out.source === "logic_process_output"
    ? "logic_process_output"
    : out.instance
      ? "pilot_bridge_output"
      : out.skill
        ? "synthetic_test"
        : out.instrument === "vital"
          ? "isolated_vital"
          : out.inLogic === false
            ? "offline_mix"
            : "audio_file";
}
const issues = ["track_visibility", "region_visibility", "missing_division", "name_order_or_start_mismatch"];
// A label must be explicitly reviewed here before it can be persisted.
// Diagnostic values never come from track names or arbitrary report keys.
const qualityCodes = new Set([
  "ambiguous_role",
  "automation_unreadable",
  "check_audio_duration",
  "check_effect_chain",
  "check_instrument_slot",
  "check_live_channel",
  "complete_section_map",
  "confirm_recording_source",
  "event_difference",
  "full_length_print",
  "identify_audio_origin",
  "link_editable_source",
  "listen_in_logic",
  "listen_remaining_ranges",
  "missing_part",
  "mute_reference_or_alternate",
  "muted_performance",
  "no_performing_instrument",
  "output_missing",
  "parallel_full_length_audio",
  "placeholder_instrument",
  "reconcile_notes",
  "reference_requires_audio",
  "replace_pilot_processor",
  "section_review",
  "shared_instrument_setting",
  "solo_active",
  "stale_audio_role",
  "test_automation_response",
  "test_effect_response",
  "test_midi_response",
  "uncovered_voice",
  "unplanned_part",
  "verify_voice",
  "reference_mismatch",
]);
function groupedCodes(value: unknown) {
  const counts: Record<string, number> = {};
  for (const item of list(value)) {
    const id = object(item).code;
    if (typeof id === "string" && qualityCodes.has(id)) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}
const measure = (n: unknown, upper = 1) =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= upper ? Math.round(n * 1e6) / 1e6 : undefined;
const editNames = editSpec.properties.op.enum as string[];

export function route(name: string, a: Args) {
  const allowed = tools.get(name);
  return {
    tool: allowed ? name : "unknown",
    operation: allowed?.length
      ? (pick(a.action, allowed) ?? "invalid")
      : a.action === undefined
        ? "call"
        : "invalid",
  };
}

// Only map known conditions to fixed labels. Neither messages nor fragments of
// AJV paths, exception text, shell input or AX descriptions may be persisted.
const patterns: [RegExp, string][] = [
  [/forward (stack member|reference)/i, "forward_reference"],
  [/shared content|shared channel/i, "shared_target"],
  [/choose a supported display division/i, "missing_division"],
  [/Incomplete (visible arrangement|snapshot)/i, "incomplete_snapshot"],
  [/sequence ID/i, "sequence_capacity"],
  [/slot table|strip layout|slot strip/i, "strip_layout"],
  [/outside .*bounds|writable|raw .*outside/i, "parameter_bounds"],
  [/before content|project end|extendEndTick/i, "project_end"],
  [/stale|changed|mismatch|since preview/i, "stale_or_changed"],
  [/reviewDirty/, "review_dirty_scope"],
  [/[.\/]limit\b/, "page_limit"],
  [/takes no action|additional properties/i, "unexpected_field"],
  [/must have required property/i, "missing_field"],
  [/must be equal to one of/i, "invalid_choice"],
  [/must be [<>]=|must NOT have more than/i, "out_of_range"],
  [/blocked|alert|dialog/i, "blocked"],
  [/consent|authori[sz]|confirm/i, "confirmation"],
];
const reasonOf = (m: unknown) =>
  typeof m === "string" ? patterns.find(([re]) => re.test(m.slice(0, 500)))?.[1] : undefined;
export type Scope = { job?: string; project?: string; pause?: string };
export type Trace = {
  start: number;
  steps?: Args[];
  waitMs?: number;
  nativeCalls: number;
  nativeMs: number;
  activations: number;
  slowest?: string;
  slowestMs: number;
  firstFailure?: string;
  nativeCode?: string;
  live?: string;
  document?: string;
};
export const trace = new AsyncLocalStorage<Trace>();
export function sessionResult(tool: string, operation: string, out: Outcome) {
  const t = trace.getStore();
  if (!t) return;
  const r = route("logic_" + tool, { action: operation });
  const steps = (t.steps ??= []);
  if (steps.length < 32)
    steps.push({
      ...r,
      status: pick(out.status, statuses) ?? "other",
      code: code(out.code),
      saveSent: typeof out.saveSent === "boolean" ? out.saveSent : undefined,
      savedByLogic: typeof out.savedByLogic === "boolean" ? out.savedByLogic : undefined,
    });
}
export function queued(ms: number) {
  const t = trace.getStore();
  if (t) t.waitMs = Math.max(0, ms);
}
export function rememberDocument(t: Trace, out: Outcome) {
  if (typeof out.project !== "string" || out.status !== "observed") return;
  const windows = list(out.windows)
    .map(object)
    .filter((w) => w.arrange);
  const w =
    windows.find((w) => w.window === out.arrangeWindow) ?? (windows.length === 1 ? windows[0] : undefined);
  if (w && typeof w.document === "string" && w.document.startsWith("file:")) {
    t.live = out.project;
    t.document = w.document;
  }
}
export function observeNative(op: string, a: Args, result: Promise<Outcome>) {
  const t = trace.getStore();
  if (!t) return result;
  const start = performance.now();
  return result.then((out) => {
    try {
      const ms = Math.round(performance.now() - start);
      const { tool, operation } = route("logic_" + op, a);
      const name = op === "masterReload" ? "masterReload.apply" : tool + "." + operation;
      t.nativeCalls++;
      t.nativeMs += ms;
      t.activations += count(object(out.interaction).activations) ?? 0;
      if (ms >= t.slowestMs) {
        t.slowest = name;
        t.slowestMs = ms;
      }
      if (!t.firstFailure && ["partial", "unverified", "uncertain", "refused", "failed"].includes(out.status)) {
        t.firstFailure = name;
        t.nativeCode = code(out.code);
      }
      rememberDocument(t, out);
    } catch {
      /* Never affect dispatch or recovery. */
    }
    return out;
  });
}

export function requestFacts(name: string, a: Args) {
  const facts: Args = {};
  for (const key of ["steps", "edits", "changes", "checks", "clips"]) {
    if (Array.isArray(a[key])) facts[key + "Requested"] = a[key].length;
  }
  if (Array.isArray(a.edits)) {
    const counts: Record<string, number> = {};
    for (const edit of a.edits.slice(0, 256)) {
      const op = pick(object(edit).op, editNames);
      if (op) counts[op] = (counts[op] ?? 0) + 1;
    }
    facts.editKinds = counts;
  }
  if (name === "logic_hear" || name === "logic_listen") {
    for (const key of ["retain", "localOnly", "includeAudio", "reviewDirty"]) {
      if (typeof a[key] === "boolean") facts[key] = a[key];
    }
    facts.durationMs = count(a.durationMs);
  }
  if (a.ifRevision !== undefined) facts.conditionalRead = true;
  if (a.full === true) facts.fullRead = true;
  if (a.incremental === true) facts.incrementalRead = true;
  if (name === "logic_progress") {
    const m = object(a.milestone);
    facts.stage = pick(m.stage, stages);
    facts.decision = pick(m.decision, decisions);
    facts.method = pick(m.method, ["pilot", "localScript", "manual"]);
    facts.expectedEvents = count(m.expectedEvents);
    facts.actualEvents = count(m.actualEvents);
    facts.done = count(a.done);
    facts.total = count(a.total);
  }
  return facts;
}

const bools =
  "unchanged inLogic savedByLogic packageWritten audioVerified arrangementMatched sourceVerified clientListeningConfirmed stopConfirmed playheadRestored soloRestored audioDiscarded saveSent switchSent swapped closeSent opened conflict recoveryRequired reviewRequired retryWithoutInspection edited delivered productionAccepted readyForDelivery restored automaticReload taskPlaybackStopped matched".split(
    " ",
  );
const counts =
  "failedStep remainingSteps completedMoves reviewMoves remainingMoves mismatches unreadable omittedTrackCount omittedRegionCount renderedTracks renderedRegions audioCount retainedSeconds clockChecks".split(
    " ",
  );
export function outcomeFacts(name: string, a: Args, out: Outcome, t: Trace, scope: Scope) {
  const status = pick(out.status, statuses) ?? "other";
  const ok = ["observed", "verified", "preview"].includes(status);
  const nested = object(out.issue ?? out.interruption);
  const details = object(nested.details ?? out.details);
  const facts: Args = {};
  const error = code(out.code) ?? code(nested.code);
  const reason =
    pick(out.reason, ["package_digest_changed"]) ??
    pick(details.reason, ["pointer_down", "menu_tracking", "text_editing"]) ??
    (!ok ? (reasonOf(out.message) ?? reasonOf(nested.message)) : undefined);
  if (reason) facts.reason = reason;
  if (!ok && typeof out.message === "string")
    facts.editIndex = count(Number(/^Error: Edit (\d+) \(/.exec(out.message)?.[1]));
  for (const item of [details, nested, out]) {
    for (const key of bools) if (typeof item[key] === "boolean") facts[key] = item[key];
    for (const key of counts) if (count(item[key]) !== undefined) facts[key] = item[key];
    if (item.blockingWindow) facts.blockingWindow = true;
    if (Array.isArray(item.dispatched)) facts.dispatchCount = item.dispatched.length;
  }
  const bounce = name === "logic_bounce" || (name === "logic_files" && a.action === "save");
  if (bounce) {
    facts.phase = pick(out.phase, ["accepted", "rendering", "stable", "completed", "expired", "failed"]);
    facts.submission = pick(out.submission, ["sent", "pending", "uncertain"]);
    if (typeof out.expectedFramesChecked === "boolean") facts.expectedFramesChecked = out.expectedFramesChecked;
  }
  if (name === "logic_master") {
    facts.recoveryPhase = pick(out.recoveryPhase ?? details.recoveryPhase, [
      "disk_reconciled",
      "reattached",
      "preserve_live_edits",
      "await_window",
    ]);
    facts.cleanupPending = count(out.cleanupPending);
    if (typeof out.reconciled === "boolean") facts.reconciled = out.reconciled;
  }
  if (out.delta === true && typeof out.baseRevision === "string") {
    facts.deltaRead = true;
    const changes = object(out.changes);
    for (const section of ["tracks", "regions", "mixer"]) {
      const changed = object(changes[section]).changed;
      if (Array.isArray(changed)) facts[section + "Changed"] = changed.length;
    }
  }
  if (Array.isArray(out.completed)) facts.completedSteps = out.completed.length;
  if (Array.isArray(out.tracks)) facts.tracks = out.tracks.length;
  if (Array.isArray(out.regions)) facts.regions = out.regions.length;
  const batch = object(out.partialBatch ?? nested.partialBatch);
  if (Array.isArray(batch.verified)) {
    facts.completedMoves = batch.verified.length;
    facts.remainingMoves = list(batch.unsent).length;
    facts.reviewMoves = list(batch.review).length;
    facts.recoveryCandidates = list(batch.changes).length;
  }
  if (name === "logic_score" && a.action === "readBatch") facts.checks = count(out.count);
  const gaps = list(out.verificationIssues)
    .map((i) => pick(object(i).code, issues))
    .filter(Boolean);
  if (gaps.length) facts.verificationIssues = gaps;
  if (object(out.range).overflow === true) facts.endOverflow = true;
  if (object(out.range).review === true) facts.checkEnd = true;
  if (Array.isArray(out.pending)) facts.pendingChecks = out.pending.length;
  if (name === "logic_production" && Array.isArray(out.checks)) {
    const routing = object(out.checks.find((x) => object(x).item === "routing"));
    facts.routeIssues = list(object(routing.details).issues).length;
  }
  const origin =
    pick(out.audioOrigin, origins) ??
    pick(out.inputSource, origins) ??
    pick(out.source, origins) ??
    (out._audio || out._clips ? audioOrigin(out) : undefined);
  if (origin) facts.origin = origin;
  if (name === "logic_listen" && a.action === "reveal" && ok) {
    facts.verdict = pick(object(out.review).verdict, [
      "indistinguishable_pcm",
      "keep_both",
      "user_preference",
      "repeat_preference",
      "single_impression",
    ]);
  }
  const audioBytes = [out._audio, ...list(out._clips)].reduce<number>(
    (n, v) => n + (typeof v === "string" ? Buffer.byteLength(v, "base64") : 0),
    0,
  );
  if (audioBytes) facts.audioBytes = audioBytes;
  if (out.consent !== undefined)
    facts.consent = pick(out.consent, [
      "pending",
      "approved",
      "denied",
      "dismissed",
      "expired",
      "revoked",
      "none",
      "consumed",
      "unavailable",
    ]);
  if (t.steps?.length) facts.steps = t.steps;
  if (name === "logic_production") {
    const quality = object(out.nativeReport);
    const metrics = object(quality.signals);
    const q: Args = {};
    for (const key of [
      "performances",
      "mutedPerformances",
      "audioTracks",
      "longAudio",
      "effects",
      "movingLanes",
      "responses",
      "sections",
    ])
      if (count(metrics[key]) !== undefined) q[key] = metrics[key];
    if (quality.signals || Array.isArray(quality.issues) || Array.isArray(quality.warnings)) {
      q.issuesByCode = groupedCodes(quality.issues);
      q.warningsByCode = groupedCodes(quality.warnings);
      q.issues = list(quality.issues).length;
      q.warnings = list(quality.warnings).length;
      q.blockers = list(out.blockers).length;
      q.coverageComplete = object(quality.listening).complete === true;
      facts.quality = q;
    }
    if (["storage", "previewArchive", "archive"].includes(String(a.action))) {
      for (const key of ["copies", "references", "placed", "inactive", "mediaCount", "reviewCount"])
        if (count(out[key]) !== undefined) facts[key] = out[key];
      if (a.action === "archive" && status === "verified") facts.archivedFiles = count(out.copies);
    }
    if (["cleanup", "previewCleanup", "restore", "previewRestore"].includes(String(a.action))) {
      if (Array.isArray(out.files)) facts.filesPlanned = out.files.length;
      if (a.action === "cleanup" && Array.isArray(out.completed)) facts.quarantinedFiles = out.completed.length;
      if (a.action === "restore" && Array.isArray(out.completed)) facts.restoredFiles = out.completed.length;
    }
    if (a.action === "probe") {
      facts.probePhase = pick(out.phase, [
        "preflight",
        "baseline",
        "stage",
        "applying",
        "changed",
        "restore_preview",
        "restoring",
        "restored",
      ]);
      if (typeof out.draftReleased === "boolean") facts.draftReleased = out.draftReleased;
      facts.responseDelta = measure(out.delta, 1000);
      facts.responseDrift = measure(out.drift, 1000);
      const alignment = object(out.alignment);
      const offsets = list(alignment.offsets);
      if (typeof alignment.accepted === "boolean")
        facts.alignment = {
          accepted: alignment.accepted,
          reason: pick(alignment.reason, [
            "take_count",
            "sample_grid",
            "no_unique_shared_anchor",
            "inconsistent_anchors",
            "lag_limit",
            "weak_anchor",
            "shared_anchor",
          ]),
          offsets:
            offsets.length === 3 && offsets.every((v) => Number.isSafeInteger(v) && Math.abs(Number(v)) <= 7680)
              ? offsets.slice()
              : undefined,
          confidence: measure(alignment.confidence),
          commonFrames: count(alignment.commonFrames),
        };
      const raw = object(out.raw);
      if (typeof raw.passed === "boolean")
        facts.raw = {
          passed: raw.passed,
          delta: measure(raw.delta, 1000),
          drift: measure(raw.drift, 1000),
        };
      facts.probeKind = pick(out.probeKind, ["midi", "effect", "automation"]);
      facts.responseVerified = out.status === "verified" && out.restored === true;
      facts.continuedSolos = count(out.continuedSolos);
      if (typeof out.audioProcessRebound === "boolean") facts.audioProcessRebound = out.audioProcessRebound;
    }
  }
  if (["logic_hear", "logic_master", "logic_production"].includes(name)) {
    const metrics = object(object(out.nativeReport).signals);
    for (const key of ["controlledSolos", "soloPending"]) facts[key] = count(out[key] ?? metrics[key]);
  }
  if (t.nativeCalls)
    facts.native = {
      calls: t.nativeCalls,
      ms: t.nativeMs,
      slowest: t.slowest,
      slowestMs: t.slowestMs,
      firstFailure: t.firstFailure,
      code: t.nativeCode,
    };
  if (t.activations) facts.activations = t.activations;
  if (name === "logic_progress" && ok && a.milestone !== undefined) facts.reported = true;
  if (name === "logic_transcription") {
    facts.iterationRound = count(out.round ?? a.round);
    facts.iterationChoice = pick(out.decision, ["keep", "review", "revert"]);
    facts.iterationStop = pick(out.stopReason, [
      "target",
      "stalled",
      "max_rounds",
      "check_budget",
      "time_budget",
      "user_stop",
    ]);
    facts.iterationTier = pick(out.tier, ["tone", "phrase", "section", "mix", "delivery"]);
    facts.fidelityScope = pick(out.scope, ["score", "remake"]);
    facts.evidenceGaps = count(object(out.report).gaps);
    if (typeof out.metTarget === "boolean") facts.fidelityMet = out.metTarget;
  }
  if (name === "logic_progress" && a.action === "begin" && ok)
    facts.iterationMode = pick(a.iterationMode, ["standard", "iterative"]);
  if (name === "logic_master" && a.action === "prepare")
    facts.saveMethod = pick(out.saveMethod, ["foreground_document", "surface"]);
  if (name === "logic_master" && typeof out.pending === "boolean") facts.draftPending = out.pending;
  if (name === "logic_master" && a.action === "apply") facts.closedOnly = a.closedOnly === true;
  if (name === "logic_score" && a.action === "verifyVersion") facts.changed = count(out.changed);
  if (name === "logic_hear" && a.action === "auditionSet")
    facts.clipsFinished = count(out.finished) ?? list(out.clips).length;
  const pause = pick(scope.pause, pauses);
  if (pause) facts.paused = pause;
  const m = object(a.milestone);
  const needsReview =
    name === "logic_progress" &&
    ok &&
    (m.decision === "blocked" ||
      m.decision === "recheckNeeded" ||
      (m.expectedEvents !== undefined && m.actualEvents !== undefined && m.expectedEvents !== m.actualEvents));
  let issue: string | undefined;
  if (
    status === "unverified" &&
    bounce &&
    facts.submission === "sent" &&
    ["accepted", "rendering", "stable"].includes(String(facts.phase)) &&
    !error
  ) {
    // A healthy ongoing export is expected to await another observation.
    facts.renderPending = true;
  } else if (!ok) issue = error ?? gaps[0] ?? reason ?? status;
  else if (facts.reviewRequired || facts.conflict || facts.recoveryRequired || needsReview) issue = "review";
  else if (gaps.length) issue = gaps[0];
  else if (facts.endOverflow) issue = "project_end";
  else if (facts.mismatches) issue = "batch_difference";
  else if (facts.routeIssues) issue = "routing";
  else if (facts.readyForDelivery === false) issue = "production_review";
  else if (facts.changed) issue = "saved_difference";
  else if (facts.checkEnd) issue = "check_end";
  else if (facts.stopConfirmed === false || facts.playheadRestored === false) issue = "check_transport";
  else if (facts.omittedRegionCount || facts.omittedTrackCount) issue = "truncated";
  else if (t.activations && process.env.LOGIC_PILOT_INTERACTIVE !== "1") issue = "activation";
  return { status, issue, facts };
}
