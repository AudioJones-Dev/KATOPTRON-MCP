import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export interface TextDigest {
  chars: number;
  sha256: string;
}

export interface AuditRecord {
  ts: string;
  sessionId: string;
  backend: string;
  action: string;
  outcome: "ok" | "error" | "denied" | "confirm";
  durationMs: number;
  detail?: Record<string, unknown>;
  text?: TextDigest;
  error?: { code: string; message: string };
}

/**
 * Typed text is never written to the audit log in clear. We keep the length
 * and a hash so a run can be matched later without storing the content.
 */
export function digestText(text: string): TextDigest {
  return {
    chars: text.length,
    sha256: createHash("sha256").update(text).digest("hex").slice(0, 16),
  };
}

/**
 * Append-only JSONL audit trail. One line per tool call, written even when the
 * call was refused, so an operator can reconstruct exactly what an agent did.
 */
export class AuditLog {
  private queue: Promise<void> = Promise.resolve();

  constructor(readonly file: string) {}

  write(record: Omit<AuditRecord, "ts"> & { ts?: string }): Promise<void> {
    const line = `${JSON.stringify({ ts: record.ts ?? new Date().toISOString(), ...record })}\n`;
    this.queue = this.queue
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        await appendFile(this.file, line, "utf8");
      })
      .catch(() => {
        // Auditing must never break the tool call it is describing.
      });
    return this.queue;
  }
}

/** Keep only keys that are safe and useful to log. */
export function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (key === "text" || key === "confirm") continue;
    if (typeof value === "string") {
      summary[key] = value.length > 120 ? `${value.slice(0, 117)}...` : value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      summary[key] = value;
    } else if (value && typeof value === "object") {
      summary[key] = "[object]";
    }
  }
  return summary;
}
