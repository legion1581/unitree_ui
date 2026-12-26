import type { Plugin } from 'vite';
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import os from 'node:os';
import { CLOUD_USER_AGENT, cloudHostname } from './platform/cloud-host';
import { QUERY_PORT, REPLY_PORT, discoveryGroups, discoveryQuery, parseDiscoveryReply } from './platform/discovery';

/** Non-internal IPv4 addresses of this machine, one per interface. */
function physicalIpv4Addresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (!iface.internal && iface.family === 'IPv4') out.push(iface.address);
    }
  }
  return out;
}

// ── UDP Multicast Scanner (embedded) ──
// Protocol (ports, groups, reply filtering): see platform/discovery.ts

const DEFAULT_SCAN_TIMEOUT = 3000;

function scanForRobots(family: string, timeoutMs = DEFAULT_SCAN_TIMEOUT, sn?: string): Promise<Array<{ sn: string; ip: string }>> {
  const groups = discoveryGroups(family);
  const queryPayload = discoveryQuery(sn);
  return new Promise((resolve, reject) => {
    const results: Array<{ sn: string; ip: string }> = [];
    const seen = new Set<string>();

    const receiver = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    receiver.on('error', (err) => {
      receiver.close();
      reject(err);
    });

    receiver.on('message', (msg) => {
      const robot = parseDiscoveryReply(msg.toString(), family, sn);
      if (!robot || seen.has(robot.sn)) return;
      seen.add(robot.sn);
      results.push(robot);
      console.log(`[scanner] Found ${family} robot: SN=${robot.sn} IP=${robot.ip}`);
    });

    // Join and query on every physical IPv4 interface. With several adapters
    // (WSL / Hyper-V / VirtualBox on Windows, Docker bridges, VPNs) the OS
    // otherwise picks one for multicast and it is often not the one the
    // robot is on, so the scan comes back empty.
    const ifaces = physicalIpv4Addresses();

    receiver.bind(REPLY_PORT, () => {
      for (const g of groups) {
        if (ifaces.length === 0) {
          try { receiver.addMembership(g); } catch { /* may already be member */ }
        }
        for (const iface of ifaces) {
          try { receiver.addMembership(g, iface); } catch { /* already member / unsupported */ }
        }
      }

      const buf = Buffer.from(queryPayload);
      const senders = (ifaces.length ? ifaces : [undefined]).map((iface) => {
        const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        s.on('error', (err) => console.warn(`[scanner] Sender error via ${iface ?? 'default'}:`, err.message));
        const ready = new Promise<void>((res) => s.bind(0, iface, () => {
          if (iface) {
            try { s.setMulticastInterface(iface); } catch { /* ignore */ }
          }
          res();
        }));
        return { s, iface, ready };
      });

      let sent = 0;
      const sendQuery = (): void => {
        // Query every group in the family, from every interface, each iteration.
        for (const { s, iface, ready } of senders) {
          ready.then(() => {
            for (const g of groups) {
              s.send(buf, 0, buf.length, QUERY_PORT, g, (err) => {
                if (err) console.warn(`[scanner] Send error to ${g} via ${iface ?? 'default'}:`, err.message);
              });
            }
          });
        }
        sent++;
        if (sent < 3) setTimeout(sendQuery, 200);
        else setTimeout(() => senders.forEach(({ s }) => { try { s.close(); } catch { /* ignore */ } }), 100);
      };
      sendQuery();
    });

    setTimeout(() => {
      for (const g of groups) {
        if (ifaces.length === 0) {
          try { receiver.dropMembership(g); } catch { /* not a member */ }
        }
        for (const iface of ifaces) {
          try { receiver.dropMembership(g, iface); } catch { /* not a member */ }
        }
      }
      receiver.close();
      resolve(results);
    }, timeoutMs);
  });
}

// ── Vite Plugin ──

export function robotProxyPlugin(): Plugin {
  return {
    name: 'robot-proxy',
    configureServer(server) {
      const defaultPrintUrls = server.printUrls.bind(server);

      server.printUrls = () => {
        const urls = server.resolvedUrls;
        if (!urls) {
          defaultPrintUrls();
          return;
        }

        for (const url of urls.local) {
          server.config.logger.info(`  ->  Local:   ${url}`);
        }
        for (const url of urls.network) {
          server.config.logger.info(`  ->  Network: ${url}`);
        }
        if (urls.network.length === 0) {
          server.config.logger.info('  ->  Network: run `npm run dev:host` to expose on your LAN');
        }
      };

      // Handle /scan requests directly (no separate scanner process needed)
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url || '/', 'http://localhost');

        if (url.pathname === '/scan' && req.method === 'GET') {
          const timeout = parseInt(url.searchParams.get('timeout') || String(DEFAULT_SCAN_TIMEOUT), 10);
          const family = url.searchParams.get('family') || 'Go2';
          const sn = url.searchParams.get('sn') || undefined;
          console.log(`[scanner] Scan requested (family=${family}, timeout=${timeout}ms${sn ? `, sn=${sn}` : ''})`);

          scanForRobots(family, timeout, sn)
            .then((robots) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ robots }));
            })
            .catch((err) => {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: (err as Error).message }));
            });
          return;
        }

        // Proxy BLE server API (Python FastAPI on port 5051)
        if (url.pathname.startsWith('/ble-api/')) {
          const targetPath = req.url!.replace('/ble-api', '');
          const chunks: Buffer[] = [];
          req.on('data', (chunk: Buffer) => chunks.push(chunk));
          req.on('end', () => {
            const body = Buffer.concat(chunks);
            const headers: Record<string, string> = {};
            for (const [key, val] of Object.entries(req.headers)) {
              if (typeof val === 'string' && key !== 'host' && key !== 'origin' && key !== 'referer') {
                headers[key] = val;
              }
            }
            if (body.length > 0) {
              headers['content-length'] = body.length.toString();
            }

            const proxyReq = http.request(
              { hostname: '127.0.0.1', port: 5051, path: targetPath, method: req.method, headers },
              (proxyRes) => {
                res.statusCode = proxyRes.statusCode ?? 500;
                if (proxyRes.headers['content-type']) res.setHeader('Content-Type', proxyRes.headers['content-type']);
                proxyRes.pipe(res);
              },
            );
            proxyReq.on('error', (err) => {
              res.statusCode = 502;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: `BLE server not running: ${err.message}. Start with: python3 server/ble_server.py` }));
            });
            if (body.length > 0) proxyReq.end(body);
            else proxyReq.end();
          });
          return;
        }

        // Proxy Unitree cloud API requests to avoid CORS
        if (url.pathname.startsWith('/unitree-api/')) {
          const targetPath = req.url!.replace('/unitree-api', '');
          const chunks: Buffer[] = [];
          req.on('data', (chunk: Buffer) => chunks.push(chunk));
          req.on('end', () => {
            const body = Buffer.concat(chunks);
            const headers: Record<string, string> = {};
            // Forward all custom headers
            for (const [key, val] of Object.entries(req.headers)) {
              if (typeof val === 'string' && key !== 'host' && key !== 'origin' && key !== 'referer') {
                headers[key] = val;
              }
            }
            if (body.length > 0) {
              headers['content-length'] = body.length.toString();
            }

            // Region selector: client sends `X-Unitree-Region: cn` to hit the
            // mainland-China endpoint, anything else (or absent) defaults to
            // the global endpoint. The header is consumed by the proxy and
            // stripped before forwarding upstream.
            const region = (headers['x-unitree-region'] || '').toLowerCase();
            // Service selector: `X-Unitree-Host: unistore` routes to the
            // UniStore API (Explorer 2.3.0 StoreFlowApi). Fixed allowlist, so
            // the proxy can't be pointed at an arbitrary host.
            const service = (headers['x-unitree-host'] || '').toLowerCase();
            const hostname = cloudHostname(region, service);
            delete headers['x-unitree-region'];
            delete headers['x-unitree-host'];

            // Set User-Agent to match Android app (EdgeOne WAF blocks Node defaults)
            headers['user-agent'] = CLOUD_USER_AGENT;
            // Ask for identity encoding — we don't want the server to gzip/deflate
            // the body. Some endpoints return raw compressed bytes without sending
            // the proper Content-Encoding header, which makes the browser parse
            // them as binary JSON. Forcing identity avoids the ambiguity.
            headers['accept-encoding'] = 'identity';
            // Remove headers that leak browser/proxy origin or bloat the request
            delete headers['sec-fetch-site'];
            delete headers['sec-fetch-mode'];
            delete headers['sec-fetch-dest'];
            delete headers['sec-ch-ua'];
            delete headers['sec-ch-ua-mobile'];
            delete headers['sec-ch-ua-platform'];
            // Never forward browser cookies — they are unrelated to the upstream
            // API (which uses the Token header for auth) and can cause nginx to
            // reject the request with "400 Request Header Or Cookie Too Large".
            delete headers['cookie'];

            const proxyReq = https.request(
              {
                hostname,
                port: 443,
                path: targetPath,
                method: req.method,
                headers,
              },
              (proxyRes) => {
                res.statusCode = proxyRes.statusCode ?? 500;
                // Forward ALL response headers (previously only content-type was
                // forwarded, which dropped Content-Encoding — causing the browser
                // to see compressed bytes without knowing to decompress them)
                for (const [key, val] of Object.entries(proxyRes.headers)) {
                  if (val === undefined) continue;
                  // Skip hop-by-hop headers that shouldn't be forwarded
                  const k = key.toLowerCase();
                  if (k === 'transfer-encoding' || k === 'connection') continue;
                  res.setHeader(key, val as string | string[]);
                }
                proxyRes.pipe(res);
              },
            );

            proxyReq.on('error', (err) => {
              res.statusCode = 502;
              res.end(`Proxy error: ${err.message}`);
            });

            if (body.length > 0) {
              proxyReq.end(body);
            } else {
              proxyReq.end();
            }
          });
          return;
        }

        if (!req.url?.startsWith('/robot-api/')) {
          return next();
        }

        const targetHost = req.headers['x-robot-host'] as string;
        if (!targetHost) {
          res.statusCode = 400;
          res.end('Missing X-Robot-Host header');
          return;
        }

        const path = req.url.replace('/robot-api', '');
        const [host, portStr] = targetHost.split(':');
        const port = parseInt(portStr, 10);

        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks);

          const headers: Record<string, string> = {};
          if (body.length > 0) {
            headers['Content-Type'] = req.headers['content-type'] || 'application/json';
            headers['Content-Length'] = body.length.toString();
          }

          const proxyReq = http.request(
            { hostname: host, port, path, method: req.method, headers },
            (proxyRes) => {
              res.statusCode = proxyRes.statusCode ?? 500;
              if (proxyRes.headers['content-type']) {
                res.setHeader('Content-Type', proxyRes.headers['content-type']);
              }
              proxyRes.pipe(res);
            },
          );

          proxyReq.on('error', (err) => {
            res.statusCode = 502;
            res.end(`Proxy error: ${err.message}`);
          });

          if (body.length > 0) {
            proxyReq.end(body);
          } else {
            proxyReq.end();
          }
        });
      });
    },
  };
}
