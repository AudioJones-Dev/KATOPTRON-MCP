# Deployment

The tests prove the code works. This page is about everything between "works on this machine" and "someone else is driving their phone with it", which is a different list.

It exists because the other docs answer *can* katoptron do X. This one answers *what breaks when you install it*.

## What is actually verified today

| Area | State |
| --- | --- |
| Mock backend end to end | Verified: install, build, 24 tests, flow replay, MCP stdio |
| WDA protocol layer | Verified against a fake HTTP server that asserts endpoints and payloads |
| `ios-usb` with WDA appearing after startup | Verified against the fake server |
| Live monitor (health, status, frame, pause/resume, events) | Verified against the mock backend in tests |
| `serve --monitor` MCP stdio + monitor in one process | Verified end to end: 18 tools, initialize, status, observe, frame |
| Config files with a UTF-8 BOM (PowerShell 5.1, Notepad) | Verified, fixed in 0.1.0 |
| Physical iPhone | **Never run.** No device, no go-ios, no WDA in the build environment |
| VibeView CLI | **Never run.** Implemented against documented commands |
| npm install from a clean clone | Verified (auto-build via `prepare`) |
| `npm publish` | **Never run.** Name is unclaimed |

Everything below is a gap between that table and a stranger's first successful session.

## Gap register

Severity is "how likely this stops a real deployment", not "how hard it is to fix".

### Device provisioning — the cluster that matters

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 1 | WDA must be built **and signed** | Blocker | iOS runs no synthetic touch without an XCTest runner. A Windows-only machine cannot run Xcode. Routes: build once on a Mac, or take a prebuilt runner (Appium publishes one) and re-sign it with your Apple ID via a sideloading tool. katoptron automates neither. |
| 2 | Free provisioning expires in **7 days** | Blocker, recurring | A sideloaded WDA signed with a free Apple ID stops launching after a week. Paid accounts last a year. This is an operational cost, not a one-time setup step, and it is the most common way a working setup silently dies. |
| 3 | No supervisor for `ios runwda` / `ios forward` | High | If the tunnel or port forward drops mid-session, calls fail with `wda_unreachable`. Nothing restarts it. A wall-clock reminder is not a lifecycle. |
| 4 | go-ios install assumes a Go toolchain | High | Docs say `go install`, which needs Go on PATH. Windows users often don't have it; the project publishes prebuilt release binaries that are not mentioned. `doctor` detects the missing binary, not the wrong install method. |
| 5 | Developer Mode / trust / unlock states | Medium | Covered by actionable errors, but there is no guided recovery: "unlock the phone", "tap Trust", "enable Developer Mode" are all separate human steps with no state machine. |
| 6 | No iOS version matrix | Medium | WDA behaviour varies by iOS major. Nothing has been tested against 17, 18, or 26. `doctor` reports versions; it does not warn about unsupported ones. |

### Configuration and client wiring

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 7 | Config is discovered from the **working directory** | High | `loadConfig()` checks `KATOPTRON_CONFIG`, then `./katoptron.config.json`, then `~/.katoptron/config.json`. MCP clients spawn servers with their own cwd (on Windows, often the client's install directory). A relative `stateDir` then puts the audit log and screenshots somewhere you will not find. Set `KATOPTRON_CONFIG` to an absolute path in the client entry, always. |
| 8 | Unknown config keys are silently ignored | High | `mergeDeep` copies whatever it finds over defaults. A typo like `maxActionPerMinute` leaves the real limit at 60 with no warning. A policy that looks strict can be inert. |
| 9 | No legacy-name handling | Medium | 0.1 is a rename (`pocketmcp` → `katoptron`). Old `.pocketmcp/` state and `pocketmcp.config.json` are simply not read. Fine for a new project, a trap for anyone following an older guide. |
| 10 | No `init --client` | Medium | `init` writes the config and policy files but not the MCP client entry. Editing `claude_desktop_config.json` by hand, with escaped Windows backslashes, is the step people get wrong. |
| 11 | No config schema version | Low | No `"version"` field, so future renames or shape changes cannot warn. |

### Runtime and concurrency

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 12 | One WDA session per device | High | Two MCP clients (say Claude and Cursor) each spawn their own katoptron process. The second one's `POST /session` loses to the first. There is no shared daemon and no lock file, so the failure looks like a random WDA error. The same applies to `katoptron monitor` run beside an MCP server: use `serve --monitor` instead. Run one client at a time, or stop the other server. |
| 13 | One device per process | Medium | Documented, not solved. Two phones means two processes with two configs and two state dirs. No routing, no registry of devices. |
| 14 | HTTP transport is stateless | Medium | Each request builds a new server and transport (`sessionIdGenerator: undefined`), so no `Mcp-Session-Id`, no resumability, and no server-side client identity. Legal per spec, but clients that expect session continuity will behave oddly. |
| 15 | HTTP has no authentication | Medium | localhost only. Anyone who reaches `/mcp` has full device control subject to the policy file. Fine for a desk, not for a LAN. The monitor's stream has the same posture: unauthenticated on loopback, and only its pause/resume endpoint is token-gated. |
| 16 | No service, tray, or autostart | Low | The process lifetime is the MCP client's. That is a reasonable design, but it means nothing restarts after a crash or a reboot. The monitor starts with `serve --monitor`, so it inherits the same lifetime. |

### State and operations

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 17 | `audit.jsonl` grows without bound | Medium | Append-only, no rotation. A long-running setup accumulates megabytes; nothing prunes it or screenshots. |
| 18 | Audit write failures are swallowed | Low | Deliberate (a full disk must not block a device action), but a silent audit gap is a compliance problem if you rely on the log. |
| 19 | Kill switch path is config-relative | Low | `.katoptron/PAUSED` resolves against `permissions.json`, which is right, but only if clients point at the same config. Two configs means two switches, and you will flip the wrong one. |
| 20 | No support bundle | Low | `doctor --json` exists. There is no single command that collects versions, redacted config, last errors and device state for an issue report. |

### Packaging and distribution

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 21 | Not published to npm | High | `katoptron-mcp` and `katoptron` are both unclaimed. Until then the only install path is clone + build, which is where most evaluators stop. |
| 22 | No release process | Medium | No tags, no changelog, no CI. `version` in `package.json` and `src/mcp/server.ts` must be kept in sync by hand. |
| 23 | `npm publish` requires a build first | Low | `files` ships `dist`, which is gitignored and produced by `prepare`. Publishing from a dirty tree can ship a stale build. `prepublishOnly: npm run build && npm test` would close it. |
| 24 | No provenance or signing | Low | npm provenance would let users verify the tarball came from this repo's CI. |

### Security posture at deployment time

| # | Gap | Severity | Detail |
| --- | --- | --- | --- |
| 25 | Confirmations reach the model, not the human | High | Documented in [security](security.md). If your client auto-approves tool calls, `act` is effectively `full`. MCP elicitation is the fix. The monitor shows the request and can pause, but it cannot approve. |
| 26 | `blockedApps` only guards launches | Medium | Tapping inside an already-open Wallet is not blocked. |

## The three that actually block a stranger

If you fix nothing else, fix these, in this order:

1. **WDA signing and expiry (#1, #2).** Without a plan for the 7-day clock, every deployment decays into "it worked last week". Any onboarding doc that omits this is lying by omission.
2. **Absolute config path (#7).** One line in the client entry removes a class of bugs that are invisible until you go looking for an audit log that was written to `C:\Windows\System32`.
3. **One-client rule (#12).** Say it loudly: one MCP client per phone. The alternative is a shared daemon with a lock.

## Minimum viable deployment

The shortest honest path to a first session, with the failure mode at each step.

```powershell
# 1. Prerequisites: Node 20.11+, the Apple Devices app from the Microsoft Store,
#    an iPhone with Developer Mode enabled and trusted.
node --version

# 2. Install katoptron (clone for now; npm once published)
git clone https://github.com/AudioJones-Dev/KATOPTRON-MCP.git
cd KATOPTRON-MCP
npm install
npm test

# 3. Create a stable home for config and state. Do NOT rely on cwd.
New-Item -ItemType Directory -Force "$env:USERPROFILE\.katoptron" | Out-Null
Copy-Item katoptron.config.json,permissions.json "$env:USERPROFILE\.katoptron\"
$env:KATOPTRON_CONFIG = "$env:USERPROFILE\.katoptron\katoptron.config.json"

# 4. go-ios: prefer the prebuilt release binary over `go install`.
#    https://github.com/danielpaulus/go-ios/releases
ios list

# 5. Expect screenshot-only readiness at this point.
katoptron doctor

# 6. WDA (the hard step, see docs/setup-ios-usb.md)
#    Get a signed WebDriverAgentRunner on the device, then:
ios runwda
ios forward 8100 8100

# 7. Expect "WDA ready".
katoptron doctor

# 8. Smoke test outside the MCP layer, and watch it on screen.
katoptron observe --backend ios-usb
katoptron monitor --backend ios-usb        # open the printed loopback URL

# 9. Wire the client with an absolute config path and one client only.
#    See docs/tools.md for the entry.
```

Put a calendar reminder at **day 6** for re-signing. That is not a joke; it is the operational reality of free provisioning.

## Publishing checklist

Before `npm publish`:

- [ ] `version` bumped in `package.json` **and** `src/mcp/server.ts`
- [ ] `prepublishOnly` runs build + tests
- [ ] `npm pack --dry-run` shows `dist`, `docs`, `config`, `examples`, `LICENSE`, `SKILL.md`, `README.md`, `DESIGN.md`
- [ ] README quick start works from a fresh clone
- [ ] tag `vX.Y.Z`, push the tag, create a GitHub release

After publishing, the install path becomes `npm install -g katoptron-mcp` and the clone instructions move to "contributing".

## What to collect when it fails

There is no support bundle yet, so by hand:

```powershell
katoptron doctor --json
katoptron version
node --version
ios list
ios version            # if available
Invoke-RestMethod http://127.0.0.1:8100/status
Invoke-RestMethod http://127.0.0.1:8789/status.json   # when the monitor is running
Get-Content "$env:USERPROFILE\.katoptron\audit.jsonl" -Tail 20
```

Redact the phone's UDID, labels from personal apps, and any screenshots before posting an issue.

## Deliberately not planned

- **A jailbreak path.** It would remove the signing problem by weakening the device. Not a trade this project makes.
- **A hosted relay.** The value is that the phone and the server stay yours.
- **A GUI as the primary interface.** The loopback monitor is a supervision page, not a replacement for the MCP server; a desktop app that owns the device is not planned.
