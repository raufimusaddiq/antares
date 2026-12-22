import { useCallback, useEffect, useRef, useState } from "react";
import { loadSession, signOut, type Session, type SignOutResult } from "./api";
import { AdminScreens, AdminShell, Forbidden } from "./Admin";
import { Chat } from "./Chat";
import { BlogApp, isBlogPath, parseBlogPath } from "./blog/BlogApp";
import { getCapabilities } from "./blog/blogApi";
import { TakedownNotices } from "./blog/TakedownNotice";
import type { Capabilities } from "./blog/types";
import { revokeThisDevice, chatIdFromPath } from "./push";
import { isAdminPath, parseAdminPath } from "./route";
import { Screen, documentTitle, type View } from "./Screen";

const SCREEN_PATH = {
  PENDING: "/pending",
  REJECTED: "/rejected",
  SUSPENDED: "/suspended",
  SETTING_UP: "/setup",
  ERROR: "/error",
  ACTIVE: "/",
} as const;

/** Addresses the app itself owns: the chat root and its /chat/<id>, the signed-out and account-state
 *  screens, the admin and signed-in blog areas. Anything else is a dead address, shown as such instead of
 *  silently landing on the newest chat. /s/<token> and /b… never reach here (main.tsx owns them). */
export function isKnownPath(p: string): boolean {
  const path = p.replace(/\/+$/, "") || "/";
  if (path === "/") return true;
  if (chatIdFromPath(path)) return true;
  if (isAdminPath(path) || isBlogPath(path)) return true;
  return ["/login", "/pending", "/rejected", "/suspended", "/setup", "/error"].includes(path);
}

// The server redirects a failed Google sign-in to /error?code=login_failed.
const loginFailed = () => window.location.pathname === "/error" && new URLSearchParams(window.location.search).get("code") === "login_failed";

function viewOf(s: Session, knownPath = true): View {
  if (!knownPath && s.kind !== "loading") return { screen: "not-found" };
  switch (s.kind) {
    case "loading":
      return { screen: "loading" };
    case "anonymous":
      return s.loginFailed ? { screen: "login-failed" } : { screen: "login" };
    case "account":
      return { screen: "account", account: s.account };
    case "unreachable":
      return { screen: "unreachable" };
  }
}

// A notification link opened while signed out: remember the chat across the Google round trip
// (same tab, so sessionStorage survives). Only a well-formed id is kept; the server still
// checks ownership when the chat is opened.
const LINK_KEY = "antares.deeplink";
const rememberLink = (id: string) => {
  try {
    sessionStorage.setItem(LINK_KEY, id);
  } catch {
    // storage unavailable: the link degrades to the normal landing page
  }
};
const takeLink = (): string | null => {
  try {
    const v = sessionStorage.getItem(LINK_KEY);
    sessionStorage.removeItem(LINK_KEY);
    return v && chatIdFromPath("/chat/" + v) ? v : null;
  } catch {
    return null;
  }
};

/** What a sign-out tells the reader. Empty when it simply worked. */
export function signOutWords(r: SignOutResult, everywhere: boolean): string {
  if (r === "ok") return "";
  if (r === "expired") return "This device's session had already ended, so your other devices may still be signed in. Sign in again, then use Sign out everywhere.";
  return everywhere ? "Could not sign out everywhere: your other devices may still be signed in. Try again." : "Could not sign out. Try again.";
}

export function App() {
  const [session, setSession] = useState<Session>({ kind: "loading" });
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [signOutMessage, setSignOutMessage] = useState("");
  const [expired, setExpired] = useState(false);
  const wasActive = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshCtl = useRef<AbortController | null>(null);
  const signOutPending = useRef(false);
  const [failed] = useState(loginFailed);
  const [path, setPath] = useState(() => window.location.pathname);
  // The chat a notification pointed at: from the address, or remembered across sign-in.
  // undefined = not resolved yet: Chat mounts only once it is, so it opens with the link.
  const [deepLink, setDeepLink] = useState<string | null | undefined>(() => chatIdFromPath(window.location.pathname) ?? undefined);
  const active = session.kind === "account" && session.account.state === "ACTIVE";
  // "Blog posts" is offered only when the server says writing is available; until it answers, it is not shown.
  const [blogCaps, setBlogCaps] = useState<Capabilities | null>(null);
  const blogWriting = blogCaps?.writing === true;
  useEffect(() => {
    if (!active) return setBlogCaps(null);
    const ctl = new AbortController();
    void getCapabilities(ctl.signal).then((r) => !ctl.signal.aborted && setBlogCaps(r.ok ? r.value : { writing: false, check: false, webSearch: false }));
    return () => ctl.abort();
  }, [active]);
  useEffect(() => {
    if (active && deepLink === undefined) setDeepLink(takeLink()); // reads and clears the sign-in round trip's key
  }, [active, deepLink]);
  useEffect(() => {
    // Chat opens the link once, on mount; a later mount follows the address, not the link it opened at first.
    if (deepLink) setDeepLink(null);
  }, [deepLink]);

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((to: string) => {
    window.history.pushState(null, "", to);
    setPath(to);
  }, []);

  const refresh = useCallback(() => {
    refreshCtl.current?.abort();
    const ctl = new AbortController();
    refreshCtl.current = ctl;
    return loadSession(failed, ctl.signal).then((s) => {
      if (ctl.signal.aborted) return false;
      if (s.kind === "anonymous" && wasActive.current) setExpired(true);
      else if (s.kind === "account" && s.account.state === "ACTIVE") {
        wasActive.current = true;
        setExpired(false);
      } else if (s.kind !== "anonymous") {
        wasActive.current = false;
        setExpired(false);
      }
      setSession(s);
      return true;
    });
  }, [failed]);

  useEffect(() => {
    void refresh();
    return () => refreshCtl.current?.abort();
  }, [refresh]);

  useEffect(() => {
    if (session.kind === "account") setSignOutMessage("");
  }, [session]);

  const known = isKnownPath(path);
  const view = viewOf(session, known);
  const shown: View = session.kind === "anonymous" && expired ? { screen: "expired" } : view;

  // Only a literal true signs out everywhere: screens that hand this straight to onClick pass a click event, which
  // must mean a plain sign-out.
  const onSignOut = (everywhere?: unknown) => {
    if (signOutPending.current) return;
    // This device stops getting the account's alerts before the session ends (best effort).
    const all = everywhere === true;
    signOutPending.current = true;
    setSignOutBusy(true);
    setSignOutMessage("");
    void revokeThisDevice().then(() => signOut(all)).then((r) => {
      signOutPending.current = false;
      setSignOutBusy(false);
      setSignOutMessage(signOutWords(r, all));
      if (r !== "failed") {
        if (r === "expired") setExpired(true);
        else {
          setExpired(false);
          wasActive.current = false;
        }
        setSession({ kind: "anonymous", loginFailed: false });
      }
    });
  };

  // Keep the address bar on the screen that is showing, so a reload lands on it.
  useEffect(() => {
    // An active account may be on an admin screen: keep that address instead of resetting it to "/".
    if (!isKnownPath(window.location.pathname)) return; // a dead address stays as typed: Screen says so, and again on reload
    const link = chatIdFromPath(window.location.pathname);
    if (link && session.kind === "anonymous") rememberLink(link);
    if (session.kind === "account") {
      if (session.account.state === "ACTIVE" && link) return; // Chat opens it, then rewrites the address
      if (session.account.state === "ACTIVE" && (isAdminPath(window.location.pathname) || isBlogPath(window.location.pathname))) return;
      // A Settings link at the root (?settings=memory) belongs to Chat: keep the query, or Chat's redirect to the newest chat drops it.
      if (session.account.state === "ACTIVE" && window.location.pathname === "/" && new URLSearchParams(window.location.search).has("settings")) return;
      window.history.replaceState(null, "", SCREEN_PATH[session.account.state]);
      setPath(SCREEN_PATH[session.account.state]);
    }
    else if (session.kind === "anonymous" && !session.loginFailed) window.history.replaceState(null, "", "/login");
  }, [session]);

  useEffect(() => {
    // An active account's screens (chat, blog, admin) name their own tab; only the account states are named here.
    if (view.screen !== "account" || session.kind !== "account" || session.account.state !== "ACTIVE") document.title = documentTitle(shown);
  }, [shown, session]);

  const loadingScreen = (
    <Screen view={{ screen: "loading" }} refreshing={refreshing} signOutBusy={signOutBusy} signOutMessage={signOutMessage} onRefresh={() => {}} onSignOut={onSignOut} />
  );
  if (active && deepLink === undefined) return loadingScreen;
  if (view.screen === "loading") return loadingScreen;
  if (session.kind === "account" && session.account.state === "ACTIVE" && known) {
    if (isAdminPath(path)) {
      const route = parseAdminPath(path);
      return (
        <AdminShell email={session.account.email} route={route} onNavigate={navigate} onSignOut={onSignOut} signOutBusy={signOutBusy} signOutError={signOutMessage}>
          {/* canAdmin only spares a non-admin a round of failing calls; the server guards each one. */}
          {session.account.canAdmin ? <AdminScreens route={route} onNavigate={navigate} /> : <Forbidden />}
        </AdminShell>
      );
    }
    const notices = blogWriting ? <TakedownNotices onOpen={isBlogPath(path) ? undefined : () => navigate("/blog")} /> : null;
    if (isBlogPath(path)) return <>{notices}<BlogApp caps={blogCaps} email={session.account.email} name={session.account.displayName} route={parseBlogPath(path)} onNavigate={navigate} onChats={() => navigate("/")} onReadBlog={() => window.location.assign("/b")} onSignOut={onSignOut} signOutBusy={signOutBusy} signOutError={signOutMessage} /></>;
    return <>{notices}<Chat initialChatId={chatIdFromPath(path) ?? deepLink ?? null} email={session.account.email} canAdmin={session.account.canAdmin} onAdmin={() => navigate("/admin/users")} onBlog={blogWriting ? () => navigate("/blog") : undefined} onReadBlog={() => window.location.assign("/b")} onSignOut={onSignOut} signOutBusy={signOutBusy} signOutError={signOutMessage} /></>;
  }
  return (
    <Screen
      view={shown}
      refreshing={refreshing}
      signOutBusy={signOutBusy}
      signOutMessage={signOutMessage}
      onRefresh={() => {
        if (refreshing) return;
        setRefreshing(true);
        void refresh().then((done) => {
          if (done) setRefreshing(false);
        });
      }}
      onSignOut={onSignOut}
    />
  );
}
