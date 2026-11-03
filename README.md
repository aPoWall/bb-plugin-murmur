# bb-plugin-murmur — Murmur внутри BB

Панель и маршрутизатор [Murmur](https://github.com/alexfrmn/murmur) для [BB](https://getbb.app):
беседы, пиры, входящие, привязка беседы к треду, автоответчик и доставка входящих в треды BB
настоящим ходом — мгновенно по `onReceive`-хуку демона или поллингом.

## Командный режим: несколько host и явная автоочередь

Настройка `mode=team` включает отдельный профильный runtime и панель:
источник Murmur остаётся на своей enrolled машине, входящие идут в очередь
существующего треда нужного проекта. Identity, owner, peer/conversation,
source/target host и граница истории задаются явно. Новые маршруты выключены
по умолчанию. Дедуп использует ID конверта, полный текст сохраняется;
usage проверяется при фактическом dispatch. Отправки peer, JARVIS relay,
автосоздания сессий и смены provider в этом режиме нет.

Профили без секретов: [team-profiles.example.json](team-profiles.example.json).
Настройка, ограничения и перенос с существующего forwarder:
[docs/team-mode.md](docs/team-mode.md). Старый `legacy` остаётся режимом
по умолчанию, с прежними лейнами, quiet responder и таблицами.

## Что делает

- **Беседы** — список из `local_messages` murmur.db (только чтение): непрочитанное, последняя
  реплика, участники, куда уходит входящее (лейн по зоне или свой тред).
- **Доставка** — новое входящее становится ходом треда: беседа, привязанная к треду, идёт в него;
  остальное — в дежурный лейн по `murmur-lanes.json` (та же логика, что у `bb-murmur-bridge.py`).
  Хук демона бьёт в `POST /api/v1/plugins/murmur/http/inbound` (только локально) — доставка сразу;
  фоновый поллинг каждые 20 с страхует.
- **Привязка** — «ты сейчас работаешь с этой беседой»: `bb murmur bind <conv> --self` из треда,
  «Свой тред» в панели (закреплённый тред по `prompts/murmur-dedicated.md`), или существующий `thr_…`.
- **Указание треду** — поле «В тред» в панели: Alex пишет человеку, а отправляет тред — с подписью
  и под гейтами. Для DM есть `relay`: подготовленный ответ исполняется через локальный tool server
  Claude Code без обращения к модели; работает и при исчерпанной подписной квоте Claude.
- **Consent** — id тредов-ответчиков экспортируются в `~/.bb/murmur-router-threads.json`; хук
  `murmur-reply-consent-guard.sh` (scope router) пускает `murmur_send` в любую беседу только им.
- **Автоответчик** — окно тихих часов, `reply_to_all`, состояние окна, BB automation и резервный таймер.

## Установка

```sh
npm install
bb plugin build .
bb plugin install --yes path:/opt/lifecoach/bb-plugins/bb-plugin-murmur
bb murmur status
```

Хук демона (`agent-config.json`): `"onReceive": "/opt/lifecoach/bb-plugins/bb-plugin-murmur/scripts/murmur-onreceive-bb.sh"`,
затем перезапуск `murmur-daemon-jarvis.service`. Без хука работает поллинг.

Переменные окружения сервера BB (все необязательны): `MURMUR_DB`, `MURMUR_AGENT_CONFIG`,
`MURMUR_SELF_AGENT`, `MURMUR_LANES_FILE`, `MURMUR_PROMPTS_DIR`, `MURMUR_RESPONDER_DIR`,
`MURMUR_RESPONDER_AUTOMATION`, `MURMUR_ROUTER_EXPORT`, `MURMUR_POLL_SECONDS`.

## CLI

```
bb murmur status | list | show <conv> [-n N] | bind <conv> (--self|--new|--thread id) | unbind <conv> | deliver | tell <conv> <текст>
```

Правка → `bb plugin build . && bb plugin reload murmur`.

## Устойчивый relay (0.5.0)

Операционные команды и границы — [скилл Murmur](skills/murmur/SKILL.md).
`relay --check` выполняет тот же путь и все гейты, но не ставит сообщение в транспорт.
`outbox` показывает устойчивый msg_id, состояние задания и фактический transport status.
`enqueued` не означает доставку: квитанция отдельно (`acked`), ответ пира отдельно.

На этом хосте дополнены два существующих Claude Code hook:

- `outbound-signature-guard.sh` определяет автора по BB thread provider, если вызов идёт через model-free relay;
- `murmur-reply-consent-guard.sh` проверяет `send_owners` из экспорта, чтобы старый лейн после квоты не отправлял дубль.

Без этих дополнений Codex-письмо отсекается по подписи. Ключи Murmur и согласия не входят в пакет.
Точные дополнения действующих hook сохранены в `scripts/hook-patches/`; перед переносом сверить
целевые версии и применять с проверкой контекста, не заменяя чужие hook целиком.
`scripts/guarded-send.py` требует процесс Claude Code MCP среди родителей, проверяет реальный тред,
входящее, адресата и владельца; загружает действующие outbound hooks из global/project/local settings.
Неизвестный hook, отказ, таймаут или недоступная проверка закрывают отправку. Чужие thread IDs не принимаются.

При rate-limit лейна плагин переключает входящие на существующий `fallbackThread`; разрешения не расширяются.

**0.5.1 — резерв по живости Claude, а не по упавшему ходу.** Ход в лимите не падает, а часами висит в ретраях,
и `turn.failed` не приходит (20.10: AIM-лейн 3 ч 14 мин, письма Саши ждали 5–10 ч). Теперь перед каждой
доставкой плагин спрашивает Account Pooler (`bb pool account list --json`, кэш 60 с): если у Claude нет
включённого аккаунта в `ready` ниже порога 0.98 по 5 ч и 7 д, письмо для любого Claude-треда — лейна,
привязки или сессии — сразу уходит в `fallbackThread` с пометкой исходного треда (`lane=failover:<маршрут>`).
Тот же проход передаёт резерву письма за 6 ч, которые уже лежат в Claude-тредах без исходящего в беседе
(`status=failover`). Пул не ответил — маршрут не меняется. Проверка: `node --test tests/claude-down.test.mjs`.

**0.5.2 — отдельный тред-резерв.** `fallbackThread` — Codex-тред «Murmur · Резерв (Codex)» с рубрикой лейна
(промпт `scripts/bb-automations/prompts/murmur-lane-reserve.md`), а не тред чужой переписки. Резерв попадает в экспорт
роутера как `lane:reserve` вида `lane`: router-consent даёт ему отвечать по рубрике A через `relay` во всех беседах,
кроме занятых чужим владельцем. Ответ резерва не закрепляет беседу (affinity его не учитывает), а владение беседой
от поздних дублей у резерва живёт `MURMUR_RESERVE_OWN_HOURS` (6 ч) вместо 72 ч — иначе ожившие лейны не могли бы
отвечать. Гейта действий для Codex-треда нет (общий app-server без `BB_THREAD_ID`), границу действий держит промпт,
отправку — гейты relay. Восстановить: `bb plugin config murmur set fallbackThread <thr_id>`.
Если время reset отсутствует, пауза 15 минут. Ошибки инструментов/аппрувов не запускают failover.
Настройки, журнал и пауза переживают reload. Пока поддержан model-free relay только для локального vault,
Codex/Claude Code и DM из двух участников. Pi и групповые каналы используют явный `--via-lane`.

Проверки:

```sh
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --experimental-strip-types --test tests/reliability.test.ts
node --experimental-strip-types --test tests/team.test.ts
bb plugin build .
node --test tests/failover.test.mjs tests/claude-down.test.mjs
```
