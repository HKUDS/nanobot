# nanobot (beta) · Update to main

Open **nanobot (beta) → Developer** on macOS, the notification-area menu on Windows, or the window menu on Linux. **Current** is the selected core commit, not the desktop version. **Latest main** and the push CI result come from GitHub. Opening the menu checks without building or restarting anything; results are reused for 30 seconds. The macOS Dock takes a snapshot: reopen it after the first check to see the result.

Choose **Update to main…** when a different commit has passed CI. The action checks that exact commit again. If main moved, CI is pending or failed, or GitHub is unreachable, no new build starts. Reopen the menu to retry. The regular app does not check main.

The beta downloads the exact head of the public `HKUDS/nanobot` main branch only after its push CI passes, then builds its core and WebUI on your computer. Install **Bun** first. There is no desktop build server, update feed, developer certificate, or paid CI requirement for testers. GitHub and dependency downloads must be reachable. If you are already on that commit, nothing is built or restarted. Changes to the **desktop shell** still require a new desktop installer.

The current gateway stays up during compilation. Finish any running chat tasks before updating: the beta briefly restarts its own gateway to activate the new runtime and checks both its health endpoint and the WebUI. On macOS and Windows the visible window reloads after activation. A hidden window reloads when you reopen it. The updater removes the previous local runtime, source, wheels and temporary caches. The factory runtime stays available for repair.

A failed build leaves the old gateway alone; a failed activation restores the previous selection. The next launch rolls back an interrupted switch and retries cleanup. A locked old file can delay the next update, but does not block startup or undo a successful switch.

If the selection record is missing but local builds remain, the beta confirms the bundled core can start before removing them. A damaged rollback target stops recovery and leaves the builds in place. Beta cleanup does not touch conversations, configuration, other nanobot profiles, or files in Downloads.
