import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import { usePageVisibility } from "@/hooks/usePageVisibility";
import { AUTOMATION_BINDINGS_CHANGED, fetchSessionAutomations } from "@/lib/api";
import type { SessionAutomationJob } from "@/lib/types";

const AUTOMATIONS_REFRESH_MS = 3000;

export function useSessionAutomationJobs(open: boolean, token: string, sessionKey: string) {
  const pageVisible = usePageVisibility();
  const [snapshot, setSnapshot] = useState<{
    sessionKey: string;
    jobs: SessionAutomationJob[] | null;
    loadFailed: boolean;
  }>({ sessionKey, jobs: null, loadFailed: false });
  const [now, setNow] = useState(() => Date.now());
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const openRef = useRef(open);
  openRef.current = open;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const mountedRef = useRef(true);
  const [revision, invalidate] = useReducer(value => value + 1, 0);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const inflightRef = useRef<{ sessionKey: string; revision: number } | null>(null);
  const unseenEagerRef = useRef<{ sessionKey: string; revision: number; fetchedAt: number } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const changed = () => {
      unseenEagerRef.current = null;
      setSnapshot({ sessionKey, jobs: null, loadFailed: false });
      invalidate();
    };
    window.addEventListener(AUTOMATION_BINDINGS_CHANGED, changed);
    return () => window.removeEventListener(AUTOMATION_BINDINGS_CHANGED, changed);
  }, [sessionKey]);

  const refresh = useCallback(async (targetKey: string, targetRevision: number) => {
    if (!targetKey) return;
    const inflight = inflightRef.current;
    if (inflight && inflight.sessionKey === targetKey && inflight.revision === targetRevision) return;
    const requestToken = { sessionKey: targetKey, revision: targetRevision };
    inflightRef.current = requestToken;
    try {
      const next = await fetchSessionAutomations(tokenRef.current, targetKey);
      if (!mountedRef.current || sessionKeyRef.current !== targetKey || revisionRef.current !== targetRevision) return;
      const jobs = Array.isArray(next?.jobs) ? next.jobs : [];
      unseenEagerRef.current = openRef.current ? null : { sessionKey: targetKey, revision: targetRevision, fetchedAt: Date.now() };
      setSnapshot({ sessionKey: targetKey, jobs, loadFailed: false });
    } catch {
      if (!mountedRef.current || sessionKeyRef.current !== targetKey || revisionRef.current !== targetRevision) return;
      setSnapshot((current) => current.sessionKey === targetKey && current.jobs !== null
        ? current : { sessionKey: targetKey, jobs: null, loadFailed: openRef.current });
    } finally {
      if (inflightRef.current === requestToken) inflightRef.current = null;
    }
  }, []);

  // Eagerly fetch once per active session so bound automation failure indicators appear before opening.
  useEffect(() => {
    if (!pageVisible || !sessionKey) return;
    setSnapshot((current) => current.sessionKey === sessionKey
      ? current
      : { sessionKey, jobs: null, loadFailed: false });
    if (openRef.current) return;
    void refresh(sessionKey, revision);
  }, [pageVisible, sessionKey, revision, refresh]);

  useEffect(() => {
    if (!open || !pageVisible || !sessionKey) return;
    setSnapshot((current) => current.sessionKey === sessionKey
      ? { ...current, loadFailed: false }
      : { sessionKey, jobs: null, loadFailed: false });

    const eager = unseenEagerRef.current;
    unseenEagerRef.current = null;
    const hasFreshEager = Boolean(
      eager
      && eager.sessionKey === sessionKey
      && eager.revision === revision
      && Date.now() - eager.fetchedAt < AUTOMATIONS_REFRESH_MS,
    );
    if (!hasFreshEager) void refresh(sessionKey, revision);

    const refreshId = window.setInterval(() => void refresh(sessionKey, revision), AUTOMATIONS_REFRESH_MS);
    const refreshOnFocus = () => void refresh(sessionKey, revision);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      window.clearInterval(refreshId);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [open, pageVisible, sessionKey, revision, refresh]);

  useEffect(() => {
    if (!open || !pageVisible) return;
    setNow(Date.now());
    const tickId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tickId);
  }, [open, pageVisible]);

  const current = snapshot.sessionKey === sessionKey ? snapshot : null;
  return {
    jobs: current?.jobs ?? [],
    loading: open && current?.jobs == null && !current?.loadFailed,
    loadFailed: current?.loadFailed ?? false,
    now,
  };
}
