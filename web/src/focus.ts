import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";

/** Whether the browser would let this element take focus: connected, not inert, not hidden by the cascade. */
export function isVisible(el: HTMLElement): boolean {
  if (!el.isConnected || el.closest("[inert], [hidden]")) return false;
  if (typeof getComputedStyle !== "function") return true;
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
  }
  return true;
}

function focusables(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.tabIndex >= 0 && !el.closest(".bar-actions:not(.open), .sidebar-toggle") && isVisible(el),
  );
}

/** A dialog above the drawer owns focus and Escape. */
function nestedLayer(): boolean {
  return !!document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
}

/** Puts focus back after a dialog has unmounted: the initiating control, else the visible drawer opener, else Menu. */
export function restoreDialogFocus(preferred: HTMLElement | null, root: HTMLElement | null) {
  for (const el of [preferred, root?.querySelector<HTMLElement>(".mobile-drawer-open") ?? null, root?.querySelector<HTMLElement>(".bar-toggle") ?? null]) {
    if (el && isVisible(el)) {
      el.focus();
      return;
    }
  }
}

/** One drawer focus contract for the chat and author shells: focus Close on open, keep Tab inside, close only the top layer on Escape. */
export function useDrawerFocus(opts: { open: boolean; root: RefObject<HTMLElement | null>; close: RefObject<HTMLElement | null>; onClose: () => void }) {
  const { open, root, close } = opts;
  const closeNow = useRef(opts.onClose);
  closeNow.current = opts.onClose;
  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const active = document.activeElement as HTMLElement | null;
      const menu = document.querySelector<HTMLElement>(".row-menu");
      if (e.key === "Escape") {
        if (nestedLayer() || (active && menu?.contains(active))) return;
        e.preventDefault();
        closeNow.current();
        return;
      }
      if (e.key !== "Tab" || nestedLayer()) return;
      const scopes: ParentNode[] = [];
      if (active && menu?.contains(active)) scopes.push(menu);
      else if (root.current) {
        scopes.push(root.current);
        if (menu) scopes.push(menu);
      }
      const list = scopes.flatMap(focusables);
      if (list.length === 0) {
        e.preventDefault();
        return;
      }
      const i = active ? list.indexOf(active) : -1;
      if (i === -1) {
        e.preventDefault();
        (e.shiftKey ? list[list.length - 1] : list[0]).focus();
      } else if (e.shiftKey && i === 0) {
        e.preventDefault();
        list[list.length - 1].focus();
      } else if (!e.shiftKey && i === list.length - 1) {
        e.preventDefault();
        list[0].focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, root, close]);
}
