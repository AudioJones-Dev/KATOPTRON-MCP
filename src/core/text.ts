/**
 * Files written by PowerShell's `Set-Content -Encoding utf8` (5.1) or Notepad
 * start with a UTF-8 BOM, and `JSON.parse` refuses it. Every config-ish file
 * katoptron reads goes through here so a BOM is a non-event rather than a
 * startup failure the user cannot see.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
