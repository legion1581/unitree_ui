/**
 * LAN discovery protocol, shared by the dev-server scanner and the native one.
 *
 * Same wire protocol on every family, only the multicast group(s) differ:
 *   * Query  → group:10131  {"name":"unitree_dapengche"[,"sn":"..."]}
 *   * Reply  ← group:10134  {sn, ip, ...}
 *
 * G1 firmware ≥ 1.5.1 has an SN filter in multicast_responder.py: the robot
 * drops queries whose `sn` doesn't match its own, so callers must pass `sn` to
 * reach it. Queries without `sn` still work on Go2 and G1 < 1.5.1.
 */

export const QUERY_PORT = 10131;
export const REPLY_PORT = 10134;

const GO2_GROUPS = ['231.1.1.1'];
// G1, R1, As2 and H2 run the same webrtc_dds_bridge multicast_responder.py.
const EXPLORER_GROUPS = ['231.1.1.2', '239.255.1.1'];

export function discoveryGroups(family: string): string[] {
  return ['G1', 'R1', 'As2', 'H2'].includes(family) ? EXPLORER_GROUPS : GO2_GROUPS;
}

export function discoveryQuery(sn?: string): string {
  return JSON.stringify(sn ? { name: 'unitree_dapengche', sn } : { name: 'unitree_dapengche' });
}

/**
 * Parse a reply; null when it isn't one we asked for. The reply port is shared,
 * so a scan also hears other robots: drop SNs we didn't target, and Go2 (SN
 * starts with B) versus Explorer robots (SN starts with E). Unknown SN formats
 * are let through so a new one doesn't silently break discovery.
 */
export function parseDiscoveryReply(raw: string, family: string, sn?: string): { sn: string; ip: string } | null {
  let data: { sn?: string; ip?: string };
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data?.sn || !data.ip) return null;
  if (sn && data.sn !== sn) return null;
  const first = data.sn[0].toUpperCase();
  if (first === (family === 'Go2' ? 'E' : 'B')) return null;
  return { sn: data.sn, ip: data.ip };
}
