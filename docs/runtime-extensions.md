# Agent Plugin Runtime Extensions and Interactive Pages

Agent Plugins located under `<workspace>/plugins/<plugin-name>/` can contribute interactive WebUI pages (`extensions["dev.nanobot"].webui`, protocol `1`) and supervised stdio JSON-RPC workers (`extensions["dev.nanobot"].runtime`, protocol `1`) without modifying nanobot core or rebuilding the WebUI bundle.

> [!IMPORTANT]
> Both surfaces default to **disabled** and require explicit host-side authorization bound to the reviewed SHA-256 fingerprint of the entire plugin package. Enabling a plugin's Skills or MCP servers never enables its WebUI pages or runtime worker, and granting WebUI pages never implies background execution, model tools, or workspace access. Editing any file in an installed plugin invalidates prior authority until reviewed and allowed again. Separate child processes isolate memory and crash blast radius; they are trusted local code, **not** an OS security sandbox.

## Package Manifest (`plugin.json`)

A plugin may ship **pure UI** (only `webui`, starting zero processes), a **runtime worker** (only `runtime`), or **both** (`webui` + `runtime` with `"webui.request"`):

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "mini-board",
  "version": "0.1.0",
  "description": "Local interactive board with durable plugin storage.",
  "extensions": {
    "dev.nanobot": {
      "displayName": "Mini Board",
      "webui": {
        "protocolVersion": 1,
        "contributes": {
          "views": [
            {
              "id": "board",
              "title": "Task Board",
              "path": "./ui/board.html"
            }
          ]
        }
      },
      "runtime": {
        "protocolVersion": 1,
        "command": "python3",
        "args": ["-B", "${PLUGIN_ROOT}/worker.py"],
        "cwd": "${PLUGIN_DATA}",
        "capabilities": ["webui.request"]
      }
    }
  }
}
```

### Manifest Rules

- `webui.protocolVersion`: required explicit integer `1` (missing, non-integer, or alternate keys are rejected).
- `webui.contributes.views`: `1..8` views per plugin.
  - `id`: unique within the plugin, matching `^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$`.
  - `title`: `1..80` printable characters shown in host chrome.
  - `path`: package-relative `./...html` file (`<= 512 KiB`, UTF-8, contained inside the plugin root; inline CSS, JS, and `data:` images/fonts only).
- `runtime.protocolVersion`: required explicit integer `1` (missing, non-integer, or alternate keys are rejected).
- `runtime.command`: bare executable name on `PATH` or `./...` executable inside the plugin root (never invoked through a shell).
- `runtime.capabilities`:
  - Action capabilities (at least one required for a runtime worker): `"context.provide"`, `"event.notify"`, `"tool.call"`, `"webui.request"`, `"job.propose"`.
  - Optional data capabilities (independently granted and negotiated): `"workspace.path"`, `"sender.id"`, `"actor.direct"`.

## Host Authorization

### Interactive Pages (`plugins.webui`)

Open **Apps**, select the plugin, verify its package fingerprint, and click **Allow pages** (or **Revoke pages** at any time from the plugin dialog or the page's host bar). Changes to WebUI page grants and plugin HTML files take effect without rebuilding the WebUI.

In `config.json`, the Gateway stores view grants under `plugins.webui`:

```json
{
  "plugins": {
    "webui": {
      "mini-board": {
        "enabled": true,
        "fingerprint": "<64-char-package-sha256>",
        "views": ["board"]
      }
    }
  }
}
```

### Runtime Workers (`plugins.runtime`)

Runtime workers require explicit authorization in `config.json` and apply on Gateway start:

```json
{
  "plugins": {
    "runtime": {
      "mini-board": {
        "enabled": true,
        "fingerprint": "<64-char-package-sha256>",
        "capabilities": ["webui.request"],
        "webuiTimeoutMs": 5000
      }
    }
  }
}
```

## Browser Contract (`window.nanobot` v1.0)

Authorized views open inside **Apps** as a full-size screen with a separate trusted host header bar (**Back to Apps**, plugin identity, **Reload**, and **Revoke pages**).

The package HTML runs inside `<iframe sandbox="allow-scripts" srcdoc=...>` (opaque `"null"` origin, no `allow-same-origin`, no popups, no forms, no top navigation, and a strict Content-Security-Policy with `default-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:`). It has no access to host DOM, `localStorage`, cookies, or Gateway tokens.

The host injects a frozen `window.nanobot` bridge backed by a one-shot, bootstrap-initiated `MessageChannel` (`nanobot.webui.connect` verified by source `WindowProxy` and one-time nonce). The host never pushes capability ports on subsequent iframe `load` events, revokes the bridge immediately on cross-document navigation (`pagehide` or any second `load`), unmount, reload, revocation, or host switch, and binds every backend RPC to a parent-only `authorization_epoch` so stale pages fail closed after revocation/re-grant, runtime policy changes, or package edits:

```html
<!doctype html>
<html>
<head>
  <style>
    body { font-family: system-ui, sans-serif; margin: 1.25rem; }
  </style>
</head>
<body>
  <h2 id="heading">Loading...</h2>
  <button id="add" type="button">Add Item</button>
  <ul id="items"></ul>
  <script>
    const { plugin, view, theme, locale } = window.nanobot.context;
    document.getElementById("heading").textContent = `${plugin}/${view} (${theme}, ${locale})`;

    async function refresh() {
      const res = await window.nanobot.request("items.list", {});
      const list = document.getElementById("items");
      list.replaceChildren(
        ...res.items.map((item) => {
          const li = document.createElement("li");
          li.textContent = item.title;
          return li;
        }),
      );
    }

    document.getElementById("add").addEventListener("click", async () => {
      await window.nanobot.request("items.add", { title: "Shipped via MessageChannel" });
      await refresh();
    });

    refresh();
  </script>
</body>
</html>
```

### Bridge Limits

- `method`: must match `^[a-z][a-z0-9_.-]{0,63}$`.
- `params`: plain JSON object (`<= 32 KiB` UTF-8), defaults to `{}`.
- Max concurrent in-flight requests: `8` per view document (`4` concurrent RPCs per runtime worker).
- A view can address **only** its own plugin's authorized `"webui.request"` handler — never another plugin, chat tools, or arbitrary JSON-RPC methods.

## Runtime Worker Contract (`stdio` JSON-RPC 2.0, Protocol `"1.0"`)

Workers read newline-delimited JSON-RPC 2.0 requests from `stdin`, write single-line JSON-RPC 2.0 responses to `stdout`, and store durable state under `os.environ["PLUGIN_DATA"]` (never inside `PLUGIN_ROOT`).

1. **`initialize`**: return `{"protocolVersion": "1.0", "capabilities": [...]}` listing the exact subset of capabilities the worker accepts (three-way intersection of manifest, host grant, and `initialize` response).
2. **`webui.request`**: receives host-projected `view.id` and `request.{method, params}`:

```python
import json
import os
import sys
from pathlib import Path

store = Path(os.environ["PLUGIN_DATA"]) / "items.json"

def load_items() -> list[dict[str, str]]:
    if not store.exists():
        return []
    return json.loads(store.read_text(encoding="utf-8"))

def save_items(items: list[dict[str, str]]) -> None:
    tmp = store.with_suffix(".tmp")
    tmp.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
    tmp.replace(store)

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        accepted = [c for c in params.get("capabilities", []) if c == "webui.request"]
        result = {"protocolVersion": "1.0", "capabilities": accepted}
    elif method == "webui.request":
        req = params.get("request") or {}
        op = req.get("method")
        op_params = req.get("params") or {}
        items = load_items()
        if op == "items.list":
            result = {"view": params["view"]["id"], "items": items}
        elif op == "items.add":
            items.append({"title": str(op_params.get("title", "")).strip()})
            save_items(items)
            result = {"ok": True, "items": items}
        else:
            sys.stdout.write(json.dumps({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": "unknown_method"},
            }) + "\n")
            sys.stdout.flush()
            continue
    elif method == "shutdown":
        result = {"ok": True}
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}) + "\n")
        sys.stdout.flush()
        break
    else:
        continue

    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}) + "\n")
    sys.stdout.flush()
```

## Background Jobs and Trusted Approval (`"job.propose"`)

A runtime worker explicitly declared, granted, and negotiated with `"job.propose"` may propose bounded background tasks and inspect or cancel **only its own** jobs via worker-to-host stdio JSON-RPC requests (`job.propose`, `job.get`, `job.list`, `job.cancel`). A plugin page can initiate proposals indirectly through its plugin's `"webui.request"` handler.

- **Zero plugin or model approval path**: neither the browser bridge (`window.nanobot`), stdio JSON-RPC, nor model tool APIs expose any approve/deny method.
- **Host-only approval**: pending requests appear in the trusted WebUI under **Apps -> Background task requests** (backed by authenticated `GET /api/webui/plugin-jobs` and WebSocket mutations `plugin_jobs.approve`, `plugin_jobs.deny`, `plugin_jobs.cancel`). Before approving, the operator reviews the plugin identity and package fingerprint, exact instructions, actual workspace (and optional or required host-selected existing authorized conversation), granted read-only capabilities, timing (immediate or bounded delay up to 86,400s), and whether the bounded result will be shared back with the plugin.
- **Strict read-only positive allowlist & workspace boundary**: `job.propose` accepts only `{idempotencyKey, title, instructions, delaySeconds?, ttlSeconds?, shareResult?, requiresSession?}` and rejects unknown or host-owned target fields (such as raw `sessionKey`, workspace path, channel, or permissions). Approved jobs execute once through the Gateway's existing `SubagentService` under a **positive tool allowlist** limited exclusively to pure-Python workspace-enforced read-only tools (`read_file`, `list_dir`, `find_files`, `grep`) when registered, falling back to reasoning-only (`[]`) if file tools are disabled. Command execution (including `rg`), file writes, cross-session access, external network, messaging, schedulers/goals/triggers, MCP tools, plugin tools, and any future tools are denied by default. Workspace scope always runs in `"restricted"` mode strictly confined to the effective workspace root (clamped to the selected conversation's workspace, never exceeding host workspace restriction, and with ambient extra read roots disabled).
- **Durable, non-replaying recovery**: job state lives in host-owned SQLite WAL storage outside plugin directories (`<config-dir>/plugin-jobs/`). Approval is single-use atomic CAS; duplicate `idempotencyKey` submissions with identical payloads deduplicate cleanly (mismatched payloads fail with `idempotency_conflict`). Before dispatch, the Gateway re-checks live package fingerprint, authorization grant, and target session generation, revoking on mismatch. After a Gateway crash or restart, any job that had already entered `dispatching` or `running` transitions conservatively to `interrupted` and is **never** automatically replayed.
- **Policy-gated result sharing**: a plugin can read a completed job's bounded `result` through `job.get`/`job.list` only when `shareResult` was both requested and approved **and** the plugin's live package fingerprint and `"job.propose"` grant remain valid.
