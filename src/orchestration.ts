/**
 * orchestration.ts — Settings and helpers for how subagents run under an
 * orchestrating parent: which tools the tool watchdog leaves alone, and which
 * tool lines of the parent's system prompt a subagent inherits.
 */

/**
 * Tools the subagent tool watchdog never stops, because they keep their own
 * deadline: a synchronous second opinion runs up to 60 minutes, and the 1200 s
 * watchdog stopped reviews that were still inside it.
 */
const DEFAULT_WATCHDOG_EXEMPT_TOOLS: readonly string[] = ["second_opinion_agent"];

let watchdogExemptTools: ReadonlySet<string> = new Set(DEFAULT_WATCHDOG_EXEMPT_TOOLS);
/** The list as the user set it (`watchdogExemptTools`), or undefined for the default. */
let watchdogSetting: string[] | undefined;

/** Tools the watchdog never stops (the `watchdogExemptTools` setting, else the default list). */
export function getWatchdogExemptTools(): ReadonlySet<string> {
  return watchdogExemptTools;
}

/** Replace the watchdog-exempt list (a setting replaces the default list; it does not add to it). */
export function setWatchdogExemptTools(names: string[]): void {
  watchdogSetting = [...names];
  watchdogExemptTools = new Set(names);
}

/** This module's settings as they would be written to `subagents.json`. */
export function orchestrationSettingsAsWritten(): { watchdogExemptTools?: string[] } {
  return { watchdogExemptTools: watchdogSetting };
}

/** A tool as the parent's system prompt lists it: its name line and its own guidelines. */
export interface PromptTool {
  name: string;
  promptGuidelines?: string[];
}

/**
 * Remove the lines of `tools` from an inherited system prompt: each tool's
 * `- name: …` line and its own guideline lines (`- guideline`). Lines are
 * matched exactly, so other text that mentions a tool name is kept.
 */
export function stripToolLines(prompt: string, tools: readonly PromptTool[]): string {
  if (tools.length === 0) return prompt;
  const toolNames = new Set<string>();
  const guidelines = new Set<string>();
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    toolNames.add(t.name);
    const gs = t.promptGuidelines;
    if (gs) {
      for (let j = 0; j < gs.length; j++) {
        guidelines.add(`- ${gs[j].trim()}`);
      }
    }
  }
  const hasGuidelines = guidelines.size > 0;
  const lines = prompt.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("- ")) {
      const colonIdx = line.indexOf(": ", 2);
      if (colonIdx !== -1 && toolNames.has(line.slice(2, colonIdx))) continue;
    }
    if (hasGuidelines && guidelines.has(line.trim())) continue;
    out.push(line);
  }
  return out.length === lines.length ? prompt : out.join("\n");
}
