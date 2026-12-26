/**
 * The host the UI runs on: the Android app (Capacitor) or a browser on the Vite
 * dev server. Call sites use `platform` and never name a dev-server route.
 */

import { Capacitor } from '@capacitor/core';
import type { Platform } from './types';
import { nativePlatform } from './native';
import { webPlatform } from './web';

export const platform: Platform = Capacitor.isNativePlatform() ? nativePlatform : webPlatform;

export type { BleEventChannel, DiscoveredRobot, Platform } from './types';
