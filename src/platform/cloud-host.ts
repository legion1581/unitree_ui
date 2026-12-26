/** Unitree cloud endpoints, shared by the dev-server proxy and the native app. */

/** EdgeOne's WAF only lets the mobile app's HTTP client through. */
export const CLOUD_USER_AGENT = 'okhttp/4.11.0';

/** Fixed set of hosts, so a request can't be pointed anywhere else. */
export function cloudHostname(region?: string, service?: string): string {
  if (service === 'unistore') return 'unistore-api.unitree.com';
  return region === 'cn' ? 'robot-api.unitree.com' : 'global-robot-api.unitree.com';
}
