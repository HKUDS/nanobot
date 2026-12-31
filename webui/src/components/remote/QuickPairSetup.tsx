import { useEffect, useReducer, useRef, useState } from "react";
import { useClient } from "@/providers/ClientProvider";
import { copyTextToClipboard } from "@/lib/clipboard";
import { remoteAction } from "@/lib/remote-instances";
import { pairingReturnOrigin, type PairReturn } from "@/lib/remote-pair-return";
import { useRemoteConnections } from "./remote-context";
import { PairRouteSettings } from "./PairRouteSettings";
import { QuickPairSetupView, pairPending, type PairInvitation, type PairConnectionPreview, type QuickPairSetupState } from "./QuickPairSetupView";
import { useHostStatus } from "./host-navigation";

type PairState = Omit<QuickPairSetupState, "status" | "returned" | "saved" | "busyVisible">;
const initial: PairState = {
  request: null, preview: null, code: "", busy: false, error: "", copied: false, expired: false, manual: false, panel: null,
};

export function QuickPairSetup({ returned, active = true, onSSH, onClose }: { returned?: PairReturn | null; active?: boolean; onSSH: () => void; onClose: () => void }) {
  const { client } = useClient();
  const connections = useRemoteConnections();
  const [pair, update] = useReducer((s: PairState, patch: Partial<PairState>) => ({ ...s, ...patch }),
    returned ? { ...initial, request: { id: returned.id, command: "", expires: 0 }, code: returned.code || "" } : initial);
  const { request, preview, code } = pair;
  const [saved, setSaved] = useState("");
  const [busyVisible, setBusyVisible] = useState(false);
  const alive = useRef(true);
  const initialized = useRef(false);
  const requestId = useRef(returned?.id || "");
  const status = useHostStatus(client);
  const pending = pairPending(status, pair);
  useEffect(() => {
    if (!pending) { setBusyVisible(false); return; }
    const timer = window.setTimeout(() => setBusyVisible(true), 200);
    return () => window.clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    alive.current = active;
    return () => { alive.current = false; };
  }, [client, active]);
  useEffect(() => {
    if (!request?.expires || saved) return;
    const timer = window.setTimeout(() => update({ expired: true }), Math.max(0, request.expires * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [request, saved]);

  const run = async (action: () => Promise<void>) => {
    update({ busy: true, error: "" });
    try { await action(); }
    catch (reason) {
      const localFailure = reason instanceof Error && "status" in reason && [503, 504].includes(Number(reason.status));
      const code = localFailure ? "local_connection_unavailable" : reason instanceof Error ? reason.message : "unknown";
      if (alive.current) update({ error: `remote.errors.${code}` });
    } finally { if (alive.current) update({ busy: false }); }
  };
  const start = () => run(async () => {
    if (requestId.current) await remoteAction(client, "pair_cancel", { id: requestId.current });
    const request = await remoteAction<PairInvitation>(client, "pair_start", { return_origin: pairingReturnOrigin() });
    if (!alive.current) { await remoteAction(client, "pair_cancel", { id: request.id }); return; }
    requestId.current = request.id;
    update({ ...initial, request, busy: true });
  });
  const review = () => run(async () => {
    if (!request) return;
    const preview = await remoteAction<PairConnectionPreview>(client, "pair_preview", { id: request.id, code });
    if (alive.current) update({ preview });
  });
  const connect = () => run(async () => {
    if (!request || !preview || !connections) return;
    const id = saved || (await remoteAction<{ id: string }>(client, "pair_finish", { id: request.id, code })).id;
    if (!saved) {
      if (!alive.current) return;
      setSaved(id);
    }
    await connections.refresh();
    if (!alive.current) return;
    await connections.connect(id, () => alive.current);
    if (alive.current) onClose();
  });

  useEffect(() => {
    if (!active || initialized.current) return;
    if (status !== "open") {
      const timer = window.setTimeout(() => update({ error: "remote.errors.local_connection_unavailable" }), 10_000);
      return () => window.clearTimeout(timer);
    }
    initialized.current = true;
    void (returned ? review() : start());
  }, [status, active]);
  const copyCommand = () => {
    if (!request) return;
    void copyTextToClipboard(request.command).then((ok) => {
      if (!alive.current || requestId.current !== request.id || Date.now() >= request.expires * 1000) return;
      update(ok ? { copied: true, error: "", panel: null } : { panel: "command", error: "remote.pair.copyFailed" });
    });
  };
  return <QuickPairSetupView state={{ ...pair, saved: !!saved, busyVisible, status, returned: !!returned }}
    routeSettings={saved ? <PairRouteSettings id={saved} /> : null}
    onStart={start} onReview={review} onConnect={connect} onCopyCommand={copyCommand}
    onCodeChange={code => update({ code, error: "" })} onManualChange={manual => update({ manual, panel: null, error: "" })}
    onPanelChange={panel => update({ panel })} onBack={() => update({ preview: null, error: "", manual: !request?.command || pair.manual })}
    onCancel={() => { connections?.cancel(); onClose(); }} onSSH={onSSH} />;
}
