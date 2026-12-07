import type { ActionKind } from "./types.js";

/**
 * A live record of what the server did, shaped like the audit log but held in
 * memory for the monitor. Audit is the durable record; this is the live feed.
 */
export interface RuntimeEvent {
  at: string;
  kind: "action" | "status";
  action?: ActionKind;
  outcome?: "ok" | "error" | "denied" | "confirm";
  durationMs?: number;
  /** Summarised arguments, same shape as the audit log's `detail`. */
  detail?: Record<string, unknown>;
  /** Typed text is never kept: length plus a digest prefix. */
  text?: { chars: number; sha256: string };
  error?: { code: string; message: string };
  /** Human-readable note for status events, e.g. "paused via monitor". */
  note?: string;
}

export type EventInput = Omit<RuntimeEvent, "at"> & { at?: string };

/**
 * In-process pub/sub with a small ring buffer, so a monitor that connects
 * late can still show what just happened.
 */
export class EventBus {
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly buffer: RuntimeEvent[] = [];

  constructor(private readonly limit = 100) {}

  publish(input: EventInput): RuntimeEvent {
    const event: RuntimeEvent = { at: input.at ?? new Date().toISOString(), ...input };
    this.buffer.push(event);
    if (this.buffer.length > this.limit) this.buffer.shift();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never break a device action.
      }
    }
    return event;
  }

  /** Most recent events, oldest first. */
  recent(): RuntimeEvent[] {
    return [...this.buffer];
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
