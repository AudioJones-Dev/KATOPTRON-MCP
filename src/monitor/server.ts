import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { VERSION } from "../core/version.js";
import type { KatoptronRuntime } from "../mcp/runtime.js";
import { FrameStream, type FrameStats, type LiveFrame } from "./frames.js";
import { renderMonitorPage } from "./page.js";

export interface MonitorOptions {
  host?: string;
  port?: number;
  fps?: number;
  /** Fixed token. Generated per run by default. */
  token?: string;
  /** Allow pause/resume from the page. Viewing is always allowed. */
  control?: boolean;
  /** Where to write the URL line. Defaults to stderr, which keeps stdio MCP clean. */
  log?: (line: string) => void;
}

export interface MonitorHandle {
  host: string;
  port: number;
  token: string;
  /** URL with the control token, for the operator to open. */
  url: string;
  frames: FrameStream;
  close(): Promise<void>;
}

interface StatusPayload {
  name: string;
  version: string;
  backend: string;
  mode: string;
  paused: boolean;
  control: boolean;
  rate: { used: number; limit: number };
  frames: FrameStats;
  config: string;
  startedAt: string;
  device?: {
    name: string;
    model?: string;
    osVersion?: string;
    screen: { width: number; height: number };
    capabilities: string[];
  };
}

const MJPEG_BOUNDARY = "frame";
const KEEPALIVE_MS = 15_000;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export async function startMonitor(
  runtime: KatoptronRuntime,
  options: MonitorOptions = {},
): Promise<MonitorHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8789;
  const fps = Math.min(Math.max(Number(options.fps ?? 2), 0.2), 10);
  const token = options.token ?? randomBytes(16).toString("hex");
  const control = options.control !== false;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const startedAt = new Date().toISOString();

  const frames = new FrameStream(
    () => runtime.device(),
    () => !runtime.policy.paused(),
    { intervalMs: Math.round(1000 / fps) },
  );

  const sseClients = new Set<ServerResponse>();
  const status = (): StatusPayload => {
    const info = frames.deviceInfo;
    return {
      name: "katoptron",
      version: VERSION,
      backend: runtime.config.backend,
      mode: runtime.policy.mode,
      paused: runtime.policy.paused(),
      control,
      rate: runtime.policy.rateUsage(),
      frames: frames.stats(),
      config: runtime.configSource,
      startedAt,
      ...(info
        ? {
            device: {
              name: info.name,
              ...(info.model ? { model: info.model } : {}),
              ...(info.osVersion ? { osVersion: info.osVersion } : {}),
              screen: info.screen,
              capabilities: info.capabilities,
            },
          }
        : {}),
    };
  };

  const json = (response: ServerResponse, code: number, payload: unknown): void => {
    const body = JSON.stringify(payload);
    response.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  };

  const broadcast = (payload: unknown): void => {
    const chunk = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  runtime.events.subscribe((event) => broadcast({ type: "event", event }));

  const controlAllowed = (request: IncomingMessage): boolean => {
    if (!control) return false;
    const provided = request.headers["x-katoptron-token"];
    return typeof provided === "string" && safeEqual(provided, token);
  };

  const setPaused = async (paused: boolean): Promise<StatusPayload> => {
    const file = runtime.policy.permissions.killSwitchFile;
    if (paused) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${new Date().toISOString()} paused via monitor\n`, "utf8");
    } else {
      await rm(file, { force: true });
    }
    runtime.events.publish({
      kind: "status",
      note: paused ? "kill switch on (paused via monitor)" : "kill switch off (resumed via monitor)",
    });
    return status();
  };

  const sendFrame = (response: ServerResponse, frame: LiveFrame): void => {
    response.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(frame.png.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(frame.png);
  };

  const streamFrames = (request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, {
      "content-type": `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      "cache-control": "no-store",
      pragma: "no-cache",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });

    const writeFrame = (frame: LiveFrame): void => {
      if (response.writableEnded) return;
      response.write(`--${MJPEG_BOUNDARY}\r\nContent-Type: image/png\r\nContent-Length: ${frame.png.length}\r\n\r\n`);
      response.write(frame.png);
      response.write("\r\n");
    };

    const current = frames.latest;
    if (current) writeFrame(current);

    const release = frames.acquire();
    const unsubscribe = frames.onFrame(writeFrame);
    const done = (): void => {
      unsubscribe();
      release();
    };
    request.on("close", done);
    response.on("close", done);
    response.on("error", done);
  };

  const streamEvents = (request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    response.write("retry: 3000\n\n");
    response.write(
      `data: ${JSON.stringify({
        type: "snapshot",
        status: status(),
        events: runtime.events.recent().slice(-60),
      })}\n\n`,
    );
    sseClients.add(response);

    const keepAlive = setInterval(() => {
      if (response.writableEnded) return;
      response.write(": ping\n\n");
    }, KEEPALIVE_MS);

    const done = (): void => {
      clearInterval(keepAlive);
      sseClients.delete(response);
    };
    request.on("close", done);
    response.on("close", done);
  };

  const server = createServer((request, response) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", `http://${host}`);
        const route = url.pathname;

        if (request.method === "GET" && (route === "/" || route === "/index.html")) {
          const html = renderMonitorPage(VERSION);
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "content-security-policy":
              "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
          });
          response.end(html);
          return;
        }

        if (request.method === "GET" && route === "/health") {
          json(response, 200, {
            ok: true,
            name: "katoptron",
            version: VERSION,
            backend: runtime.config.backend,
            paused: runtime.policy.paused(),
          });
          return;
        }

        if (request.method === "GET" && route === "/status.json") {
          frames.acquire()();
          json(response, 200, status());
          return;
        }

        if (request.method === "GET" && route === "/frame.png") {
          frames.acquire()();
          const frame = frames.latest;
          if (!frame) {
            json(response, 204, { ok: false, reason: "no frame yet" });
            return;
          }
          sendFrame(response, frame);
          return;
        }

        if (request.method === "GET" && route === "/stream.mjpg") {
          streamFrames(request, response);
          return;
        }

        if (request.method === "GET" && route === "/events") {
          streamEvents(request, response);
          return;
        }

        if (request.method === "POST" && (route === "/pause" || route === "/resume")) {
          if (!controlAllowed(request)) {
            json(response, control ? 403 : 405, {
              ok: false,
              error: control
                ? "Missing or invalid x-katoptron-token header."
                : "Control is disabled.",
            });
            return;
          }
          json(response, 200, await setPaused(route === "/pause"));
          return;
        }

        json(response, 404, { ok: false, error: `No route for ${request.method} ${route}` });
      } catch (error) {
        if (!response.headersSent) {
          json(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        } else {
          response.end();
        }
      }
    })();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The monitor could not listen on ${host}:${port} (${message}). Pick another port with --monitor-port.`,
    );
  }

  const actualPort = (server.address() as AddressInfo).port;
  frames.start();

  const url = `http://${host}:${actualPort}/?t=${token}`;
  log(`katoptron monitor: ${url}`);
  log(`  watching ${runtime.config.backend} - read-only unless you open the tokenized URL`);

  return {
    host,
    port: actualPort,
    token,
    url,
    frames,
    close: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // Best effort.
        }
      }
      sseClients.clear();
      await frames.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
