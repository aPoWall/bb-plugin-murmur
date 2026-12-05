// Official BB RPC/CLI surface for a staged owner-transfer service.
// No model-supplied event body, env identity, or arbitrary callback is accepted.
import { readFile, lstat } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';

export const GRANTS_PATH = process.env.MURMUR_OWNER_TRANSFER_FILE
  ?? join(os.homedir(), '.config', 'murmur', 'owner-transfer-authorizations.json');
const REQUIRE_ROOT = process.env.MURMUR_OWNER_TRANSFER_REQUIRE_ROOT === '1';

export async function readProtectedGrant(authorizationId) {
  const expectedUid = REQUIRE_ROOT ? 0 : (typeof process.getuid === 'function' ? process.getuid() : 0);
  for (let path = GRANTS_PATH; ; path = dirname(path)) {
    const info = await lstat(path);
    const unsafeWriter = (info.mode & 0o022) && !(info.mode & 0o1000);
    if (info.isSymbolicLink() || info.uid !== expectedUid && !(!REQUIRE_ROOT && info.uid === 0) || unsafeWriter) {
      throw new Error('untrusted_authorization_registry');
    }
    if (path === '/') break;
  }
  const info = await lstat(GRANTS_PATH);
  if (!info.isFile() || info.size > 131072) throw new Error('invalid_authorization_registry');
  const registry = JSON.parse(await readFile(GRANTS_PATH, 'utf8'));
  if (registry.version !== 1 || !Array.isArray(registry.grants)) throw new Error('invalid_authorization_registry');
  const grants = registry.grants.filter(row => row.authorizationId === authorizationId);
  if (grants.length !== 1 || grants[0].revoked === true) throw new Error('unknown_or_revoked_authorization');
  return grants[0];
}

export function ownerTransferRpcDefinition(z) {
  return {
    input: z.object({ transferId: z.string(), conversationId: z.string(), fromOwner: z.string(),
      toOwner: z.string(), replyTo: z.string(), authorizationId: z.string(), expectedRevision: z.number().int().nonnegative() }).strict(),
    output: z.record(z.string(), z.unknown()),
  };
}

export function registerOwnerTransferRpc(bb, { z, defineRpcContract, service }) {
  const contract = defineRpcContract({
    murmur_owner_transfer: ownerTransferRpcDefinition(z),
  });
  // Authenticated local BB RPC. The independently read direct user event and
  // protected exact grant authorize the operation, not a client thread label.
  bb.rpc.register(contract, { murmur_owner_transfer: input => service.transfer(input) });
}

export async function ownerTransferCli(rest, service) {
  const allowed = new Set(['--request-id', '--from-owner', '--to-owner', '--reply-to', '--authorization', '--expected-revision']);
  const [conversationId, ...args] = rest;
  if (!conversationId || conversationId.startsWith('--')) throw new Error('conversation_required');
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (!allowed.has(args[i]) || args[i] in flags || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid_transfer_cli_flags');
    const flag = args[i]; flags[flag] = args[i + 1]; i++;
  }
  if (Object.keys(flags).length !== allowed.size || !/^(0|[1-9][0-9]*)$/.test(flags['--expected-revision'])) throw new Error('missing_transfer_cli_flags');
  const result = await service.transfer({ transferId: flags['--request-id'], conversationId,
    fromOwner: flags['--from-owner'], toOwner: flags['--to-owner'], replyTo: flags['--reply-to'],
    authorizationId: flags['--authorization'], expectedRevision: Number(flags['--expected-revision']) });
  return { exitCode: 0, stdout: JSON.stringify(result) };
}
