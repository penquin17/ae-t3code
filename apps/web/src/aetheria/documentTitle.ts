import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { environmentThreadShells } from "../state/threads";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../threadRoutes";
import { startTitleSync } from "./titleSync";

/**
 * Keeps the tab title at "Aetheria — Knowledge comes together", or "<thread title> — Aetheria" while a
 * thread is open, from the router and the app's thread-shell data. The one writer of the web title.
 */
export function startAetheriaDocumentTitle(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const readOpenThreadRef = () => {
    const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const draft =
      target?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(target.draftId)
        : null;
    return resolveActiveThreadRouteRef(target, draft);
  };
  // The open thread's own shell, as T3's title reads it: the shell list leaves out threads it has not listed (older settled ones).
  const readOpenThreadTitle = (): string | null => {
    const ref = readOpenThreadRef();
    if (ref === null) return null;
    return registry.get(environmentThreadShells.quietThreadShellAtom(ref))?.title ?? null;
  };

  return startTitleSync({
    readOpenThreadTitle,
    subscribe: (notify) => {
      let watched: string | null = null;
      let stopShell: (() => void) | null = null;
      // Follows the open thread's shell: re-subscribed whenever the route opens another thread.
      const follow = () => {
        const ref = readOpenThreadRef();
        const key = ref === null ? null : `${ref.environmentId}/${ref.threadId}`;
        if (key !== watched) {
          stopShell?.();
          stopShell =
            ref === null
              ? null
              : registry.subscribe(environmentThreadShells.quietThreadShellAtom(ref), notify);
          watched = key;
        }
        notify();
      };
      const stops = [router.subscribe("onResolved", follow), useComposerDraftStore.subscribe(follow)];
      follow();
      return () => {
        stopShell?.();
        for (const stop of stops) stop();
      };
    },
    write: (title) => {
      document.title = title;
    },
  });
}
