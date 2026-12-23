Delegate a task to an agent in a separate conversation.
{{typeList}}

Custom roles come from .pi/agents/ or {{agentDir}}/agents/. A project role can override a built-in.

## Usage notes
- Start with subagent_type, description and prompt. For parallel work, issue independent Agent calls in the same message.
- Agents run in the background by default. Set run_in_background: false when the next step needs the result inline.
- Use resume with an agent ID or its @handle and a new prompt to continue the same conversation. For stopped or failed agents, use list_subagents to check whether a session is available to resume.
- Prefer resume when prior context helps. Start fresh for independent judgment or different capabilities. Use steer_subagent for a running agent.
{{modelGuideline}}- Use inherit_context to share the parent conversation.{{isolationGuideline}}{{scheduleGuideline}}

## Writing the prompt
Give a new agent a self-contained goal, relevant context and constraints. For a known fix, state the intended behavior and how to verify it. Leave implementation choices to the agent. On resume, a follow-up prompt is enough. An optional description updates the task label.
