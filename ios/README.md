# nanobot iOS app

The iOS app is a native SwiftUI client for nanobot's existing WebSocket gateway. Like the [terminal UI](../tui/README.md), it owns presentation and input only; the Python gateway remains the single implementation of sessions, the agent loop, tools, memory, and security policy.

```bash
brew install xcodegen              # once; Nanobot.xcodeproj is generated, not committed
cd ios && xcodegen
swift test --package-path Packages/NanobotCore
open Nanobot.xcodeproj
```

The app needs iOS 26 or later. To run on an iPhone, add your Apple account under **Xcode › Settings › Accounts**, then put your team ID in `Config/Local.xcconfig`, which git ignores and `xcodegen` keeps:

```
DEVELOPMENT_TEAM = ABCDE12345
NANOBOT_BUNDLE_ID = com.example.nanobot   // your own; needed for TestFlight
```

A team picked under **Signing & Capabilities** instead lasts only until the next `xcodegen`.

Xcode installs only on a phone that shares the Mac's network or cable. To install where the phone reaches the Mac only over Tailscale, run `python3 scripts/tailnet_install.py`: it builds a development-signed app, **nanobot debug**, with an identifier of its own so that it can sit next to the one from TestFlight, and serves an install page at `https://<this-mac>.<tailnet>.ts.net:8443/` until the phone has downloaded it. Open the page in Safari on the phone and tap **Install**. The phone must already be in your team's development profile, which any earlier Xcode install takes care of.

## TestFlight

`python3 scripts/testflight.py` archives the app and uploads it; `--archive-only` stops before anything reaches Apple. App Store Connect needs an app record with your bundle identifier first.

The upload signs in with an App Store Connect API key. Create one under **Users and Access › Integrations** with the **Admin** role, which creating the distribution certificate takes, put the file in `~/.appstoreconnect/private_keys/`, and add its IDs to `Config/Local.xcconfig`:

```
NANOBOT_ASC_KEY_ID = ABCDE12345
NANOBOT_ASC_ISSUER_ID = 00000000-0000-0000-0000-000000000000
```

Without a key, the script opens the archive in Xcode's Organizer, where **Distribute App** uploads it. Neither script uses the account signed in to Xcode: when `xcodebuild -allowProvisioningUpdates` can't read that account's token, as from a background session or a locked Mac, Xcode 27 forgets the account, and every later command fails with "No Accounts" or "Failed to Use Accounts" until you sign in again.

Builds are for internal testers, the people on your App Store Connect team, unless you pass `--external`; Apple reviews those before outside testers get them. A build uploaded without it can never go to outside testers. The reviewers have no gateway, so tell them to choose **Try the demo** on the sign-in screen.

**Upload only under an identifier of your own.** Apple ties an identifier to the account that first uploads a build with it, and an app that was never released on the App Store can't move to another account. `wiki.nanobot.ios` is a placeholder until the project has an official identifier, so the script refuses it. The official app will be a separate app to its testers: they sign in once more, and their topics are still on the gateway.

Two answers Apple asks for are in the repository and must stay true: `PrivacyInfo.xcprivacy` lists the system APIs that need a reason and says that no data is collected, and `Info.plist` says that the app has no encryption beyond the system's own.

## Source layout

Each layer is a module, and dependencies only point down the list:

| Module | Package | Owns |
| --- | --- | --- |
| `NanobotFeatures` | `Packages/NanobotUI` | Screens and their `@Observable` stores: sign-in, topic list, chat, settings. Talks to a gateway only through the `GatewayService` port, and reads its events as `NanobotProtocol` decodes them. |
| `NanobotDesign` | `Packages/NanobotUI` | Palette, brand mark, Markdown, code blocks, the graph rail, toasts, and the WebUI's Paper and Sunset scenes. Knows nothing about nanobot. |
| `NanobotGateway` | `Packages/NanobotCore` | Adapters: `GatewayAPI` (bootstrap, REST), `GatewaySocket` (reconnection), `LiveGateway` (the port, correlating `attached` and `webui_response` replies), `KeychainCredentialStore`. |
| `NanobotModel` | `Packages/NanobotCore` | The `GatewayService` and `CredentialStore` ports, sessions, and `Transcript`, which groups events into rows for history and live updates alike. `ActivityGraph` lays out tool calls the gateway ran in one batch (`batch_id`) as parallel lanes. |
| `NanobotProtocol` | `Packages/NanobotCore` | The wire frames: `InboundEvent`, `OutboundEnvelope`, `JSONValue`. |

`NanobotCore` has no UI, so its tests run on macOS with `swift test`. `Nanobot/NanobotApp.swift` is the composition root, the only code that picks the live adapters. `NanobotUITests/` drives the app: `GatewaySmokeTests` against a real gateway, the rest against the built-in demo one.

## Connecting

**Scan QR Code** connects the app without typing anything, on a gateway that can pair devices: in the WebUI, open **Settings › Devices** and choose **Connect phone**, scan the code, then choose **Allow** on the computer. The code is an invitation for one device, good for a few minutes. The gateway holds its answer to the app until someone allows the device, for up to 45 seconds after the scan, so the app waits a minute. Hanging up, as **Cancel** does, uses up the code. The app trades it for a secret of its own, so the gateway's password never reaches the phone, and removing the device in the same settings signs only that phone out. Signing out on the phone removes it there too, if the gateway can be reached at that moment and lets a device remove itself. The gateway takes paired devices only over HTTPS or, without encryption, directly at a private IP address, so in the simulator `127.0.0.1` works with the password but not with a code. The code is also a link, `nanobot://pair?code=…`, so the Camera app can scan it too. Any website can open such a link, so the app names the gateway and waits for a yes. With two builds of the app on one phone, iOS decides which of them gets the link; scan inside the app instead.

Without pairing, sign in with the address you open the WebUI at and its password (`channels.websocket.tokenIssueSecret`). A bare host name such as `my-mac.tailnet.ts.net` means HTTPS, which suits `tailscale serve`; plain HTTP works only where App Transport Security allows it, such as loopback and local-network addresses. The app checks the password by bootstrapping once before saving it, and follows no redirect to another host with it; the password stays in the Keychain on this device only, and Sign out removes it.

Every connection bootstraps fresh credentials from `/webui/bootstrap`: a single-use WebSocket token and a short-lived REST token. The app reconnects with capped backoff when the socket drops and immediately when it returns to the foreground. It then re-attaches the topic on screen and reloads its history, so events missed while suspended are not lost, and tries again if that fails; other topics reload when they open again. A prompt the gateway never acknowledged goes back to the composer.

The app opens on what the gateway answered last time and brings it up to date from there, so a slow or missing connection still shows the topics. `SavedAnswers` keeps the topic list, the model presets and the newest page of each topic opened on this device. Three things about these copies are easy to break:

- **They hold private conversations.** The files are encrypted while the device is locked and stay out of backups. Sign out removes them all, and a topic's page goes once the list no longer holds the topic, wherever it was deleted.
- **They are only copies.** A saved topic is treated as if the socket had dropped when it was saved: the next page takes over from its rows or starts the topic over. Nothing saved says that a turn is running.
- **They save data as well.** The app sends the saved page's `ETag`, and the gateway answers an unchanged topic without its messages.

## Topics

The topic list shows the gateway's WebSocket chats, including those started in the WebUI or TUI, arranged as the WebUI's overview arranges them: running and waiting topics first, then one section per project. Pins, renames and archives are the WebUI's shared ones, so a change in either shows in both. Chats from other channels are not listed because this client cannot attach to them. Sessions are live across clients: a topic open on the phone and in the WebUI shows the same messages and activity, while the gateway runs each input once.

The composer on the home screen starts a topic with its first message, as the WebUI's does: in the project whose tab is showing, or else in the gateway's default folder. What's picked in it stays on the device until then. The topic is created with its folder and access, switched to its model, and only then sent the message; if any of that fails, the message stays in the composer and the empty topic is deleted. On an iPad this composer is in the empty detail column.

The gateway doesn't name what changed in the list, only that something did, and the app reads the whole list again, as it does on every new connection. A topic that's gone from it was deleted by another client. If it's the one on screen, its messages stay to be read, but nothing can be sent: the gateway would start the topic again for the message, without anything that was said before. A message sent in the moment before the app has read the new list still does that; only the gateway could refuse it.

While nanobot is working, sending a message adds it to the running conversation, as `Enter` does in the TUI. With an empty composer, the stop button sends the gateway's `/stop` command. Tool calls of one uninterrupted run appear as one activity card, which folds into a summary once a finished run has more than four calls; reasoning appears in a collapsed row (**Thinking**, then **Thought**). A failed turn ends with the same notice the TUI shows.

A turn that breaks off, because its model request failed or the gateway stopped in the middle of it, waits for an answer: a notice above the composer offers **Continue** and **Dismiss**, in the WebUI's words, with what the provider said under **Details**. The gateway keeps this state with the topic, so an answer in either client settles it for both, and any new message settles it too. That includes the hidden command that switches models: the notice goes away then, and the task has to be asked for again.

The row under the message field holds the topic's settings, the same ones the WebUI has: what tools may access, how full the model's context is, the model preset, and how much it thinks. The gateway's topic list says what holds, so a change in another client shows here too. Each setting reaches the gateway in its own way:

- **Model** switches at once, with a `/model` command that stays out of the transcript and starts the topic's thinking over from the preset's. Messages wait for the switch.
- **Thinking** goes with the next message; the gateway has no other way to set it. Until the topic list shows it, every message brings it along.
- **Access** changes at once, but only between turns.

A topic opens on its newest page of history. The app asks for the page before it while the reader still has about three screens left above, so scrolling up reads straight back to the first message. Three things here are easy to break:

- **The reader's place.** SwiftUI keeps its place in a list that grows at the top only while the list is still, so `ReadingPlace` moves the underlying scroll view itself, in the same frame as the rows go in. Laying out a page can take longer than a frame, so a page that arrives mid-scroll waits for the list to rest, unless the reader has almost run out of rows.
- **Row ids.** A row keeps its id through reloads and pages added above it. A newer page joins the rows already shown only if its first row is one of them, matched by the gateway's `turn_id` and `turn_seq`. Anything looser, such as sharing a turn, can hide messages missing in between. Otherwise the topic starts over from the newest page, as in the WebUI.
- **What a streamed word redraws.** Only `TranscriptRows` and `TranscriptChanges` read the transcript, which changes with every word. A view around it that reads the transcript too is redrawn as often, with every tool card on screen.

Photos, videos and files show in the topic for both sides of the conversation, whether the message lists them or an answer's Markdown names them. Images open full screen, videos play in place, and other files open in Quick Look. The gateway signs the path of each file, so the app fetches them without sending any credentials; an image an answer links from the web is loaded from there, as in the WebUI. Files stay cached on the device until you sign out. Three cases are worth knowing:

- While an answer streams, an image it names is still a path on the gateway's disk. The app shows its label until the finished text brings a signed path.
- iOS's image decoder can't read SVG, so WebKit draws it as an `<img>`, which runs no script and loads nothing else.
- iOS can't play WebM or MKV, so those show as files.

**+** in the composer adds photos from the library or the camera, and files. The gateway decides what a message can carry (four files of up to 6 MB each plus one video of up to 20 MB, by default) and the app checks before sending. Photos go out as JPEGs of at most 2048 pixels a side, and nothing from the photo library says where it was taken; screenshots and anything from the Files app keep their bytes if the gateway takes their type and size. Some behaviour follows from how the gateway takes uploads:

- An upload belongs to the socket it was made for and is dropped with it. If the connection drops first, the message, its files and any messages queued behind it go back to the composer.
- Messages go out one at a time, so text sent right after a photo can't overtake its upload.
- Leaving the app closes the socket only after messages on their way are out, within the background time iOS allows.

## Styles

**Settings › Style** offers the WebUI's Default, Paper and Sunset. As in the WebUI, the choice is kept on the device. Each style is a preset: it sets the colours (the canvas, the user's bubble, the send button), a scene, and translucent cards for the topic list, and the parts can't be picked separately. The app paints a style's scene once, behind the whole window, and each screen only chooses how it sees it. The topic list shows the whole scene, an iPad's sidebar shows it through the system's glass, and a topic's messages sit under a veil while the scene moves at half speed. So opening a topic slides it over the same picture instead of swapping pictures. The scenes keep the WebUI's look rather than its stylesheet rules, and the app bundles the WebUI's artwork straight from `webui/src/assets`, so both clients paint from the same files. The scene holds still under Reduce Motion and in Low Power Mode, and pauses while the app is in the background. Under Reduce Transparency or Increase Contrast it also holds still, the topic cards turn solid, and a topic's messages sit on the plain canvas. Sunset moves with the WebUI's own shader (`webui/src/components/thread/sunset.frag`), ported to Metal: by day it paints the sky, the clouds, the setting sun and the mist in the valleys, and at dusk it lays clouds, stars and mist over the painted art. It keeps the WebUI's frame rate (24 a second, 12 while a topic is open) and its pixel budgets, the smaller one while a topic is open. Like the WebUI, the app compiles the shader at runtime, so building the app needs no Metal toolchain.

## Tests

`NanobotCore` tests decode the shared `packages/client-events/fixtures.json`, which `tests/webui/test_notification_contract.py` proves against the gateway's real projections. That file covers only a few notices (context compaction, recovery, retries); turn and history frames are written out in the Swift tests, modeled on a live gateway trace. No CI job builds the app or runs these tests yet.

The topic list, transcript, topic settings, loading and media UI tests need no gateway. The attachment test picks from the simulator's photo library and uses the demo gateway, or the configured one. The smoke tests are skipped unless one is configured. One pairs with it, given a fresh code in `TEST_RUNNER_NANOBOT_PAIR_LINK` and someone to choose **Allow**. The other starts one topic on that gateway and sends one short prompt to its model:

```bash
TEST_RUNNER_NANOBOT_GATEWAY_URL=http://127.0.0.1:8765 \
TEST_RUNNER_NANOBOT_GATEWAY_PASSWORD=<tokenIssueSecret> \
xcodebuild test -project Nanobot.xcodeproj -scheme Nanobot -destination 'platform=iOS Simulator,name=iPhone 18 Pro'
```

`NanobotFeatures` tests run its stores against a fake gateway on a simulator:

```bash
cd Packages/NanobotUI && xcodebuild test -scheme NanobotUI-Package -destination 'platform=iOS Simulator,name=iPhone 18 Pro'
```

**Try the demo** on the sign-in screen opens made-up topics, with no gateway and no network. It's in every build: people can look around before they set up a gateway, and Apple's reviewers have nothing else to connect to. The previews and most UI tests run on the same scripted gateway, `DemoGateway`.

Debug builds also accept launch environment variables (`SIMCTL_CHILD_…` with `xcrun simctl launch`); none of them touch the saved sign-in:

- `NANOBOT_GATEWAY_URL` and `NANOBOT_GATEWAY_PASSWORD` sign in without the form.
- `NANOBOT_DEMO=signed-out` starts the demo at the sign-in screen, where any code or password is accepted.
- `NANOBOT_DEMO=1` runs against a scripted demo gateway with sample topics, including a running one, for reviewing screens without a model. `NANOBOT_DEMO_CHAT=<id>` opens one of them (`tests`, `flaky`, `brief`, `poster`, and `long`, which is six pages). With `NANOBOT_DEMO_FAIL_EARLIER=1` the first earlier page asked for doesn't arrive. `NANOBOT_DEMO_SLOW=<seconds>` holds back the list and each topic's newest page, `NANOBOT_DEMO_SAVED=1` starts as if both had been saved before, and `NANOBOT_DEMO_DELETE=<seconds>` deletes a topic that long after it opens, as another client would.
