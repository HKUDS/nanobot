# nanobot Android Client

Native Kotlin & Jetpack Compose Android client for the `nanobot` Python gateway.

Sessions, tools, memory, and policy stay in the Python gateway. The Android client connects over LAN QR pairing (`nanobot://pair?code=...`) or direct gateway URL (including Tailscale MagicDNS hosts), syncing seamlessly with WebUI, TUI, and iOS.

## Modules

Layered to mirror the gateway protocol and `ios/` architecture (each layer depends only on layers below it):

| Module | Responsibility |
| --- | --- |
| `:core:protocol` | Wire frames (`InboundEvent`, `ApiModels`, `PairingCodec`); pure JVM module verified against `packages/client-events/fixtures.json` |
| `:core:model` | `GatewayService` port, `TranscriptState` reducer (`turn_id`/`turn_seq`/`text_from_seq`), `TopicCatalog` overview organizer, `ActivityGraph` parallel batch lane layout |
| `:core:gateway` | OkHttp REST + WebSocket transport with reconnect & foreground resume, LAN QR pairing client, encrypted `ProfileStore` |
| `:core:design` | Exact WebUI neutral palette + Plain / Paper / Sunset themes, canonical unclipped `NanobotBrandMark`, `GraphRail` Canvas, `DiffBar`, `RichMarkdown`, `GlassSurface`, `WebSwitch`, bundled Channel & Provider VectorDrawables + Coil favicon fallback |
| `:app` | Edge-to-edge Jetpack Compose UI, CameraX + ZXing live QR scanner, Topics, Chat, Extensions Hub, Automations, Settings |

## Build & Test

Requires JDK 21 and Android SDK 36 (`ANDROID_HOME` set or `local.properties`).

```bash
cd android
./gradlew :core:protocol:test :core:model:test :app:testDebugUnitTest
./gradlew :app:assembleDebug
```

Install the built debug APK (`android/app/build/outputs/apk/debug/app-debug.apk`) on a connected Android device:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```
