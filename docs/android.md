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

Publishing a release runs `.github/workflows/release.yml`, which builds a signed APK and the web version's zip
(`npm run web:zip`) and attaches both. It stops if the tag doesn't match `package.json`. The APK needs these repository
secrets:

| Secret | |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file, `base64 -w0` |
| `ANDROID_KEYSTORE_PASSWORD` | password of the store and the key |
| `ANDROID_KEY_ALIAS` | key alias |

The local copy lives in `android/signing/` (`release.keystore`, `password.txt`, alias `unitree-ui`). Git ignores that
folder, and `git clean -fdx` deletes it.

Keep a backup of the keystore: Android only installs an update signed with the same key. Debug builds have their own
app ID (`com.robolegion.unitreeui.debug`), so they install next to the released app.

## How it works

Everything a web page can't do goes through `src/platform`:

| | Browser (`web.ts`) | Android (`native.ts`) |
|---|---|---|
| Robot HTTP, cloud API | dev-server proxy | `NativeNetPlugin.request`, routed by `RobotNetwork` |
| Robot discovery | dev-server scanner | `NativeNetPlugin.multicast` |
| Bluetooth | `server/ble_server.py` | `src/platform/ble/` over `NativeBlePlugin` |
| Saving files | browser download | `NativeFilesPlugin` (MediaStore) |

The discovery protocol and cloud hosts are in `discovery.ts` and `cloud-host.ts`, shared by both.

`src/platform/ble/` answers the same routes and events as `ble_server.py`, so the Bluetooth page is the same code on
both. A change to the BLE protocol has to go into both.

Photos, videos and other files are saved to a `Unitree UI` folder in Pictures, Movies and Download.

**AP mode.** The robot's own Wi-Fi has no internet, so Android keeps mobile data as the default network.
`RobotNetwork` finds the Wi-Fi whose subnet contains the robot and binds the app to it, and sends cloud requests over
the default network. Mobile data can stay on.

**Screen sizes.** `src/ui/responsive.css` adapts the pages from small phones to TVs, in portrait and landscape.
`src/ui/focus-nav.ts` moves the focus with arrow keys or a TV remote. Driving on a TV needs a gamepad or the Unitree BLE
remote.
