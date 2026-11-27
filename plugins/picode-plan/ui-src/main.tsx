import React from "react";
import { createRoot } from "react-dom/client";
import { configurePlannotatorUI, type StorageBackend } from "@plannotator/ui/configure";
import "./app.css";
import { App } from "./App";

function createMemoryStorage(): StorageBackend {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

// Configure @plannotator/ui before rendering any component so sandboxed iframes
// (opaque origin, no cookies/localStorage, connect-src 'none') never throw or hit /api/*.
configurePlannotatorUI({
  storageBackend: createMemoryStorage(),
  identityProvider: {
    getIdentity: () => "Reviewer",
    isCurrentUser: () => true,
    isEditable: () => false,
  },
  docPreviewFetcher: async () => null,
  uploadTransport: {
    upload: async () => {
      throw new Error("Image uploads are disabled in isolated plan review");
    },
  },
  imageSrcResolver: (src: string) => (src.startsWith("data:") ? src : ""),
  serverSync: () => {},
  skillCatalogTransport: async () => [],
  skillContentTransport: async () => null,
  webmcp: { enabled: false },
  richCopy: true,
  touchSelectionToolbar: true,
});

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
