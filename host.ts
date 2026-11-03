import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./lib/team-contract";
import { readSource, verifySource } from "./lib/team-source";
import { basename } from "node:path";

// Only watches and bounded readonly SQL run on the enrolled source host. No sender or model.
const watched = new Map<string, { dispose(): Promise<void> }>();
export default experimental_defineHostEntry({
  contract: hostContract, experimental_signals: hostSignals,
  handlers: {
    read: async (input) => readSource(input),
    watch: async (input, context) => {
      await verifySource(input.dataDir, input.agentId);
      const key = JSON.stringify(input);
      if (!watched.has(key)) {
        const subscription = await context.experimental_watch({ rootPath: input.dataDir, debounceMs: 100, maxWaitMs: 500 }, async (event) => {
          if (event.kind !== "changed" || event.changes.some((c) => ["murmur.db", "murmur.db-wal"].includes(basename(c.path)))) {
            await context.experimental_emitSignal("changed", { profileId: input.profileId });
          }
        });
        watched.set(key, subscription);
      }
      return { watching: true };
    },
  },
  dispose: async () => { await Promise.all([...watched.values()].map((w) => w.dispose())); watched.clear(); },
});
