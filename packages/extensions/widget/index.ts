/**
 * Live workflow widget: a tree of the runs happening right now, drawn above the
 * editor, and a durable receipt in the transcript once each one finishes.
 *
 * The split is deliberate. The widget answers "what is happening" and holds
 * nothing that has already happened — a finished run disappears from it at
 * once. The transcript entry answers "what did that cost and who did it", and
 * keeps the answer for the life of the session rather than for a minute.
 *
 * Run state arrives as workflow events; the numbers behind it (tokens, cost,
 * per-agent accounting) live only in the run's state.json, so an event is a
 * signal to re-read rather than the data itself. Between events nothing is
 * read: the repaint timer only turns the spinner and advances the clocks.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  WORKFLOW_AGENT_STATE_CHANGED_EVENT,
  WORKFLOW_PHASE_CHANGED_EVENT,
  WORKFLOW_RUN_COMPLETED_EVENT,
  WORKFLOW_RUN_FAILED_EVENT,
  WORKFLOW_RUN_STARTED_EVENT,
  WORKFLOW_RUN_STATE_CHANGED_EVENT,
} from "pi-extensible-workflows";

const KEY = "piewf-widget";
const ENTRY_TYPE = "piewf-run-receipt";

/**
 * Repaint interval. Fast enough that the spinner reads as motion rather than a
 * stutter; the underlying data is only re-read when an event says it changed.
 */
const REPAINT_MS = 125;

/** Rows the widget may occupy before it starts folding entries away. */
const MAX_ROWS = 10;

const BLUE = "\x1b[38;2;77;163;255m";
const RED = "\x1b[38;2;235;87;87m";
const GREEN = "\x1b[38;2;95;186;125m";
const DIM = "\x1b[38;2;120;120;120m";
const RESET = "\x1b[0m";

const LIVE_RUN = new Set(["running", "paused", "awaiting-approval"]);
const LIVE_AGENT = new Set(["running", "starting", "retrying"]);

/**
 * Braille wheel, one glyph per repaint.
 *
 * No repeated glyph at the ends: with the first and last the same, the wheel
 * stalls for a frame on every turn and reads as a stutter.
 */
const SPINNER = ["⣷", "⣯", "⣟", "⡿", "⢿", "⣽", "⣻"] as const;

interface AgentAccounting {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
}

interface AgentRecord {
  name?: string;
  role?: string;
  state?: string;
  model?: { model?: string; thinking?: string };
  requestedModel?: string;
  tools?: readonly string[];
  attempts?: number;
  startedAt?: number;
  durationMs?: number;
  accounting?: AgentAccounting;
}

interface RunUsage {
  tokens?: number;
  costUsd?: number;
  durationMs?: number;
}

interface RunState {
  id?: string;
  workflowName?: string;
  sessionId?: string;
  state?: string;
  phase?: string;
  phaseHistory?: readonly { phase?: string; afterAgent?: number }[];
  agents?: readonly AgentRecord[];
  usage?: RunUsage;
  error?: { message?: string };
}

/** A run as the widget sees it: its state plus when its directory was created. */
interface Run extends RunState {
  directory: string;
  startedAt: number;
}

interface ReceiptAgent {
  name: string;
  state: string;
  model?: string;
  role?: string;
  requestedModel?: string;
  tools?: readonly string[];
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number;
  durationMs: number;
  attempts: number;
}

interface Receipt {
  runId: string;
  workflow: string;
  state: string;
  costUsd: number;
  tokens: number;
  durationMs: number;
  phases: readonly string[];
  phaseBoundaries: readonly number[];
  agents: readonly ReceiptAgent[];
  error?: string;
}

function spinner(now: number): string {
  // Tied to the repaint interval rather than a period of its own: a wheel that
  // advances faster than the screen redraws skips glyphs and reads as jitter.
  return SPINNER[Math.floor(now / REPAINT_MS) % SPINNER.length] ?? SPINNER[0];
}

/** Status mark for a finished-or-running unit of work. */
function mark(state: string | undefined, now: number): string {
  if (state !== undefined && (LIVE_AGENT.has(state) || LIVE_RUN.has(state))) {
    return `${BLUE}${spinner(now)}${RESET}`;
  }
  if (state === "completed") return `${GREEN}✓${RESET}`;
  if (state === "failed" || state === "budget_exhausted") return `${RED}✗${RESET}`;
  return `${DIM}·${RESET}`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatTokens(tokens: number | undefined): string {
  if (!tokens) return "";
  if (tokens < 1000) return `${String(tokens)}t`;
  const thousands = tokens / 1000;
  return `${thousands < 10 ? thousands.toFixed(1) : String(Math.round(thousands))}kt`;
}

function formatCost(cost: number | undefined): string {
  if (!cost) return "";
  // Three decimals below a cent: at two, every cheap agent reads as $0.00 and
  // the per-agent column becomes a row of zeroes.
  return cost < 0.01 ? `$${cost.toFixed(3)}` : `$${cost.toFixed(2)}`;
}

/** Visible width, ignoring ANSI colour codes, so the border lines up. */
function visibleLength(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

/**
 * Cuts a coloured line down to a visible width.
 *
 * Walks the string rather than slicing it: an escape sequence costs no columns
 * but plenty of characters, so a plain slice either cuts mid-escape — bleeding
 * colour into the border — or stops far short of the width it was given.
 */
function truncate(text: string, limit: number): string {
  let out = "";
  let visible = 0;
  let index = 0;
  while (index < text.length) {
    // eslint-disable-next-line no-control-regex
    const escape = /^\x1b\[[0-9;]*m/.exec(text.slice(index));
    if (escape?.[0]) {
      out += escape[0];
      index += escape[0].length;
      continue;
    }
    if (visible >= limit - 1) break;
    const character = text[index];
    if (character === undefined) break;
    out += character;
    visible += 1;
    index += 1;
  }
  return `${out}…${RESET}`;
}

/**
 * Reads one run's state.json.
 *
 * The run carries no start time of its own and state.json is rewritten whole on
 * every step, so its birth time keeps moving. The directory is created once and
 * never touched again — that is the start. Taking it from the file made the
 * clock restart on every phase.
 */
function readRun(directory: string): Run | undefined {
  try {
    const state = JSON.parse(readFileSync(join(directory, "state.json"), "utf8")) as RunState;
    return { ...state, directory, startedAt: statSync(directory).birthtimeMs };
  } catch {
    // A run mid-write, or a directory without state yet.
    return undefined;
  }
}

function agentTokens(agent: AgentRecord): number {
  const accounting = agent.accounting;
  if (!accounting) return 0;
  return (accounting.input ?? 0) + (accounting.output ?? 0) + (accounting.cacheWrite ?? 0);
}

/** Phase names in the order they opened, with the agents that ran in each. */
function phaseSlices(run: Run): { phase: string; agents: readonly AgentRecord[] }[] {
  const history = run.phaseHistory ?? [];
  const agents = run.agents ?? [];
  return history.map((entry, index) => {
    const from = entry.afterAgent ?? 0;
    const next = history[index + 1];
    const to = next ? (next.afterAgent ?? agents.length) : agents.length;
    return { phase: entry.phase ?? "phase", agents: agents.slice(from, to) };
  });
}

interface Row {
  text: string;
  /** 2 = run header (never folded), 1 = live or failed, 0 = finished detail. */
  rank: number;
}

/**
 * Folds the least interesting rows away once the tree outgrows its budget,
 * leaving a marker in their place. Run headers always survive: losing one hides
 * a whole run rather than a detail of it.
 */
function collapse(rows: readonly Row[], budget: number): string[] {
  if (rows.length <= budget) return rows.map((row) => row.text);

  const keep = new Set<number>();
  for (const rank of [2, 1, 0]) {
    for (const [index, row] of rows.entries()) {
      if (row.rank === rank && keep.size < budget - 1) keep.add(index);
    }
  }

  const out: string[] = [];
  let hidden = 0;
  for (const [index, row] of rows.entries()) {
    if (keep.has(index)) {
      out.push(row.text);
    } else {
      hidden += 1;
    }
  }
  if (hidden > 0) out.push(`${DIM}… ${String(hidden)} more${RESET}`);
  return out;
}

/** The whole widget frame, or undefined when nothing is running. */
function renderFrame(runs: readonly Run[], now: number, width: number): string[] | undefined {
  // Only live runs. A finished run leaves its own receipt in the transcript, so
  // holding it above the editor afterwards says the same thing twice — and the
  // transcript keeps it for good, where the widget only kept it for a minute.
  const live = runs.filter((run) => run.state !== undefined && LIVE_RUN.has(run.state));
  if (live.length === 0) return undefined;

  const rows: Row[] = [];
  for (const run of live) {
    const stats = [formatTokens(run.usage?.tokens), formatCost(run.usage?.costUsd)]
      .filter(Boolean)
      .join(" · ");
    rows.push({
      rank: 2,
      text: `${mark(run.state, now)} ${run.workflowName ?? "workflow"}${
        stats ? `${DIM}  ${stats}${RESET}` : ""
      }${DIM} · ${formatElapsed(now - run.startedAt)}${RESET}`,
    });

    const slices = phaseSlices(run);
    slices.forEach((slice, index) => {
      const last = index === slices.length - 1;
      const liveAgents = slice.agents.some(
        (agent) => agent.state !== undefined && LIVE_AGENT.has(agent.state),
      );
      const failed = slice.agents.some((agent) => agent.state === "failed");
      const phaseState = liveAgents ? "running" : failed ? "failed" : "completed";

      let cost = 0;
      let tokens = 0;
      for (const agent of slice.agents) {
        cost += agent.accounting?.cost ?? 0;
        tokens += agentTokens(agent);
      }
      const phaseStats = [formatTokens(tokens), formatCost(cost)].filter(Boolean).join(" · ");

      rows.push({
        rank: liveAgents || failed ? 1 : 0,
        text: `  ${last ? "╰─" : "├─"} ${mark(phaseState, now)} ${slice.phase}${
          phaseStats ? `${DIM}  ${phaseStats}${RESET}` : ""
        }`,
      });

      const stem = last ? "   " : "  │";
      slice.agents.forEach((agent, agentIndex) => {
        const lastAgent = agentIndex === slice.agents.length - 1;
        const agentLive = agent.state !== undefined && LIVE_AGENT.has(agent.state);
        const detail = [
          agent.model?.model
            ? `${agent.model.model}${agent.model.thinking ? `:${agent.model.thinking}` : ""}`
            : "",
          formatTokens(agentTokens(agent)),
          formatCost(agent.accounting?.cost),
          formatElapsed(
            agentLive && agent.startedAt ? now - agent.startedAt : (agent.durationMs ?? 0),
          ),
        ]
          .filter(Boolean)
          .join(" · ");

        rows.push({
          rank: agentLive || agent.state === "failed" ? 1 : 0,
          text: `${stem} ${lastAgent ? "╰─" : "├─"} ${mark(agent.state, now)} ${
            agent.name ?? agent.role ?? "agent"
          }${DIM}  ${detail}${RESET}`,
        });
      });
    });
  }

  const accent = BLUE;
  const title = live.length === 1 ? "Workflow" : `Workflows · ${String(live.length)} runs`;
  const body = collapse(rows, MAX_ROWS - 2);

  // Width budget: the border takes a column and a space on each side, so the
  // text has four fewer than the widget is given. Every piece is measured
  // against `inner` so the right-hand rule lands in one column on every row.
  const inner = Math.max(20, width - 4);
  const heading = ` ${title} `;
  const head = `${accent}╭${heading}${"─".repeat(Math.max(0, inner + 2 - heading.length))}╮${RESET}`;
  const foot = `${accent}╰${"─".repeat(inner + 2)}╯${RESET}`;
  const lines = body.map((text) => {
    const trimmed = visibleLength(text) > inner ? truncate(text, inner) : text;
    const pad = Math.max(0, inner - visibleLength(trimmed));
    return `${accent}│${RESET} ${trimmed}${" ".repeat(pad)} ${accent}│${RESET}`;
  });
  return [head, ...lines, foot];
}

/** Everything worth keeping about a run once it is over. */
function receiptFor(run: Run): Receipt {
  const agents = run.agents ?? [];
  return {
    runId: run.id ?? "",
    workflow: run.workflowName ?? "workflow",
    state: run.state ?? "completed",
    costUsd: run.usage?.costUsd ?? 0,
    tokens: run.usage?.tokens ?? 0,
    durationMs: run.usage?.durationMs ?? 0,
    phases: (run.phaseHistory ?? []).map((entry) => entry.phase ?? "phase"),
    // Agents carry no phase of their own; phaseHistory records how many had
    // finished when each phase opened, so these offsets are what tie them.
    phaseBoundaries: (run.phaseHistory ?? []).map((entry) => entry.afterAgent ?? 0),
    agents: agents.map((agent) => ({
      name: agent.name ?? agent.role ?? "agent",
      state: agent.state ?? "completed",
      // Model and thinking level together: a role picks both, and the model
      // name alone does not say whether it reasoned cheaply or deeply.
      ...(agent.model?.model
        ? {
            model: `${agent.model.model}${agent.model.thinking ? `:${agent.model.thinking}` : ""}`,
          }
        : {}),
      ...(agent.role ? { role: agent.role } : {}),
      ...(agent.requestedModel ? { requestedModel: agent.requestedModel } : {}),
      ...(agent.tools?.length ? { tools: [...agent.tools] } : {}),
      // Cache reads dwarf real input and cost almost nothing, so the split is
      // what explains a cheap run that looks enormous.
      input: agent.accounting?.input ?? 0,
      output: agent.accounting?.output ?? 0,
      cacheRead: agent.accounting?.cacheRead ?? 0,
      costUsd: agent.accounting?.cost ?? 0,
      durationMs: agent.durationMs ?? 0,
      attempts: agent.attempts ?? 1,
    })),
    ...(run.error?.message ? { error: run.error.message } : {}),
  };
}

/** The receipt as transcript lines: the widget's tree, one level deeper. */
export function renderReceipt(data: Receipt, expanded: boolean, theme: Theme): string[] {
  const glyph = (state: string): string =>
    state === "completed"
      ? theme.fg("success", "✓")
      : state === "failed" || state === "budget_exhausted"
        ? theme.fg("error", "✗")
        : theme.fg("muted", "·");

  const headline = [
    formatTokens(data.tokens),
    formatCost(data.costUsd) || "$0.00",
    formatElapsed(data.durationMs),
    data.state,
  ]
    .filter(Boolean)
    .join(" · ");

  const lines = [`${glyph(data.state)} ${theme.bold(data.workflow)} ${theme.fg("muted", headline)}`];

  data.phases.forEach((phase, index) => {
    const from = data.phaseBoundaries[index] ?? 0;
    const to =
      index + 1 < data.phaseBoundaries.length
        ? (data.phaseBoundaries[index + 1] ?? data.agents.length)
        : data.agents.length;
    const agents = data.agents.slice(from, to);
    const last = index === data.phases.length - 1;

    let cost = 0;
    let tokens = 0;
    for (const agent of agents) {
      cost += agent.costUsd;
      tokens += agent.input + agent.output;
    }
    const state = agents.some((agent) => agent.state === "failed") ? "failed" : "completed";
    const stats = [formatTokens(tokens), formatCost(cost)].filter(Boolean).join(" · ");

    lines.push(
      `${last ? "╰─" : "├─"} ${glyph(state)} ${phase}${stats ? theme.fg("muted", `  ${stats}`) : ""}`,
    );

    const stem = last ? "  " : "│ ";
    agents.forEach((agent, agentIndex) => {
      const lastAgent = agentIndex === agents.length - 1;
      const detail = [
        agent.model ?? "",
        formatCost(agent.costUsd),
        formatElapsed(agent.durationMs),
        // A run that only succeeded on the third try cost three times what its
        // final attempt suggests.
        agent.attempts > 1 ? `${String(agent.attempts)} attempts` : "",
      ]
        .filter(Boolean)
        .join(" · ");

      lines.push(
        `${stem} ${lastAgent ? "╰─" : "├─"} ${glyph(agent.state)} ${agent.name} ${theme.fg("muted", detail)}`,
      );

      const under = `${stem} ${lastAgent ? "  " : "│ "}   `;
      const meta = [
        agent.role ? `role ${agent.role}` : "",
        agent.requestedModel && agent.requestedModel !== agent.model
          ? `via ${agent.requestedModel}`
          : "",
        agent.tools?.length ? agent.tools.join(" ") : "",
      ].filter(Boolean);
      if (meta.length > 0) lines.push(theme.fg("muted", `${under}${meta.join(" · ")}`));

      const split = [
        agent.input ? `in ${formatTokens(agent.input)}` : "",
        agent.output ? `out ${formatTokens(agent.output)}` : "",
        agent.cacheRead ? `cache ${formatTokens(agent.cacheRead)}` : "",
      ].filter(Boolean);
      if (split.length > 0) lines.push(theme.fg("muted", `${under}${split.join(" · ")}`));
    });
  });

  if (data.error !== undefined) lines.push(theme.fg("error", `   ${data.error}`));

  // The run id is only useful when acting on it (resuming, digging through the
  // run directory), so it stays out of the way until the entry is expanded.
  if (expanded && data.runId) lines.push(theme.fg("muted", `   run ${data.runId}`));

  return lines;
}

export default function widget(pi: ExtensionAPI): void {
  let context: ExtensionContext | undefined;
  let timer: NodeJS.Timeout | undefined;
  /** True while a frame is on screen, so it is only cleared when there is one. */
  let showing = false;

  /** Run directories seen this session, and the parsed state of each. */
  const runs = new Map<string, Run>();
  /** Runs already written to the transcript, so each is recorded once. */
  const receipted = new Set<string>();

  const sessionId = (): string | undefined => context?.sessionManager.getSessionId();

  /** Re-read one run's state. Called on events, never on the repaint timer. */
  const refresh = (runId: string, directory: string, runSessionId: string): void => {
    // A run filed under another session belongs to another window's widget.
    if (runSessionId !== sessionId()) return;
    const run = readRun(directory);
    if (run) runs.set(runId, run);
  };

  const receipt = (runId: string): void => {
    if (receipted.has(runId)) return;
    const run = runs.get(runId);
    if (!run) return;
    receipted.add(runId);
    runs.delete(runId);
    pi.appendEntry<Receipt>(ENTRY_TYPE, receiptFor(run));
  };

  const paint = (): void => {
    if (!context?.hasUI) return;
    // Two columns go to the padding Pi puts either side of a widget: the core
    // wraps each line of a string array in a Text with paddingX = 1. Building
    // the frame at the full terminal width makes every row two columns too
    // wide, so each one wraps and the border tears across two lines.
    const width = Math.max(40, (process.stdout.columns || 100) - 2);
    const frame = renderFrame([...runs.values()], Date.now(), width);

    if (!frame) {
      if (showing) {
        context.ui.setWidget(KEY, undefined);
        showing = false;
      }
      return;
    }
    context.ui.setWidget(KEY, frame, { placement: "aboveEditor" });
    showing = true;
  };

  const tick = (): void => {
    try {
      paint();
    } catch {
      // A failed repaint is a skipped frame, never fatal: a widget that dies
      // quietly is indistinguishable from one that was never drawn.
      showing = false;
    }
  };

  // The transcript entry: appendEntry carries the data, this renders it. It
  // returns a plain component rather than importing pi-tui's Text, because
  // @earendil-works/pi-tui only resolves inside Pi's own module tree.
  pi.registerEntryRenderer<Receipt>(ENTRY_TYPE, (entry, options, theme) => {
    if (!entry.data) return undefined;
    const lines = renderReceipt(entry.data, options.expanded, theme);
    return { render: () => lines, invalidate: () => undefined };
  });

  const onRunEvent = (event: unknown): void => {
    const { runId, runDirectory, sessionId: eventSession } = event as {
      runId?: string;
      runDirectory?: string;
      sessionId?: string;
    };
    if (!runId || !runDirectory || !eventSession) return;
    refresh(runId, runDirectory, eventSession);
    tick();
  };

  for (const name of [
    WORKFLOW_RUN_STARTED_EVENT,
    WORKFLOW_RUN_STATE_CHANGED_EVENT,
    WORKFLOW_AGENT_STATE_CHANGED_EVENT,
    WORKFLOW_PHASE_CHANGED_EVENT,
  ]) {
    pi.events.on(name, onRunEvent);
  }

  for (const name of [WORKFLOW_RUN_COMPLETED_EVENT, WORKFLOW_RUN_FAILED_EVENT]) {
    pi.events.on(name, (event: unknown) => {
      const { runId } = event as { runId?: string };
      onRunEvent(event);
      // The terminal state lands in state.json just after the event, so the
      // receipt is taken on the next tick rather than this one.
      if (runId) setTimeout(() => { receipt(runId); tick(); }, 100).unref();
    });
  }

  pi.on("session_start", (_event, sessionContext) => {
    context = sessionContext;
    // The core drops every extension widget when a session starts or reloads,
    // so nothing of this instance is on screen at this point.
    showing = false;

    // Replay what the session already recorded so a reload cannot write the
    // same run into the transcript twice.
    receipted.clear();
    try {
      for (const entry of sessionContext.sessionManager.getEntries()) {
        const custom = entry as { type?: string; customType?: string; data?: { runId?: string } };
        if (custom.type !== "custom" || custom.customType !== ENTRY_TYPE) continue;
        if (custom.data?.runId) receipted.add(custom.data.runId);
      }
    } catch {
      // No history to read; runs from this session on are recorded anyway.
    }

    if (!timer) {
      timer = setInterval(tick, REPAINT_MS);
      // Never hold the process open for the sake of a status line.
      timer.unref();
    }
    tick();
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (showing) context?.ui.setWidget(KEY, undefined);
    showing = false;
  });
}
