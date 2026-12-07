/**
 * A small WebDriverAgent client.
 *
 * WDA is an XCTest bundle that serves an HTTP API on the phone. It is the only
 * supported way to inject touches into a non-jailbroken iPhone. `go-ios` opens
 * the USB port; this client speaks WDA directly, with no Appium in between.
 *
 * Endpoint notes (WDA 5.x – 17.x):
 *   POST /session                                  create session
 *   GET  /session/<id>/source                      accessibility tree as XML
 *   GET  /session/<id>/screenshot                  base64 PNG
 *   POST /session/<id>/wda/tap/0                   {x, y}
 *   POST /session/<id>/wda/dragfromtoforduration   {fromX,fromY,toX,toY,duration}
 *   POST /session/<id>/wda/keys                    {value: ["text"]}
 *   POST /session/<id>/wda/pressButton             {name}
 *   POST /session/<id>/wda/apps/launch             {bundleId}
 *   GET  /session/<id>/alert/text
 *   POST /session/<id>/alert/accept | /alert/dismiss
 */

import { KatoptronError } from "../core/errors.js";
import type { Point } from "../core/types.js";

export interface WdaStatus {
  ready: boolean;
  message: string;
  osVersion?: string;
  deviceName?: string;
  buildVersion?: string;
}

export interface WdaAlertInfo {
  text: string;
  buttons: string[];
}

interface WdaEnvelope<T> {
  value?: T;
  sessionId?: string;
  status?: number;
}

export class WdaClient {
  private sessionId: string | undefined;

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 20_000,
  ) {}

  get endpoint(): string {
    return this.baseUrl.replace(/\/+$/, "");
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  private async request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const url = `${this.endpoint}${pathname}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new KatoptronError(
        "wda_unreachable",
        `WebDriverAgent is not reachable at ${this.endpoint}: ${reason}`,
        "Start the USB tunnel and WDA first: see docs/setup-ios-usb.md.",
      );
    }

    const text = await response.text();
    let parsed: WdaEnvelope<T> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as WdaEnvelope<T>) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      const value = parsed?.value as { message?: string; error?: string } | undefined;
      const message = value?.message ?? value?.error ?? text.slice(0, 400) ?? response.statusText;
      throw new KatoptronError(
        "wda_error",
        `WebDriverAgent ${method} ${pathname} failed (${response.status}): ${message}`,
        value?.error === "invalid session id"
          ? "The WDA session expired. Call device_observe again to open a new one."
          : undefined,
      );
    }

    return (parsed?.value ?? (parsed as unknown)) as T;
  }

  async status(): Promise<WdaStatus> {
    const raw = await this.request<{
      ready?: boolean;
      message?: string;
      os?: { version?: string };
      device?: string;
      build?: { version?: string };
    }>("GET", "/status", undefined, 4_000);
    return {
      ready: raw.ready !== false,
      message: raw.message ?? (raw.ready === false ? "not ready" : "ready"),
      ...(raw.os?.version ? { osVersion: raw.os.version } : {}),
      ...(raw.device ? { deviceName: raw.device } : {}),
      ...(raw.build?.version ? { buildVersion: raw.build.version } : {}),
    };
  }

  async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const created = await this.request<{ sessionId?: string }>("POST", "/session", {
      capabilities: { alwaysMatch: {}, firstMatch: [{}] },
      desiredCapabilities: {},
    });
    const sessionId = created.sessionId;
    if (!sessionId) {
      throw new KatoptronError(
        "wda_session_failed",
        "WebDriverAgent created a session but returned no session id.",
        "Update WebDriverAgent; older builds require a bundleId capability.",
      );
    }
    this.sessionId = sessionId;
    return sessionId;
  }

  async deleteSession(): Promise<void> {
    if (!this.sessionId) return;
    const id = this.sessionId;
    this.sessionId = undefined;
    try {
      await this.request("DELETE", `/session/${id}`);
    } catch {
      // Losing the session is not an error worth surfacing on shutdown.
    }
  }

  async source(): Promise<string> {
    const id = await this.ensureSession();
    return this.request<string>("GET", `/session/${id}/source`, undefined, 30_000);
  }

  async screenshot(): Promise<string> {
    const id = await this.ensureSession();
    return this.request<string>("GET", `/session/${id}/screenshot`, undefined, 30_000);
  }

  async tap(point: Point): Promise<void> {
    const id = await this.ensureSession();
    try {
      await this.request("POST", `/session/${id}/wda/tap/0`, {
        x: Math.round(point.x),
        y: Math.round(point.y),
      });
    } catch {
      // WDA 3.x+ moved this endpoint; retry once on the newer path.
      await this.request("POST", `/session/${id}/wda/tap`, {
        x: Math.round(point.x),
        y: Math.round(point.y),
      });
    }
  }

  async longPress(point: Point, durationMs = 800): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/touchAndHold`, {
      x: Math.round(point.x),
      y: Math.round(point.y),
      duration: Math.max(0.5, durationMs / 1000),
    });
  }

  async drag(from: Point, to: Point, durationMs = 500): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/dragfromtoforduration`, {
      fromX: Math.round(from.x),
      fromY: Math.round(from.y),
      toX: Math.round(to.x),
      toY: Math.round(to.y),
      duration: Math.max(0.1, durationMs / 1000),
    });
  }

  async typeKeys(text: string): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/keys`, { value: [text] });
  }

  async pressButton(name: string): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/pressButton`, { name });
  }

  async launchApp(bundleId: string): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/apps/launch`, { bundleId });
  }

  async activeApp(): Promise<{ bundleId?: string; name?: string }> {
    const id = await this.ensureSession();
    try {
      return await this.request<{ bundleId?: string; name?: string }>(
        "GET",
        `/session/${id}/wda/activeAppInfo`,
      );
    } catch {
      return {};
    }
  }

  async alertInfo(): Promise<WdaAlertInfo> {
    const id = await this.ensureSession();
    let text = "";
    try {
      text = await this.request<string>("GET", `/session/${id}/alert/text`);
    } catch {
      return { text: "", buttons: [] };
    }
    let buttons: string[] = [];
    try {
      buttons = await this.request<string[]>("GET", `/session/${id}/wda/alert/buttons`);
    } catch {
      buttons = [];
    }
    return { text: text ?? "", buttons: Array.isArray(buttons) ? buttons : [] };
  }

  async acceptAlert(): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/alert/accept`);
  }

  async dismissAlert(): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/alert/dismiss`);
  }

  async lock(): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/lock`);
  }

  async home(): Promise<void> {
    const id = await this.ensureSession();
    await this.request("POST", `/session/${id}/wda/homescreen`);
  }
}
