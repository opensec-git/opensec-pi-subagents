/**
 * Keep the script contract available even without file-reading tools.
 * Longer recipes live in docs/workflows.md. The tests check options against
 * the worker and run the example with both model override settings.
 */
function describe(allowModelOverride: boolean): string {
  const modelOptions = allowModelOverride
    ? "opts.model overrides the model. opts.effort overrides the reasoning effort for this agent call ('minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'). Both otherwise follow the agent definition, then the parent."
    : "opts.model and opts.effort are ignored. The agent definition takes precedence over the parent defaults.";

  return `Run a trusted JavaScript workflow for staged or dynamically sized work. Workflows can launch many agents. Use only when the user explicitly requests a workflow or multi-agent orchestration, including a named workflow or a user-invoked skill or command that calls for one. For individual delegations use Agent.

Pass script inline, scriptPath for a file, or name for a saved workflow. Pass inputs in the tool's args field. The script reads the global args. The run returns a task ID and script path immediately and notifies you on completion. Use workflow_stop with task_id to stop the run or include agent to stop one child. Use steer_subagent with workflow_id to redirect a child.

Start with a literal export const meta containing name and description. No variables or calls in meta. Optional phases: [{title, detail}] and whenToUse. Write plain JavaScript with top-level await. Await launches, compute requested aggregates in the script and return the requested outputs. Check the returned values and report any gaps from skipped or failed items. Use agents for I/O. No Node APIs, eval, Function, Date.now(), new Date() without arguments or Math.random(). The VM supports deterministic replay and is not a security sandbox.

Example with args = ["src/a.ts", "src/b.ts"]
\`\`\`js
export const meta = { name: 'review', description: 'Review files and check findings' }
return await pipeline(args,
  file => agent('Review ' + file, {label: 'review:' + file, phase: 'Review'}),
  (review, file) => agent('Check the findings against ' + file + '\\n' + review, {label: 'check:' + file, phase: 'Check'})
)
\`\`\`

agent(prompt, opts?) returns final text, or a validated object with opts.schema (object-root JSON Schema via StructuredOutput). A failed or skipped child can return null, including after a missing structured answer. Check null before using a result. Unknown option names throw.
- opts.label identifies the child. opts.phase selects a progress group per call, useful during parallel work. phase(title) sets the current group. log(message) reports progress.
- opts.agentType selects a role from the list below. ${modelOptions}
- opts.isolation: 'worktree' gives the child a separate checkout and preserves edits on a branch. opts.gate runs a shell command after the child finishes. Nonzero exit fails that call.
- opts.resume continues a child by its earlier label within this run, including a replayed child. Incompatible with agentType, model, effort, isolation, gate and schema.

Roles
{{typeList}}

Composition — prefer pipeline for independent item chains. Wait for all results only when a step needs them together.
- pipeline(items, ...stages) advances each item independently. Stages receive (previousResult, originalItem, index). A null or thrown stage ends that item with null.
- parallel(items.map(item => () => agent(...))) takes functions, not promises. It returns results in order. Ordinary errors become null. Fatal run errors propagate.
- workflow(name or {scriptPath}, args?) runs a child workflow inline and returns its value. One level only. Children share limits, cancellation and budget.
- budget.spent() counts output tokens including retries. budget.total is null and budget.remaining() is Infinity. Concurrency is max(1, min(16, available CPUs - 2)). A run is capped at 1000 agent calls. Each pipeline or parallel call accepts at most 4096 items.

Example calls inside a workflow
  await agent(\`Check \${f.title}\`, {label: 'check', schema: verdictSchema})
  await agent('Explain the evidence', {resume: 'check'})
  await agent('Fix the failing test', {label: 'fix', gate: 'npm test'})

To replay a finished run in this session, pass its resumeFromRunId with the scriptPath and original args. Unchanged calls that succeeded return their recorded answer. Changed and failed calls run again, and so does every call that followed a changed or removed one or waited for a failed one.`;
}

export const fullWorkflowToolDescription = describe(true);

export function workflowToolDescription(allowModelOverride: boolean): string {
  return allowModelOverride ? fullWorkflowToolDescription : describe(false);
}
