import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { IosUsbSession } from "../backends/ios-usb.js";

const SOURCE_XML = `<AppiumAUT><XCUIElementTypeApplication name="Home" label="Home" x="0" y="0" width="390" height="844">
<XCUIElementTypeButton name="settings" label="Settings" x="16" y="120" width="358" height="44"/>
</XCUIElementTypeApplication></AppiumAUT>`;

async function withWda(run: (url: string, calls: string[]) => Promise<void>): Promise<void> {
  const calls: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      for await (const _ of request) void _;
      const url = request.url ?? "/";
      calls.push(`${request.method} ${url}`);
      const send = (payload: unknown): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ value: payload, sessionId: "sess-1" }));
      };
      if (url === "/status") {
        send({ ready: true, message: "ready", os: { version: "18.1" }, device: "iPhone 14" });
        return;
      }
      if (url === "/session") {
        send({ sessionId: "sess-1" });
        return;
      }
      if (url.endsWith("/source")) {
        send(SOURCE_XML);
        return;
      }
      send({});
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, calls);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function configFor(wdaUrl: string) {
  return {
    goIosPath: "ios",
    wdaUrl,
    screenshotTimeoutMs: 5_000,
  };
}

test("a session started without WDA picks it up when it appears", async () => {
  await withWda(async (url, calls) => {
    const session = new IosUsbSession(configFor(url), {
      goIosFound: true,
      goIosVersion: "1.0.0",
      devices: ["00008110-000000000000001E"],
    });

    const before = await session.describe();
    assert.deepEqual(before.capabilities, ["observe.screenshot"]);
    assert.equal(before.detail?.["mode"], "observe only");

    const outcome = await session.tap({ x: 20, y: 30 });
    assert.equal(outcome.ok, true);
    assert.ok(calls.some((call) => call.includes("/wda/tap/0")), calls.join("\n"));

    const after = await session.describe();
    assert.ok(after.capabilities.includes("act.tap"));
    assert.equal(after.detail?.["mode"], "observe + act");
    assert.equal(after.name, "iPhone 14");
    assert.equal(after.osVersion, "18.1");
  });
});

test("without WDA, acting fails with the setup step instead of guessing", async () => {
  const session = new IosUsbSession(configFor("http://127.0.0.1:1"), {
    goIosFound: true,
    devices: ["00008110-000000000000001E"],
  });

  await assert.rejects(
    () => session.tap({ ref: "@e2" }),
    (error: Error & { code?: string; hint?: string }) => {
      assert.equal(error.code, "unsupported_capability");
      assert.match(error.message, /cannot do tapping/);
      assert.match(error.hint ?? "", /WebDriverAgent/);
      assert.match(error.hint ?? "", /setup-ios-usb/);
      return true;
    },
  );
});
