import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { api } from "./api";
import { useStore } from "./store";

(window as any).__store = useStore;

createRoot(document.getElementById("root")!).render(<App />);

// Register minimal app-shell service worker for PWA installability & fast repeat launches.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

// Desktop PWA file_handlers: opening a local CAD file with the installed MCView app uploads & opens it.
const lq = (window as any).launchQueue;
if (lq && typeof lq.setConsumer === "function") {
  lq.setConsumer(async (params: { files?: { getFile: () => Promise<File> }[] }) => {
    const handle = params?.files?.[0];
    if (!handle) return;
    try {
      const file = await handle.getFile();
      useStore.setState({ busy: `Uploading ${file.name}… 0%` });
      const r = await api.upload(file, "", (f) =>
        useStore.setState({ busy: `Uploading ${file.name}… ${Math.round(f * 100)}%` }),
      );
      useStore.setState({ busy: null });
      if (r.cad) await useStore.getState().openFile(r.path);
      else useStore.getState().say(`Uploaded ${r.name}`);
    } catch (e: any) {
      useStore.setState({ busy: null });
      useStore.getState().say(e?.message || "Could not open the file", true);
    }
  });
}

// Restore deep-linked file (?file=...) or the last opened file across page refreshes / PWA relaunches.
const initialFile = new URLSearchParams(window.location.search).get("file");
if (initialFile) {
  void useStore.getState().openFile(initialFile);
} else {
  const lastFile = localStorage.getItem("mycad.lastFile");
  if (lastFile) {
    void useStore.getState().openFile(lastFile, { restore: true });
  }
}
