# Agent Plugin Runtime Extensions and Interactive Pages

Agent Plugins under `<workspace>/plugins/<plugin-name>/` can contribute interactive WebUI pages (`extensions["dev.nanobot"].webui`) and supervised stdio JSON-RPC workers (`extensions["dev.nanobot"].runtime`) without patching nanobot core or rebuilding the WebUI.

The contract follows **WebAssembly Component Model (WIT)** interface versioning (`docs/nanobot-plugin.wit`) and **Cordis-style** scoped service injection:
- Every capability is an independently versioned interface (`<ns>:<pkg>/<iface>@<major>.<minor>.<patch>`), split into **`exports`** (plugin-implemented hooks) and **`imports`** (`required` / `optional` host services).
- Minor bumps under major `>= 1` are strictly additive (`1.2.0` satisfies `1.0.0`), and extensible manifest/RPC descriptors ignore unknown fields so older hosts do not break on newer plugins.
- Breaking changes introduce a new major interface (`@2`) side-by-side without invalidating `@1` plugins.

> [!IMPORTANT]
> Both surfaces default to **disabled** and require explicit host authorization bound to the SHA-256 fingerprint of the entire plugin package. Enabling Skills or MCP never enables WebUI pages or runtime workers. Editing any file in an installed plugin invalidates authorization until reviewed again. Separate child processes isolate memory and crash blast radius; they are trusted local code, **not** an OS security sandbox.

## Package Manifest (`plugin.json`)

A plugin may ship **pure UI** (`webui` only, zero processes), a **runtime worker** (`runtime` only), or **both** (`webui` + `runtime` exporting `nanobot:plugin/view@1.0.0`):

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
        "api": "nanobot:webui/bridge@1.0.0",
        "views": [
          {
            "id": "board",
            "title": "Task Board",
            "path": "./ui/board.html"
          }
        ]
      },
      "runtime": {
        "command": "python3",
        "args": ["-B", "${PLUGIN_ROOT}/worker.py"],
        "cwd": "${PLUGIN_DATA}",
        "exports": ["nanobot:plugin/view@1.0.0"],
        "imports": {
          "required": [],
          "optional": ["nanobot:host/workspace@1.0.0", "nanobot:host/jobs@1.0.0"]
        }
      }
    }
  }
}
```

### Interface Catalog (see `docs/nanobot-plugin.wit`)

- **Guest Exports** (`runtime.exports`, at least one authorized export required):
  - `nanobot:plugin/context@1.0.0` — `nanobot:plugin/context@1#provide`
  - `nanobot:plugin/events@1.0.0` — `nanobot:plugin/events@1#notify`
  - `nanobot:plugin/tools@1.0.0` — `nanobot:plugin/tools@1#call`
  - `nanobot:plugin/view@1.0.0` — `nanobot:plugin/view@1#request`
- **Host Imports** (`runtime.imports` as `{required, optional}` or list shorthand for `required`):
  - `nanobot:host/jobs@1.0.0` — `nanobot:host/jobs@1#propose`, `#get`, `#list`, `#cancel`
  - `nanobot:host/workspace@1.0.0` — injects `scope.workspace`
  - `nanobot:host/sender@1.0.0` — injects sanitized `scope.senderId`
  - `nanobot:host/direct-actor@1.0.0` — injects HMAC-scoped `scope.directActorKey` on verified direct turns

Unrecognized or ungranted `optional` imports and unrecognized extra `exports` are omitted gracefully instead of failing manifest loading. Missing or ungranted `required` imports fail closed before launch.

## Host Authorization (`config.json`)

### Interactive Pages (`plugins.webui`)

Open **Apps**, review the package fingerprint, and click **Allow pages** (or **Revoke pages** at any time):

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

Runtime grants authorize `exports` and `imports` independently (major shorthand `@1` permits compatible `@1.x` minor versions):

```json
{
  "plugins": {
    "runtime": {
      "mini-board": {
        "enabled": true,
        "fingerprint": "<64-char-package-sha256>",
        "exports": ["nanobot:plugin/view@1"],
        "imports": ["nanobot:host/workspace@1"],
        "webuiTimeoutMs": 5000
      }
    }
  }
}
```

## Browser Contract (`window.nanobot`, `nanobot:webui/bridge@1`)

Authorized pages run inside `<iframe sandbox="allow-scripts" srcdoc=...>` under strict CSP (`default-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:`) and communicate over a one-shot nonce-verified `MessageChannel`.

Pages can probe interfaces via COM-style `window.nanobot.query(...)` (returns `null` when unsupported) or use the top-level v1 convenience methods:

```html
<script>
  const bridge = window.nanobot.query("nanobot:webui/bridge@1");
  const { plugin, view, theme, locale } = bridge.context;
  const res = await bridge.request("items.list", {});
</script>
```

## Runtime Worker Contract (`stdio` JSON-RPC 2.0)

Workers read newline-delimited JSON-RPC 2.0 frames from `stdin`, write single-line responses to `stdout`, and keep durable data under `os.environ["PLUGIN_DATA"]`:

```python
import json, os, sys
from pathlib import Path

store = Path(os.environ["PLUGIN_DATA"]) / "items.json"

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    req_id, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}

    if method == "nanobot:lifecycle@1#initialize":
        result = {"exports": {"nanobot:plugin/view@1": "1.0.0"}}
    elif method == "nanobot:plugin/view@1#request":
        op = params.get("method")
        if op == "items.list":
            items = json.loads(store.read_text("utf-8")) if store.exists() else []
            result = {"view": params["scope"]["viewId"], "items": items}
        else:
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "unknown_method"}}) + "\n")
            sys.stdout.flush()
            continue
    elif method == "nanobot:lifecycle@1#shutdown":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}}) + "\n")
        sys.stdout.flush()
        break
    else:
        continue

    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}) + "\n")
    sys.stdout.flush()
```

## Background Jobs and Trusted Approval (`nanobot:host/jobs@1`)

Workers injected with `nanobot:host/jobs@1` can propose, inspect, list, and cancel **only their own** background jobs via `nanobot:host/jobs@1#propose`, `#get`, `#list`, and `#cancel`. Approval and denial exist strictly on the trusted host surface (**Apps -> Background task requests**).

- **Strict read-only positive allowlist**: approved jobs run once via `SubagentService` restricted exclusively to `read_file`, `list_dir`, `find_files`, and `grep` (falling back to reasoning-only `[]` if disabled), strictly confined to the effective workspace root.
- **Lazy, non-replaying SQLite WAL storage**: stored under `<config-dir>/plugin-jobs/` and created lazily on the first proposal. Restart recovers any `dispatching`/`running` job conservatively as `interrupted` without automatic replay.
- **Policy-gated result disclosure**: completed job results are returned to the plugin only when `shareResult` was requested and approved and the plugin's live package fingerprint and `nanobot:host/jobs@1` grant remain valid.
