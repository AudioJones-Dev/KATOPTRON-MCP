import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_PERMISSIONS } from "../core/policy.js";

const CONFIG_TEMPLATE = {
  backend: "auto",
  stateDir: ".katoptron",
  screenshotsDir: ".katoptron/screenshots",
  notesDir: ".katoptron/notes",
  flowsDir: ".katoptron/flows",
  policyFile: "permissions.json",
  auditFile: ".katoptron/audit.jsonl",
  backends: {
    "ios-usb": {
      goIosPath: "ios",
      wdaUrl: "http://127.0.0.1:8100",
      screenshotTimeoutMs: 20_000,
    },
    vibeview: {
      command: "vibeview",
      waitForSessionMs: 180_000,
    },
    mock: {
      deviceName: "Mock iPhone",
    },
  },
  mcp: {
    maxElements: 200,
  },
  monitor: {
    enabled: false,
    host: "127.0.0.1",
    port: 8789,
    fps: 2,
    control: true,
  },
};

const STATE_GITIGNORE = `# Local device state: audit trail, screenshots, notes, recorded flows.
* 
!.gitignore
`;

export async function writeDefaultFiles(cwd: string, force: boolean): Promise<string> {
  const created: string[] = [];
  const skipped: string[] = [];

  const write = async (relative: string, content: string): Promise<void> => {
    const target = path.join(cwd, relative);
    if (existsSync(target) && !force) {
      skipped.push(relative);
      return;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    created.push(relative);
  };

  await write("katoptron.config.json", `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`);
  await write("permissions.json", `${JSON.stringify(DEFAULT_PERMISSIONS, null, 2)}\n`);
  await write(path.join(".katoptron", ".gitignore"), STATE_GITIGNORE);

  const lines = ["katoptron init", ""];
  if (created.length > 0) lines.push(...created.map((file) => `  created  ${file}`));
  if (skipped.length > 0) {
    lines.push(...skipped.map((file) => `  exists   ${file} (use --force to overwrite)`));
  }
  lines.push(
    "",
    "Next steps:",
    "  1. katoptron doctor",
    "  2. katoptron serve --backend mock     # try the whole loop with no hardware",
    "  3. Connect a real iPhone: docs/setup-ios-usb.md",
    "  4. Add the server to your MCP client: docs/tools.md",
    "",
    "The default policy is mode=act with app launching requiring confirmation.",
    "Edit permissions.json to make it stricter (read_only) or looser.",
  );
  return `${lines.join("\n")}\n`;
}
