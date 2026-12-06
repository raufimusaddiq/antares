# Antares design

`antares.figcraft` is the design source of truth. Open it in FigCraft (File > Open).

It started as a one-time capture of the web UI (`web/src`). From here, changes start in the design file and are then
built in code. Nothing regenerates the file from code.

Pages: Design system (colour and number variables with Light/Dark modes, text and effect styles, components),
Chat, Dialogs, Settings, Admin, Account states, Phone, Tablet, Phone landscape, and **Editorial Redesign (v2)**. Frames are bound to the `Antares`
variable collection; dark frames switch the collection's mode. Clickable flows between frames are prototype
interactions (use Present).

## Editorial Redesign (v2 — Concept 1: Refined Editorial / Tactile Minimal)

Page **Editorial Redesign (v2)** defines the active visual system across Chat, Phone, Settings, Blog, and Admin, backed by updated Light and Dark values in the `Antares` variable collection:

- **Palette & elevation:** Warm paper canvas (`#f6f3ec` light / `#131210` dark), soft linen sidebar (`#ede8dc` / `#1a1916`), pure elevated cards (`#ffffff` / `#21201c`), deep charcoal ink (`#141311` / `#f4f1ea`), warm secondary ink (`#595348` / `#b3aba0`), crisp `1px` hairlines (`#d8d1c1` / `#35322c`), refined cobalt action (`#2546f0` / `#7b93ff`), rose Visualize highlight (`#f472b6`), and semantic pastel fills (`--peri`, `--mint`, `--blush`). Heavy `3px` borders and `6px` hard offset shadows are replaced by `1px` hairlines and soft tactile shadows; every text/background pair maintains WCAG AA (≥4.5:1) contrast in both themes.
- **Chat UX upgrades:** Collapsible decluttered sidebar rail (without noisy numbered tiles), slim `52px` conversation top bar (title, model pill, quick `Notes` trigger), centered New Chat empty state (greeting + 2-row composer + starter chips), modern 2-row composer card (auto-grow textarea above an inline toolbar with Attach, quick Visualize toggle, Steer/Queue, and cobalt Send), cleaner `760px` reading stream, and native OpenUI card/KPI/table framing.
- **Frames:** `Chat / Conversation + OpenUI (Light & Dark)`, `Chat / New Chat (Light & Dark)`, `Phone / Conversation + OpenUI`, `Phone / New Chat`, `Settings / General & Memory`, `Blog / My Posts & Public Post`, and `Admin / Users & Capabilities`.

## Blog (built; the frames are the reference)

Spec and plan: `specs/001-blog-cms-openui-publish/`. Two pages and one Admin frame:

- **Blog public** (signed out): index (populated, dark, empty, loading, error), post (text only, enriched, enriched dark,
  one block in plain-fallback state, not found), and Phone versions.
- **Blog CMS** (signed in): My posts (all five status chips, dark, empty, loading, error, row actions, delete confirm,
  Phone), Blog entry shown/hidden, Editor (empty, writing, dark, selection toolbar, saving, offline, conflict, image
  uploading/failed/inserted, post settings, Phone), and the publish flow: choose (with a Limits note: what a check reads, blocks, checks per 24 h, images), too long to check (the check
  disabled, the original still allowed), unavailable, checking, preview (dark,
  unverified source, refused block), failed, timed out, cancelled, disconnected, out of date, unusable reply, published,
  and Phone checking/preview/failed/published.
- **Blog share** (designed for spec `specs/002-share-blog-social/`, not built yet): the chat's shared picture beside the
  blog's story card (1080 × 1920, warm beige `#e9e4d4` background, mint strip, white card, pink mark and bullets, cobalt
  "POST" sticker and highlighter bar; same layout language as the chat picture, different colours), the Share menu on
  the post page (desktop: Copy link, WhatsApp, X, Facebook, LinkedIn, Telegram, Email, Story image; phones open the
  device's own sheet instead), the Story dialog (ready, preparing, saved with no share sheet, failed; Phone ready), the Share menu "Link copied" state, the
  Phone Share menu ("Share with your apps", Copy link, Story image), the editor's Share preview in Post settings, and
  the story card's edge cases (no cover, no headings, very long title, right-to-left title, emoji title; the design
  renderer has no emoji font, so emoji show as boxes here and are system emoji in the app). Prototype links: menu "Story
  image" to the dialog, Close back to the menu, Try again back to ready, Copy link to the copied state.
- **Blog discovery** (designed for spec `specs/003-blog-discovery/`, not built yet; every frame in light and dark, the dark
  ones sit 9000 below the light ones and are the same frames switched to the Dark variable mode): Sign in with the
  "Latest posts" strip (three clickable cards: title, author, date) and a cobalt "Read the blog" button (desktop and phone), Sign in with the
  strip absent (empty or failed), Waiting for approval with the strip, "Read the blog" and a quiet "Sign out" (desktop
  and phone; also the frame for suspended and revoked), all four on the faint dot grid; the public List signed in ("Back to Antares",
  search box, "Yours" label, "Show more"), List with a search typed (count and a "Clear" button), List with no results, List error (signed out),
  List "Show more" loading, Post signed in ("Back to Antares", "More posts" button) and Phone List and Post; Chat menu and rail
  (a round book-icon button beside the "Blog posts" pill, and a "Read the blog" row in the account menu), the same for a user
  without writing (a full "Read the blog" pill in the rail, no "Blog posts"), and the Phone account menu for both
  kinds of user. All entries are buttons or rows, not text links: the secondary pill (white, ink border, hard shadow)
  for "More posts" and "Show more" (and "Back to Antares"), the cobalt filled pill for "Read the blog" on sign-in and status screens, the quiet pill for "Sign out" and "Clear".
- **Admin / Suspended user (posts hidden)** on the Admin page: states that posts are hidden and no content is shown.

Flows are wired as prototype interactions: index to post and back, sign in to My posts, My posts to Editor, row actions
to delete confirm, Editor to Settings and Publish, Publish choose to checking (and on a timer to preview), preview to
published, every failure to retry / publish original / back to editing, published to the post and My posts, and the
Phone equivalents.

How the blog joins the existing flow: a "Blog posts" button directly under "New chat" in the rail of every desktop
chat, settings and admin-account frame opens My posts (search and list sit below it); the Account menu on Chat ("Account menu" and "Account menu (admin)") has a new
"Blog posts" row that opens My posts; the rail's "Chats" item on every My posts frame goes back to Conversation; the
public "Sign in with Google" button opens the existing Login frame; Published "View post" opens the public post.

Sources: Antares never verifies a source. The assistant names sources, the server stores every one as `verified: false`
(the database enforces it), and the product never shows a "verified" state. So the frames show: an `unverified` chip on
every source, a "2 unverified sources" chip on every block that lists sources, the line "Antares has not checked these
sources. To accept this block, confirm you have checked them yourself." with the tick "I have checked these sources
myself" (Accept stays gated on it), and on the public post "Sources named by the assistant, not independently checked:"
in front of each block's source chips. Earlier versions of these frames showed green VERIFIED pills; they are gone.
The public post's closing "Sources" card (a list of every source) is not built in code yet.

Behaviour the frames cannot show (built, and tested):
- The post row's "⋯" is a menu button: Enter, Space or ArrowDown opens it onto the first item, ArrowUp onto the last; the arrows,
  Home and End move (wrapping); Escape closes it and returns to the button; Tab leaves it; a press outside closes it.
- Choosing an item leaves focus on that button (a dialog the action opens returns to it). The list is not replaced by "Loading…"
  when it reloads, so Duplicate and Unpublish do not lose the keyboard user's place. After a Delete, focus goes to the row that took
  the deleted one's place, or to New post when there are none.
- Publish is a modal dialog over the editor (focus in, Tab kept inside, Escape or Cancel back to editing, the editor behind it inert);
  each later full-screen step takes focus to its heading, and closing Publish returns focus to the editor's Publish button.

Publish / preview as built: Review before publishing has the frames' three parts (your original, the enriched preview with Accept and
Reject on each block, the assistant's notes with "Sources for the selected block"). One state the frames do not draw: once the author has
decided a block, "Accept all and publish" becomes "Publish with N blocks" (publishing what was accepted); "Accept all and publish" waits
for the "I have checked these sources myself" tick on every block, since the server refuses an unticked acceptance. The steps after the
dialog (checking, preview, failure) are the page itself, below a "Back to editing" bar, with the editor hidden while they show.
(They used to be a fixed full-screen layer; on phones that made the browser widen its layout to 832px.)

My posts as built differs from its frames in one way, on purpose: phone rows also show an Open button (the title is plain text, so
opening a post is one control and not two tab stops). The rail is the chat's: the brand, one "New post" (there is no second
one in the page), Chats, Read the blog, Blog posts as the page you are on, and the account line whose Menu holds Settings
and Sign out. The "Publish / published" editor shows "Update" and a link to the live post; no frame draws that state yet.

## Admin control (designed for spec `specs/004-admin-full-control/`, not built yet)

Page **Admin control**. Light frames; dark versions of the main ones sit 10000 below (same frames switched to the Dark
variable mode); the minor state frames reuse the same components and are not duplicated in dark.

- **Admin / Posts**: list (title, author, date, state chip: Visible mint, Hidden · account periwinkle, Taken down salmon),
  state filters, search; no match, loading, error with Retry, empty; "restored, author had unpublished it" status note.
- **Admin / Post** (published content only): visible, hidden by the author's account, taken down (reason card, cobalt
  Restore); **Take down** form (required reason, 500 counter, "copies already saved elsewhere cannot be removed"; also
  reason missing), **Restore** confirm, the "already taken down" conflict alert.
- **Admin / Models**: five purpose pickers (Chat, Summaries and titles, Blog assistant, Images, Videos) with the
  "not offered any more" warning, Save defaults, a models table with on/off switches, usage per model (never per person);
  switch-off refused (names the purpose); model list unreadable.
- **Author**: My posts with a Taken down row and its reason; the editor with a notice and Publish disabled; the one-time
  banner after a takedown (the existing update-notice strip) on desktop and phone.
- **Phone**: Admin Posts, Admin Models, Take down form, banner; dark Posts and Models.
- New components: none. Switch (46 x 26, mint on / rail off, ink knob) and the state chips are drawn here for the first time;
  both are built from existing variables.

## T-6 admin polish (built)

- Admin / Users: the approval and tenant chips carry the same three tones as Posts (mint Approved/Ready, periwinkle
  Pending/Configuring/Not provisioned, salmon Failed/Rejected/Suspended), in both the light and the dark Users frames. A
  Pending row carries a small Approve button under its chip (both frames).
- Admin / Audit: the page's h1 and the Export button share one header row, above the feed and its search box (partial action, or actor/target name or email; a Search button, and Clear once a search is active).
- Admin / Capabilities: opens with an h1 "Capabilities"; "Assistant tools" and "Assistant capabilities" are h2 (16 px bold).
  The three assistant tools use the shared Switch (46x26, mint on, rail off, ink knob), the same as Models.

## Writing rules (designed for spec `specs/005-antislop-writing/`, not built yet)

Page **Writing rules**. Light frames; dark copies of the Capabilities (on, not applied), Check result and phone frames sit to the right (Dark mode).
- **Admin / Capabilities** (desktop and phone): the "Writing rules" card with switch, "writing-rules v1" chip, description, MIT credit, last-24-hours counts (chat and post-check runs only); variants off, rules not applied (alert), save failed.
- **Check result / style notes**: "Notes from the assistant" with Style notes (pink chip, position, "Dismiss this note"); none; one dismissed. Phone: two notes.
- New components: none.

## AI editor (designed for spec `specs/006-ai-editor-blog/`, not built yet)

Page **AI editor**. Light frames; dark copies of the main ones sit 3,600 to the right (Dark mode).
- **Editor / toolbar states**: buttons on, off, mixed (rail fill, outline, bar under the label) and focused.
- **Editor / panel, checking** and **suggestions**: the "Check with the editor" button and a 400 px panel with progress steps (reading, looking things up with a count, writing suggestions), elapsed time, last sign of life and Cancel; suggestion cards (edit, written by the assistant, accepted with Undo, no longer applicable).
- **Panel / stopped and empty states**: stalled, timed out, limit reached (with when to try again), nothing to suggest, too little to edit.
- **Publish / checking (steps)** and **Publish / review with suggestions**: the existing screens with the same steps (no fake progress bar) and a Suggestions card plus a skipped-block notice.
- **Phone / Editor panel**: bottom sheets with progress and with suggestions at 390.
- **Phone / Editor, keyboard open** (approved for phones only): while the text has focus the toolbar is one scrolling row of 44 px buttons docked above the on-screen keyboard and follows it (visual viewport); otherwise the wrapped toolbar at the top.
- New components: step list, suggestion card, mixed toggle state, panel, docked toolbar strip.

Blog: where the frames and the code still differ (kept honest; each is a gap to close in the design or the code):
- The preview frames draw two blocks and only Reject on the first one is wired as a prototype interaction; the code handles any
  number of blocks, each with Accept and Reject.
- The public post's closing "Sources" card (a list of every source) is in the frames and not built.
- Publish / published and the failure steps (failed, timed out, cancelled, disconnected, out of date, unusable reply) keep their own
  plain headers in code below a "Back to editing" bar; the frames draw them inside the editor's top bar (My posts, Saved, Settings,
  Publish).
- The Editor frames have a top bar and no rail, as built. The phone Menu has a "Blog posts" row in code; the Phone, Tablet and
  Landscape frames do not show it yet.
- Sort, hover and expand interactions in blocks are static states in the frames; the reader opens accordions and switches tabs (tested),
  and sorting and hover are not yet proven (T059).
- The AI-added marker sits above a block in code, and the frames put it beside the block's title. Kept above, by decision (T062):
  a block need not have a title, and every AI-added block must carry the marker, so it belongs to the block and not to what is
  inside it. The frames' inline placement is the drawn variant for blocks that have a title.
- The Admin frame is a single card, not a full Admin screen.

## Chats on a phone, title room on a wide screen (T-8)

- **Phone / Chats**: the rail is one row (New chat, Search, Chats) and the conversation list opens as a drawer under it:
  the full list, one row per conversation, the number badge and the actions button as on a wide screen, the page's own
  scrollbar hidden (it still scrolls by touch). Each row's actions button (⋯, 44px tall) is always drawn at the row's
  end beside the title, never hover-only (T-17). The address is not in the phone header; it lives in the Menu.
- **Phone / New chat (starters)**: the new-chat card lists the reader's saved templates as starter buttons (none drawn
  when the account has saved none, because there is nothing to draw).
- Wide-screen rows: the number badge is smaller and a row's actions button now sits over the row's end, shown on hover
  or keyboard focus, so the title gets the whole row until then; while it shows, the title stops (ellipsis) before it, never under it (T-17). The full text is also the row's tooltip. The wide-screen frames draw no hover state, so they show no button and no overlap.
- **Refused first send**: a first message the server definitely refuses (a 4xx) removes the chat row it created and
  puts the text back in the box. A network failure, timeout or 5xx keeps the row and offers "Send again" with the same
  key (the server may have started a run). Images need an existing chat (they cannot be attached on the empty new-chat
  screen), so a refused first send never carries any.

## Addresses and titles (built, and tested)

A chat has its own address (`/chat/<id>`), so it can be bookmarked, reloaded into, opened in a new tab and reached with
Back/Forward; a new chat is `/`. Each conversation row is a real link (middle-click or ctrl-click opens a new tab) and
looks exactly as drawn. Settings is a place in the address too (`?settings=<section>`), so a section can be linked, and
closing it returns to the chat's address. The tab names the view: `<chat title> · Antares`, `New chat · Antares`, and one
title per blog and admin screen. No frame changes: the look is the same.

Known gaps: only states the mock backend could show were captured (no live Hermes). Text is placed per rendered line, so
it does not reflow when edited. Not yet drawn: most Notifications and Jobs states, Memory and Skills states, model
picker states, delete-failed and pinned rows, dictation consent, the recorder, share-link variants, the keyboard-open
phone layout, and keyboard shortcuts.
