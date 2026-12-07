/**
 * The monitor page is a single self-contained HTML document: no build step,
 * no CDN, no framework. Everything that comes from the phone is rendered with
 * textContent, never innerHTML, because screen content is attacker-controlled.
 */
export function renderMonitorPage(version: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>katoptron monitor</title>
<style>
  :root {
    --bg: #0b0d10;
    --panel: #13161b;
    --line: #232833;
    --text: #e6e9ef;
    --muted: #8b94a3;
    --ok: #3ddc97;
    --warn: #ffb454;
    --bad: #ff6b6b;
    --accent: #7dd3fc;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.45 ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif;
  }
  header {
    display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
    padding: 12px 18px; border-bottom: 1px solid var(--line); background: #0e1116;
    position: sticky; top: 0; z-index: 2;
  }
  .brand { font-weight: 650; letter-spacing: .02em; }
  .brand span { color: var(--muted); font-weight: 400; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); display: inline-block; }
  .dot.off { background: var(--bad); }
  .chips { display: flex; gap: 8px; flex-wrap: wrap; margin-left: auto; }
  .chip {
    border: 1px solid var(--line); border-radius: 999px; padding: 3px 10px;
    color: var(--muted); font-size: 12px; white-space: nowrap;
  }
  .chip b { color: var(--text); font-weight: 600; }
  main { display: grid; grid-template-columns: minmax(0, 2fr) minmax(300px, 1fr); gap: 16px; padding: 16px 18px 24px; }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .card h2 { margin: 0; padding: 10px 14px; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); border-bottom: 1px solid var(--line); }
  .screen-wrap { display: grid; place-items: center; padding: 12px; min-height: 320px; background: #08090b; }
  #screen { max-width: 100%; max-height: 74vh; border-radius: 18px; border: 1px solid #2b313d; background: #000; }
  .banner { position: absolute; margin: 12px; padding: 6px 12px; border-radius: 8px; background: rgba(255,180,84,.14); border: 1px solid rgba(255,180,84,.4); color: var(--warn); font-size: 12px; display: none; }
  .stage { position: relative; }
  .events { max-height: 74vh; overflow: auto; }
  .event { display: grid; grid-template-columns: 62px 1fr; gap: 6px 10px; padding: 8px 12px; border-bottom: 1px solid #1b1f27; font-size: 12.5px; }
  .event:last-child { border-bottom: 0; }
  .event time { color: var(--muted); font-variant-numeric: tabular-nums; }
  .row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .act { font-weight: 600; }
  .out { font-size: 11px; padding: 0 6px; border-radius: 5px; border: 1px solid var(--line); }
  .out.ok { color: var(--ok); border-color: rgba(61,220,151,.35); }
  .out.error, .out.denied { color: var(--bad); border-color: rgba(255,107,107,.35); }
  .out.confirm { color: var(--warn); border-color: rgba(255,180,84,.35); }
  .meta { color: var(--muted); font-size: 11.5px; word-break: break-word; }
  .empty { padding: 18px 12px; color: var(--muted); font-size: 12px; }
  footer { display: flex; gap: 16px; flex-wrap: wrap; align-items: center; padding: 0 18px 22px; color: var(--muted); font-size: 12px; }
  button {
    background: #1a1f27; color: var(--text); border: 1px solid #2b3240; border-radius: 8px;
    padding: 6px 12px; font-size: 12.5px; cursor: pointer;
  }
  button:hover { border-color: #3c4657; }
  button:disabled { opacity: .4; cursor: not-allowed; }
  button.stop { border-color: rgba(255,107,107,.4); color: #ffb3b3; }
  button.go { border-color: rgba(61,220,151,.4); color: #a7f3d0; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot" id="link-dot"></span> katoptron <span>monitor</span></div>
  <div class="chips">
    <div class="chip">backend <b id="chip-backend">–</b></div>
    <div class="chip">mode <b id="chip-mode">–</b></div>
    <div class="chip">state <b id="chip-state">–</b></div>
    <div class="chip">fps <b id="chip-fps">–</b></div>
    <div class="chip">device <b id="chip-device">–</b></div>
  </div>
</header>

<main>
  <section class="card stage">
    <h2>Live screen</h2>
    <div class="banner" id="banner">paused — capture stopped, last frame shown</div>
    <div class="screen-wrap">
      <img id="screen" alt="iPhone screen" src="" />
    </div>
  </section>

  <section class="card">
    <h2>Activity</h2>
    <div class="events" id="events"><div class="empty">waiting for events…</div></div>
  </section>
</main>

<footer>
  <button id="pause" class="stop" disabled>Pause (kill switch)</button>
  <button id="resume" class="go" disabled>Resume</button>
  <span id="control-note">read-only view — open the URL printed by the server to control</span>
  <span style="margin-left:auto">
    <a href="/status.json">status.json</a> · <a href="/health">health</a> · katoptron ${version}
  </span>
</footer>

<script>
(function () {
  var params = new URLSearchParams(location.search);
  var token = params.get("t") || "";
  var img = document.getElementById("screen");
  img.src = "/stream.mjpg" + (token ? "?t=" + encodeURIComponent(token) : "");

  var events = document.getElementById("events");
  var empty = events.querySelector(".empty");
  var chip = {
    backend: document.getElementById("chip-backend"),
    mode: document.getElementById("chip-mode"),
    state: document.getElementById("chip-state"),
    fps: document.getElementById("chip-fps"),
    device: document.getElementById("chip-device")
  };
  var banner = document.getElementById("banner");
  var dot = document.getElementById("link-dot");
  var pause = document.getElementById("pause");
  var resume = document.getElementById("resume");
  var note = document.getElementById("control-note");

  if (token) {
    pause.disabled = false;
    resume.disabled = false;
    note.textContent = "control enabled for this session";
  }

  function renderStatus(s) {
    chip.backend.textContent = s.backend || "–";
    chip.mode.textContent = s.mode || "–";
    chip.state.textContent = s.paused ? "paused" : "running";
    chip.state.style.color = s.paused ? "var(--warn)" : "var(--ok)";
    chip.fps.textContent = s.frames ? String(s.frames.fps) : "0";
    chip.device.textContent = s.device ? (s.device.name + " · " + (s.device.osVersion || "?")) : "–";
    banner.style.display = s.paused ? "block" : "none";
    if (s.frames && s.frames.lastError) {
      chip.fps.textContent = "error";
      chip.fps.style.color = "var(--bad)";
      chip.fps.title = s.frames.lastError;
    }
  }

  function poll() {
    fetch("/status.json", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (s) { dot.className = "dot"; renderStatus(s); })
      .catch(function () { dot.className = "dot off"; });
  }
  poll();
  setInterval(poll, 2000);

  function addEvent(ev) {
    if (empty && empty.parentNode === events) events.removeChild(empty);
    var row = document.createElement("div");
    row.className = "event";

    var time = document.createElement("time");
    time.textContent = new Date(ev.at).toLocaleTimeString();
    row.appendChild(time);

    var body = document.createElement("div");
    var line = document.createElement("div");
    line.className = "row";

    var act = document.createElement("span");
    act.className = "act";
    act.textContent = ev.kind === "status" ? "status" : (ev.action || "action");
    line.appendChild(act);

    if (ev.outcome) {
      var out = document.createElement("span");
      out.className = "out " + ev.outcome;
      out.textContent = ev.outcome;
      line.appendChild(out);
    }

    var meta = document.createElement("span");
    meta.className = "meta";
    var bits = [];
    if (ev.note) bits.push(ev.note);
    if (typeof ev.durationMs === "number") bits.push(ev.durationMs + "ms");
    if (ev.error) bits.push(ev.error.code + ": " + ev.error.message);
    if (ev.text) bits.push(ev.text.chars + " chars");
    meta.textContent = bits.join(" · ");
    line.appendChild(meta);
    body.appendChild(line);

    if (ev.detail && Object.keys(ev.detail).length) {
      var detail = document.createElement("div");
      detail.className = "meta";
      var keys = Object.keys(ev.detail);
      var parts = [];
      for (var i = 0; i < keys.length; i++) {
        var v = ev.detail[keys[i]];
        var text = typeof v === "string" ? v : JSON.stringify(v);
        if (text && text.length > 60) text = text.slice(0, 57) + "…";
        parts.push(keys[i] + "=" + text);
      }
      detail.textContent = parts.join("  ");
      body.appendChild(detail);
    }

    row.appendChild(body);
    events.insertBefore(row, events.firstChild);
    while (events.children.length > 200) events.removeChild(events.lastChild);
  }

  var source = new EventSource("/events");
  source.onmessage = function (message) {
    var payload = JSON.parse(message.data);
    if (payload.type === "snapshot") {
      var list = payload.events || [];
      for (var i = list.length - 1; i >= 0; i--) addEvent(list[i]);
      if (payload.status) renderStatus(payload.status);
    } else if (payload.type === "event") {
      addEvent(payload.event);
    }
  };
  source.onerror = function () { dot.className = "dot off"; };

  function control(path) {
    fetch(path, { method: "POST", headers: { "x-katoptron-token": token } })
      .then(function (r) { return r.json(); })
      .then(function (s) { renderStatus(s); poll(); })
      .catch(function () { note.textContent = "control request failed"; });
  }
  pause.onclick = function () { control("/pause"); };
  resume.onclick = function () { control("/resume"); };

  img.onerror = function () { dot.className = "dot off"; };
})();
</script>
</body>
</html>`;
}
