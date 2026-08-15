import type { LiveSessionHandoff, WorkflowAgentSessionEvent } from "./types.js";

export function createLiveSessionHandoff(): LiveSessionHandoff {
  let state: LiveSessionHandoff["state"] = "local-running";
  let turnActive = false;
  let boundary: Promise<void> | undefined;
  let resolveBoundary: (() => void) | undefined;
  let takeover: Promise<void> | undefined;
  let resolveTakeover: (() => void) | undefined;
  let takenOver = false;
  let resume: Promise<void> | undefined;
  let resolveResume: (() => void) | undefined;
  let request: Promise<void> | undefined;
  let releaseNotice: Promise<void> | undefined;
  let notifyRelease: (() => void) | undefined;

  const waitForBoundary = (): Promise<void> => {
    if (!turnActive) return Promise.resolve();
    boundary ??= new Promise<void>((resolve) => { resolveBoundary = resolve; });
    return boundary;
  };
  const finishBoundary = () => {
    turnActive = false;
    resolveBoundary?.();
    boundary = undefined;
    resolveBoundary = undefined;
  };
  const finishTakeover = () => {
    takenOver = true;
    state = "herdr-running";
    resolveTakeover?.();
    resolveTakeover = undefined;
  };
  const isReleased = (): boolean => state === "completed";
  const releaseNotified = (): Promise<void> => {
    if (isReleased()) return Promise.resolve();
    releaseNotice ??= new Promise<void>((resolve) => { notifyRelease = resolve; });
    return releaseNotice;
  };

  return {
    get state() { return state; },
    get transferred() { return takenOver; },
    observe(event: WorkflowAgentSessionEvent) {
      if (["turn_start", "turn_started", "turnStarted", "agent_start"].includes(event.type)) turnActive = true;
      if (["turn_end", "turnEnded", "agent_end", "agent_settled"].includes(event.type)) finishBoundary();
    },
    async request(launch: () => Promise<void>): Promise<void> {
      if (request) return request;
      if (isReleased()) return;
      state = "handoff-pending";
      takeover = new Promise<void>((resolve) => { resolveTakeover = resolve; });
      resume = new Promise<void>((resolve) => { resolveResume = resolve; });
      request = (async () => {
        await waitForBoundary();
        if (isReleased()) return;
        state = "herdr-running";
        try {
          // The launch owns the session for as long as the thing it opened lives, and that
          // thing can outlive every reason to wait for it: a pane keeps the transcript until
          // it closes. Release is how ownership is given up, and it has a person behind it —
          // the Pi session that asked for the stop is suspended inside the command handler
          // that opened this takeover. So a released handoff answers its caller immediately
          // and leaves the launch to finish its own release, whenever the pane answers; its
          // late failure is observed here, because nobody is left to receive it.
          const settlement = launch().then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
          const outcome = await Promise.race([settlement, releaseNotified().then(() => undefined)]);
          if (outcome === undefined) return;
          if (!outcome.ok) throw outcome.error;
        } finally {
          // A released handoff passes through here too, and must: `release` already
          // resolved and cleared both waiters, so every step below is a no-op on it and
          // the terminal state it lands on is the one it already had.
          if (!takenOver) {
            state = "returning-local";
            resolveTakeover?.();
            resolveTakeover = undefined;
          }
          resolveResume?.();
          resolveResume = undefined;
          state = "completed";
        }
      })();
      return request;
    },
    waitForTakeover() { return takeover ?? Promise.resolve(); },
    takeover() { if (state === "herdr-running" && !takenOver) finishTakeover(); },
    waitForResume() { return resume ?? Promise.resolve(); },
    release() {
      state = "completed";
      notifyRelease?.();
      notifyRelease = undefined;
      finishBoundary();
      resolveTakeover?.();
      resolveTakeover = undefined;
      resolveResume?.();
      resolveResume = undefined;
    },
  };
}
