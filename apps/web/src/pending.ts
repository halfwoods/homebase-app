import { titleDrafts } from "./drafts";

// Whether anything typed here hasn't reached the server yet. The desktop app asks before it restarts for an update,
// and waits until the answer is no. Each open editor reports its own state; title edits wait in drafts.
const editors = new Map<symbol, boolean>();
let cellWrites = 0;

export function editorPending(): { set: (pending: boolean) => void; done: () => void } {
  const key = Symbol("editor");
  return {
    set: (pending) => editors.set(key, pending),
    done: () => editors.delete(key),
  };
}

export async function trackCellWrite<T>(write: Promise<T>): Promise<T> {
  cellWrites += 1;
  try {
    return await write;
  } finally {
    cellWrites -= 1;
  }
}

export function hasPendingSaves(): boolean {
  return cellWrites > 0 || titleDrafts.all().length > 0 || [...editors.values()].some(Boolean);
}

if (typeof window !== "undefined") window.homebasePendingSaves = hasPendingSaves;
