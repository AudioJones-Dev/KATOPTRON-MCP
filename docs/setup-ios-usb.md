# Driving a real iPhone from Windows

This is the part that decides whether katoptron is a toy or a tool. Read it before you blame the code.

There are two independent channels:

| What | How | Needs |
| --- | --- | --- |
| See the screen (PNG) | `go-ios` DVT screenshot over USB | Apple Mobile Device Support, a trusted cable |
| Read the UI tree, tap, type, swipe | WebDriverAgent HTTP | Developer Mode + a signed WDA running on the phone |

Screenshots are the easy half. Input is not possible over a plain USB cable on a non-jailed iPhone: iOS only exposes synthetic touches to an XCTest runner installed on the device. That runner is WebDriverAgent (WDA), the same engine Appium uses.

katoptron never fakes this. Without WDA it reports:

```
capabilities observe.screenshot
mode         observe only
```

and every mutating tool returns an `unsupported_capability` error naming the missing step.

> **Read this first:** WDA must be *signed*, and a free Apple ID signature expires after **7 days**. A working setup decays weekly unless you re-sign or use a paid account. The full list of what breaks outside this machine is in [deployment.md](deployment.md).

---

## Step 1 — Make Windows see the phone

Install **Apple Devices** from the Microsoft Store (or iTunes from apple.com). Either one installs *Apple Mobile Device Support* and the `Apple Mobile Device Service`.

1. Connect the iPhone with a **data** cable (many charge-only cables exist).
2. Unlock the phone. Tap **Trust** and enter the passcode.
3. Check Windows sees it:

```powershell
Get-Service "Apple Mobile Device Service"
```

If the service is not running, start it. If the phone still does not appear, try another cable and another USB port (avoid hubs).

---

## Step 2 — Install go-ios (observation)

[go-ios](https://github.com/danielpaulus/go-ios) is a single static Go binary that speaks the same protocols as the macOS tooling.

```powershell
go install github.com/danielpaulus/go-ios@latest
# then add %USERPROFILE%\go\bin to PATH, or copy ios.exe somewhere on PATH
ios version
ios list
```

`ios list` prints the UDID of each connected device.

Test a screenshot through katoptron:

```powershell
node dist\cli\main.js doctor
node dist\cli\main.js shot --backend ios-usb --out shot.png
```

If that works, observation is done. You can already use `device_status`, `device_observe`, `device_screenshot`, `device_find`, notes and flows' assertion steps. Acting is next.

> **iOS 17 and newer:** many go-ios operations need a tunnel. If commands hang or fail with a tunnel/lockdown error, run `ios tunnel start` (or `ios tunnel start --userspace`, depending on your go-ios version) in a second terminal and leave it running. Check `ios help tunnel` for the exact flags in your release.

---

## Step 3 — Get WebDriverAgent onto the phone

WDA is an XCTest bundle. It must be **signed** with an Apple developer identity and installed as a runner app. There is no way around this step; it is Apple's security model working as intended.

### The reliable route: build once on a Mac

You do not need a Mac every day — only to produce a signed `WebDriverAgentRunner-Runner.app` (or a `.ipa`). After that, Windows can reinstall and launch it with go-ios until the signature expires.

1. On a Mac with Xcode, clone [appium/WebDriverAgent](https://github.com/appium/WebDriverAgent).
2. Open `WebDriverAgent.xcodeproj`, select the `WebDriverAgentRunner` target, and set your Team under **Signing & Capabilities**. A free Apple ID works, with a **7-day** expiry; a paid account gives **1 year**.
3. Build for testing (`Product → Test`, or `xcodebuild build-for-testing`). The product is under `DerivedData/.../Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app`.
4. Copy that `.app` to the Windows machine.
5. Install and launch it with go-ios:

```powershell
ios install --path "C:\path\to\WebDriverAgentRunner-Runner.app"
ios runwda --bundleid com.facebook.WebDriverAgentRunner.xctrunner --testrunnerbundleid com.facebook.WebDriverAgentRunner.xctrunner --xctestconfig WebDriverAgentRunner.xctest
```

Flags differ slightly between go-ios releases; `ios help runwda` is authoritative for yours. katoptron only cares that something answers on the forwarded port.

### The Windows-only route

People do sideload prebuilt WDA runner apps with [Sideloadly](https://sideloadly.io/) or AltStore using a free Apple ID. It works, but it is fiddly: the app must be the `-Runner.app` test bundle (not a normal app), and the 7-day expiry will interrupt you at the worst moment. If you go this way, keep a calendar reminder and re-sign before it lapses.

Alternatives that launch an already-installed WDA and forward the port:

- [`tidevice`](https://github.com/alibaba/tidevice) (Python, cross-platform): `tidevice wdaproxy -B com.facebook.WebDriverAgentRunner.xctrunner -p 8100`. Check `tidevice wdaproxy --help` for your version.
- Appium's XCUITest driver on a Mac, then point katoptron at its WDA port.

### Enable Developer Mode

On iOS 16+, after installing a development-signed app:

**Settings → Privacy & Security → Developer Mode → On**, then reboot and confirm. Without this the runner installs but refuses to launch.

---

## Step 4 — Forward the WDA port and verify

WDA listens on the phone at port 8100, which is not reachable from Windows until forwarded:

```powershell
ios forward 8100 8100
```

Leave that command running (it is a tunnel, not a one-shot). Then:

```powershell
curl http://127.0.0.1:8100/status
```

You want JSON containing `"ready": true` (or at least a `value` object). Now:

```powershell
node dist\cli\main.js doctor
```

Expected:

```
✔ backend:ios-usb   1 iPhone(s) over USB · WDA ready at http://127.0.0.1:8100
```

and `device_status` should report `capabilities` including `act.tap`, `act.type`, `app.launch`.

If WDA runs on a different port or host:

```powershell
$env:KATOPTRON_WDA_URL = "http://127.0.0.1:8200"
node dist\cli\main.js serve
```

---

## Step 5 — First contact

```powershell
node dist\cli\main.js status
node dist\cli\main.js observe
node dist\cli\main.js tap --label "Settings"
node dist\cli\main.js observe
node dist\cli\main.js shot --out after.png
```

Then the same through MCP: `device_status` → `device_observe` → `device_tap @eN` → `device_observe`.

## Step 6 — Watch it on screen

```powershell
node dist\cli\main.js serve --backend ios-usb --monitor
```

Open the URL printed on stderr (it includes a control token). The page shows the
live screen and each guarded call; Pause writes the same `.katoptron\PAUSED`
kill switch the policy already enforces. It is supervision, not a second way to
tap: the image is not clickable. See [monitor.md](monitor.md).

If the fps chip shows `error`, hover it for the capture failure — usually the
phone locked or WDA went away. Without WDA, each frame spawns `ios screenshot`,
so keep `--monitor-fps 1`.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `ios list` empty | Charge-only cable, untrusted phone, service stopped | Data cable, unlock and Trust, start *Apple Mobile Device Service* |
| `ios` not found | Go bin not on PATH | Add `%USERPROFILE%\go\bin`, restart the shell |
| Screenshot works, every action says `unsupported_capability` | WDA not running or not forwarded | `ios runwda …` + `ios forward 8100 8100` |
| `/status` refused | Forward died (unplug, reboot) | Restart `ios forward` |
| WDA launches then closes | Developer Mode off, or signature expired | Enable Developer Mode; re-sign (7-day free account) |
| `invalid session id` | WDA restarted under a live session | Call `device_observe` again; katoptron opens a new session |
| Taps land in the wrong place | Coordinates measured on a screenshot | Prefer refs; katoptron rescales impossible pixel coordinates, but refs are exact |
| `ios runwda` unknown flags | go-ios version drift | `ios help runwda` |
| Lockdown/tunnel failure on iOS 17+ | No tunnel | `ios tunnel start` and leave it running |

### A note on WDA's security

WDA has **no authentication**. Anything that can reach the port can control the phone completely. `ios forward` binds to localhost by default; do not expose 8100 on your LAN, do not run `--host 0.0.0.0` for `ios forward`, and stop the forward when you are done. katoptron's policy engine protects against *the agent's mistakes*, not against another local process that talks to WDA directly.
