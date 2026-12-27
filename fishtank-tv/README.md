# fishtank-tv — developer notes

The Android project behind both apps. For what the apps do and how to install
them, see the [main README](../README.md).

One codebase, two product flavors:

| Flavor | App | Package | Home URL | Release asset |
|---|---|---|---|---|
| `fishtank` | Fishtank TV | `com.fishtank.tv` | `https://www.fishtank.live/` | `fishtank-tv.apk` |
| `mde` | MDE TV | `com.mde.tv` | `https://www.mde.tv/` | `mde-tv.apk` |

Per-flavor values (name, home URL, update asset name) live in
`app/build.gradle`. Everything else is shared, and site-specific behaviour is
chosen at runtime from the URL.

## Layout

```
app/src/main/java/com/fishtank/tv/
  MainActivity.kt   WebView shell, key handling, site CSS/cleanup
  FtvWebView.kt     WebView whose keyboard action key submits the field
  UpdateChecker.kt  self-update from GitHub releases
  ThumbCache.kt     480px copies of fishtank's episode thumbnails, and
                    ListCache: its episode list (/v1/videos) served from disk
  PhoneRemote.kt    web server for the phone remote page
app/src/main/assets/
  remote.html       the phone remote page (served by PhoneRemote)
  dpad.js           the injected D-pad script (cursor, scrubbing, player
                    control, Continue watching). An asset rather than a Kotlin
                    string: JVM string constants max out at 64KB.
app/src/{fishtank,mde}/res/   per-flavor icons and banners
```

## How it works

**WebView shell.** A fullscreen WebView loads the site's *desktop* layout,
using a desktop Chrome user agent that carries the WebView's real Chrome
version. The Firestick renders the web at 2x, so the page is laid out at
960x540 CSS pixels, just under both sites' `lg` breakpoints.

**Injection.** `injectPageScripts()` runs on `onPageCommitVisible` (first paint)
and again on `onPageFinished`. Both are idempotent. It adds:
- `siteCss(url)`: hides clutter and adjusts layout. Match on stable parts of
  class names, never on build hashes. mde uses CSS-module classes like
  `5R0ZAa_music`, so match `[class*="_music"]`.
- `siteCleanupJs(url)`: tweaks CSS can't express (text matching). Only hide or
  reorder here, never `remove()`. These nodes belong to React, and removing
  them crashed fishtank to "This page couldn't load".
- `assets/dpad.js`: the remote-driven cursor. `__FTV_*__` placeholders in it
  are filled in by `injectPageScripts()`.

**D-pad cursor (`dpad.js`).**
- Candidates: everything focusable within a screen of the viewport (in scroll
  rows only, horizontally), minus anything hidden or covered. A hit-test
  rules out modals' backgrounds and clipped panes.
- Movement: nearest in the pressed direction. Items in line with the cursor
  win ("beam" rule, as Android does), and left/right stays inside a scrolling
  row. Up/down to or from a very wide item (over 60% of the screen, like
  mde's Spotlight) is measured edge to edge, not centre to centre, or a
  narrow card off to the side would beat it.
- Speed (measured over devtools: `window.__ftvNavStats` has each press's ms,
  `window.__ftvLastScores()` the last press's best candidates). On mde's
  homepage a press went from ~26ms of work and ~90ms to the screen, to ~13ms
  and ~48ms:
  - Scrolling no longer throws the candidate list away, only scrolling more
    than half a screen since it was built (the list reaches a screen past each
    edge anyway). Nearly every DOWN scrolls, so most presses used to rebuild it.
  - Each candidate is measured once per press; the cursor's own box is its
    unzoomed `curRect`, not its live (zoomed, maybe mid-animation) rect.
  - A dead end only rebuilds to retry if the page changed since the list was
    built (`changeCount`), so holding LEFT at a row's start doesn't rebuild
    every repeat.
  - The lift moves with `transform` (no layout or shadow repaint unless the
    size changes).
- Consistency:
  - The cursor shows as soon as the page has something to land on (waiting
    up to ~2.4s for Continue watching); the first press used to only reveal it.
  - If the site redraws the selected item, the cursor moves onto its
    replacement (same link, else whatever covers where it was: `refind`),
    instead of jumping back to the start.
  - UP doesn't stop at the site's top bar while there's anything else above;
    it's reached from the top row (`inTopBar`).
  - BACK first closes an open pop-up (`__ftvDismiss`: dialogs, fishtank's
    profile drop-down and start menu), then leaves. Back to the homepage puts
    the cursor on the page left (`noteReturn`), and on mde, from a page reached
    by a client-side route, it's history.back (~0.5s, no reload).
  - Play/Pause does nothing away from a player (it used to open a stuck OSD).
- Memory: detached elements (the old list, a replaced `<video>`) are let go
  in the tick, sprite sheets are capped at 4, and the loader's timeupdate
  check and the Spotlight follow-interval only run while needed.
- mde's Spotlight: left/right on the slide press the carousel's next/previous
  button (`stepSpotlight`), so its 1-7 buttons are never focused. The cursor
  is moved to the visible slide's link whenever the carousel turns, by itself
  too (`syncSpotlight`, every 500ms), so Select opens what's on screen.
- Selection style: the item zooms (up to 10%, fitted so it stays on screen and
  inside clipping ancestors), and a separate fixed "lift" element draws the
  shadow and light edge.
- The player controls are styled after each site (built in `ensureSeekOverlay`):
  mde with its fonts, [SHOW] heading, outlined title, like/view/comment
  counts and its watched-bar as the scrub bar; fishtank as a cream panel
  with an orange tab (the collection), its framed orange buttons and round
  orange Pause. Buttons in three groups: Like / Dislike (mde, as the TV's
  account, `POST /videos/<id>/like|dislike`) left, playback centred with
  Pause in the middle of the screen, Subtitles right.
- Keys on a watch page:
  - Select: brings the controls up (on Pause) without pausing; then presses
    the highlighted button. Commits a scrub first. Play/Pause still toggles.
  - Left/right, FF/RW: scrub (`__ftvScrub`). The target moves and the
    overlay shows a preview tile, but the player is only seeked once, on
    Select or 1.5s after the last press. Back cancels.
  - Up/down: show the time bar
- Scrub previews: both players are Bunny Stream, whose seek previews are
  6x6 sprite sheets with one tile every 2s. mde exposes them as a
  `thumbnails` metadata text track on its `<video>`. fishtank's are public
  at `<cdn>/<video id>/seek/_N.jpg`.
- Players:
  - mde: a same-origin `<video>`.
  - fishtank: Bunny's cross-origin iframe, driven through player.js
    `postMessage` (subscribe with `addEventListener`, not `on`).
- Fullscreen pins the player in place and neutralises ancestors that would
  trap `position: fixed`. It never reparents: moving an iframe reloads it.

**Amazon WebView video overlay (important).** Amazon's WebView gives the first
large playing video in the app a hardware overlay. It allows one per app
(`AWV Unable to create overlay; MAX_OVERLAYS limit hit`), and on current Fire
OS the overlay never gets frames, so that video plays with sound but a
black/grey picture. `createOverlayHolder()` runs a second, hidden 8px WebView
that plays a 720p black clip, then pauses it. This holds the slot, so the
sites' videos are composited normally. The clip has to be a real resolution
(128x72 was ignored) and has to live outside the site's DOM (React discards
injected nodes). Left playing, the holder slowed every page load by about
3.5s, which is why it's paused. It's destroyed in `onStop` and recreated in
`onStart`, and the main WebView resumes only once the holder is playing
again.

Even paused, the holder's open decoder costs well over a CPU core
(`media.codec` at 166% on the Stick 4K 2nd gen with mde's homepage idle), so
it's only loaded where a video plays. `holderSync()` in `dpad.js` releases it
3s after a browsing page settles and loads it again on a player page (`playerPage()`:
mde episodes and Cable Box; on fishtank everything but `/episodes`), on every
route change, and when the cursor lands on mde's Spotlight (`withHolder()`
starts the clip only once the holder is back). `onPageStarted` arms it too
(`isPlayerUrl`). As before, it's released again once the page's own video is
really playing; that now covers fishtank's iframe player as well.

**Idle redraws.** Anything on a page that never stops animating makes the
WebView redraw the whole screen for each frame. Check with
`dumpsys gfxinfo <package> | grep "Total frames rendered"` twice, a few
seconds apart: an idle page should draw 0. On mde that was the animated
account-name effect (`name-fx/*.webp`) and the seasonal snow, both hidden in
`siteCss`; a focused card's animated preview is stopped after 20s for the
same reason.

**Resume, up next, screen.**
- mde resumes and auto-plays the next episode itself.
- fishtank does neither, so the app does it there: positions are saved per
  episode in the site's localStorage (`__ftv_pos_<id>`) and restored when
  the player first reports a time. The row an episode was opened from is
  remembered in sessionStorage (`__ftv_queue`, oldest first), and on the
  player's `ended` event the next one plays after a 10s countdown card that
  Back cancels.
- Continue watching: part-watched episodes (`__ftv_recent` in localStorage,
  newest first, 12 max, dropped when finished) are shown as a row at the top
  of mde's homepage and fishtank's Episodes page. The row is a clone of one
  of the site's own rows and cards, so it matches each site's style. It's
  fishtank only, and per-TV (the site keeps no progress on the account). mde
  has its own row from the account (below), so the app doesn't add one there.
- Up next in Continue watching: finishing an episode (last 30s, or `ended`)
  adds the next one with `next: true`, drawn with an "UP NEXT" strip instead
  of a progress bar. On mde the next episode comes from `GET /videos/next/<id>`
  (or `pscNext` for PSC), only if it's in the same series, and never for the
  series in `NO_NEXT_UP` (Stand-Up, FILMS, The Vault and other collections).
  On fishtank it's the next episode in its season (`ftOrderSeasons` sorts
  the public episode list: by number with Extras after, else natural order).
- Fishtank opens on the site's homepage: the house's rooms (live cameras, or
  off-season the replay of a past season). A button beside the logo goes to
  Episodes, and there back to Streams (`renderPageSwitch`). In a room
  (`roomKey`), Left/Right slide the chat in or out (`chatSlide`), Up/Down
  change camera, and Select shows its name, day and time and a strip of the
  other rooms for 6s: Left/Right pick, Select switches, Up, Down or Back puts
  it away. The site takes a first tap on a room as hover, so
  `clickRoomTile` taps again. Changing camera shows a burst of the site's
  own static, then the new one's still picture until its video
  moves, with the site's blip and click (`roomStatic`). The video itself takes ~5s to start. The chat is the site's own, hidden at TV width
  and shown by siteCss under `html.__ftv_chat` (kept in localStorage). While
  the homepage only shows pictures the overlay holder is let go (`roomGrid`).
- On launch the cursor starts on the first Continue watching card (mde) or
  the first room (fishtank).
- Not signed in: the TV opens on "Sign in to …" with the phone QR; the phone
  page opens on an email/password form, POSTed (never in a URL) to
  /api/signin, and `__ftvSignIn` fills the site's own login form with it.
  Nothing is stored. Fishtank comments on the phone use the site's own calls;
  writes send the session's access token, read from /auth per request.
- Select acts on release. Held for 450ms (`LONG_PRESS_MS`) it calls
  `__ftvLongPress()`, which opens a card's menu (Play, Play next, Add to
  queue, Remove from Continue watching; on mde also Go to show, Shuffle); where there
  is none, the hold acts as a normal Select.
- The screen is kept on only while `__ftvIsPlaying()` is true, polled every
  15s, so the Fire TV's screensaver works.
- The Menu offers a subtitles toggle when the page's `<video>` has a
  subtitles track (mde). fishtank's player exposes no caption control.

**fishtank Episodes page.** Seasons are sorted oldest first, season 3's two
BTS videos are hidden there and copied into the BTS tab, and the "Digest" tab
is labelled "Season 4 Digest" (all in `siteCleanupJs`).

**Startup.** What made the first load slow, measured on the Stick 4K Max
(cold start, fishtank / mde; one run before, 2-3 after): first paint 3.3s / 2.6s
-> 1.0-1.7s / 1.15s, blocking work 6.6s / 4.8s -> 1.4-3.2s / 2.0s.
- `PageCache` (ThumbCache.kt) serves the homepage's HTML from disk and fetches
  a fresh copy 20s later for next time. Both are static public pages. If a copy
  names a script the site no longer has, it's dropped and the page reloaded.
- The overlay holder isn't made at startup unless a video is about to play
  (`needsHolder`). fishtank's homepage counts as video until dpad.js has seen
  the off-season grid once (`setHomeRooms`, remembered).
- **Never use `:has()` in fishtank's siteCss.** ~50 rules with it made every
  element the site added cost 26ms of style work instead of 0.2ms. `ftMarks()`
  in dpad.js marks the elements with `data-ftv-*` instead.
- The "TV static" on rooms with no picture is frozen in the grid: it kept the
  app at ~38% of a core with nothing happening (now ~5%).

**fishtank thumbnails.** Bunny serves every episode thumbnail at 1920x1080
and ignores `?width`. Reading and decoding ~60 of them took ~1.3-2s each on the
Firestick, even from cache. `ThumbCache.kt` intercepts `<id>/thumbnail.jpg`,
(and the site's API's `/v1/videos/<id>/thumbnail`, where the cards
get them since late 2026) shrinks it to 480px wide once (Bunny wants fishtank's Referer, so the page's
request headers are passed along), and serves the small copy after that. Copies
over a week old are still used, and renewed in the background. The Bunny player iframe's own requests aren't touched.

**Phone remote (both apps).** Menu -> "Link your phone" shows a QR code
for `http://<tv-ip>:8765/?k=<key>`. `PhoneRemote.kt` serves `remote.html` and a
small JSON API while the app is in the foreground (started in `onStart`,
stopped in `onStop`). Both apps use port 8765; switching from one to the other
runs the new app's `onStart` before the old one's `onStop` frees the port, so
`start()` binds on a thread and retries for ~10s. The dialog (picture:
`res/<flavor>/drawable-nodpi/link_phone.png`) closes once a phone loads the
page.
- Looks: `remote.html` has the markup and script only. `PhoneRemote` puts the
  flavor's stylesheet into it: `remote-mde.css` or `remote-fishtank.css`, each
  copied from its site's own CSS (fonts, colours, borders, shadows; mde's
  FFGothic fonts load from cdn.mde.tv, Fishtank's textures and logo from
  cdn.fishtank.live). Fishtank's Sofia Pro is an Adobe Fonts kit locked to
  fishtank.live, so Figtree stands in. Restyle each against its site's mobile
  layout at 412px. Scrolling: backgrounds sit on a fixed `body::before` layer
  (`background-attachment: fixed` repainted the page every frame on phones)
  and off-screen sections use `content-visibility: auto`. Fishtank's tab
  icons are the site's own (from game-icons.net, CC BY 3.0).
- Account (the top-right button), as the account signed in on the TV:
  - `/api/account`: profile (mde: `/auth` user, `/silver/me` level and
    silver, `/rewards/me` calling cards and the equipped loadout; fishtank:
    `/auth` for the id only, it also carries the session's tokens, then
    `/profile/<id>`), plus the TV's current theme.
  - `/api/loadout?calling_card=&emblem=` (mde): `PUT /rewards/me/loadout`;
    an empty value takes it off.
  - mde's Profile tab also shows, from the same `/api/account` answer:
    - The daily claim (`claim` in `/silver/me`: `available`, `streak`,
      `amount`). `/api/claim` does the site's `POST /silver/me/claim` and
      returns the account again with the `award`. While it's ready, the
      account button carries a red dot; the page asks again whenever it
      becomes visible.
    - This week's challenges (`GET /quests/me`: three quests with
      `progress`, `target`, `paid` and a `reward`, plus the week's theme and
      end). `/quests/year` answers 403 for an ordinary account.
    - "Almost there": the four locked calling cards with the highest
      `progress / goal`.
  - `/api/history` (mde): the History list, as cards.
  - Theme: neither site keeps it on the account. Their theme editors save
    to the browser's localforage IndexedDB (each value wrapped as
    `{value, expiry}`): mde's db `mde` keys `colors` (six hex values) and
    `background` (a name from `cdn.mde.tv/backgrounds/`, listed in
    `mde-backgrounds.json`, copied from its Theme dialog); fishtank's db
    `fishtank` key `themeSettingsV2` (any subset of its DEFAULT_THEME, here
    all of its editor: 11 colours, 5 textures, 2 fonts, corners, spacing,
    animations). dpad.js reads them into `window.__ftvTheme` and
    `__ftvThemeSet` writes them (`/api/theme/set?v=`, cleaned to just those
    fields by `cleanTheme`) and reloads the TV's page, unless a video is
    playing.
- `/api/home`: Continue watching (`__ftv_recent`, read from the WebView) and,
  from `/v1/site/landing`, every playlist (New, Popular, Free...), the
  Spotlight (its "Featured" playlist) and the series list. Unlike
  `/v1/playlists/<id>`, that endpoint has `watched` flags.
- The phone page's homepage has the rooms as a row of pictures. While the
  Season 2 replay is on, its player has them as a house map
  (`HOUSE_S2` in remote.html: our own drawing after the show's map; Attic,
  Confessional and Director weren't on it, so they're buttons only; the
  "?" rooms are the bathrooms). Any other season, or live cameras, gets the
  pictures there too. The chat is under it (`/api/status` has `room`). A
  camera with no signal can be opened too; the TV shows it blank.
- `/api/chat` (fishtank): the last 120 chat messages, read from the props of
  the site's own list (`__ftvChatRead`), and how many are online; `show=1`/`0`
  also shows or hides the chat on the TV. Polled every 3s while a room's
  player is open.
- `/api/chat/send?message=`: types it into the site's chat box and presses its
  Send (`__ftvChatSend`), then looks 2s later whether it's still in the list:
  the site takes out what it turns down (`__ftvChatSent`).
- `/api/series?tag=`: one series' episodes from `/v1/series/<tag>/videos`,
  newest first.
- `/api/search?q=`: `/v1/search?query=`. Results carry a series id, not a
  tag, so `/v1/series` maps it to `/series/<tag>/<video>`.
- mde likes, comments and chapters, all as the account the TV is signed in
  with (mde's API is cookie-only, so `apiSend` sends the WebView's cookies,
  like `get`):
  - `/api/episode` also has the video id, `likes`/`dislikes`/`myLike`
    (true, false or null, from `details`), the comment count, and `chapters`
    / `moments` as `{ title, t }`. Few episodes have chapters; the field names
    are read loosely (`marks`) because none were found to check against.
  - `/api/like?id=&v=like|dislike`: `POST /v1/videos/<id>/like|dislike`,
    which toggles on mde's side and returns the counts.
  - `/api/comments?id=&page=&sort=best|worst|newest|oldest`: 10 per page,
    pinned ones with page 0, replies inline.
  - `/api/comment/post?id=&message=[&reply=1]` and
    `/api/comment/vote?id=&v=like|dislike[&reply=1]`.
  - These are GETs (the server reads no bodies). The key in every request
    stops another page from posting as the user.
  - On the phone, comments sit under the player (scroll down, YouTube-style),
    with their heading peeking above the Up next / Episodes / About sheet.
- fishtank: `/api/home` has the cameras from `/v1/live-streams` (online ones
  first; thumbnails come from the tiles on the TV's live page) and episodes
  from `/v1/videos` (public, all ~140 at once) by collection: Seasons 1-3
  first, then any collection we don't know yet, then digests, Shorts and BTS
  (`COLLECTIONS_TOP`/`COLLECTIONS_BOTTOM`). Seasons are sorted by the number
  in the title, since upload dates don't follow it.
  Search matches titles in that list; there's no search API.
- fishtank `/api/camera?name=`: there's no URL for a camera. The live page
  (/) picks one with its `Watch <name>` tile buttons, so
  `__ftvRemoteCamera` goes to / and clicks that tile. Off-season there are
  no tiles, so this is untested against a live season.
- fishtank `/api/play` goes through `__ftvRemoteEpisode`, which stores the
  title (`__ftv_title_<id>`) so Continue watching can show it.
- `/api/play?path=`: opens the episode in the WebView, signed in, so progress
  and achievements count. Only `/series/<tag>/<tag>` paths are accepted.
- `/api/status` and `/api/cmd?c=toggle|seek|seekto`: via
  `__ftvRemoteStatus`, `__ftvTogglePlay`, `__ftvSeek` and `__ftvRemoteSeekTo`
  in `dpad.js`.
- The server calls mde's API itself, because the phone page would be
  blocked by CORS. It sends the WebView's cookies (`CookieManager`).
- Every request needs the key from the QR code (403 otherwise). The key is
  random, kept in SharedPreferences, and stays the same, so a bookmark keeps
  working while the TV's IP doesn't change.
- Player page (tap the Now playing bar): `/api/episode?path=` gives the
  details and the episodes it belongs with in watching order (mde: the series
  by `episode` number, or for PSC the same game; fishtank: its season, with
  "(Extras)" after their episode). `/api/cmd` also takes `restart`, `captions`
  (`__ftvCaptions`) and `stop` (`leavePage`, as BACK).
- Queue: `/api/queue[/add|/remove|/top]?path=`. It lives on the TV in
  localStorage `__ftv_playqueue` (`__ftvQueue` in dpad.js), and an entry comes
  off when its page loads or is pushState'd to. At the end of an episode it
  goes first: mde's own up-next card is fed it by the `/videos/next` XHR
  swap (the site only asks just before showing the card, so something queued
  mid-episode still counts); fishtank's countdown takes it in
  `nextEpisode()`. mde entries carry the API's video object for that; fishtank
  entries carry their season (`row`) so autoplay carries on from there.
  `/api/queue` also lists "auto", what autoplay would play next (mde: worked
  out on the server, skipping `NO_NEXT_UP`; fishtank: the TV's remembered
  row).
- Home screen: `/manifest.webmanifest` (needs the key; its `start_url`
  carries it) and `/icon.png` (no key; `assets/remote-icon-<flavor>.png`).
  Chrome only offers a real install on HTTPS, so on the LAN it's "Create
  shortcut", which still uses the name and icon.
- fishtank's thumbnail CDN refuses requests without a Referer, so the page
  must keep the browser's default referrer policy.
- Why not the site's Cast button: it only casts to Google-certified Cast
  devices (Default Media Receiver `CC1AD845` plus device authentication), so
  a sideloaded Fire TV app can't appear there.

**TV player controls.** On a watch page, any key brings up a full-screen
layer (`#__ftv_seek`, still named after the old seek overlay): title on top,
a full-width scrub bar, and Restart / -10 / play-pause / +30 / Next /
Subtitles. Left/right scrub (step from `seekStep` in MainActivity, ramping
up while held), Down/Up move between the bar and the buttons, Select
presses, BACK hides it before leaving (`__ftvScrubCancel`). It stays up
while paused. Keep it cheap: the bar, knob and preview move with transforms,
it redraws once per frame, and the preview tile is drawn into a small canvas
from the decoded 1800x1008 seek sprite (scaling the whole sheet with CSS
lagged badly). `loadSprite` must not call its callback for an already-loaded
sheet: the redraw loop that made froze the page.

**Loading screen.** Opening an episode shows `#__ftv_loader` (blurred
artwork, title, spinner) until the video actually plays, then fades. It goes
up before navigating when we start the episode (`__ftvGo`: TV cards, phone
remote, Next, fishtank's countdown) and carries over a full page load via
sessionStorage `__ftv_loading`; it gives up after 15s.

**mde Pause Snack Continue page.** `renderPscRows` in `dpad.js` hides the
series list and puts one row per game in its place, newest game first.
- Data: `api.mde.tv/v1/series/pause-snack-continue/videos`. Pages start at 0,
  pageSize is capped at 200, and each video has a `watched` flag.
- The game is the title before " - Ep. N", without "Scary Mondays:" or "PSC
  Wildcard Wednesday:". Anything else goes in a Specials row.
- Up next stays within the game: the answer to the site's own
  `GET /videos/next/<id>` request is swapped for the game's next episode
  (XHR patch in `dpad.js`). After a game's last episode, mde's pick is used.
- Rows are copies of the site's `_seriesVideoList` element and cards, because
  the card styles are scoped to that list. So skip our copies (inside
  `#__ftv_psc`) when looking for the site's list.

**Back navigation.**
- From an episode, BACK goes to the page it was opened from (a show, the PSC
  page, fishtank's Episodes page), with the cursor on that episode
  (`window.__ftvBack` in `dpad.js`). Only the last such page is kept, in
  sessionStorage, and the homepage clears it. From anywhere else BACK goes home.
- On mde, opening an episode is a full page load, so BACK does a plain
  `loadUrl(home)`. That was measured fastest: the home link waits on a server
  re-render, and the back/forward cache doesn't apply.
- On fishtank, BACK routes through the page.
- On the homepage, pressing BACK twice exits.

**Self-update (`UpdateChecker`).** Ten seconds after launch, the app asks
`api.github.com/repos/michaety/fttv/releases/latest` for the latest release.
If it's newer than the *installed* version, it downloads the flavor's asset
to `cache/update/update.apk`, then offers to install it. Install hands the file
(through a `FileProvider`) to Fire OS's installer screen. The user confirms,
and the screen ends on "App installed" with OPEN focused, which reopens the
app. The Menu (☰) button runs a manual check. Fire OS 8 is Android 11, so one
INSTALL press on the system confirmation is unavoidable (silent self-updates
need API 31). It always jumps straight to the latest release, never one version at a time.
- Fire OS can replace the APK without killing a running process, which leaves
  the old code (and the old `BuildConfig`) running, and that code used to offer
  the same update again. The check compares against the installed package
  instead, and restarts the app if the installed `versionCode` is newer than
  the running one.
- Why not a `PackageInstaller` session (used up to v1.9.0)? A session
  install ends on the Fire TV home screen, and nothing can reopen the app from
  there. Both a `MY_PACKAGE_REPLACED` receiver and an activity `PendingIntent`
  as the session's status receiver were tried; Android 11 aborts both as
  background activity starts.
- The prompt shows "What's new": the GitHub release text of every version
  between the installed one and the latest, newest first (`fetchNotes`, from
  `/releases`). Bold and "- " lists are turned into simple HTML, and the
  "Install:" download line is dropped, so write release notes for the TV too.
  The notes scroll with Up/Down; the dialog still starts on INSTALL.
- LATER (or Back) snoozes the launch prompt for 24 hours, so back-to-back
  releases bother people at most once a day. The menu's manual check ignores
  the snooze, like it ignores "Skip this version".
- Release policy: batch changes and publish every few days to a week, or same
  day only for a bug people are actually hitting. Every release costs users
  four presses (prompt, INSTALL, Fire OS's confirmation, OPEN).

**Continue watching from the account (mde, `syncAccount` in dpad.js).** Since
November 2026 mde keeps your place on the account:
- Opening an episode: its player calls `POST /v1/playback-progress/video/<id>/session`,
  which returns the saved `progress`, and starts from it on any device.
- Saving: it `PUT`s `{sessionId, sequence, position, duration, completed}` to the
  same URL without `/session`, every 30s and on seek or leaving the page. 409
  means another device's session took over.
- Finished: an episode is complete at 98% with 10s or less left.
- `GET /v1/playback-progress` lists the unfinished ones, newest first. The site's
  "Continue watching and listening" row is built from it. There's no per-item
  read and no delete.

The TV shows mde's own row (the app's row is fishtank-only), and the cursor
starts on its first card. Up next cards are added to the front of it
(`injectUpNext`): a copy of one of its cards with the show's artwork
(`GET /v1/series/<tag>` `medium_thumbnail`, public), "UP NEXT" and the next
episode's title, which plays it. Those `<li data-ftv-upnext>` are the only
nodes added to the site's React list, and only they are ever removed. With
nothing part-watched the site shows no row, so Up next cards get a
"Continue Watching" row of the app's own (`recentSlot`). The TV Menu's
"Remove from Continue watching" works on them. The site fetches that row after the rest of
the page, so `place()` waits up to ~7s for it when the account has something
part-watched. It only fetches while the page is visible: on an asleep TV the
row never appears.

For the phone's Continue watching, `syncAccount` copies the list into
`__ftv_recent` from any mde page, at most once a minute:
- Video items started at least 15s in, plus any "Up next" cards not yet
  started (the account doesn't do those).
- The TV's own entries only fill in until then, or when the account can't be
  reached or you're signed out.
- Removing an entry (phone, or Menu on an Up next card) deletes it from the
  account with `DELETE /v1/playback-progress/video/<id>`, the route behind the
  site's own ✕ on its Continue watching row (added 2026-11-03). Before that
  existed, and as a fallback if it 404s/405s, it resets the entry:
  `POST …/video/<id>/session`, then `PUT` the same path with
  `{sessionId, sequence: 1, position: 0, duration, completed: false}` (a PUT
  without a session gets 409), which also drops it without marking it watched.
  Either way the resume point is lost. Finished episodes' watched flags still
  can't be cleared (`DELETE /videos/<id>/history` 404s). It also hides the
  entry (`__ftv_dismissed`, `{path, at}`) until its `updatedAt` is newer, i.e.
  it's been watched again somewhere, in case both calls fail.
- The resume itself is the site's own; the app's `__ftv_pos_` resume is
  fishtank-only.

**Previews, Spotlight, starts, pause info, shuffle (mde).**
- Starting an episode from the phone, the Up next card or Shuffle (`__ftvGo`) goes
  through the site's own router (`next.router.push`), as its links and autoplay
  do, not a page load. On a Fire TV Stick 4K: about 6s to playing instead of
  about 18s, almost all of it the site's scripts starting up again (49 scripts,
  all from cache).
- Rest the cursor on an episode card for 0.9s and its image becomes the
  episode's animated `preview.webp` (320x180, from `GET /videos/<tag>`). It's an
  image, so no video decoder is used, and it goes back to the still when the
  cursor moves.
- The Spotlight's clip plays only while the cursor is on the Spotlight
  (`updateSpotlightVideo`, from `mark`); everything else on the homepage is
  still stopped (`PAUSE_HOME_VIDEOS`).
- mde saves progress for those clips too, so on the homepage `fetch` answers
  `/playback-progress/video/...` itself: `{}` for `/session` (no session, so
  nothing is ever saved) and 409 otherwise. The exception is a save carrying a
  session id that a real episode page was given: that's the last save of an
  episode that has just been left for the homepage, and it goes through.
- Paused: the controls show the episode's date and the first four lines of its
  description (`.__ftv_desc`, from the same `/videos/<tag>` request as the likes).
- Spotlight full screen: while the cursor is on it and its clip is playing,
  the clip fills the screen with the slide's name over it. The Fire TV draws
  video on its own layer *under* the page, so everything else goes to
  `opacity:0` (still hit-testable, unlike `visibility:hidden`). The Spotlight
  link and its thumbnail also go `position:fixed` full-screen, because the
  browser keeps the clip's box inside that link. Clips wider than 2.2:1
  (16:9 footage stretched for the banner) use `object-fit:fill`, which
  squeezes them back to 16:9; the rest use `contain`.
- Up reaches the top bar (search, profile) only from the very top of the page.
  Further down, Up scrolls the page instead, even when the rows above are out
  of the candidates' reach.
- The episode player is never paused as a "homepage video" (decided by being
  inside the landing page, not by the address, which lags behind in-page
  navigation), and it's unmuted when it starts. The site falls back to muted
  playback when a start is interrupted.
- No pop-out player. Leaving a playing episode for another page of the site
  makes the site carry it on in a floating window (`_popOutVideoPlayer`, a
  portal on `<body>`), which covers the page and can't be reached with the
  cursor. It's hidden by CSS and closed with its own Close button
  (`mdePopOut`). BACK never showed it, because BACK pauses first.
- Shuffle: a button on each show's page, in the row with Play and Share, using
  the site's own FatCow icon `arrow_switch.png`. The phone's show sheet has
  one too (`/api/shuffle?tag=`). The TV Menu on a show's page or episode
  offers "Shuffle <show>"
  (name from `/series/<tag>`). It plays a random episode of that show from
  `/series/<tag>/videos`. Autoplay keeps shuffling, because the `/videos/next`
  answer is swapped, as the queue does. It stops as soon as anything else is
  opened (`__ftv_shuffle` holds the episode it expects).
- Resume is mde's own. Its player waits only 800ms for the account position
  (`POST .../session`) before starting from what it has locally (IndexedDB
  `mde` / `keyvaluepairs`, key `playback:<user>:video:<id>`), or from 0:00 when
  the episode was watched on another device. A late answer only attaches the
  session, and the player then saves its own position over the account's. A
  Fire TV Stick misses the 800ms often, most of all just after the app starts.
  Two fixes, both in the `fetch` wrapper in `dpad.js`:
  - The player sets its 800ms timer in the same run as the session request,
    so `setTimeout` is wrapped and that one timer becomes 6s. The request
    gives up at 5s by itself, so the player always waits for the answer.
  - If the answer still took over 700ms, and the video is within its first
    20s with the account's position more than 10s ahead, the video is moved
    there (`lateResume`). This covers the site changing its timer.
  To test: delete the episode's IndexedDB key and add latency with CDP
  `Network.emulateNetworkConditions`.

**One copy of the app.** MainActivity is `singleTask`. It used to be the
default launch mode, so opening the app while it was already open (Fire TV
home, the installer's OPEN, `am start`) stacked another copy on top; four
were found, each with its own WebView, player and audio stream alive in the
background, using the memory the renderer needs and competing for the video
hardware (two audio streams at once, out-of-sync audio). Check with
`dumpsys activity activities | grep Activities=` -- there should be one.

**Renderer crashes.** On a ~2GB Firestick the low-memory killer sometimes
takes out the WebView's renderer, most often when mde's up-next card switches
episodes. `onRenderProcessGone` rebuilds the WebView and reloads where it was.
For that switch, dpad.js tells the app (`FtvApp.upNext`) which episode the
card will play as soon as mde asks `/videos/next`. If the renderer dies within
a minute while still on the finished episode, the app loads the next one
instead. Reloading the finished one made mde start it over, which looked like
autoplay replaying the same episode.

**Keyboard.** Select on a text field focuses it and sends a real touch to
raise the Fire TV keyboard (a script focus alone won't). The tap waits for
Select's key-up, or the key-up "presses" the keyboard's highlighted key. The
Fire TV keyboard always shows Previous/Next, so `FtvWebView` turns any
editor action into "submit the focused field's form".

**Casting.** Casting into the app was tried and removed in v1.4.0. The
website's cast button is Chromecast-only, and a Chromecast receiver needs a
Google-signed device certificate. A UPnP/DLNA receiver worked, but it only
appears in DLNA casting apps, not the cast button people actually use.

## Build

Needs JDK 17 and the Android SDK (platform 34, build-tools 34). Point
`local.properties` at the SDK:

```properties
sdk.dir=C:/Users/<you>/AppData/Local/Android/Sdk
```

```bash
./gradlew assembleDebug          # both flavors
./gradlew assembleMdeDebug       # just one
# -> app/build/outputs/apk/<flavor>/debug/app-<flavor>-debug.apk
```

## Run and debug on a Fire TV

Enable ADB debugging on the Fire TV (Developer Options), then:

```bash
adb connect <firestick-ip>:5555
adb install -r app/build/outputs/apk/mde/debug/app-mde-debug.apk
adb shell am start -n com.mde.tv/com.fishtank.tv.MainActivity
```

WebView debugging is enabled, so the page can be inspected live. Find the
app's PID, forward its devtools socket, then open `chrome://inspect` or talk
CDP to `http://127.0.0.1:9333`:

```bash
adb forward tcp:9333 localabstract:webview_devtools_remote_$(adb shell pidof com.mde.tv)
```

Useful facts:
- `adb shell input keyevent <code>` drives the remote: 19/20/21/22 arrows,
  23 Select, 4 Back, 82 Menu.
- `adb exec-out screencap -p` can't capture video on the hardware overlay
  (it shows as flat grey), but normally composited video does show up, which
  makes it a handy check.
- When video misbehaves, check logcat for `SurfaceViewOverlayCore`,
  `Unable to create overlay` and `video frame queue is empty`.

## Release

1. Bump `versionCode` and `versionName` in `app/build.gradle`. The updater
   compares `versionName` as dotted numbers.
2. `./gradlew clean assembleDebug`.
3. Create a GitHub release tagged `v<versionName>` with the two APKs named
   exactly `fishtank-tv.apk` and `mde-tv.apk`. The README's download links
   and `UpdateChecker` both rely on those names.

Releases are debug-signed with `~/.android/debug.keystore` on the build
machine. Keep using the same key: an APK signed with a different key won't
install over an existing one, so updates (and logins) would break.
