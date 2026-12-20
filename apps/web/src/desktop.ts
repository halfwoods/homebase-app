// What the desktop app's window adds, through its preload script. Absent in a browser, including on a phone that
// reaches the desktop app over the network, so everything here is optional.

export interface UpdateState {
  // unsupported: a build that can't update itself, such as one run from source or not signed.
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "none" | "error" | "unsupported";
  version: string | null;
  progress: number | null;
  message: string | null;
  checkedAt: string | null;
  automatic: boolean;
  // Set while a restart waits for edits to be saved.
  waitingForSaves: boolean;
}

export interface DesktopBridge {
  version: string;
  platform: string;
  chooseFolder: (title: string) => Promise<string | null>;
  chooseFile: (title: string, extensions: string[]) => Promise<string | null>;
  showInFolder: (path: string) => Promise<void>;
  updates: {
    state: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    restart: () => Promise<UpdateState>;
    setAutomatic: (on: boolean) => Promise<UpdateState>;
    onChange: (listener: (state: UpdateState) => void) => () => void;
  };
}

declare global {
  interface Window {
    homebaseDesktop?: DesktopBridge;
    homebasePendingSaves?: () => boolean;
  }
}

export const desktop: DesktopBridge | null = typeof window !== "undefined" ? (window.homebaseDesktop ?? null) : null;
