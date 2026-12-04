import type { VlessConfig } from '@/shared/types';
import {
  findMatchingServer,
  getServerEndpointKey,
  isServerRepresented,
} from '@/shared/serverIdentity';

/**
 * Keep the live session's catalog row when a refresh would drop it.
 * Live server is identified by the session owner, not by monitor/xray flags.
 * A merely selected row is not kept: once a refresh succeeds, the catalog is
 * what the subscriptions serve now (see `findSelectedServerSuccessor`).
 */
export function preserveActiveServerIfNeeded(
  refreshedServers: VlessConfig[],
  existingServers: VlessConfig[],
  liveServerId: string | null,
): VlessConfig[] {
  if (
    !liveServerId ||
    isServerRepresentedById(refreshedServers, liveServerId)
  ) {
    return refreshedServers;
  }
  const preserved = existingServers.find(
    (server) => server.uuid === liveServerId,
  );
  if (!preserved || isServerRepresented(refreshedServers, preserved)) {
    return refreshedServers;
  }
  return [preserved, ...refreshedServers];
}

/**
 * Where the selection goes when a refresh dropped the selected row and no
 * live session holds it: the same server under a new uuid, else the only row
 * its subscription now serves at the same endpoint (3x-ui, for one, hands
 * out a random REALITY shortId on every fetch). Several or none: no
 * successor, so the selection is cleared rather than guessed.
 */
export function findSelectedServerSuccessor(
  refreshedServers: VlessConfig[],
  previous: VlessConfig,
): VlessConfig | null {
  const identical = findMatchingServer(refreshedServers, previous);
  if (identical) {
    return identical;
  }
  const endpoint = getServerEndpointKey(previous);
  const candidates = refreshedServers.filter(
    (server) =>
      server.source === previous.source &&
      server.subscriptionId === previous.subscriptionId &&
      getServerEndpointKey(server) === endpoint,
  );
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function isServerRepresentedById(
  servers: VlessConfig[],
  serverId: string,
): boolean {
  return servers.some((server) => server.uuid === serverId);
}
