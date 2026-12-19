import { Ajv } from "ajv";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;
export type Input = Record<string, Schema>;
export const obj = (properties: Input, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false as const,
});
export const str = (maxLength = 512, description?: string): Schema => ({
  type: "string",
  maxLength,
  ...(description ? { description } : {}),
});
export const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
export const num = (minimum = -1e10, maximum = 1e10): Schema => ({ type: "number", minimum, maximum });
export const int = (minimum = 0, maximum = 99999): Schema => ({ type: "integer", minimum, maximum });
export const bool: Schema = { type: "boolean" };
export const array = (items: Schema, maxItems = 64, minItems = 0): Schema => ({
  type: "array",
  items,
  maxItems,
  minItems,
});
export const scalar = { anyOf: [str(8192), num(-1e20, 1e20), bool] };
export const project = str(
  64,
  "Current p_ token from logic_state. Required for edits whenever a project is open.",
);
export const windowRef = str(64, "Exact w_ token. Re-read after changing windows.");
export const ref = str(600, "Control ref from a current inspection.");
export const confirm = { type: "boolean", description: "Set true only for an intended, authorized action." };
export const page = { limit: int(1, 200), offset: int(0, 1_000_000) };
export const query = str(240);
export const search = { query, ...page };
const mods = array(choice("command", "option", "control", "shift", "fn"), 5);
const path = array(str(512), 14, 1);
const file = str(4096, "Absolute local file path.");
const common = { project, window: windowRef };
const uiBase = { ...common, confirm };
export const descriptors: Tool[] = [];
export const safeActions = new Map<string, Set<string>>();
export function add(
  name: string,
  description: string,
  properties: Input,
  required: string[] = [],
  actions: string[] = [],
  readOnly: string[] = [],
) {
  const toolName = "logic_" + name;
  if (actions.length) {
    properties = { action: choice(...actions), ...properties };
    required = ["action", ...required];
  }
  const pure = readOnly.includes("*");
  descriptors.push({
    name: toolName,
    description,
    inputSchema: obj(properties, required),
    annotations: { readOnlyHint: pure, destructiveHint: !pure, openWorldHint: false, idempotentHint: pure },
  });
  safeActions.set(toolName, new Set(readOnly));
}
// Only fixed categories and counts may be attached to a progress update.
// Free-form titles, notes and track names never enter diagnostics.
export const stages = [
  "plan",
  "reference",
  "inventory",
  "rhythm",
  "expression",
  "revision",
  "transcription",
  "arrangement",
  "soundDesign",
  "routing",
  "mix",
  "audition",
  "mastering",
  "delivery",
  "recovery",
];
export const decisions = [
  "sourceChanged",
  "recheckPassed",
  "recheckNeeded",
  "keep",
  "revise",
  "blocked",
  "handoff",
];
const diagnosticKey = { type: "string", pattern: "^[0-9a-f]{16}$" };
add(
  "diagnostics",
  "Local Logic Pilot history across connections. Start with summary for errors, repeated reads, latency and recent runs. Use events with issuesOnly or a run, task, projectKey, absolute source .logicx or eventId. before is an exclusive cursor. Reports contain no conversation text. Resolve pending actions through current readback.",
  {
    hours: int(1, 720),
    tool: str(64, "Exact logic_ tool name"),
    operation: str(48),
    run: diagnosticKey,
    task: diagnosticKey,
    sessionKey: diagnosticKey,
    projectKey: diagnosticKey,
    source: file,
    issuesOnly: bool,
    limit: int(1, 50),
    before: int(1, Number.MAX_SAFE_INTEGER),
    eventId: int(1, Number.MAX_SAFE_INTEGER),
  },
  [],
  ["status", "summary", "events"],
  ["*"],
);
add(
  "mode",
  "Read the effective interaction policy and supported silent operations. Use the returned mode to select a route. Background is the default.",
  {},
  [],
  [],
  ["*"],
);
add(
  "doctor",
  "Check Logic installation, process, locale and macOS permissions. Read-only check.",
  {},
  [],
  [],
  ["*"],
);
add(
  "state",
  "Start here. Current project and window tokens, open dialogs, focus, dirty/temporary flags, playhead, tempo, key, meter and panel states. Does not activate Logic.",
  {},
  [],
  [],
  ["*"],
);
add(
  "snapshot",
  "Read transport, track and region headers, optional visible mixer and optional piano=true Piano Roll labels and selection. Does not open panels. Use the dedicated lists for a complete paginated inspection.",
  { project, regions: bool, mixer: bool, piano: bool, limit: int(1, 5000) },
  [],
  [],
  ["*"],
);
add(
  "dialog",
  "Inspect the active dialog, alert, sheet, project chooser or file panel. Returns labeled controls and refs. Read-only inspection.",
  { window: windowRef, detail: bool },
  [],
  [],
  ["*"],
);
add(
  "find",
  "Discover a task across semantic tools, live menus and the local key command catalog. Optional visible controls and local library. Set toolsOnly=true to search the catalog offline without contacting Logic. Use actual UI language for menu matches. Read-only discovery.",
  { query, toolsOnly: bool, visible: bool, includeLibrary: bool, limit: int(1, 24) },
  ["query"],
  [],
  ["*"],
);
add(
  "project",
  "Work on the current document. For a named project prefer logic_master prepare, or use checkpoint and save via a paired MCU session. A checkpoint captures the disk package, a Logic save includes manual edits. Only for an explicit user instruction in chat: checkpoint then loadVersion with project, path, expectedDigest, checkpoint, confirm, allowSwitch and userAuthorized=true. Alternatively use authorizeSwitch with project, path, expectedDigest, confirm and userAuthorized=true before loadVersion. For explicit multi-project tasks include allowedPaths listing all approved paths including the source. switchStatus and revokeSwitch manage this connection's grant. No chat text is sent. File dialogs, import and export use interactive mode. acknowledgeMissingUnit identifies one reviewed missing Pilot unit alert by window, expectedPID, missingUnit, button and confirm.",
  {
    ...uiBase,
    path: file,
    checkpoint: str(64),
    session: str(80),
    expectedDigest: str(64),
    allowSwitch: bool,
    userAuthorized: bool,
    allowedPaths: array(file, 64, 2),
    expectedPID: int(1, 2147483647),
    missingUnit: choice("Pilot Rack", "Pilot MIDI", "Pilot Bridge"),
    button: ref,
  },
  [],
  [
    "acknowledgeMissingUnit",
    "authorizeSwitch",
    "switchStatus",
    "revokeSwitch",
    "loadVersion",
    "launch",
    "activate",
    "hide",
    "open",
    "new",
    "templates",
    "checkpoint",
    "save",
    "saveAs",
    "saveCopy",
    "close",
    "bounce",
    "exportMidi",
    "exportSelectionMidi",
    "exportStems",
    "importMidi",
    "importAudio",
  ],
  ["switchStatus"],
);
add(
  "transport",
  "Read or change transport. seekTick uses absoluteTick from 0 at 960 PPQ with clock.positionToken from get and confirm. seek uses 1-based bar/beat. Optional division and tick require four exposed LCD fields. Set tempo in BPM. range uses inclusive start and exclusive end bars. temporaryLCD=true permits showing and restoring locator fields for range/locators. Switches and panels need enabled. Recording requires confirm. Stop is idempotent. Use visible controls.",
  {
    project,
    confirm,
    allowSound: bool,
    enabled: bool,
    bpm: num(5, 990),
    bar: int(1, 9999),
    beat: int(1, 64),
    division: int(1, 128),
    tick: int(1, 3840),
    absoluteTick: int(0, 380000000),
    positionToken: str(64),
    start: int(1, 9998),
    end: int(2, 9999),
    temporaryLCD: bool,
    panel: choice(
      "automation",
      "flex",
      "mixer",
      "library",
      "inspector",
      "editors",
      "smartControls",
      "quickHelp",
      "toolbar",
      "lists",
      "notes",
      "browsers",
    ),
  },
  [],
  [
    "get",
    "play",
    "stop",
    "record",
    "tempo",
    "seek",
    "seekTick",
    "locators",
    "range",
    "cycle",
    "countIn",
    "metronome",
    "panel",
  ],
  ["get"],
);
add(
  "tracks",
  "List rendered Logic track headers, create a track by kind, or target one track token. Volume value is dB. Pan is -64..63. Switches need enabled. Background protect, power, freeze, arm and monitor need expectedEnabled, expectedName, project, track and confirm, plus allowInput and allowSound to enable arm or monitor. Use logic_edit duplicateTrack to create from existing settings. Refresh tokens after structure/name changes. Stop before edits.",
  {
    project,
    track: str(64),
    expectedName: str(240),
    kind: choice("audio", "instrument", "midi", "dialog", "sessionPlayer"),
    expectedEnabled: bool,
    allowInput: bool,
    allowSound: bool,
    name: str(120),
    value: num(-96, 63),
    enabled: bool,
    detail: bool,
    confirm,
    ...search,
  },
  [],
  [
    "list",
    "create",
    "select",
    "rename",
    "volume",
    "pan",
    "mute",
    "solo",
    "arm",
    "monitor",
    "freeze",
    "protect",
    "power",
    "stack",
  ],
  ["list"],
);
const change = obj(
  {
    track: str(64),
    expectedName: str(240),
    field: choice("volume", "pan", "mute", "solo"),
    target: { anyOf: [num(-96, 63), bool] },
    expected: scalar,
  },
  ["track", "field", "target"],
);
add(
  "batch",
  "Preview up to 32 volume (dB), pan, mute or solo moves. Supply project and changes, then apply identical changes with the returned plan and confirm. Stops on first mismatch. Non-atomic, read partial results before acting.",
  { project, changes: array(change, 32, 1), confirm, plan: str(64) },
  ["project", "changes"],
  ["preview", "apply"],
  ["preview"],
);
add(
  "history",
  "Read the current undo/redo titles. In background require backgroundReady, session, a single-use 30 s ticket from list, expectedTitle, project, confirm and confirmLast for generic titles. For native layout edits pass both expectedLayout and resultLayout from the edit receipt, swapped for redo. Recheck the new state. Verify the affected property independently.",
  {
    project,
    confirm,
    expectedTitle: str(512),
    session: str(80),
    ticket: str(72),
    confirmLast: bool,
    expectedLayout: str(80),
    resultLayout: str(80),
  },
  [],
  ["list", "undo", "redo"],
  ["list"],
);
add(
  "regions",
  "List rendered track lanes and clips. Times are 1-based when available. Use fresh region tokens. select is exclusive unless add=true. move uses bar and a unique selected whole-bar clip. No overlaps. split and moveToPlayhead use the current LCD. Preview options before contextual choose. Region operations change selection.",
  {
    project,
    track: str(64),
    region: str(64),
    name: str(120),
    selectedOnly: bool,
    bar: int(1, 9999),
    enabled: bool,
    add: bool,
    detail: bool,
    path,
    confirm,
    ...search,
  },
  [],
  [
    "list",
    "select",
    "move",
    "rename",
    "duplicate",
    "split",
    "moveToPlayhead",
    "cycle",
    "delete",
    "options",
    "choose",
  ],
  ["list"],
);
add(
  "events",
  "Open an Event List for a fresh MIDI region, inspect live rows, or edit one note by exact row and event reference. Pitch and velocity use MIDI units. Duration fields use Logic display components. Refresh after every change. Editing temporarily disables MIDI preview. previewInsert/insert at current absoluteTick with optional note and division, or previewDelete/delete an exact row+event. Require sole selected MIDI region, track, regionName, stopped background project, visible Event List, MIDI Out off, no selected rows. Repeat plan and confirm. For 1–12 preflighted inserts/deletions in the same selected region use previewSequence/applySequence with relative noteRows [tick,pitch,duration,velocity,channel?], remove [{row,event}] and division. Recheck playheadRestored. audition explicitly sets the Event List MIDI Out switch using track, region, regionName, window, expectedEnabled, enabled and confirm. Restore its initial state after a note sync.",
  {
    ...common,
    region: str(64),
    note: obj(
      { pitch: int(0, 127), velocity: int(1, 127), channel: int(1, 16), durationTicks: int(1, 15360) },
      ["pitch", "velocity", "channel", "durationTicks"],
    ),
    division: { type: "integer", enum: [4, 8, 16, 32, 64] },
    plan: str(80),
    absoluteTick: int(0, 380000000),
    event: str(64),
    noteRows: array(array(int(0, 380000000), 5, 4), 12),
    remove: array(obj({ row: int(1, 192), event: str(64) }, ["row", "event"]), 12),
    track: str(64),
    regionName: str(256),
    expectedEnabled: bool,
    enabled: bool,
    confirm,
    row: int(1, 1000000),
    value: int(0, 960),
    field: choice("pitch", "channel", "velocity", "lengthBeats", "lengthDivisions", "lengthTicks"),
    detail: bool,
    ...page,
  },
  [],
  [
    "open",
    "list",
    "set",
    "audition",
    "close",
    "previewInsert",
    "insert",
    "previewDelete",
    "delete",
    "previewSequence",
    "applySequence",
  ],
  ["list", "previewInsert", "previewDelete", "previewSequence"],
);
add(
  "notes",
  "Use previewPatch/applyPatch with patches [{row,event,pitch?,velocity?,channel?,tick?,duration?}] for exact note-only edits with no row crossing. Repreview restorePatches to revert. Capture, compare, or rebuild the displayed Event List as MIDI. Requires its exact regionName and window. Supply a constant meter like 4/4, Logic display division (16 for /16), originBar and bpm. For compare supply file path and SMF trackIndex. Rebuild writes a new file, then compares every note. For an already exposed Event List, previewSync compares a base path and revised targetPath for the same trackIndex and applies at most 12 pitch/velocity field changes via applySync. Require the exact region and track, MIDI Out off, no selected event rows, plan and confirm. Optional allowTiming changes only start or duration on ordered, non-overlapping single lines with fixed pitch and channel. keepManual preserves conflicting notes.",
  {
    ...common,
    regionName: str(256),
    region: str(64),
    track: str(64),
    targetPath: file,
    keepManual: bool,
    plan: str(80),
    confirm,
    originBar: int(1, 9999),
    division: { type: "integer", enum: [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128] },
    meter: str(16),
    bpm: num(5, 990),
    output: file,
    path: file,
    trackIndex: int(1, 512),
    noteOnly: bool,
    allowTiming: bool,
    patches: array(
      obj(
        {
          row: int(1, 192),
          event: str(64),
          pitch: int(0, 127),
          velocity: int(1, 127),
          channel: int(1, 16),
          tick: int(0, 380000000),
          duration: int(1, 380000000),
        },
        ["row", "event"],
      ),
      48,
      1,
    ),
    ...page,
  },
  ["project", "window", "regionName", "originBar", "division", "meter", "bpm"],
  ["capture", "compare", "rebuild", "previewSync", "applySync", "previewPatch", "applyPatch"],
  ["capture", "compare", "previewSync", "previewPatch"],
);
add(
  "mixer",
  "Main Mixer must be open. list returns strip and slot tokens. open an editor, set fader dB, pan or send level dB, enable bypass/automation, preview options, or choose an exact path for inserts, instruments, buses, routing, automation or groups. expectedAfter verifies the new label.",
  {
    project,
    strip: str(64),
    slot: str(64),
    detail: bool,
    enabled: bool,
    value: num(-96, 63),
    confirm,
    path,
    expectedAfter: str(240),
    ...search,
  },
  [],
  ["list", "volume", "pan", "open", "bypass", "level", "automation", "options", "choose"],
  ["list"],
);
const editorChanges = array(
  obj(
    {
      ref,
      name: str(200),
      expected: num(-1e12, 1e12),
      value: num(-1e12, 1e12),
      unit: str(16),
      tolerance: num(0, 1),
    },
    ["name", "ref", "expected", "value", "unit"],
  ),
  8,
  1,
);
add(
  "plugins",
  "Find visible plug-in editors and parameters. For set, pass window, plugin, stripName, ref, expected raw value, value and displayed unit (dB, Hz, ms, %, empty for Q, or raw). Checkboxes use enabled. Change view to controls to expose more AU parameters. For up to eight exposed named sliders, snapshot then preview changes and apply the unchanged plan with confirmation. Close by exact editor identity.",
  {
    ...common,
    plugin: str(260),
    stripName: str(260),
    ref,
    expected: scalar,
    value: num(-1e12, 1e12),
    enabled: bool,
    tolerance: num(0, 100),
    unit: str(30),
    mode: choice("controls", "editor"),
    plan: str(70),
    confirm,
    changes: editorChanges,
    ...search,
  },
  [],
  ["windows", "parameters", "set", "view", "close", "snapshot", "preview", "apply"],
  ["windows", "parameters", "snapshot", "preview"],
);
add(
  "menu",
  "Search the current localized Logic menu hierarchy by query or path prefix. For invoke supply exact full path, window and confirm. A dispatch is not verification. Use logic_project for document lifecycle.",
  { ...uiBase, path, includeBranches: bool, ...search },
  [],
  ["list", "invoke"],
  ["list"],
);
add(
  "commands",
  "Index live expanded Key Commands via refresh, then search by name/group. cached reads the last index offline. invoke sends a mapped key using a command token. Shared bindings require the matching group and editor context. Check keypad source when ambiguous. Assignments are read-only.",
  { ...uiBase, command: str(64), group: str(240), keyboard: choice("pad", "main"), boundOnly: bool, ...search },
  [],
  ["refresh", "search", "cached", "invoke"],
  ["search", "cached"],
);
add(
  "inspect",
  "Inspect a visible Logic window or descend from a ref. Filter by query, role (AXSlider etc.), id, exact, searchHelp. Frames are absolute screen points. Results include action names, values, bounds and stable-checked refs. Use detail for help and writable attributes.",
  {
    window: windowRef,
    ref,
    ...search,
    role: str(100),
    id: str(250),
    depth: int(0, 45),
    budget: int(1, 24000),
    exact: bool,
    searchHelp: bool,
    writableOnly: bool,
    detail: bool,
  },
  [],
  [],
  ["*"],
);
add(
  "ui",
  "Act on one inspected control in the foreground Logic window. Supply confirm. Use expected to detect stale values. set uses native AX values. For perform pass an advertised axAction. Use logic_options for popup menus.",
  { project, ref, confirm, value: scalar, expected: scalar, axAction: str(420) },
  ["ref", "confirm"],
  [
    "press",
    "set",
    "select",
    "focus",
    "expand",
    "minimize",
    "fullscreen",
    "increment",
    "decrement",
    "showMenu",
    "confirm",
    "cancel",
    "raise",
    "perform",
  ],
);
add(
  "options",
  "Read or choose an exact path in a contextual menu. Give a menu control ref and confirm to open it. context=true invokes AXShowMenu. Without ref, use an already-open popup. Inspect results before repeating.",
  { ...uiBase, ref, context: bool, path, ...search },
  ["window"],
  ["list", "choose", "cancel"],
);
add(
  "key",
  "Send a single physical shortcut to foreground Logic only. key uses US names (space, return, enter, left, pad1 etc.) or code is a virtual key. Navigation times only. Recheck state. Prefer menus and actual bound Logic commands.",
  { ...uiBase, key: str(24), code: int(0, 126), modifiers: mods, times: int(1, 32), inField: bool },
  ["window", "confirm"],
);
add(
  "screen",
  "Return only the selected Logic window as an image. Optional local OCR. Crop [x,y,width,height] and geometry use window-relative points. No disk capture or whole-screen fallback. Content is returned to the requesting client.",
  { window: windowRef, ocr: bool, textOnly: bool, crop: array(num(0, 100000), 4, 4), maxWidth: int(360, 3000) },
  [],
  [],
  ["*"],
);
add(
  "gesture",
  "Target a visible Logic control ref or window-relative point x,y with geometry from logic_screen. Drag destination toX,toY uses the same units. Scroll dx/dy are pixels. Checks frontmost process and hit surface. Moves the real pointer. Verify afterward.",
  {
    ...uiBase,
    ref,
    geometry: str(64),
    x: num(0, 100000),
    y: num(0, 100000),
    toX: num(0, 100000),
    toY: num(0, 100000),
    fractionX: num(0, 1),
    fractionY: num(0, 1),
    dx: int(-5000, 5000),
    dy: int(-5000, 5000),
    durationMs: int(80, 3000),
    modifiers: mods,
  },
  ["window", "confirm"],
  ["click", "double", "triple", "right", "hover", "drag", "hold", "scroll"],
);

add(
  "library",
  "Search the local Logic 13 library index by localized or source name. Optionally filter by type or loop BPM. audioUnits lists registered Audio Units. No downloads or launches. For live stock plug-ins use mixer options.",
  {
    kind: choice("patch", "instrument", "audio", "loop", "sample", "preset", "impulse", "template"),
    bpm: int(1, 990),
    includeUnavailable: bool,
    ...search,
  },
  [],
  ["search", "audioUnits"],
  ["*"],
);
add(
  "package",
  "Read saved .logicx metadata, alternatives and bundled media paths without opening Logic.",
  { path: file, ...page },
  ["path"],
  [],
  ["*"],
);
add(
  "files",
  "Navigate the current Logic open or save panel only. select verifies the selected file URL. prepareSave sets a new path without submitting. open/save require confirm and refuse overwrites. Use absolute paths. File panels may trigger macOS privacy prompts.",
  {
    ...uiBase,
    path: file,
    checkpoint: str(64),
    expectedFrames: int(1, Number.MAX_SAFE_INTEGER),
    deadlineSeconds: int(10, 86400),
  },
  ["window"],
  ["select", "open", "prepareSave", "save", "cancel"],
);
add(
  "transfer",
  "Start from the main project. Import a MIDI/audio file from an absolute path (check actual region placement), export MIDI, or save to a fresh .logicx path. Opens the file menu, uses a verified system picker and checks the result. Stops at extra prompts. Verify each transfer.",
  { project, path: file, confirm },
  ["project", "path", "confirm"],
  ["importMidi", "importAudio", "exportMidi", "exportSelectionMidi", "saveAs", "saveCopy"],
);
add(
  "bounce",
  "Use status with bounceId to follow an accepted export across connections until verified or expired. Real-time rendering uses allowSound. Inspect the current Bounce dialog, prepare an exact start/end bar range, or render one new interleaved PCM file. End is exclusive. Path extension sets format. Additional targets, Music library exports and overwrites are refused. Render uses current settings unless specified. Read actual path (AIFF may become .aif).",
  {
    ...uiBase,
    path: file,
    start: int(1, 9998),
    end: int(2, 9999),
    type: choice("AIFF", "WAVE", "CAF"),
    bits: choice("16", "24", "32"),
    sampleRate: choice("44.1", "48", "88.2", "96", "176.4", "192"),
    normalize: choice("off", "on", "protection"),
    tail: bool,
    offline: bool,
    allowSound: bool,
    bounceId: str(64),
    expectedFrames: int(1, Number.MAX_SAFE_INTEGER),
    deadlineSeconds: int(10, 86400),
  },
  [],
  ["inspect", "status", "prepare", "render"],
  ["inspect", "status"],
);
add(
  "audio",
  "Read local audio metadata, analyze a bounce (sample peak, estimated true peak, RMS, gated LUFS for mono/stereo, clipping, correlation, optional peak envelope), or return a PCM16 MCP audio preview up to 12 seconds. Does not play sound or change volume.",
  { path: file, start: num(0, 10000000), seconds: num(0.001, 36000), truePeak: bool, bins: int(0, 500) },
  ["path"],
  ["info", "analyze", "preview"],
  ["*"],
);

const beat = num(0, 100000),
  channel = int(1, 16),
  data7 = int(0, 127);
const note = obj(
  {
    pitch: { anyOf: [data7, str(8)] },
    start: beat,
    duration: num(0.00001, 100000),
    velocity: int(1, 127),
    channel,
  },
  ["pitch", "start", "duration"],
);
const cc = obj({ beat, controller: data7, value: data7, channel }, ["beat", "controller", "value"]);
const bend = obj({ beat, value: int(-8192, 8191), channel }, ["beat", "value"]);
const curve = obj(
  {
    start: beat,
    end: beat,
    controller: data7,
    target: int(1, 8),
    channel,
    from: num(0, 127),
    to: num(0, 127),
    shape: choice("linear", "smooth", "hold"),
    steps: int(1, 512),
  },
  ["start", "end", "from", "to"],
);
const part = obj(
  {
    name: str(180),
    channel,
    program: data7,
    notes: array(note, 40000),
    cc: array(cc, 40000),
    bends: array(bend, 20000),
    curves: array(curve, 180),
  },
  ["name"],
);
add(
  "midi",
  "Read, compose or transform local SMF 0/1 files. Beats are zero-based quarter notes. Scientific pitch C4=60. Channels 1–16, program 0–127. TrackIndex includes conductor. Grid in quarter notes. Compose uses tracks/notes, bends, CC, tempo/meter maps, optional key -7 flats to 7 sharps. Curves use one CC controller (0–127) or Pilot target slot (normalized 0–1, channel 16). Transform keeps non-note events. Outputs new files only. Use project open/import separately.",
  {
    path: file,
    output: file,
    tracks: array(part, 128, 1),
    ppq: int(24, 9600),
    bpm: num(5, 990),
    length: beat,
    tempos: array(obj({ beat, bpm: num(5, 990) }, ["beat", "bpm"]), 4000),
    meters: array(
      obj({ beat, numerator: int(1, 64), denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32, 64] } }, [
        "beat",
        "numerator",
        "denominator",
      ]),
      1000,
    ),
    markers: array(obj({ beat, name: str(180) }, ["beat", "name"]), 5000),
    key: int(-7, 7),
    minor: bool,
    trackIndex: int(1, 512),
    transpose: int(-127, 127),
    offsetBeats: num(-100000, 100000),
    grid: num(0.0001, 64),
    swing: num(-0.49, 0.49),
    strength: num(0, 1),
    velocityScale: num(0, 4),
    durationScale: num(0.001, 32),
    ...page,
  },
  [],
  ["read", "compose", "transform"],
  ["read"],
);

add(
  "live_midi",
  "List Logic virtual input ports or send a bounded MIDI performance. Requires a selected track token, destination and confirm. Audible output, routing and recording cannot be inferred from driver acceptance. target and targetRamp require previously learned PilotTargets.js routing. targetRamp sends 1–8 simultaneous normalized transitions (20–2000 ms) after checking a unique selected track and expectedName. Once submitted, scheduled CC messages cannot be recalled. release sends sustain-off/all-notes-off on one channel.",
  {
    project,
    confirm,
    allowSound: bool,
    track: str(64),
    destination: str(64),
    channel,
    controller: data7,
    value: int(-8192, 8191),
    duringRecording: bool,
    expectedName: str(260),
    durationMs: int(20, 2000),
    shape: choice("linear", "smooth"),
    targets: array(obj({ slot: int(1, 8), from: num(0, 1), to: num(0, 1) }, ["slot", "from", "to"]), 8, 1),
    learned: bool,
    slot: int(1, 8),
    normalized: num(0, 1),
    notes: array(
      obj({ pitch: data7, velocity: int(1, 127), atMs: int(0, 11999), durationMs: int(1, 12000) }, ["pitch"]),
      128,
      1,
    ),
  },
  [],
  ["ports", "notes", "cc", "bend", "pressure", "program", "target", "targetRamp", "release"],
  ["ports"],
);
add(
  "surface",
  "Optional two-way Mackie Control over dedicated CoreMIDI ports. Start only with consent, then pair both ports once in Logic. status reads the current session, strip bank and LEDs. compare checks these against exposed Logic controls and reports read-only savePreflight blockers. Identify the actual target before writing. sync sends only a connection query. First discovery may show Logic’s setup window. Writes require confirm, fresh session and active project token. Save requires a verified checkpoint and a named, modified project. Channels require unique full track and LCD labels, strip 1–8 and bank. panStep and instrumentStep rotate one already assigned encoder by signed 1–4 steps. Supply both LCD rows and expectedValue (signed pan or raw editor value). instrumentStep requires a verified editor. On an existing IN name display only, instrumentPage checks track, stripName, plugin, bank and header before toggling NAME/VALUE. pageStep needs the returned ticket, exact labels, bank and steps. Use the latest ticket with endPage to return to the name display. Use current bar and beat for createMarker, previousMarker or nextMarker. These require both Marker and Nudge modes off. Use current bank and command feedback.",
  {
    project,
    confirm,
    session: str(80),
    bank: str(64),
    direction: choice("left", "right"),
    track: str(64),
    bar: int(1, 9999),
    beat: int(1, 64),
    expectedLabel: str(7),
    expectedDisplay: str(7),
    ticket: str(70),
    steps: int(-4, 4),
    expectedValue: num(-1e12, 1e12),
    plugin: str(260),
    stripName: str(260),
    ref,
    window: windowRef,
    strip: int(1, 8),
    raw: int(0, 16383),
    expectedRaw: int(0, 16383),
    checkpoint: str(64),
    enabled: bool,
    allowSound: bool,
  },
  [],
  [
    "status",
    "compare",
    "start",
    "disconnect",
    "sync",
    "save",
    "stop",
    "play",
    "cycle",
    "metronome",
    "mute",
    "solo",
    "select",
    "fader",
    "panStep",
    "instrumentStep",
    "instrumentPage",
    "pageStep",
    "endPage",
    "previousMarker",
    "nextMarker",
    "createMarker",
    "bank",
  ],
  ["status", "compare"],
);
add(
  "au",
  "Legacy maintenance for an existing Pilot Bridge. New projects use the automatic task window without an insert. Only this utility's own trim (dB), balance (-100..100), stereo width (0..200%) and integer tag (0..999) are addressable. Require exact instance, expected current value and confirm. Use meter for short, sparse peak/RMS observations during existing playback. No fresh block is different from silence. A rendered value is stronger evidence than a parameter set. No activation, recording or playback. Instances may belong to another host. Only edit an identified instance.",
  {
    instance: str(24),
    parameter: choice("trim", "balance", "width", "tag"),
    value: num(-100, 999),
    expected: num(-100, 999),
    expectedTag: int(0, 999),
    afterSequence: int(0, 1e13),
    durationMs: int(100, 8000),
    timeoutMs: int(1, 8000),
    confirm,
  },
  [],
  ["list", "read", "wait", "meter", "set"],
  ["list", "read", "wait", "meter"],
);
add(
  "midi_fx",
  "Legacy maintenance only. Read Pilot MIDI by exact instance and tag. Use native MIDI for production. Transpose (-24..24 semitones), velocity scale (1..200 percent) and tag (0..999) are integers. It transforms incoming MIDI 1 channel events only. Applies to subsequent MIDI messages. Read event counts with read or wait. Confirm the intended host and instance before set.",
  {
    instance: str(24),
    parameter: choice("transpose", "velocity", "tag"),
    value: int(-24, 999),
    expected: int(-24, 999),
    expectedTag: int(0, 999),
    afterSequence: int(0, 1e13),
    timeoutMs: int(1, 8000),
    confirm,
  },
  [],
  ["list", "read", "wait", "set"],
  ["list", "read", "wait"],
);
const synthIdentity = {
  instrument: choice("alchemy", "retro", "vital"),
  project,
  window: windowRef,
  stripName: str(300),
};
add(
  "synth",
  "Inspect Alchemy, Retro Synth and Vital resources locally. list detects components, parameters and presets read catalogs, bindings proposes eight Scripter targets. Use preset and otherPreset tokens for inspectPreset and comparePresets. Stored raw values only, Retro Synth reports file hashes only. Catalog IDs are not write addresses. Vital parameters belong to a fresh isolated AU. For an already exposed Logic editor use snapshot, preview and apply with exact project/window/strip identity. Only numeric AX sliders. For live control choose the existing editor.",
  {
    ...synthIdentity,
    ...search,
    preset: str(48),
    otherPreset: str(48),
    view: choice("surface", "editor", "smart", "audioUnit"),
    changes: editorChanges,
    plan: str(70),
    confirm,
  },
  [],
  [
    "list",
    "parameters",
    "presets",
    "bindings",
    "inspectPreset",
    "comparePresets",
    "snapshot",
    "preview",
    "apply",
  ],
  ["list", "parameters", "presets", "bindings", "inspectPreset", "comparePresets", "snapshot", "preview"],
);
add(
  "patch",
  "Read the supported raw fields of a local Alchemy or Vital preset by logic_synth preset token. Preview 1–32 changes, then export with plan and confirm into an entirely new folder. The filename changes. Preset authorship and assets remain in the copy. Use the exported variant in the target instrument.",
  {
    instrument: choice("alchemy", "vital"),
    preset: str(48),
    name: str(80),
    directory: file,
    plan: str(80),
    ...search,
    confirm,
    changes: array(obj({ field: str(100), expected: num(), raw: num() }, ["field", "expected", "raw"]), 32, 1),
  },
  ["instrument", "preset"],
  ["fields", "preview", "export"],
  ["fields", "preview"],
);
const vitalDesign = obj({
  attackMs: num(0.2, 8000),
  decayMs: num(1, 8000),
  sustain: num(0, 1),
  releaseMs: num(5, 8000),
  cutoffHz: num(30, 17500),
  resonance: num(0, 0.9),
  unison: int(1, 8),
  detunePct: num(0, 45),
  width: num(0, 1),
  tone: num(0, 1),
  secondLevel: num(0, 0.65),
  secondSemitones: int(-24, 24),
  chorus: num(0, 0.55),
  reverb: num(0, 0.6),
  delay: num(0, 0.4),
  motionHz: num(0.03125, 8),
  motionDepth: num(0, 0.22),
  contour: num(0, 0.45),
  levelDb: num(-36, 0),
});
const matrix = obj({
  oscillators: array(
    obj(
      {
        index: int(1, 3),
        level: num(0, 1),
        frame: num(0, 255),
        pan: num(-1, 1),
        semitones: int(-36, 36),
        cents: num(-100, 100),
        detunePct: num(0, 45),
        voices: int(1, 8),
        spread: num(0, 1),
        frames: array(
          obj({ position: int(0, 255), harmonics: array(num(-1, 1), 32, 1) }, ["position", "harmonics"]),
          8,
          1,
        ),
      },
      ["index"],
    ),
    3,
    1,
  ),
  lfos: array(
    obj(
      {
        index: int(1, 4),
        rateHz: num(0.03125, 16),
        phase: num(0, 1),
        smooth: bool,
        points: array(obj({ x: num(0, 1), value: num(0, 1), power: num(-5, 5) }, ["x", "value"]), 24, 2),
      },
      ["index"],
    ),
    4,
    1,
  ),
  envelopes: array(
    obj(
      {
        index: int(1, 4),
        attackMs: num(0.2, 8000),
        holdMs: num(0, 8000),
        delayMs: num(0, 8000),
        decayMs: num(1, 8000),
        sustain: num(0, 1),
        releaseMs: num(5, 8000),
      },
      ["index"],
    ),
    4,
    1,
  ),
  macros: array(num(0, 1), 4, 4),
  polyphony: int(1, 16),
  glideMs: num(1, 2000),
  legato: bool,
  filterBlend: num(0, 2),
  driveDb: num(0, 18),
  replaceRoutes: bool,
  routes: array(
    obj(
      {
        source: choice(
          "env_1",
          "env_2",
          "env_3",
          "env_4",
          "lfo_1",
          "lfo_2",
          "lfo_3",
          "lfo_4",
          "macro_control_1",
          "macro_control_2",
          "macro_control_3",
          "macro_control_4",
          "velocity",
          "mod_wheel",
        ),
        destination: choice(
          "filter_1_cutoff",
          "filter_1_resonance",
          "filter_1_drive",
          "filter_1_blend",
          "osc_1_level",
          "osc_2_level",
          "osc_3_level",
          "osc_1_pan",
          "osc_2_pan",
          "osc_3_pan",
          "osc_1_wave_frame",
          "osc_2_wave_frame",
          "osc_3_wave_frame",
          "osc_1_tune",
          "osc_2_tune",
          "osc_3_tune",
          "osc_1_unison_detune",
          "osc_1_stereo_spread",
          "reverb_dry_wet",
          "delay_dry_wet",
          "chorus_dry_wet",
        ),
        amount: num(-1, 1),
        bipolar: bool,
        power: num(-5, 5),
      },
      ["source", "destination", "amount"],
    ),
    16,
  ),
});
const recipeFields = {
  matrix,
  style: choice("pad", "bass", "keys", "pluck", "lead"),
  wave: choice("sine", "triangle", "saw", "pulse", "glass", "velvet"),
  name: str(80),
  controls: vitalDesign,
  changes: array(
    obj({ name: str(200), raw: num(-1e8, 1e8), expected: num(-1e8, 1e8) }, ["name", "raw"]),
    96,
    0,
  ),
  notes: array(
    obj({ pitch: int(0, 127), startMs: int(0, 11998), durationMs: int(1, 11999), velocity: int(1, 127) }, [
      "pitch",
      "startMs",
      "durationMs",
    ]),
    128,
    1,
  ),
  tailMs: int(1, 6000),
};
add(
  "rack",
  "Legacy Pilot Rack maintenance only (rk-…). Production uses direct Vital. For ordinary Vital instances use synth. Preview using recipe, snapshot, instance, expectedPID, expectedTag and revision. Confirm apply using the fresh plan. Use previewRestore/restore to switch back. No transport, notes, editor or project save.",
  {
    instance: str(32),
    expectedPID: int(1, 2147483647),
    expectedTag: int(1, 999),
    revision: str(100),
    snapshot: str(64),
    recipe: obj(recipeFields, ["name", "wave", "style", "controls", "changes", "notes", "tailMs"]),
    plan: str(80),
    confirm,
    ...search,
  },
  [],
  ["list", "read", "preview", "apply", "previewRestore", "restore"],
  ["list", "read", "preview", "previewRestore"],
);
add(
  "vital",
  "Design a new Vital patch using an isolated local AU with no speaker or Logic project. render measures a built-in phrase, explicit notes or one local MIDI track (midiPath and trackIndex, optional fromBeat/toBeat and midiChannel), and returns a reusable recipe and snapshot. refine uses new renders to approach a peak or spectral centroid target. Inspect withinTolerance. Set includeAudio only for a requested WAV preview. export requires the returned recipe fields at top level, snapshot and confirm, and creates a new directory containing .vital, .wav, .mid and recipe.json. Use matrix for three additive oscillators, envelopes, LFO breakpoints and modulation routes. replaceRoutes defaults false. Pass the returned recipe to logic_rack for a separate live switch. Raw overrides use distinct exact names and raw AU units from logic_synth parameters.",
  {
    midiPath: file,
    trackIndex: int(1, 512),
    fromBeat: beat,
    toBeat: beat,
    midiChannel: channel,
    ...recipeFields,
    targetPeakDbFS: num(-30, -3),
    targetCentroidHz: num(40, 8000),
    includeAudio: bool,
    directory: file,
    snapshot: str(64),
    confirm,
  },
  [],
  ["render", "refine", "export"],
  ["render", "refine"],
);
add(
  "sync",
  "Plan and stage a named multitrack interchange folder outside Logic. Use preview with a new absolute directory, name, mono/stereo tracks at one rate and optional corresponding MIDI, then stage with the same inputs, plan and confirm. Stage is not an import. Inspect checks hashes, verify matches visible Logic headers and regions. First import requires an explicitly interactive session, one saved project, a fresh checkpoint and the unchanged plan. Read the resulting arrangement.",
  {
    directory: file,
    name: str(80),
    project,
    plan: str(80),
    checkpoint: str(80),
    confirm,
    midiPath: file,
    tracks: array(
      obj(
        {
          name: str(80),
          role: choice(
            "pad",
            "bass",
            "lead",
            "pluck",
            "keys",
            "piano",
            "drums",
            "strings",
            "guitar",
            "vocals",
            "audio",
          ),
          path: file,
          gainDb: num(-60, 6),
        },
        ["path"],
      ),
      48,
      1,
    ),
  },
  ["directory"],
  ["preview", "stage", "inspect", "verify", "import"],
  ["preview", "inspect", "verify"],
);
add(
  "progress",
  "Use begin with goal=production for original work. For transcription or faithful remakes use goal=transcription or remake, get a fresh logic_transcription offer, ask the user including quota cost, and submit the choiceId and actual iterationMode. Only iterative opts in. Use normal progress without a goal for short edits. The collaboration window opens in place. Use update for decisions and actual work, finish after production certify, or finish with handoff=true and no delivery milestone for a work in progress. Viewing Logic and existing edits are supported. Honor operator pause and takeover, then check and resume. display=manual keeps the window closed.",
  {
    project,
    display: choice("auto", "manual"),
    versionLabel: str(48),
    listeningNote: str(120),
    incremental: bool,
    goal: choice("production", "edit", "transcription", "remake", "tone"),
    choiceId: str(64),
    iterationMode: choice("standard", "iterative"),
    handoff: bool,
    milestone: obj(
      {
        stage: choice(...stages),
        decision: choice(...decisions),
        method: choice("pilot", "localScript", "manual"),
        expectedEvents: int(0, 10000000),
        actualEvents: int(0, 10000000),
      },
      ["stage"],
    ),
    trackStatus: array(
      obj({ name: str(48), note: str(52), track: str(64, "Live track reference for duplicate names.") }, [
        "name",
        "note",
      ]),
      64,
    ),
    title: str(80),
    total: int(1, 999),
    done: int(0, 999),
    note: str(240),
    review: str(70),
    instance: str(24),
    expectedTag: int(0, 999),
    confirm,
  },
  [],
  ["begin", "bind", "unbind", "update", "status", "check", "pause", "resume", "show", "hide", "finish"],
  ["status", "check"],
);
const bindingID = str(32, "A persistent user-selected ID for this visible target.");
add(
  "workspace",
  "Durable project links and guarded incremental sync. suggest proposes links from a source folder. previewLinks/relink replace the complete set after manual renames or imports. create in a new directory with a project and links (id, current track, optional unique region, optional sourceClip from a logic_sync source) or a template profile. status and history are offline. check compares hand edits and interruptions. accept uses a fresh review and confirms the observed baseline without sending edits. update or attach progress with the exact head. preview changes, a direct child timeline target, or useProfile. By default stop on conflicts. keepManual preserves contested fields. selectTargets opts in to temporary exact selection and restoration. Confirm the same request and plan for apply. previewRestore then restore for the most recent verified operation. Use structure only for one adjacent duplicate or split with a learned assignment on an exact selection. Resulting intervals are pinned. No playback, file import, plug-in insertion or save.",
  {
    directory: file,
    project,
    source: file,
    template: file,
    target: file,
    structure: obj(
      {
        operation: choice("split", "duplicate"),
        id: bindingID,
        newId: bindingID,
        destination: str(80),
        expectedTitle: str(230),
        binding: str(64),
        learned: bool,
        allowSplit: bool,
      },
      ["operation", "id", "newId", "destination", "expectedTitle", "binding", "learned"],
    ),
    head: str(64),
    title: str(80),
    total: int(1, 999),
    done: int(0, 999),
    note: str(240),
    plan: str(80),
    review: str(80),
    confirm,
    links: array(
      obj({ id: bindingID, track: str(64), region: str(64), sourceClip: str(24), pinBounds: bool }, [
        "id",
        "track",
      ]),
      48,
      1,
    ),
    changes: array(
      obj(
        {
          id: bindingID,
          field: choice("volumeDb", "pan", "move", "trimStart", "trimEnd"),
          value: num(-96, 9999),
        },
        ["id", "field", "value"],
      ),
      40,
      1,
    ),
    useProfile: bool,
    selectTargets: bool,
    keepManual: bool,
    ...page,
  },
  [],
  [
    "suggest",
    "previewLinks",
    "relink",
    "create",
    "status",
    "history",
    "check",
    "accept",
    "update",
    "attach",
    "preview",
    "apply",
    "previewRestore",
    "restore",
  ],
  ["status", "history", "check", "preview", "previewRestore", "suggest", "previewLinks"],
);
const templateProfile = obj(
  {
    id: str(32),
    name: str(160),
    instrument: choice("alchemy", "retro", "vital"),
    inserts: array(str(160), 32),
    sends: array(str(160), 32),
    output: str(160),
    bridgeID: int(1, 999),
    midiID: int(1, 999),
    rackID: int(1, 999),
    volumeDb: num(-96, 6),
    pan: int(-64, 63),
  },
  ["id", "name"],
);
add(
  "template",
  "Reuse an intact, saved .logicx project as an offline template. standard verifies a direct-instrument starter and reports stereoConflicts. previewDirect/createDirect copies a sealed empty starter without Pilot processors and repairs confirmed stereo ChromaVerb mismatches. Optional diskSnapshot pins the exact saved digest for offline copying only, excluding any live edits. blueprint suggests a trio or layout=studio for six channels, direct instruments, effects and returns. For capture use preview with source=.logicx, name, new directory and optional profile. For a new independent project use previewInstance with source=template folder. Repeat with capture/instantiate, plan, confirm. inspect rechecks the sealed folder. compare reads visible channel labels against an existing project. Preserves preconfigured inserts and buses, leaving the document closed. External assets may be needed.",
  {
    separateCopy: {
      type: "boolean",
      description: "Only for a user-requested separate project during an attached job.",
    },
    diskSnapshot: str(64),
    project,
    name: str(80),
    source: file,
    directory: file,
    profile: array(templateProfile, 48),
    layout: choice("trio", "studio"),
    plan: str(80),
    confirm,
  },
  [],
  [
    "standard",
    "blueprint",
    "preview",
    "capture",
    "inspect",
    "previewInstance",
    "instantiate",
    "compare",
    "previewDirect",
    "createDirect",
  ],
  ["standard", "blueprint", "preview", "inspect", "previewInstance", "compare", "previewDirect"],
);
const stackOperations = ["folderStack", "summingStack", "flattenStack", "deleteEmptyTrack"];
const assignmentOnly = [
  "duplicate",
  "duplicateContents",
  "nameFromTrack",
  "newInstrument",
  "newAudio",
  "sameInstrument",
  "nextInstrument",
  ...stackOperations,
];
const editOperations = [
  "sameInstrument",
  "nextInstrument",
  ...stackOperations,
  "split",
  "duplicate",
  "moveToPlayhead",
  "trimStart",
  "trimEnd",
  "duplicateTrack",
  "duplicateContents",
  "nameFromTrack",
  "captureMIDI",
  "newInstrument",
  "newAudio",
];
const routeIdentity = {
  project,
  operation: choice(...editOperations),
  destination: str(80),
  expectedTitle: str(230),
  learned: bool,
  confirm,
};
add(
  "mapping",
  "Named Logic controller assignments over the one Logic virtual input, channel 15 CC 102–118. catalog returns fixed routes. learn sends ONE pulse only to an explicitly prepared Key Command Assignments Learn row. No UI is opened. After the user verifies the assignment and exits Learn, use attest with learned, expectedTitle, project, destination, operation and confirm to bind the route for this project. Use the actual learned assignment.",
  { ...routeIdentity, learning: bool },
  [],
  ["catalog", "learn", "attest"],
  ["catalog"],
);
add(
  "edit",
  "Guarded, background-only native Tracks edits in one named, stopped Logic project without active user edits. inspect checks exposed controls. Select the exact track and (for clip edits) the sole target region first. preview then apply with the same inputs, plan and confirm. Direct split requires the toolbar. moveToPlayhead, moveToBar, trimStart and trimEnd use the visible bar grid. Supply bar for absolute moves and trims. duplicateTrack creates a new empty track with copied settings. captureMIDI commits the existing Flashback buffer only with explicit captureExisting consent. A mapped route requires the matching user-declared assignment. For direct moves and edge trims, use restore with the project, receipt and confirm on the same connection. Avoid global undo for geometry. Re-read after one operation. Reconcile against the current layout.",
  {
    ...routeIdentity,
    operation: choice(...editOperations, "moveToBar"),
    receipt: str(80),
    track: str(64),
    expectedName: str(240),
    region: str(64),
    route: choice("direct", "assignment"),
    binding: str(64),
    plan: str(80),
    bar: int(1, 9999),
    allowDelete: bool,
    checkpoint: str(64),
    stackTracks: array(str(64), 32, 2),
    allowSplit: bool,
    captureExisting: bool,
    instrumentConfirmed: bool,
  },
  ["project"],
  ["inspect", "preview", "apply", "restore"],
  ["inspect", "preview"],
);
const processing = {
  saturation: num(0, 1),
  driveDb: num(0, 24),
  gainDb: num(-60, 18),
  widthPct: num(0, 200),
  highPassHz: num(15, 18000),
  eq: array(
    obj(
      {
        kind: choice("bell", "lowShelf", "highShelf", "highPass", "lowPass"),
        hz: num(15, 20000),
        gainDb: num(-18, 18),
        q: num(0.2, 12),
      },
      ["hz"],
    ),
    6,
    1,
  ),
  compressor: obj(
    {
      thresholdDb: num(-60, -1),
      ratio: num(1, 20),
      attackMs: num(0.1, 200),
      releaseMs: num(10, 1800),
      makeupDb: num(-12, 12),
    },
    ["thresholdDb", "ratio"],
  ),
};
add(
  "mix",
  "Use suggest for measured settings and an alternative mix without audio or writes. Try style balanced, warm or open, intensity and focusTrack. Optionally pass project and workspace to preview relative gain changes on exact links. Preview or render a local logic_sync or logic_arrange revision without opening Logic. Respects clip timing and level/pan envelopes. Strip gain and panOffset are additive. Optional saturation mix and driveDb, EQ, linked compression (sidechainTrack uses another track before strip processing and mute), width, shared reverb and echo, loudness goal and true-peak guard. start/seconds select the timeline in seconds. listenAt is relative to this selection. preview reports levels and overlap cues. includeAudio=true returns matched A/B WAVs (original arrangement then mix). Check output and master.withinHalfLU. Render with identical recipe, plan, confirm and a new directory for PCM24, A/B listening room and optional printed pre-master timeline (includeStems). No native Logic automation or live insert edits.",
  {
    source: file,
    name: str(80),
    directory: file,
    plan: str(70),
    confirm,
    includeStems: bool,
    workspace: file,
    project,
    style: choice("balanced", "warm", "open"),
    intensity: num(0.2, 1),
    focusTrack: int(1, 48),
    start: num(0, 86400),
    seconds: num(0.4, 750),
    tailSeconds: num(0, 10),
    fadeMs: num(0, 25),
    bpm: num(20, 320),
    listenAt: num(0, 750),
    listenSeconds: num(0.4, 12),
    includeAudio: bool,
    tracks: array(
      obj(
        {
          track: int(1, 48),
          ...processing,
          sidechainTrack: int(1, 48),
          mute: bool,
          panOffset: num(-1, 1),
          reverbSendDb: num(-72, 0),
          delaySendDb: num(-72, 0),
        },
        ["track"],
      ),
      48,
      1,
    ),
    space: obj({
      decaySeconds: num(0.15, 8),
      preDelayMs: num(0, 180),
      damping: num(0.05, 0.92),
      reverbLowCutHz: num(20, 1500),
      feedback: num(0, 0.85),
      delayMs: num(10, 3000),
      delayBeats: num(0.0625, 4),
      delayLowPassHz: num(300, 18000),
    }),
    master: obj({
      ...processing,
      targetLUFS: num(-36, -7),
      ceilingDbTP: num(-12, -0.1),
      maxBoostDb: num(0, 18),
      maxReductionDb: num(0, 9),
      dither: bool,
    }),
  },
  ["source"],
  ["preview", "render", "suggest"],
  ["preview", "suggest"],
);
add(
  "match",
  "Recommend local Alchemy, Retro Synth and Vital presets by role, query and/or one note's measured features. Use either path or a retained logic_hear receipt with project. Fit requires an explicitly isolated single pitch. It renders fresh Vital candidates, not the current DAW output. includeAudio only for requested offline candidates. Apply the selected recipe to the instrument.",
  {
    style: choice("bass", "pluck", "lead", "keys", "pad"),
    name: str(64),
    query,
    project,
    receipt: str(64),
    path: file,
    start: num(0, 86400),
    seconds: num(0.4, 6),
    includeAudio: bool,
    isolatedNote: bool,
  },
  [],
  ["recommend", "fit"],
  ["*"],
);
add(
  "hear",
  "Actual Logic process output only. For local analysis set retain and localOnly on status and capture, omit includeAudio, then localFile with receipt, allowFile and confirm to obtain a short-lived private WAV. No model audio in that response. Use status(project,durationMs) then audition at bar or listen to existing playback. A stopped audition restores the playhead. Durations over 12s need retain=true; fetch consecutive WAV parts with readTake(receipt,firstFrame). Retention is 5 minutes, forget clears one. For 1–6 approved stopped excerpts use planSet(clips), then auditionSet with its single-use plan and allowSolo if temporarily switching solos. Use exact PID, confirm, allowCapture, allowSystemPrompt (macOS may prompt), allowSound for playback and includeAudio. Solo may include sends and returns. Check playback position after each take.",
  {
    project,
    retain: bool,
    receipt: str(64),
    beat: int(1, 64),
    absoluteTick: int(0, 380000000),
    localOnly: bool,
    allowFile: bool,
    reviewDirty: bool,
    soloTrack: str(80),
    expectedName: str(180),
    durationMs: int(400, 60000),
    firstFrame: int(0, 5759999),
    allowSolo: bool,
    clips: array(
      obj(
        {
          bar: int(1, 9999),
          beat: int(1, 64),
          absoluteTick: int(0, 380000000),
          durationMs: int(400, 12000),
          soloTrack: str(80),
          expectedName: str(180),
        },
        ["bar", "durationMs"],
      ),
      6,
      1,
    ),
    bar: int(1, 9999),
    expectedPID: int(1, 2147483647),
    plan: str(80),
    confirm,
    allowCapture: bool,
    allowSystemPrompt: bool,
    allowSound: bool,
    includeAudio: bool,
  },
  ["project"],
  ["status", "prepare", "listen", "audition", "forget", "planSet", "auditionSet", "readTake", "localFile"],
  ["status", "planSet"],
);
add(
  "ear",
  "Calibrate an audio-capable listener with a randomized pair of matched synthetic WAVs. Challenge requires includeAudio and a skill. Identical pairs are possible. Listen without looking up the signal or using measurements. Answer once with the real listener, choice, confidence from 0 to 1 and comment. Use summary for this connection. No playback, DAW or user audio.",
  {
    skill: choice(
      "pitch",
      "pulses",
      "attack",
      "decay",
      "brightness",
      "tremolo",
      "echo",
      "accent",
      "timing",
      "noise",
      "width",
      "clipping",
    ),
    difficulty: choice("standard", "subtle"),
    listener: choice("human", "audioModel"),
    model: str(80),
    includeAudio: bool,
    ticket: str(64),
    choice: choice("A", "B", "same", "unsure"),
    comment: str(360),
    confidence: num(0, 1),
  },
  [],
  ["challenge", "answer", "summary"],
  ["*"],
);
add(
  "reference",
  "Measure an authorized local audio window, or compare it with a second file (otherPath and otherStart). Replace path and otherPath with retained logic_hear receipt and otherReceipt plus project to measure actual Logic takes. 0.4–180 s, at most 12M frames per source. Returns pitchSketch with overlapping note candidates, power bands, mid/side, phase and loudness, attack times and tempo alternatives, uncertain key and triad hypotheses, section contrast and listening cues. Set chordSeconds (default 1) to the intended chord grid. Estimates are not listening opinions. Does not return audio.",
  {
    path: file,
    start: num(0, 86400),
    seconds: num(0.4, 180),
    otherPath: file,
    otherStart: num(0, 86400),
    chordSeconds: num(0.25, 4),
    project,
    receipt: str(64),
    otherReceipt: str(64),
  },
  [],
  ["inspect", "compare"],
  ["*"],
);
add(
  "listen",
  "For labeled mixed preview use one path with origin=reference_file or offline_render plus one retained receipt and project. See sources. Audition 1–3 authorized local audio excerpts (path), or up to two explicitly retained Logic takes (receipt per clip and project at top level, same start, duration and rate). Cross-version comparisons require allowVersions=true plus a project per clip and the current project at top level. Each with optional label and start in seconds. preview matches loudness by default for comparisons, meters the delivered WAVs and returns a plan. Use includeAudio=true only to send audio to the client. blind shuffles 2–3 same-rate matched WAVs, reveal takes that connection's ticket, listener, preference and timed impressions. Never invent listening evidence. export uses preview plan, confirm and a fresh directory for a self-contained offline comparison and WAV files. No autoplay.",
  {
    project,
    allowVersions: bool,
    clips: array(
      obj({
        path: file,
        project,
        receipt: str(64),
        origin: choice("reference_file", "offline_render"),
        label: str(80),
        start: num(0, 86400),
      }),
      3,
      1,
    ),
    title: str(80),
    seconds: num(0.4, 12),
    matchLoudness: bool,
    targetLUFS: num(-36, -12),
    includeAudio: bool,
    directory: file,
    plan: str(70),
    confirm,
    ticket: str(64),
    listener: choice("human", "audioModel"),
    preference: choice("A", "B", "C", "tie", "inconclusive"),
    observations: array(
      obj(
        {
          id: choice("A", "B", "C"),
          at: num(0, 12),
          end: num(0, 12),
          focus: choice("balance", "tone", "space", "rhythm", "dynamics", "melody", "arrangement", "other"),
          comment: str(600),
          suggestion: str(400),
        },
        ["id", "at", "focus", "comment"],
      ),
      24,
      1,
    ),
  },
  [],
  ["preview", "blind", "reveal", "export"],
  ["preview", "blind", "reveal"],
);
add(
  "sample",
  "Check status or retrieve the next contiguous 0.4–12 seconds of an already playing Pilot Bridge output as one audio/wav. Requires an explicit user request to return this audio to the model, the exact instance, fresh expectedPID, nonzero expectedTag, durationMs, allowCapture and confirm. Reads existing playback. No rolling buffer. Fails on stopped, unknown, recording, bypass, seek or a changed ID. The selected bus can include live inputs and other tracks. Stay on the requested bus.",
  {
    instance: str(24),
    expectedPID: int(1, 2147483647),
    expectedTag: int(1, 999),
    durationMs: int(400, 12000),
    allowCapture: bool,
    confirm,
  },
  ["instance"],
  ["status", "sample"],
  ["status"],
);
add(
  "automation",
  "Inspect or compare volume and stereo pan automation in local FCPXML files. No referenced media loaded. A numeric comparison cannot verify native project automation, curve shapes or effective sound.",
  { path: file, otherPath: file, ...search },
  ["path"],
  ["inspect", "compare"],
  ["*"],
);
add(
  "curve",
  "Legacy Pilot Bridge curveAPI only. Use native automation for production. Strictly increasing host beats from zero, 2–48 points. An empty list clears. Require expectedTag, expected base, revision, plan and confirmation. Does not start transport. Only affects this plug-in while playing with known recording status. This does not edit native Logic automation.",
  {
    instance: str(24),
    parameter: choice("trim", "balance", "width"),
    expectedTag: int(0, 999),
    expected: num(-100, 200),
    revision: int(0, 1e12),
    points: array(obj({ beat, value: num(-100, 200) }, ["beat", "value"]), 48, 0),
    plan: str(70),
    confirm,
  },
  ["instance", "parameter"],
  ["read", "preview", "apply"],
  ["read", "preview"],
);
export const automationLane = obj(
  {
    track: int(1, 48),
    parameter: choice("volume", "pan", "macro"),
    slot: int(1, 8),
    points: array(obj({ beat, value: num(-96, 6) }, ["beat", "value"]), 256, 1),
    remove: bool,
  },
  ["track", "parameter"],
);
add(
  "arrange",
  "Create a new, non-destructive revision from a logic_sync folder. inspect returns clips c1, c2…, time in zero-based quarter-note beats. preview and commit support split, move, duplicate, insert, trim, remove and renameTrack. New clip IDs are required for split/duplicate/insert. Curves: volume (-96..+6 dB, absolute), stereo pan (-1..1) and assigned channel-16 macro (0..1, slots 1–8). Source MIDI must match the fixed tempo. A revision is offline until imported and verified in Logic.",
  {
    source: file,
    directory: file,
    name: str(80),
    bpm: num(20, 320),
    plan: str(80),
    confirm,
    edits: array(
      obj(
        {
          op: choice("split", "move", "duplicate", "insert", "trim", "remove", "renameTrack"),
          clip: str(24),
          newId: str(24),
          track: int(1, 48),
          atBeat: beat,
          sourceBeat: beat,
          durationBeats: beat,
          trimStartBeats: beat,
          trimEndBeats: beat,
          name: str(80),
        },
        ["op"],
      ),
      128,
      1,
    ),
    curves: array(automationLane, 64, 1),
  },
  ["source"],
  ["inspect", "preview", "commit"],
  ["inspect", "preview"],
);
add(
  "dictionary",
  "operations lists all tools and available action paths. Use tool for its full schema. effects scans local Logic instruments, MIDI FX, pedals and processors. logic returns parameter labels by plugin/view, presets finds factory and user patches for the exact plugin. units lists registered Audio Units. probe and convert load an authorized exact AU version in a separate host without opening an editor or producing audio. Confirm id, plugin and version from units. convert requires catalog, address and raw, physical or round-trippable display. No live instance implied.",
  {
    ...search,
    confirm,
    plugin: str(180),
    tool: str(64),
    view: choice("surface", "editor", "smart"),
    version: str(90),
    id: array(str(4), 3, 3),
    allowLoad: bool,
    catalog: str(80),
    address: str(24),
    raw: num(-1e30, 1e30),
    display: str(120),
    physical: obj(
      {
        value: num(-1e10, 1e10),
        unit: choice("Hz", "kHz", "ms", "s", "dB", "gain", "percent", "ratio", "BPM", "beats"),
      },
      ["value", "unit"],
    ),
  },
  [],
  ["units", "logic", "effects", "presets", "operations", "probe", "convert"],
  ["units", "logic", "effects", "presets", "operations"],
);
const scoreTick = int(0, 380000000);
const fidelityKeys = [
  "pitch",
  "rhythm",
  "voices",
  "timbre",
  "dynamics",
  "bass",
  "space",
  "master",
  "listening",
];
const verifyLevels = ["tone", "phrase", "section", "mix", "delivery"];
const anchorSpec = obj(
  {
    track: str(300),
    tick: scoreTick,
    pitch: int(0, 127),
    duration: int(1, 380000000),
    velocity: int(1, 127),
    channel: int(1, 16),
    tolerance: int(0, 960),
  },
  ["track", "tick", "pitch"],
);
const transcriptionFields: Record<string, string> = {
  offer: "scope",
  route: "change",
  status: "",
  history: "limit offset",
  detail: "section round",
  plan: "source referencePath referenceMidi anchorPath anchors completeReference strictNotes trackMap tolerance sections weights target floor maxRounds patience minGain maxMinutes maxChecks requireBounce alignmentMs",
  spot: "section tier division offset seconds candidatePath candidateStart receipt project allowFile includeAudio listenAt midiPath fromTick toTick",
  measure: "section round project receipt allowFile includeAudio listenAt midiPath division",
  review: "ticket rating confidence observations listener heard",
  decide: "round confirm division",
  discard: "round confirm",
  stop: "confirm",
  export: "directory confirm",
  delivery: "project bounceId expectedDigest confirm division",
};
add(
  "transcription",
  "Optional fidelity loop for explicit transcription and remake jobs only. First offer(scope=score or remake), ask the user in chat warning about quota, then progress.begin(goal=transcription or remake,choiceId,iterationMode=standard or iterative). Iterative jobs plan fixed contiguous 960 PPQ sections using independent referenceMidi or anchors, plus source and referencePath for remakes. Use route for validation level, spot for fast diagnostic comparisons. measure round by section with a candidate midiPath or saved source. For full remakes use the current project and a retained Logic audition receipt, allowFile=true and includeAudio=true. Listen to the level-matched pair and submit review with ticket, heard, rating, confidence and timed observations. decide(round,confirm) compares rounds, safeguards the best and gives the next action. Repeat until stop. Check delivery with a completed Logic bounceId only for final output. Technical certification is separate. See references/iteration.md.",
  {
    scope: choice("score", "remake"),
    change: choice("tone", "note", "phrase", "layer", "section", "mix", "master", "delivery"),
    tier: choice(...verifyLevels),
    source: file,
    project,
    referencePath: file,
    referenceMidi: file,
    anchorPath: file,
    midiPath: file,
    candidatePath: file,
    anchors: array(anchorSpec, 20000, 1),
    completeReference: bool,
    strictNotes: bool,
    trackMap: array(obj({ reference: str(300), candidate: str(300) }, ["reference", "candidate"]), 512, 1),
    tolerance: int(0, 960),
    alignmentMs: int(0, 100),
    sections: array(
      obj(
        {
          id: str(64),
          fromTick: scoreTick,
          toTick: scoreTick,
          referenceStart: num(0, 86400),
          seconds: num(0.4, 600),
          weight: num(0.01, 1000),
        },
        ["id", "fromTick", "toTick"],
      ),
      256,
      1,
    ),
    weights: obj(Object.fromEntries(fidelityKeys.map((k) => [k, num(0.01, 1000)]))),
    target: num(1, 100),
    floor: num(1, 100),
    maxRounds: int(1, 100),
    minGain: num(0, 100),
    patience: int(1, 100),
    maxMinutes: int(1, 10080),
    maxChecks: int(1, 20000),
    requireBounce: bool,
    section: str(64),
    round: int(1, 100),
    ticket: str(64),
    confirm,
    division: int(1, 3840),
    receipt: str(90),
    allowFile: bool,
    includeAudio: bool,
    seconds: num(0.4, 600),
    candidateStart: num(0, 86400),
    listenAt: num(0, 600),
    fromTick: scoreTick,
    toTick: scoreTick,
    listener: choice("model", "human"),
    heard: bool,
    rating: num(0, 100),
    confidence: num(0, 1),
    observations: array(
      obj({ at: num(0, 12), comment: str(320), dimension: choice(...fidelityKeys), severity: num(0, 100) }, [
        "at",
        "comment",
      ]),
      10,
      1,
    ),
    directory: file,
    bounceId: str(64),
    expectedDigest: str(64),
    ...page,
    offset: num(0, 1_000_000),
  },
  [],
  Object.keys(transcriptionFields),
  ["offer", "route", "status", "history", "detail"],
);

const eventProperties = {
  type: choice("note", "cc", "program", "bend", "pressure", "polyPressure"),
  tick: scoreTick,
  channel: int(1, 16),
  pitch: int(0, 127),
  duration: int(1, 380000000),
  velocity: int(1, 127),
  controller: int(0, 127),
  value: int(-8192, 8191),
};
export const editSpec = obj(
  {
    preset: str(64),
    presetName: str(160),
    presetDigest: str(64),
    bankPath: str(2048, "Absolute preset-bank index.json. Pair with bankDigest, preset and presetDigest."),
    bankDigest: str(64),
    enabled: bool,
    keepManual: bool,
    destination: str(32),
    op: choice(
      "shareChannel",
      "cloneTrack",
      "newReturn",
      "removeSend",
      "removeTrack",
      "restoreTrack",
      "recoverRegion",
      "summingStack",
      "unstack",
      "sidechain",
      "patchAutomation",
      "removeLane",
      "bypass",
      "merge",
      "preset",
      "send",
      "pilotMidi",
      "audioFile",
      "addAudio",
      "trimAudio",
      "insert",
      "replacePlugin",
      "repairStereo",
      "removePlugin",
      "orderPlugin",
      "parameters",
      "restorePlugin",
      "trackName",
      "order",
      "mix",
      "regionName",
      "move",
      "resize",
      "create",
      "duplicate",
      "split",
      "join",
      "loop",
      "delete",
      "replace",
      "append",
      "patch",
      "perform",
      "automation",
      "restoreNotes",
      "restoreRegion",
      "restoreLane",
      "restoreMix",
    ),
    track: str(
      32,
      "Exact target UUID. For cloneTrack/newReturn choose an independent donor. Use a prior $name for new tracks.",
    ),
    as: str(28),
    copyRegions: bool,
    copyAutomation: bool,
    blank: bool,
    bus: int(1, 254),
    preFader: bool,
    sourceTrack: str(32),
    expectedRegions: int(0, 10000),
    members: array(str(32), 32, 2),
    region: str(48, "Current region ID, or MIDI seed for create."),
    other: str(48),
    name: str(96),
    tick: scoreTick,
    length: scoreTick,
    row: int(1, 255),
    audioPath: file,
    startFrame: int(0, 24000000),
    frames: int(1, 24000000),
    midiPath: file,
    trackIndex: int(1, 4096),
    events: array(obj(eventProperties, ["type", "tick", "channel"]), 8192),
    noteRows: {
      ...array(array(int(0, 380000000), 5, 4), 8192),
      description:
        "MIDI rows [tick,pitch,duration,velocity,channel?] at 960 PPQ, default channel 1. Use instead of events or midiPath.",
    },
    patches: array(obj({ key: str(40), remove: bool, set: obj(eventProperties) }, ["key"]), 1024, 1),
    grid: int(1, 15360),
    strength: num(0, 1),
    swing: num(-0.49, 0.49),
    humanize: int(0, 240),
    velocityRange: int(0, 60),
    seed: int(1, 2147483646),
    transpose: int(-127, 127),
    volumeDb: num(-96, 6),
    pan: int(-64, 63),
    parameter: choice("volume", "pan", "mute", "send", "plugin"),
    send: int(1, 8),
    slot: int(1, 15),
    index: int(0, 255),
    expectedPluginDigest: str(64),
    plugin: str(80),
    toSlot: int(2, 15),
    tag: int(1, 999),
    snapshot: str(100),
    recipe: obj(recipeFields, ["name", "wave", "style", "controls", "changes", "notes", "tailMs"]),
    moves: array(
      obj(
        {
          index: int(0, 8191),
          field: str(160),
          unit: choice("raw", "Hz", "ms", "percent"),
          expected: num(-1e10, 1e10),
          value: num(-1e10, 1e10),
        },
        ["expected", "value"],
      ),
      96,
      1,
    ),
    points: array(obj({ tick: scoreTick, value: num(-144, 63) }, ["tick", "value"]), 4096),
    laneDigest: str(64),
    nodes: array(
      obj(
        {
          tick: scoreTick,
          value: num(-144, 63),
          expected: num(-144, 63),
          toTick: scoreTick,
          remove: bool,
          insert: bool,
        },
        ["tick"],
      ),
      1024,
      1,
    ),
  },
  ["op"],
);
add(
  "score",
  "Inspect a saved .logicx. readBatch with expectedDigest checks up to 1024 region event counts/digests or raw parameter targets in one pass. Use onlyDifferences for mismatch-only output. Review range and tailTicks, extendEndTick explicitly if needed. Default to logic_master for edits. Use this copy workflow only for a requested separate project. 960 PPQ. Region ticks are source-relative. Supply source and inspect digest as expectedDigest. Use preview with reply=brief then commit with only plan and confirm on this connection. Full previews require identical inputs. verifyVersion compares saved values to Version.json. Inspect stereoConflicts before cloning. To preserve settings on a confirmed stereo feed into mono-input ChromaVerb, preview op repairStereo with track, slot and expectedPluginDigest. Read event rows with reply=brief. Use logic_session detail for ref. No opening or in-place edits. Verify against the sole open project. from selects a saved restore/compare version.",
  {
    separateCopy: {
      type: "boolean",
      description: "Only for a user-requested separate project during an attached job.",
    },
    source: file,
    reply: choice("brief", "full"),
    from: file,
    directory: file,
    name: str(96),
    diskOnly: bool,
    query,
    project,
    slot: int(1, 15),
    region: str(48),
    track: str(32),
    confirm,
    plan: str(80),
    expectedDigest: str(64),
    ...page,
    division: int(1, 128),
    bar: int(1, 99999),
    beat: int(1, 64),
    subTick: int(0, 3839),
    extendEndTick: scoreTick,
    tailTicks: scoreTick,
    onlyDifferences: bool,
    checks: array(
      obj({
        region: str(48),
        track: str(32),
        slot: int(1, 15),
        index: int(0, 8191),
        field: str(160),
        expected: num(-1e10, 1e10),
        eventCount: int(0, 1e7),
        digest: str(64),
      }),
      1024,
      1,
    ),
    edits: array(editSpec, 256, 1),
    tempos: array(obj({ tick: scoreTick, bpm: num(5, 990) }, ["tick", "bpm"]), 1024, 1),
    meters: array(
      obj({ tick: scoreTick, numerator: int(1, 64), denominator: int(1, 64) }, [
        "tick",
        "numerator",
        "denominator",
      ]),
      1024,
      1,
    ),
    markers: array(obj({ tick: scoreTick, name: str(128) }, ["tick", "name"]), 1024),
  },
  [],
  [
    "inspect",
    "events",
    "parameters",
    "automation",
    "compare",
    "preview",
    "commit",
    "exportMidi",
    "verify",
    "verifyVersion",
    "readBatch",
  ],
  [
    "inspect",
    "events",
    "parameters",
    "automation",
    "compare",
    "preview",
    "verify",
    "verifyVersion",
    "readBatch",
  ],
);
add(
  "production",
  "storage(source,workDir?) inventories dependencies and recovery points. previewArchive/archive add directory, expectedDigest, optional relative files. previewCleanup/cleanup quarantine managed listening copies, previewRestore/restore by quarantine and selected files. Confirm a fresh plan for each write. workflow(scope) selects creative phases. Use audit for native quality and section differences. probe performs a reversible saved A/B/A on the attached named master with three actual process captures. certify verifies the current master without making a copy. previewDelivery and deliver require the same evidence. Plan from a brief, channels and optional authorized reference file. Prefer logic_master for in-project revisions. Use build/deliver only for requested separate copies. source is a saved .logicx, defaults to the local standard template. Render no music implicitly. Supply native edits or midiPath/mixSource mappings and digest for preview/build. With reply=brief on preview, use only plan and confirm for build. Use feedback with a retained targeted receipt for a gain trial. resume checks a recorded candidate. audit checks dependencies, routing, automation, optionally an open project and a retained actual output receipt. previewDelivery/deliver copy to a new folder and report unresolved checks. For listening use logic_hear.",
  {
    separateCopy: {
      type: "boolean",
      description: "Only for a user-requested separate project during an attached job.",
    },
    reply: choice("brief", "full"),
    ...Object.fromEntries(
      Object.entries(descriptors.find((t) => t.name === "logic_score")!.inputSchema.properties as Input).filter(
        ([k]) =>
          [
            "source",
            "directory",
            "from",
            "name",
            "project",
            "division",
            "diskOnly",
            "confirm",
            "plan",
            "expectedDigest",
            "edits",
            "extendEndTick",
            "tailTicks",
            "meters",
            "markers",
            "tempos",
          ].includes(k),
      ),
    ),
    midiPath: file,
    midiAssignments: array(obj({ trackIndex: int(1, 4096), region: str(48) }, ["trackIndex", "region"]), 48, 1),
    mixSource: file,
    mixAssignments: array(obj({ trackIndex: int(1, 48), track: str(32) }, ["trackIndex", "track"]), 48, 1),
    intensity: num(0.2, 1),
    brief: str(4096),
    style: choice("balanced", "warm", "open"),
    referencePath: file,
    start: num(0, 86400),
    seconds: num(0.4, 180),
    receipt: str(64),
    targetLUFS: num(-70, 0),
    ceilingDbTP: num(-20, 0),
    referenceNotes: array(
      obj(
        { track: str(64), tick: scoreTick, pitch: int(0, 127), tolerance: int(0, 240), channel: int(1, 16) },
        ["track", "tick", "pitch"],
      ),
      4096,
      1,
    ),
    workDir: file,
    files: array(file, 2048),
    quarantine: str(70),
    scope: choice("production", "transcription", "remake", "tone", "mix"),
    audioUses: array(
      obj(
        {
          track: str(64),
          role: choice("reference", "vocal", "recording", "sample", "resample", "alternate"),
          authorized: bool,
          sourceTrack: str(64),
        },
        ["track", "role"],
      ),
      256,
    ),
    sections: array(
      obj(
        {
          fromTick: scoreTick,
          toTick: scoreTick,
          tracks: array(str(64), 256),
          expectedNotes: int(0, 10000000),
          noteDigest: str(64),
          receipt: str(64),
          result: choice("accepted", "revise", "pending"),
        },
        ["fromTick", "toTick", "tracks"],
      ),
      512,
      1,
    ),
    mixIntent: choice("processed", "dry"),
    bar: int(1, 99999),
    beat: int(1, 64),
    absoluteTick: scoreTick,
    durationMs: int(500, 8000),
    expectedPID: int(1, 2147483647),
    allowSound: bool,
    allowCapture: bool,
    allowSystemPrompt: bool,
    allowReload: bool,
  },
  [],
  [
    "workflow",
    "storage",
    "previewArchive",
    "archive",
    "previewCleanup",
    "cleanup",
    "previewRestore",
    "restore",
    "probe",
    "certify",
    "plan",
    "preview",
    "build",
    "resume",
    "audit",
    "feedback",
    "previewDelivery",
    "deliver",
  ],
  [
    "workflow",
    "storage",
    "previewArchive",
    "previewCleanup",
    "previewRestore",
    "plan",
    "preview",
    "resume",
    "audit",
    "feedback",
    "previewDelivery",
  ],
);
const productionFields = descriptors.find((t) => t.name === "logic_production")!.inputSchema
  .properties as Input;
add(
  "master",
  "Work on the named Logic master. Use prepare(source,project,confirm) for a fresh snapshot and protected save including manual edits through the paired MCU or the already-focused document Save command. With the task attached, confirmed apply automatically reloads the same path. status(source) gives editSource/editDigest. preview(source,expectedDigest=editDigest,edits as logic_score or MIDI/mix assignments) creates no package. stage(plan,confirm) replaces the one private draft. Inspect editSource for the next edits but keep source fixed. apply with project, revision, expectedDigest=master digest and confirm reloads only that path. closedOnly=true is strictly for a closed package. Keeps two pre-apply recovery points. restorePreview(source,restore,expectedDigest) then stage. discard requires revision and master digest. If interrupted inspect status then recover with current digest.",
  {
    source: file,
    project,
    expectedDigest: str(64),
    plan: str(80),
    confirm,
    revision: str(64),
    restore: str(64),
    closedOnly: bool,
    reply: choice("brief", "full"),
    edits: array(
      { type: "object", description: "One edit in logic_score format. Validated by the same schema." },
      256,
      1,
    ),
    ...Object.fromEntries(
      Object.entries(productionFields).filter(([k]) =>
        [
          "meters",
          "tempos",
          "extendEndTick",
          "tailTicks",
          "markers",
          "from",
          "midiPath",
          "midiAssignments",
          "mixSource",
          "mixAssignments",
          "intensity",
          "style",
          "brief",
        ].includes(k),
      ),
    ),
  },
  [],
  ["status", "preview", "restorePreview", "prepare", "stage", "apply", "discard", "recover"],
  ["status", "preview", "restorePreview"],
);
add(
  "session",
  "pulse combines one fresh snapshot, task and optional source master summary, automatically returning changed rows on repeat. full=true refreshes all rows. Efficient per-connection access. Open exactly one project (live), source (.logicx) or standard=true (template). Read several steps with {tool,args}, tool without logic_ prefix. Use @t1/@r1 style IDs within the session. delta returns changes since revision. page filters cached objects by section, query or within short ID. Preview with session, revision and steps, then commit with only session, plan and confirm. Use one disk score/production step with edits. For live steps use track switches, transport settings, visible mixer controls or batch/plugins/synth/notes/events/edit preview parameters. A single project step supports save or loadVersion by verified ref or path and expectedDigest. For a single user-approved switch in chat set userAuthorized=true at commit or use a scoped authorizeSwitch grant. Read detail by ref and optional path array. Checkpoint into a new directory for resume. Use the latest revision.",
  {
    project,
    source: file,
    standard: bool,
    session: str(48),
    full: bool,
    revision: str(64),
    plan: str(64),
    confirm,
    userAuthorized: bool,
    directory: file,
    ref: str(64),
    path: array(str(128), 12),
    section: choice("tracks", "regions", "mixer", "events", "piano"),
    query,
    within: str(32),
    ...page,
    events: bool,
    mixer: bool,
    piano: bool,
    steps: array(obj({ tool: str(32), args: { type: "object" } }, ["tool", "args"]), 32, 1),
  },
  [],
  ["pulse", "open", "read", "page", "delta", "preview", "commit", "detail", "checkpoint", "resume", "close"],
  ["pulse", "open", "read", "page", "delta", "preview", "detail", "resume", "close"],
);
for (const tool of descriptors.filter((t) =>
  ["logic_state", "logic_tracks", "logic_regions", "logic_snapshot", "logic_score"].includes(t.name),
)) {
  const props = tool.inputSchema.properties as Input;
  props.full = bool;
  props.incremental = bool;
  props.ifRevision = str(
    64,
    "On reads, return a compact confirmation only when the freshly read data still matches this revision.",
  );
}
const ajv = new Ajv({ strict: true, allErrors: true, ownProperties: true });
const validators = new Map<string, ReturnType<Ajv["compile"]>>();
export function validate(name: string, a: Args): string | undefined {
  let fn = validators.get(name);
  if (!fn) {
    const tool = descriptors.find((t) => t.name === name);
    if (!tool) return "Unknown Logic tool.";
    fn = ajv.compile(tool.inputSchema);
    validators.set(name, fn);
  }
  if (name === "logic_mode" && "action" in a)
    return "logic_mode takes no action. Call it with {} to read the mode.";
  if (!fn(a))
    return (
      ajv.errorsText(fn.errors?.slice(0, 5), { dataVar: name }) +
      " " +
      JSON.stringify(fn.errors?.[0]?.params ?? {})
    );
  if (
    (a.ifRevision !== undefined || a.full !== undefined || a.incremental !== undefined) &&
    !(name === "logic_session" && a.action === "pulse") &&
    !["logic_state", "logic_snapshot"].includes(name) &&
    !(name === "logic_progress" && a.action === "begin" && a.incremental !== undefined) &&
    !((name === "logic_tracks" || name === "logic_regions") && a.action === "list") &&
    !(name === "logic_score" && a.action === "inspect")
  )
    return "ifRevision only applies to state, snapshot, lists and score.inspect.";
  if (
    name === "logic_session" &&
    a.action === "pulse" &&
    Object.keys(a).some((k) => !["action", "source", "project", "full"].includes(k))
  )
    return "Pulse accepts project, source and full.";
  if (name === "logic_transcription") {
    const op = String(a.action),
      keys = transcriptionFields[op].split(" ");
    if (Object.keys(a).some((k) => k !== "action" && !keys.includes(k)))
      return "Use only the fields for this transcription action.";
    if (op === "history" && a.offset !== undefined && !Number.isInteger(a.offset))
      return "Use a whole history offset.";
    if (op === "offer" && !a.scope) return "Choose score or remake.";
    if (op === "route" && !a.change) return "Name the kind of change.";
    if (op === "plan" && (!a.sections || [a.referenceMidi, a.anchorPath, a.anchors].filter(Boolean).length > 1))
      return "Choose sections and at most one independent note source.";
    if (
      op === "review" &&
      (!a.ticket ||
        a.heard !== true ||
        !a.listener ||
        a.rating === undefined ||
        a.confidence === undefined ||
        !a.observations)
    )
      return "After hearing the A/B, return the ticket, listener, heard=true, 0–100 rating, 0–1 confidence and timed observations.";
    if (["measure", "decide", "discard"].includes(op) && !a.round) return "Use the round returned by status.";
    if (["decide", "discard", "delivery", "export", "stop"].includes(op) && a.confirm !== true)
      return "Confirm the named operation.";
    if (op === "spot" && (!a.tier || !a.section || a.tier === "delivery"))
      return "Use tone, phrase, section or mix and one planned section.";
    if (op === "delivery" && (!a.project || !a.bounceId || !a.expectedDigest))
      return "Identify the saved project and completed bounce.";
    if (op === "export" && !a.directory) return "Choose a fresh report directory.";
  }
  if (name === "logic_score" && a.action === "readBatch" && (!a.expectedDigest || !a.checks))
    return "Supply the digest and a checks list.";
  if (
    name === "logic_score" &&
    a.action !== "readBatch" &&
    (a.onlyDifferences !== undefined || a.checks !== undefined)
  )
    return "Use readBatch for checks.";
  if (name === "logic_score" && !a.source && !(a.action === "commit" && String(a.plan).startsWith("q_")))
    return "Supply source or a brief preview plan.";
  if (
    name === "logic_production" &&
    ["storage", "previewArchive", "archive", "previewCleanup", "cleanup", "previewRestore", "restore"].includes(
      String(a.action),
    )
  ) {
    const action = String(a.action);
    if (!a.source || (action !== "storage" && !a.expectedDigest))
      return "Supply the named source and its inspected digest for an archive or cleanup.";
    if (["previewArchive", "archive"].includes(action) && !a.directory) return "Choose a new archive folder.";
    if (["cleanup", "restore", "archive"].includes(action) && (!a.confirm || !a.plan))
      return "Preview the selected files and confirm the matching plan.";
    if (/cleanup|restore/i.test(action) && (!a.workDir || !Array.isArray(a.files) || !a.files.length))
      return "Choose the work directory and relative listening copies.";
    if (/restore/i.test(action) && !a.quarantine) return "Choose the quarantine ID.";
  }
  if (name === "logic_production" && a.action === "probe") {
    if (
      !a.project ||
      !a.source ||
      !a.expectedDigest ||
      !a.bar ||
      !a.durationMs ||
      !a.expectedPID ||
      !a.allowCapture ||
      !a.allowSound ||
      !a.allowSystemPrompt ||
      !a.allowReload ||
      !a.confirm ||
      !Array.isArray(a.edits) ||
      a.edits.length !== 1
    )
      return "Use one temporary edit, named source, project, expectedDigest, expectedPID, bar, durationMs, confirm, allowCapture, allowSound, allowSystemPrompt and allowReload.";
    if (a.absoluteTick !== undefined && !a.beat) return "Pair absoluteTick with beat.";
  }
  if (
    name === "logic_production" &&
    a.action === "certify" &&
    (!a.project || !a.source || !a.expectedDigest || !a.confirm)
  )
    return "Certify the current project, named source and expectedDigest with confirm.";
  if (name === "logic_bounce" && a.action === "status")
    return a.bounceId && Object.keys(a).length === 2 ? undefined : "Supply only action=status and bounceId.";
  if (name === "logic_bounce" && a.bounceId !== undefined) return "Use bounceId on status.";
  if (
    ((name === "logic_files" && a.action !== "save") || (name === "logic_bounce" && a.action !== "render")) &&
    (a.expectedFrames !== undefined || a.deadlineSeconds !== undefined)
  )
    return "Use export timing only on save or render.";
  if (name === "logic_master") {
    const command = String(a.action);
    const keys: Record<string, string> = {
      status: "source",
      prepare: "source project confirm",
      preview:
        "source expectedDigest edits extendEndTick tailTicks meters tempos markers from midiPath midiAssignments mixSource mixAssignments intensity style brief reply",
      restorePreview: "source expectedDigest restore",
      stage: "source confirm plan",
      apply: "source confirm revision expectedDigest closedOnly project",
      discard: "source confirm revision expectedDigest",
      recover: "source confirm expectedDigest",
    };
    if (Object.keys(a).some((k) => k !== "action" && !keys[command]?.split(" ").includes(k)))
      return "Only pass fields for the selected master action.";
    if (command === "prepare")
      return a.source && a.project && a.confirm === true
        ? undefined
        : "Choose the active named master and confirm prepare.";
    if (command === "stage") return a.plan && a.confirm === true ? undefined : "Confirm a current stage plan.";
    if (!a.source || (command !== "status" && !a.expectedDigest)) return "Supply source and its latest digest.";
    if (command === "status") return;
    if (command === "preview")
      return a.extendEndTick || a.edits || a.tempos || a.meters || a.markers || a.midiPath || a.mixSource
        ? undefined
        : "Supply a batch of edits.";
    if (command === "restorePreview") return a.restore ? undefined : "Choose a recovery point.";
    if (!a.confirm || (command !== "recover" && !a.revision))
      return "Confirm the master digest and exact revision.";
    if (command === "apply" && !!a.project === !!a.closedOnly)
      return "Choose a live project or explicitly specify closedOnly for a closed document.";
  }
  if (name === "logic_project") {
    if (a.action === "authorizeSwitch") {
      if (!a.path || !a.expectedDigest || !a.project || !a.confirm || a.userAuthorized !== true)
        return "Identify the source, destination and digest. Declare userAuthorized=true only with explicit chat approval.";
      if (
        Object.keys(a).some(
          (k) =>
            ![
              "action",
              "project",
              "path",
              "expectedDigest",
              "confirm",
              "userAuthorized",
              "allowedPaths",
            ].includes(k),
        )
      )
        return "Use only the switch authorization fields.";
    } else if (
      a.allowedPaths !== undefined ||
      (a.userAuthorized !== undefined && (a.action !== "loadVersion" || a.userAuthorized !== true))
    )
      return "Declare user authorization only on a project switch.";
  }
  if (
    name === "logic_session" &&
    a.userAuthorized !== undefined &&
    (a.action !== "commit" || a.userAuthorized !== true)
  )
    return "Declare user authorization only on a switch commit.";
  if (name === "logic_events" && ["previewSequence", "applySequence"].includes(String(a.action))) {
    const count = ((a.noteRows as unknown[])?.length ?? 0) + ((a.remove as unknown[])?.length ?? 0);
    if (
      !a.project ||
      !a.window ||
      !a.track ||
      !a.region ||
      !a.regionName ||
      !a.division ||
      count < 1 ||
      count > 12 ||
      Object.keys(a).some(
        (k) =>
          ![
            "action",
            "project",
            "window",
            "track",
            "region",
            "regionName",
            "division",
            "noteRows",
            "remove",
            "plan",
            "confirm",
          ].includes(k),
      )
    )
      return "Choose one selected 4/4 region, exact window and grid and 1–12 note insertions or removals.";
    if (a.action === "applySequence" && (!a.plan || !a.confirm)) return "Confirm the exact sequence preview.";
  }
  if (
    name === "logic_events" &&
    ["audition", "previewInsert", "previewDelete", "insert", "delete"].includes(String(a.action))
  ) {
    if (!a.window || !a.project || !a.track || !a.region || !a.regionName)
      return "Identify the whole current Event List context.";
    if (a.action === "audition")
      return a.confirm && typeof a.expectedEnabled === "boolean" && typeof a.enabled === "boolean"
        ? undefined
        : "Confirm the old and requested MIDI Out state.";
    if (["insert", "delete"].includes(String(a.action)) && (!a.plan || !a.confirm))
      return "Preview the latest list before confirming.";
    if (
      ["previewInsert", "insert"].includes(String(a.action))
        ? a.absoluteTick === undefined || a.event || a.row
        : !a.event || !a.row || a.note || a.absoluteTick !== undefined
    )
      return "Use current absoluteTick to insert or an exact event and row to remove.";
  }
  if (name === "logic_notes" && ["previewPatch", "applyPatch"].includes(String(a.action))) {
    if (!a.track || !a.region || !a.patches || a.path || a.output || a.targetPath)
      return "Patch exact event rows of a selected MIDI region.";
    if (a.action === "applyPatch" && (!a.plan || !a.confirm)) return "Confirm the exact list preview.";
  }
  if (name === "logic_notes" && ["previewSync", "applySync"].includes(String(a.action))) {
    if (!a.path || !a.targetPath || !a.trackIndex || !a.track || !a.region || a.output)
      return "Provide both MIDI paths, the exact track and region and matching SMF trackIndex.";
    if (a.action === "applySync" && (!a.confirm || !a.plan)) return "Confirm the exact note revision plan.";
  }
  if (name === "logic_workspace") {
    const op = String(a.action);
    if (!["status", "history", "update"].includes(op) && !a.project)
      return "Use the fresh project token for this live operation.";
    if (a.structure !== undefined) {
      const t = a.structure as Args;
      if (
        !["preview", "apply"].includes(op) ||
        !a.target ||
        !t.destination ||
        !t.binding ||
        !t.expectedTitle ||
        !t.learned ||
        (t.operation === "split" && !t.allowSplit) ||
        a.keepManual ||
        a.selectTargets
      )
        return "Confirm one mapped split or immediate repeat on a selected linked region.";
    }
    if (op === "suggest" ? !a.source : !a.directory)
      return "Supply a source for suggestions, or a workspace directory.";
    if (["previewLinks", "relink"].includes(op) && (!a.links || (op === "relink" && !a.plan)))
      return "Provide the full new set of links and preview before relinking.";
    if (
      !["status", "history", "check", "preview", "previewRestore", "suggest", "previewLinks"].includes(op) &&
      !a.confirm
    )
      return "Confirm this workspace operation.";
    if (op === "create" && !a.links && !a.template)
      return "Choose explicit target links or a template profile.";
    if (op === "accept" && !a.review) return "Use a fresh workspace check.";
    if (["update", "attach"].includes(op) && !a.head) return "Supply the latest workspace head.";
    if (op === "update" && a.note === undefined && a.done === undefined) return "Supply a milestone or a note.";
    if (
      ["preview", "apply"].includes(op) &&
      [!!a.changes, !!a.target, a.useProfile === true].filter(Boolean).length !== 1
    )
      return "Choose changes, target or useProfile.";
    if (["apply", "restore"].includes(op) && !a.plan) return "Preview the current state first.";
    if (["previewRestore", "restore"].includes(op) && (a.changes || a.target || a.useProfile || a.keepManual))
      return "Restoration uses only the previous verified change.";
    if (
      (!["suggest", "create", "previewLinks", "relink"].includes(op) && (a.links || a.source)) ||
      (op !== "create" && (a.template || a.total || a.title))
    )
      return "Identity and sources are bound only during creation.";
  }
  if (name === "logic_template") {
    if (a.layout && a.action !== "blueprint")
      return "Use layout only in blueprint. Confirm its exact profile before capture.";
    if (a.action !== "blueprint" && a.action !== "standard" && !a.source)
      return "Choose a saved .logicx or a template folder.";
    if (
      ["preview", "capture", "previewInstance", "instantiate", "previewDirect", "createDirect"].includes(
        String(a.action),
      ) &&
      (!a.directory || !a.name)
    )
      return "Use a unique new directory and name.";
    if (a.action === "compare" && !a.project) return "Identify one project for the read-only comparison.";
    if (a.profile !== undefined && !["preview", "capture"].includes(String(a.action)))
      return "Specify profile requirements when capturing a template.";
    if (["capture", "instantiate", "createDirect"].includes(String(a.action)) && (!a.plan || !a.confirm))
      return "Confirm the unchanged preview.";
  }
  if (name === "logic_mapping" && a.action !== "catalog") {
    if (!a.project || !a.destination || !a.operation || !a.expectedTitle || !a.confirm)
      return "Confirm an exact project, virtual input and command name.";
    if (a.action === "learn" ? !a.learning : !a.learned)
      return "Manually verify the Learn state or the resulting assignment before continuing.";
  }
  if (name === "logic_edit" && a.action === "restore") {
    if (
      !a.confirm ||
      !a.receipt ||
      Object.keys(a).some((k) => !["action", "receipt", "project", "confirm"].includes(k))
    )
      return "Use only the exact project, receipt and confirm.";
  } else if (name === "logic_edit" && a.action !== "inspect") {
    if (!a.project || !a.operation || !a.track || !a.expectedName)
      return "Provide the exact project, selected track, expectedName and operation.";
    const clip = [
      "split",
      "duplicate",
      "moveToBar",
      "moveToPlayhead",
      "trimStart",
      "trimEnd",
      "nameFromTrack",
    ].includes(String(a.operation));
    if (clip !== !!a.region) return "Supply the selected region only for a clip operation.";
    const cc = a.route === "assignment";
    if (cc && (!a.learned || !a.binding || !a.destination || !a.expectedTitle))
      return "Attest and identify this controller mapping before use.";
    if (!cc && (a.binding || a.destination || a.learned || a.expectedTitle))
      return "Specify route=assignment when providing a controller binding.";
    if (!cc && assignmentOnly.includes(String(a.operation)))
      return "This operation needs a named Logic controller assignment.";
    if (stackOperations.includes(String(a.operation)) && !a.checkpoint)
      return "Stack or empty-track changes need a fresh checkpoint.";
    if (a.operation === "deleteEmptyTrack" && a.allowDelete !== true)
      return "Explicitly confirm deleting this empty track.";
    if (
      ["folderStack", "summingStack"].includes(String(a.operation)) &&
      (!Array.isArray(a.stackTracks) ||
        a.stackTracks[0] !== a.track ||
        new Set(a.stackTracks).size !== a.stackTracks.length)
    )
      return "Supply the selected consecutive stackTracks, starting at the target.";
    if (a.operation === "moveToBar" && cc) return "Absolute positions use only the direct route.";
    if ((!cc && ["moveToBar", "trimStart", "trimEnd"].includes(String(a.operation))) !== (a.bar !== undefined))
      return "Only moveToBar and direct trims require an absolute new bar.";
    if (a.operation === "captureMIDI" && !a.captureExisting)
      return "Confirm the intended existing Flashback performance first.";
    if (a.action === "apply" && (!a.plan || !a.confirm || (a.operation === "split" && !a.allowSplit)))
      return "Preview before applying the exact edit. Split needs allowSplit=true.";
  }
  if (name === "logic_history" && (a.expectedLayout !== undefined || a.resultLayout !== undefined)) {
    if (
      ![a.expectedLayout, a.resultLayout].every(
        (v) => typeof v === "string" && /^layout_[a-f0-9]{32}$/.test(v),
      ) ||
      a.expectedLayout === a.resultLayout ||
      a.action === "list"
    )
      return "Pass two distinct complete layout keys, for guarded background undo/redo only.";
  }
  if (
    name === "logic_tracks" &&
    process.env.LOGIC_PILOT_INTERACTIVE !== "1" &&
    ["power", "protect", "freeze", "arm", "monitor"].includes(String(a.action))
  ) {
    if (
      !a.project ||
      !a.track ||
      !a.expectedName ||
      a.expectedEnabled === undefined ||
      a.enabled === undefined ||
      !a.confirm
    )
      return "Choose a switch and supply its exact observed state, identity and target.";
    if (a.enabled && ["arm", "monitor"].includes(String(a.action)) && (!a.allowInput || !a.allowSound))
      return "Explicit input and sound consent is required to enable record readiness or monitoring.";
  }
  if (name === "logic_diagnostics") {
    if (a.action === "status" && Object.keys(a).length !== 1) return "Use status without filters.";
    if (a.action !== "events" && ["limit", "before", "eventId", "issuesOnly"].some((k) => a[k] !== undefined))
      return "Use events for paging or issue filters.";
    if (a.eventId !== undefined && a.before !== undefined) return "Use one event ID or a cursor.";
    if (
      a.source !== undefined &&
      (a.projectKey !== undefined || !/^\/[^\0]+\.logicx\/?$/i.test(String(a.source)))
    )
      return "Use one absolute .logicx source or projectKey.";
    if (a.tool !== undefined && !safeActions.has(String(a.tool))) return "Specify a known logic_ tool.";
  }
  if (name === "logic_progress") {
    if (
      (a.choiceId !== undefined || a.iterationMode !== undefined) &&
      (a.action !== "begin" || !["transcription", "remake"].includes(String(a.goal)))
    )
      return "Iteration choices apply only when beginning a transcription or remake.";
    if ((a.handoff !== undefined && a.action !== "finish") || (a.goal !== undefined && a.action !== "begin"))
      return "Set goal on begin and handoff on finish.";
    if (a.handoff && (a.milestone as Args | undefined)?.stage === "delivery")
      return "For partial work call finish with handoff=true and omit milestone. For formal delivery, certify first and use finish with milestone.stage=delivery without handoff=true.";
    if (a.milestone !== undefined && !["begin", "update", "finish"].includes(String(a.action)))
      return "Attach milestones only to begin, update or finish.";
    if (
      a.action === "bind" &&
      (!a.confirm ||
        typeof a.instance !== "string" ||
        !/^au-[0-9a-f]{16}$/.test(a.instance) ||
        typeof a.expectedTag !== "number")
    )
      return "Confirm the exact AU instance and expectedTag.";
    if (a.action === "begin" && (!(typeof a.title === "string" && a.title.trim()) || !a.total))
      return "Provide a title and total milestones.";
    if ((a.action === "show" && !a.confirm) || (a.action === "resume" && (!a.review || !a.confirm)))
      return "Showing the panel or resuming changes requires confirmation, and resume requires review.";
  }
  if (name === "logic_match" || name === "logic_reference") {
    if ((a.path && a.receipt) || ((a.receipt || a.otherReceipt) && !a.project))
      return "Choose a local file or use a retained receipt plus its exact project.";
    if (!(a.path || a.receipt) && !(name === "logic_match" && a.action === "recommend" && (a.style || a.query)))
      return "Choose an audio source or describe the desired instrument.";
    if (a.action === "fit" && !a.isolatedNote) return "Use only a single isolated pitched note for fitting.";
    if (a.action === "compare" && !!a.otherPath === !!a.otherReceipt)
      return "Choose one secondary file or receipt.";
    if (a.otherReceipt && !a.receipt) return "Use the retained Logic take as the primary source.";
  }
  if (name === "logic_hear") {
    const only = (keys: string) =>
      Object.keys(a).every((k) => ["action", "project", ...keys.split(" ")].includes(k));
    if (!a.project) return "Provide the fresh project token.";
    if (a.action === "localFile")
      return only("receipt confirm allowFile") && a.receipt && a.confirm === true && a.allowFile === true
        ? undefined
        : "Use the same retained project and receipt and explicit allowFile=true, confirm=true.";
    if (a.allowFile !== undefined) return "allowFile only applies to localFile.";
    if (
      a.localOnly !== undefined &&
      (!["status", "audition", "listen"].includes(String(a.action)) ||
        !a.retain ||
        a.includeAudio ||
        a.localOnly !== true)
    )
      return "localOnly requires retain=true on status and capture, without includeAudio.";
    if (a.action === "readTake")
      return only("receipt confirm includeAudio firstFrame durationMs") &&
        a.receipt &&
        a.confirm &&
        a.includeAudio &&
        Number(a.durationMs ?? 12000) <= 12000
        ? undefined
        : "Select a retained receipt and authorize this part (up to 12s).";
    if (a.action === "planSet") {
      const clips = a.clips as Args[] | undefined;
      if (
        !only("clips retain reviewDirty") ||
        !clips?.length ||
        clips.some((x) => !!x.soloTrack !== !!x.expectedName || (x.absoluteTick !== undefined && !x.beat)) ||
        clips.reduce((n, x) => n + Number(x.durationMs), 0) > 30000
      )
        return "Specify up to 30 s total, unique track name and token together, and a beat for absoluteTick.";
      return;
    }
    if (a.action === "auditionSet" && a.reviewDirty !== undefined)
      return "Set reviewDirty on planSet only. Submit the original plan without changing its scope.";
    if (a.action === "auditionSet")
      return only(
        "plan expectedPID confirm allowCapture allowSystemPrompt allowSound allowSolo includeAudio",
      ) &&
        a.expectedPID &&
        a.plan &&
        a.confirm &&
        a.allowSound &&
        a.allowCapture &&
        a.allowSystemPrompt &&
        a.includeAudio
        ? undefined
        : "Confirm the preflighted excerpts, PID, capture, possible prompt and playback.";
    if (a.firstFrame !== undefined || a.clips || a.allowSolo !== undefined)
      return "Unexpected set or retained audio fields.";
    if (Number(a.durationMs) > 12000 && (!a.retain || a.action === "prepare"))
      return "Continuous excerpts over 12 seconds require retain and chunked retrieval.";
    if (a.action === "forget")
      return !a.confirm || !a.receipt || !a.project ? "Confirm the retained receipt to clear." : undefined;
    if (a.absoluteTick !== undefined && (!a.bar || !a.beat))
      return "A precise audition needs bar, beat and absoluteTick.";
    if (!!a.soloTrack !== !!a.expectedName || (a.beat && !a.bar))
      return "Use both soloTrack and expectedName. A beat requires an audition bar.";
    if (!a.durationMs) return "Specify the excerpt duration.";
    if (!a.project) return "Provide one fresh named project token.";
    if (
      a.action !== "status" &&
      (!a.expectedPID || !a.plan || !a.confirm || !a.allowCapture || !a.allowSystemPrompt)
    )
      return "Consent for this exact source and a possible system prompt is required.";
    if (["listen", "audition"].includes(String(a.action)) && !a.includeAudio && !a.localOnly)
      return "Authorize either client audio or retained local-only analysis.";
    if (a.action === "audition" && (!a.bar || !a.allowSound))
      return "This action actually plays Logic. Confirm the intended bar and allowSound.";
    if (a.action === "listen" && a.bar !== undefined) return "Listening to current playback cannot seek.";
    if (["status", "prepare"].includes(String(a.action)) && a.includeAudio)
      return "This action never returns audio.";
  }
  if (name === "logic_ear") {
    if (a.action === "challenge" && (!a.skill || a.includeAudio !== true))
      return "Confirm audio delivery using includeAudio and choose a skill.";
    if (
      a.action === "answer" &&
      (!a.ticket ||
        !a.listener ||
        (a.listener === "audioModel" && !a.model) ||
        !a.choice ||
        !a.comment ||
        a.confidence === undefined)
    )
      return "Answer on this connection with the real listener and an observation.";
  }

  if (name === "logic_mix") {
    if (a.action === "suggest" && (a.tracks || a.space || a.includeAudio || a.directory || a.confirm || a.plan))
      return "Suggest starts from the untreated source and returns only measured proposals.";
    if (!!a.project !== !!a.workspace || (a.workspace && a.action !== "suggest"))
      return "Only suggest accepts optional project plus a matching workspace for a live fader preview.";
    if (a.action !== "suggest" && (a.style || a.intensity || a.focusTrack))
      return "Use style, focusTrack or intensity only for suggest.";
    if (a.action === "render" && (!a.confirm || !a.plan || !a.directory || a.includeAudio))
      return "Use an exact preview, plan, unused directory and confirm. For inline audio use preview only.";
    if (a.action === "preview" && a.directory) return "The output directory is needed only for render.";
  }
  if (
    name === "logic_project" &&
    a.action === "loadVersion" &&
    (!a.confirm || !a.allowSwitch || !a.project || !a.checkpoint || !a.path || !a.expectedDigest)
  )
    return "Confirm a named saved project, checkpoint, target path and package digest with allowSwitch.";
  if (
    name === "logic_project" &&
    a.action === "acknowledgeMissingUnit" &&
    (!a.confirm || !a.missingUnit || !a.expectedPID || !a.button || !a.window)
  )
    return "Review the exact single informational warning first.";
  if (name === "logic_listen") {
    if (
      a.allowVersions === true &&
      (!Array.isArray(a.clips) ||
        a.clips.length !== 2 ||
        !a.clips.every((t: Args) => t.receipt && t.project && !t.path))
    )
      return "Supply exactly two retained project receipts with their project tokens.";
    if (a.action === "reveal") {
      if (!a.ticket || !a.listener || !a.preference || !a.observations || a.clips)
        return "Reveal needs the ticket and actual timestamped listening notes, without sending the files again.";
    } else if (!Array.isArray(a.clips)) return "Provide local audio clips.";
    else if ((a.clips as Args[]).some((t) => !!t.path === !!t.receipt || (t.receipt && !a.project)))
      return "Specify either a file or an explicitly retained receipt and project per source.";
    if ((a.clips as Args[] | undefined)?.some((t) => t.receipt && t.origin))
      return "Only files can be labeled as references or offline renders.";
    if (
      a.action === "blind" &&
      (!a.includeAudio || a.matchLoudness === false || (a.clips as Args[]).length < 2)
    )
      return "Blind listening requires at least two matched clips and includeAudio=true.";
    if (a.matchLoudness === false && a.targetLUFS !== undefined) return "Remove targetLUFS or enable matching.";
    if (
      Array.isArray(a.clips) &&
      (a.clips as Args[]).some((t) => t.receipt) &&
      (a.clips.length > 2 || a.action === "export")
    )
      return "Use one or two retained excerpts and no file export.";
    if (a.action === "export" && (!a.directory || !a.confirm || !a.plan))
      return "Preview first and confirm a new directory.";
  }
  if (name === "logic_sample") {
    if (typeof a.instance !== "string" || !/^au-[0-9a-f]{16}$/.test(a.instance))
      return "Identify a loaded Pilot Bridge first.";
    if (
      a.action === "sample" &&
      (!a.expectedTag || !a.expectedPID || !a.durationMs || !a.allowCapture || !a.confirm)
    )
      return "Require explicit per-excerpt consent, current host PID, nonzero Bridge ID and duration.";
  }
  if (name === "logic_curve") {
    if (typeof a.instance !== "string" || !/^au-[0-9a-f]{16}$/.test(a.instance))
      return "Choose an exact Pilot Bridge instance.";
    if (
      a.action !== "read" &&
      (a.revision === undefined ||
        a.expectedTag === undefined ||
        a.expected === undefined ||
        !Array.isArray(a.points) ||
        a.points.length === 1)
    )
      return "Read the lane, then provide expected base, tag, revision and two or more points or [] to clear.";
    if (a.action === "apply" && (!a.plan || !a.confirm)) return "Preview and confirm the lane first.";
  }
  if (name === "logic_arrange" && a.action !== "inspect") {
    if (!a.directory || (!a.edits && !a.curves)) return "Choose a new revision directory and edits or curves.";
    if (a.action === "commit" && (!a.confirm || !a.plan))
      return "Use the exact preview plan and confirm the revision.";
  }
  if (name === "logic_sync") {
    if ((a.action === "preview" || a.action === "stage") && (!a.tracks || !a.name))
      return "Choose a project name and one or more stems.";
    if ((a.action === "stage" || a.action === "import") && (!a.confirm || !a.plan))
      return "Supply plan and confirm=true.";
    if ((a.action === "verify" || a.action === "import") && !a.project) return "Provide the current project.";
    if (a.action === "import" && !a.checkpoint) return "Checkpoint the named project first.";
  }
  if (name === "logic_plugins" && ["snapshot", "preview", "apply"].includes(String(a.action))) {
    if (!a.window || !a.project || !a.stripName || !a.plugin || (a.action !== "snapshot" && !a.changes))
      return "Use exact project, editor, plugin and strip identities. A preview needs live slider changes.";
    if (a.action === "apply" && (!a.confirm || !a.plan)) return "Use a fresh editor preview and confirm.";
  }
  if (
    name === "logic_live_midi" &&
    a.action === "targetRamp" &&
    (!a.project ||
      !a.track ||
      !a.destination ||
      !a.expectedName ||
      !a.targets ||
      !a.durationMs ||
      !a.learned ||
      !a.allowSound ||
      !a.confirm ||
      a.duringRecording)
  )
    return "Explicitly identify the target, mapping, duration and allowSound. Do not use while recording.";
  if (name === "logic_synth" && a.action !== "list") {
    if (!a.instrument) return "Choose alchemy, retro or vital.";
    if (
      (["inspectPreset", "comparePresets"].includes(String(a.action)) && !a.preset) ||
      (a.action === "comparePresets" && !a.otherPreset)
    )
      return "Choose current preset tokens for this instrument.";
    if (a.view && (a.instrument === "vital") !== (a.view === "audioUnit"))
      return "Use audioUnit for Vital and surface, smart or editor for Logic instruments.";
    if (
      ["snapshot", "preview", "apply"].includes(String(a.action)) &&
      (!a.project || !a.window || !a.stripName)
    )
      return "Identify the Logic project, the exposed editor window and its channel strip.";
    if (["preview", "apply"].includes(String(a.action)) && !a.changes)
      return "Provide 1–8 changes from a live snapshot.";
    if (a.action === "apply" && (!a.confirm || !a.plan))
      return "Explicit confirmation and preview plan are required.";
  }
  if (name === "logic_patch") {
    if (a.action !== "fields" && (!a.changes || !a.name || !a.directory))
      return "Preview explicit changes into a new preset folder.";
    if (a.action === "export" && (!a.plan || !a.confirm))
      return "Preview the original and confirm the target file.";
  }
  if (name === "logic_rack") {
    const action = String(a.action);
    if (action !== "list" && !/^rk-[0-9a-f]{16}$/.test(String(a.instance)))
      return "Choose a freshly identified Rack instance.";
    if (!["list", "read"].includes(action) && (!a.expectedPID || !a.expectedTag || !a.revision))
      return "Exact PID, nonzero tag and revision are required.";
    if (
      ["preview", "apply"].includes(action)
        ? !a.recipe || !a.snapshot
        : a.recipe !== undefined || a.snapshot !== undefined
    )
      return "Only patch preview and apply require logic_vital recipe and snapshot.";
    if (["apply", "restore"].includes(action) && (!a.plan || !a.confirm))
      return "Preview the current Rack first, then confirm.";
  }
  if (name === "logic_vital") {
    if (a.midiPath !== undefined && (!a.midiPath || !a.trackIndex || a.notes !== undefined))
      return "Choose midiPath plus trackIndex or notes, never both.";
    if (
      a.midiPath === undefined &&
      ["trackIndex", "midiChannel", "fromBeat", "toBeat"].some((k) => a[k] !== undefined)
    )
      return "MIDI selection requires midiPath.";
    if (a.action === "export" && (!a.confirm || !a.snapshot))
      return "Provide the exact rendered recipe and its snapshot with confirm=true.";
    if (a.action !== "export" && a.directory !== undefined) return "Only export may create a new folder.";
    const targets = a.targetPeakDbFS !== undefined || a.targetCentroidHz !== undefined;
    if ((a.action === "refine") !== targets) return "Specify refinement targets only with the refine action.";
  }
  if (name === "logic_midi_fx" && a.action !== "list") {
    if (typeof a.instance !== "string" || !/^mf-[0-9a-f]{16}$/.test(a.instance))
      return "Choose a current Pilot MIDI instance.";
    if (a.action === "set") {
      if (
        !a.confirm ||
        !a.parameter ||
        a.expected === undefined ||
        a.value === undefined ||
        a.expectedTag === undefined
      )
        return "Provide parameter, value, expected, expectedTag and confirm=true.";
      const [low, high] =
        a.parameter === "transpose" ? [-24, 24] : a.parameter === "velocity" ? [1, 200] : [0, 999];
      if ([a.value, a.expected].some((v) => Number(v) < low || Number(v) > high))
        return "Pilot MIDI value outside the parameter range.";
    }
  }
  if (name === "logic_au" && a.action !== "list") {
    if (typeof a.instance !== "string" || !/^au-[0-9a-f]{16}$/.test(a.instance))
      return "Select a fresh instance from logic_au list.";
    if (a.action === "set" && (!a.confirm || a.expected === undefined || a.value === undefined || !a.parameter))
      return "Provide the exact parameter, value, expected and explicit confirm=true.";
  }
  if (name === "logic_surface" && !["status", "compare"].includes(String(a.action))) {
    if (!a.confirm) return "Explicit confirmation required to operate the optional control surface.";
    if (a.action !== "start" && !a.session) return "Read the current surface session first.";
    if (!["start", "disconnect", "sync"].includes(String(a.action)) && !a.project)
      return "Identify the active project first.";
    if (a.action === "save" && !a.checkpoint) return "A verified checkpoint of this named project is required.";
    if (a.action === "play" && !a.allowSound) return "Playback requires allowSound=true.";
    if (
      ["mute", "solo", "select", "fader", "panStep", "instrumentStep"].includes(String(a.action)) &&
      (!a.strip || !a.track || !a.bank || !a.expectedLabel)
    )
      return "Provide unique strip, track, bank and expectedLabel.";
    if (["mute", "solo", "cycle", "metronome"].includes(String(a.action)) && a.enabled === undefined)
      return "Specify enabled for the requested switch.";
    if (
      ["panStep", "instrumentStep"].includes(String(a.action)) &&
      (!a.steps || !a.expectedDisplay || a.expectedValue === undefined)
    )
      return "A relative step requires both display rows and the expected current value.";
    if (["instrumentPage", "pageStep", "endPage"].includes(String(a.action))) {
      if (
        !a.track ||
        !a.bank ||
        !a.stripName ||
        !["Retro Synth", "Alchemy", "Vital"].includes(String(a.plugin))
      )
        return "Supply the selected track and exact strip, instrument and bank.";
      if (a.action !== "instrumentPage" && !a.ticket) return "Supply the current instrument page ticket.";
      if (a.action === "pageStep" && (!a.strip || !a.expectedLabel || !a.expectedDisplay || !a.steps))
        return "Provide the strip, exact LCD rows and a signed step.";
    }
    if (a.action === "instrumentStep" && (!a.ref || !a.window || !a.plugin || !a.stripName))
      return "Identify the current instrument editor and the exposed slider.";
    if (["previousMarker", "nextMarker", "createMarker"].includes(String(a.action)) && (!a.bar || !a.beat))
      return "Choose the current bar and beat for marker actions.";
    if (a.action === "bank" && (!a.bank || !a.direction))
      return "Choose left or right and use the latest bank token.";
    if (a.action === "fader" && (a.raw === undefined || a.expectedRaw === undefined))
      return "Both raw and expectedRaw are required.";
  }
  if (name === "logic_batch") {
    for (const change of a.changes as Args[]) {
      const isSwitch = change.field === "mute" || change.field === "solo";
      if (typeof change.target !== (isSwitch ? "boolean" : "number"))
        return "Batch target type differs from the named field.";
    }
  }
  if (name === "logic_key" && "code" in a === "key" in a) return "Choose exactly one of key or code.";
  if (name === "logic_screen" && a.textOnly && !a.ocr) return "textOnly requires ocr=true.";
  if (name === "logic_plugins" && a.action === "view" && !a.mode) return "Choose controls or editor.";
  if (name === "logic_options" && a.context && !a.ref) return "context requires an inspected ref.";
  return undefined;
}
export function safe(name: string, a: Args) {
  const actions = safeActions.get(name);
  return !!actions && (actions.has("*") || actions.has(String(a.action)));
}
