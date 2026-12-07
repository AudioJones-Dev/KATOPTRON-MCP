import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PolicyDeniedError, NeedsConfirmationError } from "./errors.js";
import { stripBom } from "./text.js";
import type { ActionKind } from "./types.js";

export type ActionPolicy = "allow" | "confirm" | "deny";
export type PermissionMode = "read_only" | "act" | "full";

export interface Permissions {
  /**
   * read_only  – observe and screenshot only
   * act        – the normal mode: tap, type, swipe, keys, alerts
   * full       – also launches apps without asking
   */
  mode: PermissionMode;
  /** Per-action overrides. Anything not listed falls back to `mode`. */
  actions: Partial<Record<ActionKind, ActionPolicy>>;
  /** Bundle identifiers the agent may never open or touch. */
  blockedApps: string[];
  /** Refuse any bundle id starting with one of these. */
  blockedBundlePrefixes: string[];
  /** Sliding-window ceiling for mutating actions. */
  maxActionsPerMinute: number;
  /**
   * Typing text that matches one of these regexes is treated as a secret and
   * requires confirmation. Case-insensitive, applied to the raw text.
   */
  guardedTextPatterns: string[];
  /** If this file exists, every mutating action is refused. */
  killSwitchFile: string;
}

export const DEFAULT_PERMISSIONS: Permissions = {
  mode: "act",
  actions: {
    launchApp: "confirm",
    alert: "allow",
    "flow.run": "allow",
  },
  blockedApps: ["com.apple.Passbook"],
  blockedBundlePrefixes: [],
  maxActionsPerMinute: 60,
  guardedTextPatterns: [
    "password",
    "passphrase",
    "seed phrase",
    "recovery phrase",
    "\\b\\d{6}\\b", // one-time codes
    "\\bsk-[A-Za-z0-9]{16,}\\b",
  ],
  killSwitchFile: ".katoptron/PAUSED",
};

const MUTATING: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "tap",
  "longPress",
  "swipe",
  "scroll",
  "type",
  "key",
  "launchApp",
  "alert",
]);

export function isMutating(action: ActionKind): boolean {
  return MUTATING.has(action);
}

export interface EvaluateInput {
  action: ActionKind;
  args?: Record<string, unknown>;
  /** Text being typed, checked against guardedTextPatterns. */
  text?: string;
  bundleId?: string;
  /** Token from a previous `needs_confirmation` response. */
  confirm?: string;
}

export type PolicyDecision =
  | { effect: "allow" }
  | { effect: "deny"; reason: string; hint?: string }
  | { effect: "confirm"; reason: string; token: string };

function canonical(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${k}:${canonical(v)}`).join(",")}}`;
  }
  return String(value);
}

export class Policy {
  readonly permissions: Permissions;
  private readonly salt = randomBytes(16).toString("hex");
  private readonly recentActions: number[] = [];

  constructor(permissions: Permissions) {
    this.permissions = permissions;
  }

  static fromFile(file: string): Policy {
    if (!existsSync(file)) return new Policy(DEFAULT_PERMISSIONS);
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(stripBom(raw)) as Partial<Permissions>;
    const merged: Permissions = {
      ...DEFAULT_PERMISSIONS,
      ...parsed,
      actions: { ...DEFAULT_PERMISSIONS.actions, ...(parsed.actions ?? {}) },
      blockedApps: parsed.blockedApps ?? DEFAULT_PERMISSIONS.blockedApps,
      blockedBundlePrefixes:
        parsed.blockedBundlePrefixes ?? DEFAULT_PERMISSIONS.blockedBundlePrefixes,
      guardedTextPatterns: parsed.guardedTextPatterns ?? DEFAULT_PERMISSIONS.guardedTextPatterns,
    };
    // The kill switch is relative to the policy file, not the shell's cwd.
    merged.killSwitchFile = path.isAbsolute(merged.killSwitchFile)
      ? merged.killSwitchFile
      : path.join(path.dirname(file), merged.killSwitchFile);
    return new Policy(merged);
  }

  get mode(): PermissionMode {
    return this.permissions.mode;
  }

  /** True when the operator pulled the kill switch. */
  paused(): boolean {
    return existsSync(this.permissions.killSwitchFile);
  }

  /** Sliding-window usage for display. Read-only: it records nothing. */
  rateUsage(): { used: number; limit: number } {
    const windowStart = Date.now() - 60_000;
    const used = this.recentActions.filter((ts) => ts >= windowStart).length;
    return { used, limit: this.permissions.maxActionsPerMinute };
  }

  /** Resolve the configured policy for a single action, ignoring arguments. */
  actionPolicy(action: ActionKind): ActionPolicy {
    const override = this.permissions.actions[action];
    if (override) return override;
    if (!MUTATING.has(action)) return "allow";
    return this.permissions.mode === "read_only" ? "deny" : "allow";
  }

  evaluate(input: EvaluateInput): PolicyDecision {
    if (this.paused()) {
      return {
        effect: "deny",
        reason: "The kill switch is on (.katoptron/PAUSED exists).",
        hint: "Delete that file, or ask the operator to resume.",
      };
    }

    const base = this.actionPolicy(input.action);
    if (base === "deny") {
      const why =
        this.permissions.mode === "read_only" && isMutating(input.action)
          ? `Policy mode is read_only, so ${input.action} is refused.`
          : `Policy denies ${input.action}.`;
      return {
        effect: "deny",
        reason: why,
        hint: "Change permissions.json if this is intentional.",
      };
    }

    if (input.bundleId) {
      const blocked = this.blockedBundle(input.bundleId);
      if (blocked) {
        return {
          effect: "deny",
          reason: `App ${input.bundleId} is blocked by policy (${blocked}).`,
          hint: "Remove it from blockedApps in permissions.json if this is intentional.",
        };
      }
    }

    if (input.text && (input.action === "type" || input.action === "flow.run")) {
      for (const pattern of this.permissions.guardedTextPatterns) {
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, "i");
        } catch {
          continue;
        }
        if (regex.test(input.text)) {
          return this.confirmDecision(
            input,
            `The text looks like a secret (matched /${pattern}/). katoptron never types credentials on its own.`,
          );
        }
      }
    }

    if (isMutating(input.action)) {
      const limited = this.checkRate();
      if (limited) return limited;
    }

    if (base === "confirm") {
      return this.confirmDecision(input, `${input.action} is configured to require confirmation.`);
    }

    return { effect: "allow" };
  }

  /** Throw the right typed error when a decision is not "allow". */
  enforce(input: EvaluateInput): void {
    const decision = this.evaluate(input);
    if (decision.effect === "deny") {
      throw new PolicyDeniedError(decision.reason, decision.hint);
    }
    if (decision.effect === "confirm") {
      if (input.confirm && input.confirm === decision.token) return;
      throw new NeedsConfirmationError(decision.reason, decision.token);
    }
  }

  private confirmDecision(input: EvaluateInput, reason: string): PolicyDecision {
    return { effect: "confirm", reason, token: this.tokenFor(input) };
  }

  private tokenFor(input: EvaluateInput): string {
    return createHash("sha256")
      .update(this.salt)
      .update("|")
      .update(input.action)
      .update("|")
      .update(canonical(input.args ?? {}))
      .update("|")
      .update(input.text ?? "")
      .update("|")
      .update(input.bundleId ?? "")
      .digest("hex")
      .slice(0, 16);
  }

  private blockedBundle(bundleId: string): string | undefined {
    if (this.permissions.blockedApps.includes(bundleId)) return "exact match";
    return this.permissions.blockedBundlePrefixes.find((prefix) => bundleId.startsWith(prefix));
  }

  private checkRate(): PolicyDecision | null {
    const now = Date.now();
    const windowStart = now - 60_000;
    while (this.recentActions.length > 0 && (this.recentActions[0] ?? 0) < windowStart) {
      this.recentActions.shift();
    }
    if (this.recentActions.length >= this.permissions.maxActionsPerMinute) {
      return {
        effect: "deny",
        reason: `Rate limit reached: ${this.permissions.maxActionsPerMinute} actions per minute.`,
        hint: "Slow down, or raise maxActionsPerMinute in permissions.json.",
      };
    }
    this.recentActions.push(now);
    return null;
  }
}

export function loadPermissions(file: string): Permissions {
  if (!existsSync(file)) return DEFAULT_PERMISSIONS;
  const parsed = JSON.parse(stripBom(readFileSync(file, "utf8"))) as Partial<Permissions>;
  return {
    ...DEFAULT_PERMISSIONS,
    ...parsed,
    actions: { ...DEFAULT_PERMISSIONS.actions, ...(parsed.actions ?? {}) },
  };
}

export function describePolicy(policy: Policy): string {
  const lines = [
    `mode        ${policy.mode}`,
    `paused      ${policy.paused() ? "yes (kill switch on)" : "no"}`,
    `rate limit  ${policy.permissions.maxActionsPerMinute}/min`,
    `blocked     ${policy.permissions.blockedApps.join(", ") || "(none)"}`,
  ];
  const overrides = Object.entries(policy.permissions.actions).filter(
    ([, value]) => value !== undefined,
  );
  if (overrides.length > 0) {
    lines.push(`overrides   ${overrides.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  return lines.join("\n");
}
