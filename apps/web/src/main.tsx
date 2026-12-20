import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./pending";
import "./styles.css";

createRoot(document.getElementById("root")!).render(<App />);

// Lets the app and what's been read open with no signal. It never decides what's current: see public/sw.js.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}
