import { useSyncExternalStore } from "react";

// A title edit is a plain request, with no local copy the way a page body has. Kept here until the server has it, so
// one made with no connection survives a reload and goes through once there's a signal.
const KEY = "homebase.titleDrafts";

interface Draft {
  title: string;
  failed: boolean;
}

const listeners = new Set<() => void>();

function read(): Record<string, Draft> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Draft>;
  } catch {
    return {};
  }
}

let drafts = read();

function write(next: Record<string, Draft>): void {
  drafts = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // The draft still lasts until this tab closes.
  }
  for (const listener of listeners) listener();
}

export const titleDrafts = {
  all: () => {
    drafts = read();
    return Object.keys(drafts);
  },
  title: (id: string): string | undefined => drafts[id]?.title,
  set: (id: string, title: string) => write({ ...read(), [id]: { title, failed: false } }),
  // Only the same text clears it: anything typed since is still on its way.
  settle: (id: string, title: string) => {
    const current = read();
    if (current[id]?.title !== title) return;
    delete current[id];
    write(current);
  },
  fail: (id: string) => {
    const current = read();
    if (current[id]) write({ ...current, [id]: { ...current[id], failed: true } });
  },
};

export function useTitleUnsaved(id: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => drafts[id]?.failed === true,
  );
}
