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

## Releases

The version is `version` in `package.json`; the app, its `versionCode` and Settings → About all read it.

```bash
npm version 2.0.2 --no-git-tag-version   # commit and push this to main
gh release create v2.0.2 --generate-notes
```

Publishing a release runs `.github/workflows/android-release.yml`, which builds a signed APK and attaches it. It stops
if the tag doesn't match `package.json`. It needs these repository secrets:

| Secret | |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file, `base64 -w0` |
| `ANDROID_KEYSTORE_PASSWORD` | password of the store and the key |
| `ANDROID_KEY_ALIAS` | key alias |

The local copy lives in `android/signing/` (`release.keystore`, `password.txt`, alias `unitree-ui`). Git ignores that
folder, and `git clean -fdx` deletes it.

Keep a backup of the keystore: Android only installs an update signed with the same key. Local debug builds are signed
with another key, so uninstall one before installing the other.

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
