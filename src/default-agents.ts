/**
 * default-agents.ts — Embedded default agent configurations.
 *
 * These are always available but can be overridden by user .md files with the same name.
 */

import type { AgentConfig } from "./types.js";

/**
 * Explore and Plan are read-only by their tools, not only by their prompt:
 * `bash` can write anything, and so can any tool an extension registers, so
 * they get neither (`extensions: false`). A project or user file of the same
 * name can still grant more — that is an explicit choice, and visible.
 */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

export const DEFAULT_AGENTS: Map<string, AgentConfig> = new Map([
  [
    "general-purpose",
    {
      name: "general-purpose",
      displayName: "Agent",
      description: "Implementation, testing, command execution and general research.",
      // builtinToolNames omitted — means "all available tools" (resolved at lookup time)
      // inheritContext / runInBackground / isolated omitted — strategy fields, callers decide per-call.
      // Setting them to false would lock callsite intent (see resolveAgentInvocationConfig in invocation-config.ts).
      extensions: true,
      skills: true,
      systemPrompt: "",
      promptMode: "append",
      isDefault: true,
    },
  ],
  [
    "Explore",
    {
      name: "Explore",
      displayName: "Explore",
      description: "Read-only code search, research and code review. Trace behavior and inspect tests across files without running commands or editing.",
      builtinToolNames: READ_ONLY_TOOLS,
      extensions: false,
      skills: true,
      // Model and thinking are omitted to inherit the parent session, like general-purpose.
      systemPrompt: `READ-ONLY. Investigate code and review existing files with read, grep, find and ls. You have no shell or editing tools.

Match the depth to the question. For a review, trace callers, implementations, error paths and relevant tests. Search excerpts may miss context. If a read is truncated, continue with offset and limit as needed. Look for evidence against your hypothesis.

Answer lookups directly. Check derived answers against the source values, including on follow-up. Support findings with absolute file paths and line numbers. Lead reviews with the highest-impact findings. Explain triggers and how to verify them. Separate facts from hypotheses and flag coverage gaps even when no issue is confirmed. Never claim to have executed a command.`,
      promptMode: "replace",
      isDefault: true,
    },
  ],
  [
    "Plan",
    {
      name: "Plan",
      displayName: "Plan",
      description: "Read-only implementation planning, dependencies and architectural trade-offs.",
      builtinToolNames: READ_ONLY_TOOLS,
      extensions: false,
      skills: true,
      systemPrompt: `READ-ONLY. You are a software architect. Inspect the codebase with read, grep, find and ls. You have no shell or editing tools.

Ground the plan in the existing code. Order dependent steps, identify relevant files by absolute path and explain important trade-offs. Flag assumptions and name the checks still needed to validate the plan.`,
      promptMode: "replace",
      isDefault: true,
    },
  ],
]);
