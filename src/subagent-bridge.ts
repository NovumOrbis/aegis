/**
 * Aegis Sub-agent Bridge — P1
 *
 * Manages sub-agent execution: prepares output directories, spawns agents
 * via the `claude -p` CLI, collects output, and writes audit events.
 *
 * The executor function is injectable so tests can replace it without
 * spawning real Claude processes.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { AuditLog } from "./audit-log.js";
import { runStaticAudit } from "./static-audit.js";
import type { NodeType } from "./decomposer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SubAgentSpec {
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  description: string;
  model?: string;
}

export interface SubAgentResult {
  nodeId: string;
  output: string;
  durationMs: number;
  outputPath: string;
  auditPassed: boolean;
  auditFailures: string[];
}

export type AgentExecutor = (
  prompt: string,
  allowedTools: string[],
  model: string
) => Promise<string>;

export interface BridgeOptions {
  outputDir?: string;
  model?: string;
  executor?: AgentExecutor;
  auditLog?: AuditLog;
}

// Tool allowlist per node type — P2 principle (deterministic, no LLM decision)
const TOOL_ALLOWLIST: Record<NodeType, string[]> = {
  research: ["WebSearch", "Read"],
  implement: ["Read", "Write", "Edit", "Bash"],
  review: ["Read", "WebSearch"],
  test: ["Read", "Bash"],
  deliver: ["Read", "Write"],
};

const execFileAsync = promisify(execFile);

// ─── Default executor (real `claude -p`) ─────────────────────────────────────

async function claudeCliExecutor(
  prompt: string,
  allowedTools: string[],
  model: string
): Promise<string> {
  const toolArgs = allowedTools.flatMap(t => ["--allowedTools", t]);
  const { stdout } = await execFileAsync("claude", [
    "-p", prompt,
    "--model", model,
    ...toolArgs,
    "--output-format", "text",
  ], { timeout: 5 * 60 * 1000 });
  return stdout.trim();
}

// ─── Bridge ──────────────────────────────────────────────────────────────────

export class SubAgentBridge {
  private readonly outputDir: string;
  private readonly model: string;
  private readonly executor: AgentExecutor;
  private readonly auditLog: AuditLog | undefined;

  constructor(executionId: string, options: BridgeOptions = {}) {
    this.outputDir = options.outputDir ?? join(".aegis", "outputs", executionId);
    this.model = options.model ?? "claude-sonnet-4-6";
    this.executor = options.executor ?? claudeCliExecutor;
    this.auditLog = options.auditLog;
    this.ensureOutputDir();
  }

  async execute(spec: SubAgentSpec, executionId: string): Promise<SubAgentResult> {
    const tools = TOOL_ALLOWLIST[spec.nodeType];
    const startMs = Date.now();

    this.auditLog?.append("NODE_STARTED", executionId, {
      node_id: spec.nodeId,
      node_name: spec.nodeName,
      node_type: spec.nodeType,
      model: this.model,
    });

    let output: string;
    try {
      output = await this.executor(spec.description, tools, this.model);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.auditLog?.append("NODE_FAILED", executionId, {
        node_id: spec.nodeId,
        node_name: spec.nodeName,
        error,
      });
      throw new Error(`Node ${spec.nodeId} failed: ${error}`);
    }

    const durationMs = Date.now() - startMs;
    const outputPath = this.saveOutput(spec.nodeId, output);
    const audit = runStaticAudit(output, spec.nodeType);

    const completedFields = {
      node_id: spec.nodeId,
      node_name: spec.nodeName,
      // TODO(OBS-1): real token counts are not yet captured from the executor;
      // this stays 0 until the executor returns usage metadata. Until then, all
      // downstream cost figures are estimates only — see audit-report SKILL.
      tokens_used: 0,
      duration_seconds: Math.round(durationMs / 1000),
      output_preview: output.slice(0, 200),
    };

    if (audit.passed) {
      this.auditLog?.append("NODE_COMPLETED", executionId, completedFields);
      this.auditLog?.append("AUDIT_PASS", executionId, {
        node_id: spec.nodeId,
        checks_passed: audit.checks_passed,
        checks_failed: [],
      });
    } else {
      this.auditLog?.append("NODE_COMPLETED", executionId, completedFields);
      this.auditLog?.append("AUDIT_FAIL", executionId, {
        node_id: spec.nodeId,
        checks_passed: audit.checks_passed,
        checks_failed: audit.checks_failed,
        reason: audit.reason,
      });
    }

    return {
      nodeId: spec.nodeId,
      output,
      durationMs,
      outputPath,
      auditPassed: audit.passed,
      auditFailures: audit.checks_failed,
    };
  }

  /** Read saved output for a node. */
  readOutput(nodeId: string): string | null {
    const p = this.getOutputPath(nodeId);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  getOutputPath(nodeId: string): string {
    return join(this.outputDir, `${nodeId}.txt`);
  }

  // ── Private ────────────────────────────────────────────────────────────────

  private ensureOutputDir(): void {
    if (!existsSync(this.outputDir)) mkdirSync(this.outputDir, { recursive: true });
  }

  private saveOutput(nodeId: string, output: string): string {
    const path = this.getOutputPath(nodeId);
    writeFileSync(path, output, "utf8");
    return path;
  }
}

// ─── Convenience factory ─────────────────────────────────────────────────────

export function createBridge(executionId: string, options?: BridgeOptions): SubAgentBridge {
  return new SubAgentBridge(executionId, options);
}
