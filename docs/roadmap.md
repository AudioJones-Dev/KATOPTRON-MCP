# Roadmap

Ordered by what actually unblocks people, not by novelty. Nothing here is promised; the list is a design record.

Already shipped in 0.1.0: the live monitor (`serve --monitor`, `katoptron monitor`) with a screen stream, action feed and kill switch. Its open ends are listed as item 7.

## 0.1.x — make the real-device path boring

1. **Field validation on hardware.** Run the go-ios + WDA path against several iOS versions and record the exact working flags for `ios screenshot`, `ios runwda` and `ios tunnel`. Turn that into a tested matrix in `docs/setup-ios-usb.md`. The code is written to the documented APIs; the matrix is what proves it.
2. **Perceptual screen diff.** `ActionOutcome.changed` is `unknown` on real hardware. A 64-bit dHash of consecutive screenshots makes "did the tap do anything?" cheap and turns blind retries into visible failures.
3. **Foreground-app policy.** `blockedApps` currently applies only to `device_launch_app`. WDA exposes `/wda/activeAppInfo`; checking it before every mutation would refuse taps inside Wallet or Messages even when the app was opened by a link. Best effort (the endpoint is missing on some WDA builds), but a large safety win.
4. **Pinch, rotate, multi-touch.** WDA supports multi-finger gestures. The contract needs a `gesture` call that does not pretend to be a swipe.
5. **Pasteboard without exposing secrets.** WDA has `getPasteboard`/`setPasteboard`. The useful direction is *paste-only*: the human copies a password on the phone, the agent long-presses the field and taps Paste. The secret never enters the model's context. This is a better answer than guarded text patterns for credentials.
6. **Real human approval via MCP elicitation.** Confirmation tokens are currently handed to the model, which makes them a speed bump (see [security](security.md)). MCP's `elicitation` lets the server ask the *client* to prompt the human, and only a client-generated approval unlocks the action. This is the correct fix and should replace token-in-tool-result for high-risk actions. The monitor is a stopgap: it can show the request and pause, not approve.
7. **Monitor hardening.** Optional shared-secret auth for viewing, H.264 or a perceptual delta instead of full PNG frames at high fps, and a read-only "click to identify" mode that highlights the element under the cursor without acting on it.

## 0.2 — control without a developer account

The goal: type and navigate on a stock iPhone with no WDA, no Xcode, no 7-day signature.

### BLE HID keyboard

An iPhone pairs with Bluetooth keyboards, and iOS 17+ ships **Full Keyboard Access** (Settings → Accessibility → Keyboards → Full Keyboard Access), which moves focus between controls with Tab/arrows and activates with Space/Return.

A `ble-hid` backend would present Windows as a Bluetooth keyboard:

- Observation still comes from `ios-usb` (USB screenshots) — a hybrid session, because BLE gives input but not pixels.
- Text entry is reliable: pair once, send HID reports.
- Navigation is not touch: focus order is app-defined, some controls are unreachable, and it is slow. A `device_focus_next` / `device_activate` vocabulary fits better than pretending Tab is a tap.

Technical shape: Windows can act as a BLE peripheral only with WinRT GATT APIs (or a helper in C#/Rust); most Node BLE libraries are central-only. That is why the dongle below may be the pragmatic version.

### ESP32 HID dongle

An ESP32-S3 (or similar) can be a BLE HID keyboard the iPhone pairs with, and expose a tiny HTTP/serial protocol to the PC. Benefits: no Windows BLE peripheral gymnastics, works with any host OS, ~$10 of hardware, battery-powered.

```
katoptron (Windows) ──HTTP/serial──> ESP32-S3 ──BLE HID──> iPhone
        └──────────── USB screenshots ────────────────────┘
```

This is a real engineering project (firmware + pairing UX + failure handling), but it is the only credible no-account input path. It should be documented as experimental and never sold as equivalent to touch.

## 0.3 — richer automation

- **Shortcuts bridge.** Open `shortcuts://run-shortcut?name=…` through WDA to trigger user-authored Shortcuts. Turns "do a structured thing" into a named, auditable action the user controls.
- **Installed-app discovery.** List launchable bundle ids (via `ios apps` or WDA) so `device_launch_app` does not require the model to guess identifiers.
- **Flow editing and composition.** `flow_call` for sub-flows, parameterised text steps, and a `flow_run --dry-run` that resolves locators without acting.
- **Screen recording.** Capture a short video of a flow for review; WDA has MJPEG streaming endpoints, go-ios has DVT video.
- **Multi-device routing.** One server, several `ios-usb` sessions keyed by UDID, with the policy and audit trail per session. Today the answer is "run two processes".

## Explicitly not planned

- **Jailbreak-dependent input injection.** Requires weakening the device; incompatible with the target user.
- **Bypassing the lock screen, DRM or app sandboxes.** Not a capability gap; a boundary.
- **A hosted relay.** The value is that the phone stays on your desk and the server stays on your machine.
- **Becoming Appium.** The narrow WDA client is a feature. If you need the full matrix of mobile drivers, use Appium and point `KATOPTRON_WDA_URL` at its WDA.

## How to contribute a backend

The extension contract is six steps in [backends.md](backends.md#adding-a-backend). A backend that cannot do something must say so in `probe()` and in `DeviceInfo.capabilities`; a backend that silently degrades is worse than one that is missing.
