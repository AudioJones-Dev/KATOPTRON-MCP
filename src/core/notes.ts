import { appendFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const MAX_NOTE_CHARS = 200_000;

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "general";
}

/**
 * Per-app working notes, the same idea as mirroir's save_note: one lesson the
 * agent learned ("the Compose button is behind the pencil icon") that is worth
 * more next session than re-exploring the app.
 */
export class NoteStore {
  constructor(private readonly dir: string) {}

  private fileFor(app: string): string {
    return path.join(this.dir, `${safeName(app)}.md`);
  }

  async save(app: string, note: string, source = "agent"): Promise<string> {
    if (note.trim().length === 0) throw new Error("Refusing to save an empty note.");
    const file = this.fileFor(app);
    await mkdir(this.dir, { recursive: true });
    const stamp = new Date().toISOString();
    const block = `\n## ${stamp} (${source})\n\n${note.trim()}\n`;
    await appendFile(file, block, "utf8");
    return file;
  }

  async read(app: string): Promise<string> {
    const file = this.fileFor(app);
    if (!existsSync(file)) return "";
    const content = await readFile(file, "utf8");
    return content.slice(-MAX_NOTE_CHARS);
  }

  async list(): Promise<string[]> {
    const { readdir } = await import("node:fs/promises");
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  }
}
