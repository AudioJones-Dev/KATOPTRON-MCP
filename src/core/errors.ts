/** Typed errors so the MCP and CLI layers can explain failures instead of dumping stacks. */

export class KatoptronError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "KatoptronError";
    this.code = code;
    this.hint = hint;
  }
}

export class StaleRefError extends KatoptronError {
  constructor(ref: string) {
    super(
      "stale_ref",
      `Element reference ${ref} is no longer on screen.`,
      "Call device_observe again and use a ref from the new observation.",
    );
    this.name = "StaleRefError";
  }
}

export class UnsupportedCapabilityError extends KatoptronError {
  constructor(backend: string, capability: string, hint?: string) {
    super(
      "unsupported_capability",
      `Backend "${backend}" cannot do ${capability}.`,
      hint ??
        "Run `katoptron doctor` to see what this backend supports, or switch backends in katoptron.config.json.",
    );
    this.name = "UnsupportedCapabilityError";
  }
}

export class PolicyDeniedError extends KatoptronError {
  constructor(reason: string, hint?: string) {
    super("policy_denied", reason, hint);
    this.name = "PolicyDeniedError";
  }
}

export class NeedsConfirmationError extends KatoptronError {
  readonly token: string;

  constructor(reason: string, token: string) {
    super(
      "needs_confirmation",
      reason,
      `This action needs explicit confirmation. Ask the user, then call the same tool again with confirm="${token}".`,
    );
    this.name = "NeedsConfirmationError";
    this.token = token;
  }
}

export class BackendUnavailableError extends KatoptronError {
  constructor(backend: string, detail: string, hint?: string) {
    super("backend_unavailable", `Backend "${backend}" is not available: ${detail}`, hint);
    this.name = "BackendUnavailableError";
  }
}

export class NotImplementedError extends KatoptronError {
  constructor(what: string, hint?: string) {
    super("not_implemented", `${what} is not implemented yet.`, hint);
    this.name = "NotImplementedError";
  }
}
