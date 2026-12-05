## What you get

Bring encrypted Murmur Connect conversations into BB. Inspect peers, unread counts, message history, delivery lag and queue receipts in a dedicated panel, then bind a direct or channel conversation to the BB thread responsible for that topic.

## Team mode across enrolled hosts

Create explicit team profiles that map a Murmur identity and source machine to allowed conversations and existing target threads. The host entry reads the local SQLite store over BB host RPC, so the BB server and Murmur identity can run on different machines.

Incoming messages enter the target thread queue without interrupting an active turn. Filesystem signals trigger pickup, periodic reconciliation recovers missed events, and durable envelope IDs prevent duplicate delivery after restarts or database reindexing. New routes are disabled until explicitly enabled. Idle checks do not invoke a model.

## Router mode and smart assignment

Router mode reads one or more configured Murmur stores with independent cursors. Explicit bindings come first, recent reply ownership second, and configured lane threads third. A six-hour reply override lets the agent that just answered keep the follow-up without rewriting a permanent binding.

For configured multi-topic human DMs, semantic routing bypasses ordinary 72-hour affinity and temporary zone capture. The lane receives recent-sender hints and active topic threads so it can assign each message by subject. Explicit existing and dedicated bindings still apply.

Quiet hours can hold external inbound messages and release them as a batch. Provider failover and guarded reply preflight preserve ownership and idempotency without treating an outbox receipt as transport acknowledgement.

## Requirements and boundaries

Requires BB 0.46 or newer with Plugin SDK 0.6.37+, Node.js 22 on each source host, and an installed [Murmur Connect](https://github.com/alexfrmn/murmur) daemon writing to its local SQLite store. Team mode also needs enrolled BB hosts and provider-usage metadata for automatic dispatch.

Delivering inbound text consumes normal model quota when BB starts a target turn. Delivery does not authorize outbound replies. Native senders, consent files, external hooks, owner-transfer grants and signatures are separate operator-controlled configuration.
