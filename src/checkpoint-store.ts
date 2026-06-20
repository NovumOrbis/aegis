/**
 * Aegis Checkpoint Store — v3.2.x Checkpoint & Resume (design §14)
 *
 * Persists the partial state of a budget-exhausted or paused intra-node
 * execution (sequential-pipeline / debate rounds) so it can be resumed in a
 * future session. One file per paused node, namespaced by execution, mirroring
 * the `.aegis/outputs/<execId>/` layout.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import type { IntraNodeStrategy, SubAgentRole, SubTaskSpec } from "./node-execution-plan.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface CheckpointCompletedRound {
  round: number;
  role: SubAgentRole;
  output: string;
  tokensUsed: number;
  completedAt: string;
}

export interface CheckpointCompletedSubAgent {
  subId: string;
  scope: string[];
  output: string;
  tokensUsed: number;
  completedAt: string;
}

export type CheckpointReason = "budget_exhausted" | "user_pause" | "signal";

export interface NodeCheckpoint {
  version: 1;
  nodeId: string;
  executionId: string;
  strategy: IntraNodeStrategy;
  /** for sequential-pipeline / debate */
  completedRounds: CheckpointCompletedRound[];
  /** for parallel-split */
  completedSubAgents: CheckpointCompletedSubAgent[];
  /** for sequential/debate */
  nextRound: number;
  /** for parallel-split */
  pendingSubAgents: SubTaskSpec[];
  tokensBudget: number;
  tokensUsed: number;
  savedAt: string;
  reason: CheckpointReason;
}

// ─── Store ──────────────────────────────────────────────────────────────────

export class CheckpointStore {
  private readonly baseDir: string;

  constructor(baseDir = ".aegis/checkpoints") {
    this.baseDir = baseDir;
  }

  /** Path the checkpoint for `nodeId`/`executionId` is (or would be) stored at. */
  pathFor(executionId: string, nodeId: string): string {
    return join(this.baseDir, executionId, `${nodeId}.json`);
  }

  saveCheckpoint(checkpoint: NodeCheckpoint): void {
    const dir = join(this.baseDir, checkpoint.executionId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = this.pathFor(checkpoint.executionId, checkpoint.nodeId);
    writeFileSync(path, JSON.stringify(checkpoint, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  /** Returns null when no checkpoint exists. Throws on an unsupported schema version (P1). */
  loadCheckpoint(executionId: string, nodeId: string): NodeCheckpoint | null {
    const path = this.pathFor(executionId, nodeId);
    if (!existsSync(path)) return null;
    const data = JSON.parse(readFileSync(path, "utf8")) as NodeCheckpoint;
    if (data.version !== 1) {
      throw new Error(
        `Aegis: checkpoint ${nodeId} (${executionId}) has unsupported version ${String(data.version)} — expected 1`
      );
    }
    return data;
  }

  listCheckpoints(executionId: string): NodeCheckpoint[] {
    const dir = join(this.baseDir, executionId);
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    return files
      .map((f) => f.slice(0, -".json".length))
      .map((nodeId) => this.loadCheckpoint(executionId, nodeId))
      .filter((cp): cp is NodeCheckpoint => cp !== null);
  }

  deleteCheckpoint(executionId: string, nodeId: string): void {
    const path = this.pathFor(executionId, nodeId);
    if (existsSync(path)) unlinkSync(path);
  }

  isStale(checkpoint: NodeCheckpoint, staleDays = 7): boolean {
    const ageMs = Date.now() - new Date(checkpoint.savedAt).getTime();
    return ageMs > staleDays * 24 * 60 * 60 * 1000;
  }
}
