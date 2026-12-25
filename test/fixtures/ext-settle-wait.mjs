// Waits in `agent_before_settle` for a job that never ends, as a background-jobs extension does.
// Only `subagents:notice-queued` for its own session ends the wait.
export default function (pi) {
  const probe = globalThis.__extSettleWait;
  if (probe.early) {
    // Model the job owner's lifecycle and an earlier hook that delays its wait.
    for (const name of ["bg_run", "bg_wait", "bg_stop"]) {
      pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
    }
    pi.on("session_start", () => { probe.starts++; });
    pi.on("session_shutdown", () => { probe.stops++; });
    pi.on("agent_before_settle", async () => {
      if (probe.starts === 1) await new Promise(resolve => { probe.proceed = resolve; });
    });
  }
  let release;
  pi.events.on("subagents:notice-queued", (data) => release?.(data));
  pi.on("agent_before_settle", async (_event, ctx) => {
    if (probe.early && probe.stops) return;
    probe.waiting++;
    await new Promise((resolve) => {
      release = (data) => { if (data?.sessionId === ctx.sessionManager.getSessionId()) resolve(); };
    });
    probe.released++;
  });
  pi.on("agent_settled", (event) => { probe.aborted.push(event.aborted); });
}
