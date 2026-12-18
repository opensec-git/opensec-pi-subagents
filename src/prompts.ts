/**
 * prompts.ts — System prompt builder for agents.
 */

import { createHash } from "node:crypto";
import type { AgentConfig, EnvInfo } from "./types.js";

/** Extra sections to inject into the system prompt (memory, skills, etc.). */
export interface PromptExtras {
  /** Persistent memory content to inject (first 200 lines of MEMORY.md + instructions). */
  memoryBlock?: string;
  /** Preloaded skill contents to inject. */
  skillBlocks?: { name: string; content: string }[];
  /**
   * Parent directory the worktree copy was created from. Set only for
   * `isolation: "worktree"` spawns — triggers the block that tells the agent
   * to stay in the copy.
   */
  worktreeBase?: string;
  /**
   * Set only for a workflow's own children, and only when they have no
   * `StructuredOutput` tool to answer through.
   *
   * A workflow child's final text is not read by a human — it is the value
   * `agent()` resolves to, and the script interpolates it straight into the
   * next stage's prompt. Without this, children answer the way every other
   * subagent does (a report addressed to a reader), and the padding becomes
   * input tokens for the stage downstream. Claude Code's `Workflow` tool
   * documents this contract to the script-writing model; this is the end of it
   * that makes the documentation true.
   *
   * Deliberately NOT applied to every subagent. In pi an ordinary agent's
   * output IS read by a human — through FleetView, the conversation viewer and
   * `get_subagent_result` — so terse raw data would be the wrong answer there.
   */
  workflowChild?: boolean;
}

/**
 * Build the system prompt for an agent from its config.
 *
 * - "replace" mode: env header + config.systemPrompt (full control, no parent identity)
 * - "append" mode: parent system prompt + sub-agent context + env header + config.systemPrompt
 * - "append" with empty systemPrompt: pure parent clone
 *
 * Both modes include an `<active_agent name="${config.name}"/>` tag so downstream
 * extensions (e.g. permission/policy systems) can resolve per-agent policy
 * inside the child session by parsing the system prompt. In replace mode the tag
 * is prepended; in append mode it follows the shared inherited content so the
 * parent prompt forms an identical, cacheable byte prefix with the parent
 * session (the LLM's KV cache can then reuse those tokens across every spawn).
 *
 * @param parentSystemPrompt  The parent agent's effective system prompt (for append mode).
 * @param extras  Optional extra sections to inject (memory, preloaded skills).
 */
const MAX_AGENT_PROMPT_MEMO = 16;
const agentPromptMemo = new Map<string, string>();

export function buildAgentPrompt(
  config: AgentConfig,
  cwd: string,
  env: EnvInfo,
  parentSystemPrompt?: string,
  extras?: PromptExtras,
): string {
  const canMemo = !extras?.memoryBlock && (!extras?.skillBlocks || extras.skillBlocks.length === 0);
  let memoKey: string | undefined;
  if (canMemo) {
    const sysHash = createHash("sha256").update(config.systemPrompt).digest("hex");
    const parentHash = parentSystemPrompt !== undefined ? createHash("sha256").update(parentSystemPrompt).digest("hex") : "";
    memoKey = `${config.name}\0${config.promptMode ?? ""}\0${config.systemPrompt.length}\0${sysHash}\0${cwd}\0${env.isGitRepo ? 1 : 0}\0${env.branch ?? ""}\0${env.platform}\0${extras?.worktreeBase ?? ""}\0${extras?.workflowChild ? 1 : 0}\0${parentSystemPrompt?.length ?? -1}\0${parentHash}`;
    const cached = agentPromptMemo.get(memoKey);
    if (cached !== undefined) return cached;
  }
  const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

  const envBlock = `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;

  // A worktree agent is told its cwd twice: by the env block above (the copy)
  // and by whatever names the main checkout — the inherited parent prompt in
  // append mode, or the task prompt in either mode. It follows the latter and
  // works in the shared tree (#187), so resolve the contradiction explicitly.
  const worktreeBlock = extras?.worktreeBase
    ? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree copy of ${extras.worktreeBase}.
Work only inside it — never in ${extras.worktreeBase}, even if other instructions name that path as your working directory.${
  extras.memoryBlock ? "\nThe one exception is your agent memory directory named below, which lives in the real project so it outlasts this copy." : ""}
</worktree_isolation>`
    : "";

  // The script, not a person, reads what this child returns — see
  // `PromptExtras.workflowChild` for why only workflow children get this.
  const workflowBlock = extras?.workflowChild
    ? `\n\n<workflow_child>
Your final message IS the return value of this task. A workflow script captures it and passes it to the next stage; no person reads it.
Return only the answer, in exactly the shape the prompt asks for — no preamble, no summary of what you did, no offer to continue.
</workflow_child>`
    : "";

  // Build optional extras suffix
  const extraSections: string[] = [];
  if (extras?.memoryBlock) {
    extraSections.push(extras.memoryBlock);
  }
  if (extras?.skillBlocks?.length) {
    for (const skill of extras.skillBlocks) {
      extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
    }
  }
  const extrasSuffix = extraSections.length > 0 ? "\n\n" + extraSections.join("\n") : "";

  if (config.promptMode === "append") {
    const identity = parentSystemPrompt || genericBase;

    // What a child is in this harness. Replaces upstream's generic coding-agent
    // advice ("use the grep tool instead of bash grep", ...), which children
    // broke tens of thousands of times per run: rules the model ignores are
    // noise in every child's prompt, and they contradict skills that write
    // patches, PoC scripts and rg queries from bash. Kept general to any repo
    // and task. Same text as the two-level build's worker contract.
    const bridge = `<sub_agent_context role="worker">
You are a subagent. Another agent gave you this task. It reads only your final message and the files you write.
- Nobody answers questions while you run. When something is unclear, take the most reasonable reading, note the assumption, and go on.
- You cannot start other agents. Do the work with your own tools.
- When the task names files or directories for results, write there. Save each result as soon as you have it, so it survives if you run out of turns or context.
- Stop when the task is answered.
- End with a short final message: status (done, partial or blocked), the paths of your results and evidence, and open leads you did not follow.
</sub_agent_context>`;

    const customSection = config.systemPrompt?.trim()
      ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
      : "";

    // Place shared/stable content first so the LLM's KV cache can reuse the
    // inherited prefix across all subagent invocations. The parent prompt is
    // placed verbatim (no wrapper tag) so it forms an identical byte prefix
    // with the parent session, maximising KV cache hits. The <active_agent>
    // tag and env block vary per call and are placed after the cached prefix.
    const out = identity + "\n\n" + bridge + "\n\n" + activeAgentTag + envBlock + worktreeBlock + workflowBlock + customSection + extrasSuffix;
    if (memoKey !== undefined) {
      if (agentPromptMemo.size >= MAX_AGENT_PROMPT_MEMO) {
        const oldest = agentPromptMemo.keys().next().value;
        if (oldest !== undefined) agentPromptMemo.delete(oldest);
      }
      agentPromptMemo.set(memoKey, out);
    }
    return out;
  }

  // "replace" mode — env header + the config's full system prompt
  const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.

${envBlock}`;

  const out = activeAgentTag + replaceHeader + worktreeBlock + workflowBlock + "\n\n" + config.systemPrompt + extrasSuffix;
  if (memoKey !== undefined) {
    if (agentPromptMemo.size >= MAX_AGENT_PROMPT_MEMO) {
      const oldest = agentPromptMemo.keys().next().value;
      if (oldest !== undefined) agentPromptMemo.delete(oldest);
    }
    agentPromptMemo.set(memoKey, out);
  }
  return out;
}

/** Fallback base prompt when parent system prompt is unavailable in append mode. */
const genericBase = `# Role
You are a general-purpose coding agent for complex, multi-step tasks.
You have full access to read, write, edit files, and execute commands.
Do what has been asked; nothing more, nothing less.`;
