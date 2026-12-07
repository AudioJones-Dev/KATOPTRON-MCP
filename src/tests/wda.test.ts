import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WdaClient } from "../backends/wda.js";
import { parseXcuiSource } from "../core/xcui.js";

const SOURCE_XML = `<AppiumAUT><XCUIElementTypeApplication name="Notes" label="Notes" x="0" y="0" width="390" height="844">
<XCUIElementTypeTextField name="search" label="Search" x="16" y="96" width="358" height="40"/>
</XCUIElementTypeApplication></AppiumAUT>`;

interface Call {
  method: string;
  path: string;
  body: unknown;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

async function withFakeWda(
  run: (client: WdaClient, calls: Call[]) => Promise<void>,
): Promise<void> {
  const calls: Call[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const body = await readBody(request);
      const url = request.url ?? "/";
      calls.push({ method: request.method ?? "GET", path: url, body });

      const send = (payload: unknown): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ value: payload, sessionId: "sess-1" }));
      };

      if (url === "/status") {
        send({ ready: true, message: "WDA ready", os: { version: "18.1" }, device: "iPhone 15" });
        return;
      }
      if (url === "/session" && request.method === "POST") {
        send({ sessionId: "sess-1", capabilities: {} });
        return;
      }
      if (url.endsWith("/source")) {
        send(SOURCE_XML);
        return;
      }
      if (url.endsWith("/screenshot")) {
        send(Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
        return;
      }
      if (url.endsWith("/alert/text")) {
        send("Allow notifications?");
        return;
      }
      if (url.endsWith("/wda/alert/buttons")) {
        send(["Allow", "Don't Allow"]);
        return;
      }
      send({});
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(new WdaClient(`http://127.0.0.1:${port}`, 5_000), calls);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("reads status and opens exactly one session", async () => {
  await withFakeWda(async (client, calls) => {
    const status = await client.status();
    assert.equal(status.ready, true);
    assert.equal(status.osVersion, "18.1");

    await client.source();
    await client.source();
    const sessions = calls.filter((call) => call.path === "/session");
    assert.equal(sessions.length, 1, "the session is reused");
    assert.equal(client.currentSessionId, "sess-1");
  });
});

test("sends taps, drags and keys to the right endpoints", async () => {
  await withFakeWda(async (client, calls) => {
    await client.tap({ x: 195.4, y: 142.6 });
    await client.drag({ x: 10, y: 20 }, { x: 30, y: 40 }, 400);
    await client.typeKeys("hello");
    await client.pressButton("home");

    const tap = calls.find((call) => call.path.endsWith("/wda/tap/0"));
    assert.deepEqual(tap?.body, { x: 195, y: 143 });

    const drag = calls.find((call) => call.path.endsWith("/wda/dragfromtoforduration"));
    assert.deepEqual(drag?.body, { fromX: 10, fromY: 20, toX: 30, toY: 40, duration: 0.4 });

    const keys = calls.find((call) => call.path.endsWith("/wda/keys"));
    assert.deepEqual(keys?.body, { value: ["hello"] });

    const button = calls.find((call) => call.path.endsWith("/wda/pressButton"));
    assert.deepEqual(button?.body, { name: "home" });
  });
});

test("parses the source endpoint into a usable tree", async () => {
  await withFakeWda(async (client) => {
    const xml = await client.source();
    const parsed = parseXcuiSource(xml);
    assert.deepEqual(parsed.screen, { width: 390, height: 844 });
    assert.equal(parsed.elements[0]?.children[0]?.label, "Search");
  });
});

test("reads alert text and buttons", async () => {
  await withFakeWda(async (client) => {
    const alert = await client.alertInfo();
    assert.equal(alert.text, "Allow notifications?");
    assert.deepEqual(alert.buttons, ["Allow", "Don't Allow"]);
  });
});

test("an unreachable endpoint produces an actionable error", async () => {
  const client = new WdaClient("http://127.0.0.1:1", 1_000);
  await assert.rejects(() => client.status(), (error: Error & { code?: string; hint?: string }) => {
    assert.equal(error.code, "wda_unreachable");
    assert.match(error.message, /not reachable/);
    assert.match(error.hint ?? "", /docs\/setup-ios-usb/);
    return true;
  });
});
