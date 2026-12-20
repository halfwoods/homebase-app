import { useSyncExternalStore } from "react";

declare const __BUILD_ID__: string;

export const BUILD_ID = __BUILD_ID__;

// Raise this whenever the editor gains a node type. An older editor deletes what it doesn't recognize, and that
// deletion would then sync, so a build must never open a local copy written by a newer schema than its own.
const EDITOR_SCHEMA = 1;
const SCHEMA_KEY = "homebase.editorSchema";
const CHECK_TIMEOUT_MS = 3000;
const CHECK_INTERVAL_MS = 60_000;
const UNREACHABLE_RETRY_MS = 5000;
const RETURN_GAP_MS = 1000;

let stale = false;
let reachable = navigator.onLine;
let watching = false;
let retry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function markBuildStale(): void {
  if (stale) return;
  stale = true;
  for (const listener of listeners) listener();
}

export function useBuildStale(): boolean {
  return useSyncExternalStore(subscribe, () => stale);
}

function setReachable(next: boolean): void {
  if (next === reachable) return;
  reachable = next;
  for (const listener of listeners) listener();
}

export function useServerReachable(): boolean {
  return useSyncExternalStore(subscribe, () => reachable);
}

// Phones don't reliably report focus when someone comes back to the app, but they do report becoming visible. Computers
// usually report both, and one look is enough.
export function onReturn(listener: () => void): () => void {
  let last = 0;
  const fire = () => {
    if (document.visibilityState !== "visible" || Date.now() - last < RETURN_GAP_MS) return;
    last = Date.now();
    listener();
  };
  window.addEventListener("focus", fire);
  document.addEventListener("visibilitychange", fire);
  return () => {
    window.removeEventListener("focus", fire);
    document.removeEventListener("visibilitychange", fire);
  };
}

function newestSchemaSeen(): number {
  try {
    return Number(localStorage.getItem(SCHEMA_KEY) ?? 0);
  } catch {
    return 0;
  }
}

async function serverBuild(): Promise<string | null | undefined> {
  try {
    const response = await fetch("/hb/api/build", { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (!response.ok) return undefined;
    return ((await response.json()) as { build: string | null }).build;
  } catch {
    return undefined;
  }
}

export async function checkBuild(): Promise<void> {
  const build = await serverBuild();
  setReachable(build !== undefined);
  if (build && build !== BUILD_ID) markBuildStale();
  // A phone's first request after waking often fails, and "Offline" shouldn't then sit there for a whole interval.
  clearTimeout(retry);
  if (!reachable && watching) {
    retry = setTimeout(() => {
      if (document.visibilityState === "visible") void checkBuild();
    }, UNREACHABLE_RETRY_MS);
  }
}

// Called before an editor opens its local copy. With no answer from the server (no signal, say), the newest schema
// this browser has used is the only evidence, and it's enough: only a newer schema can hold what this one would delete.
export async function editorMayOpen(): Promise<boolean> {
  if (newestSchemaSeen() > EDITOR_SCHEMA) {
    markBuildStale();
    return false;
  }
  await checkBuild();
  if (stale) return false;
  try {
    localStorage.setItem(SCHEMA_KEY, String(EDITOR_SCHEMA));
  } catch {
    // Without storage there's no local copy to protect either.
  }
  return true;
}

export function watchBuild(): () => void {
  watching = true;
  const check = () => {
    if (document.visibilityState === "visible") void checkBuild();
  };
  const wentOffline = () => setReachable(false);
  check();
  const timer = setInterval(check, CHECK_INTERVAL_MS);
  const stopOnReturn = onReturn(check);
  window.addEventListener("online", check);
  window.addEventListener("offline", wentOffline);
  return () => {
    watching = false;
    clearInterval(timer);
    clearTimeout(retry);
    stopOnReturn();
    window.removeEventListener("online", check);
    window.removeEventListener("offline", wentOffline);
  };
}
