/**
 * group-join.ts — Manages grouped background agent completion notifications.
 *
 * Instead of each agent individually nudging the main agent on completion,
 * agents in a group are held until all complete (or a timeout fires),
 * then a single consolidated notification is sent.
 */

import type { AgentRecord } from "./types.js";

export type DeliveryCallback<T> = (records: T[], partial: boolean) => void;

interface AgentGroup<T> {
  groupId: string;
  agentIds: Set<string>;
  completedRecords: Map<string, T>;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  delivered: boolean;
  /** Shorter timeout for stragglers after a partial delivery. */
  isStraggler: boolean;
}

/** Default timeout: 30s after first completion in a group. */
const DEFAULT_TIMEOUT = 30_000;
/** Straggler re-batch timeout: 15s. */
const STRAGGLER_TIMEOUT = 15_000;

/**
 * `T` is what is held for each finished agent until its group reports. The
 * extension holds the notification built at completion, so a resume before
 * the group reports cannot rewrite the answer it delivers.
 */
export class GroupJoinManager<T extends { id: string } = AgentRecord> {
  private groups = new Map<string, AgentGroup<T>>();
  private agentToGroup = new Map<string, string>();

  constructor(
    private deliverCb: DeliveryCallback<T>,
    private groupTimeout = DEFAULT_TIMEOUT,
  ) {}

  /** Register a group of agent IDs that should be joined. */
  registerGroup(groupId: string, agentIds: string[]): void {
    const group: AgentGroup<T> = {
      groupId,
      agentIds: new Set(agentIds),
      completedRecords: new Map(),
      delivered: false,
      isStraggler: false,
    };
    this.groups.set(groupId, group);
    for (const id of agentIds) {
      this.agentToGroup.set(id, groupId);
    }
  }

  /** A finished agent whose result is held until its group reports (read-only; for list_subagents). */
  isHeld(agentId: string): boolean {
    const groupId = this.agentToGroup.get(agentId);
    const group = groupId ? this.groups.get(groupId) : undefined;
    return !!group && !group.delivered && group.completedRecords.has(agentId);
  }

  /** Whether any group holds a finished agent's result for a later notification (read-only; for the headless hold). */
  hasHeld(): boolean {
    for (const group of this.groups.values()) if (!group.delivered && group.completedRecords.size > 0) return true;
    return false;
  }

  /** The agents whose results a group holds for a later notification. */
  heldIds(): string[] {
    const ids: string[] = [];
    for (const group of this.groups.values()) if (!group.delivered) ids.push(...group.completedRecords.keys());
    return ids;
  }

  /**
   * Called when an agent completes.
   * Returns:
   * - 'pass'      — agent is not grouped, caller should send individual nudge
   * - 'held'      — result held, waiting for group completion
   * - 'delivered'  — this completion triggered the group notification
   */
  onAgentComplete(record: T): 'delivered' | 'held' | 'pass' {
    const groupId = this.agentToGroup.get(record.id);
    if (!groupId) return 'pass';

    const group = this.groups.get(groupId);
    if (!group || group.delivered) return 'pass';
    // A resumed run of an agent whose first result is still held: that one
    // stays for the group, this one is reported on its own.
    if (group.completedRecords.has(record.id)) return 'pass';

    group.completedRecords.set(record.id, record);

    // All done — deliver immediately
    if (group.completedRecords.size >= group.agentIds.size) {
      this.deliver(group, false);
      return 'delivered';
    }

    // First completion in this batch — start timeout
    if (!group.timeoutHandle) {
      const timeout = group.isStraggler ? STRAGGLER_TIMEOUT : this.groupTimeout;
      group.timeoutHandle = setTimeout(() => {
        this.onTimeout(group);
      }, timeout);
      group.timeoutHandle.unref?.();
    }

    return 'held';
  }

  private onTimeout(group: AgentGroup<T>): void {
    if (group.delivered) return;
    group.timeoutHandle = undefined;

    // Partial delivery — some agents still running
    const remaining = new Set<string>();
    for (const id of group.agentIds) {
      if (!group.completedRecords.has(id)) remaining.add(id);
    }

    // Clean up agentToGroup for delivered agents (they won't complete again)
    for (const id of group.completedRecords.keys()) {
      this.agentToGroup.delete(id);
    }

    // Deliver what we have
    this.deliverCb([...group.completedRecords.values()], true);

    // Set up straggler group for remaining agents
    group.completedRecords.clear();
    group.agentIds = remaining;
    group.isStraggler = true;
    // Timeout will be started when the next straggler completes
  }

  private deliver(group: AgentGroup<T>, partial: boolean): void {
    if (group.timeoutHandle) {
      clearTimeout(group.timeoutHandle);
      group.timeoutHandle = undefined;
    }
    group.delivered = true;
    this.deliverCb([...group.completedRecords.values()], partial);
    this.cleanupGroup(group.groupId);
  }

  private cleanupGroup(groupId: string): void {
    const group = this.groups.get(groupId);
    if (!group) return;
    for (const id of group.agentIds) {
      this.agentToGroup.delete(id);
    }
    this.groups.delete(groupId);
  }

  /** Check if an agent is in a group. */
  isGrouped(agentId: string): boolean {
    return this.agentToGroup.has(agentId);
  }

  /**
   * Remove an agent whose result was consumed (e.g. via `get_subagent_result`)
   * so remaining siblings do not stall waiting 30s for it and the group does
   * not leak in `groups`/`agentToGroup`.
   */
  remove(agentId: string): void {
    const groupId = this.agentToGroup.get(agentId);
    if (!groupId) return;
    this.agentToGroup.delete(agentId);
    const group = this.groups.get(groupId);
    if (!group || group.delivered) return;
    group.agentIds.delete(agentId);
    group.completedRecords.delete(agentId);
    if (group.agentIds.size === 0) {
      if (group.timeoutHandle) {
        clearTimeout(group.timeoutHandle);
        group.timeoutHandle = undefined;
      }
      group.delivered = true;
      this.groups.delete(groupId);
      return;
    }
    if (group.completedRecords.size >= group.agentIds.size) {
      this.deliver(group, false);
    }
  }

  dispose(): void {
    for (const group of this.groups.values()) {
      if (group.timeoutHandle) clearTimeout(group.timeoutHandle);
    }
    this.groups.clear();
    this.agentToGroup.clear();
  }
}
