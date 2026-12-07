import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools } from "./tools.js";
import type { KatoptronRuntime } from "./runtime.js";
import { VERSION } from "../core/version.js";
import { startMonitor, type MonitorHandle, type MonitorOptions } from "../monitor/server.js";

const INSTRUCTIONS = `katoptron gives you a real iPhone.

The loop:
1. device_status — which device, what it can do, what the policy allows.
2. device_observe — the screen as a compact element tree with @refs. Refs are only valid for this observation.
3. Act with device_tap / device_type / device_swipe / device_scroll / device_key, using the refs.
4. Observe again when the screen changed and you need new refs.

Rules that matter:
- Read before you act. An alert or a keyboard can be covering what you expect.
- Never type passwords, one-time codes or seed phrases. Ask the user to type them on the phone instead.
- Ask before anything that sends, posts, pays, deletes or calls someone.
- Screenshots are the only source of truth for appearance; the tree has no colour or layout.
- If a ref is refused as stale, observe again rather than guessing coordinates.
- Record a sequence you will repeat: flow_record_start, do it, flow_record_stop. Replay it with flow_run, which needs no model.
- The operator may be watching a live monitor and can pause at any time. If calls start failing because the kill switch is on, stop and ask rather than retrying.`;

export interface ServeOptions {
  host: string;
  port: number;
  /** Start the live monitor alongside the MCP endpoint. */
  monitor?: MonitorOptions;
}

export function createMcpServer(runtime: KatoptronRuntime): McpServer {
  const server = new McpServer(
    { name: "katoptron", version: VERSION },
    {
      instructions: INSTRUCTIONS,
      capabilities: { tools: {} },
    },
  );
  registerTools(server, runtime);
  return server;
}

/**
 * The monitor is supervision. A busy port must not take the MCP server down
 * with it, so a failed start is reported and the tools keep working.
 */
async function startMonitorSafely(
  runtime: KatoptronRuntime,
  options: MonitorOptions | undefined,
): Promise<MonitorHandle | undefined> {
  if (!options) return undefined;
  try {
    return await startMonitor(runtime, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`katoptron monitor did not start: ${message}\n`);
    return undefined;
  }
}

/** MCP over stdio: how Claude Desktop, Codex, Claude Code and friends launch it. */
export async function serveStdio(
  runtime: KatoptronRuntime,
  options: { monitor?: MonitorOptions } = {},
): Promise<void> {
  const server = createMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // The monitor shares this process on purpose: a second process would open a
  // second WDA session and lose to the first.
  const monitor = await startMonitorSafely(runtime, options.monitor);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      if (monitor) await monitor.close();
      await runtime.close();
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
}

async function readJsonBody(request: IncomingMessage, limitBytes = 8 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("Request body too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

/**
 * MCP over Streamable HTTP, stateless: one server instance per request sharing
 * the same device session. Handy when the MCP client runs elsewhere (a phone,
 * another machine, a container).
 */
export async function serveHttp(runtime: KatoptronRuntime, options: ServeOptions): Promise<void> {
  const httpServer = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

    if (url.pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        name: "katoptron",
        version: VERSION,
        backend: runtime.config.backend,
      });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(response, 404, { error: "not found", hint: "The MCP endpoint is /mcp." });
      return;
    }

    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" });
      response.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: `Parse error: ${String(error)}` },
        id: null,
      });
      return;
    }

    const server = createMcpServer(runtime);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    response.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: `Internal error: ${String(error)}` },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(options.port, options.host, () => resolve());
  });

  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  process.stderr.write(
    `katoptron ${VERSION} listening on http://${options.host}:${port}/mcp\n`,
  );

  const monitor = await startMonitorSafely(runtime, options.monitor);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    if (monitor) await monitor.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await runtime.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
