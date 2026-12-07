# Design

This document explains why katoptron is shaped the way it is. It is written for someone who will maintain it, extend it to another device, or decide whether to trust it with their phone.

## 1. The gap

[`mirroir-mcp`](https://github.com/jfarcand/mirroir-mcp) gives an MCP client control of an iPhone through Apple's **iPhone Mirroring** window on macOS: capture the window, map clicks into it, type into it. That is a clean design because macOS does the hard part — it already has an authenticated, low-latency channel to the phone.

Windows has no iPhone Mirroring. There is no supported Apple channel that both *shows* the phone and *accepts* synthetic input. So the problem splits in two:

- **Observation** is solved: `go-ios` (and `pymobiledevice3`, `libimobiledevice`) can pull a DVT screenshot over USB on Windows with no developer account.
- **Input** is not solved by a cable. iOS does not expose touch injection to a host. The only supported mechanism on a non-jailed device is an **XCTest runner on the phone** — WebDriverAgent — which the host drives over HTTP. WDA must be signed and installed like an app, and it must be running.

katoptron is built around that asymmetry rather than hiding it. It presents one device abstraction; under it, observation may work while mutation does not, and the server says so in plain language.

## 2. Goals and non-goals

**Goals**

1. One MCP server that drives a real iPhone from Windows, with the same observe → act → observe loop as mirroir.
2. Never overstate capability. If WDA is absent, report read-only; if a flow step cannot run, fail that step with the reason.
3. Make the dangerous parts explicit: a policy engine, confirmation tokens, blocked apps, an audit trail.
4. Turn exploration into replay: record a sequence, re-run it later with no model and no prompts.
5. Work without hardware so the project can be developed, tested and demoed on any machine.

**Non-goals**

- Jailbreak-only tricks, private `hid` injection, or anything that requires disabling platform security.
- Beating DRM, bypassing lock screens, or automating apps the user does not own.
- A general Appium replacement. The WDA client is deliberately narrow.
- A hosted service. Everything runs locally, next to the phone.

## 3. Architecture

```
┌────────────────────────────────────────────────────────────┐
│ MCP client (Claude Desktop, Codex, Cursor, scripts)        │
└───────────────▲────────────────────────────▲───────────────┘
                │ stdio / Streamable HTTP    │
┌───────────────┴────────────────────────────┴───────────────┐
│ src/mcp                                                     │
│   server.ts   transport, instructions, lifecycle            │
│   tools.ts    18 tools: schema, formatting, error text      │
│   runtime.ts  one device + one policy + one audit log       │
└───────────────▲────────────────────────────▲───────────────┘
                │ DeviceSession              │ Policy.enforce
┌───────────────┴────────────┐   ┌───────────┴───────────────┐
│ src/backends               │   │ src/core                  │
│   ios-usb  go-ios + WDA    │   │   policy, audit, flows,   │
│   vibeview CLI             │   │   elements, xcui, notes,  │
│   mock     in-memory phone │   │   config, registry        │
└────────────────────────────┘   └───────────────────────────┘
```

Everything above `DeviceSession` is device-agnostic. Everything below it is allowed to know about USB, HTTP or a CLI. There is exactly one place where policy is enforced (`KatoptronRuntime.guard`) and one place where a backend is chosen (`resolveBackend`).

A tool call travels:

```
tools/call → tools.ts handler → runtime.guard → policy.evaluate
                                            → session.<action>
                                            → audit.write
           ← formatted text/image
```

`guard` is the choke point: it evaluates policy, runs the action, and appends one audit record whatever happened (ok, denied, needs-confirm, error). A new tool that forgets `guard` is the only way to bypass auditing, which makes that review trivial.

## 4. The device contract

```ts
interface DeviceSession {
  describe(): Promise<DeviceInfo>;          // backend, name, OS, screen, capabilities
  observe(opts?): Promise<Observation>;     // tree + optional screenshot
  screenshot(opts?): Promise<ScreenshotResult>;
  tap / longPress / swipe / scroll / typeText / pressKey / launchApp / alert
  close(): Promise<void>;
}
```

`DeviceInfo.capabilities` is the honest answer to "what works right now", not "what the backend supports in theory". The iOS backend computes it from the live WDA probe: no WDA means `["observe.screenshot"]` and every action throws `UnsupportedCapabilityError` with the setup step that is missing.

`ActionOutcome.changed` exists because "the tap succeeded" and "the screen changed" are different claims. WDA cannot cheaply diff frames, so the real backend says `unknown`. The mock knows, and says `screen`. The model is told to re-observe rather than trust an optimistic message.

## 5. Observation: two sources of truth

An `Observation` carries:

- `elements` — a tree with observation-scoped refs (`@e1`…), frames in **points**, role/label/value/identifier/visibility.
- `source` — `wda-xml`, `vibeview-tree`, `mock` or `none`.
- optional `screenshot` — PNG, with pixel dimensions.
- `screen` — point dimensions.

**Tree vs pixels.** The tree is cheap in tokens and gives exact labels and identifiers, but it lies about appearance: SwiftUI often renders a button as a container with no text, blended views overlap, colours and states are absent. The screenshot is the truth about appearance but costs ~1–2k tokens and has no semantics. The tool descriptions and server instructions tell the model which one to use for which question. `device_observe` returns the tree; `device_screenshot` returns pixels; `device_observe { screenshot: true, inline_image: true }` returns both once.

**Refs are observation-scoped.** `assignRefs` numbers the tree depth-first at capture time. A ref is only valid against the observation that produced it. `resolveTapTarget` throws `StaleRefError` when a ref is missing or hidden, rather than tapping wherever that number now points. This is the single most important safety property of the action layer: after the screen changes, refs are deliberately useless and the model must look again.

**Two coordinate spaces.** WDA taps in points; screenshots are pixels (2x/3x). An agent that measures a button on the screenshot will produce a point outside the point space. `scalePointToScreen` detects that (x/y beyond the screen) and maps it back through the last known screenshot size. This is a heuristic, not a unit system: it only fires for coordinates that cannot be points, and it is covered by a test.

**Token budget.** `compactTree` caps elements (default 200, configurable) and prints one line per element with indentation, ref, role, label, value, id, frame and flags. The full JSON tree is never sent to the model by default; `observe --json` and the library API keep it available programmatically.

## 6. Finding things, and flows that survive

Finding an element is a scored search, not an exact match: exact label > exact identifier > exact value > prefix > substring > any field, with actionable elements boosted and containers penalised. `device_find` exposes the matches; taps can target a ref, a label, or a point.

A **flow** is a JSON array of steps:

```json
{ "kind": "tap", "target": { "by": "label", "value": "Notes" } }
{ "kind": "type", "text": "milk" }
{ "kind": "expectText", "text": "Groceries" }
```

Key decisions:

1. **Locators, not refs.** The recorder converts a ref into a label (or a point when the element has no text) before saving. A flow recorded in one session replays in another; the test suite records on one mock session and replays on a fresh one.
2. **Re-resolve every step.** `runFlow` observes before a locator step and resolves against that fresh tree, so a flow survives minor layout changes and never depends on stale refs.
3. **Verification is a step.** `expectText` fails the flow if the text is absent. Flows that only act are hopeful; flows that assert are tests.
4. **A guard per step.** `runFlow` accepts a `guard` callback, and the MCP layer passes one, so a replayed flow is subject to the same policy, rate limit and audit as live actions. Replay is not a policy bypass.
5. **Stop at the first failure**, with the step index and an optional screenshot of the failure screen.

`flow_run` needs no model at all. That is the point: exploration is expensive, replay is cheap and deterministic.

## 7. Policy and audit

The policy engine answers one question per action: allow, deny, or confirm. It is data (`permissions.json`), merged over defaults, and evaluated before the device is touched.

- **Modes.** `read_only` denies every mutating action; `act` allows interaction but requires confirmation for app launches; `full` also allows launches without asking.
- **Blocked apps** are checked before the mode override, so `full` cannot open Wallet.
- **Guarded text** matches secrets (password/passphrase/seed phrase, 6-digit codes, `sk-…` keys) and turns typing into a confirmation request.
- **Rate limit** is a sliding 60-second window over mutating actions, enforced in the same pass.
- **Kill switch** is a file (`PAUSED`) checked first; while it exists even observation is refused, so an operator can stop a run mid-flight without editing config.
- **Tokens** are salted SHA-256 prefixes over the canonical action + args + text + bundle id. Reusing a token for different text fails. Tokens are per-process (the salt is random per run), which is deliberate: a token should not outlive the session that asked for it.
- **Audit** is append-only JSONL, one line per call, with duration, outcome, redacted args and — for typed text — only length and a 16-hex-char digest. Writes are serialised through a promise queue and failures are swallowed so auditing can never break the action it describes.

The audit log is not tamper-proof against someone with write access to the filesystem. It is a record for the operator, not evidence against the operator.

## 8. MCP transports

- **stdio** is the default and what desktop clients use. `serveStdio` connects a `McpServer`, installs SIGINT/SIGTERM/stdin-close handlers, and closes the device session.
- **Streamable HTTP** (`serve --http`) exists for clients that are not on the same machine. It is deliberately **stateless**: a fresh `McpServer` + transport per request, no session id, sharing the one `KatoptronRuntime`. That keeps the device session and policy state consistent, and avoids a half-supported resumable stream. `GET /health` reports the backend without touching the device.

There is no multi-device routing in 0.1.0. One process owns one phone. Two clients can talk to the same server (and therefore the same phone); the policy rate limit is the only thing serialising them. If you need two phones, run two servers with different configs and state dirs.

## 8a. Live monitor

The monitor is a loopback HTTP server started by `serve --monitor`, `katoptron monitor`, or `monitor.enabled`. It serves a self-contained page with an MJPEG stream, an SSE feed of guarded calls, and token-gated pause/resume.

Design choices worth stating:

- **Same process as the MCP server.** WDA supports one useful session; a separate process would race the MCP server for it. Sharing the runtime means one device session, one policy, one audit trail.
- **Demand-driven capture.** A `FrameStream` captures only while a viewer is connected (plus a 10-second grace), deduplicates identical PNGs, and backs off when a capture is slower than the target interval. A still screen costs one capture cycle and no traffic.
- **Capture is outside `guard`.** A 2 fps view would otherwise write 7,200 audit rows an hour. Capture still respects the kill switch via `shouldCapture`, and the feed only reports guarded actions, not frames.
- **The live feed is not the record.** `runtime.events` is a 100-event ring buffer for display. `audit.jsonl` stays the durable log, and both apply the same typed-text redaction.
- **Viewing implies trust.** The stream is unauthenticated on loopback; the token gates control only. The page renders device data with `textContent` and a strict CSP, and there is deliberately no touch-through: input goes through MCP tools or not at all.

## 9. Failure design

Errors are classes (`KatoptronError` with `code`, `message`, `hint`) and the tool layer renders them as actionable text, never a stack trace:

| Situation | What the agent sees |
| --- | --- |
| No go-ios, no WDA | `backend_unavailable` + install steps |
| USB phone, no WDA | `unsupported_capability` + Developer Mode/WDA steps, read-only still works |
| Ref from an old screen | `stale_ref` + "call device_observe again" |
| Policy says no | `policy_denied` + which mode/rule |
| Secret-looking text | `needs_confirmation` + the token and what to ask the user |
| Flow step fails | step index, message, optional screenshot; execution stops |

The `doctor` command probes every backend and prints per-check hints. It exits non-zero when the selected backend is unusable, so it works in CI.

## 10. Alternatives considered

**Appium.** The most complete solution, and WDA is its iOS engine. Rejected as the substrate because it adds a server, drivers, plugins and a second capability model for one HTTP endpoint; and because its process model makes "which device is this session on" harder to reason about. katoptron's WDA client can still point at an Appium-managed WDA (`KATOPTRON_WDA_URL`).

**libimobiledevice / pymobiledevice3.** Both are credible on Windows for device info, screenshots and taps *on some iOS versions*. Touch injection via `hid` is limited and version-fragile, and it is not the supported path. `go-ios` is used for screenshots because it is a single static binary that works on Windows; nothing stops a future screenshot backend based on pymobiledevice3.

**Jailbreak / TrollStore.** Would make input easy and is out of scope: it requires weakening the device, and a tool aimed at ordinary users cannot assume it.

**BLE HID.** An iPhone can pair with a Bluetooth keyboard, and iOS 17+ has Full Keyboard Access, which can move focus and activate controls with keys only. That is a genuine input path with no developer account — but it is keyboard navigation, not touch, and it is slow and app-dependent. It is a documented future route (see [roadmap](docs/roadmap.md)), not an implementation pretending to be touch.

**VibeView as the primary.** It is a cloud device running a build you upload, not the user's phone. It also cannot launch arbitrary apps. Useful for app-specific flows and CI; wrong for "drive my iPhone".

**Screen-scraping iPhone Mirroring on Windows via a VM.** Requires macOS; the whole reason this project exists.

## 11. Testing

- `policy.test.ts` — mode matrix, blocked apps, secret patterns, token binding, rate limit, kill switch.
- `elements.test.ts` — WDA XML parsing (entities, wrapper tags, hidden elements), ref assignment, label/point resolution, stale refs, compaction, pixel→point mapping.
- `wda.test.ts` — a **fake WDA HTTP server** asserts the exact endpoints and JSON bodies for session creation, source, taps, drags, keys, buttons and alerts; one test proves an unreachable endpoint produces a typed, actionable error.
- `flows.test.ts` — record on one mock session, replay on a fresh one; failing step index; `expectText`; disk persistence.
- `monitor.test.ts` — health/status/frame on the mock backend, token-gated pause and resume flipping the real kill switch, a paused monitor denying the next guarded action, and the live event feed redacting typed text.
- `config.test.ts` / `version.test.ts` — UTF-8 BOM config files load, monitor defaults are off and loopback, and `package.json` matches the version the server reports.

What is *not* covered: a physical iPhone. The code is written against the documented go-ios and WDA APIs, but protocol drift between WDA versions is real. The first field run should start with `katoptron doctor`, then `shot`, then a single tap. See "Known gaps".

## 12. Known gaps

1. **WDA is the bottleneck.** No WDA, no input. This is a platform constraint, not a bug to fix later.
2. **No screenshot-diff verification.** `changed` is `unknown` on real hardware. A cheap perceptual hash could improve this.
3. **No multi-touch / pinch.** WDA supports multi-finger gestures; the client does not expose them yet.
4. **No keyboard-layout awareness.** `typeKeys` sends text, not key scancodes; apps with custom inputs may behave differently.
5. **VibeView integration is best-effort.** Its CLI output is new and not versioned for third parties; the normaliser is tolerant but unproven against every release. It is marked as such in `doctor`.
6. **HTTP transport is stateless and unauthenticated.** Bind it to localhost (the default) or put it behind a proxy that authenticates. It grants full device control to anyone who can reach `/mcp`.
7. **Audit redaction is pattern-based.** Text that looks ordinary is logged as a hash, but the audit also records labels and coordinates, which can themselves be sensitive.
8. **The monitor stream is unauthenticated.** Only control is token-gated. It is loopback-only by default and the docs say not to expose it, but a local process can watch the screen.
9. **The monitor cannot approve.** Confirmation tokens still go to the model; the page can pause but not consent. MCP elicitation is the fix.
10. **Frame deduplication is byte equality.** An animation is a new frame every capture, so a busy screen costs the full configured fps; there is no perceptual hash and no H.264.

Deployment gaps — signing, config discovery, one-session-per-device, publishing — are tracked separately in [docs/deployment.md](docs/deployment.md), because they are about installing this thing rather than designing it.

## 13. Extension points

- **New backend**: implement `DeviceBackend` + `DeviceSession`, add it to `BackendName`, `registry.ts`, `config.ts`, and `doctor`. The MCP layer needs no change.
- **New tool**: add a `registerTool` call in `tools.ts`, route mutations through `runtime.guard`, and give it an honest `description`.
- **New flow step**: extend `FlowStep` and `runFlow`; recording is automatic only if `RecordingSession` also records it.
- **Policy**: add a field to `Permissions` with a default, merge it in `Policy.fromFile`, and document it in `docs/security.md`.
