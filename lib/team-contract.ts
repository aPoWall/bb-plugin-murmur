import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const routeSchema = z.object({
  id, peerId: z.string().min(1).max(160), conversationId: z.string().min(1).max(500),
  threadId: z.string().regex(/^(?:thread-[a-zA-Z0-9-]+|[a-z]+_[a-zA-Z0-9_-]+)$/),
  projectId: z.string().regex(/^proj_[a-zA-Z0-9_-]+$/),
  targetHostId: z.string().min(1),
  since: z.iso.datetime({ offset: true }),
  enabled: z.boolean().default(false),
  previouslyQueuedMsgIds: z.array(z.string().min(1).max(160)).max(10_000).default([]),
}).strict();
export const profileSchema = z.object({
  id, label: z.string().min(1).max(120), owner: z.string().min(1).max(120),
  hostId: z.string().min(1), agentId: z.string().min(1).max(160),
  dataDir: z.string().min(1).max(4096),
  routes: z.array(routeSchema).min(1).max(32),
}).strict();
export const teamConfigSchema = z.object({
  schemaVersion: z.literal(1), profiles: z.array(profileSchema).max(16),
}).strict().superRefine((config, ctx) => {
  const ids = new Set<string>(), sources = new Set<string>();
  for (const p of config.profiles) {
    if (ids.has(p.id)) ctx.addIssue({ code: "custom", message: "Duplicate profile id" });
    ids.add(p.id);
    const routes = new Set<string>();
    for (const r of p.routes) {
      if (routes.has(r.id)) ctx.addIssue({ code: "custom", message: "Duplicate route id" });
      routes.add(r.id);
      // One authoritative destination for a source, even across aliased profiles.
      const source = JSON.stringify([p.agentId, r.peerId, r.conversationId]);
      if (sources.has(source)) ctx.addIssue({ code: "custom", message: "Duplicate source route" });
      sources.add(source);
    }
  }
});
export type TeamProfile = z.infer<typeof profileSchema>;
export type TeamRoute = z.infer<typeof routeSchema>;

export const teamMessageSchema = z.object({
  rowid: z.number().int().positive(), msgId: z.string().min(1).max(160),
  direction: z.enum(["inbound", "outbound"]), sender: z.string(),
  conversationId: z.string(), createdAt: z.string(), text: z.string().max(256_000),
});
export type TeamMessage = z.infer<typeof teamMessageSchema>;
export const sourceReadSchema = z.object({
  dataDir: z.string(), agentId: z.string(), peerId: z.string(), conversationId: z.string(),
  since: z.iso.datetime({ offset: true }), afterRowid: z.number().int().min(0),
  limit: z.number().int().min(1).max(16).default(16),
  history: z.boolean().default(false),
}).strict();
export const hostContract = defineRpcContract({
  read: {
    experimental_retryable: true,
    input: sourceReadSchema,
    output: z.object({ messages: z.array(teamMessageSchema).max(16), maxRowid: z.number().int().min(0) }),
  },
  watch: {
    input: z.object({ profileId: id, dataDir: z.string(), agentId: z.string() }).strict(),
    output: z.object({ watching: z.boolean() }),
  },
});
export const hostSignals = { changed: { payload: z.object({ profileId: id }).strict() } };

export const deskConfigSchema = z.object({
  threadId: z.string().regex(/^thr_[a-z0-9]+$/),
  people: z.array(z.object({
    id: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,79}$/),
    name: z.string().trim().min(1).max(80),
  }).strict()).max(24).refine((people) => new Set(people.map(({ id }) => id)).size === people.length),
}).strict();

export const modeContract = defineRpcContract({
  murmur_mode: { input: z.null(), output: z.object({ mode: z.enum(["legacy", "team"]) }) },
  murmur_desk: {
    input: z.object({ threadId: z.string() }).strict(),
    output: deskConfigSchema.nullable(),
  },
});
export const teamReceiptSchema = z.object({
  sourceId: z.string(), profileId: z.string(), routeId: z.string(), msgId: z.string(),
  threadId: z.string(), status: z.string(), queueId: z.string().nullable(), updatedAt: z.number(),
});
export const teamPanelRouteSchema = z.object({
  profileId: z.string(), profileLabel: z.string(), owner: z.string(), hostId: z.string(), agentId: z.string(),
  route: routeSchema, lastCheckedAt: z.number().nullable(), error: z.string().nullable(),
});
export const teamContract = defineRpcContract({
  murmur_team_snapshot: {
    input: z.null(), output: z.object({
      routes: z.array(teamPanelRouteSchema), receipts: z.array(teamReceiptSchema),
    }),
  },
  murmur_team_messages: {
    input: z.object({ profileId: id, routeId: id }).strict(),
    output: z.object({ messages: z.array(teamMessageSchema) }),
  },
  murmur_team_sync: { input: z.null(), output: z.object({ queued: z.number(), uncertain: z.number() }) },
});
