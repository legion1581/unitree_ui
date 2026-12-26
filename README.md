# Unitree WebRTC UI

A control interface for **Unitree Go2**, **As2**, **G1**, **R1** and **H2** robots that runs **in your browser** or as an **Android app**, communicating over the same WebRTC connection the official mobile apps use. No jailbreak, no firmware modification, no phone app required.

Built with TypeScript, Three.js, and Vite.

[![Version](https://img.shields.io/github/v/release/legion1581/unitree_ui?label=version&color=blue)](https://github.com/legion1581/unitree_ui/releases/latest)
[![Models](https://img.shields.io/badge/models-Go2%20%7C%20As2%20%7C%20R1%20%7C%20G1%20%7C%20H2-blueviolet)](#supported-robots)
![Status](https://img.shields.io/badge/status-stable-brightgreen)
[![Runs on](https://img.shields.io/badge/runs%20on-Web%20%7C%20Android-brightgreen)](#quick-start)
![Browser](https://img.shields.io/badge/tested-Chrome-brightgreen)
![License](https://img.shields.io/badge/license-MIT-yellow.svg)

<p align="center">
  <img src="images/webview_go2.png" width="90%" />
</p>

<p align="center">
  <img src="images/connect_go2.png" width="32%" />
  <img src="images/connect_as2.png" width="32%" />
  <img src="images/connect_r1.png" width="32%" />
</p>

<p align="center">
  <img src="images/connect_g1.png" width="32%" />
  <img src="images/connect_h2.png" width="32%" />
</p>

## Supported Robots

| Family | Firmware |
|--------|----------|
| **Go2** | 1.0.19 – 1.0.25, 1.1.1 – 1.1.15 *(latest)* |
| **G1**  | 1.2.0 – 1.4.5, 1.5.1 – 1.5.6 *(latest)* |
| **R1**  | 1.4.2 *(latest)* |
| **As2** | 2.0.2 |
| **H2**  | 1.0.3 |

R1 shares the humanoid control channel with G1, so it inherits the same modes,
arm gestures, status panels and e-stop. Its own FSM state ids differ — Run rides
on 811 (`AmpMotion22Dof`) rather than 801, and it adds the dance / martial-arts
set — all catalogued in [R1 Action List](docs/r1_action_list.md).

On G1 firmware 1.5.3 and later the arm gestures follow the current Explorer app:
they play as whole-body mimic motions (plus Welcome Dance), and a held gesture is
released before the next one or a mode change. Older firmware keeps the arm
service gestures.

As2 and H2 live in the Unitree Explorer app, so they sign in with the same
Explorer account as G1 / R1 and use the per-device AES key on the LAN.

- **As2** is a quadruped with its own sport api ids: the bar mirrors the
  Explorer's A2 set (Damping / Stand / Lie Down / Run / Climb / side gaits /
  Hand Stand / Biped Stand, Turn Over and the flips) plus the As2 gestures
  (Greeting, Dance, Push Up, ...). Side gaits and the stands toggle like in the
  app. Status shows the 12-motor table, foot force, both battery packs and the
  sport state.
- **H2** is driven through SetFsmId (Fix Stand / Walk / Phase Walk / Lie Down /
  boxing / dances) and the arm service. Rows grey out by the robot's own
  transition table, because SetFsmId drops a refused switch without an error;
  arm gestures only run in Phase Walk. Status shows the 31-joint motor figure
  and both IMUs. H2 streams no video or audio over WebRTC.

## Tour

<p align="center">
  <img src="images/landing.png" width="32%" />
  <img src="images/hub.png" width="32%" />
  <img src="images/webview_g1.png" width="32%" />
</p>

<p align="center">
  <img src="images/status_g1.png" width="32%" />
  <img src="images/services_go2.png" width="32%" />
  <img src="images/slam.png" width="32%" />
</p>

<p align="center">
  <img src="images/webview_as2.png" width="32%" />
  <img src="images/status_h2.png" width="32%" />
</p>

## Quick Start

Both versions have the same features and the same version number. Downloads are on the [latest release](https://github.com/legion1581/unitree_ui/releases/latest) page.

| | Download | Needs |
|---|---|---|
| **Web** | `unitree-ui-web-vX.Y.Z.zip`, or clone this repo | Node.js and Chrome |
| **Android** | `unitree-ui-vX.Y.Z.apk` | Android 7 or newer |

### Web, from the zip

Unzip it, then in that folder:

```bash
node server.mjs          # open http://localhost:5173
node server.mjs --host   # also reachable from other devices on your network
```

The page needs this small local server to reach the robot and the Unitree cloud, so opening `index.html` directly won't work. Bluetooth is optional and needs Python 3; the steps are in the zip's `README.txt`.

### Android

Download the APK and open it on the device. Android asks once for permission to install from that source. A new version installs over the old one and keeps your settings. Bluetooth works without a separate server. Details: [Android app](docs/android.md).

### Web, from source

```bash
git clone https://github.com/legion1581/unitree_ui.git
cd unitree_ui
npm install
npm run start          # Vite + Python BLE server together
# or:
npm run start:no-ble   # Vite only, no Bluetooth features
```

`npm run start` and `npm run start:no-ble` already bind Vite to all interfaces, so the terminal will print both a `Local:` (`http://localhost:5173`) and a `Network:` (`http://192.168.x.x:5173`) URL — open the Local one on this machine, the Network one from your phone or another device on the same WiFi. Use **Chrome** (recommended).

If you want Vite by itself (no BLE backend), `npm run dev` is localhost-only; `npm run dev:host` is the LAN-exposed equivalent.

The dev server includes hot module replacement, a built-in UDP multicast scanner (no separate process needed), and proxies for the robot API, Unitree cloud API, and BLE server.

For a production build:

```bash
npm run build && npm run preview
```

### Prerequisites

For the web version:

- Node.js ≥ 18.3 (npm ≥ 9 to run from source)
- Chrome (Firefox is experimental, Safari untested)
- A Unitree Go2, As2, G1, R1 or H2 robot

## Features

- **Real-time 3D viewport** — robot model with live joint angles, lidar spinning animation, voxel point cloud (Go2 SLAM).
- **Camera + dual joystick control** — PIP video, on-screen joysticks, action carousel for sport commands and modes. On R1 the bar mirrors the official app (Damping / Zero Torque / Lock / Run plus the arm gestures) and adds the dance and Kung Fu / Jeet Kune Do states.
- **Audio** — two-way over the WebRTC connection: push-to-talk megaphone broadcast from your mic, click-to-toggle monitoring of the robot's microphone, and an APK-style **Audio Player** in Controls (record clips, upload MP3/WAV — auto-converted to the robot's WAV format, play with single / list / no-loop modes, rename, delete; live play-state sync).
- **Robot status** — battery, motors (temp / position / torque / lost packets), IMU, LiDAR, system info — family-aware fields for the Go2 / As2 quadrupeds and the G1 / R1 / H2 humanoids (H2 with the 31-joint motor figure).
- **Error handling** — live decoding of firmware fault messages with snapshot + delta reconciliation; NavBar badge with active-count chip, click-anchored popover, transient toast on new faults, and a grouped full-screen list of every active error.
- **Service manager** — list MCF services, start / stop with protection handling.
- **Account manager** — Unitree cloud account: devices, firmware, tutorials, sharing, raw debug API console.
- **UniStore** — G1 (OTA ≥ 1.5.6): Unitree's app store without the phone app. Sign in with your Unitree account, browse the apps linked to your robot (App Store + Developer lists), install / update / start / stop / uninstall them on the robot, play an app's actions (e.g. a dance) and stop them mid-way, accept website "quick deploy" requests, and manage the robot-side store runtime (install / restart / reinstall). The unistore.unitree.com website is also embedded as a tab.
- **3D LiDAR Mapping (SLAM)** — Go2 only: build maps, localize, navigate, patrol, auto-dock and charge; local IndexedDB cache + zip import/export.
- **Bluetooth setup** — pair the robot over BLE (V1/V2 for legacy firmware, V3 for G1 ≥ 1.5.1 / Go2 ≥ 1.1.15) to configure WiFi without the phone app.
- **BLE remote relay** — pair a Unitree BLE remote, forward joystick + buttons to the robot over WebRTC.
- **Dark / light theme** — floating toggle, persisted per-browser; the 3D scene adapts on the fly.
- **Connection modes** — Local Network (STA-L), Access Point (AP), Remote (TURN through Unitree cloud).
- **Network scanner** — UDP multicast auto-discovery, including SN-targeted scan for V3-capable firmware (G1 ≥ 1.5.1, Go2 ≥ 1.1.15).

## Documentation

| Topic | What's covered |
|-------|---------------|
| [Connection](docs/connection.md) | Family selection, STA-L / AP / Remote modes, network scan, AES-128 key flow for V3-capable firmware (G1 ≥ 1.5.1, Go2 ≥ 1.1.15) |
| [Control View](docs/control.md) | Joysticks, action bar, modes, sport command IDs, BLE remote relay |
| [R1 Action List](docs/r1_action_list.md) | R1 FSM state table (fsm_id), SetFsmId api, dances / Kung Fu / Jeet Kune Do |
| [Robot Status](docs/status.md) | Battery / motor / IMU / system panels for every family |
| [Error Handling](docs/error-handling.md) | Fault wire protocol, Go2 + G1 source/code catalog, badge / popover / page UI |
| [Service Manager](docs/services.md) | MCF service list, protection flag, start/stop |
| [Account Manager](docs/account.md) | Cloud sign-in, devices, tutorials, debug console |
| [Bluetooth](docs/bluetooth.md) | Robot provisioning + remote pairing overview |
| [Bluetooth V1/V2 protocol](docs/bluetooth-v1-v2.md) | GATT layout for legacy firmware (Go2 < 1.1.15, G1 < 1.5.1) |
| [Bluetooth V3 protocol](docs/bluetooth-v3.md) | Magic-prefix + GCM key exchange (G1 ≥ 1.5.1, Go2 ≥ 1.1.15) |
| [BLE Remote Control](docs/remote-control.md) | Frame layout, axes/buttons mapping, WebRTC relay |
| [SLAM](docs/slam.md) | Mapping → Localization → Navigation flow, patrol, auto-dock |
| [LiDAR](docs/lidar.md) | Point cloud decoding pipeline |
| [Android app](docs/android.md) | Building, releasing, what runs natively |

## Project Structure

```
src/
  api/              # Unitree cloud API client (account, devices, firmware, …)
  connection/       # WebRTC, local/remote connectors, network scanner
  crypto/           # AES-ECB, RSA, AES-GCM for auth and SDP exchange
  protocol/         # Data channel handler, topics, sport commands
  ui/
    components/     # Action bar, PIP camera, status/services/account pages, nav bar
    scene/          # Three.js scene, robot model, voxel map
  platform/         # What differs between the browser and Android: HTTP, scan, Bluetooth, files
  proxy-plugin.ts   # Robot proxy, scanner, cloud API, BLE API proxy (Vite plugin)
  web-server.ts     # The same without Vite, for the release zip
android/            # Android app (Capacitor)
public/
  icons/            # Action and mode SVG icons
  sprites/          # UI sprites and backgrounds
  models/           # Go2.glb 3D model (the humanoids use the camera view)
server/
  ble_server.py     # FastAPI BLE backend (scan, connect, WiFi config)
  scanner.mjs       # Standalone UDP multicast scanner (optional)
```

## Acknowledgements

Big thanks to the [RoboLegion](https://robolegion.com) community.

## Support

If you like this project, please consider buying me a coffee:

<a href="https://www.buymeacoffee.com/legion1581" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" style="height: 60px !important;width: 217px !important;" ></a>

## License

MIT
