import { useEffect, useState } from "react";
import { experimental_useAppPanel, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { deskConfigSchema, modeContract } from "./lib/team-contract";

type Desk = z.infer<typeof deskConfigSchema>;
type DeskProps = { threadId: string };

export const deskTab = { id: "murmur-desk", context: { kind: "thread" }, availability: "fixed" } as const;
const board = "https://content.aimindset.org/murmur/";
const boardLink = (params: Record<string, string>) => board + "?" + new URLSearchParams(params).toString();

function useDesk(threadId: string) {
  const rpc = useRpc<typeof modeContract>();
  const [config, setConfig] = useState<Desk | null>(null);
  useEffect(() => {
    let active = true;
    rpc.call("murmur_desk", { threadId }).then(
      (value) => { if (active) setConfig(value); },
      () => { if (active) setConfig(null); },
    );
    return () => { active = false; };
  }, [rpc, threadId]);
  return config?.threadId === threadId ? config : null;
}

export function useDeskVisible({ threadId }: DeskProps) {
  return useDesk(threadId) !== null;
}

export function DeskShortcut() {
  const panel = experimental_useAppPanel();
  return <button type="button" className="rounded px-2 py-1 font-medium hover:bg-accent"
    onClick={() => panel.openTab({ tab: deskTab })}>Решения Murmur</button>;
}

export function ThreadMurmurDesk({ threadId }: DeskProps) {
  const config = useDesk(threadId);
  if (!config) return null;
  return <section className="grid gap-4 text-sm">
    <header className="grid gap-2">
      <h2 className="font-semibold">Murmur</h2>
      <a className="w-fit rounded border border-border px-3 py-2 font-medium hover:bg-accent"
        href={boardLink({ section: "home" })} target="_blank" rel="noreferrer">Текущие решения ↗</a>
    </header>
    <nav aria-label="Люди">
      <h3 className="mb-1 font-medium">Люди</h3>
      <ul className="divide-y divide-border">
        {config.people.map(({ id, name }) => {
          const actor = "person:" + id;
          return <li key={id} className="flex items-center justify-between gap-2">
            <a className="rounded py-2 hover:bg-accent"
              href={boardLink({ section: "history", actor })}
              aria-label={`История · ${name}`}
              target="_blank" rel="noreferrer">{name} ↗</a>
            <a className="shrink-0 rounded px-2 py-2 hover:bg-accent"
              href={boardLink({ section: "contacts", actor })}
              aria-label={`Связь · ${name}`}
              target="_blank" rel="noreferrer">Связь ↗</a>
          </li>;
        })}
      </ul>
    </nav>
  </section>;
}
