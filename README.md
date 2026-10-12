# bb-plugin-murmur — Murmur внутри BB

Панель и маршрутизатор [Murmur](https://github.com/alexfrmn/murmur) для [BB](https://getbb.app):
беседы, пиры, входящие, привязка беседы к треду, автоответчик и доставка входящих в треды BB
настоящим ходом — мгновенно по `onReceive`-хуку демона или поллингом.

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
  и под гейтами. Плагин сам наружу не пишет.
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
