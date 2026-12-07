# Backends

One process talks to one device. Which device is a config choice, and the choice is allowed to fail loudly.

```json
{ "backend": "auto" }   // ios-usb, then vibeview — never mock
{ "backend": "ios-usb" } // your iPhone over USB
{ "backend": "vibeview" }
{ "backend": "mock" }
```

`auto` probes `ios-usb` first, then `vibeview`, and stops at the first that reports available. It deliberately does **not** fall back to `mock`: an agent that thinks it is driving your phone while it drives a stub is worse than an error.

## Capability matrix

| Capability | ios-usb, no WDA | ios-usb, WDA | vibeview | mock |
| --- | --- | --- | --- | --- |
| `observe.screenshot` | yes | yes | yes | yes |
| `observe.tree` | no | yes | yes | yes |
| `act.tap` | no | yes | yes | yes |
| `act.longPress` | no | yes | element refs only | yes |
| `act.swipe` / `act.scroll` | no | yes | yes | accepted, no visual effect |
| `act.type` | no | yes | yes | into the focused field |
| `act.key` | no | home, lock, enter | passthrough to CLI | all, limited effect |
| `act.alert` | no | yes | yes | always "no alert" |
| `app.launch` | no | yes | **no** | 4 built-in apps |

`device_status` reports the live capability list, not this table.

## `ios-usb`

The real thing: an iPhone on a Windows machine.

- **Observation** goes through WebDriverAgent when it is ready (tree + screenshot). Without WDA, screenshots use `go-ios screenshot` over USB. Two code paths, chosen at runtime.
- **Input** is WDA's HTTP API: `/wda/tap/0`, `/wda/touchAndHold`, `/wda/dragfromtoforduration`, `/wda/keys`, `/wda/pressButton`, `/wda/apps/launch`, alert endpoints. See `src/backends/wda.ts` for the endpoint notes.
- **Session** (`POST /session`) is opened lazily on the first action and deleted on shutdown. If WDA restarts and the server returns `invalid session id`, the client surfaces an actionable error; observing again opens a new session.
- **Degradation**: if WDA is absent, `capabilities` is `["observe.screenshot"]` and every action throws `UnsupportedCapabilityError` naming the setup step. `doctor` still shows the phone as partially usable.
- **Multiple phones**: set `backends.ios-usb.udid` to choose one. With several connected and no UDID, `go-ios list` returns several and screenshot commands may be ambiguous.

```json
{
  "backends": {
    "ios-usb": {
      "goIosPath": "ios",
      "wdaUrl": "http://127.0.0.1:8100",
      "udid": "00008110-000000000000001E",
      "screenshotTimeoutMs": 20000
    }
  }
}
```

Setup: [setup-ios-usb.md](setup-ios-usb.md).

## `vibeview`

A cloud iPhone running an app you upload, driven through the VibeView CLI.

- **Session model**: attach with `sessionId`, or let katoptron run `vibeview dev --detach --json` and read `session_id` from the event stream. A detached session is intentionally **not** stopped on `close()` — otherwise the next tool call would lose the device state.
- **Tree**: `vibeview ui-tree --json`. The normaliser accepts several common node shapes (`children`/`elements`/`nodes`, array or object frames, string frames like `{{0, 0}, {390, 844}}`) and keeps the CLI's own `@refs` for taps.
- **Actions**: `tap`, `long-press`, `swipe`, `scroll`, `type`, `press`, `drag`, `alert`, `screenshot`.
- **No `app.launch`**: a session runs one uploaded build. `device_launch_app` throws with an explanation instead of pretending.
- **Unproven against every release**: the CLI is new and its JSON contract is not a public standard. `probe()` checks `--version` and `whoami --json`, and the normaliser is defensive, but treat it as best-effort.

```json
{
  "backends": {
    "vibeview": {
      "command": "vibeview",
      "sessionId": "optional-existing-session",
      "app": "optional/path/to/build",
      "platform": "ios",
      "waitForSessionMs": 180000
    }
  }
}
```

Details: [vibeview.md](vibeview.md).

## `mock`

An in-memory iPhone with five screens: Home, Settings → General, Mail, Notes. It supports navigation, typing into Notes' search field, and a handful of launchable apps.

Why it is not a throwaway stub:

- It implements the full `DeviceSession` contract, so policy, audit, refs, flows, screenshots and the MCP layer are exercised for real.
- It produces actual PNGs (a tiny built-in encoder, no native image dependency), so `inline_image` and file writing are tested.
- It is deterministic, which makes it usable in tests and demos.
- It is the recommended first run for anyone evaluating the project before touching hardware.

It is not the real thing: no real apps, no real UI, gestures have no visual effect.

```json
{ "backends": { "mock": { "deviceName": "Mock iPhone" } } }
```

## Adding a backend

1. Add the name to `BackendName` and `BACKEND_NAMES` in `src/core/types.ts`.
2. Add its config shape to `KatoptronConfig` + `DEFAULT_CONFIG` in `src/core/config.ts`.
3. Implement `DeviceBackend` (`probe`, `open`) and `DeviceSession` in `src/backends/`.
4. Register it in `src/core/registry.ts` and export it from `src/index.ts`.
5. Teach `doctor` about it (it iterates `BACKEND_NAMES`, so this may be automatic).
6. Document its capability matrix here, honestly.

The MCP layer, policy, audit and flows need no changes. That is the point of the abstraction.

## Choosing

| You want | Use |
| --- | --- |
| Your own apps, messages, settings | `ios-usb` |
| A repeatable demo with no hardware | `mock` |
| CI or app-specific flows on a clean device | `vibeview` |
| Screenshots only, no developer setup | `ios-usb` without WDA |
| Both a real phone and a cloud device at once | two server processes, two configs and state dirs |
