import type { Account, AccountState } from "./api";
import { LOGIN_URL } from "./api";
import { AntaresMark } from "./brand/AntaresMark";
import { AntaresSky } from "./brand/AntaresSky";
import { LatestPosts } from "./blog/LatestPosts";
import { formatDay } from "./format";

/** What a screen shows. Pure data in, markup out: no fetching here. */
export type View =
  | { screen: "loading" }
  | { screen: "not-found" }
  | { screen: "login" }
  | { screen: "login-failed" }
  | { screen: "expired" }
  | { screen: "unreachable" }
  | { screen: "account"; account: Account };

interface Props {
  view: View;
  onRefresh: () => void;
  onSignOut: () => void;
  /** Why the last sign-out did not fully work; empty when it did. */
  signOutMessage?: string;
  /** True while a refresh is in flight; the current status stays visible. */
  refreshing?: boolean;
  /** True while the sign-out request is in flight. */
  signOutBusy?: boolean;
}

interface Copy {
  title: string;
  heading: string;
  message: string;
  next?: string;
  refresh?: boolean;
}

const LOGIN_ERROR = "We couldn’t verify your Google sign-in. Try again.";

const COPY: Record<AccountState, Copy> = {
  PENDING: {
    title: "Waiting for approval",
    heading: "Waiting for approval",
    message: "Ask an administrator to approve your account.",
    refresh: true,
  },
  REJECTED: {
    title: "Access not approved",
    heading: "Your access request was not approved",
    message: "An administrator reviewed your account and did not approve it. Chat is not available.",
    next: "If you think this is a mistake, contact the person who runs this service. You can sign out and use a different Google account.",
  },
  SUSPENDED: {
    title: "Access disabled",
    heading: "Your access is disabled",
    message: "An administrator has suspended this account. Chat is not available and no conversations are shown.",
    next: "Contact the person who runs this service to ask for access to be restored.",
  },
  SETTING_UP: {
    title: "Setting up",
    heading: "Your account is approved — your workspace is being prepared",
    message: "Chat will open as soon as your private workspace is ready. Until then it is not available.",
    next: "This usually does not need anything from you. Refresh in a few minutes; if it stays like this, contact the person who runs this service.",
    refresh: true,
  },
  ERROR: {
    title: "Something went wrong",
    heading: "Something went wrong",
    message: "Your account is approved, but its workspace is not working, so chat is not available.",
    next: "This needs an administrator. Contact the person who runs this service.",
  },
  // The app shows the chat itself for an active account (Chat.tsx); this is only
  // the fallback if a Screen is ever asked to render one.
  ACTIVE: {
    title: "Signed in",
    heading: "You are signed in",
    message: "Your workspace is ready.",
    refresh: true,
  },
};

function copyFor(view: View): Copy {
  switch (view.screen) {
    case "loading":
      return { title: "Loading", heading: "Loading…", message: "" };
    case "not-found":
      return {
        title: "Page not found",
        heading: "No such page",
        message: "That address does not match anything in Antares.",
        next: "Go back, or open Antares from the address above.",
      };
    case "login":
      return { title: "Sign in", heading: "Sign in to Antares", message: "" };
    case "login-failed":
      return { title: "Sign-in did not complete", heading: "Sign-in did not complete", message: "" };
    case "expired":
      return { title: "Session expired", heading: "Sign in to Antares", message: "" };
    case "unreachable":
      return {
        title: "Something went wrong",
        heading: "Could not reach Antares",
        message: "The service did not answer, so your account status is unknown. Nothing is shown as available.",
        next: "Check your connection and try again. If it keeps happening, contact the person who runs this service.",
        refresh: true,
      };
    case "account":
      return COPY[view.account.state];
  }
}

function GoogleMark() {
  return (
    <span className="g" aria-hidden="true">
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.21 3.32v2.77h3.58c2.09-1.92 3.27-4.75 3.27-8.1Z" />
        <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.58-2.77c-.98.66-2.23 1.05-3.7 1.05-2.86 0-5.29-1.93-6.16-4.53h-3.7v2.84A11 11 0 0 0 12 23Z" />
        <path fill="#FBBC05" d="M5.84 14.09A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.09V7.07h-3.7A11 11 0 0 0 1 12c0 1.77.42 3.44 1.14 4.93Z" />
        <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.2 1.64l3.14-3.15A10.52 10.52 0 0 0 12 1a11 11 0 0 0-9.86 6.07l3.7 2.84C6.71 7.31 9.14 5.38 12 5.38Z" />
      </svg>
    </span>
  );
}

export function Screen({ view, onRefresh, onSignOut, signOutMessage = "", refreshing = false, signOutBusy = false }: Props) {
  const c = copyFor(view);
  const account = view.screen === "account" ? view.account : null;
  const loginLike = view.screen === "login" || view.screen === "login-failed" || view.screen === "expired";
  // The public blog is open to everyone, so every screen a person can land on while not (yet) approved offers it: the sign-in page and the
  // waiting, refused and suspended screens. Not the screens that mean "the service is broken": there is nothing to read from them.
  const blog = loginLike || (account !== null && ["PENDING", "REJECTED", "SUSPENDED"].includes(account.state));
  const alert =
    view.screen === "expired"
      ? ["Session expired. Sign in again.", signOutMessage].filter(Boolean).join(" ")
      : signOutMessage;
  const identity = account
    ? `Signed in as ${account.displayName ? `${account.displayName} · ` : ""}${account.email}${account.requestedAt ? ` · Requested ${formatDay(account.requestedAt)}` : ""}`
    : "";
  const loading = view.screen === "loading";
  return (
    <div className="entry">
      <header className="site-head">
        <span className="brand">
          <span className="brandmark">
            <AntaresMark />
          </span>
          Antares
        </span>
        {blog && (
          <a className="blog-link" href="/b">
            <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M2.5 4.5h6a3.5 3.5 0 0 1 3.5 3.5v12a2.5 2.5 0 0 0-2.5-2.5h-7zM21.5 4.5h-6A3.5 3.5 0 0 0 12 8v12a2.5 2.5 0 0 1 2.5-2.5h7z" />
            </svg>
            Read the blog
          </a>
        )}
      </header>
      <main className="entry-main" aria-busy={loading || undefined}>
        <div className={["welcome", account?.state === "PENDING" ? "waiting" : "", view.screen === "login-failed" ? "failed" : ""].filter(Boolean).join(" ")}>
          {!loading && <AntaresSky className="sky" />}
          <h1>{c.heading}</h1>
          {!loading && view.screen === "login-failed" && (
            <p className="entry-alert" role="alert">
              {LOGIN_ERROR}
            </p>
          )}
          {loading ? null : loginLike ? (
            view.screen === "login-failed" ? null : (
              <p className="intro">
                Private AI chat. <span>New accounts need approval.</span>
              </p>
            )
          ) : (
            <p className="intro">{c.message}</p>
          )}
          {!loading && !loginLike && c.next && <p className="identity">{c.next}</p>}
          {loginLike && (
            <>
              <a className="signin-action" href={LOGIN_URL}>
                <GoogleMark />
                Sign in with Google
              </a>
              <p className="privacy">Google shares your name, email and photo.</p>
            </>
          )}
          {!loading && !loginLike && (c.refresh || account || view.screen === "not-found") && (
            <div className="wait-actions">
              {view.screen === "not-found" && (
                <a className="signin-action" href="/">
                  Go to Antares
                </a>
              )}
              {c.refresh && (
                <button type="button" className="signin-action" data-icon="regenerate" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing || undefined}>
                  {refreshing ? "Refreshing…" : "Refresh"}
                </button>
              )}
              {account && (
                <button type="button" className="blog-link" onClick={onSignOut} disabled={signOutBusy} aria-busy={signOutBusy || undefined}>
                  {signOutBusy ? "Signing out…" : "Sign out"}
                </button>
              )}
            </div>
          )}
          {!loading && account && <p className="identity">{identity}</p>}
          {alert && (
            <p className="entry-alert" role="alert">
              {alert}
            </p>
          )}
        </div>
        {blog && <LatestPosts />}
      </main>
    </div>
  );
}

export function documentTitle(view: View): string {
  return `${copyFor(view).title} · Antares`;
}
