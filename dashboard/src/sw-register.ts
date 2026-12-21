/**
 * Browser-side registration and revocation cache-purge helpers for `/sw.js`.
 */
import { CLEAR_CACHE_MESSAGE, canRegisterServiceWorker } from "./sw-policy.ts";

/** Registers `/sw.js` once when the page runs in a tokenless secure context. */
export function registerDashboardServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (
    !canRegisterServiceWorker({
      isSecureContext: window.isSecureContext,
      search: window.location.search,
      hasServiceWorker: "serviceWorker" in navigator,
    })
  ) {
    return;
  }
  const register = () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch(() => undefined);
  };
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}

/**
 * Purges every Cache Storage bucket owned by this origin and notifies the
 * active service worker, for logout, account switch or revocation handling.
 */
export async function clearDashboardServiceWorkerCache(): Promise<void> {
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.controller?.postMessage({
      type: CLEAR_CACHE_MESSAGE,
    });
  }
  if (typeof caches !== "undefined") {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  }
}
