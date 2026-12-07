# katoptron

An MCP server that lets an AI agent drive **a real iPhone from a Windows PC**.

`katoptron` gives a model the same loop a person uses: look at the screen, tap what it sees, type, swipe, read what changed — plus record a sequence once and replay it later without a model in the loop. A live monitor lets you watch the phone while the agent works, and pull the kill switch.

It is a Windows-first reimplementation of the idea behind [`jfarcand/mirroir-mcp`](https://github.com/jfarcand/mirroir-mcp), which is macOS-only because it relies on Apple's iPhone Mirroring. Windows has no iPhone Mirroring, so katoptron builds the loop from parts that do work there:

| Layer | Windows reality | katoptron |
| --- | --- | --- |
| See the screen | USB screenshot via `go-ios` (DVT) | `ios-usb` backend, no developer setup needed |
| Read the UI tree | WebDriverAgent (XCTest) page source | `ios-usb` backend once WDA runs |
| Touch / type / swipe | WebDriverAgent HTTP only | `ios-usb` backend once WDA runs |
| No hardware | — | `mock` backend |
| Cloud fallback | VibeView CLI (uploaded builds) | `vibeview` backend |

The honest summary: **screenshots work on Windows today with only a USB cable; input needs WebDriverAgent, which needs Developer Mode and a signed WDA build.** katoptron refuses to pretend otherwise — without WDA it reports `observe only` and every action fails with the exact missing setup step. See [docs/setup-ios-usb.md](docs/setup-ios-usb.md).

## Quick start (no iPhone)

```bash
git clone https://github.com/AudioJones-Dev/KATOPTRON-MCP.git katoptron
cd katoptron
npm install
npm run build
npm test

node dist/cli/main.js init          # writes katoptron.config.json + permissions.json
node dist/cli/main.js doctor
node dist/cli/main.js serve --backend mock --monitor
```

`--monitor` also starts a live page at `http://127.0.0.1:8789/` (the URL,
including its control token, is printed to stderr). Without it, `katoptron
monitor` runs the page on its own. See [docs/monitor.md](docs/monitor.md).

`serve` speaks MCP over stdio. Point your client at it:

```json
{
  "mcpServers": {
    "iphone": {
      "command": "katoptron",
      "args": ["serve", "--backend", "mock"]
    }
  }
}
```

Or, without a global install, point at the checkout: `"command": "node"`, `"args": ["C:\\\\path\\\\to\\\\katoptron\\\\dist\\\\cli\\\\main.js", "serve", "--backend", "mock"]`.

Then ask the agent to "open Notes and search for milk". The mock backend is a small deterministic iPhone (home → Settings → General, Mail, Notes) that exercises every layer for real: refs, policy, audit, flows, screenshots.

Or skip the model and replay the bundled example:

```bash
node dist/cli/main.js flow import examples/flows/notes-search.json --backend mock
node dist/cli/main.js flow run notes-search --backend mock
```

## Quick start (real iPhone)

1. Install **Apple Devices** (Microsoft Store) or iTunes, so Windows can see the phone over USB. Unlock the phone and tap **Trust**.
2. Install [go-ios](https://github.com/danielpaulus/go-ios): `go install github.com/danielpaulus/go-ios@latest`, then put `%USERPROFILE%\go\bin` on `PATH`.
3. Verify screenshots: `ios list` then `node dist/cli/main.js shot --backend ios-usb`.
4. For taps and typing, get WebDriverAgent running and forwarded to `127.0.0.1:8100`. Full walkthrough: [docs/setup-ios-usb.md](docs/setup-ios-usb.md).
5. `node dist/cli/main.js doctor` should show `backend:ios-usb  ... WDA ready`.
6. Watch it work: `node dist/cli/main.js serve --backend ios-usb --monitor`, open the printed URL.

Until step 4 is done you still get observation, screenshots, `device_find`, notes and a full audit trail — only mutation is disabled.

## The agent loop

```
device_status      → which device, what it can do, what the policy allows
device_observe     → screen as a compact tree with @refs (+ optional screenshot)
device_tap @e12    → act on a ref from that observation
device_observe     → refs are stale after any change; look again
...
flow_record_start  → capture the sequence
flow_record_stop   → save it as a named flow
flow_run           → replay with no model and no tokens
```

Refs are observation-scoped on purpose: a ref that no longer exists is refused instead of tapping whatever moved into that spot. Element matching falls back to visible label and then coordinates, so a flow survives small layout changes.

## Tools

`device_status`, `device_observe`, `device_screenshot`, `device_tap`, `device_long_press`, `device_swipe`, `device_scroll`, `device_type`, `device_key`, `device_launch_app`, `device_alert`, `device_find`, `flow_list`, `flow_record_start`, `flow_record_stop`, `flow_run`, `note_save`, `note_read`.

Full reference, including confirmation tokens and multi-client config: [docs/tools.md](docs/tools.md).

## Safety

An agent with a phone can text your family, accept a payment prompt or read your messages. katoptron treats that as the primary design constraint, not an afterthought:

- **Three modes**: `read_only`, `act` (default), `full`.
- **Confirmations** for app launches and anything that looks like a secret, bound to a one-time token derived from the exact action.
- **Blocked apps** (Wallet is blocked by default) and blocked bundle prefixes.
- **Rate limit** of mutating actions per minute.
- **Kill switch**: create `.katoptron/PAUSED` and every call is refused, including observation. The monitor's pause button flips the same file.
- **Live monitor**: a loopback web page with the screen, the guarded-call feed, and pause/resume. View-only without its token; never a second path to the device.
- **JSONL audit log** with typed text reduced to length plus a hash — never the text itself.

Details, threat model and what this does *not* protect against: [docs/security.md](docs/security.md).

## Why not Appium?

Appium works, and katoptron's WDA client speaks the same protocol underneath. Appium pulls in a Node server, drivers, plugins and a second device-management model for what is, here, one HTTP endpoint and a screenshot command. katoptron keeps the device layer to ~500 lines you can read, so a failure points at a line rather than a stack of adapters. If you already run Appium, `KATOPTRON_WDA_URL` can point at its WDA endpoint.

## Why not VibeView as the primary backend?

VibeView is excellent for testing a build: it runs your uploaded app on a clean cloud iPhone. It is **not** your personal iPhone with your accounts, photos and messages, and it has no arbitrary app launch. That makes it a useful second target (CI, demos, app-specific flows), not a replacement for driving the phone in your pocket. katoptron ships it as a backend and says so in `device_status`. See [docs/vibeview.md](docs/vibeview.md).

## Project layout

```
src/core        types, policy, audit, elements, flows, config, events  (device-agnostic)
src/backends    ios-usb (go-ios + WDA), vibeview, mock
src/mcp         runtime (one device + policy + audit), tools, server (stdio/HTTP)
src/monitor     live screen stream, event feed, monitor page and server
src/cli         main, doctor, init
src/tests       policy, element/WDA parsing, flows, monitor, fake-WDA integration
docs            setup, tools, backends, security, monitor, deployment, roadmap
```

Architecture and trade-offs: [DESIGN.md](DESIGN.md). Backend capability matrix: [docs/backends.md](docs/backends.md). Live screen and kill switch: [docs/monitor.md](docs/monitor.md). Future routes (BLE HID keyboard, Full Keyboard Access, ESP32 dongle): [docs/roadmap.md](docs/roadmap.md). What breaks when someone installs this, and the shortest honest path: [docs/deployment.md](docs/deployment.md).

## Status

`0.1.0`. The mock backend, the WDA protocol layer, the live monitor and config loading are covered by tests (32), including a fake WDA server that asserts exact endpoints and payloads, and an iOS session that starts read-only then picks up WDA when it appears. `serve --monitor` is verified end to end: MCP initialize, 18 tools, device status, a monitor frame and an observation in one process, with the monitor URL on stderr so stdio stays clean. The real-device paths are implemented against the documented `go-ios` and WebDriverAgent APIs but have **not** been validated against physical hardware in this build environment (no iPhone was attached, and neither go-ios nor VibeView was installed). Treat the first real-device run as a field test: `katoptron doctor` tells you which half is working.

## License

MIT. See [LICENSE](LICENSE).
