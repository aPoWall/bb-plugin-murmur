import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// BB's build can preserve the source import.meta.url; direct bundle imports use
// dist/server.js instead. Both must resolve the packaged prompts directory.
export function pluginRootPath(moduleUrl: string): string {
  const directory = dirname(fileURLToPath(moduleUrl));
  return basename(directory) === "dist" ? dirname(directory) : directory;
}

export function dedicatedPromptPath(moduleUrl: string): string {
  return join(pluginRootPath(moduleUrl), "prompts", "murmur-dedicated.md");
}
