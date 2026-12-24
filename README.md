<p align="center">
  <img src="https://pi-bolt.opensec.in/plugins/opensec-pi-subagents.svg" width="96" height="96" alt="Subagents for Pi logo">
</p>

<h1 align="center">Subagents for Pi</h1>

<p align="center">Run specialized Pi agents in separate sessions, inheriting the parent's model and thinking level, with cached agent discovery.</p>

<p align="center">
  <img alt="Pi extension" src="https://img.shields.io/badge/Pi-extension-2A78D6?style=flat-square">
  <a href="https://www.npmjs.com/package/opensec-pi-subagents"><img alt="npm version" src="https://img.shields.io/npm/v/opensec-pi-subagents?style=flat-square"></a>
  <img alt="Bun 1.3.0 or later" src="https://img.shields.io/badge/bun-%3E%3D1.3.0-4C96EA?style=flat-square&logo=bun&logoColor=white">
  <a href="LICENSE"><img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache--2.0-555?style=flat-square"></a>
</p>

## Install

The public [`opensec-pi-subagents` package](https://www.npmjs.com/package/opensec-pi-subagents) is the Bun build for Pi-Bolt.
It requires Bun 1.3.0 or later and Pi 1.1.0 or later. Pi-Bolt supplies the runtime and host libraries.

```sh
pi-bolt install npm:opensec-pi-subagents
```

Restart Pi-Bolt or run `/reload`, then open `/agents` to check the installation.
Load only one copy of the subagents extension. If you also run Pi on Node, keep the two installations
in separate agent directories using `PI_CODING_AGENT_DIR`.

| Action | Command |
|---|---|
| Update | `pi-bolt update --extension npm:opensec-pi-subagents` |
| Remove | `pi-bolt remove npm:opensec-pi-subagents` |

### Running from source

For Pi on Node, clone the repository, run `npm ci` in the checkout and start Pi with `pi -e ./src/index.ts`.
Run `npm run check` to verify the checkout.

### Upgrading from 0.21.1

[Version 0.23.0](CHANGELOG.md#0230---2026-12-23) adds stop and steering tools, stable short IDs,
full answers and recovery of pending notifications. Integrations that parse `list_subagents` should
read four fields per agent and handle separate lines for active or pending workflows.

## Features

This maintained fork of `@tintinweb/pi-subagents` runs specialized Pi agents in separate sessions while the main agent
continues working, and adds parent model and thinking-level inheritance and cached agent discovery.

- Background agents by default, with optional foreground runs, steering, result retrieval, and session resume.
- Built-in `Explore` and `Plan` agents for read-only work, plus a general-purpose agent and custom agent definitions.
- Parallel and staged workflows through `SubagentWorkflow` (`agent()`, `parallel()`, `pipeline()`).
- An `/agents` UI for live conversations, settings, workflows, and scheduled jobs.
- Optional nested delegation, persistent memory, skill preloading, and Git worktree isolation.

## Usage

Ask Pi to delegate work, for example: “Use an Explore agent to find the authentication code, then report the relevant
files.” Pi can call the `Agent` tool like this:

```text
Agent({ subagent_type: "Explore", prompt: "Find authentication code", description: "Find auth files" })
```

### Tools

| Tool | What it does |
|---|---|
| `Agent` | Starts an agent. A background run returns an ID and notifies the main session when it finishes; set `run_in_background: false` when the next step must wait for its result. Also accepts session-scoped cron, interval, and one-shot schedules. |
| `get_subagent_result` | Recovers a finished agent’s answer when it is no longer in context. Use `verbose` for the conversation. With other jobs active, a headless parent may receive a notification even with `wait: true`. |
| `steer_subagent` | Redirects a running agent. With `workflow_id`, redirects one running agent of a `SubagentWorkflow` run instead, named by its label, its agent ID or `#N`. |
| `stop_subagent` | Stops a running or queued agent the session started with `Agent`, by ID or handle — the same stop as the `/agents` panel and `subagents:rpc:stop`. A stopped run can continue if it created a usable session. Refuses a workflow's agent (pointing to `workflow_stop`) and a nested agent (its parent owns it). |
| `list_subagents` | Lists top-level agents by ID, type, status and latest task, plus active workflows and pending workflow results. |
| `SubagentWorkflow` | Runs repeatable multi-agent work (`agent()`, `parallel()`, `pipeline()`). |
| `workflow_stop` | Stops a `SubagentWorkflow` run of this session by its task ID (`wf_…`), the same stop as `x` in `/agents → Workflows`; with `agent`, stops only that agent of the run, as `s` there does (its `agent()` call returns `null`). Registered only when workflows are on. |

### Commands

| Command | What it does |
|---|---|
| `/agents` | Inspect and manage agents: live conversations, settings, workflows, and scheduled jobs (`/agents → Scheduled jobs`). |
| `@<agent> <message>` | With agent mentions enabled, sends a message to that agent, e.g. `@explore check the RPC path`. A finished agent is resumed (see [Resuming agents](#resuming-agents)). An agent type that has not run yet is started in the background, with its agent file's `inherit_context`. Outside the TUI (print, JSON and RPC mode) a mention can only start an agent, and only in the default `model` mode: the message goes to the main agent with a note naming the agent, and the main agent starts it. |

### Background completions

When a background agent (or workflow) finishes, the main session is notified, as in Claude Code:

- A busy parent gets the notification after its current batch of tool calls, before its next model call; running tools
  are not interrupted. Everything that finished during that batch arrives as one message.
- When a batch launches workflows, Pi allows up to 25 ms in total for quick results to reach the next model call.
  Each workflow stops holding the batch as soon as it finishes or starts a child. Ordinary agent calls add no wait.
- An idle parent gets a turn about 200 ms after a completion, together with anything else that finished in that window.
- If you interrupt the parent (`Esc`), what was waiting is kept and delivered once the interrupted turn has stopped,
  starting a turn.
- Reading a result with `get_subagent_result` (or the RPC `consume`) before the notification is sent suppresses it.
- A failed send stays pending until the next delivery boundary. Pi saves ready results with the turn when supported.
  The saved notification itself confirms delivery. If a queued message disappears before Pi saves it, reopening
  the same session restores the result. Explicit reads still acknowledge the result immediately.
- Automatic background notifications share a budget of 20,000 characters of answer text per delivery,
  including grouped completions. If previews would fall below 1,000 characters, the budget grows just
  enough to reach that target, up to 50,000 total. For example, 10 long answers get 2,000 characters each,
  50 get 1,000 each and 100 get 500 each. Short answers stay whole when they fit. Longer previews keep
  both ends and include the `get_subagent_result` call. If even the call won't fit, use the ID in the
  notification header to read the full answer. The limit applies after XML escaping. IDs, status, usage
  and other metadata are separate. `<result_bytes>` counts the original UTF-8 bytes.
  Nested agents use the same budget. Foreground responses, workflow results, stored answers and explicit
  reads have no plugin-imposed length limit. Read any missing details before resuming the same ID.
- A result that lands while another session is open, or that is still waiting for its parent's boundary or its group
  when you switch away or quit, is recorded in its own session and delivered the same way when you return there (see
  [Switching sessions](#switching-sessions)).

The join mode (`/agents → Settings → Join mode`, `defaultJoinMode`) decides whether a result waits for its siblings:

| Mode | Behaviour |
|---|---|
| `smart` (default) | No waiting: each result is delivered at the parent's next boundary. `async` is accepted as an older name for it. |
| `group` | The background agents spawned in one parent turn report together once all have finished. A lone spawn reports alone. A 30 s timeout after the first completion sends a partial notification. Stragglers follow within 15 s. Resuming an agent delivers its held result before the new run starts. The new run reports with its own group. |

### Headless runs (`pi -p`)

In print and JSON mode pi exits once the main agent ends its turn, which would stop background agents still running
and lose their results. The extension holds the run's last boundary (`agent_before_settle`) while the session's own
background agents or workflows run, and hands each completion to the main agent **as it lands**: the notification is
returned as an entry that continues the run, the main agent reacts in a turn of its own while the other agents keep
working, and the next settle holds again. Completions that land within the notification window share one turn. A
message another extension queued for the main agent also ends the hold when pi exposes it (messages already queued at the boundary, and pi-second-opinion's held-review notice). Subagent sessions, the TUI and RPC mode never hold.

In print and JSON modes the first ready result can wake the parent while other jobs keep running.
This requires a background runner that honors Pi's pending continuation and exchanges queued-notice
events with this extension. An older runner can still delay a turn until its shell job ends.
Foreground commands and explicit waits retain their normal behavior.

- While agents run, a main-session `bash` call that only sleeps for 60 s or more is refused with a reason saying the
  run is held, not ended; the main agent ends its turn and the next notification starts the next one. Commands that
  do other work run, however long they wait (`gh run watch`, a loop until a server answers).
- When a result is already queued, the headless parent skips a standalone delay such as `sleep 20; echo waited`
  so it can receive the result at the end of the tool batch.
- A safety valve gives up after 6 h of time the process actually ran (a frozen container's pause is not counted).
- Environment: `PI_SUBAGENTS_HOLD=0` switches it off; `PI_SUBAGENTS_HOLD_MAX_MS`, `PI_SUBAGENTS_HOLD_POLL_MS`,
  `PI_SUBAGENTS_HOLD_GRACE_MS`, `PI_SUBAGENTS_HOLD_FREEZE_SLACK_MS`, `PI_SUBAGENTS_MAIN_WAIT_LIMIT_SECONDS`,
  `PI_SUBAGENTS_MAIN_TURN_WAIT_LIMIT_SECONDS`; `PI_SUBAGENTS_HOLD_WAITFOR_PATTERN` (a regex: a `wait-for.cjs` call matching it is refused; defaults to the poll pattern); `PI_SUBAGENTS_HOLD_POLL_PATTERN` (a regex: commands matching it count as
  polling for subagents: their sleeps add up, and a loop or `tail -f` on it is refused) and `PI_SUBAGENTS_HOLD_REFUSAL_HINT` (text appended to the
  refusal). The `VAB_HOLD_*` / `VAB_MAIN_*` names of the OpenSec scan runtime keep working.

### After a headless run was cut off

When a print or JSON run that was cut off (killed, crashed, out of memory, ended by a provider error) is started again
on the same session, the extension brings its work back before the main agent's first turn:

- Every interrupted background agent is resumed with its whole context. Its prompt names the tool calls that were cut
  and asks it first to write down what it had established and not saved. Agents that were asked for but still waiting
  for a slot are started with their original prompt and options, under the same id, handle and name.
- One notice tells the main agent what was done, listing each agent by id: already resumed, already started, closed, or
  not running (with the reason, and how to resume it by hand).
- Not resumed: an agent someone stopped, one already named by an earlier notice and left, one of the session this one was
  forked from, and one brought back three times without completing a single new reply.
- `PI_SUBAGENTS_RESUME_FILTER` names a shell command that can leave out agents whose work is already closed elsewhere (an
  audit that has merged their result). It gets a JSON array of `{ id, type, description, sessionFile }` on stdin and
  prints one line per agent to leave out: `<id> <reason>`. It has 30 s; if it fails, every agent is resumed.
- Only background agents started or resumed with the `Agent` tool. Foreground agents, workflows, nested, scheduled and
  RPC-started agents are not brought back by themselves. With `PI_SUBAGENTS_HOLD=0`, and in the TUI and RPC mode, the agents are
  only named (see [Resuming agents](#resuming-agents)).

### Failed runs

An agent that ends in an error, is aborted at its turn limit, or is stopped by the user is reported to the main agent
as an error result (`isError`), not as a completed task: the foreground `Agent` result, a resumed run, and
`get_subagent_result`, top-level and nested. So are lookups of an unknown agent and refused steers or resumes.

- A final answer on the last allowed turn counts as success. If a nested completion prompts another reply,
  the parent receives both answers in order. Pending results at startup accompany the first prompt.
- The result keeps the run's last assistant text (`Partial output before the failure:` for an error), also when the
  run threw or a stopped run had to be abandoned, and names the agent's saved session file, which holds every turn.
  The background notification carries the file as `<session-file>`.
- A run the user stopped says so (`Agent was stopped by the user …`, `STOPPED BY THE USER`). A run the end of the parent
  session interrupted (quit, `pi -p` exiting after a provider error, SIGTERM) says that instead (`interrupted when the
  parent session ended`, recorded as `stopCause: "session-end"`), and that the agent can be resumed.
- A failed, turn-limited or interrupted agent with a saved session can include a `<resume>` hint.
  A deliberate stop suppresses that suggestion. Manual resume stays available when a session exists.
- Weak models' malformed tool arguments are repaired before Pi validates them: the arguments object sent as a JSON
  string or stuffed into one field, arrays for strings, `null` optional fields, `"true"` or `"5"` for booleans and
  numbers, and a missing `subagent_type` (the default type, under the `fallbackSubagent` policy). A missing prompt is
  never invented.
- A final reply that arrives empty, or cut at the output token limit, does not end the run: the agent is asked to go on
  in the same session, at most twice, and a report cut in the middle is returned whole. If the reply is still not there
  the run is an error. A short reply, a report given before the empty reply, a run that ends on a tool call and an
  answer given through `StructuredOutput` are finished as they are.
- A tool call the watchdog stops costs neither the agent's conversation nor what the call had printed. Only time the
  process runs counts against a call: a paused container does not.

### Sending a foreground agent to the background

While a foreground `Agent` call runs (`run_in_background: false`), press `ctrl+b` at the prompt to hand it to the
background, as in Claude Code. The same run keeps going (session, in-flight turn, transcript and worktree); the blocked
call returns what a `run_in_background` spawn returns, and the result arrives later as the usual background
notification. `ctrl+b` hands off every running foreground call at once; a dim `(ctrl+b to run in background)` hint
appears under one of them after 2 s. In the conversation viewer (FleetView, `/agents`), `b` hands off just that agent.

- The key is claimed only while a foreground call runs and the prompt editor has focus; otherwise `ctrl+b` keeps its
  editor meaning (cursor left). Rebind it with `"backgroundKey"` in `subagents.json` (a Pi key id such as `alt+b`), or
  turn it off with `"backgroundKey": "off"`.
- After the handoff, `Esc` on the parent turn no longer stops the agent; `x` in the viewer and `/agents` still do. The
  run moves from the foreground to the background concurrency pool, over the limit if the pool is full.
- Nested agents, workflow agents, queued spawns and resumed runs cannot be handed off.

### Conversation viewer

Opening an agent (FleetView, `/agents`, the workflow inspector's `c`) shows its conversation drawn by Pi's own chat
components, exactly as Pi draws the main session: user and assistant messages with thinking blocks, each tool call
with its arguments and its tool's own result rendering (edit diffs, read previews, bash command, output, exit status
and duration, running/done/error state), `!` bash runs, compaction and branch summaries, skill blocks and extension
messages. Tool renderers come from the subagent's own session, so an extension tool draws as it does in Pi. A message
that is still streaming and a tool that is still running update live.

- `ctrl+o` expands and collapses tool output, as in Pi (it follows a rebinding of Pi's `app.tools.expand`).
- Pi's `hideThinkingBlock`, `outputPad` and `markdown.codeBlockIndent` settings apply, read when the viewer opens.
- Agent output is sanitized before Pi's components see it: escape and control sequences in messages, tool arguments
  and results are removed (Pi's own styling is kept).
- Not the same as the main session: images in tool results show as Pi's text placeholder (an inline image cannot be
  clipped to a scrolled overlay), Mermaid blocks are not drawn as diagrams (Pi's Mermaid renderer is not available to
  extensions), and clicking a tool block or thinking block does not toggle it (use `ctrl+o`).
- The `viewerMarkdown` setting and the viewer's `m` key were removed in 0.20.4; a `viewerMarkdown` key left in
  `subagents.json` is ignored.
- Cost: each message's component is built once and its rendered lines are kept; a frame re-renders only the streamed
  message and tools that changed, and scrolling never re-renders. Without a JIT (Pi-Bolt) a frame takes about 5 µs and
  a scroll step about 15 µs at any transcript length.

### Fullscreen conversation observer

In Pi's fullscreen mode (`/settings → TUI mode → fullscreen`, Pi's default), an agent opened from FleetView, `/agents`
or the workflow inspector fills the terminal; regular mode keeps the floating viewer. Neither replaces the main session
or pauses an agent, and `Esc` returns to the previous view (while composing, the first `Esc` cancels the draft).

- Mouse-wheel scrolling. Scrolling up pauses following; reaching the bottom resumes it.
- A one-column scrollbar in Pi's style that follows Pi's `/settings → Fullscreen scrollbar`: `auto` appears while
  scrolling or hovering and hides after a second, `always` stays, `hidden` removes it and its mouse target. Drag the
  thumb, or click the track to page. The column is kept free in `auto` mode too, so the bar never re-wraps the text.
- Clickable footer controls (steer, send to background, stop with two clicks, expand tool output, close).
- While scrolled away, the divider above the footer shows `[ ↓ N new messages · Ctrl+End ]` (conversation messages,
  not streaming updates); click it or press `Ctrl+End` to jump back and follow, without losing a steering draft.
- Mouse events are consumed, so they never scroll, select or click the main view underneath. Text selection, copying
  and switching agents without leaving the observer are not implemented.
- Cost: built on the viewer's incremental transcript, so scrolling, wheel and drags reuse cached lines, a frame checks
  only what changed and draws only the visible rows, and nothing ticks while it is idle (a running bash tool's elapsed
  time redraws its block once a second, as in Pi). Without a JIT (Pi-Bolt), a frame or a scroll step costs well under a
  millisecond whatever the transcript's length.

### Resuming agents

The parent sees one short ID per new top-level conversation. A name such as `auth-audit` supplies the topic.
The plugin adds a session-wide number when it allocates the ID, before the agent enters the queue. Unnamed
agents receive a fallback word. Copy the ID returned by the tool. Never infer it from the requested name or row order.

```text
Agent({ name: "auth", subagent_type: "Explore", description: "Trace login", prompt: "Trace the login flow" })
```

If the call returns `Agent ID: auth1`, use `auth1` for follow-ups. Reading a result leaves its conversation available.

```text
get_subagent_result({ agent_id: "auth1" })
Agent({ resume: "auth1", prompt: "Which tests cover the error path?" })
```

The same ID appears in the completion notice, agent results and `list_subagents`. A saved conversation retains its
ID when reopened. Reserved IDs survive eviction, including for jobs that stopped in the queue. Reservations are
recorded in the parent session separately from child transcripts. Resume still needs a live or saved conversation.
Older saved conversations keep their previous IDs. Existing handles such as `@explore-2` and aliases still resolve.
Nested agents and workflow children keep their existing owner-scoped identifiers.

- `resume`, `get_subagent_result`, `stop_subagent` and `steer_subagent` accept an ID, handle or alias with or
  without `@`. Resume follows `backgroundByDefault` unless overridden by `run_in_background`. It ignores `subagent_type`.
  A new `description` replaces the task label. Without one, the first line of the new prompt supplies a short label.
  Wait for a queued agent to start before steering it. Resume is available after the run finishes.
- When a grouped result is still waiting for siblings, a resume delivers that result before reusing the ID.
  A shutdown saves held results for delivery when the parent session reopens.
- Nested agents run in the foreground by default. A parent that starts background children receives their unread
  results before returning its own answer. An interrupted parent stops outstanding children.
- The resumed run keeps what the agent ran with: its model, the thinking level saved in its session, its working
  directory, `isolated`, and its turn limit (`max_turns` on the resume call replaces it), with the same grace turns and
  tool timeout as a first run.
- A worktree agent resumes in its worktree: it is restored at the same path from the agent's branch, and the new work
  is committed to that branch afterwards. If the branch is gone the resume is refused and nothing runs.
- How long: a finished agent stays in memory for about ten minutes; after that it is reopened from its saved session
  file, under the same id, for as long as that file exists, and `get_subagent_result` reads its status, model and
  final result from that file (marked as read from the saved session). Sessions are saved by default (`rememberAgents`;
  turn it off and agents are resumable only for those ten minutes). The last 2000 such agents of a session stay
  addressable, and 4000 nested and workflow children, at a few hundred bytes each.
- Where: a subagent's session is saved in a folder named after the session that spawned it, beside that session's file
  (`<sessions dir>/<parent-session-id>/`). pi reads a sessions folder one level deep, so `pi --continue`, `/resume` and
  `pi --session <id>` show only your own conversations; open a subagent's session with `pi --session <path>`. An agent
  file's `session_dir` saves its sessions in that folder instead, `PI_SUBAGENT_SESSION_DIR` does so for every subagent
  (for a host whose tools read all sessions of a run from one folder), and a spawning session without a file
  (`--no-session`) leaves them in pi's own session folder. When `/fork` or `/clone` copies a session, the first resume
  of one of its agents from the copy forks that agent's session into the copy's folder, so the two parents never write
  into one file. New saved results include a checkpoint, so the copy excludes later turns from the original. Older records without a checkpoint copy the available history on first resume.
- What survives a restart, `/resume`, `/fork` or `/reload`: finished, stopped and failed agents of that session (on its
  branch, for a fork) stay resumable by the model and by `@handle`. Agents still running when the session ended are
  named once, by id, in a notice ahead of the first prompt of the next start of that session (`pi -p --session-id`,
  `/resume`). A queued task that never acquired a checkpoint is identified as unavailable for resume.
  The notice also covers crashes. `get_subagent_result` returns the interrupted run's last saved assistant text,
  or `No output.` if it saved none. Resuming keeps later saved context such as steering messages.
  Outside a headless run ([After a headless run was cut off](#after-a-headless-run-was-cut-off)) recovery never starts another run automatically. `/new` starts with none. Nested agents and workflow children are
  rebuilt too (their resume state is written to the parent session as `subagents:resume` entries, one small entry per
  settled child). Only the owning agent can continue its nested child, using just `resume` and `prompt`.
- In workflows, `agent(prompt, { resume: label })` continues a child of the same run the same way, also after its record
  was evicted. `resumeFromRunId` finds a run of the same session after a restart or `/resume` by its files, and a child
  it replays from the journal can still be continued with `agent({ resume })`: the journal records which agent
  produced each answer. Resume stops before launch if the journal is damaged or missing a known successful
  answer. Check prior work before [starting the workflow again](docs/workflows.md).

### Switching sessions

Background agents keep running when you switch sessions with `/new`, `/resume`, `/fork` or `/reload`, as long as the
session that started them is saved (it has a session file).

- An agent belongs to the session that started it. While another session is open it does not show in that session's
  widget, FleetView, `/agents` lists or `@` suggestions, and `get_subagent_result`, `steer_subagent`, `stop_subagent` and
  `resume` there do not find it. It still counts toward the background concurrency limit.
- If it finishes while another session is open, its result is written into its own session (a `subagents:record`
  entry marked `pending`) and nothing is sent to the open session. When you return to its session the result arrives as
  the usual completion notification, and the main agent takes a turn on it. The same happens after a restart if the
  result was recorded but not yet delivered.
- Its nested agents keep running with it. Foreground agents (Pi interrupts their tool call; send one to the background
  with `ctrl+b` first to keep it), workflows, `@mention` prompts in flight and agents of a session kept only in memory
  stop at a switch, as before, and are recorded as stopped.
- Quitting (`/quit`, Ctrl+D, SIGTERM, SIGHUP) stops every agent and saves worktrees, as before. If Pi exits while a
  switch is still in progress, the agents are recorded as stopped; their worktrees are recovered at the next start.
- After updating this package, the first `/reload` (or switch) loads the new version, which cannot take over the old
  version's running agents: they are stopped and recorded as stopped and resumable.

### Model and thinking level

A subagent runs on the parent's current model at the parent's current thinking level, on every spawn path: the `Agent`
tool, nested delegation, workflow `agent()`, `@mentions`, scheduled jobs and cross-extension RPC. For a nested agent the
parent is the agent that spawned it.

- An agent file's own `model:` or `thinking:` is your configuration and always applies. `model:` takes an exact
  `provider/id`, or a short name such as `haiku`. A registered model ID can resolve through another available
  provider of the same model. Explicit vendor namespaces and different dated snapshots stay distinct. An agent file may append a thinking level such as `:high` to a model. A variant such as `-flash` is a different model. Among a short name's closest matches, the parent's provider wins when
  it serves one, and matches from one provider resolve to the tightest. A name whose matches span several other
  providers, or that matches nothing, is not guessed at: the agent runs on the parent's model and its result starts
  with a note naming the model asked for, why it was not used (with up to five candidates for an ambiguous name), and
  the model used instead. Workflows show the note as a warning. Spawns that pass no model of their own (`@mentions`, RPC, scheduled
  jobs) match the agent file's `model:` by exact `provider/id` only, and note a fallback the same way.
- A model passed per call (with `allowModelOverride`) resolves the same way; one that is ambiguous across providers or
  unknown is refused with the candidates.
- Per-call choices are ignored by default: the `Agent` tool and the nested tool do not offer `model` or `thinking`,
  workflow `agent({ model, effort })` is ignored, and so are a scheduled job's and an RPC spawn's model and thinking
  level. This keeps the main model from picking cheaper models or lower effort on its own.
- A resumed agent keeps the model and thinking level it ran with. Each run records the model and level it actually ran
  with; the foreground result, `get_subagent_result` and the notification show them.
- `allowModelOverride: true` (project or global `subagents.json`, or `/agents → Settings → Model override`) restores the
  per-call overrides and the tool parameters. The resolution changes at once; the tool parameters at the next session.

### Custom agents

Put custom definitions in `.pi/agents/<name>.md` or the global Pi agents directory. Agents inherit the current parent's
model and thinking level unless their definition sets one (see [Model and thinking level](#model-and-thinking-level)).

The manual wizard’s read-only preset gives new agents `read`, `grep`, `find` and `ls` and disables extensions. Existing agent files keep their configured tools.

`isolated: true` (on a call or in an agent file) removes extension and MCP tools, skills, `ext:` selectors and nested
delegation. It is not a sandbox: the agent still inherits Pi's environment variables (including provider keys its
`bash` can read), the parent's model registry and auth, global and trusted project settings (shell, command prefix,
retry, compaction), and, for append-mode agents such as `general-purpose`, the parent's system prompt. That prompt
drops the lines of tools the agent does not have (each such tool's `- name: …` line and its own guidelines, matched
exactly): the orchestration tools, built-ins it was not given, denied tools and tools of extensions it does not load.

The agent file wins over the caller for `isolated:` and `isolation:`; a call's value applies only when the file leaves
the field unset. This holds on every spawn path: the `Agent` tool, `@handle` mentions (direct mode and the fallback
when a mention clone fails), cross-extension RPC and the manager registry. So
`isolation: off` in a file refuses a caller's `isolation: "worktree"`, and an `isolation: worktree` file gets its
worktree even when the caller asked for none; outside a git repository such an agent fails to start instead of running
in the main checkout. Two exceptions: in a workflow, only the script's `agent()` option decides `isolation` (as in Claude
Code; `isolated:` from the file still applies), and an agent reopened from its session file continues where it ran
(its `isolated:` is read from the file again).

`tools:` selects built-ins. Tools registered by extensions stay available unless the file sets
`extensions: false` (or names the extensions to load), or lists `ext:` selectors in `tools:`, which turns extension
tools into an allowlist. `mcp__` entries in `tools:` limit MCP tools: with `tools: read, mcp__gh__get_issue` the agent
gets that one MCP tool, whichever extension serves it. `mcp__gh` means every tool of the server and `*` matches any
text (`mcp__*__search`). The `codemode` and `tool_search` bridges that reach MCP tools stay available. The built-in `Explore` and `Plan` agents get `read`, `grep`, `find` and `ls` and no extension
tools, so they cannot write files or run commands; a file named `Explore.md` or `Plan.md` replaces them if you want
them to have more.

`tools:` and `disallowed_tools:` (or Claude Code's `disallowedTools:`) take Claude Code's tool names: built-in names
match in any case (`Read`, `LS`), `Glob` is `find` and `MultiEdit` is `edit`. A denied name also denies the built-in it
maps to. When two files in one folder declare the same `name:`, the file whose name sorts last wins.

Pi's built-in codemode and tool search (`builtin:codemode`, `builtin:tool-search`) load in subagents as in the main
session: on with `extensions: true`, kept or dropped by `extensions:` and `exclude_extensions:` like any other
extension (address them by the full `builtin:` name), and off for everyone with `-builtin:<name>` in Pi's `extensions`
setting or `--no-extensions`. Pi's built-in MCP (`builtin:mcp`) is the exception: subagents do not load it, so no
child starts its own set of `mcp.json` servers, unless the agent file names it, e.g. `extensions: ["*", builtin:mcp]`
(`--no-mcp` still keeps it out). MCP tools are reached through codemode or `tool_search`, so an `ext:` allowlist must
name that bridge too: `tools: "read, ext:builtin:codemode, ext:builtin:mcp/mcp__srv__search"`. An `mcp__` entry keeps
the bridges by itself.

Tools turned off for the session are off in subagents: tools named by `--exclude-tools` or `--tools -name`, built-ins
left out of `--tools`, default tools (`read`, `bash`, `edit`, `write`) dropped by Pi's `defaultTools` setting, and tools
an extension deactivates at `session_start`. An agent file with a `tools:` line overrides `--tools -name` and the
setting. A parent whose `--tools` leaves out every built-in, or that only deactivated them, still gives its agents
theirs. When the parent's shell is `powershell`, agents with `bash` get `powershell` too.

Children with extensions disabled also skip parent extension hooks. Registering a `tool_call` listener in the
parent does not grant an extension access to Explore, Plan or isolated sessions.

A subagent activates only the tools Pi itself would declare to the model: `direct` and `model-only` tools, minus those
registered with `defaultActive: false` unless the agent names them (`ext:foo/bar`). `codemode` and `deferred` tools
(Pi's MCP tools) stay undeclared until codemode or `tool_search` reaches them. Calls a tool makes through
`ctx.executeTool()`, such as a codemode script calling another tool, go through the same scope check as the model's
own calls; out-of-scope tools are blocked but can still appear in codemode's `searchTools()` and `tool_search` results.

### Project trust

By default (`projectTrust: "pi"`) subagents and this extension follow Pi's project trust decision:

- In a folder Pi does not trust, subagents load none of the project's `.pi/extensions`, `.pi/settings.json` (for
  example `shellCommandPrefix`), skills or prompts, exactly like the parent.
- This extension uses the project's own files only in a project you trusted: agent files in `.pi/agents` and
  `.agents/agents` (and the paths their `extensions:` name), `.pi/subagents.json`, `.pi/agent-tool-description.md`, and
  saved workflows in `.pi/workflows` and `.agents/workflows` looked up by name (`SubagentWorkflow({ name })`, or
  `workflow(name)` inside a script). The gate covers that name lookup only: a script given as `scriptPath` (also a
  path into `.pi/workflows`), an inline `script`, and `--subagents-workflow-file=<path>` run whatever the folder's
  trust, since the caller names the code to run. "You trusted" means you trusted the folder at Pi's prompt,
  `/trust` recorded it, `defaultProjectTrust` is `"always"`, or Pi runs with `--approve`. Pi trusts a folder without
  asking when it holds nothing Pi gates, and these folders are not gated, so a cloned repo that ships only `.pi/agents`
  does not get its agents used until you run `/trust`. Otherwise a project agent named `general-purpose` would replace
  the built-in agent without any prompt.
- `memory: project` and `memory: local` (the agent's directory under `.pi/agent-memory` or `.pi/agent-memory-local`)
  are used under the same rule as the project's agent files. In a project you have not trusted, an agent with one of
  them runs without memory; `memory: user` is unaffected.
- With `scopeModels` on, subagent models are checked against `enabledModels` from Pi's global `settings.json`, or from
  the project's `.pi/settings.json` when Pi trusts the project (the project's list replaces the global one). The list
  is matched against the models available at each spawn, so a provider logged into mid-session counts at once.
- When it leaves a project's agents out, the extension says so once at session start, naming them, and an `Agent` call
  for one of them says why it fell back (or was refused). To use them, run `/trust` in Pi, then restart Pi (or start it
  with `--approve` for one run).
- A project agent file named `general-purpose`, `Explore` or `Plan` replaces the built-in agent. A warning names the
  file, and the `Agent` tool's type list marks the type as defined by the project.
- The extension starts before Pi asks about trust. A folder you trust at the prompt gets its project agents and settings
  for that session, but the `Agent` tool's description, built at startup, lists them from the next session on.

To trust every project instead, set `"projectTrust": "full"` in the global
`~/.pi/agent/subagents.json`: a child session then loads the project's `.pi/extensions` and `.pi/settings.json`, and the
extension uses the project's agents, skills, workflows and `subagents.json`, whatever Pi decided. A project's own
`subagents.json` cannot set `projectTrust`.

## Choosing a tool

Use direct tools for a known lookup. The built-in `Explore` handles read-only searches, cross-file investigations, code reviews and design checks. It can inspect tests and report coverage gaps. Use `general-purpose` to run tests or implement changes and `Plan` to design an approach. Check the available tools if an agent file overrides a built-in. Independent `Agent` calls can run in parallel. `SubagentWorkflow` supports repeatable stages and dynamic task lists when the user requests a workflow or multi-agent orchestration.

Keep the returned ID. After compaction, use `list_subagents` to recover it by task. Steer running work with
`steer_subagent`. Prefer `Agent({ resume, prompt })` for a follow-up that benefits from the same context. Start fresh for an independent assessment or a role with different tools.

## Tool reference

Parameter tables for the tools in [Tools](#tools). Parameters marked *conditional* are in the schema only when the
named setting allows them; the schema is built at session start, so a change to that setting applies from the next
session.

### `Agent`

Top-level follow-ups accept just `Agent({ resume, prompt })`. Nested calls still require `description` and `subagent_type` on resume.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | yes | The task for the agent. |
| `description` | string | New agents | Short summary shown in the UI. Omit on resume to derive a label from the new prompt. |
| `subagent_type` | string | New agents | Built-in or custom agent type. An unknown, disabled or case-ambiguous type falls back to `fallbackSubagent`. |
| `name` | string | no | Memorable handle (`auth-audit`), addressable as `@name` and by `steer_subagent` / `get_subagent_result`. The type-derived handle (`explore`, `explore-2`) still works. |
| `max_turns` | number | no | Turn limit (at least 1). Omitted: `defaultMaxTurns`, unlimited by default. |
| `run_in_background` | boolean | no | Defaults to `true` (`backgroundByDefault`); `false` blocks and returns the result inline. |
| `resume` | string | no | Id or handle of an earlier agent to continue (see [Resuming agents](#resuming-agents)). |
| `isolated` | boolean | no | No extension or MCP tools, skills or nested agents. Not a sandbox. |
| `inherit_context` | boolean | no | Share the active summary and retained user and assistant text, excluding tool output. Default `false`. |
| `model` | string | conditional (`allowModelOverride`) | `provider/modelId` or a short name such as `haiku`. |
| `thinking` | string | conditional (`allowModelOverride`) | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. |
| `isolation` | `"off"` \| `"worktree"` | conditional (`worktreeIsolation`) | `worktree` runs the agent in a temporary git worktree; `off` (the default) does not. |
| `schedule` | string | conditional (`schedulingEnabled`) | Run later instead of now: 6-field cron (`0 0 9 * * 1`), interval (`5m`, at least `1m`) or one-shot (`+10m` or ISO time). Forces background; not with `inherit_context` or `resume`. Returns a job id. |

### `get_subagent_result`

For live and saved agents, the tool returns the internal ID in `details.agentId` and the run state in
`details.status`. Hosts can use these fields even when reading the result consumes a pending notification.
The model still sees the short ID. Older saved records without a status report `unknown`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `agent_id` | string | yes | Agent id or handle. |
| `wait` | boolean | no | Wait for completion. A held headless lead with other agents running receives the result by notification. Default `false`. |
| `verbose` | boolean | no | Include the agent's full conversation. Default `false`. |

### `steer_subagent`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `agent_id` | string | yes | Id or handle of a running agent. |
| `message` | string | yes | Message injected into the agent's conversation after its current tool call. |
| `workflow_id` | string | no | For a workflow child, provide the workflow task ID and use the child's label, ID or `#N` as `agent_id`. |

### `stop_subagent`

Use `agent_id` to stop a running or queued agent. The result identifies a parent-requested stop. A queued first launch has no session to resume. For a workflow or its child use `workflow_stop` with `task_id` and optionally `agent`.

### `list_subagents`

```text
id | type | status | task
parser2 | general-purpose | running | Fix parser
query3 | Explore | error (notice pending) | Trace database failures
auth1 | Explore | completed | Trace login
tests4 | general-purpose | stopped by parent (no resume) | Run tests
Workflow wf_35f61e47891f | running | audit
```

Each agent row has four fields. Supplied task descriptions keep their full length on one line. A resume without a description uses a short preview of the new prompt. A vertical bar inside a field
becomes `｜`. The optional `notice pending` marker concerns delivery only. Listing never reads a result.
Wait for queued or stopping work. A settled run can normally resume unless marked `no resume`. A saved
conversation is checked for a readable header and an available agent type. For removed worktrees, the tool
checks the branch or base commit without checking it out. Resuming still revalidates the environment.

The list puts active jobs and pending results first. When there are more results, repeat with the displayed
`offset` and the same filter. A status filter also applies to active and pending rows.
Workflow lines show the run ID, state and name when available. `running` includes paused workflows and
`undelivered` includes pending workflow results. Delivered workflows and individual children stay out of the list.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string | no | `all` (default), `running` (running, queued or stopping), `finished`, `failed` (stopped, aborted or errored) or `undelivered` (finished, notification not yet delivered). |
| `limit` | number | no | How many finished, stopped or failed agents to show, most recent first. Default `30`, at most `500`. Matching active agents and pending results are always shown. |
| `offset` | number | no | Skip this many ordinary finished rows. Matching active and pending rows remain visible. |

### `SubagentWorkflow`

Registered only while `workflowsEnabled` is on. The model gets the script API and a runnable example. If the installed package includes [`docs/workflows.md`](docs/workflows.md), the tool points to that guide for recipes and troubleshooting.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `script` | string | no | Inline source (at most 512 KiB). Must begin with `export const meta = { name, description }`. |
| `scriptPath` | string | no | A script file, absolute or relative to the project. Wins over `script` and `name`. |
| `name` | string | no | A saved workflow, `<name>.js` in `.pi/workflows/`, `.agents/workflows/` or `<agent dir>/workflows/`. Lowest precedence. |
| `args` | any | no | The script's `args` global: any JSON value. An object or array sent as JSON text is parsed. |
| `resumeFromRunId` | string | no | Replay an earlier run of this session (`wf_…`): unchanged `agent()` calls that succeeded return their recorded results. Changed and failed ones run again, and so do calls that followed a changed or removed one or waited for a failed one. |
| `title` / `description` | string | no | Accepted and ignored; a workflow is named by its `meta` block. |

At least one of `script`, `scriptPath` or `name` is required.

## CLI flags

| Flag | Meaning |
|---|---|
| `--subagents-workflow-file=<path>` | Runs a workflow script at startup, also under `pi -p`. Use the `=` form: the space form takes the next argument as the path. Refused with a warning when workflows are off. |

## Configuration

Settings are read from the global `~/.pi/agent/subagents.json` and the project's `.pi/subagents.json` (the project file
wins, and is read only in a trusted project; see [Project trust](#project-trust)). `/agents → Settings` writes the
changed keys to the trusted project's file, creating it as needed. In untrusted projects changes last for the
current session only. The menu shows the destination before editing. Global defaults are unchanged.

| Setting | Default | Meaning |
|---|---|---|
| Background concurrency (`/agents → Settings`, `maxConcurrent`) | `10` | How many background agents run at once. |
| Max foreground concurrency (`/agents → Settings`, `maxConcurrentForeground`) | `0` | How many foreground (blocking) agents run at once (`0` = unlimited). Nested children are not counted. |
| Default max turns (`/agents → Settings`, `defaultMaxTurns`) | unlimited | Turn limit for agents that set none (`0` = unlimited). |
| Grace turns (`/agents → Settings`, `graceTurns`) | `5` | Turns an agent gets after the wrap-up steer at its turn limit. |
| Tool timeout (`/agents → Settings`, `toolTimeoutSeconds`) | `1200` | Seconds one subagent tool call may run (`0` = no limit). A `bash` call that sets no `timeout` gets this one and is killed at it, and the agent sees the timeout; a timeout the call sets is kept, longer or not. The watchdog stops any call still running a minute past its own limit (its `bash` timeout, a codemode script's deadline, else this) and tells the agent to continue another way (up to 3 times per run). The main agent's `bash` calls get the same timeout when they set none. |
| Nested depth (`/agents → Settings`, `maxSubagentDepth`) | `2` | Ceiling on nested delegation: the main session is 0, its subagents 1. `0` or `1` turns nesting off. |
| Join mode (`/agents → Settings`, `defaultJoinMode`) | `smart` | See [Background completions](#background-completions). |
| Background by default (`/agents → Settings`, `backgroundByDefault`) | `true` | Whether an `Agent` call that does not set `run_in_background` runs detached. Nested spawns always default to foreground. |
| Scheduling (`/agents → Settings`, `schedulingEnabled`) | `true` | The `Agent` tool's `schedule` parameter and `/agents → Scheduled jobs`. |
| Workflows (`/agents → Settings`, `workflowsEnabled`) | auto | The `SubagentWorkflow` tool. Unset means on unless another extension already offers a workflow tool; `true` or `false` pins it. |
| Scope models (`/agents → Settings`, `scopeModels`) | `false` | See [Model scope](#model-scope). |
| Model override (`/agents → Settings`, `allowModelOverride`) | `false` | Whether a spawn's own `model` / `thinking` (Agent tool, nested tool, workflow `agent()`, scheduled jobs, RPC) may choose the subagent's model and thinking level. Off: subagents run on the parent's current model and level unless their agent file sets one, and the tools do not offer the parameters. |
| Strict agent files (`/agents → Settings`, `strictAgentFiles`) | `false` | Fail startup on an unreadable or unparseable agent file instead of skipping it with a warning. |
| Disable defaults (`/agents → Settings`, `disableDefaultAgents`) | `false` | Leave out the built-in `general-purpose`, `Explore` and `Plan` agents. Custom agents are unaffected. |
| Fallback agent (`/agents → Settings`, `fallbackSubagent`) | `general-purpose` | Agent used when `subagent_type` is unknown, disabled or ambiguous. `"none"` (or `false`) refuses the call instead. |
| Output transcript (`/agents → Settings`, `outputTranscript`) | `true` | Write each subagent's `.output` JSONL transcript. An agent file's `output_transcript:` overrides it. |
| Worktree isolation (`/agents → Settings`, `worktreeIsolation`) | `true` | Whether `isolation: "worktree"` may create a worktree. Off: a requested worktree is dropped without a note, and the `isolation` parameter leaves the tool schemas. |
| Report usage to session (`/agents → Settings`, `reportUsage`) | `false` | Add subagent tokens and cost to the parent session's own totals (footer, `/cost`). |
| Show cost (`/agents → Settings`, `showCost`) | `false` | Show an estimated cost beside subagent token counts. |
| Show model (`/agents → Settings`, `showModel`) | `false` | Name the model and thinking level on the widget's running rows. |
| Fleet view (`/agents → Settings`, `fleetView`) | `true` | The main-plus-subagents list below the editor. |
| Agent mentions (`/agents → Settings`, `agentMentions`) | `model` | How `@handle message` at the prompt starts an agent that is not running: `model` (the main model spawns it), `direct` (started from your text) or `off`. Messaging and resuming are direct in both `model` and `direct`. |
| Remember agents (`/agents → Settings`, `rememberAgents`) | `true` | Persist subagent sessions so agents stay resumable after their record is released. An agent file's `persist_session:` overrides it. |
| Widget (`/agents → Settings`, `widgetMode`) | `background` | Above-editor widget: `all`, `background` (hides foreground agents) or `off`. |
| Tool description (`/agents → Settings`, `toolDescriptionMode`) | `full` | `Agent` tool description: `full`, `compact`, or `custom` (`.pi/agent-tool-description.md`, falling back to `<agent dir>/agent-tool-description.md`). Applies from the next session. |
| `projectTrust` (global `subagents.json` only) | `pi` | See [Project trust](#project-trust). |
| `backgroundKey` (`subagents.json`) | `ctrl+b` | Key that sends running foreground `Agent` calls to the background (see [Sending a foreground agent to the background](#sending-a-foreground-agent-to-the-background)); `"off"` disables it. |
| `watchdogExemptTools` (`subagents.json`) | `["second_opinion_agent"]` | Tools the subagent tool watchdog never stops, because they keep their own deadline. A list here replaces the default. |
| `notificationResultMaxChars` (`subagents.json`) | `0` | Characters of an agent's answer its completion notification carries; a longer one is cut, with a note naming `get_subagent_result` for the rest. `0` sets no limit per answer; the shared budget per delivery still applies. For an orchestrator with hundreds of agents that write their results to files. |
| `codemodeTimeoutSeconds` (`subagents.json`) | `1800` | Deadline in seconds for a Pi `codemode` script whose first line sets no `timeout_ms` (`0` = none), in the main agent and in subagents; a deadline the script sets is kept. Every call a script makes is logged raw to `$PI_CODEMODE_AUDIT_DIR/<session>/<call id>.log` (default `<agent dir>/opensec/codemode/`, capped at `PI_CODEMODE_AUDIT_MAX_BYTES`, default 16 MiB), and the script's result names the file. |

### Model scope

Off by default; turn it on with `/agents → Settings → Scope models` (`scopeModels`). When on, each spawn's resolved
model is checked against Pi's `enabledModels` (set with Pi's `/scoped-models`), read from the project's
`.pi/settings.json` when it sets the field, else from the global `settings.json`.

| Model source | Out of scope |
|---|---|
| A caller's `model` (the `Agent` tool, the nested tool, workflow `agent()`, `subagents:rpc:spawn`; only with `allowModelOverride`) | Refused with an error listing the allowed models. |
| The agent file's `model:` | Runs, with a warning (none for a nested spawn, which has no UI). |
| Inherited from the parent | Runs, with a warning (none for a nested spawn). |

Only exact `provider/modelId` entries count; globs, bare model ids and `:thinking` suffixes are ignored. An empty or
missing `enabledModels`, or one with no usable entry, turns the check off.

## Notes

- Schedules: interval schedules must be at least `1m` (stored shorter intervals are raised to one minute); intervals and
  relative delays are capped at `3650d`. A cron schedule may fire at most once a minute, so its seconds field takes one
  value (`0 */5 * * * *`, not `*/5 * * * * *`), and one that never matches a date (`0 0 0 30 2 *`) is refused. An
  interval job keeps its cadence when pi restarts or the session is reloaded or resumed: its next run is one interval
  after its last launch (or its creation). A job still active across reload skips overlapping launches. If that time passed while pi was closed, the job runs once when the session
  starts, not once per missed interval. Cron jobs do not catch up missed runs.
- Worktree isolation is optional and commits an isolated agent's changes to its branch on completion. The worktree is
  removed afterwards unless that would delete work a branch cannot carry: files git ignores that the agent created
  (dependency, cache and build directories such as `node_modules`, `dist`, `build` and `coverage` do not count), or git
  repositories it created or changed inside the worktree. Then the worktree is kept and the result names its path and
  the reason; remove it with `git worktree remove --force <path>` when you are done. Stash entries made while the
  agent ran are reported too, since they are not on the branch.
- A running agent's worktree is locked (`git worktree lock`) with its process id. When pi starts in a repository, a
  worktree whose process is gone (pi was killed or crashed) has its uncommitted work committed to
  `pi-agent-<id>` (with a suffix if taken). Git metadata records the recovered checkout and commit so that
  resume can verify the branch tip. A clean finish always resumes at its base. If Git cannot verify whether
  a new symlink replaces an ignored directory, cleanup leaves the checkout on disk for inspection.
  Worktrees of agents running in another pi are left alone, and unlocked agent worktrees that still hold changes or
  ignored files are only reported. At the same start, `pi-agent-*` branches already merged into `HEAD` whose last
  commit is more than 7 days old are deleted (`git branch -d`); resuming such an agent afterwards is refused.
- A workflow `gate` on an isolated agent runs after the agent's changes are committed; whatever the gate changes
  (snapshots, coverage, build output) is discarded and never reaches the branch.
- Names with spaces or punctuation outside the filename alphabet get distinct hashed memory directories. Existing simple names keep their paths.
- A worktree agent's `memory: project` and `memory: local` directories are in the real project, not the copy, so
  they outlast the worktree.
- `memory: project` and `memory: local` refuse a symlinked `.pi`, `agent-memory`, `agent-memory-local` or agent
  directory, so a repository cannot point an agent's memory outside the project; the agent fails to start instead.
- Review `/agents → Settings` before enabling delegation or isolation for write-capable agents.
- Text a model, an agent or a workflow script supplies (agent descriptions, workflow names, errors, result text) has
  its escape and control sequences removed before it is drawn in the agent widget, FleetView, the `Agent` and
  `SubagentWorkflow` tool rows, completion notifications and `@` suggestions. In one-row fields, line breaks and tabs
  show as spaces.

## Events

Emitted on `pi.events`. The agent events cover top-level agents of the open session only: nested agents and workflow
children emit none, and neither do agents of another session (see [Switching sessions](#switching-sessions)).

| Event | When | Payload |
|---|---|---|
| `subagents:ready` | The RPC handlers are registered, at the first `session_start` of an activation. | `{}` |
| `subagents:created` | A background `Agent` spawn, a detached resume, or a foreground call sent to the background. Not for spawns that bypass the `Agent` tool: RPC, the manager registry, scheduled jobs and `direct` mentions. | `{ id, shortId?, type, description, isBackground: true }` |
| `subagents:started` | An agent starts running, also after waiting in the queue. | `{ id, shortId?, type, description }` |
| `subagents:completed` | An agent finishes with status `completed` or `steered`. | `{ id, shortId?, type, description, startedAt, result, error, status, toolUses, durationMs, tokens?, usage? }` |
| `subagents:failed` | An agent ends as `error`, `stopped` or `aborted`. Recovery marks interrupted runs as stopped. Saved text may be partial. | Same as `subagents:completed` plus optional `stopCause` and `recovered`. A queued run may lack `startedAt` and `result`. |
| `subagents:notice-queued` | A headless steer entered Pi's queue. A waiting extension can yield to it. | `{ sessionId }` |
| `subagents:compacted` | An agent's session compacts. | `{ id, type, description, reason, tokensBefore, compactionCount }` |
| `subagents:steered` | A top-level steer is accepted from the tool, an `@handle` message or the agent viewer. | `{ id, message }` |
| `subagents:settings_loaded` | Settings are read and applied at startup. | `{ settings }` |
| `subagents:settings_changed` | A change in `/agents → Settings`, whether or not it was saved. | `{ settings, persisted }` |
| `subagents:scheduler_ready` | The scheduler binds to a session. | `{ sessionId, jobCount }` |
| `subagents:scheduled` | A scheduled job is added, removed, updated, fired or skipped, or fails. | `{ type: "added" \| "updated", job }`, `{ type: "removed", jobId }`, `{ type: "fired", jobId, agentId, name }`, `{ type: "skipped", jobId, agentId, reason }` or `{ type: "error", jobId, error }` |

`tokens` (`{ input, output, total }`, without cache reads) and `usage` (Pi's `Usage`, with cost) are left out when the
agent spent nothing. Each settled top-level agent is also written to the session as a `subagents:record` entry; that is
session history, not an event.

## Cross-extension RPC

Another extension can drive subagents over `pi.events` without importing this package. Each channel takes a payload
with a `requestId` and answers on `<channel>:reply:<requestId>` with `{ success: true, data? }` or
`{ success: false, error }`. The handlers are registered at the first `session_start` and announced with
`subagents:ready`. Source: `src/cross-extension-rpc.ts`.

| Channel | Payload | Reply `data` |
|---|---|---|
| `subagents:rpc:ping` | `{ requestId }` | `{ version: 2 }` |
| `subagents:rpc:spawn` | `{ requestId, type, prompt, options? }` | `{ id }`, once the agent has started |
| `subagents:rpc:stop` | `{ requestId, agentId }` | `{ settled }` after waiting up to five seconds |
| `subagents:rpc:consume` | `{ requestId, agentId }` (id or handle) | none; marks the result read, so a completion notification not yet sent is dropped |

An RPC spawn always runs detached. Its `model` and `thinkingLevel` options are dropped unless `allowModelOverride` is
on. `stop` refuses nested and workflow agents. The full option list, every error string, the completion-notification
race and the `Symbol.for("pi-subagents:manager")` registry are in [`docs/rpc.md`](docs/rpc.md).

## Architecture

| Path | Role |
|---|---|
| `src/index.ts` | Extension entry: registers the tools, `/agents`, the CLI flag, the event and RPC wiring, mentions and notifications. |
| `src/agent-manager.ts` | Agent records, the background and foreground pools, queueing, resume, worktree setup. |
| `src/agent-runner.ts` | Builds a subagent's Pi session and runs it: tools, extensions, turn limits, the tool watchdog. |
| `src/agent-types.ts`, `src/default-agents.ts`, `src/custom-agents.ts` | The agent type registry: built-in agents plus agent files from `.pi/agents`, `.agents/agents` and the global agent dir. |
| `src/agent-file-toggle.ts`, `src/agent-color.ts` | `/agents` file editing; agent name badges. |
| `src/nested-tools.ts` | The delegation tools a subagent gets for its own children. |
| `src/invocation-config.ts`, `src/tool-args.ts` | How a call's parameters and an agent file combine; repair of malformed tool arguments. |
| `src/model-resolver.ts`, `src/model-scope.ts`, `src/enabled-models.ts` | Model name resolution and the `scopeModels` check. |
| `src/settings.ts` | `subagents.json` loading, validation and saving. |
| `src/project-trust.ts` | Pi's project trust decision as this extension applies it. |
| `src/cross-extension-rpc.ts` | The `subagents:rpc:*` handlers. |
| `src/completion-outbox.ts`, `src/group-join.ts`, `src/headless-hold.ts` | When completion notifications reach the parent; `group` join mode; holding a `pi -p` run open. |
| `src/session-handoff.ts`, `src/session-file.ts`, `src/process-identity.ts` | Agents that outlive a session switch; reopening saved sessions; detecting a crashed Pi. |
| `src/list-subagents.ts`, `src/status-note.ts`, `src/structured-output.ts`, `src/xml.ts` | `list_subagents` output; result status notes; the `StructuredOutput` tool; notification escaping. |
| `src/agent-references.ts`, `src/mention.ts`, `src/mention-clone.ts` | Short IDs, `@handle` parsing and the `model` mention mode. |
| `src/schedule.ts`, `src/schedule-store.ts` | Scheduled agents. |
| `src/worktree.ts`, `src/exec-tree.ts` | Git worktree isolation; process-tree-bounded commands. |
| `src/memory.ts`, `src/skill-loader.ts`, `src/prompts.ts`, `src/context.ts`, `src/env.ts` | Agent memory, skill preloading, system prompt, inherited context, environment details. |
| `src/orchestration.ts`, `src/codemode-guard.ts` | Watchdog exemptions and inherited prompt lines; `codemode` deadline and audit log. |
| `src/output-file.ts`, `src/usage.ts` | `.output` transcripts; token and cost accounting. |
| `src/abortable.ts`, `src/long-timer.ts`, `src/discovery-cache.ts`, `src/child-context.ts`, `src/types.ts` | Shared helpers and types. |
| `src/workflow/` | `SubagentWorkflow`: worker runtime (`runtime.ts`, `worker-source.ts`), manager binding (`host.ts`), resume journal, saved workflows, progress model, tool description. |
| `src/ui/` | Widget, FleetView, conversation viewer, `/agents` menus, workflow card and inspector, `@` autocomplete, terminal text sanitizing. |

## Security

Workflow scripts run in a vm that is a determinism and accident boundary, not a defence against a deliberately hostile
script; see [`docs/workflows.md`](docs/workflows.md).

## License

Copyright 2026 OpenSec. Licensed under the [Apache License 2.0](LICENSE).
See [NOTICE](NOTICE) for the upstream MIT attribution and third-party notices.

Based on `@tintinweb/pi-subagents` by tintinweb.
