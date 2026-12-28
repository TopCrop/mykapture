import { lazy, type ComponentType } from "react";

const RELOADED_KEY = "kapture_page_reloaded_at";

/**
 * Loads a page only when it is opened. If the app was updated since this tab
 * was opened, the old page file is gone, so reload once to get the new version.
 */
export function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch (error) {
      const last = Number(sessionStorage.getItem(RELOADED_KEY) || 0);
      if (navigator.onLine && Date.now() - last > 60_000) {
        sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
        window.location.reload();
        return new Promise<never>(() => {}); // keep the spinner until the reload
      }
      throw error;
    }
  });
}
