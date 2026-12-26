/**
 * Network scanner for auto-detecting Unitree robots.
 *
 * The platform layer performs the UDP multicast on the family-specific groups:
 *   * Go2: 231.1.1.1
 *   * G1:  231.1.1.2 + 239.255.1.1
 * Both families use the same query port (10131) and reply port (10134).
 */

import type { RobotFamily } from '../api/unitree-cloud';
import { platform, type DiscoveredRobot } from '../platform';

export type ScanResult = DiscoveredRobot;

/** Scan for robots of the given family via the built-in UDP multicast scanner.
 *  Pass `sn` to target a single robot by serial number — required for G1
 *  firmware ≥ 1.5.1, which silently drops untargeted multicast queries
 *  (see docs / multicast_responder.py). Without `sn`, only broadcast-
 *  responsive firmwares (Go2 + G1 < 1.5.1) reply. */
export async function scanForRobots(
  family: RobotFamily,
  onProgress?: (msg: string) => void,
  sn?: string,
): Promise<ScanResult[]> {
  onProgress?.(sn
    ? `Starting UDP multicast scan for ${family} (SN ${sn})...`
    : `Starting UDP multicast scan for ${family}...`);

  try {
    const robots = await platform.scanRobots(family, 3000, sn);

    if (robots.length > 0) {
      onProgress?.(`Found ${robots.length} robot(s)`);
      return robots;
    }

    onProgress?.('No robots found on network');
    return [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
      onProgress?.('Scanner service not running. Start with: node server/scanner.mjs');
    } else {
      onProgress?.(`Scan failed: ${msg}`);
    }
    return [];
  }
}
