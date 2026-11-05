import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { teamContract, TeamMessage } from "./lib/team-contract";
import type { z } from "zod";

type Snapshot = z.infer<typeof teamContract.murmur_team_snapshot.output>;
export function TeamMurmurPage() {
  const rpc = useRpc<typeof teamContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<TeamMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    rpc.call("murmur_team_snapshot", null).then((s) => { setSnapshot(s); setError(null); },
      () => setError("Не удалось прочитать состояние подключений"));
  }, [rpc]);
  useEffect(() => { load(); const timer = setInterval(load, 20_000); return () => clearInterval(timer); }, [load]);
  useRealtime("murmur-team-changed", load);
  useEffect(() => {
    let cancelled = false;
    setMessages([]);
    const route = snapshot?.routes.find((r) => JSON.stringify([r.profileId, r.route.id]) === selected);
    if (route) rpc.call("murmur_team_messages", { profileId: route.profileId, routeId: route.route.id }).then(
      (r) => { if (!cancelled) setMessages(r.messages); },
      () => { if (!cancelled) setError("Источник недоступен или не прошёл проверку identity"); });
    return () => { cancelled = true; };
  }, [rpc, selected, snapshot]);
  return <div className="flex h-full flex-col gap-3 overflow-auto p-4">
    <header><h1 className="text-lg font-semibold">Murmur · команда</h1>
      <p className="text-xs text-muted-foreground">Разрешённые подключения и очередь BB. Ответы peer готовятся черновиками.</p></header>
    {error ? <p role="alert" className="text-sm text-red-500">{error}</p> : null}
    {snapshot?.routes.length === 0 ? <p>Добавьте явные профили и маршруты в настройках плагина, затем перезагрузите его. Новые маршруты по умолчанию выключены.</p> : null}
    <div className="grid gap-2">
      {snapshot?.routes.map((r) => {
        const key = JSON.stringify([r.profileId, r.route.id]);
        return <button key={key} className="rounded-md border border-border bg-card p-3 text-left" onClick={() => setSelected(key)}>
          <strong>{r.profileLabel} · {r.owner}</strong>
          <div className="break-all text-xs">{r.agentId} ↔ {r.route.peerId} · {r.route.conversationId}</div>
          <div className="text-xs text-muted-foreground">{r.route.enabled ? "Автоочередь включена" : "Приём выключен"} · источник {r.hostId} · тред {r.route.threadId}</div>
          {r.error ? <div className="text-xs text-red-500">{r.error}</div> : null}
          <div className="text-xs text-muted-foreground">Проверка: {r.lastCheckedAt ? new Date(r.lastCheckedAt).toLocaleString() : "ещё не выполнялась"}</div>
        </button>;
      })}
    </div>
    {selected ? <section aria-label="Переписка" className="rounded-md border border-border p-3">
      <h2 className="mb-2 font-semibold">Последние сообщения разрешённой беседы</h2>
      {messages.map((m) => <article className="mb-3" key={`${m.direction}:${m.msgId}`}>
        <div className="text-xs text-muted-foreground">{m.sender} · {m.createdAt} · {m.direction}</div>
        <div className="whitespace-pre-wrap break-words text-sm">{m.text}</div>
      </article>)}
    </section> : null}
    <section><h2 className="font-semibold">Квитанции очереди</h2>
      <p className="text-xs text-muted-foreground">queued подтверждает приём в очередь BB; handoff – импорт прежней квитанции. Завершение turn и ответ peer проверяются отдельно. submitting/uncertain требуют сверки; автоматического повтора нет.</p>
      <ul className="mt-2 space-y-1 text-xs">{snapshot?.receipts.map((r) => <li key={r.sourceId} className="break-all">
        {r.profileId}/{r.routeId} · {r.msgId} · <strong>{r.status}</strong> · {r.queueId ?? "без подтверждённого queue ID"}
      </li>)}</ul>
    </section>
  </div>;
}
