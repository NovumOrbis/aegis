/**
 * Aegis Approval Gate — P2
 *
 * Four-level approval system:
 *   L1 — auto-approve, zero friction
 *   L2 — auto-approve + write to audit log
 *   L3 — pause and ask human; timeout → downgrade to L2 or pause
 *   L4 — mandatory human confirmation; timeout → hard pause (never auto-approve)
 */

import type { RiskLevel } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type ApprovalOutcome = "approved" | "rejected" | "timeout_degraded" | "timeout_paused";

export type TimeoutStrategy = "downgrade" | "pause";

export interface ApprovalGateOptions {
  timeoutMs?: number;
  onL3Timeout?: TimeoutStrategy;
  auditLog?: AuditLog;
  executionId?: string;
}

/** Inject this to provide interactive input without coupling to Node.js readline. */
export type UserPrompter = (message: string) => Promise<string>;

// ─── Gate ────────────────────────────────────────────────────────────────────

export async function checkApprovalGate(
  riskLevel: RiskLevel,
  context: string,
  promptUser: UserPrompter,
  options: ApprovalGateOptions = {}
): Promise<ApprovalOutcome> {
  const {
    timeoutMs = 5 * 60 * 1000,
    onL3Timeout = "downgrade",
    auditLog,
    executionId = "unknown",
  } = options;

  const log = (outcome: ApprovalOutcome, extra?: Record<string, unknown>) => {
    auditLog?.append("SCHEDULE_DECISION", executionId, {
      gate: "approval",
      risk_level: riskLevel,
      outcome,
      ...extra,
    });
  };

  switch (riskLevel) {
    case "L1": {
      log("approved", { method: "auto" });
      return "approved";
    }

    case "L2": {
      log("approved", { method: "auto_logged" });
      return "approved";
    }

    case "L3": {
      const answer = await promptWithTimeout(
        promptUser,
        `\n⚠ Risk level L3 — human confirmation required.\n\nContext:\n${context}\n\nType "approve" to continue or "reject" to cancel: `,
        timeoutMs
      );

      if (answer === null) {
        // Timeout
        if (onL3Timeout === "downgrade") {
          log("timeout_degraded", { method: "timeout_downgraded_to_l2" });
          return "timeout_degraded";
        }
        log("timeout_paused", { method: "timeout_paused" });
        return "timeout_paused";
      }

      const approved = answer.trim().toLowerCase() === "approve";
      log(approved ? "approved" : "rejected", { method: "human", response: answer.trim() });
      return approved ? "approved" : "rejected";
    }

    case "L4": {
      const answer = await promptWithTimeout(
        promptUser,
        `\n🚨 Risk level L4 — MANDATORY human approval required.\n\nContext:\n${context}\n\nType "CONFIRM L4" to proceed or "reject" to cancel: `,
        timeoutMs
      );

      if (answer === null) {
        // L4 never auto-approves on timeout
        log("timeout_paused", { method: "timeout_hard_pause" });
        return "timeout_paused";
      }

      const approved = answer.trim() === "CONFIRM L4";
      log(approved ? "approved" : "rejected", { method: "human", response: answer.trim() });
      return approved ? "approved" : "rejected";
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function promptWithTimeout(
  promptUser: UserPrompter,
  message: string,
  timeoutMs: number
): Promise<string | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promptUser(message)
      .then(answer => {
        clearTimeout(timer);
        resolve(answer);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

/** Whether the outcome allows execution to proceed. */
export function isApproved(outcome: ApprovalOutcome): boolean {
  return outcome === "approved" || outcome === "timeout_degraded";
}

/** Build a readline-based prompter for CLI use. */
export function createCliPrompter(): UserPrompter {
  return async (message: string): Promise<string> => {
    const { createInterface } = await import("readline");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => {
      rl.question(message, answer => {
        rl.close();
        resolve(answer);
      });
    });
  };
}
