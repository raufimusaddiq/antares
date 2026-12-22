import { Children, cloneElement, isValidElement, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { AntaresMark } from "../brand/AntaresMark";
import { SettingsDialog, type SettingsTab } from "../SettingsDialog";
import { useDrawerFocus, restoreDialogFocus, isVisible } from "../focus";

/**
 * My posts in the chat's shell: the rail beside the page, the brand and the one primary action, the ways elsewhere, and
 * the account line whose Menu holds Settings and Sign out. On a phone the rail is the slide-over drawer the pane's
 * "Open sidebar" button opens (styles.css hides the rail until data-drawer="open"), as in Chat. The editor
 * collapses this rail: its own bar keeps "My posts" as the way back.
 */
const withNotice = (children: ReactNode, notice: ReactNode): ReactNode =>
  !notice
    ? children
    : Children.map(children, (child) =>
        isValidElement<{ children?: ReactNode }>(child)
          ? cloneElement(child as ReactElement<{ children?: ReactNode }>, undefined, (
              <>
                {notice}
                {child.props.children}
              </>
            ))
          : child,
      );

export function BlogShell({
  email,
  onNewPost,
  onChats,
  onReadBlog,
  onSignOut,
  signOutBusy = false,
  signOutError = "",
  children,
}: {
  email: string;
  onNewPost: () => void;
  onChats: () => void;
  onReadBlog: () => void;
  onSignOut: (everywhere?: unknown) => void;
  signOutBusy?: boolean;
  signOutError?: string;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [settings, setSettings] = useState<SettingsTab | null>(null);
  const settingsReturnRef = useRef<HTMLElement | null>(null);
  const settingsWasOpen = useRef(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const appRef = useRef<HTMLDivElement>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const drawerReturnRef = useRef(false);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const signOutAlertRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!signOutError || !menuOpen || settings) return;
    signOutAlertRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [signOutError, menuOpen, settings]);
  const closeDrawer = useCallback((refocus = false) => {
    drawerReturnRef.current = refocus;
    setDrawerOpen(false);
  }, []);
  useDrawerFocus({ open: drawerOpen, root: appRef, close: drawerCloseRef, onClose: () => closeDrawer(true) });
  useEffect(() => {
    const app = appRef.current;
    if (!app) return;
    for (const el of Array.from(app.children)) {
      if (el.matches(".bar, .side, .drawer-scrim")) continue;
      if (drawerOpen) el.setAttribute("inert", "");
      else el.removeAttribute("inert");
    }
  }, [drawerOpen]);
  useEffect(() => {
    if (drawerOpen || !drawerReturnRef.current) return;
    drawerReturnRef.current = false;
    const opener = drawerTriggerRef.current;
    if (opener && isVisible(opener)) opener.focus();
  }, [drawerOpen]);
  useEffect(() => {
    if (settings !== null) {
      settingsWasOpen.current = true;
      return;
    }
    if (!settingsWasOpen.current) return;
    settingsWasOpen.current = false;
    const target = settingsReturnRef.current;
    settingsReturnRef.current = null;
    restoreDialogFocus(target, appRef.current);
  }, [settings]);
  const openSettings = (tab: SettingsTab) => {
    settingsReturnRef.current = menuToggleRef.current;
    setSettings(tab);
  };
  const closeSettings = () => setSettings(null);
  useEffect(() => {
    if (!menuOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".bar")) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menuOpen]);
  return (
    <>
      <div ref={appRef} className="chat-app" data-drawer={drawerOpen ? "open" : undefined}>
        <div className="drawer-scrim" aria-hidden="true" onClick={() => closeDrawer(true)} />
        <header
          className="bar"
          onKeyDown={(e) => {
            if (e.key === "Escape" && menuOpen) {
              e.preventDefault();
              e.stopPropagation();
              setMenuOpen(false);
              menuToggleRef.current?.focus();
            }
          }}
        >
          <strong className="brand">
            <AntaresMark size={20} />
            <span className="brand-name">Antares</span>
            <button
              ref={drawerCloseRef}
              type="button"
              className="quiet mobile-drawer-close"
              aria-label="Close sidebar"
              title="Close sidebar"
              aria-expanded={drawerOpen}
              aria-controls="blog-rail"
              onClick={() => closeDrawer(true)}
            >
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6l-12 12" />
              </svg>
            </button>
          </strong>
          <div className="account">
            <span className="who-am-i">{email}</span>
            <button
              ref={menuToggleRef}
              type="button"
              className="quiet bar-toggle"
              data-icon="chevron"
              aria-expanded={menuOpen}
              aria-controls="blog-bar-actions"
              onClick={() => setMenuOpen((o) => !o)}
            >
              Menu
            </button>
            <div id="blog-bar-actions" className={menuOpen ? "bar-actions open" : "bar-actions"}>
              <button
                type="button"
                className="quiet"
                data-icon="settings"
                onClick={() => {
                  setMenuOpen(false);
                  openSettings("general");
                }}
              >
                Settings
              </button>
              <button type="button" className="quiet" data-icon="logout" onClick={() => onSignOut()} disabled={signOutBusy} aria-busy={signOutBusy || undefined}>
                {signOutBusy ? "Signing out…" : "Sign out"}
              </button>
              {signOutError && !settings && menuOpen && <p ref={signOutAlertRef} className="notice" role="alert">{signOutError}</p>}
            </div>
          </div>
        </header>
        <nav id="blog-rail" className="side" aria-label="Antares">
          {signOutError && !settings && !menuOpen && drawerOpen && <p className="notice" role="alert">{signOutError}</p>}
          <button
            type="button"
            data-icon="plus"
            data-new-post
            onClick={() => {
              closeDrawer(false);
              onNewPost();
            }}
          >
            New post
          </button>
          <button
            type="button"
            className="quiet rail-blog"
            data-icon="arrow-left"
            onClick={() => {
              closeDrawer(false);
              onChats();
            }}
          >
            Chats
          </button>
          <span className="rail-item" aria-current="page">
            Blog posts
          </span>
          <button
            type="button"
            className="quiet rail-blog"
            data-icon="book"
            onClick={() => {
              closeDrawer(false);
              onReadBlog();
            }}
          >
            Read the blog
          </button>
        </nav>
        <div className="chat-topbar blog-topbar">
          <div className="chat-topbar-left">
            <button
              ref={drawerTriggerRef}
              type="button"
              className="quiet mobile-drawer-open"
              aria-label="Open sidebar"
              title="Open sidebar"
              aria-expanded={drawerOpen}
              aria-controls="blog-rail"
              onClick={() => setDrawerOpen(true)}
            >
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <h1 className="chat-topbar-title">My posts</h1>
          </div>
          <div className="chat-topbar-actions">
            <button type="button" className="quiet mobile-new-chat" aria-label="New post" title="New post" onClick={onNewPost}>
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>
        </div>
        {withNotice(children, signOutError && !settings && !menuOpen && !drawerOpen ? <p className="notice" role="alert">{signOutError}</p> : null)}
      </div>
      {settings && (
        <SettingsDialog
          tab={settings}
          jobs={false}
          onClose={closeSettings}
          onSignOutEverywhere={() => onSignOut(true)}
          signOutBusy={signOutBusy}
          signOutError={signOutError}
        />
      )}
    </>
  );
}
