import assert from "node:assert/strict";
import test from "node:test";
import { parseXcuiSource } from "../core/xcui.js";
import { assignRefs, compactTree, findElements, flatten, resolveTapTarget, scalePointToScreen } from "../core/elements.js";
import type { Observation } from "../core/types.js";

const SOURCE = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Settings" label="Settings" enabled="true" visible="true" x="0" y="0" width="390" height="844">
    <XCUIElementTypeWindow type="XCUIElementTypeWindow" enabled="true" visible="true" x="0" y="0" width="390" height="844">
      <XCUIElementTypeOther type="XCUIElementTypeOther" enabled="true" visible="true" x="0" y="0" width="390" height="844">
        <XCUIElementTypeButton type="XCUIElementTypeButton" name="general" label="General" enabled="true" visible="true" x="16" y="120" width="358" height="44"/>
        <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="wifi" label="Wi-Fi" value="Home &amp; Office" enabled="true" visible="true" x="16" y="180" width="358" height="44"/>
        <XCUIElementTypeButton type="XCUIElementTypeButton" name="hidden" label="Hidden thing" enabled="false" visible="false" x="0" y="0" width="1" height="1"/>
      </XCUIElementTypeOther>
    </XCUIElementTypeWindow>
  </XCUIElementTypeApplication>
</AppiumAUT>`;

test("parses a WDA page source into a tree", () => {
  const parsed = parseXcuiSource(SOURCE);

  assert.equal(parsed.elements.length, 1, "the AppleTUT wrapper is transparent");
  const root = parsed.elements[0];
  assert.equal(root?.role, "application");
  assert.equal(root?.label, "Settings");
  assert.deepEqual(parsed.screen, { width: 390, height: 844 });

  const all = flatten(parsed.elements);
  const general = all.find((element) => element.label === "General");
  assert.ok(general);
  assert.deepEqual(general.frame, { x: 16, y: 120, width: 358, height: 44 });
  assert.equal(general.depth, 3);

  const wifi = all.find((element) => element.label === "Wi-Fi");
  assert.equal(wifi?.value, "Home & Office", "entities are decoded");

  const hidden = all.find((element) => element.label === "Hidden thing");
  assert.equal(hidden?.visible, false);
  assert.equal(hidden?.enabled, false);
});

test("assigns stable refs in depth-first order", () => {
  const parsed = parseXcuiSource(SOURCE);
  assignRefs(parsed.elements);
  const refs = flatten(parsed.elements).map((element) => element.ref);
  assert.deepEqual(refs, ["@e1", "@e2", "@e3", "@e4", "@e5", "@e6"]);
});

test("finds and resolves targets", () => {
  const parsed = parseXcuiSource(SOURCE);
  const observation: Observation = {
    backend: "ios-usb",
    deviceId: "test",
    capturedAt: new Date().toISOString(),
    screen: parsed.screen,
    source: "wda-xml",
    elements: assignRefs(parsed.elements),
  };

  const matches = findElements(observation, "general");
  assert.equal(matches[0]?.element.label, "General");

  const resolved = resolveTapTarget(observation, { label: "General" });
  assert.deepEqual(resolved.point, { x: 195, y: 142 });

  assert.throws(() => resolveTapTarget(observation, { ref: "@e99" }), /no longer on screen/);
});

test("compact tree stays small and readable", () => {  const parsed = parseXcuiSource(SOURCE);
  const observation: Observation = {
    backend: "ios-usb",
    deviceId: "test",
    capturedAt: new Date().toISOString(),
    screen: parsed.screen,
    source: "wda-xml",
    elements: assignRefs(parsed.elements),
  };

  const tree = compactTree(observation, { maxElements: 3 });
  assert.match(tree.text, /screen 390x844/);
  assert.match(tree.text, /General/);
  assert.equal(tree.truncated, true);
  assert.match(tree.text, /more element/);
});

test("screenshot pixel coordinates map back into point space", () => {
  const screen = { width: 390, height: 844 };
  const pixels = { width: 1170, height: 2532 };

  // Coordinates already inside the point space are left alone.
  assert.deepEqual(scalePointToScreen({ x: 195, y: 142 }, screen, pixels), { x: 195, y: 142 });
  // A coordinate measured on the 3x screenshot is scaled down instead of tapping off-screen.
  assert.deepEqual(scalePointToScreen({ x: 585, y: 1266 }, screen, pixels), { x: 195, y: 422 });
  // Without a known screenshot size there is nothing to scale against.
  assert.deepEqual(scalePointToScreen({ x: 585, y: 1266 }, screen), { x: 585, y: 1266 });
});
