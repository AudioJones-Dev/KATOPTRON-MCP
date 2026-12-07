import spawn from "cross-spawn";
import { KatoptronError } from "./errors.js";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface CommandOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Only keep the last N bytes of output. WDA and device logs can be huge. */
  maxOutputBytes?: number;
}

/**
 * Run a program without a shell, so user-supplied text can never be
 * interpreted as a command. cross-spawn handles Windows .cmd shims.
 */
export function runCommand(
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxOutput = options.maxOutputBytes ?? 1_000_000;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new KatoptronError(
          "spawn_failed",
          `Could not start "${command}": ${error instanceof Error ? error.message : String(error)}`,
          "Check the path in katoptron.config.json, or run `katoptron doctor`.",
        ),
      );
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      return next.length > maxOutput ? next.slice(next.length - maxOutput) : next;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, timeoutMs);

    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const hint =
        error.code === "ENOENT"
          ? `"${command}" was not found. Install it, or point to it in katoptron.config.json.`
          : undefined;
      reject(new KatoptronError("spawn_failed", error.message, hint));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Run a command and fail with a useful message when it exits non-zero. */
export async function runChecked(  command: string,
  args: string[],
  options: CommandOptions & { what?: string } = {},
): Promise<CommandResult> {
  const result = await runCommand(command, args, options);
  if (result.timedOut) {
    throw new KatoptronError(
      "command_timeout",
      `${options.what ?? command} timed out after ${options.timeoutMs ?? 30_000}ms.`,
      "The device may be busy, locked or disconnected.",
    );
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
    throw new KatoptronError(
      "command_failed",
      `${options.what ?? command} exited with code ${result.code}${detail ? `: ${detail}` : "."}`,
      "Run the same command by hand to see the full output.",
    );
  }
  return result;
}

/** Like runCommand, but a missing binary is a result instead of an exception. */
export async function runSoft(
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  try {
    return await runCommand(command, args, options);
  } catch (error) {
    return {
      code: -1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
}

/** Pull every complete JSON object out of mixed human/JSON output. */
export function extractJsonLines(output: string): unknown[] {
  const found: unknown[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      found.push(JSON.parse(line));
    } catch {
      // Not a complete JSON line: ignore rather than fail the whole command.
    }
  }
  return found;
}
