// Waits in `agent_before_settle` for a job that never ends, as a background-jobs extension does.
// Only `subagents:notice-queued` for its own session ends the wait.
export default function (pi) {
  const probe = globalThis.__extSettleWait;
  let release;
  pi.events.on("subagents:notice-queued", (data) => release?.(data));
  pi.on("agent_before_settle", async (_event, ctx) => {
    probe.waiting++;
    await new Promise((resolve) => {
      release = (data) => { if (data?.sessionId === ctx.sessionManager.getSessionId()) resolve(); };
    });
    probe.released++;
  });
  pi.on("agent_settled", (event) => { probe.aborted.push(event.aborted); });
}
