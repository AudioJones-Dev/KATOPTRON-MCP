import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MockBackend } from "../backends/mock.js";
import { FlowStore, RecordingSession, runFlow } from "../core/flows.js";
import { flatten } from "../core/elements.js";

test("records a live sequence and replays it from a clean state", async () => {
  const backend = new MockBackend("Test iPhone");
  const recordingSession = await backend.open();
  const recorder = new RecordingSession(recordingSession);

  await recorder.observe();
  await recorder.tap({ label: "Notes" });
  await recorder.typeText("milk");
  const flow = recorder.toFlow("notes-search", "Open Notes and search");

  assert.equal(flow.steps.length, 2, "observe is not kept unless it asked for a screenshot");
  assert.deepEqual(flow.steps[0], {
    kind: "tap",
    target: { by: "label", value: "Notes" },
  });
  assert.deepEqual(flow.steps[1], { kind: "type", text: "milk" });

  // Replay on a fresh session: a flow must not depend on the state it was recorded in.
  const replaySession = await backend.open();
  const result = await runFlow(replaySession, flow);
  assert.equal(result.ok, true, JSON.stringify(result.steps));

  const observation = await replaySession.observe();
  const search = flatten(observation.elements).find((element) => element.identifier === "search");
  assert.equal(search?.value, "milk");
});

test("a multi-screen flow re-observes after a tap that returns no observation", async () => {
  const backend = new MockBackend("Test iPhone");
  const session = await backend.open();

  const result = await runFlow(session, {
    name: "notes-search",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [
      { kind: "tap", target: { by: "label", value: "Notes" } },
      { kind: "tap", target: { by: "label", value: "Search" } },
      { kind: "type", text: "milk" },
      { kind: "expectText", text: "Groceries" },
    ],
  });

  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.deepEqual(
    result.steps.map((step) => step.ok),
    [true, true, true, true],
  );
});

test("a flow that cannot find its target fails at the right step", async () => {
  const backend = new MockBackend("Test iPhone");
  const session = await backend.open();

  const result = await runFlow(session, {
    name: "broken",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [
      { kind: "tap", target: { by: "label", value: "Nonexistent" } },
      { kind: "tap", target: { by: "label", value: "Settings" } },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 0);
  assert.equal(result.steps.length, 1, "execution stops at the failing step");
});

test("expectText verifies the screen instead of assuming", async () => {
  const backend = new MockBackend("Test iPhone");
  const session = await backend.open();

  const good = await runFlow(session, {
    name: "expect-good",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [{ kind: "expectText", text: "Settings" }],
  });
  assert.equal(good.ok, true);

  const bad = await runFlow(session, {
    name: "expect-bad",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [{ kind: "expectText", text: "Spotify" }],
  });
  assert.equal(bad.ok, false);
  assert.match(bad.steps[0]?.message ?? "", /Expected to see/);
});

test("flows persist to disk and reload", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "katoptron-flows-"));
  const store = new FlowStore(path.join(dir, "flows"));
  const now = new Date().toISOString();
  const file = await store.save({
    name: "Demo Flow!",
    createdAt: now,
    updatedAt: now,
    steps: [{ kind: "key", key: "home" }],
  });

  assert.match(file, /Demo-Flow\.json$/);
  const names = await store.list();
  assert.deepEqual(names, ["Demo-Flow"]);
  const loaded = await store.load("Demo-Flow");
  assert.deepEqual(loaded.steps[0], { kind: "key", key: "home" });
  await assert.rejects(() => store.load("missing"), /No flow named/);
});
