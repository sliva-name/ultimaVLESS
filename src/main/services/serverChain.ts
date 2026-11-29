import type { VlessConfig } from '@/shared/types';
import {
  PROTOCOL_NAMES,
  type ServerChainView,
} from '@/shared/views/serverDetails';
import { getServerRepository } from '@/main/infrastructure/persistence';
import { configService } from './ConfigService';
import { chainBlockReason, chainCandidates } from './configGenerator/chain';

/** What the details card shows about a server's chain. */
export function describeChain(
  server: VlessConfig,
  servers: readonly VlessConfig[],
  chains: Record<string, string>,
): ServerChainView {
  const viaId = chains[server.uuid] ?? null;
  const view: ServerChainView = {
    viaId,
    options: chainCandidates(server, servers, chains).map((candidate) => ({
      id: candidate.uuid,
      name: candidate.name,
      // As the server list writes it: an HTTP proxy over TLS is "HTTPS".
      protocol:
        candidate.protocol === 'http' && candidate.security === 'tls'
          ? 'HTTPS'
          : (PROTOCOL_NAMES[candidate.protocol ?? 'vless'] ??
            String(candidate.protocol)),
    })),
  };
  if (viaId && !servers.some((candidate) => candidate.uuid === viaId)) {
    view.viaMissing = true;
  }
  const blocked = chainBlockReason(server, chains);
  if (blocked) view.blocked = blocked;
  return view;
}

/**
 * Checks a new "connect through" choice against the chain rules; returns
 * the error to show, or null when it may be saved.
 */
export function chainChoiceError(
  server: VlessConfig,
  viaId: string | null,
  servers: readonly VlessConfig[],
  chains: Record<string, string>,
): string | null {
  if (viaId === null) return null;
  const blocked = chainBlockReason(server, chains);
  if (blocked) return `This server cannot go through another one (${blocked}).`;
  const allowed = chainCandidates(server, servers, chains).some(
    (candidate) => candidate.uuid === viaId,
  );
  return allowed ? null : 'That server cannot be the first of this chain.';
}

/**
 * The server `server` is reached through, from the saved chains. A chain
 * whose first server is gone fails instead of going direct: the second one
 * may be reachable only through it.
 */
export function resolveChainVia(server: VlessConfig): VlessConfig | undefined {
  const viaId = configService.getServerChains()[server.uuid];
  if (!viaId) return undefined;
  const via = getServerRepository().get(viaId);
  if (!via) {
    throw new Error(
      'The server this one connects through is no longer in the list. Choose another one, or "Directly", in its details.',
    );
  }
  return via;
}
