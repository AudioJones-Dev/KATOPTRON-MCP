# Tools and client setup

katoptron exposes 18 MCP tools over stdio (default) or Streamable HTTP. Every tool returns text, and screenshots can additionally return an image content block.

## The loop

1. `device_status` — which device, what it can do, what the policy allows.
2. `device_observe` — the screen as a compact tree with `@eN` refs.
3. Act with a ref: `device_tap { ref: "@e12" }`.
4. `device_observe` again — **refs are invalid after any screen change**.
5. When the sequence is worth repeating: `flow_record_start` → drive → `flow_record_stop` → `flow_run`.

## Read-only tools

### `device_status`

No arguments. Prints backend, device name/model, OS version, screen size in points, live capabilities, backend detail (WDA URL, VibeView session, go-ios version), and the active policy.

```
backend      ios-usb (C:\...\katoptron.config.json)
device       iPhone · iPhone 15 Pro
os           18.2
screen       393x852 pt
capabilities observe.tree, observe.screenshot, act.tap, act.longPress, ...
wda          ready (http://127.0.0.1:8100)
mode         act
```

### `device_observe`

| Argument | Type | Default | Meaning |
| --- | --- | --- | --- |
| `screenshot` | boolean | false | Capture a PNG alongside the tree |
| `inline_image` | boolean | false | Return the image itself, not just the path |
| `max_elements` | 1–1000 | config `maxElements` (200) | Cap on tree lines |

Returns one line per element:

```
screen 390x844 · 12 elements · source wda-xml
  @e2 window "Settings" [0,0 390x844]
    @e3 button "General" id=general [16,120 358x44]
    @e4 staticText "Wi-Fi" value "Home & Office" [16,180 358x44]
```

Fields: `ref`, `role`, `"label"`, `value "…"`, `id=…`, `disabled`, `hidden`, `[x,y WxH]` in **points**.

If a backend has no tree (`source none`), the tool says so and points you at `device_screenshot`.

### `device_screenshot`

| Argument | Type | Meaning |
| --- | --- | --- |
| `inline` | boolean | Include the base64 image in the response |

Writes a PNG under the configured screenshots directory (or returns base64 when inline). Reports pixel dimensions; taps use points. If you tap a coordinate that only makes sense as pixels, the iOS and VibeView backends rescale it using the last screenshot size — but refs are still more reliable.

### `device_find`

`{ text }` — searches the current screen and returns up to 15 matches with refs, using the same scored matching as label taps. Read-only, no side effect, does not invalidate refs.

## Acting tools

All acting tools accept the target in one of three forms, and an optional `confirm` token:

| Field | Meaning |
| --- | --- |
| `ref` | `@e12` from the latest observation |
| `label` | Visible text; best-scoring match wins |
| `x`, `y` | Absolute point coordinates |

### `device_tap`, `device_long_press`

`device_long_press` adds `duration_ms` (200–10000, default 800).

### `device_swipe`

Either `direction` (`up`/`down`/`left`/`right`) or all four of `from_x`, `from_y`, `to_x`, `to_y`, plus optional `duration_ms` (100–10000). Use a drag for sliders, reordering, maps, pull-to-refresh.

### `device_scroll`

`{ direction }` — scrolls the view in the direction the content should move ("down" reveals content below).

### `device_type`

| Argument | Type | Meaning |
| --- | --- | --- |
| `text` | 1–4000 chars | Text for the focused field |
| `submit` | boolean | Press Enter afterwards |

Never type passwords, one-time codes or seed phrases. The policy detects them and returns a confirmation request instead. Ask the user to type secrets on the phone.

### `device_key`

`{ key }` where key is `home`, `lock`, `enter`, `back`, `siri` or `recents`. Support varies: WebDriverAgent exposes home, lock and enter; iOS has no system back button; Siri and app switcher are not exposed.

### `device_launch_app`

`{ bundle_id }` — e.g. `com.apple.mobilenotes`, `com.apple.Preferences`, `com.apple.mobilemail`. Launching is **confirm by default**; Wallet (`com.apple.Passbook`) is blocked outright.

### `device_alert`

`{ operation: "get" | "accept" | "dismiss", button? }`. Always call `get` first on an unexpected screen: permission prompts and "Open in app?" dialogs are common, and accepting one has consequences.

## Flows

| Tool | Arguments | What it does |
| --- | --- | --- |
| `flow_list` | — | Names of saved flows |
| `flow_record_start` | — | Begin capturing actions |
| `flow_record_stop` | `name`, `description?` | Save what was captured |
| `flow_run` | `name`, `screenshot_on_failure?`, `confirm?` | Replay it |

Recording converts each ref into a **label locator** (or a point when the element has no text), so the flow does not depend on the session that recorded it. Replay re-resolves every locator against a fresh observation, stops at the first failure, and runs each step through the same policy and audit path as live actions.

The whole flow is also checked once as the `flow.run` action before the first step, so `permissions.json` can deny or require confirmation for replay as a unit; each mutating step is then checked again individually.

Saved shape (`.katoptron/flows/<name>.json`):

```json
{
  "name": "notes-search",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "steps": [
    { "kind": "tap", "target": { "by": "label", "value": "Notes" } },
    { "kind": "type", "text": "milk" },
    { "kind": "expectText", "text": "Groceries" }
  ]
}
```

Step kinds: `tap`, `longPress`, `type`, `key`, `swipe`, `scroll`, `launchApp`, `wait`, `expectText`, `observe`.

A flow is a file — you can write one by hand and run it. `expectText` is what makes a flow a test instead of a hope.

Import a ready-made example from the CLI:

```powershell
node dist\cli\main.js flow import examples\flows\notes-search.json --backend mock
node dist\cli\main.js flow run notes-search --backend mock
```

## Notes

| Tool | Arguments | What it does |
| --- | --- | --- |
| `note_save` | `app`, `note` | Append one durable lesson about an app |
| `note_read` | `app` | Read earlier lessons |

Notes live in `.katoptron/notes/<app>.md`. Example lesson: "The compose button is the pencil icon at the top right; the label is empty, so record it by point."

## Confirmation tokens

Some actions return:

```
⏸ confirmation required: launchApp is configured to require confirmation.

Ask the user if they want this, then call the same tool again with:
  confirm: "f259f9b48ed0ee3b"
```

The token is a salted hash of the exact action and arguments. Reusing it for different text, a different app or a different target fails. Tokens are per server process.

## Client configuration

Install globally (`npm install -g katoptron-mcp`) and the `katoptron` command is on your `PATH`. If you run from a checkout instead, replace `katoptron` with `node` and put the absolute path to `dist\cli\main.js` first in `args`. On Windows, JSON strings need escaped backslashes.

### Claude Desktop / Claude Code

`claude_desktop_config.json` (or `~/.claude.json` → `mcpServers`):

```json
{
  "mcpServers": {
    "iphone": {
      "command": "katoptron",
      "args": ["serve"],
      "env": {
        "KATOPTRON_BACKEND": "ios-usb"
      }
    }
  }
}
```

### Cursor

`%USERPROFILE%\.cursor\mcp.json`:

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

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.katoptron]
command = "katoptron"
args = ["serve"]
```

### Streamable HTTP

```powershell
node dist\cli\main.js serve --http --host 127.0.0.1 --port 8788
```

- `POST http://127.0.0.1:8788/mcp` — MCP endpoint (stateless; one server instance per request, shared device session).
- `GET http://127.0.0.1:8788/health` — `{ ok, name, version, backend }`.

There is **no authentication**. Localhost only, or behind an authenticating proxy. Anyone who can reach `/mcp` can drive the phone.

## Live monitor

Not an MCP tool: a loopback web page for a human. Start it with `serve
--monitor`, a standalone `katoptron monitor`, or `monitor.enabled` in the config.
The URL (with its control token) is printed to stderr.

- `GET /` — page: live screen, action feed, pause/resume
- `GET /stream.mjpg` / `GET /frame.png` — frames
- `GET /events` — SSE feed of guarded calls
- `GET /status.json` / `GET /health` — status
- `POST /pause` / `POST /resume` — need `x-katoptron-token`

Viewing is unauthenticated on loopback; only control needs the token. There is
no touch-through: clicking the image does nothing. Details and limits:
[monitor.md](monitor.md).

## CLI

The same device layer is available without an MCP client:

```
katoptron serve [--http] [--port 8788] [--host 127.0.0.1] [--backend ios-usb|vibeview|mock]
                [--monitor] [--monitor-port 8789] [--monitor-fps 2]
katoptron monitor [--port 8789] [--host 127.0.0.1] [--fps 2] [--no-control]
katoptron doctor [--json]
katoptron init [--force]
katoptron status
katoptron observe [--screenshot] [--inline] [--json]
katoptron shot [--out FILE] [--inline]
katoptron tap <@e12 | 100,200> | tap --label "Settings"
katoptron type <text> [--submit]
katoptron key <home|lock|enter|back|siri|recents>
katoptron swipe --direction <up|down|left|right>
katoptron scroll --direction <up|down|left|right>
katoptron find <text>
katoptron flow list | show <name> | import <file> | run <name>
katoptron policy [--json]
katoptron version
```

Every command accepts `--backend <name>` to override the config for that run.

## Environment variables

| Variable | Effect |
| --- | --- |
| `KATOPTRON_CONFIG` | Absolute path to a config file |
| `KATOPTRON_BACKEND` | Override backend selection |
| `KATOPTRON_WDA_URL` | WebDriverAgent endpoint (default `http://127.0.0.1:8100`) |
| `KATOPTRON_GO_IOS` | Path to the go-ios binary |
| `KATOPTRON_VIBEVIEW_SESSION` | Attach to an existing VibeView session |

## Error shapes

Tool errors are text starting with a code, followed by a hint:

```
✖ stale_ref: Element reference @e12 is no longer on screen.

hint: Call device_observe again and use a ref from the new observation.
```

| Code | Meaning |
| --- | --- |
| `stale_ref` | Ref or label no longer on screen |
| `policy_denied` | Mode, blocklist or rate limit refused it |
| `needs_confirmation` | Ask the user, then retry with the token |
| `unsupported_capability` | This backend cannot do that (e.g. no WDA) |
| `backend_unavailable` | Nothing usable for the selected backend |
| `wda_unreachable` / `wda_error` | WDA is down or rejected the request |
| `invalid_target` | Missing/incoherent tap or swipe arguments |
| `screenshot_failed` | Phone locked, untrusted or disconnected |
