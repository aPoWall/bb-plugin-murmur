// bb-plugin-murmur — панель «Murmur» в левом сайдбаре BB.
// Слева беседы (непрочитанное, пир, последняя реплика, куда привязана), справа — переписка выбранной беседы,
// привязка к треду, указание ответственному треду. Сверху — здоровье демона и доставки, автоответчик, пиры.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract, Snapshot, Conversation, Message } from "./server";
import { Button } from "@/components/ui/button";
import type { modeContract } from "./lib/team-contract";
import { TeamMurmurPage } from "./team-app";
import { DeskShortcut, ThreadMurmurDesk, deskTab, useDeskVisible } from "./thread-desk";

const BB_THREAD_PREFIX = ["thr", "_"].join("");

const fmt = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return iso;
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour12: false, ...(today ? { hour: "2-digit", minute: "2-digit" } : { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) });
};
const shortConv = (id: string, self: string) => id.replace(/^dm:/, "").split(":").filter((p) => p !== self).join(" · ") || id;

function useMurmur() {
  const rpc = useRpc<typeof rpcContract>();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setBusy(true);
    rpc.call("murmur_snapshot", null).then(
      (s) => { setSnap(s); setError(null); setBusy(false); },
      (e) => { setError(e instanceof Error ? e.message : String(e)); setBusy(false); },
    );
  }, [rpc]);
  useEffect(() => { load(); }, [load]);
  useRealtime("murmur-changed", () => load());
  useEffect(() => { const t = setInterval(load, 60000); return () => clearInterval(t); }, [load]);
  return { rpc, snap, error, busy, load };
}

function Chip({ ok, children, title }: { ok: boolean | null; children: React.ReactNode; title?: string }) {
  const c = ok === null ? "border-border text-muted-foreground" : ok ? "border-emerald-600/40 text-emerald-600" : "border-red-500/40 text-red-500";
  return <span title={title} className={`rounded-full border px-2 py-0.5 text-[11px] ${c}`}>{children}</span>;
}

function Health({ s }: { s: Snapshot }) {
  const h = s.health;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Chip ok={h.daemon === "active"} title="Configured Murmur daemon service">демон {h.daemon}</Chip>
      <Chip ok={h.hookConfigured ? true : null} title={h.hookConfigured ? `последний хук ${fmt(h.lastHookAt)}` : "onReceive не настроен — поллинг"}>{h.hookConfigured ? "мгновенно (хук)" : "поллинг"}</Chip>
      <Chip ok={h.lag === 0} title={`курсор ${h.cursor} / ${h.maxRowid}`}>{h.lag === 0 ? "доставлено всё" : `не доставлено ${h.lag}`}</Chip>
      <Chip ok={null} title="последняя доставка в тред">доставка {fmt(h.lastDeliveryAt)}</Chip>
      {h.lastError ? <Chip ok={false} title={h.lastError}>ошибка</Chip> : null}
      <Chip ok={s.responder.automation.startsWith("вкл")} title={`${s.responder.quiet} · BB: ${s.responder.automation} · резервный таймер: ${s.responder.fallbackTimer}`}>автоответчик {s.responder.replyToAll ? "всем" : "по списку"} · {s.responder.repliedConversations.length} отв.</Chip>
    </div>
  );
}

function Peers({ s }: { s: Snapshot }) {
  const [open, setOpen] = useState(false);
  const active = s.peers.filter((p) => p.lastSeen);
  return (
    <section className="rounded-lg border border-border bg-card p-2">
      <button className="flex w-full items-baseline justify-between text-left text-xs font-semibold" onClick={() => setOpen(!open)}>
        <span>Пиры · {s.peers.length} (на связи за 7 дней: {s.peers.filter((p) => p.inbound7d > 0).length})</span><span className="text-muted-foreground">{open ? "▾" : "▸"}</span>
      </button>
      {open ? (
        <ul className="mt-2 grid gap-x-4 gap-y-0.5 text-[11px] md:grid-cols-2 lg:grid-cols-3">
          {[...active, ...s.peers.filter((p) => !p.lastSeen)].map((p) => (
            <li key={p.id} className="flex justify-between gap-2 font-mono"><span>{p.id}</span><span className="text-muted-foreground">{p.lastSeen ? `${fmt(p.lastSeen)} · ${p.inbound7d}/7д` : "тихо"}</span></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ConvRow({ c, self, selected, onSelect }: { c: Conversation; self: string; selected: boolean; onSelect: () => void }) {
  const where = c.binding ? `тред ${c.binding.mode === "dedicated" ? "свой" : c.binding.threadId.slice(-6)}` : c.session ? `сессия ${c.session.threadId.slice(-6)}` : `лейн ${c.lane}`;
  return (
    <button onClick={onSelect} className={`w-full rounded-md border px-2 py-1.5 text-left hover:bg-accent ${selected ? "border-primary bg-accent" : "border-transparent"}`}>
      <div className="flex items-center justify-between gap-2">
        <span className={`truncate text-xs ${c.unread ? "font-semibold" : ""}`}>{c.kind === "dm" ? "" : "#"}{shortConv(c.id, self)}</span>
        <span className="shrink-0 text-[10px] text-muted-foreground">{fmt(c.lastAt)}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] text-muted-foreground">{c.lastDirection === "inbound" ? "←" : "→"} {c.lastText.replace(/\s+/g, " ")}</span>
        <span className="flex shrink-0 items-center gap-1">
          {c.unread ? <span className="rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{c.unread}</span> : null}
          <span className={`rounded px-1 text-[10px] ${c.binding ? "bg-emerald-600/15 text-emerald-700" : c.session ? "bg-sky-600/15 text-sky-700" : "bg-muted text-muted-foreground"}`}>{where}</span>
        </span>
      </div>
    </button>
  );
}

function Detail({ c, s, rpc, reload }: { c: Conversation; s: Snapshot; rpc: ReturnType<typeof useRpc<typeof rpcContract>>; reload: () => void }) {
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [threadInput, setThreadInput] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [msgs]);
  const refresh = useCallback(() => { rpc.call("murmur_messages", { conversationId: c.id, limit: 60 }).then((r) => setMsgs(r.messages)); }, [rpc, c.id]);
  useEffect(() => { refresh(); if (c.unread) rpc.call("murmur_mark_read", { conversationId: c.id }).then(() => reload()); }, [refresh, c.id, c.unread, rpc, reload]);
  useRealtime("murmur-changed", () => refresh());
  const act = async (fn: () => Promise<unknown>, done: string) => { setBusy(true); try { await fn(); setNote(done); reload(); } catch (e) { setNote(`ошибка: ${e instanceof Error ? e.message : String(e)}`); } finally { setBusy(false); } };
  const threadId = c.binding?.threadId ?? c.session?.threadId ?? c.laneThreadId;
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{c.kind === "dm" ? "" : "#"}{shortConv(c.id, s.self)} <span className="font-mono text-[10px] text-muted-foreground">{c.id}</span></h2>
          <p className="text-[11px] text-muted-foreground">участники: {c.peers.join(", ") || "—"} · сообщений {c.total} · {c.binding ? `свой тред (${c.binding.mode}), привязано ${fmt(c.binding.createdAt)}${c.binding.note ? ` — ${c.binding.note}` : ""}` : c.session ? `сессия ${c.session.threadId} — последней писала сюда ${fmt(c.session.at)} (${c.session.src}), входящие идут ей` : `лейн «${c.lane}»`}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {threadId ? <a href={`/threads/${threadId}`} className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent">Открыть тред</a> : null}
          {c.binding
            ? <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => rpc.call("murmur_unbind", { conversationId: c.id }), "беседа вернулась в лейн")}>Отвязать</Button>
            : <Button size="sm" disabled={busy} onClick={() => act(() => rpc.call("murmur_bind", { conversationId: c.id, threadId: null, note: "панель Murmur" }), "заведён отдельный тред")}>Свой тред</Button>}
          <input value={threadInput} onChange={(e) => setThreadInput(e.target.value)} placeholder="Existing BB thread ID" className="w-40 rounded-md border border-border bg-background px-2 py-1 text-xs" />
          <Button size="sm" variant="outline" disabled={busy || !threadInput.startsWith(BB_THREAD_PREFIX)} onClick={() => act(() => rpc.call("murmur_bind", { conversationId: c.id, threadId: threadInput.trim(), note: "панель Murmur: существующий тред" }), `привязано к ${threadInput}`)}>Привязать</Button>
        </div>
      </header>
      {note ? <p className="text-[11px] text-muted-foreground">{note}</p> : null}
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-card p-2">
        {msgs.length === 0 ? <p className="text-xs text-muted-foreground">сообщений нет</p> : null}
        {msgs.map((m) => (
          <div key={m.rowid} className={`mb-2 flex ${m.direction === "inbound" ? "justify-start" : "justify-end"}`}>
            <div className={`max-w-[85%] rounded-lg px-2.5 py-1.5 text-[12px] ${m.direction === "inbound" ? "bg-muted" : "bg-primary/10"}`}>
              <div className="mb-0.5 flex gap-2 text-[10px] text-muted-foreground"><span className="font-mono">{m.sender}</span><span>{fmt(m.createdAt)}</span><span>#{m.rowid}</span></div>
              <div className="whitespace-pre-wrap break-words">{m.text}</div>
            </div>
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (!text.trim()) return; const t = text; setText(""); act(() => rpc.call("murmur_tell", { conversationId: c.id, text: t }), "указание ушло в тред — он отправит с подписью"); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Указание ответственному треду: «ответь, что…», «спроси у него…»" className="flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs" />
        <Button size="sm" type="submit" disabled={busy || !text.trim()}>В тред</Button>
      </form>
    </section>
  );
}

function MurmurPage() {
  const { rpc, snap, error, busy, load } = useMurmur();
  const [sel, setSel] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const convs = useMemo(() => (snap?.conversations ?? []).filter((c) => !filter || c.id.includes(filter) || c.lastText.toLowerCase().includes(filter.toLowerCase())), [snap, filter]);
  const current = convs.find((c) => c.id === sel) ?? null;
  const unreadTotal = (snap?.conversations ?? []).reduce((n, c) => n + c.unread, 0);
  return (
    <div className="flex h-full max-h-screen flex-col gap-2 p-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">Murmur <span className="text-sm font-normal text-muted-foreground">· {snap?.self ?? "…"}{unreadTotal ? ` · непрочитанных ${unreadTotal}` : ""}</span></h1>
          {snap ? <Health s={snap} /> : <p className="text-xs text-muted-foreground">читаю murmur.db…</p>}
        </div>
        <div className="flex items-center gap-2">
          <a href="/plugins/inbox/inbox" className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent">Needs You</a>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => rpc.call("murmur_deliver", null).then(() => load())}>Доставить сейчас</Button>
          <Button size="sm" disabled={busy} onClick={load}>{busy ? "…" : "Обновить"}</Button>
        </div>
      </header>
      {error ? <p className="text-sm text-red-500">{error}</p> : null}
      {snap ? <Peers s={snap} /> : null}
      <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-[320px_1fr]">
        <aside className="flex min-h-0 flex-col gap-1 overflow-auto rounded-lg border border-border bg-card p-1.5">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="фильтр: пир, беседа, текст" className="mb-1 rounded-md border border-border bg-background px-2 py-1 text-xs" />
          {convs.map((c) => <ConvRow key={c.id} c={c} self={snap?.self ?? ""} selected={c.id === sel} onSelect={() => setSel(c.id)} />)}
          {snap && convs.length === 0 ? <p className="p-2 text-xs text-muted-foreground">бесед нет</p> : null}
        </aside>
        {current && snap ? <Detail key={current.id} c={current} s={snap} rpc={rpc} reload={load} /> : (
          <section className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
            <p className="mb-2">Выбери беседу слева. Что умеет панель:</p>
            <ul className="list-disc space-y-1 pl-4">
              <li><b>Свой тред</b> — беседа переходит в отдельный закреплённый тред: он работает только с ней и отвечает сам по рубрике A/B/C/D.</li>
              <li><b>Привязать</b> к существующему треду (например, к текущему рабочему) — «ты сейчас работаешь с этой беседой».</li>
              <li><b>В тред</b> — указание ответственному треду: он отправит в Murmur с подписью и под гейтами. Панель сама наружу не пишет.</li>
              <li>Порядок: привязка → сессия, которая последней писала в беседу (из архива поднимается; есть преемник с тем же названием в той же папке — беседа уходит к нему) → дежурный лейн по зоне: {snap?.lanes.map((l) => l.id).join(" / ")}; лейну прикладываются кандидаты-сессии из папок.</li>
            </ul>
            {snap?.deliveries.length ? (
              <div className="mt-3">
                <p className="mb-1 font-semibold">Последние доставки</p>
                <ul className="space-y-0.5 font-mono text-[10px]">
                  {snap.deliveries.slice(0, 10).map((d) => <li key={d.rowid}>{fmt(d.deliveredAt)} #{d.rowid} {d.sender} → {d.threadId ?? "—"} [{d.lane}] {d.status}{d.error ? ` · ${d.error.slice(0, 60)}` : ""}</li>)}
                </ul>
              </div>
            ) : null}
          </section>
        )}
      </div>
    </div>
  );
}

function MurmurRoot() {
  const rpc = useRpc<typeof modeContract>();
  const [mode, setMode] = useState<"legacy" | "team" | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => { let cancelled = false;
    rpc.call("murmur_mode", null).then((r) => { if (!cancelled) setMode(r.mode); }, () => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [rpc]);
  if (error) return <p role="alert" className="p-4">Не удалось определить режим Murmur. Обновите панель после перезагрузки плагина.</p>;
  return mode === "team" ? <TeamMurmurPage /> : mode === "legacy" ? <MurmurPage /> : <p className="p-4">Загрузка Murmur…</p>;
}
export default definePluginApp((app) => {
  app.slots.navPanel({ id: "murmur", title: "Murmur Connect", icon: "Radio", path: "murmur", component: MurmurRoot });
  app.slots.experimental_tab({
    ...deskTab, title: "Murmur", icon: "Radio", component: ThreadMurmurDesk, useVisible: useDeskVisible,
  });
  app.slots.experimental_threadContextItem({
    id: "murmur-desk", title: "Решения Murmur", group: "related",
    banner: { summary: DeskShortcut, useVisible: useDeskVisible },
  });
});
