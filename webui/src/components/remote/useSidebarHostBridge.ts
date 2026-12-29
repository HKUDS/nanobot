import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { HOST_BRIDGE, bridgeMessage, isLocalShellOrigin, readEmbeddedHost, readHostAnchor, type EmbeddedHost, type HostAnchor } from "./host-bridge";
import type { HostFrame } from "./useHostSessions";
import { NOTIFICATION_OPEN_EVENT } from "@/lib/browser-notifications";
interface Peer { source: Window; origin: string; nonce: string }
export function useSidebarHostBridge(frames: HostFrame[], selectedId: string | undefined,
  nodes: RefObject<Map<string, HTMLIFrameElement>>, restoreLocalFocus: () => void,
  activity: { pendingName?: string; error?: string }, managing = false,
  onManagementChange?: (open: boolean) => void, onReveal?: (id: string) => void) {
  const [embedded, setEmbedded] = useState<EmbeddedHost | null>(null);
  const [readyIds, setReadyIds] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<HostAnchor | null>(null);
  const [surfaces, setSurfaces] = useState<Record<string, HostAnchor & { theme?: "light" | "dark" }>>({});
  const [hostedManagement, setHostedManagement] = useState(false);
  const parent = useRef<Peer | null>(null);
  const peers = useRef(new Map<string, Peer>());
  const latest = useRef({ frames, selectedId, restoreLocalFocus, activity, managing, onManagementChange, onReveal });
  latest.current = { frames, selectedId, restoreLocalFocus, activity, managing, onManagementChange, onReveal };
  const send = useCallback((type: "ready" | "reveal-notification" | "surface" | "open-management" | "leave-management" | "open",
    payload?: { rect: HostAnchor; theme: "light" | "dark" } | { anchor: HostAnchor }) => {
    const peer = parent.current;
    peer?.source.postMessage({ channel: HOST_BRIDGE, type, nonce: peer.nonce, ...payload }, peer.origin);
  }, []);
  const initialize = useCallback((id: string) => {
    const frame = latest.current.frames.find(item => item.connection.id === id);
    const source = nodes.current?.get(id)?.contentWindow;
    if (!frame || !source) return;
    const origin = new URL(frame.connection.url).origin;
    let peer = peers.current.get(id);
    if (!peer || peer.source !== source || peer.origin !== origin) {
      peer = { source, origin, nonce: crypto.randomUUID() };
      peers.current.set(id, peer);
      setReadyIds(ids => ids.filter(v => v !== id));
    }
    const { selectedId: sel, managing: mgmt, activity: act } = latest.current;
    source.postMessage({
      channel: HOST_BRIDGE, type: "init", nonce: peer.nonce, name: frame.connection.name,
      hostname: frame.connection.hostname, managing: sel === id && mgmt, ...(sel === id ? act : {})
    }, origin);
  }, [nodes]);
  useEffect(() => {
    const receive = (event: MessageEvent<unknown>) => {
      const msg = bridgeMessage(event.data);
      if (!msg) return;
      if (window.parent !== window) {
        if (event.source !== window.parent || !isLocalShellOrigin(event.origin)) return;
        const current = parent.current;
        if (current && (current.origin !== event.origin || current.nonce !== msg.nonce)) return;
        if (msg.type === "init") {
          const host = readEmbeddedHost(msg);
          if (!host || typeof msg.nonce !== "string" || !/^[a-f0-9-]{36}$/.test(msg.nonce)) return;
          parent.current = { source: window.parent, origin: event.origin, nonce: msg.nonce };
          setEmbedded(host); setHostedManagement(msg.managing === true); send("ready");
        } else if (msg.type === "focus" && current) latest.current.restoreLocalFocus();
        return;
      }
      const frame = latest.current.frames.find(item => nodes.current?.get(item.connection.id)?.contentWindow === event.source
        && new URL(item.connection.url).origin === event.origin);
      if (!frame) return;
      const id = frame.connection.id;
      if (msg.type === "hello") return initialize(id);
      const peer = peers.current.get(id);
      if (!peer || msg.nonce !== peer.nonce) return;
      const isSelected = latest.current.selectedId === id;
      if (msg.type === "ready") setReadyIds(ids => ids.includes(id) ? ids : [...ids, id]);
      else if (msg.type === "open" && isSelected && !frame.offline) {
        const rect = readHostAnchor(msg.anchor), outer = nodes.current?.get(id)?.getBoundingClientRect();
        if (rect && outer) setAnchor({ ...rect, left: outer.left + rect.left, top: outer.top + rect.top });
      } else if (msg.type === "surface" && !frame.offline) {
        const rect = readHostAnchor(msg.rect);
        const theme = msg.theme === "light" || msg.theme === "dark" ? msg.theme : undefined;
        if (rect && rect.left >= 0 && rect.top >= 0) setSurfaces(prev => ({ ...prev, [id]: { ...rect, theme } }));
      } else if (msg.type === "open-management" && isSelected && !frame.offline) { setAnchor(null); latest.current.onManagementChange?.(true); }
      else if (msg.type === "leave-management" && isSelected) latest.current.onManagementChange?.(false);
      else if (msg.type === "reveal-notification" && frame.loaded && !frame.offline) latest.current.onReveal?.(id);
    };
    const revealNotification = () => send("reveal-notification");
    window.addEventListener("message", receive);
    window.addEventListener(NOTIFICATION_OPEN_EVENT, revealNotification);
    if (window.parent !== window) window.parent.postMessage({ channel: HOST_BRIDGE, type: "hello" }, "*");
    return () => { window.removeEventListener("message", receive); window.removeEventListener(NOTIFICATION_OPEN_EVENT, revealNotification); };
  }, [initialize, nodes, send]);
  useEffect(() => { setAnchor(null); }, [selectedId]);
  const selectedName = frames.find(f => f.connection.id === selectedId)?.connection.name;
  useEffect(() => { if (selectedId && peers.current.has(selectedId)) initialize(selectedId); }, [initialize, selectedId, selectedName, activity.pendingName, activity.error, managing]);
  useEffect(() => {
    for (const id of peers.current.keys()) if (!frames.some(f => f.connection.id === id)) peers.current.delete(id);
    setSurfaces(prev => {
      const entries = Object.entries(prev).filter(([id]) => frames.some(f => f.connection.id === id));
      return entries.length === Object.keys(prev).length ? prev : Object.fromEntries(entries);
    });
  }, [frames]);
  const focus = (id: string) => {
    const peer = peers.current.get(id);
    if (peer && readyIds.includes(id)) peer.source.postMessage({ channel: HOST_BRIDGE, type: "focus", nonce: peer.nonce }, peer.origin);
    else nodes.current?.get(id)?.focus({ preventScroll: true });
  };
  const reportSurface = useCallback((rect: HostAnchor, theme: "light" | "dark") => send("surface", { rect, theme }), [send]);
  return {
    anchor, close: () => setAnchor(null), readyIds, initialize, focus, hostedManagement, reportSurface,
    leaveManagement: () => send("leave-management"), surface: selectedId ? surfaces[selectedId] || null : null,
    embedded: embedded ? { ...embedded, kind: "embedded" as const,
      manage: () => send("open-management"), open: (a: HostAnchor) => send("open", { anchor: a }) } : null,
  };
}
