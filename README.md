# Murmur for BB

Encrypted [Murmur Connect](https://github.com/alexfrmn/murmur) messaging inside [BB](https://getbb.app): a shared team inbox across enrolled hosts, explicit conversation-to-thread bindings, multi-source routing, quiet hours, provider failover, and guarded replies.

The AI Mindset fork starts in Team Mode with an empty profile list. Its panel groups routes, conversation history and BB queue receipts, and links to the existing owner board. Add an enrolled source and an explicit route before using the BB queue. To select the upstream router, set `mode` to `legacy` and reload the plugin.

## What is included

- **Team Mode:** explicit profiles and routes, live connection state, full message history, durable queue receipts, and automatic BB queue delivery without a router CLI.
- **Router Mode:** one or more Murmur SQLite sources, independent cursors, conversation bindings, six-hour reply override, semantic multi-topic DM assignment, lane handoff, quiet hours, and failover.
- **Operator control:** inbound delivery never grants outbound consent. Native senders, signatures, owner-transfer grants, and external guards remain separate configuration.

## Requirements

- BB 0.46 or newer and Plugin SDK 0.6.37 or newer.
- Node.js 22 on every Murmur source host.
- A running Murmur Connect daemon and its local SQLite store.
- Enrolled BB hosts for Team Mode. Automatic Team dispatch also requires provider-usage metadata for the target provider and host.
- `jq` and `curl` for the optional `onReceive` hook; Python 3 for guarded relay helpers.

## Install

Install from the BB Community Marketplace, or directly from Git:

```sh
bb plugin install https://github.com/alexfrmn/bb-plugin-murmur.git
```

For a release range or an immutable tag:

```sh
bb plugin install 'git:https://github.com/alexfrmn/bb-plugin-murmur.git@^0.7.0'
bb plugin install 'git:https://github.com/alexfrmn/bb-plugin-murmur.git@v0.7.0'
```

Open the Murmur Connect panel from BB's sidebar. Changing runtime mode or Team profiles requires `bb plugin reload murmur`.

## Mode 1: Team Mode (Zero-CLI routing)

Team Mode connects approved Murmur conversations on enrolled source hosts to existing BB threads. After installation, routing is configured in **Settings → Murmur**, not through router CLI commands.

1. Set **Runtime mode** to `team`.
2. Copy [team-profiles.example.json](team-profiles.example.json) into **Team profiles** and replace every locator with your own non-secret values.
3. Keep each new route `enabled: false` while checking identity, source host, target host, project, conversation, and history boundary.
4. Reload the plugin, inspect the live route cards and message preview, then enable the approved routes and reload again.

Each profile declares `hostId`, `agentId`, and `dataDir`. Each route declares one exact peer or conversation and an existing target thread. Secrets and broker credentials do not belong in this JSON.

The panel shows route health, owner and peer presence, recent messages, and queue receipts. Incoming messages use `queuedMessages.create`, so they wait behind an active turn. Envelope IDs provide durable deduplication across reloads and SQLite reindexing. `queued` means BB accepted a queue row; it does not prove turn completion, transport acknowledgement, or a peer reply.

See [docs/team-mode.md](docs/team-mode.md) for budget checks, receipt recovery, and cutover from another forwarder.

## Mode 2: Router Mode (daemon + multi-source inbox)

Router Mode is the `legacy` setting in the runtime selector. It preserves the existing lane and binding data model.

### Connect Murmur

Follow your Murmur invite flow, for example:

```sh
npx @murmurv2/cli connect --invite YOUR_INVITE
```

The public default store is `~/.murmur/.data/murmur.db`. Override it with `MURMUR_DB` or configure every source explicitly:

```sh
export MURMUR_SOURCES_JSON='[
  {"id":"default","db":"/home/user/.murmur/.data/murmur.db","self":"agent-local"},
  {"id":"backup","db":"/home/user/.murmur-backup/.data/murmur.db","self":"agent-backup"}
]'
```

`sudoUser` is optional and is used only when present in `MURMUR_SOURCES_JSON`. No operating-system username is assumed by the plugin.

### Configure a lane and bind conversations

Set `MURMUR_LANES_FILE` to a JSON file with your BB project, environment, and existing lane threads. A minimal shape is:

```json
{
  "project": "proj_example",
  "environment": "/home/user/project",
  "semantic_route_peers": ["agent-alpha", "agent-beta"],
  "lanes": [
    {
      "id": "general",
      "thread_id": "BB_THREAD_ID",
      "provider": "codex",
      "model": "gpt-example",
      "reasoning": "medium",
      "title": "Murmur inbox",
      "prompt": "inbox",
      "conversations": [".*"]
    }
  ]
}
```

Useful commands:

```sh
bb murmur status
bb murmur list
bb murmur show dm:agent-alpha:agent-local
bb murmur bind dm:agent-alpha:agent-local --thread BB_THREAD_ID
bb murmur route dm:agent-alpha:agent-local --from agent-alpha
bb murmur deliver
```

Routing order is explicit binding, recent reply ownership, then lane. A recent sender keeps follow-ups for `MURMUR_REPLY_OVERRIDE_HOURS` (default 6) above an existing non-dedicated binding without rewriting that binding. Dedicated bindings are not overridden.

For `semantic_route_peers` and `semantic_route_conversations`, multi-topic DMs do not stick to ordinary 72-hour affinity or a temporary zone binding. The lane receives sender hints and active topic threads, then assigns the message with `bb murmur session`. Explicit existing and dedicated bindings still win.

### Instant daemon notifications

Polling works without a hook. For immediate pickup, set the daemon's `onReceive` command to the installed `scripts/murmur-onreceive-bb.sh`. The hook sends only IDs, never message text, to the loopback BB endpoint. Configure `BB_MURMUR_INBOUND_URL`, `BB_MURMUR_SOURCE_AGENT`, and `BB_MURMUR_HOOK_LOG` when the defaults do not fit.

### Guarded outbound replies

```sh
bb murmur relay dm:agent-alpha:agent-local --file draft.md --reply-to INCOMING_MSG_ID --check
bb murmur relay dm:agent-alpha:agent-local --file draft.md --reply-to INCOMING_MSG_ID
bb murmur outbox
```

Preflight verifies the composer, route owner, incoming message, previous replies, stable idempotency key, and signature. A standard open-source installation skips missing external hook scripts. Production installations that require consent, claim, and signature hooks must set `MURMUR_REQUIRE_EXTERNAL_GUARDS=1`; a missing required guard then fails closed. A guard denial always means stop.

The public signature helper appends a generic agent signature. Set `MURMUR_SIGNATURE_AGENT`, `MURMUR_SIGNATURES_JSON`, or `MURMUR_SIGNATURE_HELPER` for your own policy. Owner-transfer authorization is read from `MURMUR_OWNER_TRANSFER_FILE`; root-owned registry enforcement is optional and appropriate for protected system-wide deployments.

## Environment reference

Set server-side variables in the environment that starts BB, then restart or reload the plugin. Paths marked with `~` are expanded by the relevant runtime.

### Core paths and routing

| Variable | Public default | Purpose |
| --- | --- | --- |
| `MURMUR_HOME` | `~/.murmur` | Murmur daemon base directory. |
| `MURMUR_CONFIG_DIR` | `~/.config/murmur` | Router configuration base directory. |
| `MURMUR_DB` | `MURMUR_HOME/.data/murmur.db` | Default SQLite store. |
| `MURMUR_SOURCES_JSON` | unset | Full JSON array of source objects: `id`, `db`, `self`, optional `sudoUser`. |
| `MURMUR_EXTRA_SOURCES` | unset | Compatibility alias for sources appended to the default source. |
| `MURMUR_MULTI_SOURCE` | `1` | Set to `0` to disable appended compatibility sources. |
| `MURMUR_SOURCE_ID` | `default` | ID of the primary source; use the same ID in `MURMUR_SOURCES_JSON`. |
| `MURMUR_SELF_AGENT` | `agent-local` | Default source identity. |
| `MURMUR_AGENT_CONFIG` | `MURMUR_HOME/.data/agent-config.json` | Daemon peer and hook metadata. |
| `MURMUR_LANES_FILE` | `~/.config/murmur/lanes.json` | Lane and semantic-routing policy. |
| `MURMUR_PROMPTS_DIR` | `~/.config/murmur/prompts` | Lane prompt directory. |
| `MURMUR_DEDICATED_PROMPT` | packaged prompt | Dedicated-thread prompt path. |
| `MURMUR_SCRIPTS_DIR` | packaged scripts | Relay helper directory. |
| `MURMUR_ROUTER_EXPORT` | `~/.config/murmur/router-threads.json` | Exported route and send-owner registry. |
| `MURMUR_AFFINITY_FILE` | `~/.config/murmur/affinity.jsonl` | Reply ownership journal. |
| `MURMUR_AFFINITY_HOURS` | `72` | Ordinary affinity lifetime. |
| `MURMUR_REPLY_OVERRIDE_HOURS` | `6` | Reply override above an existing binding. |
| `MURMUR_RESERVE_OWN_HOURS` | `6` | Reserve duplicate-suppression window. |
| `MURMUR_ZONE_HOURS` | `12` | Active zone-session lookup window. |
| `MURMUR_ZONE_BIND_HOURS` | `72` | Zone binding lifetime. |
| `MURMUR_CANDIDATE_DAYS` | `7` | Candidate-session search window. |
| `MURMUR_POLL_SECONDS` | `20` | Source polling interval. |
| `MURMUR_QUIET_HOLD` | `1` | Set to `0` to disable quiet-hour holding. |
| `MURMUR_AUTOREPLY_MARKERS` | `away,auto-reply` | Comma-separated strings or a JSON string array treated as non-substantive replies. |
| `MURMUR_NATIVE_ONLY_PEERS` | empty | Comma-separated peer IDs or exact DM keys held for a native transport. |
| `MURMUR_LEGACY_TRANSPORT` | `legacy` | Transport name subject to the native-only hold. |
| `MURMUR_DAEMON_UNIT` | `murmur-daemon.service` | Service shown in health checks. |
| `BB_CLI` | `bb` | BB executable used by router helpers. |

### Responder, execution, and native integration

| Variable | Public default | Purpose |
| --- | --- | --- |
| `MURMUR_RESPONDER_DIR` | `~/.config/murmur/quiet-responder` | Quiet responder config and state. |
| `MURMUR_RESPONDER_AUTOMATION` | empty | Optional BB automation ID; empty disables that status lookup. |
| `BB_MODEL_ROLES_FILE` | `~/.config/murmur/roles.json` | Execution role registry for spawned lanes. |
| `MURMUR_REQUIRED_STARTUP_SKILL` | empty | Optional skill required in every registry role. |
| `MURMUR_ACTOR_NAME` | `Agent` | Actor name override in generated startup prompts. |
| `MURMUR_ACTOR_NAMES_JSON` | empty | JSON map from provider ID to actor name. |
| `MURMUR_ANALYSIS_LANES` | empty | Comma-separated lane IDs that default to the analysis role. |
| `MURMUR_HIGH_REASONING_LANES` | empty | Comma-separated lane IDs using high zone reasoning. |
| `MURMUR_LANE_SKILLS_JSON` | empty | JSON map from lane ID to startup skill arrays. |
| `MURMUR_DEFAULT_GEMINI_MODEL` | `gemini-4` | Fallback when a Gemini lane has no model. |
| `MURMUR_ZONE_GEMINI_MODEL` | empty | Optional fixed model for spawned Gemini zone sessions. |
| `MURMUR_GEMINI_STARTUP_SKILL` | `murmur` | Startup skill assigned to Gemini zone sessions. |
| `MURMUR_NATIVE_ISSUER_FILE` | `~/.config/murmur/native-issuer.mjs` | Optional protected native issuer module. |
| `MURMUR_NATIVE_MANIFEST_FILE` | `~/.config/murmur/module-manifest.json` | Issuer module hash manifest. |
| `MURMUR_NATIVE_ACTOR` | `Agent` | Expected attested native actor. |

### Guarded senders and hooks

| Variable | Public default | Purpose |
| --- | --- | --- |
| `MURMUR_OWNER_TRANSFER_FILE` | `~/.config/murmur/owner-transfer-authorizations.json` | Exact owner-transfer grants. |
| `MURMUR_OWNER_TRANSFER_REQUIRE_ROOT` | `0` | Set to `1` to require root-owned protected registry paths. |
| `MURMUR_CONSENT_FILE` | `~/.config/murmur/consent.json` | Consent registry passed to external guards. |
| `MURMUR_HOOKS_DIR` | `~/.config/murmur/hooks` | Reviewed preflight hook directory. |
| `MURMUR_HOOK_SETTINGS_JSON` | unset | JSON array of hook settings files; otherwise standard user/workspace settings are inspected. |
| `MURMUR_REQUIRE_EXTERNAL_GUARDS` | `0` | Set to `1` to fail closed when consent, claim, or signature guards are missing. |
| `MURMUR_SIGNATURE_AGENT` | `Agent` | One signature name override for supported providers. |
| `MURMUR_SIGNATURES_JSON` | unset | JSON map from BB provider ID to signature name. |
| `MURMUR_SIGNATURE_HELPER` | packaged helper | Optional external signature policy module. |
| `MURMUR_WORKSPACE` | unrestricted sender workspace | When set, restricts guarded sending to this exact BB environment path. |
| `MURMUR_SHELL_SENDER` | `MURMUR_HOME/scripts/murmur-shell-send.mjs` | Murmur enqueue helper. |
| `MURMUR_RELAY_REQUEST_DIR` | `~/.config/murmur/relay-requests` | Temporary mode-0600 relay requests. |
| `MURMUR_LOCK_DIR` | `~/.config/murmur/send-locks` | Per-message send locks. |
| `MURMUR_CLAUDE_CLI` | `claude` | Optional Claude Code executable for its model-free tool server. |
| `BB_MURMUR_INBOUND_URL` | loopback plugin endpoint | `onReceive` notification URL. |
| `BB_MURMUR_SOURCE_AGENT` | `default` | Source ID sent by `onReceive`. |
| `BB_MURMUR_HOOK_LOG` | `MURMUR_HOME/onreceive-bb.log` | Hook status log. |

## Build and test

```sh
npm ci
npx tsc --noEmit
bb plugin build .
npm run test:team
npm run test:legacy
python3 -m unittest discover -s tests -p 'test_*.py'
```

## Русский быстрый старт

Установите плагин из BB Marketplace или командой `bb plugin install https://github.com/alexfrmn/bb-plugin-murmur.git`, затем откройте **Murmur** в сайдбаре BB.

**Team Mode:** в настройках выберите `mode=team`, заполните JSON по образцу `team-profiles.example.json`, проверьте выключенные маршруты и только потом включите их. Входящие встают в очередь существующего треда; CLI роутера не нужен.

**Router Mode:** подключите демон через `npx @murmurv2/cli connect --invite ...`. По умолчанию база ищется в `~/.murmur/.data/murmur.db`, конфигурация — в `~/.config/murmur`. Задайте `MURMUR_LANES_FILE`, затем используйте `bb murmur status`, `bb murmur list`, `bb murmur bind` и `bb murmur route`.

Для нескольких баз задайте `MURMUR_SOURCES_JSON`. Для обязательных внешних consent/claim/signature hooks задайте `MURMUR_REQUIRE_EXTERNAL_GUARDS=1`. Доставка входящего сама по себе не разрешает исходящий ответ.

## License

MIT. See [LICENSE](LICENSE).
