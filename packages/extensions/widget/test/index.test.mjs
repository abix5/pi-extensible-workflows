import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import widget, { renderReceipt } from "../dist/index.js";
import {
  WORKFLOW_AGENT_STATE_CHANGED_EVENT,
  WORKFLOW_RUN_COMPLETED_EVENT,
  WORKFLOW_RUN_STARTED_EVENT,
} from "pi-extensible-workflows";

const theme = { fg: (_colour, text) => text, bold: (text) => text };

/** Strips ANSI colour codes so assertions read against plain text. */
// eslint-disable-next-line no-control-regex
const plain = (line) => line.replace(/\x1b\[[0-9;]*m/g, "");

function writeRun(directory, state) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "state.json"), JSON.stringify(state));
  return directory;
}

function runState(overrides = {}) {
  return {
    id: "run-1",
    workflowName: "smoke",
    sessionId: "session-1",
    state: "running",
    phase: "llm",
    phaseHistory: [{ phase: "shell", afterAgent: 0 }, { phase: "llm", afterAgent: 0 }],
    agents: [{
      name: "scout",
      role: "scout",
      requestedModel: "scout-model",
      state: "running",
      startedAt: Date.now() - 42_000,
      tools: ["read", "grep"],
      model: { model: "fixture-model", thinking: "medium" },
      accounting: { input: 44_000, output: 700, cacheRead: 200_000, cost: 0.056 },
    }],
    usage: { tokens: 44_700, costUsd: 0.056 },
    ...overrides,
  };
}

/** A stand-in for the extension host, capturing everything the widget draws. */
function harness(sessionId = "session-1") {
  const handlers = new Map();
  const events = new Map();
  const frames = [];
  const entries = [];
  let renderer;

  const pi = {
    on: (name, handler) => { handlers.set(name, handler); },
    events: { on: (name, handler) => { events.set(name, [...(events.get(name) ?? []), handler]); } },
    appendEntry: (customType, data) => { entries.push({ customType, data }); },
    registerEntryRenderer: (customType, fn) => { renderer = { customType, fn }; },
  };

  const context = {
    hasUI: true,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
    ui: { setWidget: (_key, value) => { frames.push(value); } },
  };

  widget(pi);
  return {
    context,
    frames,
    entries,
    get renderer() { return renderer; },
    start: () => handlers.get("session_start")(undefined, context),
    shutdown: () => handlers.get("session_shutdown")(undefined, context),
    emit: (name, event) => { for (const handler of events.get(name) ?? []) handler(event); },
  };
}

void test("draws a tree for a live run and clears it once the run is over", () => {
  const root = mkdtempSync(join(tmpdir(), "widget-live-"));
  const directory = writeRun(join(root, "run-1"), runState());
  const host = harness();
  host.start();

  host.emit(WORKFLOW_RUN_STARTED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "session-1" });

  const frame = host.frames.at(-1);
  assert.ok(Array.isArray(frame), "a live run is drawn");
  const body = frame.map(plain).join("\n");
  assert.match(body, /smoke/);
  assert.match(body, /shell/);
  assert.match(body, /scout/);
  assert.match(body, /fixture-model:medium/);

  writeRun(directory, runState({ state: "completed", agents: [] }));
  host.emit(WORKFLOW_AGENT_STATE_CHANGED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "session-1" });
  assert.equal(host.frames.at(-1), undefined, "a finished run leaves the widget at once");

  host.shutdown();
});

void test("ignores runs belonging to another session", () => {
  const root = mkdtempSync(join(tmpdir(), "widget-scope-"));
  const directory = writeRun(join(root, "run-1"), runState({ sessionId: "other" }));
  const host = harness("session-1");
  host.start();

  host.emit(WORKFLOW_RUN_STARTED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "other" });
  assert.ok(host.frames.every((frame) => frame === undefined), "another session's run is not drawn");

  host.shutdown();
});

void test("writes one receipt per run, however many events arrive", async () => {
  const root = mkdtempSync(join(tmpdir(), "widget-receipt-"));
  const directory = writeRun(join(root, "run-1"), runState({
    state: "completed",
    agents: [{ ...runState().agents[0], state: "completed", durationMs: 62_000 }],
    usage: { tokens: 61_229, costUsd: 0.0857, durationMs: 82_529 },
  }));
  const host = harness();
  host.start();

  host.emit(WORKFLOW_RUN_COMPLETED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "session-1" });
  host.emit(WORKFLOW_RUN_COMPLETED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "session-1" });
  await new Promise((resolve) => globalThis.setTimeout(resolve, 250));

  assert.equal(host.entries.length, 1, "the run is recorded once");
  assert.equal(host.entries[0].data.runId, "run-1");
  assert.equal(host.entries[0].data.tokens, 61_229);
  assert.equal(host.entries[0].data.agents[0].cacheRead, 200_000);

  host.shutdown();
});

void test("the receipt shows phases, per-agent models, tools and the token split", () => {
  const lines = renderReceipt({
    runId: "run-1",
    workflow: "deliver",
    state: "failed",
    costUsd: 0.4,
    tokens: 128_000,
    durationMs: 96_000,
    phases: ["scout", "review"],
    phaseBoundaries: [0, 1],
    agents: [
      { name: "scout", state: "completed", model: "fixture-model:high", role: "scout", requestedModel: "scout-model", tools: ["read", "grep"], input: 30_000, output: 900, cacheRead: 80_000, costUsd: 0.09, durationMs: 31_000, attempts: 1 },
      { name: "reviewer", state: "failed", model: "fixture-model:xhigh", role: "reviewer", tools: ["read"], input: 50_000, output: 200, cacheRead: 120_000, costUsd: 0.31, durationMs: 15_000, attempts: 3 },
    ],
    error: "reviewer was interrupted before it answered",
  }, false, theme);

  const body = lines.join("\n");
  assert.match(body, /deliver/);
  assert.match(body, /scout/);
  assert.match(body, /review/);
  assert.match(body, /role scout · via scout-model · read grep/);
  assert.match(body, /in 30kt · out 900t · cache 80kt/);
  assert.match(body, /3 attempts/, "a retried agent says so");
  assert.match(body, /interrupted before it answered/);
  assert.doesNotMatch(body, /run-1/, "the run id stays hidden until expanded");

  assert.match(renderReceipt({
    runId: "run-1", workflow: "smoke", state: "completed", costUsd: 0, tokens: 0, durationMs: 0,
    phases: [], phaseBoundaries: [], agents: [],
  }, true, theme).join("\n"), /run run-1/);
});

void test("the border lines up at every terminal width", () => {
  const root = mkdtempSync(join(tmpdir(), "widget-width-"));
  const directory = writeRun(join(root, "run-1"), runState());
  const host = harness();
  host.start();

  // Two columns go to the padding Pi puts either side of a widget, so a frame
  // built at the full terminal width wraps every row and tears the border.
  const columns = process.stdout.columns;
  try {
    for (const terminal of [60, 80, 106, 165]) {
      process.stdout.columns = terminal;
      host.emit(WORKFLOW_RUN_STARTED_EVENT, { runId: "run-1", runDirectory: directory, sessionId: "session-1" });
      const frame = host.frames.at(-1);
      const widths = new Set(frame.map((line) => plain(line).length));
      assert.deepEqual([...widths], [terminal - 2], `a ${terminal}-column terminal draws rows ${terminal - 2} wide`);
    }
  } finally {
    process.stdout.columns = columns;
  }

  host.shutdown();
});
