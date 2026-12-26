// Packs dist/ and a standalone server into unitree-ui-web-vX.Y.Z.zip. Run `npm run web:zip`.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'vite';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const name = `unitree-ui-web-v${version}`;
const out = `build/${name}`;

rmSync(out, { recursive: true, force: true });
rmSync(`${name}.zip`, { force: true });
mkdirSync(out, { recursive: true });

await build({
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: {
    ssr: 'src/web-server.ts', outDir: out, target: 'node18',
    rollupOptions: { output: { entryFileNames: 'server.mjs', inlineDynamicImports: true } },
  },
});
cpSync('dist', `${out}/dist`, { recursive: true });
for (const f of ['server/ble_server.py', 'server/requirements.txt', 'LICENSE']) cpSync(f, `${out}/${f.split('/').pop()}`);
writeFileSync(`${out}/README.txt`, `Unitree UI v${version}, web version

You need Node.js 18.3 or newer and Chrome.

  node server.mjs            open http://localhost:5173
  node server.mjs --host     also reachable from other devices on your network
  node server.mjs --port N   use another port

Bluetooth (optional, needs Python 3), in a second terminal:

  python3 -m venv venv
  venv/bin/pip install -r requirements.txt
  venv/bin/python ble_server.py

Documentation: https://github.com/legion1581/unitree_ui
`);
execFileSync('zip', ['-qr', `../${name}.zip`, name], { cwd: 'build', stdio: 'inherit' });
