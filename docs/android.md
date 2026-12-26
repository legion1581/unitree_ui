# Android app

The Android app is the same web UI in a [Capacitor](https://capacitorjs.com) shell. The project in `android/` is
committed; the web build is copied into it on every sync.

## Build

Needs JDK 21 and the Android SDK (Gradle fetches platform 36 itself once the SDK licenses are accepted).

```bash
export JAVA_HOME=/path/to/jdk-21 ANDROID_HOME=~/Android/Sdk
npm install
npm run android:build
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

`npm run android:sync` only refreshes the web build, for use with Android Studio. Capacitor's CLI needs Node 22; the
scripts run it through `npx`, so the installed Node version doesn't matter.

## How it works

Everything a web page can't do goes through `src/platform`:

| | Browser (`web.ts`) | Android (`native.ts`) |
|---|---|---|
| Robot HTTP, cloud API | dev-server proxy | `NativeNetPlugin.request` |
| Robot discovery | dev-server scanner | `NativeNetPlugin.multicast` |
| Bluetooth | `server/ble_server.py` | not yet, hidden (`hasBle: false`) |

The discovery protocol and cloud hosts are in `discovery.ts` and `cloud-host.ts`, shared by both.

## Known gaps

- **Bluetooth** (Wi-Fi setup, BLE remote) isn't ported.
- **Saving files** (photos, videos, PCD maps) does nothing: a WebView ignores download links.
- **AP mode with mobile data on:** Android may send robot traffic over the mobile network because the robot's Wi-Fi has
  no internet. Turn mobile data off.
