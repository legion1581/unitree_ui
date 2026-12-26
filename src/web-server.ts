/** Serves the built web version without Vite. Bundled into the release zip by `npm run web:zip`. */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { handleProxy } from './proxy-plugin';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const BLE_PORT = 5051;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.woff2': 'font/woff2',
};

const { values } = parseArgs({ options: { host: { type: 'boolean' }, port: { type: 'string', default: '5173' } } });
const port = Number(values.port);

/** Only localhost and plain IPs, so a website can't reach the proxy through its own domain name. */
function hostAllowed(req: http.IncomingMessage): boolean {
  try {
    const name = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, '');
    return name === 'localhost' || net.isIP(name) !== 0;
  } catch {
    return false;
  }
}

function serveFile(req: http.IncomingMessage, res: http.ServerResponse): void {
  const fail = (code: number): void => { res.statusCode = code; res.end(http.STATUS_CODES[code]); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405);
  let file: string;
  try {
    file = path.join(ROOT, decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname));
  } catch {
    return fail(400);
  }
  if (file.includes('\0')) return fail(400);
  if (file.endsWith(path.sep)) file += 'index.html';
  if (!file.startsWith(ROOT + path.sep)) return fail(404);
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return fail(404);
    res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    // Names in assets/ carry a hash; everything else can change with an update.
    const hashed = file.startsWith(path.join(ROOT, 'assets') + path.sep);
    res.setHeader('Cache-Control', hashed ? 'max-age=31536000, immutable' : 'no-cache');
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  if (!hostAllowed(req)) {
    res.statusCode = 403;
    res.end('Open this page by IP address or localhost');
    return;
  }
  handleProxy(req, res, () => serveFile(req, res));
});

// Bluetooth events from ble_server.py
server.on('upgrade', (req, socket, head) => {
  const sameOrigin = req.headers.origin === `http://${req.headers.host}`;
  if (req.url !== '/ble-api/ws' || !hostAllowed(req) || !sameOrigin) { socket.destroy(); return; }
  const upstream = net.connect(BLE_PORT, '127.0.0.1', () => {
    const headers = req.rawHeaders.reduce((out, v, i, all) => (i % 2 ? out : `${out}${v}: ${all[i + 1]}\r\n`), '');
    upstream.write(`GET /ws HTTP/1.1\r\n${headers}\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
});

server.on('error', (err: NodeJS.ErrnoException) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Try: node server.mjs --port 5174` : err.message);
  process.exit(1);
});

server.listen(port, values.host ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Unitree UI v${__APP_VERSION__}\n  Local:   http://localhost:${port}`);
  if (!values.host) {
    console.log('  Network: start with --host to open it from other devices');
    return;
  }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) console.log(`  Network: http://${i.address}:${port}`);
  }
});
