# Live monitor

Tests prove the loop works. The monitor is how a person watches it happen.

It is a small web page served by the same process as the MCP server: a live
screen, the action feed, and a kill switch. It is **supervision, not control** —
you cannot tap the phone from the browser, because that would be a second path
around the policy layer.

```
┌─────────────────────────────┐
│  MCP client (Claude, Codex) │
└──────────────┬──────────────┘
               │ stdio / HTTP
┌──────────────▼──────────────┐        ┌──────────────────┐
│ katoptron process           │        │ your browser     │
│  runtime ── guard ── audit  │        │  screen (MJPEG)  │
│     │         │             │◄──────►│  event feed      │
│  device session             │  HTTP  │  pause / resume  │
└─────────────────────────────┘        └──────────────────┘
```

## Start it

Three ways, in order of how often you will use them:

```bash
# Alongside the MCP server (stdio). Opens a page on 127.0.0.1:8789.
katoptron serve --backend ios-usb --monitor

# Standalone, when MCP is served some other way, or just to look.
katoptron monitor

# Always on, in katoptron.config.json
{
  "monitor": { "enabled": true, "host": "127.0.0.1", "port": 8789, "fps": 2, "control": true }
}
```

The URL is printed to **stderr**, not stdout, so it cannot corrupt the MCP stdio
stream:

```
katoptron monitor: http://127.0.0.1:8789/?t=6f1c…
  watching ios-usb - read-only unless you open the tokenized URL
```

Open the URL **with** `?t=…` to get pause/resume. Without the token the page is
view-only, and `POST /pause` returns `403`.

Flags on `serve`: `--monitor`, `--monitor-port`, `--monitor-host`,
`--monitor-fps`, `--no-monitor`. On the standalone command: `--port`, `--host`,
`--fps`, `--no-control`.

## Why it shares the MCP process

WebDriverAgent sees one useful session per device. A separate monitor process
would open its own session and lose to the MCP server's — the failure looks like
a random WDA error. Sharing the process means there is exactly one
`DeviceSession` and one audit trail.

The standalone `katoptron monitor` exists for the cases where that trade-off is
acceptable: a mock device, a demo, or a setup where the MCP server is not
running. Do not point it at the same phone as a live MCP client.

## The page

| Part | What it shows |
| --- | --- |
| Live screen | The last captured frame, at most `fps` times a second |
| Chips | backend, policy mode, running/paused, measured fps, device + iOS version |
| Activity | One row per guarded call: action, outcome, duration, redacted detail |
| Footer | `status.json`, `health`, version, pause/resume when the token is present |

The activity feed is **in memory** and capped at 100 events. It is a live view,
not the record: `audit.jsonl` remains the durable, append-only log. The live feed
never contains typed text either — only length and a SHA-256 prefix, the same
redaction as the audit.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/` | none | The page |
| GET | `/stream.mjpg` | none | `multipart/x-mixed-replace` frame stream |
| GET | `/frame.png` | none | The latest frame as one PNG |
| GET | `/events` | none | Server-Sent Events: snapshot, then live actions |
| GET | `/status.json` | none | Machine-readable status |
| GET | `/health` | none | Liveness |
| POST | `/pause` | `x-katoptron-token` | Create the kill-switch file |
| POST | `/resume` | `x-katoptron-token` | Remove it |

Capture is demand-driven: nothing is captured until a viewer asks. After the
last viewer disconnects, capture stops 10 seconds later. Identical frames are not
re-sent, so a still screen costs a capture cycle and no traffic.

## Security posture

- **Binding**: `127.0.0.1` by default. The monitor has no TLS and the token
  travels in a header or query string; do not expose it to a LAN.
- **Viewing is unauthenticated.** Anyone who can reach the port can see the
  screen and the action feed. Treat the port like a screen, and bind it to
  loopback.
- **Control is token-gated.** The token is random per run unless configured.
  Comparisons are constant-time. A missing or wrong token cannot flip the
  switch.
- **No touch-through.** Clicking the image does nothing. Tap, type and swipe go
  through the MCP tools, the policy and the audit log, or they do not happen.
- **The page never uses `innerHTML` for device data.** Labels, alert text and
  error messages are rendered with `textContent`, because screen content is
  attacker-controlled. A strict CSP blocks everything but same-origin fetches.
- **Pause is the real kill switch.** It creates the same `.katoptron/PAUSED` file
  the policy already checks, so it stops capture and every tool call in the same
  breath. Resume deletes it.

What it does **not** do: approve a pending confirmation. Confirmation tokens are
still returned to the model (see [security](security.md) and
[deployment](deployment.md) gap 25). The monitor lets you see the request and
pull the switch; it does not become the approver.

## Cost and limits

| Backend | Live view reality |
| --- | --- |
| `ios-usb` with WDA | The intended path. One HTTP screenshot per frame. |
| `ios-usb` without WDA | Each frame spawns `ios screenshot`, which is expensive. Use `fps` 1–2 and expect latency. |
| `mock` | Cheap and deterministic; good for demos. |
| `vibeview` | Each frame runs the VibeView CLI; slow, and cloud-device only. |

The capture loop measures its own interval and backs off when a capture is slow,
so the configured `fps` is a ceiling rather than a promise. `frames.lastError` in
`/status.json` carries the last capture failure, and the page shows `error` in
the fps chip with the message on hover.

## Not in this version

- **Audio.** MJPEG carries frames, not sound.
- **Input from the browser.** Deliberate; see above.
- **Approval queue.** See [roadmap](roadmap.md) — MCP elicitation is the correct
  mechanism, and it belongs in the protocol layer.
- **Recording.** The stream is live only. Use `flow_record_start` for replayable
  sequences and `device_screenshot` for stills.
