import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { teamContract, TeamMessage } from "./lib/team-contract";
import type { z } from "zod";

type Snapshot = z.infer<typeof teamContract.murmur_team_snapshot.output>;
type Route = Snapshot["routes"][number];

const boardUrl = "https://content.aimindset.org/murmur/";
const routeKey = (route: Route) => JSON.stringify([route.profileId, route.route.id]);
const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
const formatDate = (value: string | number) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Дата неизвестна" : dateFormat.format(date);
};

function routeStatus(route: Route) {
  if (route.error) return "Ошибка";
  if (!route.route.enabled) return "Приём выключен";
  return route.lastCheckedAt ? "Приём включён" : "Ожидает проверки";
}

export function TeamMurmurPage() {
  const rpc = useRpc<typeof teamContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [history, setHistory] = useState<{ route: string; messages: TeamMessage[] } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const request = useRef(0);
  const load = useCallback(async () => {
    const revision = ++request.current;
    try {
      const result = await rpc.call("murmur_team_snapshot", null);
      if (revision !== request.current) return;
      setSnapshot(result);
      setError(false);
    } catch {
      if (revision === request.current) setError(true);
    }
  }, [rpc]);
  useEffect(() => {
    void load();
    const timer = setInterval(load, 20_000);
    return () => { clearInterval(timer); request.current++; };
  }, [load]);
  useRealtime("murmur-team-changed", load);

  const route = snapshot?.routes.find((item) => routeKey(item) === selected);
  useEffect(() => {
    setHistoryError(null);
    if (!route) return;
    let active = true;
    const key = routeKey(route);
    rpc.call("murmur_team_messages", { profileId: route.profileId, routeId: route.route.id }).then(
      ({ messages }) => { if (active) setHistory({ route: key, messages }); },
      () => { if (active) setHistoryError(key); },
    );
    return () => { active = false; };
  }, [rpc, route]);

  const messages = route && history?.route === routeKey(route) ? history.messages : undefined;
  const canShowHistory = route && historyError !== routeKey(route);
  return <main className="mx-auto flex h-full w-full max-w-[108rem] flex-col overflow-auto bg-background text-foreground">
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
      <div>
        <p className="text-[10px] font-medium uppercase tracking-widest text-muted-foreground">AI Mindset · BB</p>
        <h1 className="text-2xl font-semibold tracking-tight">Murmur</h1>
      </div>
      <div className="flex flex-wrap gap-2 text-xs">
        <a className="rounded-sm border border-border px-3 py-2 hover:bg-accent" href={boardUrl} target="_blank" rel="noreferrer">Личный борт ↗</a>
        <button className="rounded-sm border border-border px-3 py-2 hover:bg-accent" type="button" onClick={load}>Обновить</button>
      </div>
    </header>
    {error && <p className="border-b border-border px-5 py-3 text-sm text-red-500" role="alert">
      {snapshot ? "Обновление не удалось. На экране предыдущий срез." : "Состояние подключений недоступно."}
    </p>}
    {!snapshot && !error && <p className="px-5 py-4 text-sm text-muted-foreground" role="status">Читаю подключения…</p>}
    {snapshot && <>
      <div className="grid min-w-0 lg:grid-cols-[minmax(15rem,1fr)_minmax(0,2fr)]">
        <section aria-label="Маршруты" className="min-w-0 border-b border-border lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-3">
            <h2 className="text-sm font-semibold">Маршруты</h2>
            <span className="font-mono text-xs text-muted-foreground">{snapshot.routes.length}</span>
          </div>
          {snapshot.routes.length === 0 && <p className="px-5 py-4 text-sm text-muted-foreground">
            Подключений пока нет. Источник и беседы добавляются в настройках Murmur.
          </p>}
          <ul>{snapshot.routes.map((item) => {
            const key = routeKey(item);
            const isSelected = selected === key;
            return <li key={key} className="border-b border-border last:border-b-0">
              <button type="button" aria-pressed={isSelected} onClick={() => setSelected(key)}
                className={`w-full border-l-2 px-[18px] py-3 text-left hover:bg-accent ${isSelected ? "border-l-red-500 bg-accent" : "border-l-transparent"}`}>
                <span className="block break-words text-sm font-medium">{item.profileLabel} · {item.route.peerId}</span>
                <span className={`mt-1 block font-mono text-xs ${item.error ? "text-red-500" : "text-muted-foreground"}`}>{routeStatus(item)}</span>
              </button>
            </li>;
          })}</ul>
        </section>
        <section aria-label="Переписка" className="min-w-0">
          <header className="border-b border-border px-5 py-3">
            <h2 className="text-sm font-semibold">{route ? route.route.peerId : "Переписка"}</h2>
            {route && <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{route.route.conversationId}</p>}
          </header>
          {route ? <>
            <p className="break-words px-5 py-3 font-mono text-xs text-muted-foreground">
              {route.owner} · {route.agentId} · {route.lastCheckedAt ? formatDate(route.lastCheckedAt) : "Проверок пока нет"}
            </p>
            {route.error && <p className="px-5 pb-3 text-sm text-red-500">{route.error}</p>}
            {!canShowHistory && <p className="px-5 pb-3 text-sm text-red-500" role="status">История недоступна. Проверьте источник и identity.</p>}
            {canShowHistory && !messages && <p className="px-5 pb-3 text-sm text-muted-foreground" role="status">Читаю историю…</p>}
            {canShowHistory && messages?.length === 0 && <p className="px-5 pb-3 text-sm text-muted-foreground">Сохранённых сообщений нет.</p>}
            {canShowHistory && messages?.map((message) => <article className="border-t border-border px-5 py-3" key={`${message.direction}:${message.msgId}`}>
              <div className="break-all font-mono text-xs text-muted-foreground">{message.sender} · {formatDate(message.createdAt)} · {message.direction === "inbound" ? "входящее" : "исходящее"}</div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm">{message.text}</p>
            </article>)}
            <details className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer">Источник и тред</summary>
              <p className="mt-2 break-all font-mono">{route.hostId} · {route.route.threadId}</p>
            </details>
          </> : <p className="px-5 py-4 text-sm text-muted-foreground">{snapshot.routes.length ? "Выберите маршрут, чтобы открыть его историю." : "Личная очередь доступна на борте Murmur."}</p>}
        </section>
      </div>
      <details className="border-y border-border">
        <summary className="cursor-pointer px-5 py-3 text-sm font-semibold">Квитанции BB <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">{snapshot.receipts.length}</span></summary>
        {snapshot.receipts.length ? <ul className="space-y-2 border-t border-border px-5 py-3 font-mono text-xs">
          {snapshot.receipts.map((receipt) => <li key={receipt.sourceId} className="break-all">
            {formatDate(receipt.updatedAt)} · <strong>{receipt.status}</strong> · {receipt.profileId}/{receipt.routeId} · {receipt.msgId}{receipt.queueId && ` · ${receipt.queueId}`}
          </li>)}
        </ul> : <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">Поступлений в очередь BB пока нет.</p>}
      </details>
    </>}
  </main>;
}
