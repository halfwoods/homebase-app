import { homedir } from "node:os";
import { startHost, type Host, type HostOptions } from "../../server/src/host.js";
import { notionCachePaths } from "../../server/src/imports.js";

// The server, in an Electron utility process: a Node process of its own, so a long import or backup can't freeze the
// window, and a crash here can't take the window with it. The main process starts it, asks it about unsaved edits
// before an update, and tells it to stop, which saves everything waiting first.

export type ToServer =
  | { type: "start"; options: Omit<HostOptions, "mode" | "log"> }
  | { type: "pending"; id: number }
  | { type: "stop" };

export type FromServer =
  | { type: "ready"; port: number }
  | { type: "listening"; port: number }
  | { type: "failed"; message: string }
  | { type: "pending"; id: number; count: number }
  | { type: "stopped" }
  | { type: "log"; line: string };

const port = process.parentPort;
const send = (message: FromServer) => port.postMessage(message);
let host: Host | null = null;

port.on("message", (event: { data: ToServer }) => {
  const message = event.data;
  if (message.type === "start") {
    startHost({
      ...message.options,
      mode: "desktop",
      notionCachePaths: notionCachePaths(process.platform, homedir(), process.env),
      log: (line) => send({ type: "log", line }),
      onListening: (listening) => send({ type: "listening", port: listening }),
    }).then(
      (started) => {
        host = started;
        send({ type: "ready", port: started.port });
      },
      (error: unknown) => send({ type: "failed", message: (error as Error).stack ?? String(error) }),
    );
  } else if (message.type === "pending") {
    send({ type: "pending", id: message.id, count: host?.pendingSaves() ?? 0 });
  } else if (message.type === "stop") {
    const stopping = host ? host.stop() : Promise.resolve();
    stopping.then(
      () => {
        send({ type: "stopped" });
        process.exit(0);
      },
      (error: unknown) => {
        send({ type: "log", line: `Couldn't close cleanly: ${(error as Error).message}` });
        process.exit(1);
      },
    );
  }
});
