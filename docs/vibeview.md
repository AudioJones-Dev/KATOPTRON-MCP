# VibeView backend

[VibeView](https://vibeview.io/docs/cli/) runs iOS apps on cloud devices and exposes a CLI for driving them. katoptron includes it as a second backend: useful for CI, demos and app-specific flows, **not** a substitute for your own iPhone.

## What it is, and what it is not

- It runs a **build you upload** on a clean cloud device. Your accounts, photos, messages and settings are not there.
- It has **no arbitrary app launch**. A session is one app under test, so `device_launch_app` returns an `unsupported_capability` error with that explanation.
- It is a hosted service: your build and interactions leave your machine.

Use it for "does this flow work on a fresh install of my app?" Use `ios-usb` for "do this on my phone".

## Setup

```powershell
npm install -g vibeview
vibeview login          # or set VIBEVIEW_API_TOKEN
vibeview whoami --json
```

Then select the backend:

```powershell
node dist\cli\main.js doctor --backend vibeview
node dist\cli\main.js serve --backend vibeview
```

or in `katoptron.config.json`:

```json
{
  "backend": "vibeview",
  "backends": {
    "vibeview": {
      "command": "vibeview",
      "app": "path/to/MyApp.ipa",
      "platform": "ios",
      "waitForSessionMs": 180000
    }
  }
}
```

To attach to a session you already started:

```json
{
  "backends": {
    "vibeview": {
      "command": "vibeview",
      "sessionId": "ses_abc123"
    }
  }
}
```

or set `KATOPTRON_VIBEVIEW_SESSION=ses_abc123`.

## Session model

| Situation | Behaviour |
| --- | --- |
| `sessionId` configured | Attach; katoptron never stops it |
| No `sessionId` | Run `vibeview dev --detach --json`, read the `session_ready` / `session_id` event |
| `close()` | Does nothing on purpose — a detached session must survive so the next call finds the same device state |

`device_status` shows `session` and `sessionOwner` (`katoptron` or `attached`) in the backend detail. If a session dies, the next observe fails with the CLI's error; start a new one.

## Mapping

katoptron invokes the CLI with `--json` appended and reads the **last** complete JSON line, because the CLI prints an event stream. Actions map as:

| katoptron | CLI |
| --- | --- |
| observe | `ui-tree` |
| screenshot | `screenshot --out <file>` |
| tap | `tap <@ref>` when the tree gave a native ref, else `tap x,y` |
| long press | `long-press <@ref>` |
| swipe / drag | `swipe <direction>` / `drag x1,y1 x2,y2` |
| scroll | `scroll <direction>` |
| type | `type <text>`, then `press enter` when submit |
| key | `press <key>` |
| alert | `alert get`, `alert accept`, `alert dismiss` |
| launch app | **unsupported** |

The `ui-tree` normaliser is deliberately tolerant: it accepts `children` / `elements` / `nodes` / `subtree`, frames as arrays, objects or strings like `{{0, 0}, {390, 844}}`, and several spellings of label/value/identifier. Native `@refs` are preserved for taps; missing ones get synthetic `@lN` refs that are resolved to points locally.

## Honest status

The VibeView CLI is new and its JSON output is not a versioned public contract. katoptron was developed on a machine without the CLI installed, so this backend is implemented against the documented command surface and defensive parsing, **not** validated against a live session. `doctor` reports it as unavailable when the binary is missing and as unauthenticated when login has not happened.

Expect the shape of `ui-tree` and the exact flag names to drift. When it does, the fix belongs in `normalizeVibeviewTree` and the command table in `src/backends/vibeview.ts`, both of which are small and isolated. Run `vibeview <command> --help` to confirm flags before filing a bug.

## Security notes

- The CLI stores an API token; treat it like a password. katoptron never reads or logs it.
- Cloud sessions are shared infrastructure: do not upload builds with embedded production secrets.
- VibeView sessions are separate from your phone. katoptron's policy still applies, but the blast radius of a mistake is the cloud app, not your messages.
