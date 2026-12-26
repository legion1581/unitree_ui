/**
 * The host the UI runs on. Call sites use `platform` and never name a dev
 * server route themselves, so a native shell only has to supply another
 * `Platform` here.
 */

import type { Platform } from './types';
import { webPlatform } from './web';

export const platform: Platform = webPlatform;

export type { BleEventChannel, DiscoveredRobot, Platform } from './types';
