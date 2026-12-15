# Gateway request model checks

A sidebar write can start in an open listener before the reconnect flush. It must not be sent twice. An audio upload can time out while offline. Opening a socket must not resurrect it.

## Reproduce

From this directory with Java 11+, Bun and `TLA2TOOLS` set to the absolute path of the official [TLA+ v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) `tla2tools.jar` (TLC 2.19):

```sh
out=$(mktemp -d)
java -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -metadir "$out/states" \
  -dump dot,actionlabels "$out/requests.dot" -config GatewayRequests.cfg GatewayRequests.tla
bun replay.mjs "$out/requests.dot"
```

## Scope

One [request owner](../../../packages/client-core/gateway-requests.ts), one replayable write, one single-use transcription, distinct IDs and at most three connections. `Open` makes the transport writable. Observers can submit synchronously or close before `Flush`. `Drop` schedules a retry, `Close` is final. Replies and expired timers can arrive after settlement. `writes` and `uploads` record connection numbers independently of the pending phases.

- `OncePerConnection` and `OneUpload` bound sends. `Drained` checks flush and disconnect, including that an outstanding write was sent on the current connection after flush.
- `Final` freezes both the outcome and send history after settlement. `Settles` assumes weak fairness for the synchronous flush and enabled timers, **not** eventual reconnect or any server reply. Time advances by timer delivery, not wall clock.
- `replay.mjs` checks one shortest prefix per reachable state and every labeled outgoing transition against the TypeScript implementation. It compares actual sends, exact replay bytes, timer ownership and observed promise outcomes. It uses the pinned TLC DOT format before graph rendering, including repeated edges.

This is finite enumeration without a depth cutoff, not an implementation proof. Transport writes succeed atomically in the model. Socket retirement is checked [separately](../gateway-connection/). It does not model server execution or cache retention. Write failures, chat cancellation, connection-only actions and independent clients have [core](../../scripts/gateway-requests.test.mjs) and [WebUI](../../src/tests/nanobot-client.test.ts) tests.
