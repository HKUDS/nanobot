# Gateway connection model checks

A closing socket may still look open to a view. A stop that can't be written must not reach the next turn. Retrying before the close callback must also settle the old connection's requests.

## Reproduce

From this directory, with Java 11+, Bun and the official `tla2tools.jar` from [TLA+ v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) (TLC 2.19). Set `TLA2TOOLS` to the absolute JAR path. Install the WebUI dependencies for the replay.

```sh
out=$(mktemp -d)
tlc() { java -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -metadir "$out/states" "$@"; }
tlc -dump dot,actionlabels "$out/connection.dot" -config GatewayConnection.cfg GatewayConnection.tla
bun replay.mjs "$out/connection.dot"
tlc -config NativeBridge.cfg NativeBridge.tla
```

The following negative controls **must fail**. Run them separately. TLC stops at the first violation; to see the other traces, check each invariant or property separately with the same constants and `Spec`.

```sh
tlc -config Legacy.cfg GatewayConnection.tla
tlc -config NativeLegacy.cfg NativeBridge.tla
```

## Scope and correspondence

- `GatewayConnection.tla` models one client with automatic reconnect enabled. `epoch` counts up to four attempts including the first. `owner` represents the active attempt identity in [`GatewayConnection`](../../../packages/client-core/gateway-connection.ts). Retired callbacks can still run. `Timer`, `Authenticated` and `Opened` are separate deliveries. `Closing` models the gap between losing writability and `Drop`. `RetryNow` can replace an attempt at any of those boundaries. `Close` ends this client's lifetime. `SingleOwner` and `ClosedStaysClosed` check callback ownership and retirement.
- `Submit` represents one outstanding connection-owned `newChat` in [`NanobotClient`](../../src/lib/nanobot-client.ts). `RequestsScoped` forbids it surviving replacement. `FailedStop` is a synchronous send failure or a stop submitted to a closing socket. `NoReplay` checks the next socket's queue flush. The legacy switches reproduce the two behaviors at `54d65824c`: `Opened → Submit → Closing → RetryNow` leaves an old request pending; `Opened → Closing → FailedStop → RetryNow → Authenticated → Opened` delivers the stale stop.
- `EventuallySettled` requires eventual stable open or explicit close. Retries and losses are finite; the last attempt has a healthy transport. Weak fairness assumes enabled timers, credential requests, opens and pending close notifications eventually finish unless superseded. Authentication represents a completed attempt with usable credentials, not authorization policy. Permanent outages, hung hosts and unbounded retries are outside this guarantee.
- `NativeBridge.tla` independently interleaves delivery of a unique socket ID with the ordered `open` and `ready` events and a possible local close in [`runtime.ts`](../../src/lib/runtime.ts). `Ordered` checks the published prefix, `NoOrphan` checks ownership release, and `ReadyOrReleased` assumes ID resolution and uninterrupted event delivery are weakly fair. `Close → Identify` used to leak the socket. `Notice(open) → Identify → Notice(ready)` lost the open and could leave the client connecting forever. Release models issuing the close, not platform success.

Both are handwritten finite models with deadlock checks and no depth cutoff. Actions treat synchronous handlers as atomic and nonthrowing. They do not model callback reentrancy, simultaneous hosts, arbitrary native buffers, message acknowledgements, or server execution.

`replay.mjs` exercises the actual WebUI client with controlled transport, timers and credential promises. It follows one BFS prefix per source state and checks the labeled outgoing edges against observable status, socket creation, pending request settlement and stop delivery. It uses the pinned TLC DOT format, including repeated edges and stutters. This is a bounded correspondence check, not a proof for every implementation history. Native event order, late write failures, ordinary messages and shell input have separate coverage in [`nanobot-client.test.ts`](../../src/tests/nanobot-client.test.ts) and [the DOM-free tests](../../scripts/gateway-connection.test.mjs).
