import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// BB's build can preserve the source import.meta.url; direct bundle imports use
// dist/server.js instead. Both must resolve the packaged prompts directory.
export function dedicatedPromptPath(moduleUrl: string): string {
  const directory = dirname(fileURLToPath(moduleUrl));
  const root = basename(directory) === "dist" ? dirname(directory) : directory;
  return join(root, "prompts", "murmur-dedicated.md");
}
