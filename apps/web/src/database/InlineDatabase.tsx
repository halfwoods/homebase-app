import { createRoot } from "react-dom/client";
import { DatabaseView } from "./DatabaseView";

export function mountInlineDatabase(dom: HTMLElement, databaseId: string, viewId: string, onOpenPage: (id: string) => void, onError: (message: string) => void): () => void {
  const root = createRoot(dom);
  root.render(<DatabaseView databaseId={databaseId} lockedViewId={viewId} onOpenPage={onOpenPage} onError={onError} />);
  // A node can be removed during another React render, when a synchronous unmount would warn.
  return () => queueMicrotask(() => root.unmount());
}
