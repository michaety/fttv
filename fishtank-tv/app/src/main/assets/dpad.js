// Injected on every page load (MainActivity.injectPageScripts). Gives the
// site a synthetic focus cursor driven by the remote: geometric
// nearest-neighbour search in the pressed direction, plus the watch-page
// player controls (scrub, up next, resume, continue watching).
//
// Placeholders filled in at injection: __FTV_ACCENT_HEX__, __FTV_ACCENT_RGB__,
// __FTV_IGNORE_MUTATIONS__, __FTV_PAUSE_HOME_VIDEOS__.
(function(){
  // Injected from onPageCommitVisible as well as onPageFinished -- bail
  // (without claiming ready) if the body isn't there yet, so the later call
  // still gets to run.
  if (window.__ftvReady || !document.body) return;
  window.__ftvReady = true;

  // Deliberately excludes 'video': the dedicated video-control module below
  // drives play/pause/seek directly against the active <video> regardless of
  // cursor position. Letting the D-pad cursor land ON the video used to give
  // it the loud focus treatment -- 1.08 scale, 6px outline, full-screen dim
  // -- while actually watching, which is exactly backwards.
  var SEL = 'a[href], button, input:not([type=hidden]), select, textarea, ' +
            '[tabindex]:not([tabindex="-1"]), [role="button"], [role="link"], [onclick]';

  // Focus treatment: the selected item zooms in, and a separate fixed
  // "lift" element sits exactly over it (at its zoomed size) casting a
  // soft drop shadow with a faint light edge -- the edge is what makes it
  // read on mde's near-black page, where a shadow alone vanishes. Being
  // its own fixed element on top, it can't be covered by the card's image
  // or clipped by a carousel's overflow, unlike the inset coloured ring
  // this replaced (a full-bleed card image painted straight over that).
  // Both are compositor-only: 'scale' (the standalone property, so it
  // composes with any transform the site already uses) and position/
  // opacity on one small layer.
  var ZOOM = 1.1;
  var style = document.createElement('style');
  style.textContent =
    // The zoom amount and anchor point are set inline per item (see
    // fitZoom); the class only carries the animation.
    '.__ftv_focus{outline:none !important;transition:scale 160ms ease-out !important;}' +
    // Moved with transform (the compositor slides it without repainting);
    // only a change of size re-lays out and repaints its blurred shadow.
    '#__ftv_veil{position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;' +
      'z-index:2147483646;border-radius:6px;opacity:0;will-change:transform;' +
      'box-shadow:0 0 0 1px rgba(255,255,255,.55),0 10px 28px 6px rgba(0,0,0,.6);' +
      'transition:opacity 160ms ease-out,transform 160ms ease-out,' +
        'width 160ms ease-out,height 160ms ease-out;}' +
    '#__ftv_veil.__ftv_on{opacity:1;}' +
    '#__ftv_veil.__ftv_snap{transition:opacity 160ms ease-out;}';
  (document.head || document.documentElement).appendChild(style);

  var veil = document.createElement('div');
  veil.id = '__ftv_veil';
  document.body.appendChild(veil);

  var cur = null;
  var cache = null;
  var dirty = true;

  // Single-element check used only for validating `cur` (not a hot loop).
  function visible(el){
    var r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    if (r.bottom < 0 || r.top > window.innerHeight) return false;
    if (r.right < 0 || r.left > window.innerWidth) return false;
    var s = window.getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none') return false;
    if (parseFloat(s.opacity) < 0.1) return false;
    if (el.disabled) return false;
    return true;
  }

  // Rebuilds the candidate list. Rects are read in one batch pass up front
  // (interleaving getBoundingClientRect with getComputedStyle forces a
  // layout per element) and off-screen elements are dropped by geometry
  // alone before any survivor pays for a getComputedStyle call. Whether an
  // item is covered is NOT checked here: hit-testing every card cost ~30ms
  // a rebuild on the Firestick, so only the items the cursor is about to
  // land on are tested (isCovered, below).
  function computeItems(){
    var all = document.querySelectorAll(SEL);
    var n = all.length;
    var rects = new Array(n);
    for (var i = 0; i < n; i++) { rects[i] = all[i].getBoundingClientRect(); }

    // Up to one screen beyond each edge, not just the visible viewport: with
    // a viewport-only list, the next row/card just past the edge was
    // unreachable, so DOWN scrolled the page without moving the cursor,
    // the cursor scrolled off, and the next press reset it to the top-left
    // item. Now the cursor moves straight to it and mark() scrolls it in.
    // Horizontally, only inside a scrolling carousel row: anything else
    // past the left/right edge is far more likely an off-canvas drawer
    // than content. Memoised per parent since a row's cards share one.
    var mx = window.innerWidth, my = window.innerHeight;
    var trackOf = new Map();
    var onscreen = [];
    for (var i = 0; i < n; i++) {
      var r = rects[i];
      if (r.width < 8 || r.height < 8) continue;
      if (r.bottom < -my || r.top > window.innerHeight + my) continue;
      if (r.right < 0 || r.left > window.innerWidth) {
        if (r.right < -mx || r.left > window.innerWidth + mx) continue;
        var p = all[i].parentElement;
        if (!trackOf.has(p)) trackOf.set(p, scrollableAncestor(all[i], 'x'));
        if (!trackOf.get(p)) continue;
      }
      onscreen.push(all[i]);
    }

    var out = [];
    for (var i = 0; i < onscreen.length; i++) {
      var el = onscreen[i];
      if (isExcluded(el)) continue;
      var s = window.getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none') continue;
      if (parseFloat(s.opacity) < 0.1) continue;
      if (el.disabled) continue;
      out.push(el);
    }
    return out;
  }

  // True if something else is painted on top of el at every probe point --
  // a modal over the page (fishtank's menu stayed reachable underneath its
  // login dialog), or el clipped away by an overflow:hidden ancestor (the
  // login dialog's off-to-the-side "forgot password" pane, whose buttons
  // the cursor kept landing on). Hit-testing is the one check that answers
  // "can the user actually see this" for both. Probes the centre and four
  // inset points so a small badge over one part of a card doesn't count;
  // points outside the viewport can't be hit-tested and are skipped, and
  // an element with no testable point at all is given the benefit of the
  // doubt (it's in the off-screen margin).
  var PROBES = [[.5,.5],[.25,.25],[.75,.25],[.25,.75],[.75,.75]];
  function covered(el){
    var r = el.getBoundingClientRect();
    var tested = false, trackOfEl;
    for (var i = 0; i < PROBES.length; i++) {
      var x = r.left + r.width * PROBES[i][0], y = r.top + r.height * PROBES[i][1];
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
      tested = true;
      var hit = document.elementFromPoint(x, y);
      if (!hit || el === hit || el.contains(hit)) return false;
      // Another card of the same scrolling row: not something over this one.
      // Inside fishtank's zoomed (0.8) Episodes area, a scrolled row's rects
      // and hit-testing disagree, so the probe lands on a neighbour.
      if (trackOfEl === undefined) trackOfEl = scrollableAncestor(el, 'x');
      if (trackOfEl && trackOfEl.contains(hit)) return false;
    }
    return tested;
  }

  // Elements that match SEL but should never be reachable by the D-pad at
  // all, not just skipped as a default landing spot.
  function isExcluded(el){
    // (fishtank's "Latest Episode" banner, hidden by the app's CSS -- before
    // that applies it was the start spot, leaving the lift round nothing)
    // (fishtank's Fishbucks counter in the account badge: an animated number
    // that does nothing, between the top row and the account picture)
    if (el.tagName === 'BUTTON' && /^\s*₣/.test(el.textContent || '') && location.host.indexOf('fishtank') >= 0) return true;
    // (mde's Spotlight link, whose Watch button takes its place -- see
    // spotWatchTick)
    if (el.tagName === 'A' && /_spotlightLink/.test(el.className) && document.querySelector('div[class*="_spotlight"] [class*="_watch"][tabindex="0"]')) return true;
    // (mde Live: the player's own buttons inside the picture)
    if (el.tagName === 'BUTTON' && el.closest('[class*="_screen"] .media-skin') && !/_tuneIn/.test(el.className)) return true;
    return !!(el.matches && el.matches('a[class*="_logo"], ' +
      'div.flex.flex-col.gap-5.mb-5 > a.flex.flex-col[href^="/episodes/"]'));
  }

  // covered(), remembered until the list is next rebuilt.
  var coveredMemo = new Map();
  function isCovered(el){
    if (!coveredMemo.has(el)) coveredMemo.set(el, covered(el));
    return coveredMemo.get(el);
  }

  // changeCount: real changes to the page (mutations, big scrolls) so far;
  // builtAt: its value when the list was built. A press that finds nothing
  // that way only rebuilds to retry if something changed since.
  var changeCount = 0, builtAt = -1;
  function items(){
    if (dirty || !cache) {
      cache = computeItems(); coveredMemo = new Map(); dirty = false;
      builtAt = changeCount;
      if (typeof scrolledFrom !== 'undefined') scrolledFrom = new Map();
    }
    return cache;
  }

  // DOM mutations (SPA route/content swaps) and scrolling both change which
  // elements are on-screen, so both invalidate the cache. Debounced so a
  // burst of changes -- or a site cleanup hook re-running below -- triggers
  // one rebuild instead of one per mutation record.
  //
  // This deliberately does NOT also watch attributes (class/style): on a
  // page that updates inline styles continuously -- a scrubber position, a
  // carousel transform, chat timestamps -- via requestAnimationFrame, an
  // attribute-observing MutationObserver queues a record for every single
  // one of those before our debounce ever gets to run, which was enough to
  // choke mde's page to a blank screen on real hardware. doNavigate's
  // force-refresh-before-giving-up below covers the case this would have
  // caught (a lazily-hydrated row) without paying that cost continuously.
  var invalidateTimer = null;
  function scheduleInvalidate(){
    if (invalidateTimer) return;
    changeCount++;
    invalidateTimer = setTimeout(function(){
      invalidateTimer = null;
      changeCount++;
      dirty = true;
      // The selected item was redrawn (a row rebuilt, React re-rendering):
      // move the cursor onto its replacement -- same link, else whatever is
      // where it was (refind) -- or let go of it if there's none.
      // (or hidden: a Continue watching card that's been removed)
      if (cur && (!document.contains(cur) || !cur.getClientRects().length)) {
        var again = silentCur || playingVideo() ? null : refind(items());
        if (again) mark(again);
        else { hideVeil(); cur = null; trackFor = null; }
      }
      // Let go of a page's elements once they're gone, or they (and the
      // whole page around them) stay in memory: during playback the cursor
      // never moves, so the previous page's list kept all of it alive, and
      // an old episode's <video> survived into the next one (renderer
      // crashes happen exactly when switching episodes).
      if (cache && cache.length && !document.contains(cache[0])) { cache = null; coveredMemo = new Map(); }
      // The player's gone (left the episode in-page: the page isn't reloaded
      // any more, so the controls would otherwise stay up over the next page).
      if (trackedVideo && !document.contains(trackedVideo)) { trackedVideo = null; leftPlayer(); }
      try { ftMarks(); } catch (e) {}   // (a class changed, nothing added)
      if (window.__ftvSiteCleanup) {
        try { window.__ftvSiteCleanup(); } catch (e) {}
      }
      // Picks up the Bunny player iframe as soon as it mounts (it doesn't
      // fire a same-origin 'play' event we could listen for instead), so
      // auto-fullscreen and event subscription don't have to wait for the
      // user to press a key first.
      checkPlayerFrame();
      pauseHomeVideos();
      try { renderRecent(); } catch (e) {}
      try { renderPageSwitch(); } catch (e) {}
      try { roomsHolder(); } catch (e) {}
      try { syncChat(); } catch (e) {}
      try { syncAccount(); } catch (e) {}
      try { renderPscRows(); } catch (e) {}
      try { renderShuffleButton(); } catch (e) {}
      try { mdePopOut(); } catch (e) {}
      try { mdeNav(); mdeModal(); liveTick(); mdeSeries(); spotWatchTick(); hideRemovedCards(); } catch (e) {}
      restoreReturnFocus();
    }, 250);
  }
  // Mutations entirely inside an ignored subtree (hidden live chat that the
  // SPA keeps rendering into) are skipped, or they'd dirty the cache every
  // few hundred ms forever and every keypress would pay a full rebuild.
  // So are mutations inside the selected item: mde swaps a card's thumbnail
  // when it takes focus, which made every key press rebuild the list.
  var IGNORE = __FTV_IGNORE_MUTATIONS__;
  // fishtank: marks the elements siteCss is about, so it needs no :has()
  // (see there). As attributes, which React leaves alone; straight from the
  // observer, so before the change is painted.
  var FT = location.host.indexOf('fishtank') >= 0, ftMarked = {};
  function ftMark(name, list){
    var was = ftMarked[name] || [];
    if (was.length === list.length && list.every(function(e, i){ return e === was[i]; })) return;
    was.forEach(function(e){ if (list.indexOf(e) < 0) e.removeAttribute(name); });
    list.forEach(function(e){ e.setAttribute(name, ''); });
    ftMarked[name] = list;
  }
  function ftMarks(){
    if (!FT) return;
    var q = function(s){ return [].slice.call(document.querySelectorAll(s)); };
    var uniq = function(l){ return l.filter(function(e, i){ return e && l.indexOf(e) === i; }); };
    var up = function(e){ return e.parentElement; };
    var rooms = uniq(q('div.fixed.top-0 > button.group').map(up));
    ftMark('data-ftv-room', rooms);
    ftMark('data-ftv-side', uniq(q('div.fixed.top-0 > div.absolute.bottom-0.right-0').map(up)).filter(function(e){ return rooms.indexOf(e) < 0; }));
    var h = document.documentElement.classList;
    if (h.contains('__ftv_room') !== !!rooms.length) h.toggle('__ftv_room', !!rooms.length);
    var ci = document.getElementById('chat-input'), chat = [], inner = [];
    for (var e = ci && ci.parentElement; e; e = e.parentElement) {
      if (e.matches('div.fixed.bottom-0.right-0.flex')) chat.push(e);
      if (e.matches('div.flex-shrink-0')) inner.push(e);
    }
    ftMark('data-ftv-chat', chat);
    ftMark('data-ftv-chatin', inner);
    ftMark('data-ftv-eps', q('div.flex.flex-col.gap-5.mb-5').filter(function(e){ return e.querySelector('a[href^="/episodes/"]'); }));
    ftMark('data-ftv-ticker', uniq(q('ul > li.ticker-item').map(up)));
    ftMark('data-ftv-google', uniq(q('div > button img[src*="/icons/google"]').map(function(i){ return i.closest('button').parentElement; })));
  }
  try { ftMarks(); } catch (e) {}
  new MutationObserver(function(records){
    if (FT) { try { ftMarks(); } catch (e) {} }
    for (var i = 0; i < records.length; i++) {
      var t = records[i].target;
      if (cur && cur !== t && cur.contains(t)) continue;
      if (IGNORE && t.closest && t.closest(IGNORE)) continue;
      scheduleInvalidate();
      return;
    }
  }).observe(document.body, { childList: true, subtree: true });
  // Capture phase on document, not a plain window listener: scroll events
  // don't bubble, so a listener on window only ever sees the page itself
  // scrolling. Capture-phase delegation from document catches any nested
  // scrollable container too (a horizontally-scrolling carousel row).
  //
  // A scroll moves things but doesn't add or remove any, and the list
  // already reaches a screen past each edge, so it's only rebuilt once
  // something has scrolled more than half a screen since it was built.
  // (It used to be rebuilt after every scroll, and nearly every DOWN press
  // scrolls, so most presses paid for a full rebuild.)
  var scrolledFrom = new Map();   // scroller -> [left, top] when the list was built
  function scrollPos(t){
    return t === document || t === document.documentElement || t === document.body
      ? [window.scrollX, window.scrollY] : [t.scrollLeft, t.scrollTop];
  }
  document.addEventListener('scroll', function(e){
    var t = e.target, p = scrollPos(t), from = scrolledFrom.get(t);
    if (!from) { scrolledFrom.set(t, p); return; }
    if (Math.abs(p[0] - from[0]) > window.innerWidth / 2 || Math.abs(p[1] - from[1]) > window.innerHeight / 2) {
      scrolledFrom.set(t, p);
      scheduleInvalidate();
    }
  }, { passive: true, capture: true });

  // ---- Video / player control ------------------------------------------
  // Both sites' actual watch pages turned out to embed their player as a
  // cross-origin <iframe> (Bunny Stream, player.mediadelivery.net) rather
  // than a same-origin <video> -- confirmed by inspecting the live DOM:
  // document.querySelectorAll('video') only ever finds small decorative
  // videos, never the real player, because the browser's same-origin
  // policy blocks JS in this frame from reaching into a cross-origin
  // iframe's DOM at all. That's the real reason play/pause/seek and
  // auto-fullscreen kept not working. Bunny's embed implements the
  // player.js postMessage protocol (github.com/embedly/player.js), so
  // control has to go through window.postMessage instead of element
  // properties.
  var trackedVideo = null;       // same-origin <video>, if a page ever has one
  var playerFrame = null;        // cross-origin Bunny iframe, if present
  // timeKnown: whether playerState.time has actually been reported by the
  // player yet. Seeking off the default 0 sent FF to 0:10 -- i.e. restarted
  // the episode -- whenever the event subscription hadn't landed.
  var playerState = { playing: false, time: 0, duration: 0, timeKnown: false };
  var holderChecks = 0;
  var fullscreenEl = null;       // element currently pinned to the viewport
  var fullscreenUndo = [];       // [element, cssText] pairs to restore

  function findPlayerFrame(){
    if (playerFrame && document.contains(playerFrame)) return playerFrame;
    var f = document.querySelector('iframe[src*="mediadelivery.net"]');
    if (f !== playerFrame) {
      // A different (or no) player than last time -- SPA route change or
      // next episode. Everything learned about the old one is stale, and
      // the new one needs its own subscription and fullscreen.
      playerFrame = f || null;
      playerSubscribed = false;
      playerState = { playing: false, time: 0, duration: 0, timeKnown: false };
      resumeChecked = false;
    }
    return playerFrame;
  }

  function sendPlayerCommand(method, value, listener){
    var f = findPlayerFrame();
    if (!f || !f.contentWindow) return false;
    var msg = { context: 'player.js', version: '0.0.11', method: method };
    if (value !== undefined) msg.value = value;
    if (listener !== undefined) msg.listener = listener;
    try { f.contentWindow.postMessage(JSON.stringify(msg), '*'); } catch (e) {}
    return true;
  }

  var playerSubscribed = false;
  function subscribePlayerEvents(){
    if (playerSubscribed || !findPlayerFrame()) return;
    playerSubscribed = true;
    // 'addEventListener' with a listener id, not 'on': Bunny's player.js
    // receiver answers 'on' with {event:'error', msg:'Invalid Method "on"'},
    // so none of these subscriptions had ever been live -- the real
    // reason play/pause state and seek positions were unreliable.
    sendPlayerCommand('addEventListener', 'play', 'ftvPlay');
    sendPlayerCommand('addEventListener', 'pause', 'ftvPause');
    sendPlayerCommand('addEventListener', 'timeupdate', 'ftvTime');
    sendPlayerCommand('addEventListener', 'ended', 'ftvEnded');
    // Autoplay starts (and often finishes its first play/pause transition)
    // before we ever get a chance to subscribe to those events, so
    // playerState.playing's default of false is wrong from the start on
    // most page loads -- toggling play/pause against that stale guess sent
    // 'play' to an already-playing video, which does nothing and looks
    // exactly like "the button stopped working". Query the real state
    // directly instead of only waiting for a future transition we may have
    // already missed.
    sendPlayerCommand('getPaused', undefined, 'ftvInit');
    sendPlayerCommand('getCurrentTime', undefined, 'ftvInit');
    sendPlayerCommand('getDuration', undefined, 'ftvInit');
  }

  // Seek requested before the player has reported a position: accumulated
  // here and applied once a getCurrentTime reply arrives.
  var pendingSeek = null;

  window.addEventListener('message', function(e){
    var data = e.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (err) { return; }
    }
    if (!data || data.context !== 'player.js') return;
    var f = findPlayerFrame();
    if (f && e.source !== f.contentWindow) return;  // a stale/other player
    // player.js receivers announce 'ready' once they can accept commands;
    // anything sent before that (which is when the iframe element first
    // appears in the DOM) is silently dropped, so subscribe again here.
    if (data.event === 'ready') { playerSubscribed = false; subscribePlayerEvents(); }
    else if (data.event === 'play') { playerState.playing = true; playbackStarted(); osdPlayStateChanged(); }
    else if (data.event === 'pause') { playerState.playing = false; osdPlayStateChanged(); }
    else if (data.event === 'getPaused') { playerState.playing = !data.value; }
    else if (data.event === 'getCurrentTime') {
      playerState.time = data.value || 0;
      playerState.timeKnown = true;
      if (pendingSeek !== null) { var d = pendingSeek; pendingSeek = null; window.__ftvSeek(d); }
    }
    else if (data.event === 'getDuration') { playerState.duration = data.value || 0; }
    else if (data.event === 'timeupdate' && data.value) {
      playerState.time = data.value.seconds || 0;
      if (((holderChecks = (holderChecks || 0) + 1) % 20) === 0) holderCheck();
      playerState.duration = data.value.duration || 0;
      playerState.timeKnown = true;
      if (seekOverlayVisible) { renderSeekOverlay(); }
      rememberPosition(playerState.time, playerState.duration);
      if (playerState.time > 0) playbackStarted();
    }
    else if (data.event === 'ended') { onEpisodeEnded(); }
  });

  // ---- Resume (fishtank) ---------------------------------------------
  // mde's site saves and restores watch position itself; fishtank's
  // doesn't, so its episodes always restarted from 0. Positions are kept
  // per episode in the site's localStorage, saved every ~5s while playing,
  // restored once when that episode's player first reports a time, and
  // dropped near the end so a finished episode starts over next time.
  var resumeChecked = false, lastSaved = 0;
  function episodeId(){
    var f = playerFrame;
    var m = f && /\/embed\/\d+\/([0-9a-f-]{36})/.exec(f.src);
    return m ? m[1] : null;
  }
  function rememberPosition(t, dur){
    var id = episodeId();
    if (!id) return;
    if (!resumeChecked) {
      resumeChecked = true;
      var saved = 0;
      try { saved = parseFloat(localStorage.getItem('__ftv_pos_' + id)) || 0; } catch (e) {}
      if (saved > 20 && t < 15 && (!dur || saved < dur - 30)) {
        playerState.time = saved;
        sendPlayerCommand('setCurrentTime', saved);
        return;
      }
    }
    if (Math.abs(t - lastSaved) < 5) return;
    lastSaved = t;
    try {
      if (dur && t > dur - 30) localStorage.removeItem('__ftv_pos_' + id);
      else if (t > 20) localStorage.setItem('__ftv_pos_' + id, String(Math.floor(t)));
    } catch (e) {}
    var title = '';
    try { title = localStorage.getItem('__ftv_title_' + id) || ''; } catch (e) {}
    recordRecent({ path: '/episodes/' + id, title: title || 'Episode',
                   thumb: ftThumb(id), t: t, dur: dur });
    if (dur > 60 && t > dur - 30) queueFishtankNextUp();
  }

  // ---- Up next (fishtank) --------------------------------------------
  // fishtank's player just stops at the end. When an episode is opened
  // from a row on the Episodes page, that row is remembered (oldest
  // first) and, at the end, the next episode in it plays after a short
  // countdown that Back cancels. mde does this itself.
  var nextTimer = null, nextOverlay = null;
  function rememberQueue(link){
    var row = link.closest('div.w-full') || link.parentElement;
    if (!row) return;
    var seen = {}, items = [];
    row.querySelectorAll('a[href^="/episodes/"]').forEach(function(a){
      var m = /\/episodes\/([0-9a-f-]{36})/.exec(a.getAttribute('href'));
      if (m && !seen[m[1]]) { seen[m[1]] = 1; items.push({ id: m[1], title: a.textContent.trim() }); }
    });
    if (items.length < 2) return;
    // Rows list newest first ("10 - Finale", "09 - ..."); play oldest->newest.
    var first = parseInt(items[0].title, 10), last = parseInt(items[items.length - 1].title, 10);
    if (!(first < last)) items.reverse();
    try { sessionStorage.setItem('__ftv_queue', JSON.stringify(items)); } catch (e) {}
  }
  function nextEpisode(){
    // Something queued from the phone remote goes first.
    var queued = loadPlayQueue()[0];
    var qm = queued && /^\/episodes\/([0-9a-f-]{36})$/.exec(queued.path);
    if (qm && queued.path !== location.pathname) return { id: qm[1], title: queued.title || 'Episode', row: queued.row };
    var id = episodeId(), q = [];
    try { q = JSON.parse(sessionStorage.getItem('__ftv_queue') || '[]'); } catch (e) {}
    for (var i = 0; i < q.length - 1; i++) if (q[i].id === id) return q[i + 1];
    // Opened some other way (Continue watching, the phone, after a restart):
    // the next one in its season, from the episode list.
    var s = id && ftSeasons && ftSeasons[id];
    if (s && s.i < s.list.length - 1) return { id: s.list[s.i + 1].id, title: s.list[s.i + 1].title, row: s.list };
    return null;
  }
  // Continue watching's "Up next": the next episode in the same row.
  // Once per episode (the page stays loaded between episodes here).
  var nextUpFor = null;
  function queueFishtankNextUp(){
    var id = episodeId(), next = nextEpisode();
    if (!next || nextUpFor === id) return;
    nextUpFor = id;
    try { localStorage.setItem('__ftv_title_' + next.id, cleanTitle(next.title)); } catch (e) {}
    recordNextUp({ path: '/episodes/' + next.id, title: cleanTitle(next.title),
                   thumb: ftThumb(next.id) });
  }
  function onEpisodeEnded(){
    var id = episodeId();
    try { if (id) localStorage.removeItem('__ftv_pos_' + id); } catch (e) {}
    if (id) removeRecent('/episodes/' + id);
    queueFishtankNextUp();
    var next = nextEpisode();
    if (!next || nextTimer) return;
    if (!nextOverlay) {
      // Same look as mde's own card (restyled in siteCss).
      nextOverlay = document.createElement('div');
      nextOverlay.id = '__ftv_next';
      nextOverlay.style.cssText = 'position:fixed;right:4%;bottom:16%;z-index:2147483647;width:340px;' +
        'padding:14px;border-radius:10px;background:rgba(0,0,0,.85);box-shadow:0 4px 18px rgba(0,0,0,.6);' +
        'color:#fff;font:600 16px/1.3 sans-serif;';
      var label = document.createElement('div');
      label.style.cssText = 'margin-bottom:8px;';
      var img = document.createElement('img');
      img.src = ftThumb(next.id);
      img.style.cssText = 'display:block;width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:6px;background:#111;';
      img.onerror = function(){ img.style.display = 'none'; };
      var title = document.createElement('div');
      title.style.cssText = 'margin-top:8px;font-size:18px;';
      title.textContent = next.title.replace(/\.(mp4|mov|mkv|webm)$/i, '');   // some titles carry the file extension
      nextOverlay.appendChild(label);
      nextOverlay.appendChild(img);
      nextOverlay.appendChild(title);
      document.body.appendChild(nextOverlay);
      nextOverlay.__label = label;
    }
    var n = 10;
    var tick = function(){
      nextOverlay.__label.innerHTML = 'Up next in ' + n + ' <span style="opacity:.7">\u00b7 Back to cancel</span>';
      if (n-- <= 0) {
        cancelNext();
        try { localStorage.setItem('__ftv_title_' + next.id, cleanTitle(next.title)); } catch (e) {}
        // A queued episode brings its own season, for autoplay after it.
        if (next.row && next.row.length > 1) {
          try { sessionStorage.setItem('__ftv_queue', JSON.stringify(next.row)); } catch (e) {}
        }
        window.__ftvGo('/episodes/' + next.id, { title: cleanTitle(next.title), thumb: ftThumb(next.id) });
        return;
      }
      nextTimer = setTimeout(tick, 1000);
    };
    tick();
  }
  function cancelNext(){
    if (!nextTimer && !nextOverlay) return false;
    if (nextTimer) { clearTimeout(nextTimer); nextTimer = null; }
    if (nextOverlay) { nextOverlay.remove(); nextOverlay = null; }
    return true;
  }

  // ---- Queue (both sites, from the phone remote) -----------------------
  // Episodes queued on the phone play next, ahead of autoplay's own pick:
  // fishtank's countdown takes the first one (nextEpisode), and mde's site
  // is handed it as the answer to its /videos/next request (below), so its
  // own up-next card plays it. An entry comes off when its page loads,
  // however it got there. entry: { path, title, series, thumb, dur, video? }
  // (video: mde's API object for it, which its up-next card needs).
  var PLAYQ_KEY = '__ftv_playqueue';
  function loadPlayQueue(){
    try { return JSON.parse(localStorage.getItem(PLAYQ_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function savePlayQueue(q){
    try { localStorage.setItem(PLAYQ_KEY, JSON.stringify(q.slice(0, 50))); } catch (e) {}
  }
  (function(){
    var q = loadPlayQueue(), left = q.filter(function(x){ return x.path !== location.pathname; });
    if (left.length !== q.length) savePlayQueue(left);
  })();
  // What fishtank will autoplay after this episode: the rest of the row it
  // was opened from (see rememberQueue).
  function fishtankAutoNext(){
    var id = episodeId(), q = [], out = [];
    // After the queue, autoplay carries on through the last queued episode's
    // season (it brings its row), else the one playing now.
    var pq = loadPlayQueue(), last = pq[pq.length - 1];
    var lm = last && /^\/episodes\/([0-9a-f-]{36})$/.exec(last.path);
    if (lm && last.row && last.row.length) { id = lm[1]; q = last.row; }
    if (!id) return out;
    if (!q.length) try { q = JSON.parse(sessionStorage.getItem('__ftv_queue') || '[]'); } catch (e) {}
    for (var i = 0; i < q.length; i++) {
      if (q[i].id !== id) continue;
      for (var j = i + 1; j < q.length && out.length < 60; j++) {
        out.push({ path: '/episodes/' + q[j].id, title: cleanTitle(q[j].title),
                   thumb: ftThumb(q[j].id) });
      }
      break;
    }
    return out;
  }
  // op: 'list' | 'add' (to the end) | 'next' (to the front) | 'remove' | 'top'
  window.__ftvQueue = function(op, arg){
    var q = loadPlayQueue();
    if (op === 'add' || op === 'next') {
      if (!arg || !arg.path) return 'false';
      q = q.filter(function(x){ return x.path !== arg.path; });
      if (op === 'add') q.push(arg); else q.unshift(arg);
      savePlayQueue(q);
    } else if (op === 'clear') {
      savePlayQueue([]);
    } else if (op === 'unshuffle') {
      try { sessionStorage.removeItem(SHUFFLE_KEY); } catch (e) {}
    } else if (op === 'move') {
      // arg: { path, to } -- dragged to position 'to' on the phone.
      var it = q.filter(function(x){ return x.path === (arg && arg.path); })[0];
      if (it) {
        q = q.filter(function(x){ return x !== it; });
        q.splice(Math.max(0, Math.min(q.length, +arg.to || 0)), 0, it);
        savePlayQueue(q);
      }
    } else if (op === 'remove') {
      savePlayQueue(q.filter(function(x){ return x.path !== arg; }));
    } else if (op === 'top') {
      var hit = q.filter(function(x){ return x.path === arg; });
      savePlayQueue(hit.concat(q.filter(function(x){ return x.path !== arg; })));
    }
    var list = loadPlayQueue().map(function(x){
      return { path: x.path, title: x.title, series: x.series, thumb: x.thumb, dur: x.dur };
    });
    var st = shuffleState();
    var shuffle = st && st.path === location.pathname ? { tag: st.tag, name: seriesNames[st.tag] || st.tag,
      next: (st.next || []).map(function(v){
        return { path: epPath(v), title: cleanTitle(v.title), series: v.series_name || '', thumb: v.small_thumbnail || v.thumbnail || '', dur: v.duration || 0 };
      }) } : null;
    if (st && st.path === location.pathname && !seriesNames[st.tag]) seriesArt(st.tag);
    return JSON.stringify({ queue: list, shuffle: shuffle,
                            auto: location.host.indexOf('mde.tv') >= 0 ? null : fishtankAutoNext() });
  };

  // ---- Continue watching (both sites) ---------------------------------
  // Part-watched episodes, most recent first, as a row at the top of the
  // page you land on -- mde's homepage, fishtank's Episodes page -- so
  // something started earlier is one press away. Kept in the site's
  // localStorage on this TV; an episode drops off once finished.
  var RECENT_KEY = '__ftv_recent', RECENT_MAX = 12;
  function loadRecent(){
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function saveRecent(list){
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); } catch (e) {}
  }
  function removeRecent(path){
    saveRecent(loadRecent().filter(function(x){ return x.path !== path; }));
  }
  // Removing an entry by hand: from the TV's Menu (the card the cursor is
  // on, see __ftvFocusedRecent) or from the phone remote.
  // The card next to the one being removed, in its own row (else the one
  // before it): where the cursor goes, instead of whatever ends up under
  // the removed card's old place (often the row below).
  function rowNeighbour(path){
    var a = cur && cur.closest && cur.closest('a[href]');
    if (!a && cur && cur.closest) { var w0 = cur.closest('li, [class*="_continue"]'); a = w0 && w0.querySelector('a[href]'); }
    if (!a || a.getAttribute('href') !== path) return null;
    var w = a.closest('li, [class*="_continue"]') || a;
    var pick = function(from, dir){
      for (var s = from[dir]; s; s = s[dir]) {
        var l = s.matches && s.matches('a[href]') ? s : s.querySelector && s.querySelector('a[href]');
        if (l && l.getAttribute('href') !== path && s.style.display !== 'none' && l.getClientRects().length) return l;
      }
      return null;
    };
    return pick(w, 'nextElementSibling') || pick(w, 'previousElementSibling');
  }
  window.__ftvRecentRemove = function(path){
    var nb = rowNeighbour(path);
    setTimeout(function(){
      if (!nb || !document.contains(nb) || !nb.getClientRects().length) return;
      if (cur && cur !== nb && document.contains(cur) && cur.getClientRects().length && !(cur.closest && cur.closest('a[href="' + path + '"]'))) return;
      dirty = true;
      mark(nb);
    }, 60);
    var gone = loadRecent().filter(function(x){ return x.path === path; })[0];
    removeRecent(path);
    dismiss(path);   // and never offer it as "On another device"
    if (location.host.indexOf('mde.tv') >= 0 && !(gone && gone.next)) {
      if (siteRemove(path)) { /* the site's own x and confirmation do it */ }
      else if (gone && gone.id) resetAccountProgress(gone.id, gone.dur, path);
      else {
        // Not in the app's copy yet (a card of the site's own row): look it up.
        var tag = (/^\/series\/[^/]+\/([^/?#]+)/.exec(path) || [])[1];
        if (tag) videoInfo(tag).then(function(v){ if (v && v.id) resetAccountProgress(v.id, v.duration, path); });
      }
      // The site's own card goes from its row straight away (hidden, not
      // removed: React owns that list), and the site is nudged to refetch it.
      var ul = mdeSiteRow();
      if (ul) [].forEach.call(ul.querySelectorAll('a[href="' + path + '"]'), function(a){ var li = a.closest('li, [class*="_continue"]'); if (li) li.style.display = 'none'; });
      dirty = true;
      setTimeout(function(){ try { window.dispatchEvent(new Event('focus')); } catch (e) {} }, 1500);
    }
    recentSig = '';
    try { renderRecent(); } catch (e) {}
    return 'ok';
  };
  window.__ftvFocusedRecent = function(){
    var a = cur && cur.closest && cur.closest('#__ftv_recent_row a[href], [data-ftv-upnext] a[href]');
    // mde's own Continue watching cards too (they can be removed now).
    if (!a && cur && cur.closest && location.host.indexOf('mde.tv') >= 0) {
      var ul = mdeSiteRow(), b = ul && cur.closest('a[href]');
      if (b && ul.contains(b)) a = b;
    }
    return a ? a.getAttribute('href') : '';
  };
  // entry: { path, title, thumb, t, dur } (seconds)
  function recordRecent(entry){
    if (!entry || !entry.path || !(entry.dur > 60)) return;
    if (entry.t > entry.dur - 30) { removeRecent(entry.path); return; }   // finished
    if (entry.t < 15) return;                                           // barely started
    var list = loadRecent().filter(function(x){ return x.path !== entry.path; });
    entry.ts = Date.now();
    list.unshift(entry);
    saveRecent(list);
  }
  function cleanTitle(t){
    return String(t || '').replace(/\s+/g, ' ').trim().replace(/\.(mp4|mov|mkv|webm)$/i, '');
  }

  // Finishing an episode puts the next one at the front of the row, marked
  // "Up next" instead of a progress bar; once it's started it's an ordinary
  // part-watched entry. entry: { path, title, thumb, series } -- no times.
  function recordNextUp(entry){
    if (!entry || !entry.path) return;
    var list = loadRecent().filter(function(x){ return x.path !== entry.path; });
    entry.next = true;
    entry.t = 0;
    entry.ts = Date.now();
    list.unshift(entry);
    saveRecent(list);
  }

  // ---- Continue watching from the account (mde) ----------------------
  // mde saves where you are in each episode to the account (since Nov 2026:
  // its player PUTs /v1/playback-progress/video/<id> every 30s and resumes
  // from it on any device), and GET /v1/playback-progress lists the
  // unfinished ones, newest first -- the site's own "Continue watching and
  // listening" row, which the TV shows as it is. The same list is kept in
  // __ftv_recent for the phone's Continue watching (the TV's own entries
  // only fill in until then, or when it can't be reached or signed out),
  // with "Up next" cards added, since the account doesn't do those.
  // Removing an entry deletes it from the account's list (resetAccountProgress,
  // the site's own ✕ route). The dismissal also hides it here in case that
  // fails, until it's watched again.
  var DISMISSED_KEY = '__ftv_dismissed';
  // Before removing was possible, the phone's x only hid entries, which are
  // still on the account: start clean once so the phone matches it again.
  try {
    if (location.host.indexOf('mde.tv') >= 0 && !localStorage.getItem('__ftv_dismiss_v2')) {
      localStorage.removeItem(DISMISSED_KEY);
      localStorage.setItem('__ftv_dismiss_v2', '1');
    }
  } catch (e) {}
  function dismissedAt(){
    var out = {}, l = [];
    try { l = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '[]') || []; } catch (e) {}
    l.forEach(function(x){ if (x && x.path) out[x.path] = x.at || 0; });
    return out;
  }
  function dismiss(path){
    var d = dismissedAt();
    d[path] = Date.now();
    var l = Object.keys(d).map(function(p){ return { path: p, at: d[p] }; })
      .sort(function(x, y){ return y.at - x.at; }).slice(0, 50);
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(l)); } catch (e) {}
  }
  // Takes an episode off the account's Continue watching for real, the way
  // the site's own ✕ does: DELETE /v1/playback-progress/video/<id>. If that
  // isn't there (404/405, an older site), it falls back to what the player
  // does: open a playback session, then PUT position 0 and completed false,
  // which also drops the entry without marking it watched. Either way the
  // resume point is lost. Best effort: if both fail, the dismissal above
  // still hides it here.
  // The DELETE exactly as the site's own client sends it (an XHR with its
  // Accept header): fetch()'s DELETE got 409 for every entry on 2026-11-11
  // while the site's own x got 204 for the same ones.
  function siteDelete(url){
    return new Promise(function(res){
      var x = new XMLHttpRequest();
      x.open('DELETE', url);
      x.withCredentials = true;
      x.setRequestHeader('Accept', 'application/json, text/plain, */*');
      x.onloadend = function(){ res({ ok: x.status >= 200 && x.status < 300, status: x.status }); };
      x.send();
    });
  }
  // The site's own way, when its card is on the page: its x (hidden on the
  // TV) and the Remove in its confirmation, the dialog kept out of sight.
  var quietRemove = false;
  function siteRemove(path){
    var row = location.pathname === '/' && mdeSiteRow();
    var a = row && row.querySelector('a[href="' + path + '"]');
    var x = a && a.closest('[class*="_continue"]') && a.closest('[class*="_continue"]').querySelector('button[class*="_remove"]');
    if (!x) return false;
    quietRemove = true;
    document.documentElement.classList.add('__ftv_quietrm');
    x.click();
    var tries = 0;
    (function confirm(){
      var m = document.querySelector('[class*="_modalContainer"], [role="dialog"]');
      var yes = m && [].filter.call(m.querySelectorAll('button'), function(b){ return /^remove$/i.test(b.textContent.trim()); })[0];
      if (yes) yes.click();
      if (!yes && ++tries < 20) { setTimeout(confirm, 100); return; }
      setTimeout(function(){ quietRemove = false; document.documentElement.classList.remove('__ftv_quietrm'); }, 400);
    })();
    return true;
  }
  function resetAccountProgress(id, dur, path){
    if (location.host.indexOf('mde.tv') < 0 || !id) return;
    var url = 'https://api.mde.tv/v1/playback-progress/video/' + encodeURIComponent(id);
    var json = { 'Content-Type': 'application/json' };
    siteDelete(url)
      .then(function(r){
        if (r.ok) return;
        // 409: mde refuses for now. Keep trying in the background (and
        // through the site's own x, next time its card is on the page).
        if (r.status === 409) { pendingRemoval(id, path); return; }
        if (r.status !== 404 && r.status !== 405) throw new Error(r.status);
        return fetch(url + '/session', { method: 'POST', credentials: 'include', headers: json, body: '{}' })
          .then(function(r2){ if (!r2.ok) throw new Error(r2.status); return r2.json(); })
          .then(function(s){
            if (!s || !s.sessionId) return;
            return fetch(url, { method: 'PUT', credentials: 'include', headers: json,
              body: JSON.stringify({ sessionId: s.sessionId, sequence: 1, position: 0,
                                     duration: dur || (s.progress && s.progress.duration) || 0, completed: false }) });
          });
      }).then(function(){ accountSynced = 0; }).catch(function(){});
  }
  // Removals the account refused for now: retried every minute while the
  // entry is still there, for up to an hour (kept across app restarts).
  var RM_KEY = '__ftv_rm_pending';
  function loadRm(){ try { return JSON.parse(localStorage.getItem(RM_KEY)) || {}; } catch (e) { return {}; } }
  function saveRm(o){ try { localStorage.setItem(RM_KEY, JSON.stringify(o)); } catch (e) {} }
  function pendingRemoval(id, path){ var o = loadRm(); if (!o[id]) o[id] = path ? { at: Date.now(), path: path } : Date.now(); saveRm(o); }
  function rmAt(v){ return typeof v === 'object' && v ? v.at : v; }
  function flushRemovals(){
    var o = loadRm(), ids = Object.keys(o);
    if (!ids.length || location.host.indexOf('mde.tv') < 0) return;
    fetch('https://api.mde.tv/v1/playback-progress', { credentials: 'include' })
      .then(function(r){ if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(j){
        var there = {};
        (j && j.items || []).forEach(function(i){ there[i.itemId] = 1; });
        ids.forEach(function(id){
          if (!there[id] || Date.now() - rmAt(o[id]) > 3600000) { delete o[id]; return; }   // gone, or give up
          if (o[id] && o[id].path && siteRemove(o[id].path)) return;   // the site's own x (it refetches its row)
          siteDelete('https://api.mde.tv/v1/playback-progress/video/' + encodeURIComponent(id))
            .then(function(r){
              if (!r.ok) return;
              var p = loadRm(); delete p[id]; saveRm(p);
              accountSynced = 0;
              try { window.dispatchEvent(new Event('focus')); } catch (e) {}   // site refetches its row
            }).catch(function(){});
        });
        saveRm(o);
      }).catch(function(){});
  }
  if (location.host.indexOf('mde.tv') >= 0) { setTimeout(flushRemovals, 5000); setInterval(flushRemovals, 60000); }
  var accountSynced = 0, accountTs = {};
  // Removed here, but the account refuses to drop it (DELETE answers 409 --
  // seen 2026-11-11 for every entry, the site's own x included): the site's
  // row keeps drawing it from the account. Its card stays hidden here until
  // the account lets go of it, or it's watched again (updated since).
  function hideRemovedCards(){
    if (location.host.indexOf('mde.tv') < 0 || location.pathname !== '/') return;
    var row = mdeSiteRow();
    if (!row) return;
    var gone = dismissedAt();
    [].forEach.call(row.children, function(c){
      if (c.hasAttribute('data-ftv-upnext')) return;
      var a = c.querySelector('a[href]');
      if (!a) return;
      var at = gone[a.getAttribute('href')];
      var hide = !!at && !(accountTs[a.getAttribute('href')] > at);
      if (hide && c.style.display !== 'none') { c.style.display = 'none'; c.setAttribute('data-ftv-hid', '1'); dirty = true; }
      else if (!hide && c.hasAttribute('data-ftv-hid')) { c.style.display = ''; c.removeAttribute('data-ftv-hid'); dirty = true; }
    });
  }
  function syncAccount(){
    if (location.host.indexOf('mde.tv') < 0 || Date.now() - accountSynced < 60000) return;
    accountSynced = Date.now();
    fetch('https://api.mde.tv/v1/playback-progress', { credentials: 'include' })
      .then(function(r){ if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function(j){
        if (!j || !Array.isArray(j.items)) return;
        accountTs = {};
        j.items.forEach(function(i){
          var m = i && i.media;
          if (m && m.series_tag && m.tag) accountTs['/series/' + m.series_tag + '/' + m.tag] = Date.parse(i.updatedAt) || 0;
        });
        var gone = dismissedAt();
        var acct = j.items.filter(function(i){
          var m = i && i.media;
          if (!m || i.kind !== 'video' || !m.series_tag || !m.tag || !(i.position >= 15)) return false;   // barely started
          var at = gone['/series/' + m.series_tag + '/' + m.tag];
          return !(at && Date.parse(i.updatedAt) <= at);   // removed here, not watched since
        }).map(function(i){
          var m = i.media;
          return { id: i.itemId, path: '/series/' + m.series_tag + '/' + m.tag, title: cleanTitle(m.title),
                   series: m.series_name || '', thumb: m.small_thumbnail || m.medium_thumbnail || '',
                   t: i.position || 0, dur: i.duration || m.duration || 0, ts: Date.parse(i.updatedAt) || 0 };
        });
        var have = {};
        acct.forEach(function(x){ have[x.path] = 1; });
        var list = loadRecent(), before = JSON.stringify(list);
        // Up next cards that haven't been started yet, then the account's list.
        list = list.filter(function(x){ return x.next && !have[x.path] && !gone[x.path]; }).concat(acct);
        if (JSON.stringify(list) !== before) {
          saveRecent(list);
          recentSig = '';
          renderRecent();
        }
      }).catch(function(){});
  }

  // mde: the next episode of the same show, from the API the site's own
  // up-next card uses (for PSC, the same game's -- see pscNext). Not for
  // collections that aren't watched in order.
  var NO_NEXT_UP = ['sst', 'films', 'sequence-master', 'vlt', 'bntm', 'mde', 'music', 'xp-sound',
                    'tubi-poops', 'patina-research', 'worldcore', 'fleshsim'];
  var nextUpQueued = false;
  function queueMdeNextUp(){
    var m = /^\/series\/([^/]+)\/([^/]+)/.exec(location.pathname);
    if (nextUpQueued || !m || NO_NEXT_UP.indexOf(m[1]) >= 0) return;
    nextUpQueued = true;
    var api = 'https://api.mde.tv/v1/videos/';
    var get = function(u){ return fetch(api + u, { credentials: 'include' }).then(function(r){ return r.json(); }); };
    get(m[2]).then(function(j){
      var id = j.video && j.video.id;
      if (!id) return null;
      if (m[1] === 'pause-snack-continue') return pscNext(id);
      return get('next/' + id).then(function(n){ return n.video; });
    }).then(function(v){
      if (!v || v.series_tag !== m[1]) return;   // last episode of the show
      var entry = { path: '/series/' + v.series_tag + '/' + v.tag, title: cleanTitle(v.title),
                    series: v.series_name || '', thumb: v.small_thumbnail || v.thumbnail || '' };
      return seriesArt(v.series_tag).then(function(art){
        if (art) entry.seriesThumb = art;
        recordNextUp(entry);
      });
    }).catch(function(){});
  }
  // mde: a show's own artwork (public, no sign-in), for its Up next card.
  var seriesArtCache = {}, seriesNames = {};
  function seriesArt(tag){
    if (!seriesArtCache[tag]) seriesArtCache[tag] = fetch('https://api.mde.tv/v1/series/' + encodeURIComponent(tag))
      .then(function(r){ return r.json(); })
      .then(function(j){
        var x = j && j.series;
        if (x && x.name) seriesNames[tag] = cleanTitle(x.name);
        return (x && (x.medium_thumbnail || x.small_thumbnail || x.thumbnail)) || '';
      })
      .catch(function(){ return ''; });
    return seriesArtCache[tag];
  }
  // Up next entries saved before they carried the show's artwork get it.
  var artFilled = {};
  function fillSeriesArt(list){
    list.forEach(function(x){
      var m = x.next && !x.seriesThumb && /^\/series\/([^/]+)\//.exec(x.path);
      if (!m || artFilled[x.path]) return;
      artFilled[x.path] = 1;
      seriesArt(m[1]).then(function(art){
        if (!art) return;
        var l = loadRecent(), hit = false;
        l.forEach(function(y){ if (y.path === x.path && !y.seriesThumb) { y.seriesThumb = art; hit = true; } });
        if (hit) { saveRecent(l); recentSig = ''; try { renderRecent(); } catch (e) {} }
      });
    });
  }

  // mde: its player is the page's own <video>; title and thumbnail come
  // from the page's og: tags (episode pages are full page loads).
  var lastRecentSave = 0;
  document.addEventListener('timeupdate', function(e){
    if (location.host.indexOf('mde.tv') < 0 || e.target !== trackedVideo || !isEpisodePath(location.pathname)) return;
    var now = Date.now();
    if (now - lastRecentSave < 5000) return;
    lastRecentSave = now;
    var og = function(k){ var m = document.querySelector('meta[property="og:' + k + '"]'); return m ? m.content : ''; };
    var crumb = document.querySelector('a[href="/series/' + location.pathname.split('/')[2] + '"]');
    recordRecent({ path: location.pathname,
                   series: crumb ? cleanTitle(crumb.textContent) : '',
                   title: cleanTitle((og('title') || document.title).replace(/\s*\|\s*MDE\.tv\s*$/i, '')),
                   thumb: og('image') || trackedVideo.poster || '',
                   t: trackedVideo.currentTime, dur: trackedVideo.duration });
    if (trackedVideo.duration > 60 && trackedVideo.currentTime > trackedVideo.duration - 30) queueMdeNextUp();
  }, true);
  document.addEventListener('ended', function(e){
    if (location.host.indexOf('mde.tv') < 0 || e.target !== trackedVideo || !isEpisodePath(location.pathname)) return;
    removeRecent(location.pathname);
    queueMdeNextUp();
  }, true);

  // Where the row goes on the current page, or null. Not on mde, mostly:
  // its homepage has its own "Continue watching and listening" row, from
  // the same account list (see syncAccount), so the TV uses that one, with
  // the Up next cards added to the front of it (injectUpNext).
  function recentSlot(){
    if (location.host.indexOf('mde.tv') >= 0) {
      // ...except for Up next cards when nothing is part-watched: then the
      // site shows no row of its own, so they get a row of ours.
      if (location.pathname !== '/' || mdeSiteRow() || loadRecent().some(function(x){ return !x.next; })) return null;
      return document.querySelector('main [class*="_rows"]');
    }
    if (location.pathname === '/episodes' && !location.search) {
      return document.querySelector('div.flex.flex-col.gap-5.mb-5');
    }
    return null;
  }

  // The row is built by cloning one of the site's own rows and cards as a
  // template (mde: its "New" row; fishtank: a single-tab row like
  // Off-Season), so it has each site's own fonts, colours and card style
  // and keeps up with their redesigns. Falls back to a plain row if no
  // template is found.
  var recentSig = '';

  function progressBar(frac){
    var bar = document.createElement('div');
    bar.style.cssText = 'position:relative;z-index:2;height:4px;margin-top:-4px;width:100%;' +
      'background:rgba(255,255,255,.35);border-radius:0 0 6px 6px;overflow:hidden;';
    var fill = document.createElement('div');
    fill.style.cssText = 'height:100%;background:__FTV_ACCENT_HEX__;width:' +
      Math.max(2, Math.min(100, frac * 100)) + '%;';
    bar.appendChild(fill);
    return bar;
  }

  // Along the bottom of a card's thumbnail: how far in, or "Up next".
  function cardStrip(x){
    if (!x.next) return progressBar(x.t / x.dur);
    var tag = document.createElement('div');
    tag.textContent = 'UP NEXT';
    tag.style.cssText = 'position:relative;z-index:2;height:22px;margin-top:-22px;width:100%;box-sizing:border-box;' +
      'padding:0 8px;background:rgba(0,0,0,.75);color:__FTV_ACCENT_HEX__;font:700 13px/22px sans-serif;' +
      'letter-spacing:1px;border-radius:0 0 6px 6px;';
    return tag;
  }

  function buildMdeRow(slot, list){
    var tpl = null, secs = slot.querySelectorAll('section');
    for (var i = 0; i < secs.length; i++) {
      var lab = secs[i].querySelector('[class*="_label"]');
      if (lab && /^\s*new\s*$/i.test(lab.textContent) && secs[i].querySelector('a[class*="_tile"]')) { tpl = secs[i]; break; }
    }
    if (!tpl) return null;
    var row = tpl.cloneNode(true);
    row.style.order = '-1';
    row.querySelectorAll('[class*="_slideButton"]').forEach(function(b){ b.remove(); });
    var label = row.querySelector('[class*="_label"]');
    (label.querySelector('span') || label).textContent = 'Continue watching';
    var card = row.querySelector('a[class*="_tile"]');
    var box = card.parentElement;
    card = card.cloneNode(true);
    card.classList.remove('__ftv_focus');
    card.removeAttribute('style');
    card.removeAttribute('data-ftv');
    while (box.firstChild) box.removeChild(box.firstChild);
    list.forEach(function(x){
      var c = card.cloneNode(true);
      c.href = x.path;
      c.setAttribute('aria-label', (x.series ? x.series + ', ' : '') + (x.title || ''));
      c.addEventListener('click', function(e){
        e.preventDefault();
        window.__ftvGo(x.path, { title: x.title, series: x.series, thumb: x.thumb });
      });
      c.querySelectorAll('[class*="_duration"], [class*="_badge"], [class*="_bar"], [class*="_posted"]').forEach(function(w){ w.remove(); });
      var img = c.querySelector('img');
      if (img) { img.src = x.thumb || ''; img.removeAttribute('srcset'); img.loading = 'eager'; }
      var series = c.querySelector('[class*="_meta"]');
      if (series) { if (x.series) series.textContent = x.series; else series.textContent = ''; }
      var title = c.querySelector('[class*="_name"]');
      if (title) { title.textContent = x.title || 'Untitled'; title.removeAttribute('title'); }
      if (img) img.insertAdjacentElement('afterend', cardStrip(x));
      box.appendChild(c);
    });
    return row;
  }

  function buildFishtankRow(slot, list){
    var tpl = null, rows = slot.children;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r.id === '__ftv_recent_row' || getComputedStyle(r).display === 'none') continue;
      var tabs = r.firstElementChild && r.firstElementChild.children;
      var card = r.querySelector('li a[href^="/episodes/"]');
      if (card && !/400px/.test(card.className) && tabs && tabs.length <= 2) { tpl = r; break; }
    }
    if (!tpl) return null;
    var row = tpl.cloneNode(true);
    row.style.order = '-1';
    var head = row.firstElementChild;
    var tab = head && head.firstElementChild;
    if (tab) tab.textContent = 'Continue Watching';
    if (head) head.querySelectorAll('a').forEach(function(a){ a.remove(); });
    var li = row.querySelector('li');
    var ul = li.parentElement;
    // The site's carousel is driven by its own script (which isn't attached
    // to this copy): show the list and let it scroll natively instead.
    ul.style.opacity = '1';
    ul.style.transform = 'none';
    ul.style.width = 'max-content';
    ul.style.maxWidth = 'none';
    var region = ul.parentElement;
    region.style.overflowX = 'auto';
    region.style.scrollbarWidth = 'none';
    while (ul.firstChild) ul.removeChild(ul.firstChild);
    list.forEach(function(x, n){
      var c = li.cloneNode(true);
      c.setAttribute('aria-posinset', String(n + 1));
      c.setAttribute('aria-setsize', String(list.length));
      var a = c.querySelector('a');
      a.href = x.path;
      var img = a.querySelector('img');
      if (img) { img.src = x.thumb || ''; img.removeAttribute('srcset'); img.loading = 'eager'; }
      var leaves = [].filter.call(a.querySelectorAll('div'), function(d){ return !d.children.length && d.textContent.trim(); });
      if (leaves.length) {
        leaves[0].textContent = x.title || 'Episode';
        leaves[0].style.lineHeight = '1.4';   // as on the site's cards; else g and y are cut off
      }
      for (var k = 1; k < leaves.length; k++) leaves[k].remove();
      if (img) img.insertAdjacentElement('afterend', cardStrip(x));
      ul.appendChild(c);
    });
    return row;
  }

  function buildPlainRow(list){
    var row = document.createElement('div');
    row.style.cssText = 'order:-1;margin:0 0 18px;';
    var head = document.createElement('div');
    head.style.cssText = 'color:#fff;font-weight:700;font-size:20px;margin:0 0 10px 2px;';
    head.textContent = 'Continue watching';
    var track = document.createElement('div');
    track.style.cssText = 'display:flex;gap:14px;overflow-x:auto;padding:4px 2px 8px;scrollbar-width:none;';
    list.forEach(function(x){
      var a = document.createElement('a');
      a.href = x.path;
      a.style.cssText = 'flex:0 0 220px;display:block;color:#fff;text-decoration:none;';
      var img = document.createElement('div');
      img.style.cssText = 'width:220px;aspect-ratio:16/9;border-radius:8px;background:#111 center/cover no-repeat;' +
        (x.thumb ? 'background-image:url("' + x.thumb + '");' : '');
      var title = document.createElement('div');
      title.style.cssText = 'margin-top:6px;font-size:14px;';
      title.textContent = x.title || 'Untitled';
      a.appendChild(img);
      a.appendChild(cardStrip(x));
      a.appendChild(title);
      track.appendChild(a);
    });
    row.appendChild(head);
    row.appendChild(track);
    return row;
  }

  // mde's own Continue watching list (the <ul> under its "Continue watching
  // and listening" heading), or null.
  function mdeSiteRow(){
    var hs = document.querySelectorAll('section h2');
    for (var i = 0; i < hs.length; i++) {
      if (!/continue watching/i.test(hs[i].textContent) || hs[i].closest('#__ftv_recent_row')) continue;
      var sec = hs[i].parentElement;
      return sec.querySelector('[class*="_strip"]') || sec.querySelector('ul');
    }
    return null;
  }
  // mde: an Up next card -- the show's artwork, "UP NEXT", the episode's
  // title; Select plays it -- at the front of the site's own row, made from
  // a copy of one of its cards. The site's React owns that list, so its own
  // cards are never touched: ours are only ever added and removed.
  function upNextCard(tpl, x){
    var li = tpl.cloneNode(true);
    li.setAttribute('data-ftv-upnext', '1');
    li.querySelectorAll('.__ftv_focus').forEach(function(e){ e.classList.remove('__ftv_focus'); });
    var a = li.querySelector('a[href]');
    a.href = x.path;
    a.classList.remove('__ftv_focus');
    a.removeAttribute('data-ftv');
    a.setAttribute('aria-label', 'Up next: ' + (x.series ? x.series + ', ' : '') + (x.title || ''));
    a.addEventListener('click', function(e){
      e.preventDefault();
      window.__ftvGo(x.path, { title: x.title, series: x.series, thumb: x.seriesThumb || x.thumb });
    });
    // The copied "x" (the site's has no handler on a copy): drops this card.
    li.querySelectorAll('button').forEach(function(b){
      if (!/^Remove /i.test(b.getAttribute('aria-label') || '')) return;
      b.setAttribute('aria-label', 'Remove ' + (x.title || 'next episode') + ' from Continue Watching');
      b.disabled = false;
      b.addEventListener('click', function(e){
        e.preventDefault(); e.stopPropagation();
        window.__ftvRecentRemove(x.path);
      });
    });
    var img = li.querySelector('img');
    if (img) { img.src = x.seriesThumb || x.thumb || ''; img.removeAttribute('srcset'); img.loading = 'eager'; }
    li.querySelectorAll('progress, [class*="_bar"], [class*="_duration"]').forEach(function(p){ p.remove(); });
    li.removeAttribute('style');
    var set = function(sel, t){ var e = li.querySelector(sel); if (e) e.textContent = t; };
    set('[class*="_meta"], [class*="_series"]', x.series || '');
    set('[class*="_name"], [class*="_title"]', x.title || 'Next episode');
    var rem = li.querySelector('[class*="_remaining"]');
    if (rem) { rem.textContent = 'Up next'; rem.style.color = '__FTV_ACCENT_HEX__'; }
    var th = li.querySelector('[class*="_frame"], [class*="_thumbnail"]') || (img && img.parentElement);
    if (th) {
      if (getComputedStyle(th).position === 'static') th.style.position = 'relative';
      // An "UP NEXT" badge styled as the site's own WATCHED badge (copied:
      // its class only applies inside the site's own cards), top-left since
      // the x sits top-right.
      var tag = document.createElement('div');
      tag.style.cssText = 'position:absolute;top:0;left:0;z-index:2;margin:4px;height:19px;display:flex;align-items:center;gap:2px;' +
        'padding:0 4px 0 2px;border-radius:2px;background:rgba(37,255,6,.25);border:1px solid rgba(37,255,6,.5);color:#25FF06;' +
        'font:400 14px "FFGothic OneTwo Condensed",sans-serif;text-transform:uppercase;';
      tag.innerHTML = '<svg viewBox="0 0 512 512" width="12" height="12" fill="currentColor"><path d="M144 96v320l256-160z"/></svg>Up next';
      th.appendChild(tag);
    }
    return li;
  }
  function injectUpNext(){
    var ul = mdeSiteRow();
    if (!ul) return;
    // The site puts Continue watching after New and Popular; on the TV it
    // goes straight under the Spotlight (first in its flex column).
    var sec = ul.closest('section');
    if (sec && sec.parentElement && getComputedStyle(sec.parentElement).display === 'flex' && sec.style.order !== '-1') {
      sec.style.order = '-1';
      dirty = true;
    }
    var ups = loadRecent().filter(function(x){ return x.next; });
    var mine = ul.querySelectorAll('[data-ftv-upnext]');
    var sig = JSON.stringify(ups.map(function(x){ return [x.path, x.seriesThumb || x.thumb]; }));
    if (ul.__ftvUpSig === sig && mine.length === ups.length && (!mine.length || ul.firstElementChild === mine[0])) return;
    var tpl = null;
    for (var i = 0; i < ul.children.length && !tpl; i++) {
      var c = ul.children[i];
      if (!c.hasAttribute('data-ftv-upnext') && c.querySelector('a[href]')) tpl = c;
    }
    if (!tpl) return;
    mine.forEach(function(li){ li.remove(); });   // ours, never the site's
    for (var j = ups.length - 1; j >= 0; j--) ul.insertBefore(upNextCard(tpl, ups[j]), ul.firstChild);
    ul.__ftvUpSig = sig;
    dirty = true;
  }

  function renderRecent(){
    if (location.host.indexOf('mde.tv') >= 0 && location.pathname === '/') {
      fillSeriesArt(loadRecent());
      injectUpNext();
    }
    var slot = recentSlot();
    var row = document.getElementById('__ftv_recent_row');
    var list = slot ? loadRecent() : [];
    if (location.host.indexOf('mde.tv') >= 0) {
      list = list.map(function(x){ var y = {}; for (var k in x) y[k] = x[k]; if (x.seriesThumb) y.thumb = x.seriesThumb; return y; });
    }
    if (!slot || !list.length) { if (row) row.remove(); recentSig = ''; return; }
    // Entries saved with a guessed fishtank thumbnail get the real one.
    list.forEach(function(x){
      var m = ftThumbs && /^\/episodes\/([0-9a-f-]{36})$/.exec(x.path);
      if (m && ftThumbs[m[1]]) x.thumb = ftThumbs[m[1]];
    });
    var sig = JSON.stringify(list.map(function(x){ return [x.path, Math.round(x.t / 30)]; }));
    // Up to date -- unless it's the plain fallback, which is swapped for the
    // themed version as soon as the site's own rows have rendered.
    if (row && row.parentElement === slot && sig === recentSig && !row.__ftvPlain) return;
    var built = null;
    try {
      built = location.host.indexOf('mde.tv') >= 0 ? buildMdeRow(slot, list) : buildFishtankRow(slot, list);
    } catch (e) { built = null; }
    if (!built) {
      // Template not rendered yet: try again on a later tick rather than
      // flash a plain row that gets replaced a moment later.
      if ((!row || (row.__ftvPlain && sig !== recentSig)) && document.readyState === 'complete' && slot.children.length > 2) {
        built = buildPlainRow(list);
        built.__ftvPlain = true;
      } else return;
    }
    if (row) row.remove();
    recentSig = sig;
    built.id = '__ftv_recent_row';
    slot.insertBefore(built, slot.firstElementChild);
  }

  // ---- Pause Snack Continue by game (mde) -----------------------------
  // PSC is one long list of 130+ episodes across a dozen games. On its
  // series page the site's list is hidden and replaced with one row per
  // game (newest game first, episodes Ep. 1 onwards), built from the
  // series API in a single request and from clones of the site's own
  // card. Titles that aren't "<Game> - Ep. N" go in a Specials row.
  var PSC_PATH = '/series/pause-snack-continue';
  var pscVideos = null, pscLoading = false, pscSig = '';

  function pscGame(title){
    var t = String(title).replace(/^\s*(Scary Mondays|PSC Wildcard Wednesday)\s*:\s*/i, '');
    var m = /^(.*?)\s*[-–—]\s*Ep\.?\s*(\d+)/i.exec(t);
    return m ? { game: m[1].trim(), ep: +m[2] } : { game: 'Specials', ep: 0 };
  }
  function fmtDuration(s){
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return (h ? h + 'h ' : '') + m + 'm';
  }

  function loadPsc(){
    if (pscVideos || pscLoading) return;
    // The API caps pageSize at 200 (pages count from 0).
    pscLoading = true;
    var got = [];
    var page = function(p){
      return fetch('https://api.mde.tv/v1/series/pause-snack-continue/videos?page=' + p + '&pageSize=200', { credentials: 'include' })
        .then(function(r){ return r.json(); })
        .then(function(j){
          got = got.concat(j.videos || []);
          if (j.videos && j.videos.length && got.length < j.total && p < 10) return page(p + 1);
        });
    };
    page(0)
      .then(function(){ pscVideos = got.filter(function(v){ return !v.hidden; }); scheduleInvalidate(); })
      .catch(function(){})
      .then(function(){ pscLoading = false; });
  }

  // Games newest first (Specials last), each with its episodes Ep. 1 on.
  function pscGames(){
    var games = {}, order = [];
    pscVideos.forEach(function(v){
      var g = pscGame(v.title);
      if (!games[g.game]) { games[g.game] = { name: g.game, eps: [], latest: 0 }; order.push(games[g.game]); }
      games[g.game].eps.push({ v: v, ep: g.ep });
      games[g.game].latest = Math.max(games[g.game].latest, v.episode);
    });
    order.forEach(function(g){
      g.eps.sort(function(a, b){ return (a.ep - b.ep) || (a.v.episode - b.v.episode); });
    });
    return order.sort(function(a, b){
      if ((a.name === 'Specials') !== (b.name === 'Specials')) return a.name === 'Specials' ? 1 : -1;
      return b.latest - a.latest;
    });
  }

  // Up next stays in the same game. mde's site picks the next video by
  // asking GET /videos/next/<id>, which goes by upload order, so an
  // Oblivion episode could be followed by Outlast. The request still goes
  // out, but for a PSC episode its answer is swapped for the next episode
  // of the same game; mde's own countdown card then plays that. After a
  // game's last episode, or before the list has loaded, mde's answer is
  // left alone.
  function pscNext(id){
    if (!pscVideos) return null;
    var games = pscGames();
    for (var i = 0; i < games.length; i++) {
      if (games[i].name === 'Specials') continue;
      var eps = games[i].eps;
      for (var j = 0; j < eps.length - 1; j++) if (eps[j].v.id === id) return eps[j + 1].v;
    }
    return null;
  }
  if (location.host.indexOf('mde.tv') >= 0 && window.fetch && !window.__ftvFetchWrapped) {
    window.__ftvFetchWrapped = true;
    var fetch0 = window.fetch;
    // Resuming. mde's player asks the account where the episode was left
    // (POST .../session) but waits only 0.8s for the answer; a Fire TV
    // Stick often takes longer, most of all just after the app starts. It
    // then starts from this TV's own copy of the position, or from 0:00 if
    // the episode was watched somewhere else, and saves that over the
    // account's position. So: its 0.8s timer, set straight after the
    // request, is stretched until the request has had its full 5s; and if
    // the answer still comes late with the player at the start, the video
    // is moved to the account's position (which the player then saves).
    var sessionAsked = false, realSessions = {};
    var setTimeout0 = window.setTimeout;
    window.setTimeout = function(fn, ms){
      if (sessionAsked && ms === 800) { sessionAsked = false; arguments[1] = 6000; }
      return setTimeout0.apply(this, arguments);
    };
    var lateResume = function(pos, path){
      var tries = 0;
      (function look(){
        if (location.pathname !== path || ++tries > 80) return;
        var v = null;
        document.querySelectorAll('video').forEach(function(x){
          if (x.duration > 0 && x.readyState >= 1 && (!v || x.clientWidth > v.clientWidth)) v = x;
        });
        if (!v || pos >= v.duration - 10) { setTimeout0(look, 250); return; }
        if (v.currentTime < 20 && pos - v.currentTime > 10) { try { v.currentTime = pos; } catch (e) {} }
      })();
    };
    var sessionAnswered = function(j, took, path){
      if (!j || typeof j.sessionId !== 'string') return;
      realSessions[j.sessionId] = 1;
      var p = j.progress;
      if (took >= 700 && p && !p.completed && p.position >= 10) lateResume(p.position, path);
    };
    window.fetch = function(input, init){
      var asked = 0;
      try {
        var u = String(typeof input === 'string' ? input : (input && input.url) || '').split('?')[0];
        if (/\/v1\/playback-progress\/video\//.test(u)) {
          var session = /\/session$/.test(u);
          if (location.pathname === '/') {
            // The homepage saves nothing (the Spotlight plays there), except
            // the last save of an episode that has just been left.
            if (session) return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
            var sid = /"sessionId":"([^"]+)"/.exec(String((init && init.body) || ''));
            if (!(sid && realSessions[sid[1]])) return Promise.resolve(new Response(null, { status: 409 }));
          } else if (session) {
            asked = performance.now();
            sessionAsked = true;
            Promise.resolve().then(function(){ sessionAsked = false; });
          }
        }
      } catch (e) {}
      var res = fetch0.apply(this, arguments);
      if (asked) {
        var path = location.pathname;
        res.then(function(r){ return r.ok ? r.clone().json() : null; })
           .then(function(j){ sessionAnswered(j, performance.now() - asked, path); })
           .catch(function(){});
      }
      return res;
    };
  }
  if (location.host.indexOf('mde.tv') >= 0) {
    if (location.pathname.indexOf(PSC_PATH + '/') === 0) loadPsc();
    var xhrOpen = XMLHttpRequest.prototype.open, xhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url){
      var m = /\/videos\/next\/([0-9a-f-]{36})/.exec(String(url));
      this.__ftvNextOf = m ? m[1] : null;
      return xhrOpen.apply(this, arguments);
    };
    // The site asks just before it shows its up-next card, so an episode
    // queued from the phone mid-episode still makes it.
    var queuedNext = function(){
      var q = loadPlayQueue()[0];
      if (!(q && q.video && q.path !== location.pathname)) return null;
      var st = shuffleState();
      if (st && st.path === location.pathname) {
        try { sessionStorage.setItem(SHUFFLE_KEY, JSON.stringify({ tag: st.tag, path: q.path })); } catch (e) {}
      }
      return q.video;
    };
    XMLHttpRequest.prototype.send = function(){
      var xhr = this, next = xhr.__ftvNextOf && (queuedNext() || shuffleNext() || pscNext(xhr.__ftvNextOf));
      if (next) {
        var body = JSON.stringify({ video: next });
        Object.defineProperty(xhr, 'responseText', { get: function(){ return body; } });
        Object.defineProperty(xhr, 'response', { get: function(){ return xhr.responseType === 'json' ? JSON.parse(body) : body; } });
      }
      // Tell the app what the card will play, for if the page crashes
      // while switching to it (see onRenderProcessGone).
      if (xhr.__ftvNextOf && window.FtvApp) {
        var from = location.pathname;
        xhr.addEventListener('load', function(){
          try {
            var v = (xhr.responseType === 'json' ? xhr.response : JSON.parse(xhr.responseText)).video;
            if (v && v.series_tag && v.tag) window.FtvApp.upNext(from, '/series/' + v.series_tag + '/' + v.tag);
          } catch (e) {}
        });
      }
      return xhrSend.apply(this, arguments);
    };
  }

  // ---- Shuffle (mde) --------------------------------------------------
  // From the TV's Menu on a show's page or one of its episodes: a random
  // episode of that show, and when it ends, another (the site's /videos/next
  // answer is swapped, as for the queue). It carries on only while autoplay
  // keeps going from the shuffled episode -- opening anything else stops it.
  var SHUFFLE_KEY = '__ftv_shuffle', shuffleEps = {};
  function showTag(){
    var m = location.host.indexOf('mde.tv') >= 0 && /^\/series\/([^/]+)/.exec(location.pathname);
    return m && m[1] !== 'films' ? m[1] : '';
  }
  function showEpisodes(tag){
    if (!shuffleEps[tag]) {
      var got = [];
      var page = function(p){
        return fetch('https://api.mde.tv/v1/series/' + encodeURIComponent(tag) + '/videos?page=' + p + '&pageSize=200', { credentials: 'include' })
          .then(function(r){ return r.json(); }).then(function(j){
            got = got.concat(j.videos || []);
            if (j.videos && j.videos.length && got.length < j.total && p < 10) return page(p + 1);
          });
      };
      shuffleEps[tag] = page(0).then(function(){
        var l = got.filter(function(v){ return !v.hidden && v.tag && v.series_tag; });
        shuffleEps[tag].list = l;
        return l;
      }).catch(function(){ delete shuffleEps[tag]; return []; });
    }
    return shuffleEps[tag];
  }
  // The next shuffled episodes, picked up front so the phone can show them:
  // a random order of the show, nothing repeated, not the one playing.
  function shuffleOrder(list, avoid){
    var pool = list.filter(function(v){ return avoid.indexOf('/series/' + v.series_tag + '/' + v.tag) < 0; });
    for (var i = pool.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
    return pool.slice(0, 20);
  }
  function epPath(v){ return '/series/' + v.series_tag + '/' + v.tag; }
  function randomEpisode(list){
    var here = location.pathname, pool = list.filter(function(v){ return '/series/' + v.series_tag + '/' + v.tag !== here; });
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  }
  function shuffleState(){
    try { return JSON.parse(sessionStorage.getItem(SHUFFLE_KEY) || 'null'); } catch (e) { return null; }
  }
  // The show's name, for the Menu ("Shuffle HydeWars"), or '' off a show.
  window.__ftvShuffleName = function(){
    var tag = showTag();
    if (!tag) return '';
    if (seriesNames[tag]) return seriesNames[tag];
    seriesArt(tag);   // its full name, for next time (the page shows "HW")
    var crumb = document.querySelector('a[href="/series/' + tag + '"]');
    var name = crumb && cleanTitle(crumb.textContent);
    if (!name && location.pathname === '/series/' + tag) { var h = document.querySelector('h1'); name = h && cleanTitle(h.textContent); }
    return name || tag;
  };
  // tag: the show to shuffle (from the phone); else the one this page is about.
  window.__ftvShuffle = function(want){
    var tag = (typeof want === 'string' && /^[a-z0-9-]+$/.test(want) && want) || showTag();
    if (!tag) return 'none';
    showEpisodes(tag).then(function(list){
      var v = randomEpisode(list);
      if (!v) return;
      var path = epPath(v);
      try { sessionStorage.setItem(SHUFFLE_KEY, JSON.stringify({ tag: tag, path: path, next: shuffleOrder(list, [path, location.pathname]) })); } catch (e) {}
      window.__ftvGo(path, { title: cleanTitle(v.title), series: v.series_name || '', thumb: v.small_thumbnail || v.thumbnail || '' });
    });
    return 'ok';
  };
  // A Shuffle button on a show's page, in the row with the site's own
  // buttons and styled like them. Ours, so only ever added or re-added.
  function renderShuffleButton(){
    var tag = showTag();
    var page = tag && location.pathname === '/series/' + tag;
    var mine = document.getElementById('__ftv_shuffle_btn');
    if (!page) { if (mine) mine.remove(); return; }
    if (mine && document.contains(mine) && mine.__tag === tag) return;
    var info = document.querySelector('main [class*="_header"] [class*="_info"]');
    var row = info && (info.querySelector('[class*="_buttons"]') || null);
    var siteBtn = row && row.querySelector('button, a');
    if (!siteBtn) return;   // not rendered yet: next tick
    if (mine) mine.remove();
    var cs = getComputedStyle(siteBtn);
    var b = document.createElement('button');
    b.id = '__ftv_shuffle_btn';
    b.__tag = tag;
    b.type = 'button';
    // The site's own icon set (FatCow, as its Play and Share), and its
    // button's exact look, copied from the button beside it.
    var ic = document.createElement('img');
    ic.src = 'https://cdn.mde.tv/icons/32/arrow_switch.png';
    ic.alt = '';
    var si = siteBtn.querySelector('img');
    var isz = si ? getComputedStyle(si) : null;
    ic.style.cssText = 'width:' + (isz ? isz.width : '32px') + ';height:' + (isz ? isz.height : '32px') + ';flex:none;';
    b.appendChild(ic);
    b.appendChild(document.createTextNode('Shuffle'));
    b.setAttribute('aria-label', 'Shuffle this show');
    ['display', 'alignItems', 'justifyContent', 'gap', 'font', 'letterSpacing', 'textTransform', 'color', 'background',
     'border', 'borderRadius', 'boxShadow', 'padding', 'height', 'textShadow', 'flex', 'width', 'minWidth'].forEach(function(k){
      try { b.style[k] = cs[k]; } catch (e) {}
    });
    b.style.margin = '0';
    b.style.cursor = 'pointer';
    b.addEventListener('click', function(e){ e.preventDefault(); window.__ftvShuffle(tag); });
    row.appendChild(b);
    dirty = true;
  }

  // Autoplay's pick while shuffling (null: not shuffling, or not loaded yet).
  function shuffleNext(){
    var st = shuffleState();
    if (!st || st.path !== location.pathname) return null;
    var tag = st.tag;
    var list = shuffleEps[tag] && shuffleEps[tag].list;
    var next = (st.next || []).slice();
    var v = next.shift() || (list && randomEpisode(list));
    if (!v) return null;
    // Keep a few ready: once it runs low, another random round.
    if (next.length < 5 && list) next = next.concat(shuffleOrder(list, next.map(epPath).concat([epPath(v)])));
    try { sessionStorage.setItem(SHUFFLE_KEY, JSON.stringify({ tag: tag, path: epPath(v), next: next })); } catch (e) {}
    return v;
  }
  (function(){
    var st = shuffleState();
    if (st && st.path === location.pathname) showEpisodes(st.tag);   // ready for when this one ends
    if (showTag()) seriesArt(showTag());                    // the show's full name, for the Menu
  })();

  function renderPscRows(){
    var box = document.getElementById('__ftv_psc');
    var list = null;
    if (location.host.indexOf('mde.tv') >= 0 && location.pathname === PSC_PATH) {
      // Our rows copy the list's class too, so skip those.
      var lists = document.querySelectorAll('[class*="_seriesVideoList"]');
      for (var i = 0; i < lists.length; i++) if (!lists[i].closest('#__ftv_psc')) { list = lists[i]; break; }
    }
    if (!list) { if (box) box.remove(); pscSig = ''; return; }
    var wrapper = list.parentElement;
    if (!pscVideos) { loadPsc(); return; }
    if (!pscVideos.length) return;
    if (box && box.nextElementSibling === wrapper && pscSig) { wrapper.style.display = 'none'; return; }
    var tpl = list.querySelector('a[class*="_video"]');
    if (!tpl) return;

    var order = pscGames();

    // The card styles are scoped to the list, so each row is a copy of the
    // list element itself, turned into a single scrolling line.
    var cardW = Math.round(tpl.getBoundingClientRect().width) || renderPscRows.cardW || 290;
    renderPscRows.cardW = cardW;
    var head = document.querySelector('[class*="_subtitle"]');
    var hs = head ? getComputedStyle(head) : null;
    var out = document.createElement('div');
    out.id = '__ftv_psc';
    out.style.cssText = 'display:flex;flex-direction:column;gap:22px;margin:8px 0 24px;';
    order.forEach(function(g){
      var row = document.createElement('div');
      var label = document.createElement('div');
      label.textContent = g.name + '  ·  ' + g.eps.length + (g.eps.length === 1 ? ' episode' : ' episodes');
      label.style.cssText = 'margin:0 0 10px 2px;' + (hs ? 'font-family:' + hs.fontFamily + ';color:' + hs.color +
        ';font-size:' + hs.fontSize + ';letter-spacing:' + hs.letterSpacing + ';text-shadow:' + hs.textShadow + ';' : '');
      var track = list.cloneNode(false);
      track.style.cssText = 'display:flex;flex-wrap:nowrap;gap:16px;overflow-x:auto;scrollbar-width:none;' +
        'padding:4px 2px 8px;grid-template-columns:none;';
      g.eps.forEach(function(e, n){
        var v = e.v, c = tpl.cloneNode(true);
        c.id = v.id;
        c.href = PSC_PATH + '/' + v.tag;
        c.removeAttribute('data-ftv');
        c.style.flex = '0 0 ' + cardW + 'px';
        var set = function(sel, text){ var el = c.querySelector('[class*="' + sel + '"]'); if (el) el.textContent = text; };
        set('_episode', '#' + (e.ep || n + 1));
        // The row already names the game: show "Ep. 3: Title".
        set('_title', g.name === 'Specials' ? v.title : v.title.replace(/^.*?(Ep\.?\s*\d+)\s*:?\s*/i, '$1: '));
        set('_views', v.views + ' Views');
        set('_duration', fmtDuration(v.duration || 0));
        set('_date', String(v.published_at || v.created_at || '').slice(0, 10));
        var img = c.querySelector('img');
        if (img) { img.src = v.small_thumbnail || v.thumbnail || ''; img.removeAttribute('srcset'); img.loading = n < 6 ? 'eager' : 'lazy'; }
        if (v.watched && img) {
          var tick = document.createElement('div');
          tick.textContent = '✓ WATCHED';
          tick.style.cssText = 'position:absolute;top:8px;right:8px;z-index:2;padding:2px 8px;border-radius:4px;' +
            'background:rgba(0,0,0,.8);color:__FTV_ACCENT_HEX__;font:700 13px/1.4 sans-serif;';
          img.parentElement.style.position = 'relative';
          img.parentElement.appendChild(tick);
        }
        track.appendChild(c);
      });
      row.appendChild(label);
      row.appendChild(track);
      out.appendChild(row);
    });
    if (box) box.remove();
    wrapper.parentElement.insertBefore(out, wrapper);
    wrapper.style.display = 'none';
    pscSig = 'built';
  }

  // Auto-fullscreen the player once per page -- gated to "not the
  // homepage" rather than "large enough", because both sites' homepages
  // autoplay a similarly-sized hero banner video that would otherwise
  // trigger this while just browsing.
  //
  // This is plain CSS, not the HTML5 Fullscreen API: mde's Bunny iframe is
  // missing "fullscreen" from its allow attribute, so every
  // requestFullscreen() call -- on the iframe, and (since Permissions
  // Policy governs the iframe's whole document, not how a request is
  // triggered) on anything inside it including Bunny's own fullscreen
  // button, had one been reachable -- rejects with "Permissions check
  // failed" regardless of gesture, confirmed live. But the WebView is
  // already fullscreen/immersive at the OS level; the only reason the
  // player doesn't look fullscreen is that the surrounding page (header,
  // breadcrumbs) shares the layout with it. Pinning the player element
  // itself to cover the viewport achieves the same visual result without
  // ever calling the blocked API.
  // The fullscreen player stays just under the very top layer, which is
  // left for the sites' achievement/reward toasts (see siteCss) and the
  // app's own seek overlay.
  var FULLSCREEN_Z = 2147483000;

  function pinStyle(el, prop, value){
    fullscreenUndo.push([el, el.style.cssText]);
    el.style.setProperty(prop, value, 'important');
  }

  // Puts back every inline style maybeAutoFullscreen changed. Run when the
  // route goes back to the homepage, in case the SPA keeps the player's
  // container mounted in a shared layout.
  function undoFullscreen(){
    for (var i = fullscreenUndo.length - 1; i >= 0; i--) {
      try { fullscreenUndo[i][0].style.cssText = fullscreenUndo[i][1]; } catch (e) {}
    }
    fullscreenUndo = [];
    fullscreenEl = null;
    document.documentElement.classList.remove('__ftv_livefs');
    hideLiveBar();
  }

  function maybeAutoFullscreen(el){
    if (el === fullscreenEl || location.pathname === '/') return;
    if (isLive() && liveWindowed) return;
    undoFullscreen();
    fullscreenEl = el;
    // position:fixed is relative to the viewport UNLESS an ancestor has a
    // transform/filter/perspective/will-change/contain, which creates its
    // own containing block instead (as does container-type) -- confirmed live: computed position was
    // "fixed" but the rendered rect was still boxed inside a transformed
    // ancestor's layout. This used to escape that by reparenting the
    // element onto <body>, but moving an <iframe> in the DOM makes the
    // browser discard and reload it (HTML spec; only the new moveBefore()
    // avoids that) -- so every video loaded twice, and the player.js
    // subscription sent just before went to the discarded frame. It also
    // left a node React no longer knew the position of. Neutralise the
    // offending ancestors in place instead.
    for (var a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      var s = getComputedStyle(a);
      if (s.transform !== 'none') pinStyle(a, 'transform', 'none');
      // The standalone properties count too (mde's player wrapper sets
      // translate:0px, which does nothing visually but still traps it).
      if (s.translate && s.translate !== 'none') pinStyle(a, 'translate', 'none');
      if (s.scale && s.scale !== 'none') pinStyle(a, 'scale', 'none');
      if (s.rotate && s.rotate !== 'none') pinStyle(a, 'rotate', 'none');
      if (s.filter && s.filter !== 'none') pinStyle(a, 'filter', 'none');
      if (s.perspective && s.perspective !== 'none') pinStyle(a, 'perspective', 'none');
      if (s.willChange && s.willChange !== 'auto') pinStyle(a, 'will-change', 'auto');
      if (s.contain && s.contain !== 'none') pinStyle(a, 'contain', 'none');
      if (s.backdropFilter && s.backdropFilter !== 'none') pinStyle(a, 'backdrop-filter', 'none');
      // Container queries imply layout containment, which also captures
      // fixed descendants -- mde's current player skin sets this.
      if (s.containerType && s.containerType !== 'normal') pinStyle(a, 'container-type', 'normal');
      // Staying in place also means staying inside any ancestor stacking
      // context -- lift those to the top too, or a fixed site header with
      // a higher z-index would paint over the video.
      if (s.zIndex !== 'auto' && s.position !== 'static') pinStyle(a, 'z-index', String(FULLSCREEN_Z));
    }
    fullscreenUndo.push([el, el.style.cssText]);
    el.style.setProperty('position', 'fixed', 'important');
    el.style.setProperty('top', '0', 'important');
    el.style.setProperty('left', '0', 'important');
    el.style.setProperty('margin', '0', 'important');
    // Explicit pixel dimensions from innerWidth/innerHeight, not 100vw/100vh
    // -- vw/vh can be wider than the actual visible viewport (they can
    // include scrollbar-gutter space depending on the engine), which with
    // left:0 pushes the excess off the right edge only, not both sides
    // evenly. That's exactly the reported symptom: more cropped on the
    // right than the left.
    el.style.setProperty('width', window.innerWidth + 'px', 'important');
    el.style.setProperty('height', window.innerHeight + 'px', 'important');
    el.style.setProperty('z-index', String(FULLSCREEN_Z), 'important');
    el.style.setProperty('background', '#000', 'important');
    if (isLive()) { document.documentElement.classList.add('__ftv_livefs'); showLiveBar(); }
    hideVeil();
  }

  var PAUSE_HOME_VIDEOS = __FTV_PAUSE_HOME_VIDEOS__;
  // With a poster: autoplay off and load() back to the poster, which also
  // releases the hardware decoder. Without one: pause once a frame is on
  // screen -- pausing on the 'play' event itself left an empty black box,
  // and the Spotlight clips open on black frames anyway.
  // The Spotlight's clip plays while the cursor is on the Spotlight, and is
  // stopped again as soon as it leaves (see updateSpotlightVideo).
  var spotOn = false;
  function spotVideo(){
    var box = cur && !silentCur && spotlightOf(cur);
    return box ? box.querySelector('video') : null;
  }
  function isSpotPlaying(v){ return spotOn && v && v === spotVideo(); }
  function updateSpotlightVideo(){
    if (!PAUSE_HOME_VIDEOS || location.pathname !== '/') { spotOn = false; return; }
    var v = spotVideo();
    spotOn = !!v;
    // (once the overlay holder is back: without it the clip plays black)
    if (v && v.paused) {
      v.muted = true;
      withHolder(function(){
        if (!isSpotPlaying(v) || !v.paused) return;
        try { var p = v.play(); if (p && p.catch) p.catch(function(){}); } catch (e) {}
      });
    }
    if (!v) pauseHomeVideos();
    holderSync();
    // (It used to grow, but a Firestick can't animate a playing video's
    // size smoothly: it plays in the banner as it is, as on the site.)
  }
  function stopAfterFirstFrame(v){
    if (v.poster) {
      v.autoplay = false;
      try { v.pause(); v.load(); } catch (e) {}
      return;
    }
    if (v.readyState >= 2 && v.currentTime > 0) { try { v.pause(); } catch (e) {} return; }
    if (v.__ftvStopping) return;
    v.__ftvStopping = true;
    v.addEventListener('timeupdate', function(){
      v.__ftvStopping = false;
      if (isHomeVideo(v) && !isSpotPlaying(v)) { try { v.pause(); } catch (e) {} }
    }, { once: true });
  }
  // A video that's part of the homepage itself (Spotlight, banner), not an
  // episode's player. Decided by where it is, not by the address: going to
  // an episode in-page (the site's router), its player can start a moment
  // before the address changes, and pausing it then made the site's player
  // fall back to playing it muted.
  function isHomeVideo(v){
    return location.pathname === '/' && !!(v.closest && v.closest('[class*="_spotlight"], main [class*="_rows"]'));
  }
  function pauseHomeVideos(){
    if (!PAUSE_HOME_VIDEOS || location.pathname !== '/') return;
    var vs = document.querySelectorAll('video');
    for (var i = 0; i < vs.length; i++) { if (!vs[i].paused && isHomeVideo(vs[i]) && !isSpotPlaying(vs[i])) stopAfterFirstFrame(vs[i]); }
  }

  document.addEventListener('play', function(e){
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    v.disablePictureInPicture = true;
    // Homepage previews (see pauseHomeVideos in MainActivity): stopped as
    // they start, including each new clip the Spotlight carousel rotates to.
    if (PAUSE_HOME_VIDEOS && isHomeVideo(v)) {
      if (!isSpotPlaying(v)) stopAfterFirstFrame(v);
      return;   // never the player, even while it plays
    }
    var r = v.getBoundingClientRect();
    // Only a real, mostly-viewport-filling video is worth tracking -- a
    // homepage grid thumbnail hover-preview (commonly 150-300px) is a
    // mouse-era autoplay pattern that means nothing on a D-pad interface,
    // and each one spins up its own hardware video decoder. On this device
    // (~1.7GB RAM, ~36MB free under normal load) enough of those playing
    // concurrently was enough for Android's low-memory-killer to kill the
    // *shared* com.amazon.webview.chromium process outright, taking the
    // whole app down with it -- confirmed via logcat. Stop it outright
    // rather than merely ignoring it.
    if (r.width < window.innerWidth * 0.5 || r.height < window.innerHeight * 0.3) {
      try { v.pause(); } catch (err) {}
      return;
    }
    trackedVideo = v;
    // The app has no mute of its own (the TV's volume does that), so the
    // player is never left muted -- the site mutes it when a start of its
    // gets interrupted, as a fallback for browsers that block sound.
    if (v.muted) { try { v.muted = false; } catch (err) {} }
    maybeAutoFullscreen(v);
    osdPlayStateChanged();
  }, true);
  document.addEventListener('pause', function(e){
    if (e.target === trackedVideo) osdPlayStateChanged();
  }, true);
  // Actually showing frames (not just asked to play): the loading screen can go.
  document.addEventListener('playing', function(e){
    if (e.target === trackedVideo) playbackStarted();
  }, true);

  // Bunny's iframe doesn't fire a same-origin 'play' event we can catch, so
  // it's picked up via the ordinary DOM-mutation invalidation path instead
  // -- cheap, re-checked only on the existing debounced tick, not polled.
  function checkPlayerFrame(){
    if (location.pathname === '/' && fullscreenEl) undoFullscreen();
    var f = findPlayerFrame();
    if (!f) return;
    subscribePlayerEvents();
    maybeAutoFullscreen(f);
  }
  // The Fullscreen API only honours a request made close to the user
  // gesture that (indirectly, via the click that navigated here)
  // triggered it -- the 250ms-debounced mutation tick above is too late by
  // the time it fires. A few immediate/near-immediate checks right as this
  // script starts running catch the iframe (if it's already in the initial
  // HTML) as early as possible instead of waiting for that debounce.
  checkPlayerFrame();
  pauseHomeVideos();   // anything that started before this script was injected
  setTimeout(function(){ try { renderRecent(); } catch (e) {} }, 800);
  setTimeout(checkPlayerFrame, 0);
  setTimeout(checkPlayerFrame, 100);
  setTimeout(checkPlayerFrame, 300);

  // Minimal on-screen feedback for seek/play-pause -- cheap now that it
  // targets the already-tracked video/iframe directly rather than the old
  // design's full-page video scan on every keypress (that scan, not the
  // overlay itself, was what got removed for performance earlier).
  var seekOverlayEl = null, seekOverlayTimeEl = null, seekOverlayFillEl = null, seekOverlayHideTimer = null;
  var seekOverlayVisible = false;
  var seekThumbEl = null;
  // Scrubbing: left/right and FF/RW move this target without touching the
  // player; one seek happens on Select, or after SCRUB_COMMIT_MS without a
  // key press. Back cancels. null when not scrubbing.
  var scrubTime = null, scrubTimer = null;
  var SCRUB_COMMIT_MS = 1500;

  function currentPlaybackInfo(){
    if (trackedVideo && document.contains(trackedVideo)) {
      return { time: trackedVideo.currentTime, duration: trackedVideo.duration || 0 };
    }
    return { time: playerState.time, duration: playerState.duration };
  }

  // h:mm:ss when the video is an hour or longer (both sides of the
  // "position / duration" readout, so they line up), else m:ss.
  function fmtSeekTime(t, hours){
    if (!isFinite(t) || t < 0) t = 0;
    var h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60);
    var ss = (s < 10 ? '0' : '') + s;
    if (hours) return h + ':' + (m < 10 ? '0' : '') + m + ':' + ss;
    return Math.floor(t / 60) + ':' + ss;
  }

  // ---- TV player controls ---------------------------------------------
  // While something plays, any key brings up a full-screen layer like a TV
  // app's: the title along the top; a full-width scrub bar with the time
  // either side and the seek preview riding above the scrub point; and a
  // row of buttons (Restart, -10, play/pause, +30, Next, Subtitles).
  // Left/right scrub; Down moves to the buttons and Up back to the bar;
  // Select presses; Back hides it (see __ftvScrubCancel). It hides after a
  // few seconds while playing, and stays up over a dimmed picture while
  // paused. (Named "seek overlay" from before it grew; the timeupdate and
  // key handlers call it by those names.)
  var osdSeriesEl = null, osdTitleEl = null, osdNoteEl = null, osdRightEl = null, osdKnobEl = null,
      osdFlashEl = null, osdScrubEl = null, osdStimeEl = null, osdBtnEls = [], osdFocus = -1, osdNoteTimer = null,
      osdFlashTimer = null;   // osdFocus: -1 is the bar, else a button index
  var OSD_REPLAY = 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z';
  var OSD_NUM = '<text x="12" y="16.3" font-size="6.6" font-weight="700" text-anchor="middle" font-family="sans-serif">';
  var OSD_ICONS = {
    play: '<path d="M8 5v14l11-7z"/>',
    pause: '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>',
    restart: '<path d="' + OSD_REPLAY + '"/>',
    back10: '<path d="' + OSD_REPLAY + '"/>' + OSD_NUM + '10</text>',
    fwd30: '<path transform="matrix(-1 0 0 1 24 0)" d="' + OSD_REPLAY + '"/>' + OSD_NUM + '30</text>',
    next: '<path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/>',
    cc: '<path d="M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1z"/>',
    like: '<path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/>',
    dislike: '<path d="M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z"/>'
  };
  // Three groups, in each site's own style: likes on the left (mde only),
  // playback in the middle with Pause in the centre of the screen,
  // subtitles on the right (mde, when it has them).
  var OSD_MDE = location.host.indexOf('mde.tv') >= 0;
  var OSD_BUTTONS = [['like', 'Like', 'l'], ['dislike', 'Dislike', 'l'],
                     ['restart', 'Restart', 'c'], ['back10', OSD_MDE ? 'Back 10' : 'Back 10s', 'c'], ['play', 'Pause', 'c'],
                     ['fwd30', OSD_MDE ? 'Fwd 30' : 'Forward 30s', 'c'], ['next', OSD_MDE ? 'Next' : 'Next episode', 'c'],
                     ['cc', 'Subtitles', 'r']];
  var OSD_PLAY = 4, OSD_LIKE = 0, OSD_DISLIKE = 1, OSD_CC = 7;
  function osdIcon(name){ return '<svg viewBox="0 0 24 24" aria-hidden="true">' + OSD_ICONS[name] + '</svg>'; }

  // The controls, styled after each site (see the mockups in README):
  //  - mde: its look -- FFGothic lettering, [SHOW] in green brackets, the
  //    title outlined like its Spotlight, the watched-bar as the scrub bar,
  //    boxed buttons with hard shadows, a green Pause.
  //  - fishtank: a cream panel docked at the bottom with an orange tab (the
  //    collection), its framed orange buttons and round orange Pause (its
  //    fish button), an orange bar.
  // The structure is the same for both; CSS picks what each shows.
  function ensureSeekOverlay(){
    if (seekOverlayEl) return;
    var css = '#__ftv_seek{position:fixed;inset:0;z-index:2147483646;pointer-events:none;opacity:0;' +
        'transition:opacity 200ms ease-out,background-color 200ms;color:#fff;}' +
      '#__ftv_seek.__ftv_show{opacity:1;}' +
      '#__ftv_seek.__ftv_paused{background-color:rgba(0,0,0,.35);}' +
      '#__ftv_seek .__ftv_top{position:absolute;left:0;right:0;top:0;will-change:transform;}' +
      '#__ftv_seek .__ftv_bottom{position:absolute;left:0;right:0;bottom:0;will-change:transform;}' +
      '#__ftv_seek .__ftv_scrub{position:relative;height:22px;display:flex;align-items:center;}' +
      '#__ftv_seek_bar{position:relative;width:100%;}' +
      '#__ftv_seek_fill{position:absolute;left:0;top:0;bottom:0;width:100%;transform-origin:0 50%;transform:scaleX(0);will-change:transform;}' +
      '#__ftv_seek .__ftv_knob{position:absolute;top:50%;left:0;opacity:0;transition:opacity 150ms;will-change:transform;}' +
      '#__ftv_seek.__ftv_barfocus .__ftv_knob{opacity:1;}' +
      '#__ftv_seek_thumb{position:absolute;bottom:26px;left:0;display:none;background-color:#000;will-change:transform;}' +
      '#__ftv_seek.__ftv_scrubbing #__ftv_seek_thumb.__ftv_has{display:block;}' +
      '#__ftv_seek .__ftv_stime{position:absolute;left:0;right:0;bottom:-24px;text-align:center;font-size:13px;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_times{display:flex;justify-content:space-between;margin-top:6px;font-variant-numeric:tabular-nums;}' +
      // Likes left, playback centred on the screen, subtitles right.
      '#__ftv_seek .__ftv_btns{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;margin-top:12px;}' +
      '#__ftv_seek .__ftv_grp{display:flex;align-items:center;gap:8px;}' +
      '#__ftv_seek .__ftv_grp_l{justify-content:flex-start;}#__ftv_seek .__ftv_grp_r{justify-content:flex-end;}' +
      '#__ftv_seek .__ftv_btn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-width:50px;' +
        'transition:background 120ms,color 120ms,border-color 120ms;}' +
      '#__ftv_seek .__ftv_btn svg{width:18px;height:18px;fill:currentColor;}' +
      '#__ftv_seek .__ftv_btn[hidden]{display:none;}' +
      '#__ftv_seek .__ftv_flash{position:absolute;left:50%;top:50%;width:80px;height:80px;margin:-40px 0 0 -40px;' +
        'display:flex;align-items:center;justify-content:center;opacity:0;transform:scale(.85);transition:opacity 220ms,transform 220ms;}' +
      '#__ftv_seek .__ftv_flash.__ftv_go{opacity:1;transform:scale(1);}' +
      '#__ftv_seek .__ftv_flash svg{width:40px;height:40px;fill:#fff;}';
    if (OSD_MDE) css +=
      '#__ftv_seek{font-family:"Share Tech Mono",monospace;}' +
      '#__ftv_seek .__ftv_top{padding:22px 34px 60px;background:linear-gradient(rgba(4,8,11,.92),transparent);}' +
      '#__ftv_seek .__ftv_series{font:16px/16px "FFGothic TwoTwo",sans-serif;text-transform:uppercase;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_series:empty{display:none;}' +
      '#__ftv_seek .__ftv_series::before{content:"[";color:#25ff06;padding-right:5px;}' +
      '#__ftv_seek .__ftv_series::after{content:"]";color:#25ff06;padding-left:5px;}' +
      '#__ftv_seek .__ftv_title{margin-top:8px;font:600 28px/1.05 "FFGothic TwoTwo",sans-serif;letter-spacing:-1.5px;' +
        'text-shadow:#000 -1px -1px 0,#000 -2px -2px 0,#000 1px -1px 0,#000 -2px 2px 0,#000 2px -2px 0,#000 -1px 1px 0,#000 2px 2px 0,#000 4px 4px 0;}' +
      '#__ftv_seek .__ftv_stats{margin-top:8px;font-size:12px;color:#aaa;text-transform:uppercase;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_stats b{color:#25ff06;font-weight:400;}' +
      '#__ftv_seek .__ftv_desc{display:none;max-width:58%;margin-top:14px;font:15px/1.4 "Share Tech Mono",monospace;color:#ddd;' +
        'text-shadow:2px 2px 0 #000;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;}' +
      '#__ftv_seek:not(.__ftv_paused) .__ftv_desc,#__ftv_seek .__ftv_desc:empty{display:none;}' +
      '#__ftv_seek .__ftv_desc i{display:block;font-style:normal;color:#25ff06;margin-bottom:4px;text-transform:uppercase;}' +
      '#__ftv_seek .__ftv_note{margin-top:6px;min-height:16px;font:16px "FFGothic OneTwo Condensed",sans-serif;color:#25ff06;' +
        'text-transform:uppercase;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_tab,#__ftv_seek .__ftv_head{display:none;}' +
      '#__ftv_seek .__ftv_bottom{padding:70px 34px 22px;background:linear-gradient(transparent,rgba(4,8,11,.95) 55%);}' +
      '#__ftv_seek_bar{height:10px;background:#333;border:1px solid #000;box-shadow:2px 2px 0 rgba(0,0,0,.6);}' +
      '#__ftv_seek_fill{background:#25ff06;}' +
      '#__ftv_seek .__ftv_knob{width:12px;height:22px;margin:-11px 0 0 -6px;background:#25ff06;border:1px solid #000;box-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek_thumb{border:1px solid #505050;border-radius:4px;box-shadow:4px 4px 0 #000;}' +
      '#__ftv_seek .__ftv_times{font-size:14px;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_btn{padding:5px 6px 4px;border:1px solid #505050;border-radius:4px;background:linear-gradient(#12191f 50%,#04080b);' +
        'box-shadow:2px 2px 0 #000;font:12px/1 "FFGothic OneTwo Condensed",sans-serif;text-transform:uppercase;text-shadow:2px 2px 0 #000;}' +
      '#__ftv_seek .__ftv_btn svg{filter:drop-shadow(2px 2px 0 #000);}' +
      '#__ftv_seek .__ftv_btn.__ftv_big{min-width:64px;padding:6px 8px;border-color:#000;background:#25ff06;color:#000;text-shadow:none;}' +
      '#__ftv_seek .__ftv_btn.__ftv_big svg{width:24px;height:24px;filter:none;}' +
      '#__ftv_seek .__ftv_btn.__ftv_on{border-color:#25ff06;color:#25ff06;outline:2px solid #25ff06;outline-offset:2px;}' +
      '#__ftv_seek .__ftv_btn.__ftv_big.__ftv_on{color:#000;outline-color:#fff;}' +
      '#__ftv_seek .__ftv_btn.__ftv_liked svg,#__ftv_seek .__ftv_btn.__ftv_cc_on svg{fill:#25ff06;}' +
      '#__ftv_seek .__ftv_flash{border:1px solid #505050;border-radius:4px;background:rgba(4,8,11,.8);box-shadow:4px 4px 0 #000;}';
    else css +=
      '#__ftv_seek{font-family:sofia-pro-variable,sans-serif;color:#191c20;}' +
      '#__ftv_seek .__ftv_top{display:none;}' +
      '#__ftv_seek .__ftv_bottom{left:120px;right:120px;bottom:16px;}' +
      '#__ftv_seek .__ftv_tab{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-top:3px solid oklab(.8929 -.0112 .0329 / .75);' +
        'border-radius:8px 8px 0 0;background:#df4e1e;color:#fff;font:700 12px/19px sofia-pro-variable,sans-serif;' +
        'text-shadow:rgba(0,0,0,.584) 1px 1px 1px;box-shadow:rgba(0,0,0,.314) 0 6px 8px,rgba(0,0,0,.314) 2px 2px 0;position:relative;z-index:1;}' +
      '#__ftv_seek .__ftv_tab svg{width:12px;height:12px;fill:#fff;}' +
      '#__ftv_seek .__ftv_panel{padding:8px 12px 9px;border-top:2px solid oklab(.9357 -.0067 .0197 / .75);' +
        'border-bottom:3px solid oklab(.5357 -.0067 .0197 / .5);border-radius:0 8px 8px 8px;' +
        'background:linear-gradient(rgba(221,222,196,.5),rgba(221,222,196,.5)),url(https://cdn.fishtank.live/images/patterns/otis-redding.png),#dddec4;' +
        'box-shadow:rgba(0,0,0,.314) 0 6px 8px,rgba(0,0,0,.314) 2px 2px 0;}' +
      '#__ftv_seek .__ftv_head{display:flex;align-items:baseline;gap:10px;}' +
      '#__ftv_seek .__ftv_head .__ftv_title2{font:800 16px/1.15 sofia-pro-variable,sans-serif;letter-spacing:-.3px;' +
        'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
      '#__ftv_seek .__ftv_head .__ftv_note{font:600 11px sofia-pro-variable,sans-serif;color:#df4e1e;}' +
      '#__ftv_seek .__ftv_scrub{margin-top:2px;height:18px;}' +
      '#__ftv_seek_bar{height:7px;border-radius:4px;background:#191c20;box-shadow:inset 0 1px 2px rgba(0,0,0,.6);overflow:visible;}' +
      '#__ftv_seek_fill{border-radius:5px;background:linear-gradient(to right,#df4e1e,oklch(.6938 .1516 37.15));}' +
      '#__ftv_seek .__ftv_knob{width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;border:2px solid #dddec4;background:#df4e1e;' +
        'box-shadow:rgba(0,0,0,.314) 0 3px 4px;}' +
      '#__ftv_seek_thumb{border:3px solid #dddec4;border-radius:8px;box-shadow:rgba(0,0,0,.314) 0 6px 8px;}' +
      '#__ftv_seek .__ftv_stime{color:#fff;}' +
      '#__ftv_seek .__ftv_times{margin-top:2px;font:600 11px sofia-pro-variable,sans-serif;color:rgba(25,28,32,.75);}' +
      '#__ftv_seek .__ftv_btns{margin-top:4px;}' +
      // Its framed orange buttons (the "Log In" button), grey for the quieter ones.
      '#__ftv_seek .__ftv_btn{min-width:58px;padding:4px 6px 4px;border:2px solid oklab(.8929 -.0112 .0329 / .25);border-radius:6px;' +
        'background:linear-gradient(to top,oklch(.6938 .1516 37.15),#df4e1e);color:#fff;font:600 11px/1 sofia-pro-variable,sans-serif;' +
        'text-shadow:rgba(0,0,0,.314) 1px 1px 2px;box-shadow:0 0 0 2px #e8754a,rgba(0,0,0,.314) 0 6px 8px;}' +
      '#__ftv_seek .__ftv_btn.__ftv_grey{background:linear-gradient(to top,#4a5058,#2f343a);box-shadow:0 0 0 2px #3a3f46,rgba(0,0,0,.314) 0 6px 8px;}' +
      '#__ftv_seek .__ftv_btn svg{width:17px;height:17px;filter:drop-shadow(1px 1px 1px rgba(0,0,0,.4));}' +
      '#__ftv_seek .__ftv_btn.__ftv_big{min-width:0;width:44px;height:44px;padding:0;border-radius:50%;border:3px solid oklab(.8929 -.0112 .0329 / .75);' +
        'background:radial-gradient(circle at 50% 35%,oklch(.6938 .1516 37.15),#df4e1e);box-shadow:rgba(0,0,0,.314) 0 6px 8px,rgba(0,0,0,.314) 2px 2px 0;}' +
      '#__ftv_seek .__ftv_btn.__ftv_big span{display:none;}' +
      '#__ftv_seek .__ftv_btn.__ftv_big svg{width:20px;height:20px;}' +
      '#__ftv_seek .__ftv_btn.__ftv_on{outline:3px solid #fff;outline-offset:3px;}' +
      '#__ftv_seek .__ftv_btn.__ftv_cc_on svg{fill:#efc820;}' +
      '#__ftv_seek .__ftv_flash{border-radius:50%;background:rgba(25,28,32,.7);}';
    var style = document.createElement('style');
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);

    var div = function(cls){ var d = document.createElement('div'); if (cls) d.className = cls; return d; };
    seekOverlayEl = div();
    seekOverlayEl.id = '__ftv_seek';
    var top = div('__ftv_top');
    osdSeriesEl = div('__ftv_series'); osdTitleEl = div('__ftv_title'); osdStatsEl = div('__ftv_stats'); osdNoteEl = div('__ftv_note');
    osdDescEl = div('__ftv_desc');
    top.appendChild(osdSeriesEl); top.appendChild(osdTitleEl); top.appendChild(osdStatsEl);
    osdFlashEl = div('__ftv_flash');
    var bottom = div('__ftv_bottom');
    // fishtank's tab and title row (hidden on mde, which uses the top).
    osdTabEl = div('__ftv_tab');
    osdTabEl.innerHTML = '<svg viewBox="0 0 512 512" aria-hidden="true"><path d="M55 18v476h18v-37h46v37h274v-37h46v37h18V18h-18v37h-46V18h-18v60H137V18h-18v37H73V18H55zm18 55h46v46H73V73zm320 0h46v46h-46V73zM137 96h238v320H137V96zm-64 41h46v46H73v-46zm320 0h46v46h-46v-46zM73 201h46v46H73v-46zm320 0h46v46h-46v-46zM73 265h46v46H73v-46zm320 0h46v46h-46v-46zM73 329h46v46H73v-46zm320 0h46v46h-46v-46zM73 393h46v46H73v-46zm320 0h46v46h-46v-46z"/></svg><span></span>';
    var panel = div('__ftv_panel'), head = div('__ftv_head');
    osdTitle2El = div('__ftv_title2');
    head.appendChild(osdTitle2El);
    // The note sits under the title on mde, beside it on fishtank.
    (OSD_MDE ? top : head).appendChild(osdNoteEl);
    top.appendChild(osdDescEl);
    osdScrubEl = div('__ftv_scrub');
    seekThumbEl = div(); seekThumbEl.id = '__ftv_seek_thumb';
    osdStimeEl = div('__ftv_stime'); seekThumbEl.appendChild(osdStimeEl);
    var bar = div(); bar.id = '__ftv_seek_bar';
    seekOverlayFillEl = div(); seekOverlayFillEl.id = '__ftv_seek_fill';
    osdKnobEl = div('__ftv_knob');
    bar.appendChild(seekOverlayFillEl); bar.appendChild(osdKnobEl);
    osdScrubEl.appendChild(seekThumbEl); osdScrubEl.appendChild(bar);
    var times = div('__ftv_times');
    seekOverlayTimeEl = document.createElement('span'); osdRightEl = document.createElement('span');
    times.appendChild(seekOverlayTimeEl); times.appendChild(osdRightEl);
    var btns = div('__ftv_btns'), grps = { l: div('__ftv_grp __ftv_grp_l'), c: div('__ftv_grp __ftv_grp_c'), r: div('__ftv_grp __ftv_grp_r') };
    btns.appendChild(grps.l); btns.appendChild(grps.c); btns.appendChild(grps.r);
    osdBtnEls = OSD_BUTTONS.map(function(b, i){
      var e = div('__ftv_btn' + (i === OSD_PLAY ? ' __ftv_big' : '') + (!OSD_MDE && (b[0] === 'restart' || b[0] === 'next') ? ' __ftv_grey' : ''));
      e.innerHTML = osdIcon(b[0]) + '<span></span>';
      e.lastChild.textContent = b[1];
      if (!OSD_MDE && (b[0] === 'like' || b[0] === 'dislike')) e.hidden = true;
      grps[b[2]].appendChild(e);
      return e;
    });
    panel.appendChild(head); panel.appendChild(osdScrubEl); panel.appendChild(times); panel.appendChild(btns);
    bottom.appendChild(osdTabEl); bottom.appendChild(panel);
    seekOverlayEl.appendChild(top); seekOverlayEl.appendChild(osdFlashEl); seekOverlayEl.appendChild(bottom);
    (document.body || document.documentElement).appendChild(seekOverlayEl);
  }
  var osdStatsEl = null, osdTabEl = null, osdTitle2El = null, osdDescEl = null;

  // Title and show of what's playing, as the phone remote shows them.
  function playbackMeta(){
    var m = { title: '', series: '', thumb: '' };
    if (location.host.indexOf('mde.tv') >= 0) {
      var og = function(k){ var e = document.querySelector('meta[property="og:' + k + '"]'); return e ? e.content : ''; };
      var crumb = document.querySelector('a[href="/series/' + location.pathname.split('/')[2] + '"]');
      m.title = cleanTitle((og('title') || document.title).replace(/\s*\|\s*MDE\.tv\s*$/i, ''));
      m.series = crumb ? cleanTitle(crumb.textContent) : '';
      m.thumb = og('image');
    } else {
      var id = episodeId() || (/\/episodes\/([0-9a-f-]{36})/.exec(location.pathname) || [])[1];
      try { m.title = (id && localStorage.getItem('__ftv_title_' + id)) || ''; } catch (e) {}
      m.thumb = id ? ftThumb(id) : '';
      m.series = (id && ftColls[id]) || '';
    }
    return m;
  }

  function osdButtonVisible(i){ return !osdBtnEls[i].hidden; }
  function renderSeekOverlay(){
    ensureSeekOverlay();
    var info = currentPlaybackInfo();
    var t = scrubTime !== null ? scrubTime : info.time;
    var d = info.duration || 0;
    var hours = isFinite(d) && d >= 3600;
    seekOverlayTimeEl.textContent = fmtSeekTime(t, hours);
    osdRightEl.textContent = d ? '-' + fmtSeekTime(Math.max(0, d - t), hours) : '';
    var pct = d ? Math.max(0, Math.min(100, t / d * 100)) : 0;
    // Transforms, not width/left: moving them then repaints nothing.
    seekOverlayFillEl.style.transform = 'scaleX(' + (pct / 100) + ')';
    osdKnobEl.style.transform = 'translateX(' + Math.round(osdScrubEl.clientWidth * pct / 100) + 'px)';
    var playing = window.__ftvIsPlaying();
    var playBtn = osdBtnEls[OSD_PLAY];
    var want = playing ? 'pause' : 'play';
    if (playBtn.__icon !== want) {
      playBtn.__icon = want;
      playBtn.innerHTML = osdIcon(want) + '<span></span>';
      playBtn.lastChild.textContent = playing ? 'Pause' : 'Play';
    }
    var cc = window.__ftvCaptions ? window.__ftvCaptions('state') : 'none';
    osdBtnEls[OSD_CC].hidden = cc === 'none';
    osdBtnEls[OSD_CC].classList.toggle('__ftv_cc_on', cc === 'on');
    renderOsdLikes();
    if (osdFocus >= 0 && !osdButtonVisible(osdFocus)) osdFocus = OSD_PLAY;
    seekOverlayEl.classList.toggle('__ftv_scrubbing', scrubTime !== null);
    seekOverlayEl.classList.toggle('__ftv_barfocus', osdFocus < 0);
    seekOverlayEl.classList.toggle('__ftv_paused', !playing && scrubTime === null);
    for (var i = 0; i < osdBtnEls.length; i++) osdBtnEls[i].classList.toggle('__ftv_on', i === osdFocus);
    if (scrubTime !== null) renderThumb(scrubTime, pct);
  }

  // Preview thumbnail for time t. Both sites' players are Bunny Stream,
  // whose seek previews are sprite sheets of 6x6 tiles, one every 2s:
  //  - mde's own <video> carries them as a 'thumbnails' metadata track
  //    (cue text "<sprite url>#xywh=x,y,w,h"), signed URLs included;
  //  - fishtank's player is a cross-origin iframe, but its sprites are
  //    public at <cdn>/<video id>/seek/_N.jpg (1800x1008, tiles 300x168).
  // No preview (just the bar) if neither is available.
  function thumbAt(t){
    var v = trackedVideo && document.contains(trackedVideo) ? trackedVideo : null;
    if (v) {
      var track = null;
      for (var i = 0; i < v.textTracks.length; i++) {
        var tt = v.textTracks[i];
        if (tt.kind === 'metadata' && /thumb/i.test(tt.label)) { track = tt; break; }
      }
      var cues = track && track.cues;
      if (!cues || !cues.length) return null;
      var lo = 0, hi = cues.length - 1;
      while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (cues[mid].startTime <= t) lo = mid; else hi = mid - 1; }
      var m = /^(\S+?)#xywh=(\d+),(\d+),(\d+),(\d+)/.exec(String(cues[lo].text).trim());
      if (!m) return null;
      return { url: m[1], x: +m[2], y: +m[3], w: +m[4], h: +m[5] };
    }
    var f = findPlayerFrame();
    var id = f && /\/embed\/\d+\/([0-9a-f-]{36})/.exec(f.src);
    if (!id) return null;
    var host = bunnyHost();
    var n = Math.floor(Math.max(0, t) / 2), k = n % 36;
    return { url: 'https://' + host + '/' + id[1] + '/seek/_' + Math.floor(n / 36) + '.jpg',
             x: (k % 6) * 300, y: Math.floor(k / 6) * 168, w: 300, h: 168 };
  }

  // fishtank's Bunny CDN host, read off any of its images on the page.
  function bunnyHost(){
    var img = document.querySelector('img[src*=".b-cdn.net/"]');
    var hm = img && /\/\/(vz-[^/]+\.b-cdn\.net)\//.exec(img.src);
    return hm ? hm[1] : 'vz-a2fe5bfa-400.b-cdn.net';
  }
  // A fishtank episode's thumbnail. Not always <id>/thumbnail.jpg (Season 2's
  // are thumbnail_<hash>.jpg), so the real ones come from the public episode
  // list, fetched once per page; the guess is only for before that arrives.
  var ftThumbs = null, ftColls = {};
  // Each collection in watching order, as PhoneRemote's ftCollections: a
  // numbered season ("01 - ...", "S3E1 - ...") by number with an episode's
  // "(Extras)" after it, anything else oldest first. id -> { list, i }.
  var ftSeasons = null;
  function ftOrderSeasons(videos){
    var by = {}, out = {};
    videos.forEach(function(v){ if (v.id) (by[v.collection || 'Other'] = by[v.collection || 'Other'] || []).push(v); });
    Object.keys(by).forEach(function(name){
      var vs = by[name];
      var num = function(v){ var m = /^\s*(?:S\d+E)?(\d+)\b/i.exec(v.title || ''); return m ? +m[1] : null; };
      var numbered = vs.filter(function(v){ return num(v) !== null; }).length > vs.length / 2;
      var counted = vs.filter(function(v){ return /\d/.test(v.title || ''); }).length > vs.length / 2;
      vs.sort(numbered ? function(a, b){
        var x = num(a), y = num(b);
        if (x === null) x = 1e9; if (y === null) y = 1e9;
        return x - y || (/\(extras\)/i.test(a.title) ? 1 : 0) - (/\(extras\)/i.test(b.title) ? 1 : 0);
      } : counted ? function(a, b){
        // "Season 5, Day 2" before "Day 10"; "Crazy Gang #9" before "#10".
        return String(a.title).localeCompare(String(b.title), 'en', { numeric: true, sensitivity: 'base' });
      } : function(a, b){ return new Date(a.createdAt) - new Date(b.createdAt); });
      var list = vs.map(function(v){ return { id: v.id, title: v.title || 'Episode' }; });
      list.forEach(function(x, i){ out[x.id] = { list: list, i: i, name: name }; });
    });
    return out;
  }
  function ftThumb(id){
    return (ftThumbs && ftThumbs[id]) || 'https://' + bunnyHost() + '/' + id + '/thumbnail.jpg';
  }
  if (location.host.indexOf('fishtank') >= 0) {
    fetch('https://api.fishtank.live/v1/videos').then(function(r){ return r.json(); }).then(function(j){
      var map = {};
      (j.videos || []).forEach(function(v){ if (v.id && v.thumbnail) map[v.id] = v.thumbnail; if (v.id && v.collection) ftColls[v.id] = v.collection; });
      ftThumbs = map;
      ftSeasons = ftOrderSeasons(j.videos || []);
      recentSig = '';   // redraw Continue watching with them
      scheduleInvalidate();
    }).catch(function(){});
  }

  // Sprite sheets already loaded (url -> true) or loading (url -> Image).
  // A tile is only shown once its sheet has loaded, so a fast scrub into
  // a new sheet keeps the last good tile instead of flashing black; the
  // following sheet is preloaded so moving forward rarely waits at all.
  var sprites = {};
  // `then` runs only when a sheet that wasn't loaded yet finishes loading.
  // (Calling it for one already loaded made the caller redraw, which
  // called this again, forever: the scrub froze the page.)
  // Loaded sheets are kept as their (decoded) Image, to draw tiles from.
  function loadSprite(url, then){
    if (sprites[url] && sprites[url].__ready) return true;
    if (!sprites[url]) {
      var im = new Image();
      im.decoding = 'async';
      var done = function(){ im.__ready = true; if (im.__then) im.__then(); };
      im.onload = function(){
        // Decoded off the main thread where the WebView can, before it's drawn.
        if (im.decode) im.decode().then(done, done); else done();
      };
      im.src = url;
      sprites[url] = im;
      // Keep the last few sheets only: each is a decoded 1800x1008 image,
      // and on fishtank (one page app) they piled up episode after episode.
      var keys = Object.keys(sprites);
      if (keys.length > 4) delete sprites[keys[0]];
    }
    if (then) sprites[url].__then = then;
    return false;
  }

  // The preview sits above the bar at the scrub point (kept on screen at
  // the ends), with the time it would jump to under it.
  var lastThumbT = 0;
  function renderThumb(t, pct){
    osdStimeEl.textContent = fmtSeekTime(t, currentPlaybackInfo().duration >= 3600);
    var th = null;
    try { th = thumbAt(t); } catch (e) {}
    var w = Math.round(window.innerWidth * 0.16);
    var place = function(h){
      var barW = osdScrubEl.clientWidth;
      var x = Math.max(0, Math.min(barW - w, barW * (pct || 0) / 100 - w / 2));
      seekThumbEl.style.transform = 'translateX(' + Math.round(x) + 'px)';
      seekThumbEl.style.width = w + 'px';
      if (h) seekThumbEl.style.height = h + 'px';
    };
    if (!th) { seekThumbEl.classList.remove('__ftv_has'); return; }
    // Each sheet covers 72s: load the next one the way the scrub is heading.
    // (Only one: decoding several 1800x1008 sheets at once stalled the TV.)
    var dir = t >= lastThumbT ? 1 : -1;
    lastThumbT = t;
    try { var ahead = thumbAt(t + dir * 72); if (ahead) loadSprite(ahead.url); } catch (e) {}
    if (!loadSprite(th.url, function(){ if (scrubTime !== null) renderSeekOverlay(); })) {
      if (thumbDrawn) { place(); seekThumbEl.classList.add('__ftv_has'); }   // keep the last tile
      return;
    }
    // Just the one tile, drawn into a small canvas: scaling the whole
    // 1800x1008 sheet with CSS on every step was what made scrubbing lag.
    var h = Math.round(th.h * w / th.w), d = window.devicePixelRatio || 1;
    if (!thumbCanvas) {
      thumbCanvas = document.createElement('canvas');
      thumbCanvas.style.cssText = 'display:block;width:100%;height:100%;border-radius:inherit;';
      seekThumbEl.insertBefore(thumbCanvas, seekThumbEl.firstChild);
    }
    if (thumbCanvas.width !== Math.round(w * d)) { thumbCanvas.width = Math.round(w * d); thumbCanvas.height = Math.round(h * d); }
    var key = th.url + '#' + th.x + ',' + th.y;
    if (key !== thumbDrawn) {
      thumbCanvas.getContext('2d').drawImage(sprites[th.url], th.x, th.y, th.w, th.h, 0, 0, thumbCanvas.width, thumbCanvas.height);
      thumbDrawn = key;
    }
    place(h);
    seekThumbEl.classList.add('__ftv_has');
  }
  var thumbCanvas = null, thumbDrawn = '';

  // Shows the controls, or keeps them up: they hide a few seconds after the
  // last key while playing, and stay while paused or scrubbing. Drawn at most
  // once a frame: a held remote button repeats faster than the TV can draw.
  var osdRaf = 0;
  function showSeekOverlay(){
    if (isLive()) { showLiveBar(); return; }   // no scrubbing live TV
    ensureSeekOverlay();
    if (!seekOverlayVisible) {
      var m = playbackMeta();
      osdTitleEl.textContent = osdTitle2El.textContent = m.title || 'Now playing';
      osdSeriesEl.textContent = m.series;
      // fishtank: the panel's tab names the collection, as the site's tabs do.
      osdTabEl.lastChild.textContent = (m.series ? m.series + ' \u00b7 ' : '') + 'Now playing';
      loadOsdLikes();
    }
    if (!osdRaf) osdRaf = requestAnimationFrame(function(){ osdRaf = 0; renderSeekOverlay(); });
    seekOverlayEl.classList.add('__ftv_show');
    seekOverlayVisible = true;
    armSeekOverlayHide();
  }
  function armSeekOverlayHide(){
    if (seekOverlayHideTimer) clearTimeout(seekOverlayHideTimer);
    seekOverlayHideTimer = null;
    if (scrubTime !== null || !window.__ftvIsPlaying()) return;
    seekOverlayHideTimer = setTimeout(hideSeekOverlay, 4000);
  }
  // Off an episode: its controls, pause info, scrub preview and any
  // play/pause flash go too.
  function leftPlayer(){
    holderSync();
    if (typeof scrubTime !== 'undefined' && scrubTime !== null) scrubTime = null;
    hideSeekOverlay();
    if (osdFlashEl) osdFlashEl.classList.remove('__ftv_go');
  }
  function hideSeekOverlay(){
    if (!seekOverlayEl) return;
    seekOverlayEl.classList.remove('__ftv_show');
    seekOverlayVisible = false;
    osdFocus = -1;
  }
  // Play state changed (any source, the phone remote included): keep the
  // controls up while paused, and let them time out again once playing.
  function osdPlayStateChanged(){
    if (!playingVideo()) return;
    // Finished: leave the screen to the up-next card.
    if (trackedVideo && document.contains(trackedVideo) && trackedVideo.ended) { hideSeekOverlay(); return; }
    if (!window.__ftvIsPlaying()) showSeekOverlay();
    else if (seekOverlayVisible) { renderSeekOverlay(); armSeekOverlayHide(); }
  }
  // The big play/pause icon in the middle, briefly.
  function osdFlash(name){
    ensureSeekOverlay();
    osdFlashEl.innerHTML = osdIcon(name);
    osdFlashEl.classList.add('__ftv_go');
    if (osdFlashTimer) clearTimeout(osdFlashTimer);
    osdFlashTimer = setTimeout(function(){ osdFlashEl.classList.remove('__ftv_go'); }, 650);
  }
  function osdNote(text){
    ensureSeekOverlay();
    osdNoteEl.textContent = text;
    if (osdNoteTimer) clearTimeout(osdNoteTimer);
    osdNoteTimer = setTimeout(function(){ osdNoteEl.textContent = ''; }, 2500);
    showSeekOverlay();
  }
  // mde's like / dislike and counts for the episode playing, as the TV's
  // account: { path, id, likes, dislikes, myLike, views, comments }.
  // myLike is true (liked), false (disliked) or null, as on the site.
  var osdLikes = null;
  function loadOsdLikes(){
    if (!OSD_MDE) return;
    var m = /^\/series\/[^/]+\/([^/]+)/.exec(location.pathname);
    if (!m || (osdLikes && osdLikes.path === location.pathname)) return;
    var path = location.pathname;
    osdLikes = { path: path };
    fetch('https://api.mde.tv/v1/videos/' + m[1], { credentials: 'include' }).then(function(r){ return r.json(); }).then(function(j){
      if (!osdLikes || osdLikes.path !== path) return;
      var d = j.details || {};
      osdLikes = { path: path, id: j.video && j.video.id, likes: d.likes || 0, dislikes: d.dislikes || 0,
                   myLike: d.myLike === true ? true : d.myLike === false ? false : null, views: d.views || 0, comments: d.totalComments || 0,
                   desc: (j.video && j.video.description) || '', date: (j.video && j.video.created_at) || '' };
      if (seekOverlayVisible) renderSeekOverlay();
    }).catch(function(){});
  }
  function osdCount(n){ n = n || 0; return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'K' : String(n); }
  function renderOsdLikes(){
    var on = !!(OSD_MDE && osdLikes && osdLikes.id && osdLikes.path === location.pathname);
    osdBtnEls[OSD_LIKE].hidden = osdBtnEls[OSD_DISLIKE].hidden = !on;
    if (osdStatsEl) osdStatsEl.textContent = '';
    if (osdDescEl) {
      // Shown while paused: when it came out, and what it's about.
      var dsig = on ? osdLikes.path : '';
      if (osdDescEl.__sig !== dsig) {
        osdDescEl.__sig = dsig;
        osdDescEl.textContent = '';
        if (on && (osdLikes.desc || osdLikes.date)) {
          var dt = osdLikes.date && new Date(osdLikes.date);
          if (dt && !isNaN(dt)) {
            var when = document.createElement('i');
            when.textContent = dt.toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' });
            osdDescEl.appendChild(when);
          }
          osdDescEl.appendChild(document.createTextNode(String(osdLikes.desc).replace(/\s+/g, ' ').trim()));
        }
      }
    }
    if (!on) return;
    osdBtnEls[OSD_LIKE].lastChild.textContent = osdCount(osdLikes.likes);
    osdBtnEls[OSD_DISLIKE].lastChild.textContent = osdCount(osdLikes.dislikes);
    osdBtnEls[OSD_LIKE].classList.toggle('__ftv_liked', osdLikes.myLike === true);
    osdBtnEls[OSD_DISLIKE].classList.toggle('__ftv_liked', osdLikes.myLike === false);
    var b = document.createElement('b');
    b.textContent = osdLikes.likes.toLocaleString();
    osdStatsEl.appendChild(b);
    osdStatsEl.appendChild(document.createTextNode(' likes \u00b7 ' + osdLikes.views.toLocaleString() + ' views \u00b7 ' +
      osdLikes.comments.toLocaleString() + ' comments'));
  }
  // Pressing the one that's on clears it; shown at once, then mde's counts.
  function osdLike(up){
    var L = osdLikes;
    if (!L || !L.id) return;
    var was = L.myLike;
    L.myLike = was === up ? null : up;
    if (was === true) L.likes--;
    if (was === false) L.dislikes--;
    if (L.myLike === true) L.likes++;
    if (L.myLike === false) L.dislikes++;
    renderOsdLikes();
    fetch('https://api.mde.tv/v1/videos/' + L.id + '/' + (up ? 'like' : 'dislike'), { method: 'POST', credentials: 'include' })
      .then(function(r){ if (!r.ok) throw r.status; return r.json(); })
      .then(function(d){ if (typeof d.likes === 'number') L.likes = d.likes; if (typeof d.dislikes === 'number') L.dislikes = d.dislikes; renderOsdLikes(); })
      .catch(function(){ L.myLike = was; osdNote('Couldn\u2019t reach MDE'); });
  }

  // Arrow keys while the controls are up (see __ftvNavigate).
  function osdMove(dir){
    if (dir === 'down') { if (osdFocus < 0 && scrubTime === null) osdFocus = OSD_PLAY; }
    else if (dir === 'up') osdFocus = -1;
    else if (osdFocus >= 0) {
      var i = osdFocus, d = dir === 'left' ? -1 : 1;
      do { i += d; } while (i >= 0 && i < osdBtnEls.length && !osdButtonVisible(i));
      if (i >= 0 && i < osdBtnEls.length) osdFocus = i;
    }
    showSeekOverlay();
  }
  function osdPress(){
    var what = OSD_BUTTONS[osdFocus] && OSD_BUTTONS[osdFocus][0];
    if (what === 'play') { window.__ftvTogglePlay(); return; }
    if (what === 'like' || what === 'dislike') { osdLike(what === 'like'); showSeekOverlay(); return; }
    if (what === 'restart') window.__ftvRemoteSeekTo(0);
    else if (what === 'back10') window.__ftvSeek(-10);
    else if (what === 'fwd30') window.__ftvSeek(30);
    else if (what === 'cc') window.__ftvCaptions('toggle');
    else if (what === 'next') { window.__ftvPlayNext(); return; }
    showSeekOverlay();
  }

  // MainActivity's play/pause/seek key handlers go through these instead of
  // manipulating a <video> element directly, so the same physical buttons
  // work whether the page has a same-origin video or (as turned out to be
  // the common case) a cross-origin Bunny iframe reachable only via
  // postMessage.
  window.__ftvTogglePlay = function(){
    // Not on a watch page (Play/Pause pressed while browsing): nothing to
    // control. It used to bring up the player controls anyway, which then
    // never went away and blocked BACK.
    if (!playingVideo()) return;
    if (trackedVideo && document.contains(trackedVideo)) {
      if (trackedVideo.paused) { trackedVideo.play(); osdFlash('play'); } else { trackedVideo.pause(); osdFlash('pause'); }
      showSeekOverlay();
      return;
    }
    sendPlayerCommand(playerState.playing ? 'pause' : 'play');
    playerState.playing = !playerState.playing; // optimistic; corrected by the real play/pause event if wrong
    osdFlash(playerState.playing ? 'play' : 'pause');
    showSeekOverlay();
  };

  // Unconditional pause (unlike __ftvTogglePlay) for BACK's "make sure
  // nothing keeps playing off-screen" belt-and-suspenders -- toggling could
  // have started playback instead if it was already paused.
  window.__ftvPause = function(){
    if (trackedVideo && document.contains(trackedVideo)) { trackedVideo.pause(); }
    sendPlayerCommand('pause');
    playerState.playing = false;
  };

  window.__ftvSeek = function(deltaSeconds){
    if (trackedVideo && document.contains(trackedVideo)) {
      trackedVideo.currentTime = Math.max(0, trackedVideo.currentTime + deltaSeconds);
      showSeekOverlay();
      return;
    }
    if (!findPlayerFrame()) return;
    // Position not reported yet: ask for it and seek from the answer,
    // rather than seeking relative to a made-up 0.
    if (!playerState.timeKnown) {
      pendingSeek = (pendingSeek || 0) + deltaSeconds;
      subscribePlayerEvents();
      sendPlayerCommand('getCurrentTime', undefined, 'ftvSeek');
      return;
    }
    // No getCurrentTime round trip: timeupdate keeps playerState.time fresh
    // while playing, and this optimistically advances it so back-to-back
    // seeks accumulate correctly even before the next timeupdate confirms.
    var next = Math.max(0, playerState.time + deltaSeconds);
    if (playerState.duration) { next = Math.min(next, playerState.duration); }
    playerState.time = next;
    sendPlayerCommand('setCurrentTime', next);
    showSeekOverlay();
  };

  window.__ftvScrub = function(deltaSeconds){
    if (scrubTime === null) {
      // Position not known yet (fishtank, before the player reports in):
      // fall back to a plain relative seek rather than scrub from 0.
      if (!(trackedVideo && document.contains(trackedVideo)) && !playerState.timeKnown) {
        window.__ftvSeek(deltaSeconds);
        return;
      }
      scrubTime = currentPlaybackInfo().time;
    }
    var dur = currentPlaybackInfo().duration;
    scrubTime = Math.max(0, scrubTime + deltaSeconds);
    if (dur) scrubTime = Math.min(scrubTime, Math.max(0, dur - 1));
    if (scrubTimer) clearTimeout(scrubTimer);
    scrubTimer = setTimeout(window.__ftvScrubCommit, SCRUB_COMMIT_MS);
    showSeekOverlay();
  };

  // Seek to the scrub target. Returns true if a scrub was in progress.
  // Whether a video is actually playing -- MainActivity keeps the screen
  // on only while this is true.
  window.__ftvIsPlaying = function(){
    if (trackedVideo && document.contains(trackedVideo)) return !trackedVideo.paused && !trackedVideo.ended;
    return !!(findPlayerFrame() && playerState.playing);
  };

  // For the phone remote (PhoneRemote.kt): what's on the TV, as JSON, and
  // an absolute seek for its progress bar.
  window.__ftvRemoteStatus = function(){
    var p = currentPlaybackInfo();
    var video = !!((trackedVideo && document.contains(trackedVideo)) || findPlayerFrame());
    var s = { path: location.pathname, video: video, title: '', series: '', thumb: '',
              playing: window.__ftvIsPlaying(), t: p.time || 0, dur: p.duration || 0,
              captions: window.__ftvCaptions ? window.__ftvCaptions('state') : 'none' };
    var rb = roomBox();
    if (rb) {
      // fishtank: a room of the house. It keeps the show's time, so there's
      // no position to move in (and "No signal" is still that room).
      s.video = true;
      s.room = roomName();
      s.title = s.room;
      s.playing = true;
      s.t = 0; s.dur = 0;
    } else if (video && isLive()) {
      // Live: the channel and what's on, no position (the phone's bar
      // opens its Live page instead of the player)
      var li = JSON.parse(window.__ftvLiveInfo());
      s.live = true;
      s.title = (li.channel ? li.channel + ' ' : '') + (li.name || 'Cable Box') + (li.series ? ' · ' + li.series : '');
      s.series = 'Cable Box';
      s.thumb = li.thumb || '';
      s.t = 0; s.dur = 0;
    } else if (video && location.host.indexOf('mde.tv') >= 0) {
      var og = function(k){ var m = document.querySelector('meta[property="og:' + k + '"]'); return m ? m.content : ''; };
      var crumb = document.querySelector('a[href="/series/' + location.pathname.split('/')[2] + '"]');
      s.title = cleanTitle((og('title') || document.title).replace(/\s*\|\s*MDE\.tv\s*$/i, ''));
      s.series = crumb ? cleanTitle(crumb.textContent) : '';
      s.thumb = og('image');
    } else if (video) {
      var id = episodeId();
      try { s.title = localStorage.getItem('__ftv_title_' + id) || ''; } catch (e) {}
      s.thumb = id ? ftThumb(id) : '';
    }
    return JSON.stringify(s);
  };
  window.__ftvRemoteSeekTo = function(t){
    window.__ftvSeek(t - (currentPlaybackInfo().time || 0));
  };
  // fishtank: open an episode from the phone, keeping its title for
  // Continue watching (the episode page itself doesn't say). row: the
  // episodes of its season in order, [{id, title}], so autoplay carries on
  // through the season the way it does when opened from the TV's row.
  window.__ftvRemoteEpisode = function(id, title, row, thumb){
    try {
      localStorage.setItem('__ftv_title_' + id, cleanTitle(title));
      if (row && row.length > 1) sessionStorage.setItem('__ftv_queue', JSON.stringify(row));
    } catch (e) {}
    window.__ftvGo('/episodes/' + id, { title: cleanTitle(title), thumb: thumb || ftThumb(id) });
  };
  // fishtank: switch to a live camera. Cameras are picked on the live page
  // (/) by its "Watch <name>" tile buttons; there's no URL for one. If
  // we're elsewhere, go there first and wait for the tile.
  window.__ftvRemoteCamera = function(name){
    var label = 'Watch ' + name, tries = 0;
    if (location.pathname !== '/') {
      try { sessionStorage.setItem('__ftv_cam', name); } catch (e) {}
      undoFullscreen();
      location.assign('/');
      return;
    }
    (function attempt(){
      var b = [].filter.call(document.querySelectorAll('button[aria-label]'), function(x){
        return x.getAttribute('aria-label') === label;
      })[0];
      // (the off-season replay's room tiles: by the name written on them)
      if (!b) {
        var t = [].filter.call(document.querySelectorAll('button *'), function(x){
          return !x.children.length && (x.textContent || '').trim() === name;
        })[0];
        b = t && t.closest('button');
        if (b) { clickRoomTile(b, name); return; }
      }
      if (b) { b.click(); return; }
      if (++tries < 40) setTimeout(attempt, 250);
    })();
  };
  // fishtank's off-season replay rooms: on a touch device the site takes a
  // first tap on a tile as "hover" (a preview in the tile) and only the
  // second as "open". One press is enough here: if the room hasn't opened
  // shortly after a click on a tile, it's clicked again.
  var roomReclick = null, roomReclicking = false;
  document.addEventListener('click', function(e){
    if (roomReclicking || roomReclick || location.host.indexOf('mde.tv') >= 0 || location.pathname !== '/') return;
    var b = e.target && e.target.closest && e.target.closest('button.group.cursor-pointer');
    if (!b || !b.closest('.grid')) return;
    roomReclick = setTimeout(function(){
      roomReclick = null;
      if (!document.contains(b) || document.querySelector('div.fixed.top-0 > button.group')) return;
      roomReclicking = true;
      try { b.click(); } catch (err) {}
      roomReclicking = false;
    }, 450);
  }, true);
  // fishtank's two pages: its homepage (the streams: the house's rooms) and
  // Episodes. Each gets a button to the other, beside the logo.
  function renderPageSwitch(){
    if (location.host.indexOf('mde.tv') >= 0) return;
    var p = location.pathname.replace(/\/+$/, '');
    var to = p === '' ? '/episodes' : p === '/episodes' ? '/' : null;
    var b = document.getElementById('__ftv_switch');
    if (!to) { if (b) b.remove(); return; }
    if (b && b.isConnected && b.getAttribute('href') === to) return;
    if (b) b.remove();
    b = document.createElement('a');
    b.id = '__ftv_switch';
    b.href = to;
    b.textContent = to === '/' ? 'Streams' : 'Episodes';
    b.addEventListener('click', function(e){
      // The site's own router, so the page isn't loaded from scratch.
      try { if (window.next && next.router && next.router.push) { next.router.push(to); e.preventDefault(); } } catch (err) {}
      // The cursor starts on the new page's first room or episode once it's there.
      var tries = 0, was = null;
      (function start(){
        if (location.pathname === to && (!cur || !document.contains(cur) || cur.id === '__ftv_switch')) {
          dirty = true;
          var first = to === '/' ? (roomTiles()[0] || {}).el : preferredStart(items());
          // (settled: Episodes' rows move into order as they arrive)
          if (first && first === was) { mark(first); return; }
          was = first;
        }
        if (++tries < 40) setTimeout(start, 350);
      })();
    });
    document.body.appendChild(b);
    dirty = true;
    // The other page fetched ahead, once this one has settled.
    setTimeout(function(){ try { if (b.isConnected) next.router.prefetch(to); } catch (e) {} }, 4000);
  }
  // A camera asked for while the live page was still loading (above).
  try {
    var pendingCam = sessionStorage.getItem('__ftv_cam');
    sessionStorage.removeItem('__ftv_cam');
    if (pendingCam && location.pathname === '/') setTimeout(function(){ window.__ftvRemoteCamera(pendingCam); }, 500);
  } catch (e) {}

  // Subtitles on the page's own <video> (mde): 'state' -> "on" | "off" |
  // "none"; 'toggle' flips them. fishtank's cross-origin player exposes no
  // caption control, so it reports "none".
  window.__ftvCaptions = function(op){
    var v = trackedVideo && document.contains(trackedVideo) ? trackedVideo : null;
    if (!v) return 'none';
    var subs = [];
    for (var i = 0; i < v.textTracks.length; i++) {
      var t = v.textTracks[i];
      if (t.kind === 'subtitles' || t.kind === 'captions') subs.push(t);
    }
    if (!subs.length) return 'none';
    var on = subs.some(function(t){ return t.mode === 'showing'; });
    if (op === 'toggle') {
      subs.forEach(function(t, i){ t.mode = (!on && i === 0) ? 'showing' : 'disabled'; });
      on = !on;
    }
    return on ? 'on' : 'off';
  };

  window.__ftvScrubCommit = function(){
    if (scrubTime === null) return false;
    var target = scrubTime;
    scrubTime = null;
    if (scrubTimer) { clearTimeout(scrubTimer); scrubTimer = null; }
    if (trackedVideo && document.contains(trackedVideo)) {
      trackedVideo.currentTime = target;
    } else {
      playerState.time = target;
      sendPlayerCommand('setCurrentTime', target);
    }
    showSeekOverlay();
    return true;
  };

  // Drop the scrub without seeking. Returns true if one was in progress.
  window.__ftvScrubCancel = function(){
    if (liveBack()) return true;
    if (roomBack()) return true;
    if (cancelNext()) return true;
    // mde's own up-next card: press its close button.
    var close = document.querySelector('[class*="_nextVideo"] [class*="_close"]');
    if (close) { close.click(); return true; }
    if (scrubTime !== null) {
      scrubTime = null;
      if (scrubTimer) { clearTimeout(scrubTimer); scrubTimer = null; }
      showSeekOverlay();
      return true;
    }
    // The player controls: BACK hides them first, and leaves only after.
    if (seekOverlayVisible && playingVideo()) { hideSeekOverlay(); return true; }
    return false;
  };

  // True on any dedicated watch page (never the homepage -- see the
  // hero-banner note above). D-pad navigation/activation and the focus
  // ring no-op while this is true: arrows were navigating the underlying
  // page (a "sort" button getting focused and glowing on top of the
  // video), and center was clicking whatever the cursor still happened to
  // be resting on. The physical play/pause/seek buttons are the only
  // control surface while actually watching. Deliberately not conditioned
  // on "is it actually playing" -- the cross-origin iframe's play state
  // only reaches us asynchronously via postMessage, which isn't a signal
  // worth gating on when "not the homepage" already answers the question
  // this exists to answer.
  function playingVideo(){
    if (location.pathname === '/') return null;
    if (isLive() && liveWindowed) return null;   // the guide, picture in its box
    // a content warning (Live's, or an episode's, which the site holds paused
    // until it's answered): the cursor's, to press Continue
    if (location.host.indexOf('mde.tv') >= 0 && !quietRemove && liveModal()) return null;
    checkPlayerFrame();
    return (trackedVideo && document.contains(trackedVideo)) || findPlayerFrame();
  }

  // Header/branding chrome (logo, search, account/login) shouldn't be where
  // the synthetic cursor parks by default -- it's still reachable by
  // navigating up into it, just not where a fresh page load or reset lands.
  // Content is the sensible default regardless of sign-in state: landing on
  // an account button when already logged in makes no sense, but neither
  // does needing per-site logged-in/out detection to fix just that when
  // simply never defaulting into the header (top ~70px, where both sites'
  // headers live) solves it either way -- fishtank has no equivalent to
  // mde's class-based check at all, so this also fixes fishtank always
  // defaulting onto its logo.
  // Part of the site's top bar that stays on screen as the page scrolls
  // (its search, logo, account): stuck there rather than just near the top.
  function inTopBar(el, r){
    if (el.closest('[class*="top-bar-module"], [class*="search-module"], [class*="_topBar"], header')) return true;
    if (r.top > 90) return false;
    for (var a = el; a && a !== document.body; a = a.parentElement) {
      var p = getComputedStyle(a).position;
      if (p === 'fixed' || p === 'sticky') return true;
    }
    return false;
  }
  function isChrome(el){
    if (el.closest('[class*="top-bar-module"], [class*="search-module"], [class*="_topBar"]')) return true;
    return el.getBoundingClientRect().top < 70;
  }
  function inViewport(el){
    var r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  }
  // The candidate list now reaches a screen past each edge, so the default
  // landing spot has to be chosen from what's actually on screen.
  // Where the cursor starts: the first Continue watching card (the app's
  // row, or mde's own) if that row is showing, else fishtank's "Episodes" menu button (the menu it opens
  // on launch), else the first on-screen content item.
  function preferredStart(list){
    if (isLive()) {
      var lt = livePicture();
      if (lt && list.indexOf(lt) >= 0 && !isCovered(lt)) return lt;
    }
    var rc = document.querySelector('#__ftv_recent_row a');
    if (!rc && location.host.indexOf('mde.tv') >= 0) {
      // Our Up next card goes in first, so the cursor starts on it rather
      // than on the site's first card (if it wasn't in the list yet, the
      // next try picks it up).
      if (location.pathname === '/') injectUpNext();
      // mde's own row: the section headed "Continue watching (and listening)".
      var hs = document.querySelectorAll('section h2');
      for (var h = 0; h < hs.length && !rc; h++) {
        if (/continue watching/i.test(hs[h].textContent)) {
          // (its first card that's showing: removed ones are hidden)
          rc = [].filter.call(hs[h].parentElement.querySelectorAll('a[href]'), function(a){ return a.getClientRects().length; })[0] || null;
        }
      }
    }
    if (rc && list.indexOf(rc) >= 0 && !isCovered(rc)) return rc;
    if (location.host.indexOf('fishtank') >= 0) {
      // Episodes page: the top-left episode on screen (the rows are shown in
      // reverse of their DOM order, so "first in the list" is off to the right).
      if (location.pathname === '/episodes') {
        var best = null, bt = 0, bl = 0;
        for (var k = 0; k < list.length; k++) {
          var e = list[k];
          if (!/^\/episodes\/./.test(e.getAttribute('href') || '') || !inViewport(e) || isCovered(e)) continue;
          var r = e.getBoundingClientRect();
          if (r.width < 40) continue;
          if (!best || r.top < bt - 20 || (Math.abs(r.top - bt) <= 20 && r.left < bl)) { best = e; bt = r.top; bl = r.left; }
        }
        if (best) return best;
      }
      for (var i = 0; i < list.length; i++) {
        if (list[i].tagName === 'BUTTON' && list[i].textContent.trim() === 'Episodes' && inViewport(list[i]) && !isCovered(list[i])) return list[i];
      }
    }
    return null;
  }

  // First key press after load: show the cursor, re-choosing its start in
  // case the preferred target (Continue watching, fishtank's menu) only
  // appeared after the cursor was quietly placed.
  function revealStart(){
    dirty = true;
    var pref = preferredStart(items());
    mark(pref || cur);
  }

  function pickDefault(list){
    var pref = preferredStart(list);
    if (pref) return pref;
    var firstVisible = null;
    for (var i = 0; i < list.length; i++) {
      if (!inViewport(list[i]) || isCovered(list[i])) continue;
      if (!firstVisible) firstVisible = list[i];
      if (!isChrome(list[i])) return list[i];
    }
    return firstVisible || list[0] || null;
  }

  function centre(el){
    var r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  // Set when the cursor was placed by the passive auto-focus timer below
  // rather than a real key press, so the very first press can reveal it
  // (dim + ring) instead of the screen dimming the instant the page loads,
  // before the user has touched the remote at all.
  var silentCur = false;

  function isEditable(el){
    if (!el) return false;
    var tag = el.tagName;
    if (tag === 'TEXTAREA' || el.isContentEditable) return true;
    return tag === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file|image)$/i.test(el.type);
  }

  // The selected item's zoom: how much (curZoom) and about which point
  // (curOx/curOy, px within the item). Chosen per item by fitZoom so the
  // zoomed item stays inside both the screen and every ancestor that
  // clips its overflow -- zooming from the centre pushed edge cards off
  // the screen, and cards in tight scrolling rows got their titles cut
  // off by the row. Where there's no room at all it zooms less (or not
  // at all; the lift edge still marks it) rather than getting clipped.
  var curZoom = 1, curOx = 0, curOy = 0;
  var curRect = null;          // cur's unzoomed rect
  var curRadius = null;        // cur's corner rounding, for the lift
  var curRef = null;           // cur's parent rect when curRect was taken
  var savedScale = null, savedOrigin = null;

  function fitZoom(el, r){
    var m = 6;
    var L = m, T = m, R = window.innerWidth - m, B = window.innerHeight - m;
    for (var a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      var st = getComputedStyle(a);
      if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
      var ar = a.getBoundingClientRect();
      // Screen-space rect edges only: clientWidth etc. are in the
      // element's own units, which differ under an ancestor's CSS zoom.
      if (st.overflowX !== 'visible') { L = Math.max(L, ar.left); R = Math.min(R, ar.right); }
      if (st.overflowY !== 'visible') { T = Math.max(T, ar.top); B = Math.min(B, ar.bottom); }
    }
    // Growth allowed on each side: what a centred zoom would use there
    // (half the extra), but no more than the room to the edge/clip box.
    // So a card against an edge grows inward only as much as a middle card
    // would on that side -- zooming less overall rather than spilling
    // twice as far onto its neighbour.
    // ...and no further than the gap to the nearest neighbouring item
    // that way, less a couple of px, so it never paints over the next card.
    var nL = L, nR = R, nT = T, nB = B, list = cache || [];
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (o === el || el.contains(o) || o.contains(el)) continue;
      var q = o.getBoundingClientRect();
      if (q.bottom > r.top && q.top < r.bottom) {          // same row
        if (q.left >= r.right) nR = Math.min(nR, q.left - 2);
        if (q.right <= r.left) nL = Math.max(nL, q.right + 2);
      }
      if (q.right > r.left && q.left < r.right) {          // same column
        if (q.top >= r.bottom) nB = Math.min(nB, q.top - 2);
        if (q.bottom <= r.top) nT = Math.max(nT, q.bottom + 2);
      }
    }
    function rooms(pos, size, lo, hi){
      var half = (ZOOM - 1) * size / 2;
      return [Math.max(0, Math.min(half, pos - lo)), Math.max(0, Math.min(half, hi - (pos + size)))];
    }
    var rx = rooms(r.left, r.width, nL, nR), ry = rooms(r.top, r.height, nT, nB);
    var z = Math.min(1 + (rx[0] + rx[1]) / r.width, 1 + (ry[0] + ry[1]) / r.height);
    if (!(z >= 1.02)) z = 1;
    // Origin that splits the growth in proportion to the room each side.
    function origin(size, room){
      if (z === 1 || room[0] + room[1] === 0) return size / 2;
      return size * room[0] / (room[0] + room[1]);
    }
    curZoom = z;
    curOx = origin(r.width, rx);
    curOy = origin(r.height, ry);
  }

  function zoomOn(el){
    savedScale = [el.style.getPropertyValue('scale'), el.style.getPropertyPriority('scale')];
    savedOrigin = [el.style.getPropertyValue('transform-origin'), el.style.getPropertyPriority('transform-origin')];
    el.classList.add('__ftv_focus');
    // Text fields (the search box) get the ring but no zoom.
    if (isEditable(el)) curZoom = 1;
    // As percentages, not px: inside an ancestor with CSS zoom (fishtank's
    // episodes page) local px are scaled, while curOx/curOy were measured
    // in screen px -- the zoom would then anchor slightly off the lift.
    var r = curRect || el.getBoundingClientRect();
    var px = r.width ? curOx / r.width * 100 : 50, py = r.height ? curOy / r.height * 100 : 50;
    el.style.setProperty('transform-origin', px + '% ' + py + '%', 'important');
    // (siteCss sets --ftv-zoom to 1 on an open fishtank room: it's the very
    // tile the cursor was on, and the whole picture was enlarged with it)
    el.style.setProperty('scale', 'var(--ftv-zoom, ' + curZoom + ')', 'important');
  }
  function zoomOff(el){
    el.classList.remove('__ftv_focus');
    if (savedScale) el.style.setProperty('scale', savedScale[0], savedScale[1]);
    if (savedOrigin) el.style.setProperty('transform-origin', savedOrigin[0], savedOrigin[1]);
    savedScale = savedOrigin = null;
  }

  // Moves the lift element onto the selected item at its final zoomed
  // box -- computed from the unzoomed rect, so it lands where the zoom
  // animation ends rather than wherever it is mid-transition. 'snap' skips
  // the slide animation (used while scrolling, where sliding would trail).
  function placeVeil(snap){
    if (!cur || silentCur || !document.contains(cur) || playingVideo()) {
      veil.classList.remove('__ftv_on');
      return;
    }
    // The site's React app can rebuild <body> and drop nodes it didn't
    // create, this one included -- put it back rather than lose the lift.
    if (!veil.isConnected) document.body.appendChild(veil);
    var r = curRect || cur.getBoundingClientRect();
    veil.classList.toggle('__ftv_snap', !!snap);
    var w = Math.round(r.width * curZoom) + 'px', h = Math.round(r.height * curZoom) + 'px';
    veil.style.transform = 'translate(' + (r.left + curOx * (1 - curZoom)) + 'px,' + (r.top + curOy * (1 - curZoom)) + 'px)';
    if (veil.style.width !== w) veil.style.width = w;
    if (veil.style.height !== h) veil.style.height = h;
    if (curRadius && veil.style.borderRadius !== curRadius) veil.style.borderRadius = curRadius;
    veil.classList.add('__ftv_on');
  }
  function hideVeil(){ veil.classList.remove('__ftv_on'); }

  // Scrolling moves the selected item under the fixed lift element, so
  // follow it -- once per frame, snapped. Tracked via the (unzoomed)
  // parent's movement, since cur's own rect may be mid-zoom-animation.
  var veilRaf = false;
  document.addEventListener('scroll', function(){
    if (veilRaf || !cur || !curRect || !curRef) return;
    veilRaf = true;
    requestAnimationFrame(function(){
      veilRaf = false;
      if (!cur || !curRect || !curRef || !cur.parentElement) return;
      var pr = cur.parentElement.getBoundingClientRect();
      var dx = pr.left - curRef.left, dy = pr.top - curRef.top;
      // A whole rect (right/bottom too): navigation measures from it.
      var l = curRect.left + dx, t = curRect.top + dy;
      curRect = { left: l, top: t, width: curRect.width, height: curRect.height,
                  right: l + curRect.width, bottom: t + curRect.height };
      curRef = { left: pr.left, top: pr.top };
      placeVeil(true);
    });
  }, { passive: true, capture: true });

  // The selected item's link, to find it again if the site replaces it
  // (see doNavigate); failing that, whatever covers where it was (curRect,
  // which outlives it).
  var lostHref = null;
  function refind(list){
    var i, lostRect = curRect;
    if (lostHref) for (i = 0; i < list.length; i++) if (list[i].getAttribute('href') === lostHref) return list[i];
    if (!lostRect) return null;
    var cx = lostRect.left + lostRect.width / 2, cy = lostRect.top + lostRect.height / 2, best = null, bd = 1e9;
    for (i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;   // must cover the old centre
      var d = Math.abs(r.width - lostRect.width) + Math.abs(r.height - lostRect.height);
      if (d < bd) { bd = d; best = list[i]; }
    }
    return best;
  }

  function mark(el, silent){
    if (cur) { zoomOff(cur); }
    if (cur !== el) stopPreview();
    cur = el || null;
    curRect = curRef = null;
    lostHref = cur && cur.getAttribute && cur.getAttribute('href');
    if (!cur) { silentCur = false; hideVeil(); return; }
    if (silent) { silentCur = true; return; }
    silentCur = false;
    // Never focus a text field just because the cursor passed over it, and
    // let go of one the cursor has left: a focused field connects the
    // system keyboard, which then receives the remote's keys *before* the
    // app does even while hidden -- so the next Select "pressed" the
    // keyboard's highlighted key and typed a stray "a". Text fields only
    // get focus from __ftvActivate, i.e. an actual Select on them.
    var ae = document.activeElement;
    if (ae && ae !== cur && isEditable(ae)) { try { ae.blur(); } catch (e) {} }
    if (!isEditable(cur)) { try { cur.focus({ preventScroll: true }); } catch (e) {} }
    // Targets can now be off-screen in either axis (next row below, next
    // card along a carousel), so scroll whichever axis needs it.
    var r = cur.getBoundingClientRect();
    var needY = r.top < 60 || r.bottom > window.innerHeight - 60;
    var needX = r.left < 0 || r.right > window.innerWidth;
    // Along a scrolling row: just far enough that the card is fully inside
    // the row with a bit of the next one showing, a card at a time --
    // centring it jumped the row half a screen on some presses and not at
    // all on others, and measured against the screen (not the row's own
    // edges) a card half under fishtank's panel edge never scrolled in.
    var trk = location.host.indexOf('fishtank') >= 0 ? curTrack() : null;
    if (trk) {
      var tb = trk.getBoundingClientRect(), pad = Math.min(60, r.width * 0.35);
      var want = r.left < tb.left + pad ? r.left - (tb.left + pad) : r.right > tb.right - pad ? r.right - (tb.right - pad) : 0;
      if (want) {
        var x0 = r.left;
        trk.scrollLeft += want;
        var moved = x0 - cur.getBoundingClientRect().left;
        // Inside a CSS zoom the scroll and the rects can use different
        // units: correct once by the ratio actually seen.
        if (moved && Math.abs(moved - want) > 2) trk.scrollLeft += (want - moved) * (want / moved);
        r = cur.getBoundingClientRect();
      }
      needX = false;
    }
    if (needY || needX) {
      try {
        cur.scrollIntoView({ block: needY ? 'center' : 'nearest', inline: needX ? 'center' : 'nearest', behavior: 'auto' });
      } catch (e) { cur.scrollIntoView(); }
    }
    // Whether it was covered was decided (and remembered) while it was a
    // candidate -- maybe half past a row's edge, before the scroll above
    // brought it in -- and the next press then saw it as "covered" and
    // reset the cursor to the start of the page. Ask again when needed.
    coveredMemo.delete(cur);
    // Measure (unzoomed) after any scroll, then zoom and move the lift.
    curRect = cur.getBoundingClientRect();
    var pr = cur.parentElement && cur.parentElement.getBoundingClientRect();
    curRef = pr ? { left: pr.left, top: pr.top } : null;
    // Read before zoomOn's writes, so it doesn't force a second style pass.
    curRadius = getComputedStyle(cur).borderRadius || '6px';
    fitZoom(cur, curRect);
    zoomOn(cur);
    placeVeil(false);
    watchSpotlight();
    updateSpotlightVideo();
    updatePreview();
  }

  // mde: rest the cursor on an episode card and, after a moment, its
  // thumbnail becomes the episode's animated preview (the site's own
  // 320x180 preview.webp -- an image, not a video, so no video decoder).
  // Back to the still as soon as the cursor moves on, and after 20 seconds
  // if it doesn't: a moving image makes the stick redraw the whole screen
  // ~25 times a second (some 60% of a CPU core), and a TV left sitting on
  // a card would do that for as long as it's on.
  var prevTimer = null, prevImg = null, prevEndTimer = null, videoInfoCache = {};
  function videoInfo(tag){
    if (!videoInfoCache[tag]) videoInfoCache[tag] = fetch('https://api.mde.tv/v1/videos/' + encodeURIComponent(tag), { credentials: 'include' })
      .then(function(r){ return r.json(); }).then(function(j){ return j.video || null; })
      .catch(function(){ delete videoInfoCache[tag]; return null; });
    return videoInfoCache[tag];
  }
  function stopPreview(){
    if (prevTimer) { clearTimeout(prevTimer); prevTimer = null; }
    if (prevEndTimer) { clearTimeout(prevEndTimer); prevEndTimer = null; }
    if (prevImg) {
      if (prevImg.__ftvOrig) { prevImg.src = prevImg.__ftvOrig; if (prevImg.__ftvOrigSet) prevImg.setAttribute('srcset', prevImg.__ftvOrigSet); }
      prevImg.__ftvOrig = prevImg.__ftvOrigSet = null;
      prevImg = null;
    }
  }
  function updatePreview(){
    stopPreview();
    if (location.host.indexOf('mde.tv') < 0 || !cur || silentCur || playingVideo() || spotlightOf(cur)) return;
    var a = cur.closest && cur.closest('a[href]');
    var m = a && /^\/series\/[^/]+\/([^/?#]+)$/.exec(a.getAttribute('href') || '');
    if (!m || a.closest('[data-ftv-upnext]')) return;   // Up next keeps the show's artwork
    var img = a.querySelector('img');
    if (!img) return;
    var el = cur;
    prevTimer = setTimeout(function(){
      prevTimer = null;
      videoInfo(m[1]).then(function(v){
        if (!v || !v.preview || cur !== el || !document.contains(img)) return;
        stopPreview();
        prevImg = img;
        img.__ftvOrig = img.currentSrc || img.src;
        img.__ftvOrigSet = img.getAttribute('srcset');
        img.removeAttribute('srcset');
        img.src = v.preview;
        prevEndTimer = setTimeout(stopPreview, 20000);
      });
    }, 900);
  }

  window.__ftvReset = function(){
    if (playingVideo()) return;
    if (cur) { zoomOff(cur); }
    cur = null;
    hideVeil();
    var list = items();
    if (list.length) { mark(pickDefault(list)); }
  };

  // Nearest scrollable ancestor along one axis -- used to scroll a
  // horizontally-scrolling carousel row when the D-pad reaches its last
  // on-screen card, the same way vertical scrolling already falls back to
  // window.scrollBy when nothing more is focusable that way.
  function scrollableAncestor(el, axis){
    var node = el && el.parentElement;
    while (node && node !== document.body) {
      var s = getComputedStyle(node);
      if (axis === 'x') {
        if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 4) return node;
        // fishtank's episode rows: every card is in a long list clipped by
        // an overflow:hidden panel (paged by its own hidden buttons), which
        // scrollIntoView still scrolls. Only well over its width, so a
        // clipped title or badge doesn't count as a row.
        if (s.overflowX === 'hidden' && node.clientWidth > 300 && node.scrollWidth > node.clientWidth * 1.25) return node;
      } else {
        if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 4) return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  // The scrolling row the cursor is in (or null), looked up once per item
  // rather than on every LEFT/RIGHT (it walks every ancestor's style).
  var trackFor = null, trackOfCur = null;
  function curTrack(){
    if (trackFor !== cur) { trackFor = cur; trackOfCur = cur && scrollableAncestor(cur, 'x'); }
    return trackOfCur;
  }

  // The last press's best few candidates, for checking navigation over
  // devtools (window.__ftvLastScores()).
  var lastScored = [];
  // The cursor's element, for checking navigation over devtools.
  window.__ftvCur = function(){ return cur; };

  window.__ftvLastScores = function(){
    return lastScored.map(function(s){
      var e = s.el, r = e.getBoundingClientRect();
      return Math.round(s.score) + ' ' + (e.getAttribute('href') || e.tagName) + ' @' + Math.round(r.top) + (isCovered(e) ? ' covered' : '');
    }).join(' | ');
  };

  // a: the cursor's rect, b: a candidate's.
  function inBeam(a, b, dir){
    if (dir === 'left' || dir === 'right') return b.bottom > a.top + 2 && b.top < a.bottom - 2;
    return b.right > a.left + 2 && b.left < a.right - 2;
  }

  function nearest(list, dir){
    // The cursor's own box unzoomed (curRect, kept up to date on scroll):
    // measured live it's up to 10% bigger and off-centre, or mid-animation
    // on a quick press, so the same press could pick differently.
    var a = curRect || cur.getBoundingClientRect();
    var c = { x: a.left + a.width / 2, y: a.top + a.height / 2 };
    var scored = [];

    // Left/right inside a horizontally-scrolling carousel must stay locked
    // to that row -- it should only ever continue along the row or stop at
    // its end, never drift into a different row/section just because
    // something there scored better than nothing. Without this, reaching
    // the last card in a row could jump the cursor down into the next
    // section entirely (this got a lot more likely to bite once the Series
    // grid went from 2 columns to 4 -- more rows means more diagonal
    // neighbours close enough to out-score a genuinely-empty "next" slot).
    var track = (dir === 'left' || dir === 'right') ? curTrack() : null;
    var ftLine = (dir === 'left' || dir === 'right') && location.host.indexOf('fishtank') >= 0;
    var wideW = window.innerWidth * 0.6;
    var curInTopBar = dir === 'up' && inTopBar(cur, a);
    var se = document.scrollingElement || document.documentElement;
    var pageScrolledDown = dir === 'up' && !curInTopBar && Math.max(window.scrollY || 0, se.scrollTop || 0) > 40;

    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === cur) continue;
      if (track && !track.contains(el)) continue;
      // Each candidate measured once, and nothing written in between, so
      // these reads share one layout.
      var b = el.getBoundingClientRect();
      var p = { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      var dx = p.x - c.x;
      var dy = p.y - c.y;
      var along, across;

      if (dir === 'left')       { along = -dx; across = Math.abs(dy); }
      else if (dir === 'right') { along =  dx; across = Math.abs(dy); }
      else if (dir === 'up')    { along = -dy; across = Math.abs(dx); }
      else                      { along =  dy; across = Math.abs(dx); }

      if (along <= 4) continue;              // wrong side of the cursor
      // A full-width item (mde's Spotlight) measured centre to centre is
      // "far" from everything beside its middle, so DOWN from Continue
      // watching skipped it for a card further down, and UP from it went
      // to the search box. Measure edge to edge when either side is that wide.
      if (dir !== 'left' && dir !== 'right' && (a.width > wideW || b.width > wideW)) {
        along = Math.max(5, dir === 'up' ? a.top - b.bottom : b.top - a.bottom);
        across = Math.max(0, b.left - a.right, a.left - b.right);
      }
      var score = along + across * 2.5;      // prefer straight ahead over diagonal
      // Anything in line with the cursor (overlapping it across the
      // direction of travel) beats everything that isn't, however close --
      // as Android's own focus search does. Without this, RIGHT from a
      // section's tabs went down into the nearby cards and that section's
      // far-right "View All" link could never be reached.
      if (!inBeam(a, b, dir)) {
        // fishtank: Left/Right never leave the line the cursor is on (from a
        // row's last tab or View All they dropped into the cards below).
        if (ftLine) continue;
        score += 1e6;
      }
      // UP through the page doesn't stop at the top bar (it stays on screen,
      // so it was nearly always "closest" and every other press landed on
      // the search box). It's reached only from the very top of the page:
      // further down, with the rows above out of the candidates' reach, UP
      // scrolls the page instead (doNavigate's fallback) of jumping to it.
      if (dir === 'up' && !curInTopBar && inTopBar(el, b)) {
        if (pageScrolledDown) continue;
        score += 1e7;
      }
      scored.push({ el: el, score: score, r: b });
    }
    // UP/DOWN never skip a row: anything with another candidate entirely
    // between it and the cursor loses to that nearer row. (A full-width
    // item -- mde's Spotlight -- measured edge to edge scored close enough
    // that UP from the New row could jump over Continue watching.)
    if (dir === 'up' || dir === 'down') {
      for (var x = 0; x < scored.length; x++) {
        var X = scored[x].r;
        if (scored[x].score >= 1e7) continue;
        for (var y = 0; y < scored.length; y++) {
          if (y === x || scored[y].score >= 1e7) continue;
          var Y = scored[y].r;
          var between = dir === 'up' ? (Y.top >= X.bottom - 2 && Y.bottom <= a.top + 2)
                                     : (Y.bottom <= X.top + 2 && Y.top >= a.bottom - 2);
          if (between) { scored[x].score += 2e6; break; }
        }
      }
    }
    // Best first, skipping anything hidden under something else.
    scored.sort(function(a, b){ return a.score - b.score; });
    lastScored = scored.slice(0, 6);
    for (var j = 0; j < scored.length; j++) {
      // A card half under the edge of the row being moved along is only
      // clipped by that row (mark scrolls it in), not hidden by something
      // else: counting it as covered skipped every other card at the edge.
      if (!isCovered(scored[j].el) || (track && track.contains(scored[j].el))) return scored[j].el;
    }
    return null;
  }

  // ---- mde Live ----------------------------------------------------------
  // The site's Live page is a TV channel guide: a picture, the channel's
  // info and the guide below. On the TV, tuning in (Select on "Press to
  // tune in", a channel or a programme in the guide) puts the channel full
  // screen; Up/Down there change channel, as on a TV, with a banner saying
  // what's on; Back goes to the guide with the picture still playing in its
  // box, and Select on the picture goes full screen again.
  var liveWindowed = false, liveBarEl = null, liveBarTimer = null, liveBarStyled = false, liveFrom = null;
  // (The site moved the page from /live to /cable-box in 2026-11; /live
  // redirects there. Both are known, in case it moves back.)
  var LIVE_PATH = '/cable-box';
  function isLivePath(){ return location.pathname === LIVE_PATH || location.pathname === '/live'; }
  function isLive(){ return location.host.indexOf('mde.tv') >= 0 && isLivePath(); }
  function liveVideo(){ return document.querySelector('[class*="_screen"] video'); }
  function liveFull(){
    liveWindowed = false;
    liveFrom = cur;   // where Back puts the cursor
    var t = document.querySelector('[class*="_screen"] [class*="_tuneIn"]');
    if (t) { t.click(); return; }   // starts the picture, whose play event goes full screen
    var v = liveVideo();
    if (!v) return;
    trackedVideo = v;
    if (v.paused) { try { var p = v.play(); if (p && p.catch) p.catch(function(){}); } catch (e) {} }
    maybeAutoFullscreen(v);
  }
  // The first time a playing video changes size, Fire OS can move it to its
  // new place without shrinking it (cropped); a second, tiny change of size
  // (siteCss html.__ftv_nudge) puts it right.
  var nudgeTimers = [];
  function nudgeVideo(){
    nudgeTimers.forEach(clearTimeout);
    nudgeTimers = [1200, 2400].map(function(ms, i){
      return setTimeout(function(){ document.documentElement.classList.toggle('__ftv_nudge', i === 0); }, ms);
    });
  }
  function liveBack(){
    if (!isLive() || liveWindowed || !fullscreenEl) return false;
    liveWindowed = true;
    undoFullscreen();
    nudgeVideo();
    dirty = true;
    var back = liveFrom && document.contains(liveFrom) ? liveFrom : document.querySelector('[class*="_screen"] .media-skin');
    liveFrom = null;
    if (back) { try { mark(back); } catch (e) {} }
    return true;
  }
  // The remote: Down goes down the guide's list (1 to 2), Up back up it.
  function liveKey(dir){
    if (dir === 'up' || dir === 'down') liveChannel(dir === 'down' ? 1 : -1);
    else showLiveBar();
  }
  // One channel on (+1, the site's Next channel) or back (-1).
  function liveChannel(step){
    var b = document.querySelector('button[aria-label="' + (step > 0 ? 'Next' : 'Previous') + ' channel"]');
    if (b) { liveStatic(); b.click(); }
    showLiveBar();
    setTimeout(showLiveBar, 350);   // once the site has the new channel's info
  }
  // mde Live's streams come in VP9 and HEVC at unusual widths (1949x720,
  // 2924x1080). The Fire TV Stick 4K Max's HEVC decoder can't do those: it
  // puts the picture in a 1920x1088 frame and leaves the rest green. So on
  // the Live page the player is told HEVC isn't available, and picks the
  // VP9 version, which plays correctly. AV1 too: the stick decoded it with
  // far more effort and the player settled for 1300x480; VP9 runs on the
  // stick's hardware decoder at 1950x720 with ~2% dropped frames.
  // (Episodes are left as they are.)
  (function(){
    if (location.host.indexOf('mde.tv') < 0) return;
    [window.MediaSource, window.ManagedMediaSource].forEach(function(MS){
      if (!MS || !MS.isTypeSupported || MS.isTypeSupported.__ftv) return;
      var orig = MS.isTypeSupported.bind(MS);
      var f = function(t){
        if (isLivePath() && /\b(hvc1|hev1|av01)\b/i.test(String(t)) &&
            orig('video/mp4; codecs="vp09.00.40.08.00.01.01.01.00"')) return false;
        return orig(t);
      };
      f.__ftv = true;
      MS.isTypeSupported = f;
    });
    // ...and a single quality. When the player stepped from one quality to
    // another mid-stream (480p to 720p, a different picture size), the
    // stick's hardware decoder went wrong again: the picture squashed into
    // a band, garbage down the side. A stream that starts at one size stays
    // clean, so the Live page's quality list (the HLS master playlist) is cut
    // to one VP9 version: the best at 720p or below (~2% dropped frames).
    var pickOne = function(text){
      if (!isLivePath() || typeof text !== 'string' || text.indexOf('#EXT-X-STREAM-INF') < 0) return text;
      var lines = text.split('\n'), rest = [], vars = [];
      for (var i = 0; i < lines.length; i++) {
        if (/^#EXT-X-STREAM-INF/.test(lines[i])) { vars.push([lines[i], lines[i + 1]]); i++; }
        else rest.push(lines[i]);
      }
      // VP9 at 720p or below if there is one (the odd-width streams), else
      // H.264 at 1080p or below (some programmes only come in H.264).
      var pick = function(codec, maxH){
        var best = null, bh = 0;
        vars.forEach(function(v){
          var h = +((/RESOLUTION=\d+x(\d+)/.exec(v[0]) || [])[1] || 0);
          if (codec.test(v[0]) && h <= maxH && h > bh) { best = v; bh = h; }
        });
        return best;
      };
      var best = pick(/vp09/, 720) || pick(/avc1/, 1080);
      return best ? rest.concat(best).join('\n') : text;
    };
    ['responseText', 'response'].forEach(function(k){
      var d = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, k);
      if (!d || !d.get || d.get.__ftv) return;
      var g = function(){ return pickOne(d.get.call(this)); };
      g.__ftv = true;
      Object.defineProperty(XMLHttpRequest.prototype, k, { get: g, configurable: true, enumerable: d.enumerable });
    });
  })();
  // The guide shows an hour and a half: Right on a channel's last programme
  // pages it 30 minutes later (its own Later button), and Left on the first
  // pages back, until it's at the present (then Left goes to the channel,
  // as before). The cursor stays on the same channel.
  function liveGuidePage(dir){
    if (!isLive() || (dir !== 'left' && dir !== 'right') || !cur || !cur.matches || !cur.matches('button[class*="_guideCell"]')) return false;
    var row = cur.closest('[class*="_guideRow"]');
    var cells = row ? row.querySelectorAll('button[class*="_guideCell"]') : [];
    if (!cells.length || cur !== cells[dir === 'right' ? cells.length - 1 : 0]) return false;
    if (dir === 'left') {
      var nl = document.querySelector('[class*="_guideNowLine"]');
      if (nl && nl.getClientRects().length) return false;   // already at the present
    }
    var btn = document.querySelector('button[class*="_guideArrow"][aria-label="' + (dir === 'right' ? 'Later' : 'Earlier') + '"]');
    if (!btn || btn.disabled) return false;
    var ri = [].indexOf.call(document.querySelectorAll('[class*="_guideRow"]'), row);
    btn.click();
    setTimeout(function(){
      var rr = document.querySelectorAll('[class*="_guideRow"]')[ri];
      var cs = rr ? rr.querySelectorAll('button[class*="_guideCell"]') : [];
      if (!cs.length) return;
      dirty = true;
      mark(cs[dir === 'right' ? cs.length - 1 : 0]);
      if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound(dir); } catch (e) {} }
    }, 120);
    return true;
  }

  // The picture: "Press to tune in" before tuning in, after it the player.
  function livePicture(){
    var t = document.querySelector('[class*="_screen"] [class*="_tuneIn"]');
    return t || document.querySelector('[class*="_screen"] .media-skin');
  }
  // Opened by a client-side route (the top bar's Live button), the cursor
  // was left up on that button: put it on the picture once that's drawn.
  function livePlace(){
    var tries = 0;
    (function go(){
      if (!isLive() || ++tries > 20) return;
      // (the user has already moved into the page)
      if (cur && !silentCur && document.contains(cur) && cur.closest('main') && !isCovered(cur)) return;
      var p = livePicture();
      if (!p || !p.getClientRects().length) { setTimeout(go, 300); return; }
      dirty = true;
      mark(p);
    })();
  }
  // Down from the picture goes to the guide -- the tuned channel's programme
  // on now -- rather than the Theme or Hide guide buttons; Up from the
  // guide's first channel comes back to the picture.
  function liveJump(dir){
    if (!isLive() || !cur || !cur.closest) return false;
    var target = null;
    if (dir === 'down' && cur.closest('[class*="_screen"]')) {
      var row = document.querySelector('[class*="_guideRow"][class*="_tuned"]') || document.querySelector('[class*="_guideRow"]');
      target = row && (row.querySelector('button[class*="_guideCell"][class*="_onNow"]') || row.querySelector('button[class*="_guideCell"]'));
    } else if (dir === 'up' && cur.closest('[class*="_guideRow"]') === document.querySelector('[class*="_guideRow"]')) {
      target = livePicture();
    }
    if (!target) return false;
    dirty = true;
    mark(target);
    if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound(dir); } catch (e) {} }
    return true;
  }

  // ---- The schedule, for the phone ---------------------------------------
  // The site works each channel's programmes out itself and only draws an
  // hour and a half of them, so they're read off its own guide: the Live
  // page loaded out of sight, paged on 30 minutes at a time for 8 hours.
  // The page on screen isn't touched; the guide's shown/hidden setting the
  // hidden copy may change is put back. Kept for 10 minutes.
  var liveSched = null, liveSchedAt = 0, liveSchedFrame = null;
  window.__ftvLiveSchedule = function(){
    var fresh = liveSched && Date.now() - liveSchedAt < 10 * 60 * 1000;
    if (!fresh && !liveSchedFrame) buildLiveSchedule();
    // Each programme's picture and description, from the Live page's videos.
    var th = null;
    try { th = isLive() && liveThumbs(); } catch (e) {}
    if (th && liveSched) liveSched.forEach(function(c){ c.programs.forEach(function(p){
      if (p.thumb !== undefined) return;
      var m = th.meta(p.title, p.sub);
      p.thumb = m.thumb; p.desc = m.desc;
    }); });
    return JSON.stringify({ ready: !!fresh, channels: liveSched || [] });
  };
  function buildLiveSchedule(){
    var keys = ['live-guide', 'live-info'], keep = {};
    try { keys.forEach(function(k){ keep[k] = localStorage.getItem(k); }); } catch (e) {}
    var f = liveSchedFrame = document.createElement('iframe');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText = 'position:fixed;left:-3000px;top:0;width:960px;height:540px;visibility:hidden;pointer-events:none;border:0;';
    f.src = LIVE_PATH;
    var chans = {}, order = [], steps = 0, t0 = Date.now();
    var done = function(){
      try { keys.forEach(function(k){ if (keep[k] === null) localStorage.removeItem(k); else localStorage.setItem(k, keep[k]); }); } catch (e) {}
      f.remove();
      liveSchedFrame = null;
      if (order.length) {
        liveSched = order.map(function(n){ return chans[n]; });
        liveSchedAt = Date.now();
      }
    };
    var clean = function(t){ return String(t || '').replace(/[\u25C4\u25BA]/g, '').replace(/\s+/g, ' ').trim(); };
    var collect = function(d){
      [].forEach.call(d.querySelectorAll('[class*="_guideRow"]'), function(r){
        var numEl = r.querySelector('[class*="_guideChannelNumber"]'), nameEl = r.querySelector('[class*="_guideChannelName"] > span');
        var n = numEl ? +numEl.textContent.trim() : 0;
        if (!n) return;
        if (!chans[n]) { chans[n] = { num: n, name: nameEl ? clean(nameEl.textContent) : '', programs: [] }; order.push(n); }
        var c = chans[n];
        [].forEach.call(r.querySelectorAll('button[class*="_guideCell"]'), function(b){
          var m = /(\d+:\d+\s*[AP]M)\s+to\s+(\d+:\d+\s*[AP]M)/i.exec(b.getAttribute('aria-label') || '');
          if (!m) return;
          var key = m[1] + '-' + m[2];
          if (c.programs.some(function(p){ return p.key === key; })) return;
          var tt = b.querySelector('[class*="_guideCellTitle"]'), sb = b.querySelector('[class*="_guideCellSub"]');
          c.programs.push({ key: key, from: m[1], to: m[2], title: clean(tt && tt.textContent), sub: clean(sb && sb.textContent),
                            now: /_onNow/.test(b.className) });
        });
      });
    };
    var poll = setInterval(function(){
      var d = null;
      try { d = f.contentDocument; } catch (e) {}
      if (Date.now() - t0 > 40000) { clearInterval(poll); done(); return; }
      if (!d) return;
      var tg = d.querySelector('button[class*="_guideToggle"][aria-expanded="false"]');
      if (tg) { tg.click(); return; }
      if (!d.querySelector('[class*="_guideRow"] button[class*="_guideCell"]')) return;
      collect(d);
      var later = d.querySelector('button[class*="_guideArrow"][aria-label="Later"]');
      if (++steps > 16 || !later) { clearInterval(poll); done(); return; }
      later.click();
    }, 250);
    document.documentElement.appendChild(f);
  }

  // The content warning the site puts up before some programmes, if open.
  function liveModal(){
    var m = document.querySelector('[class*="_modalContainer"]');
    return m && shown(m) ? m : null;
  }

  // ---- Static between channels -------------------------------------------
  // Changing channel shows TV static (with a little of its hiss) until the
  // new channel's picture is moving: at least a moment, at most a few
  // seconds, and it stops for a content warning.
  var staticEl = null, staticCanvas = null, staticNoise = null, staticRaf = 0, staticUntil = 0, staticMin = 0, staticAudio = null, staticDone = null;
  function liveStatic(){
    if (!staticEl) {
      staticEl = document.createElement('div');
      staticEl.id = '__ftv_static';
      staticEl.style.cssText = 'position:fixed;inset:0;z-index:2147483300;background:#000;pointer-events:none;opacity:0;transition:opacity .25s;';
      // Soft, like an analogue set's snow rather than sharp digital noise:
      // drawn small and scaled up smoothly, blurred, lower contrast, each
      // frame laid over the last; scanlines and a darker edge on top.
      staticCanvas = document.createElement('canvas');
      staticCanvas.width = 192; staticCanvas.height = 108;
      staticCanvas.style.cssText = 'width:100%;height:100%;display:block;filter:blur(1.4px) contrast(.85) brightness(.9) saturate(.6);';
      staticEl.appendChild(staticCanvas);
      var over = document.createElement('div');
      over.style.cssText = 'position:absolute;inset:0;' +
        'background:repeating-linear-gradient(0deg,rgba(0,0,0,.18) 0 1px,transparent 1px 3px),' +
        'radial-gradient(ellipse at center,transparent 55%,rgba(0,0,0,.55) 100%);';
      staticEl.appendChild(over);
      staticNoise = document.createElement('canvas');
      staticNoise.width = staticCanvas.width; staticNoise.height = staticCanvas.height;
      document.documentElement.appendChild(staticEl);
    }
    var now = Date.now();
    staticMin = now + 450;
    staticUntil = now + 3500;
    staticEl.style.opacity = '1';
    staticHiss(true);
    if (!staticRaf) staticRaf = requestAnimationFrame(staticFrame);
    // Over once the picture moves again (a new channel's first frames).
    var v = liveVideo();
    if (staticDone && staticDone.v) staticDone.v.removeEventListener('timeupdate', staticDone);
    staticDone = null;
    if (v) {
      var t0 = v.currentTime, src = v.currentSrc;
      var done = function(){
        if (v.currentSrc === src && Math.abs(v.currentTime - t0) < 0.5) return;   // still the old channel
        if (v.paused || v.readyState < 3) return;
        v.removeEventListener('timeupdate', done);
        if (staticDone === done) staticDone = null;
        staticUntil = Math.min(staticUntil, Math.max(Date.now(), staticMin) + 120);
      };
      done.v = v;
      staticDone = done;
      v.addEventListener('timeupdate', done);
    }
  }
  function staticFrame(){
    var now = Date.now();
    if (now >= staticUntil || (liveModal() && now >= staticMin)) {
      staticRaf = 0;
      staticEl.style.opacity = '0';
      staticHiss(false);
      return;
    }
    var nctx = staticNoise.getContext('2d'), w = staticNoise.width, h = staticNoise.height;
    var im = nctx.createImageData(w, h), px = new Uint32Array(im.data.buffer);
    // a gentle brighter band that drifts down the screen, as on an old set
    var band = (now / 12) % (h * 1.8) - h * 0.4;
    for (var y = 0, i = 0; y < h; y++) {
      var dy = (y - band) / 16, lift = 28 * Math.exp(-dy * dy);
      for (var x = 0; x < w; x++, i++) {
        var g = (45 + Math.random() * 130 + lift) | 0;
        // a faint cool tint, as the phosphor had
        px[i] = 0xff000000 | (Math.min(255, g + 8) << 16) | (g << 8) | Math.max(0, g - 6);
      }
    }
    nctx.putImageData(im, 0, 0);
    var ctx = staticCanvas.getContext('2d');
    ctx.globalAlpha = 0.55;   // each frame partly over the last: softer flicker
    ctx.drawImage(staticNoise, 0, 0);
    ctx.globalAlpha = 1;
    staticRaf = requestAnimationFrame(staticFrame);
  }
  // White noise, quiet, faded in and out (Web Audio; nothing to download).
  function staticHiss(on){
    try {
      if (on) {
        if (staticAudio) return;
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        var ac = staticHiss.ac || (staticHiss.ac = new AC());
        if (ac.state === 'suspended') ac.resume();
        var len = ac.sampleRate, buf = ac.createBuffer(1, len, ac.sampleRate), d = buf.getChannelData(0);
        for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        var src = ac.createBufferSource(); src.buffer = buf; src.loop = true;
        // soft: the top end taken off, a little quieter, eased in
        var bp = ac.createBiquadFilter(); bp.type = 'lowpass'; bp.frequency.value = 1800; bp.Q.value = 0.3;
        var g = ac.createGain(); g.gain.setValueAtTime(0, ac.currentTime); g.gain.linearRampToValueAtTime(0.045, ac.currentTime + 0.15);
        src.connect(bp); bp.connect(g); g.connect(ac.destination);
        src.start();
        staticAudio = { src: src, g: g, ac: ac };
      } else if (staticAudio) {
        var a = staticAudio; staticAudio = null;
        a.g.gain.linearRampToValueAtTime(0, a.ac.currentTime + 0.25);
        setTimeout(function(){ try { a.src.stop(); } catch (e) {} }, 320);
      }
    } catch (e) {}
  }

  // ---- Live from the phone (PhoneRemote's /api/live) ----------------------
  // The channels and what's on each, read off the guide (the site works the
  // schedule out itself; there's no list to ask for).
  // The Live page's own list of videos (in its React state), by show and
  // title: a programme's thumbnail, or failing that one of its show's.
  var liveThumbIdx = null;
  function liveThumbs(){
    if (liveThumbIdx) return liveThumbIdx;
    var page = document.querySelector('[class*="_page"]');
    var k = page && Object.keys(page).filter(function(x){ return x.indexOf('__reactFiber') === 0; })[0];
    var vids = null;
    for (var f = k && page[k]; f && !vids; f = f.return) {
      for (var h = f.memoizedState, i = 0; h && i < 80 && !vids; h = h.next, i++) {
        var v = h.memoizedState;
        if (Array.isArray(v) && v.length > 20 && v[0] && v[0].seriesTag && 'thumbnail' in v[0]) vids = v;
      }
      if (f.tag === 3) break;   // the root
    }
    if (!vids) return null;
    var norm = function(t){ return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };
    var byTitle = {}, byShow = {};
    vids.forEach(function(v){
      var e = { thumb: v.thumbnail || '', desc: String(v.description || '').replace(/\s+/g, ' ').trim() };
      byTitle[norm(v.seriesName) + '|' + norm(v.title)] = e;
      if (!byTitle['|' + norm(v.title)]) byTitle['|' + norm(v.title)] = e;
      if (v.thumbnail && !byShow[norm(v.seriesName)]) byShow[norm(v.seriesName)] = { thumb: v.thumbnail, desc: '' };
    });
    // th(show, title): the thumbnail; th.meta(show, title): {thumb, desc}
    // (desc only for the episode itself, not a stand-in from its show).
    var meta = function(show, title){
      var e = byTitle[norm(show) + '|' + norm(title)] || byTitle['|' + norm(title)];
      var s = byShow[norm(show)];
      return { thumb: (e && e.thumb) || (s && s.thumb) || '', desc: (e && e.desc) || '' };
    };
    liveThumbIdx = function(show, title){ return meta(show, title).thumb; };
    liveThumbIdx.meta = meta;
    return liveThumbIdx;
  }
  window.__ftvLiveInfo = function(){
    var th = null;
    try { th = liveThumbs(); } catch (e) {}
    var q = function(r, sel){ var e = r.querySelector(sel); return e ? e.textContent.replace(/\s+/g, ' ').trim() : ''; };
    var arrows = function(t){ return t.replace(/^[\u25C4\u25BA\s]+|[\u25C4\u25BA\s]+$/g, ''); };
    var chans = [].map.call(document.querySelectorAll('[class*="_guideRow"]'), function(r){
      var now = r.querySelector('[class*="_guideCell"][class*="_onNow"]') || r.querySelector('[class*="_guideCell"]');
      return { num: +q(r, '[class*="_guideChannelNumber"]') || 0,
               name: q(r, '[class*="_guideChannelName"] > span'),
               about: q(r, '[class*="_guideChannelName"] small'),
               show: now ? arrows(q(now, '[class*="_guideCellTitle"]')) : '',
               sub: now ? arrows(q(now, '[class*="_guideCellSub"]')) : '',
               tuned: /_tuned/.test(r.className) };
    });
    chans.forEach(function(c){ c.thumb = th ? th(c.show, c.sub) : ''; 
    });
    var d = document;
    var ch = q(d, '[class*="_infoChannel"] > span');
    var m = liveModal();
    var info = { block: q(d, '[class*="_infoBlock"]'), series: q(d, '[class*="_infoSeries"]'),
                 title: q(d, '[class*="_infoTitle"]'), time: q(d, '[class*="_infoTime"]'), next: q(d, '[class*="_infoNext"]') };
    // With the info panel hidden (Hide info) those are gone: what's on comes
    // from the tuned channel's row of the guide instead.
    var tunedRow = d.querySelector('[class*="_guideRow"][class*="_tuned"]');
    if (!info.series && tunedRow) {
      var cells = tunedRow.querySelectorAll('button[class*="_guideCell"]');
      var on = tunedRow.querySelector('button[class*="_guideCell"][class*="_onNow"]') || cells[0];
      if (on) {
        info.series = arrows(q(on, '[class*="_guideCellTitle"]'));
        info.title = arrows(q(on, '[class*="_guideCellSub"]'));
        var tm = /(\d+:\d+\s*[AP]M)\s+to\s+(\d+:\d+\s*[AP]M)/i.exec(on.getAttribute('aria-label') || '');
        if (tm) info.time = tm[1] + ' to ' + tm[2];
        var nx = cells[[].indexOf.call(cells, on) + 1];
        var nt = nx && /(\d+:\d+\s*[AP]M)/i.exec(nx.getAttribute('aria-label') || '');
        if (nx && nt) info.next = 'Up next ' + nt[1] + ': ' + arrows(q(nx, '[class*="_guideCellTitle"]'));
      }
    }
    if (!ch && tunedRow) ch = q(tunedRow, '[class*="_guideChannelNumber"]') + ' ' + q(tunedRow, '[class*="_guideChannelName"] > span');
    return JSON.stringify({
      on: isLive(),
      watching: isLive() && !!fullscreenEl,
      warning: !!m,
      channel: +((/^\s*(\d+)/.exec(ch) || [])[1] || 0),
      name: ch.replace(/^\s*\d+\s*/, ''),
      block: info.block, series: info.series, title: info.title, time: info.time, next: info.next,
      thumb: th ? th(info.series, info.title) : '',
      desc: q(d, '[class*="_infoDescription"]') || (th ? th.meta(info.series, info.title).desc : ''),
      channels: chans });
  };
  // Channel n (or the one the site last had, n = 0), full screen. From
  // anywhere: off the Live page it goes there first, and tunes in once the
  // page is up (liveTick).
  var LIVE_TUNE_KEY = '__ftv_livetune';
  window.__ftvLiveTune = function(n){
    n = +n || 0;
    if (!isLive()) {
      try { sessionStorage.setItem(LIVE_TUNE_KEY, String(n)); } catch (e) {}
      window.__ftvGo(LIVE_PATH + (n ? '?channel=mde-' + n : ''));
      return 'going';
    }
    var row = null;
    [].forEach.call(document.querySelectorAll('[class*="_guideRow"]'), function(r){
      var num = r.querySelector('[class*="_guideChannelNumber"]');
      if (num && +num.textContent.trim() === n) row = r;
    });
    var b = row && row.querySelector('button[class*="_guideChannel"]');
    if (b && !/_tuned/.test(row.className)) b.click();   // (the click handler: static, then full screen)
    else liveFull();
    return 'ok';
  };
  window.__ftvLiveStep = function(dir){
    if (!isLive()) return 'no';
    if (!fullscreenEl) liveFull();
    liveChannel(dir === 'down' ? -1 : 1);   // (the phone's buttons go by number: up is +1)
    return 'ok';
  };
  // The content warning's Continue, from the phone.
  window.__ftvLiveContinue = function(){
    var m = liveModal(), b = m && m.querySelector('button:not([class*="_close"])');
    if (b) b.click();
    return b ? 'ok' : 'no';
  };

  // "6:30 PM" today, as a time
  function liveClock(t){
    var m = /(\d+):(\d+)\s*([AP])M/i.exec(t || '');
    if (!m) return null;
    var d = new Date(), h = +m[1] % 12 + (/p/i.test(m[3]) ? 12 : 0);
    d.setHours(h, +m[2], 0, 0);
    return d;
  }
  function showLiveBar(){
    if (!isLive()) return;
    var q = function(sel){ var e = document.querySelector(sel); return e ? e.textContent.replace(/\s+/g, ' ').trim() : ''; };
    if (!liveBarStyled) {
      liveBarStyled = true;
      var st = document.createElement('style');
      st.textContent =
        '#__ftv_livebar{position:fixed;left:4%;right:4%;bottom:6%;z-index:2147483600;padding:16px 22px;border-radius:6px;' +
          'background:rgba(0,0,0,.82);border:1px solid rgba(255,255,255,.18);box-shadow:0 6px 24px rgba(0,0,0,.6);color:#fff;' +
          'font:400 16px/1.25 "Share Tech Mono",monospace;opacity:0;transform:translateY(12px);transition:opacity .2s,transform .2s;pointer-events:none;}' +
        '#__ftv_livebar.__ftv_show{opacity:1;transform:none;}' +
        '#__ftv_livebar .ch{display:flex;align-items:baseline;gap:12px;font:400 26px/1 "FFGothic TwoTwo",sans-serif;text-transform:uppercase;}' +
        '#__ftv_livebar .ch b{color:#25FF06;font-weight:400;}' +
        '#__ftv_livebar .ch .lv{margin-left:auto;font-size:15px;color:#fff;background:#d00;padding:3px 8px;border-radius:2px;}' +
        '#__ftv_livebar .blk{margin-top:8px;font:400 14px "FFGothic OneTwo Condensed",sans-serif;text-transform:uppercase;color:rgba(255,255,255,.7);}' +
        '#__ftv_livebar .sr{margin-top:2px;font:400 20px "FFGothic TwoTwo",sans-serif;color:#FFE600;text-transform:uppercase;}' +
        '#__ftv_livebar .ti{margin-top:2px;font-size:19px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
        '#__ftv_livebar .tm{display:flex;align-items:center;gap:12px;margin-top:10px;font-size:15px;color:rgba(255,255,255,.8);}' +
        '#__ftv_livebar .bar{flex:1;height:4px;background:rgba(255,255,255,.25);border-radius:2px;overflow:hidden;}' +
        '#__ftv_livebar .bar i{display:block;height:100%;background:#25FF06;}' +
        '#__ftv_livebar .nx{margin-top:8px;font-size:15px;color:rgba(255,255,255,.75);}' +
        '#__ftv_livebar .hint{margin-top:10px;font-size:13px;color:rgba(255,255,255,.5);}';
      document.head.appendChild(st);
    }
    if (!liveBarEl) {
      liveBarEl = document.createElement('div');
      liveBarEl.id = '__ftv_livebar';
      document.documentElement.appendChild(liveBarEl);
    }
    var ch = q('[class*="_infoChannel"] > span'), num = (/^\s*(\d+)\s*/.exec(ch) || [])[1] || '';
    var time = q('[class*="_infoTime"]'), parts = time.split(/\s+to\s+/i);
    var a = liveClock(parts[0]), b = liveClock(parts[1]), pct = -1;
    if (a && b) { if (b <= a) b = new Date(+b + 864e5); pct = Math.max(0, Math.min(1, (Date.now() - a) / (b - a))); }
    var esc = function(t){ var d = document.createElement('div'); d.textContent = t; return d.innerHTML; };
    var blk = q('[class*="_infoBlock"]'), sr = q('[class*="_infoSeries"]'), ti = q('[class*="_infoTitle"]'), nx = q('[class*="_infoNext"]');
    liveBarEl.innerHTML =
      '<div class="ch"><b>' + esc(num) + '</b><span>' + esc(ch.replace(/^\s*\d+\s*/, '')) + '</span><span class="lv">Live</span></div>' +
      (blk ? '<div class="blk">' + esc(blk) + '</div>' : '') +
      (sr ? '<div class="sr">' + esc(sr) + '</div>' : '') +
      (ti && ti !== sr ? '<div class="ti">' + esc(ti) + '</div>' : '') +
      (time ? '<div class="tm"><span>' + esc(time.replace(/\s+to\s+/i, ' \u2013 ')) + '</span>' +
        (pct >= 0 ? '<span class="bar"><i style="width:' + (pct * 100).toFixed(1) + '%"></i></span>' : '') + '</div>' : '') +
      (nx ? '<div class="nx">' + esc(nx) + '</div>' : '') +
      '<div class="hint">\u25BC\u25B2 Next / previous channel \u00B7 Back for the TV guide</div>';
    liveBarEl.classList.add('__ftv_show');
    if (liveBarTimer) clearTimeout(liveBarTimer);
    liveBarTimer = setTimeout(hideLiveBar, 5000);
  }
  function hideLiveBar(){
    if (liveBarTimer) { clearTimeout(liveBarTimer); liveBarTimer = null; }
    if (liveBarEl) liveBarEl.classList.remove('__ftv_show');
  }
  // (The guide's and the info's Hide buttons are the site's own, and it
  // remembers the choice.)
  function liveTick(){
    if (!isLive()) return;
    // tune in once the page is up, when asked to before getting here
    var want = null;
    try { want = sessionStorage.getItem(LIVE_TUNE_KEY); } catch (e) {}
    if (want !== null && document.querySelector('[class*="_guideRow"]')) {
      try { sessionStorage.removeItem(LIVE_TUNE_KEY); } catch (e) {}
      liveWindowed = false;
      window.__ftvLiveTune(+want);
    }
  }
  // Tuning in from the page: full screen. A programme in the guide tunes
  // its channel (the site only highlights it).
  document.addEventListener('click', function(e){
    if (!isLive()) return;
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var cell = t.closest('button[class*="_guideCell"]');
    if (cell) {
      var row = cell.closest('[class*="_guideRow"]');
      var chb = row && row.querySelector('button[class*="_guideChannel"]');
      if (chb) { setTimeout(function(){ chb.click(); }, 0); }
      return;
    }
    if (t.closest('button[class*="_guideChannel"]')) { liveStatic(); setTimeout(liveFull, 300); return; }
    if (t.closest('[class*="_tuneIn"]')) { liveWindowed = false; liveFrom = cur; return; }
    // The picture (the site's player, which the cursor can rest on): full
    // screen, rather than the player's own click (pause).
    if (t.closest('[class*="_screen"] .media-skin') && !fullscreenEl) { e.preventDefault(); e.stopPropagation(); liveFull(); }
  }, true);

  // ---- mde: a pop-up over the page (Live's content warning before a
  // programme) takes the cursor, on its first button, instead of leaving it
  // on the page underneath.
  var modalSeen = null;
  function mdeModal(){
    if (location.host.indexOf('mde.tv') < 0) return;
    var m = document.querySelector('[class*="_modalContainer"]');
    if (!m || !shown(m)) { modalSeen = null; return; }
    if (quietRemove || m === modalSeen || playingVideo() || (cur && m.contains(cur))) return;
    var b = m.querySelector('button:not([class*="_close"])');
    if (!b) return;
    modalSeen = m;
    dirty = true;
    mark(b);
  }

  // ---- mde: the Series grid at the bottom of the homepage -------------
  // The homepage had a grid of every show (artwork, episode count, how much
  // of it you've watched) until the site's 2026-11 redesign, which replaced
  // it with a "Shows" row of animated previews. The grid still exists, on
  // the Series page: it's loaded there out of sight, now and then, and a
  // copy put at the bottom of the homepage (kept, so it's there straight
  // away next time); the Shows row is hidden. The copy's links are the
  // site's own, opened with its router.
  // Refreshed after an episode has been opened (its watched count may have
  // changed), else every 6 hours: loading the Series page out of sight is a
  // few seconds of work for the Firestick.
  var SERIES_KEY = '__ftv_seriesgrid', SERIES_MAX_AGE = 6 * 3600 * 1000, seriesFrame = null, seriesTried = 0;
  if (location.host.indexOf('mde.tv') >= 0 && isEpisodePath(location.pathname)) {
    try { localStorage.setItem('__ftv_seriesgrid_stale', '1'); } catch (e) {}
  }
  function savedSeries(){
    try {
      var x = JSON.parse(localStorage.getItem(SERIES_KEY) || 'null');
      return x && x.html && x.html.indexOf('href="/series/') >= 0 ? x : null;
    } catch (e) { return null; }
  }
  function mdeSeries(){
    if (location.host.indexOf('mde.tv') < 0 || location.pathname !== '/') return;
    var rows = document.querySelector('main [class*="_rows"]');
    if (!rows) return;
    var hs = rows.querySelectorAll(':scope > section > h2');
    for (var i = 0; i < hs.length; i++) {
      var sh = hs[i].parentElement;
      if (/^\s*shows\s*$/i.test(hs[i].textContent) && sh.style.display !== 'none') { sh.style.display = 'none'; dirty = true; }
    }
    var saved = savedSeries();
    var sec = document.getElementById('__ftv_series');
    if (saved && saved.html && (!sec || sec.__ftvAt !== saved.at || sec.parentElement !== rows)) renderSeries(rows, saved);
    // (not while the homepage itself is still loading, and a failed try
    // waits 5 minutes)
    var stale = false;
    try { stale = !!localStorage.getItem('__ftv_seriesgrid_stale'); } catch (e) {}
    if ((!saved || stale || Date.now() - saved.at > SERIES_MAX_AGE) && document.readyState === 'complete' &&
        performance.now() > 4000 && Date.now() - seriesTried > 5 * 60 * 1000) {
      seriesTried = Date.now();
      refreshSeries();
    }
  }
  function renderSeries(rows, saved){
    // The Series page's styles (the homepage doesn't load them).
    (saved.css || []).forEach(function(href){
      if (document.querySelector('link[rel="stylesheet"][href="' + href + '"]')) return;
      var l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href;
      document.head.appendChild(l);
    });
    var sec = document.getElementById('__ftv_series');
    if (!sec) {
      var like = rows.querySelector(':scope > section');
      sec = document.createElement('section');
      sec.id = '__ftv_series';
      if (like) sec.className = like.className;
      sec.style.order = '99';
      var lh = like && like.querySelector('h2');
      var h = lh ? lh.cloneNode(false) : document.createElement('h2');
      var sp = document.createElement('span');
      sp.textContent = 'Series';
      h.appendChild(sp);
      sec.appendChild(h);
      sec.addEventListener('click', function(e){
        var a = e.target.closest && e.target.closest('a[href]');
        if (!a) return;
        e.preventDefault();
        window.__ftvGo(a.getAttribute('href'));
      });
    }
    var box = document.createElement('div');
    box.innerHTML = saved.html;
    var grid = box.firstElementChild;
    if (!grid) return;
    var old = sec.querySelector('[class*="_seriesGrid"]');
    if (old) old.replaceWith(grid); else sec.appendChild(grid);
    if (sec.parentElement !== rows) rows.appendChild(sec);
    sec.__ftvAt = saved.at;
    dirty = true;
  }
  function refreshSeries(){
    if (seriesFrame) return;
    var f = seriesFrame = document.createElement('iframe');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText = 'position:fixed;left:-3000px;top:0;width:960px;height:540px;visibility:hidden;pointer-events:none;border:0;';
    f.src = '/series';
    var t0 = Date.now(), last = '', same = 0;
    // Done once the grid has stopped changing for a second (the watched
    // bars come in after the tiles).
    var poll = setInterval(function(){
      var d = null;
      try { d = f.contentDocument; } catch (e) {}
      var g = d && d.querySelector('[class*="_seriesGrid"]');
      // (the shows, not the grey placeholders it shows while loading)
      var html = g && g.querySelector('a[href^="/series/"]') && !g.querySelector('[class*="_skeleton"]') ? g.outerHTML : '';
      same = html && html === last ? same + 1 : 0;
      last = html;
      if (same < 2 && Date.now() - t0 < 30000) return;
      clearInterval(poll);
      if (html) {
        var css = [].map.call(d.querySelectorAll('link[rel="stylesheet"]'), function(l){ return l.getAttribute('href'); })
          .filter(function(h){ return h && h.indexOf('/_next/') === 0; });
        try { localStorage.setItem(SERIES_KEY, JSON.stringify({ at: Date.now(), html: html, css: css })); localStorage.removeItem('__ftv_seriesgrid_stale'); } catch (e) {}
      }
      f.remove();
      seriesFrame = null;
      try { mdeSeries(); } catch (e) {}
    }, 500);
    document.documentElement.appendChild(f);
  }

  // ---- mde: no pop-out player ---------------------------------------------
  // Leaving an episode that's playing for another page of the site (a show,
  // a link under the player), the site carries it on in a small floating
  // window over the page. That's for a mouse: on a TV it covers the page
  // and the cursor can't reach it. It's hidden from the start (CSS) and
  // closed with its own Close button, which also saves the position.
  (function(){
    if (location.host.indexOf('mde.tv') < 0) return;
    var st = document.createElement('style');
    st.textContent = 'body > [class*="_popOutVideoPlayer"]{display:none !important;}';
    document.documentElement.appendChild(st);
  })();
  function mdePopOut(){
    if (location.host.indexOf('mde.tv') < 0) return;
    var p = document.querySelector('body > [class*="_popOutVideoPlayer"]');
    if (!p || p.__ftvClosed) return;
    p.__ftvClosed = true;
    p.querySelectorAll('video').forEach(function(v){ try { v.pause(); } catch (e) {} });
    var b = p.querySelector('[class*="_close"] button');
    if (b) b.click();
    dirty = true;
  }

  // ---- mde: Live and Series in the top bar --------------------------------
  // The site's own way to them (its menu) isn't shown at this screen size,
  // and its homepage no longer has the Series grid.
  function mdeNav(){
    if (location.host.indexOf('mde.tv') < 0 || document.getElementById('__ftv_nav')) return;
    var logo = document.querySelector('[class*="_topBar"] > a[class*="_logo"]');
    if (!logo) return;
    var nav = document.createElement('div');
    nav.id = '__ftv_nav';
    nav.style.cssText = 'display:flex;gap:8px;margin-left:16px;flex:0 0 auto;';
    [[LIVE_PATH, 'Cable Box'], ['/series', 'Series']].forEach(function(l){
      var a = document.createElement('a');
      a.href = l[0];
      a.style.cssText = 'display:flex;align-items:center;gap:6px;height:32px;padding:0 12px;border:1px solid var(--color-gray,#444);' +
        'border-radius:2px;background:#000;color:#fff;text-decoration:none;text-transform:uppercase;' +
        'font:400 16px/1 "FFGothic TwoTwo",sans-serif;box-shadow:2px 2px 0 #000;';
      if (l[0] === LIVE_PATH) {
        // Just a little TV set (antenna, screen, feet), no word.
        a.setAttribute('aria-label', 'Cable Box');
        a.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" ' +
          'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M8 2l4 4 4-4"/><rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M7 22h10"/></svg>';
      } else a.appendChild(document.createTextNode(l[1]));
      a.addEventListener('click', function(e){ e.preventDefault(); window.__ftvGo(l[0]); });
      nav.appendChild(a);
    });
    logo.insertAdjacentElement('afterend', nav);
    dirty = true;
  }

  // ---- mde's Spotlight ---------------------------------------------------
  // One big picture with a Watch link, and a row of small pictures (picks)
  // that switch it; it also rotates on its own. Landing on a pick shows it,
  // as a mouse hovering would, and Select on a pick plays it.
  function spotlightOf(el){
    return (el && el.closest && el.closest('div[class*="_spotlight"]')) || null;   // (not its link, _spotlightLink)
  }
  function isSpotPick(el){
    return !!(el && el.tagName === 'BUTTON' && el.closest && el.closest('[class*="_spotlight"] [class*="_picks"]'));
  }
  function spotPickOn(b){ return b.getAttribute('aria-pressed') === 'true' || /_on\b/.test(b.className); }
  // (a short wait, so moving along the picks doesn't load every picture)
  var spotPickTimer = null;
  function watchSpotlight(){
    if (spotPickTimer) { clearTimeout(spotPickTimer); spotPickTimer = null; }
    if (!cur || silentCur || !isSpotPick(cur) || spotPickOn(cur)) return;
    var b = cur;
    spotPickTimer = setTimeout(function(){ spotPickTimer = null; if (cur === b) b.click(); }, 250);
  }
  function playSpotPick(b){
    if (spotPickTimer) { clearTimeout(spotPickTimer); spotPickTimer = null; }
    if (!spotPickOn(b)) b.click();
    // the Spotlight's link follows the pick once the site has re-rendered
    setTimeout(playSpotlight, 80);
  }
  function playSpotlight(){
    var w = document.querySelector('div[class*="_spotlight"] a[href^="/series/"]');
    if (!w) return;
    var m = cardMeta(w);
    showLoader(m);
    rememberLoading(w.getAttribute('href'), m);
    w.click();
  }
  // Its Watch button: since the redesign only a picture of a button (the
  // whole Spotlight is one link underneath). Made into one the cursor can
  // land on (re-applied each tick, in case the site redraws it), and the
  // big link left out, so the Spotlight is Watch and the picks.
  function spotWatchBtn(el){
    return !!(el && el.matches && el.matches('div[class*="_spotlight"] [class*="_watch"]'));
  }
  function spotWatchTick(){
    var w = document.querySelector('div[class*="_spotlight"] [class*="_watch"]:not(a)');
    if (!w || w.getAttribute('tabindex') === '0') return;
    w.setAttribute('tabindex', '0');
    w.setAttribute('role', 'button');
    w.removeAttribute('aria-hidden');
    w.setAttribute('aria-label', 'Watch');
    dirty = true;
  }

  function isCwRemove(el){
    return !!el && el.tagName === 'BUTTON' && /^Remove .* from Continue Watching$/i.test(el.getAttribute('aria-label') || '');
  }
  // mde's "View All" link under a row: Up/Down go past it, row to row.
  function isViewAll(el){
    // (fishtank's, beside each row's tabs, too: a plain link or button)
    if (!el || !/^view all$/i.test((el.textContent || '').trim())) return false;
    if (el.tagName === 'A' && /_view\b/.test(el.className || '')) return true;
    return location.host.indexOf('fishtank') >= 0 && (el.tagName === 'A' || el.tagName === 'BUTTON');
  }
  function doNavigate(dir){
    var list = items();
    if (!list.length) return;

    // Only reset to the default when the cursor is really lost (removed,
    // hidden, or more than a screen away). Merely scrolled off the edge --
    // e.g. by the scroll fallback below -- it keeps navigating from where
    // it is, instead of jumping back up to the top-left item.
    if (cur && document.contains(cur) && list.indexOf(cur) < 0 && !dirty) { dirty = true; list = items(); }
    if (!cur || !document.contains(cur)) {
      // The site redrew the selected card (React re-rendering a row,
      // Continue watching rebuilt): carry on from its replacement -- the
      // same link, else whatever now sits where it was -- rather than
      // jumping back to the start of the page.
      if (lostHref || curRect) { dirty = true; list = items(); }
      var again = refind(list);
      if (!again) { mark(pickDefault(list)); return; }
      mark(again);
    }
    if (list.indexOf(cur) < 0 || isCovered(cur)) { mark(pickDefault(list)); return; }

    // mde's Continue watching "x" buttons: only reached by pressing Up on
    // their own card, so Left/Right along the row stays on the cards.
    var curLi = cur.closest && cur.closest('li, [class*="_continue"]');
    if (dir === 'up' && curLi && !isCwRemove(cur)) {
      var rb = [].filter.call(curLi.querySelectorAll('button'), isCwRemove)[0];
      if (rb && list.indexOf(rb) >= 0) { mark(rb); return; }
    }
    if (liveGuidePage(dir) || liveJump(dir)) return;
    var vert = dir === 'up' || dir === 'down';
    var skip = function(e){ return isCwRemove(e) || (vert && isViewAll(e)); };
    var navList = list.filter(function(e){ return !skip(e); });
    var best = nearest(navList, dir);

    // A cached list that's gone stale (a row hydrated but no mutation/
    // scroll happened to invalidate it yet) is a far more common reason to
    // come up empty than "there's truly nothing that way", so force one
    // fresh read and retry before concluding that and falling back to
    // scrolling -- but only if the page has changed since the list was
    // built, or holding LEFT at the start of a row rebuilt it every repeat.
    if (!best && !dirty && changeCount !== builtAt) {
      dirty = true;
      list = items();
      best = nearest(list.filter(function(e){ return !skip(e); }), dir);
    }

    if (best) {
      mark(best);
    } else if (dir === 'down') {
      window.scrollBy(0, Math.round(window.innerHeight * 0.6));
    } else if (dir === 'up') {
      window.scrollBy(0, -Math.round(window.innerHeight * 0.6));
    } else {
      // Nothing focusable further that way in the viewport -- if cur sits
      // inside a horizontally-scrolling carousel, scroll that container to
      // reveal more instead of dead-ending; the retry-fresh-recompute above
      // already covers rediscovering the newly-visible cards on the next
      // press once the scroll settles.
      var track = cur && curTrack();
      if (track) {
        var amount = Math.round(track.clientWidth * 0.8);
        track.scrollBy({ left: dir === 'right' ? amount : -amount, behavior: 'auto' });
      }
    }
  }

  // Fire TV remotes auto-repeat while a direction is held, firing one JS
  // eval per repeat. Collapse a whole run of those into a single navigate
  // call per animation frame instead of one full candidate search each.
  var pendingDir = null;
  var rafScheduled = false;
  // On a watch page the arrows don't navigate the page under the player
  // (see playingVideo); instead left/right seek -- by a step that grows
  // while held, computed natively from the key repeat count -- and up/down
  // just bring up the position overlay.
  // fishtank: a room of the off-season replay, open full screen. Its name
  // and the day and time are hidden (siteCss) until a button is pressed,
  // then shown for a few seconds. Back closes the room.
  //
  // A press also brings up the other rooms as a strip along the bottom:
  // see roomKey.
  var ROOM_LABEL = 'div.absolute.left-0[class*="z-[3]"]';
  function roomBox(){
    if (location.host.indexOf('mde.tv') >= 0 || location.pathname !== '/') return null;
    var v = document.querySelector('div.fixed.top-0 > button.group');
    return v ? v.closest('div.fixed') : null;
  }
  function roomName(){
    var b = roomBox(), l = b && b.querySelector(ROOM_LABEL);
    return l ? l.textContent.trim() : '';
  }
  // The rooms that are on, from the homepage's grid: [{ name, thumb, el }].
  function roomTiles(){
    var out = [];
    [].forEach.call(document.querySelectorAll('.grid button.group'), function(b){
      var l = b.querySelector(ROOM_LABEL), name = l ? l.textContent.trim() : '';
      var img = b.querySelector('img'), v = b.querySelector('video');
      if (!name || (!img && !v)) return;
      out.push({ name: name, thumb: img ? (img.currentSrc || img.src) : (v.poster || ''), el: b });
    });
    return out;
  }
  // The site takes a first tap on a tile as "hover" and the second as
  // "open" (it sees a touch screen): clicked again if that didn't open it.
  // Not before the overlay holder is back (it's let go while a room plays):
  // a room's video that starts without it lands on Amazon's hardware
  // overlay, which is how a picture ends up black.
  function clickRoomTile(b, name){
    if (roomBox() && name !== roomName()) { roomStatic(name); ftSound('chunk-short.mp3', .3); }
    withHolder(function(){
      var t0 = document.contains(b) ? b : (roomTiles().filter(function(x){ return x.name === name; })[0] || {}).el;
      if (!t0) return;
      try { t0.click(); } catch (e) {}
      setTimeout(function(){
        if (roomName() === name) return;
        var t = document.contains(t0) ? t0 : (roomTiles().filter(function(x){ return x.name === name; })[0] || {}).el;
        if (t) { try { t.click(); } catch (e) {} }
      }, 600);
    });
  }
  var roomInfoTimer = null, roomStripEl = null, roomList = [], roomSel = 0, roomInfoOn = false;
  function renderRoomStrip(){
    if (!roomStripEl) {
      roomStripEl = document.createElement('div');
      roomStripEl.id = '__ftv_rooms';
      document.body.appendChild(roomStripEl);
    } else if (!document.contains(roomStripEl)) document.body.appendChild(roomStripEl);
    var now = roomName();
    while (roomStripEl.firstChild) roomStripEl.removeChild(roomStripEl.firstChild);
    var hint = document.createElement('div');
    hint.className = '__ftv_hint';
    hint.textContent = 'With this closed:  \u25B2 \u25BC change camera   \u25C0 \u25B6 chat';
    roomStripEl.appendChild(hint);
    var list = document.createElement('div');
    list.className = '__ftv_list';
    var on = null;
    roomList.forEach(function(r, i){
      var c = document.createElement('div');
      c.className = '__ftv_room' + (i === roomSel ? ' __ftv_on' : '') + (r.name === now ? ' __ftv_cur' : '');
      if (r.thumb) { var im = document.createElement('img'); im.src = r.thumb; im.alt = ''; c.appendChild(im); }
      var s = document.createElement('span'); s.textContent = r.name; c.appendChild(s);
      list.appendChild(c);
      if (i === roomSel) on = c;
    });
    roomStripEl.appendChild(list);
    if (on) { try { list.scrollLeft = Math.max(0, on.offsetLeft - (list.clientWidth - on.offsetWidth) / 2); } catch (e) {} }
  }
  function roomInfo(keep){
    if (!roomInfoOn || !keep) {
      roomList = roomTiles();
      var now = roomName();
      roomSel = 0;
      for (var i = 0; i < roomList.length; i++) if (roomList[i].name === now) roomSel = i;
    }
    roomInfoOn = true;
    document.documentElement.classList.add('__ftv_roominfo');   // (first: it scrolls to the room, so it has to be showing)
    renderRoomStrip();
    if (roomInfoTimer) clearTimeout(roomInfoTimer);
    roomInfoTimer = setTimeout(hideRoomInfo, 6000);
  }
  function hideRoomInfo(){
    if (roomInfoTimer) { clearTimeout(roomInfoTimer); roomInfoTimer = null; }
    roomInfoOn = false;
    document.documentElement.classList.remove('__ftv_roominfo');
  }
  // The site's chat, beside the picture (siteCss html.__ftv_chat).
  window.__ftvChat = function(what){
    var on = what === 'toggle' ? !chatWant() : what === 'on';
    try { localStorage.setItem('__ftv_chat', on ? '1' : '0'); } catch (e) {}
    chatSlide(on);
    return on;
  };
  function chatWant(){ try { return localStorage.getItem('__ftv_chat') === '1'; } catch (e) { return false; } }
  // It slides in over the picture, which then makes room for it; on the way
  // out the picture grows back underneath as it leaves. The picture changes
  // size once, not through the slide: it's on a hardware layer that can't
  // follow an animation. __ftv_chat: it's there, _in: slid in, _pic: the
  // picture is narrow.
  var chatMoving = 0, chatTimers = [];
  function chatSlide(on){
    var h = document.documentElement.classList;
    chatTimers.forEach(clearTimeout);
    if (!roomBox()) { chatTimers = []; chatMoving = 0; syncChat(); return; }
    chatMoving = Date.now() + 900;
    if (on) {
      h.add('__ftv_chat');
      chatTimers = [
        setTimeout(function(){ h.add('__ftv_chat_in'); }, 60),   // (drawn off to the side first)
        setTimeout(function(){ h.add('__ftv_chat_pic'); nudgeVideo(); }, 620)
      ];
    } else {
      h.remove('__ftv_chat_pic', '__ftv_chat_in');
      nudgeVideo();
      chatTimers = [setTimeout(function(){ h.remove('__ftv_chat'); }, 320)];
    }
  }
  // The chat's messages, for the phone remote's own chat view (JSON).
  // From the site's own list (its React props), which holds the whole
  // history; the page only draws the few that fit.
  function chatList(){
    var r = document.querySelector('div[data-react-window-index]');
    var k = r && Object.keys(r).filter(function(x){ return x.indexOf('__reactFiber') === 0; })[0];
    for (var f = k && r[k], i = 0; f && i < 12; f = f.return, i++) {
      if (f.memoizedProps && Array.isArray(f.memoizedProps.chatMessages)) return f.memoizedProps.chatMessages;
    }
    return null;
  }
  window.__ftvChatRead = function(){
    var box = document.getElementById('chat-input'), list = null, out = [];
    try { list = chatList(); } catch (e) {}
    if (list) {
      out = list.slice(-120).map(function(m){
        var u = m.user || {};
        return { id: String(m.id || m.tempId || ''), user: String(u.displayName || ''), color: String(u.customUsernameColor || ''),
                 text: String(m.message || ''), type: String(m.type || '') };
      });
    } else {
      [].forEach.call(document.querySelectorAll('div[data-react-window-index]'), function(r){
        var t = r.querySelector('.chat-message-text'), u = r.querySelector('.font-bold');
        if (!t) return;
        var user = u ? u.textContent.trim() : '', ts = r.querySelector('.chat-message-timestamp');
        out.push({ id: user + '|' + (ts ? ts.textContent : '') + '|' + t.textContent, user: user,
                   color: u && u.style.color ? u.style.color : '', text: t.textContent.trim(), type: '' });
      });
    }
    var wrap = box && box.closest('div.fixed'), on = wrap && wrap.querySelector('.ml-auto [aria-label]');
    return JSON.stringify({ available: !!box || out.length > 0, tv: chatWant(), room: roomName(), online: on ? on.getAttribute('aria-label') : '', messages: out });
  };
  // A message typed on the phone, sent as the site itself would: put in its
  // chat box (a Slate editor) and its own Send pressed. 'ok', or why not.
  function reactProp(el, prefix){
    var k = Object.keys(el).filter(function(x){ return x.indexOf(prefix) === 0; })[0];
    return k ? el[k] : null;
  }
  window.__ftvChatSend = function(text){
    var box = document.getElementById('chat-input'), tb = box && box.querySelector('[role="textbox"]'), ed = null;
    for (var f = tb && reactProp(tb, '__reactFiber'), i = 0; f && i < 14 && !ed; f = f.return, i++) {
      if (f.memoizedProps && f.memoizedProps.editor && f.memoizedProps.editor.apply) ed = f.memoizedProps.editor;
    }
    var send = box && [].filter.call(box.querySelectorAll('button'), function(b){
      var p = reactProp(b, '__reactProps');
      return p && /serializeChatInput/.test(String(p.onClick));
    })[0];
    if (!ed || !send || send.disabled) return 'unavailable';
    try {
      var kids = ed.children[0].children;
      if (ed.children.length !== 1 || kids.length !== 1 || typeof kids[0].text !== 'string') return 'unavailable';
      if (kids[0].text) ed.apply({ type: 'remove_text', path: [0, 0], offset: 0, text: kids[0].text });
      ed.apply({ type: 'insert_text', path: [0, 0], offset: 0, text: text });
    } catch (e) { return 'unavailable'; }
    setTimeout(function(){ try { send.click(); } catch (e) {} }, 60);
    return 'ok';
  };
  // A moment later: is it in the chat? One the site turns down is taken out
  // again, and its box says why ("Slow down! Wait 5s...").
  window.__ftvChatSent = function(text){
    var list = null;
    try { list = chatList(); } catch (e) {}
    var since = Date.now() - 20000;
    if (list && list.slice(-30).some(function(m){ return String(m.message || '').trim() === text && !(m.timestamp < since); })) return 'ok';
    var box = document.getElementById('chat-input'), m = box && /(Slow down! )?(Please )?wait \d+s/i.exec(box.textContent);
    return m ? m[0] : 'no';
  };
  // The phone's Stop, in a room: closes it.
  window.__ftvRoomStop = function(){ if (!roomBox()) return false; hideRoomInfo(); return roomBack(); };
  // (put back each tick: the site rewrites <html>'s classes as it loads)
  function syncChat(){
    if (location.host.indexOf('mde.tv') >= 0) return;
    if (Date.now() < chatMoving) return;
    var want = chatWant(), h = document.documentElement.classList;
    ['__ftv_chat', '__ftv_chat_in', '__ftv_chat_pic'].forEach(function(c){ if (h.contains(c) !== want) h.toggle(c, want); });
  }
  syncChat();
  // Changing camera: a burst of the site's own TV static, then the new
  // camera's still picture (the grid's, from about the same moment) until its
  // video is really moving. That takes ~5s: each is an hour-long file with 3MB
  // of index to fetch first, and the player is black till then. With the
  // site's own sounds (cdn.fishtank.live/sounds, at the volumes it uses): the
  // blip it has for hovering a camera on each press, the click it has for
  // opening one when it's switched to.
  var ftSounds = {}, snowEl = null, stillEl = null, staticPoll = null, staticFor = '', staticAt = 0, stillT = null;
  function ftSound(file, vol){
    try {
      var a = ftSounds[file];
      if (!a) { a = ftSounds[file] = new Audio('https://cdn.fishtank.live/sounds/' + file); a.preload = 'auto'; }
      if (vol) { a.volume = vol; a.currentTime = 0; var p = a.play(); if (p && p.catch) p.catch(function(){}); }
    } catch (e) {}
  }
  // name: the camera being switched to; '' while still choosing.
  function roomStatic(name){
    if (!snowEl) {
      snowEl = document.createElement('img');
      snowEl.id = '__ftv_snow';
      snowEl.src = 'https://cdn.fishtank.live/images/misc/tv-static-2-small.gif';
      stillEl = document.createElement('img');
      stillEl.id = '__ftv_still';
      snowEl.alt = stillEl.alt = '';
    }
    if (!snowEl.isConnected) { document.body.appendChild(stillEl); document.body.appendChild(snowEl); }
    if (name === undefined) return;   // (only fetched, for later)
    snowEl.classList.add('__ftv_on');
    stillEl.classList.remove('__ftv_on');
    staticFor = name;
    staticAt = Date.now();
    stillT = null;
    var tile = name && roomTiles().filter(function(x){ return x.name === name; })[0];
    stillEl.removeAttribute('src');
    if (tile && tile.thumb) stillEl.src = tile.thumb;
    if (!staticPoll) staticPoll = setInterval(staticTick, 100);
  }
  function staticTick(){
    var ms = Date.now() - staticAt, b = roomBox();
    if (!staticFor) { if (ms > 2000) hideStatic(); return; }
    if (ms < 500) return;
    var there = b && roomName() === staticFor, v = there && b.querySelector('video');
    if (v && v.readyState > 2 && !v.paused) {
      if (stillT !== null && v.currentTime > stillT) { hideStatic(); return; }
      stillT = v.currentTime;
    }
    // (a camera with no signal has no video: the site's own screen for that)
    if (ms > 12000 || (there && !v && ms > 1200)) { hideStatic(); return; }
    if (stillEl.getAttribute('src') && stillEl.complete && stillEl.naturalWidth && snowEl.classList.contains('__ftv_on')) {
      stillEl.classList.add('__ftv_on');
      snowEl.classList.remove('__ftv_on');
    }
  }
  function hideStatic(){
    if (staticPoll) { clearInterval(staticPoll); staticPoll = null; }
    if (snowEl) { snowEl.classList.remove('__ftv_on'); stillEl.classList.remove('__ftv_on'); }
    staticFor = '';
  }
  // Up/Down: the camera before or after, by name on a tag; the last one
  // stopped on is opened, so holding the key runs through them.
  var tagEl = null, tagTimer = null, stepTimer = null, stepTo = null;
  function roomTag(name){
    if (!tagEl) { tagEl = document.createElement('div'); tagEl.id = '__ftv_roomtag'; }
    if (!tagEl.isConnected) { document.body.appendChild(tagEl); void tagEl.offsetWidth; }
    tagEl.textContent = name;
    tagEl.classList.add('__ftv_on');
    clearTimeout(tagTimer);
    tagTimer = setTimeout(function(){ tagEl.classList.remove('__ftv_on'); }, 3000);
  }
  function roomStep(d){
    var list = roomTiles(), from = stepTo || roomName(), at = -1;
    if (!list.length) return;
    list.forEach(function(x, i){ if (x.name === from) at = i; });
    stepTo = list[(at + d + list.length) % list.length].name;
    roomTag(stepTo);
    roomStatic('');
    ftSound('blip.mp3', .1);
    clearTimeout(stepTimer);
    stepTimer = setTimeout(function(){
      var name = stepTo, t = roomTiles().filter(function(x){ return x.name === name; })[0];
      stepTo = null;
      if (t && roomBox() && name !== roomName()) clickRoomTile(t.el, name);
      else hideStatic();   // (all the way round to the one that's on)
    }, 500);
  }
  // In an open room. Nothing up: Left/Right slide the chat in or out,
  // Up/Down change camera, Select brings up the strip of rooms. With the
  // strip: Left/Right pick, Select goes there, Up/Down put it away.
  function roomKey(dir){
    if (!roomInfoOn) {
      if (dir === 'left' || dir === 'right') window.__ftvChat('toggle');
      else if (dir === 'up' || dir === 'down') roomStep(dir === 'up' ? -1 : 1);
      else roomInfo();
      return;
    }
    if (dir === 'up' || dir === 'down') { hideRoomInfo(); return; }
    if (dir === 'left' || dir === 'right') {
      roomSel = Math.max(0, Math.min(roomList.length - 1, roomSel + (dir === 'left' ? -1 : 1)));
      roomInfo(true);
      return;
    }
    // Select: to the picked room.
    // (the tile is looked up again: the site redraws its grid)
    var r = roomList[roomSel], name = r && r.name;
    var t = name && name !== roomName() ? roomTiles().filter(function(x){ return x.name === name; })[0] : null;
    hideRoomInfo();
    if (t) clickRoomTile(t.el, name);
  }
  function roomBack(){
    if (!roomBox()) return false;
    if (roomInfoOn) { hideRoomInfo(); return true; }
    clearTimeout(stepTimer); stepTo = null; hideStatic();
    document.documentElement.classList.remove('__ftv_roominfo');
    // the site's own back arrow, in the panel beside the picture
    var b = [].filter.call(document.querySelectorAll('div.fixed.top-0 > button, div.fixed.top-0 > div > button'), function(x){
      return !x.querySelector('video') && x.querySelector('svg');
    })[0];
    if (b) {
      // The cursor goes to the room just left.
      var name = roomName(), tries = 0;
      b.click();
      dirty = true;
      (function back(){
        var t = !roomBox() && roomTiles().filter(function(x){ return x.name === name; })[0];
        if (t) { dirty = true; mark(t.el); try { t.el.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
        else if (++tries < 20) setTimeout(back, 100);
      })();
      return true;
    }
    return false;
  }
  window.__ftvNavigate = function(dir, step){
    if (roomBox()) { roomKey(dir); return; }
    if (playingVideo() && isLive()) { liveKey(dir); return; }
    if (playingVideo()) {
      // Left/right scrub, unless the buttons have the focus; up/down move
      // between the bar and the buttons (the first press just shows them).
      var buttons = seekOverlayVisible && osdFocus >= 0;
      if ((dir === 'left' || dir === 'right') && !buttons) window.__ftvScrub(dir === 'left' ? -(step || 10) : (step || 10));
      else if (!seekOverlayVisible) showSeekOverlay();
      else osdMove(dir);
      return;
    }
    if (lp) { lpMove(dir); return; }
    if (silentCur) { revealStart(); return; }    // first press just reveals it
    pendingDir = dir;
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(function(){
      rafScheduled = false;
      var d = pendingDir;
      pendingDir = null;
      if (!d) return;
      var t0 = performance.now(), was = cur;
      doNavigate(d);
      // Fire TV's own navigation tick when the cursor moved (the system
      // sound, so it follows Settings > Display & Sounds > Navigation sounds).
      if (cur && cur !== was && window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound(d); } catch (e) {} }
      // How long each press took, for measuring (window.__ftvNavStats).
      navStats.push(Math.round(performance.now() - t0));
      if (navStats.length > 50) navStats.shift();
    });
  };
  var navStats = window.__ftvNavStats = [];

  // Client-side route to the homepage via the site's own home link (a
  // Next.js <Link>, which intercepts the click), instead of a full reload.
  // Returns false if there's no such link, so the caller can fall back.
  // The path we navigated *from* on the last client-side route change, so
  // BACK can tell whether the page before this one was the homepage. Both
  // sites route with history.pushState (Next.js); a popstate means we no
  // longer know, so it resets.
  var prevPath = null;
  (function(){
    var push = history.pushState;
    history.pushState = function(){
      var from = location.pathname;
      var r = push.apply(this, arguments);
      if (location.pathname !== from) prevPath = from;
      noteBrowsePage();
      if (isLive()) livePlace();
      window.__ftvQueue('remove', location.pathname);   // a queued episode opened on the TV
      if (!isEpisodePath(location.pathname)) { hideLoader(); leftPlayer(); }
      return r;
    };
    window.addEventListener('popstate', function(){ prevPath = null; noteBrowsePage(); if (!isEpisodePath(location.pathname)) { hideLoader(); leftPlayer(); } });
  })();

  // ---- BACK from an episode (both sites) -------------------------------
  // goes to the page it was opened from -- the PSC page, a show, fishtank's
  // Episodes page -- with the cursor back on that episode, and BACK again
  // goes home. Only the last such page is kept (in sessionStorage, as mde
  // episodes are full page loads), not the whole history, so a run of
  // autoplayed episodes still goes straight back to where it started. The
  // homepage clears it: from there BACK goes home as before.
  var BROWSE_KEY = '__ftv_browse', RETURN_KEY = '__ftv_return';
  function isEpisodePath(p){
    return location.host.indexOf('mde.tv') >= 0 ? /^\/series\/[^/]+\/[^/]+/.test(p) : /^\/episodes\/[^/]+/.test(p);
  }
  function noteBrowsePage(){
    var p = location.pathname;
    liveWindowed = false;
    try {
      if (p === '/') sessionStorage.removeItem(BROWSE_KEY);
      else if (!isEpisodePath(p)) sessionStorage.setItem(BROWSE_KEY, p + location.search);
    } catch (e) {}
  }
  noteBrowsePage();

  // ---- Loading screen (both sites) -------------------------------------
  // Opening an episode shows a dark screen with its picture and title until
  // it's actually playing, rather than the page drawing and the player
  // popping up over it. Put up before navigating when we start the episode
  // (a card on the TV, the phone remote, Next, fishtank's countdown), and
  // carried over a full page load in sessionStorage.
  var LOADING_KEY = '__ftv_loading';
  var loaderEl = null, loaderTimer = null;
  function showLoader(meta){
    meta = meta || {};
    if (!loaderEl) {
      var st = document.createElement('style');
      st.textContent =
        '#__ftv_loader{position:fixed;inset:0;z-index:2147483647;background:#000;display:flex;flex-direction:column;' +
          'align-items:center;justify-content:center;color:#fff;font-family:Roboto,"Amazon Ember",sans-serif;' +
          'opacity:1;transition:opacity 400ms ease-out;}' +
        '#__ftv_loader.__ftv_out{opacity:0;}' +
        '#__ftv_loader .__ftv_bg{position:absolute;inset:-6%;background:center/cover no-repeat;' +
          'filter:blur(2.4vw) brightness(.4);}' +
        '#__ftv_loader .__ftv_card{position:relative;width:34vw;aspect-ratio:16/9;border-radius:.8vw;' +
          'background:#111 center/cover no-repeat;box-shadow:0 1.2vw 3.6vw rgba(0,0,0,.7);}' +
        '#__ftv_loader .__ftv_s{position:relative;margin-top:2vw;font-size:1.2vw;letter-spacing:.12vw;' +
          'text-transform:uppercase;opacity:.75;}' +
        '#__ftv_loader .__ftv_t{position:relative;margin-top:.4vw;max-width:70vw;font-size:2.3vw;font-weight:600;' +
          'text-align:center;}' +
        '#__ftv_loader .__ftv_spin{position:relative;margin-top:1.8vw;width:2.6vw;height:2.6vw;border-radius:50%;' +
          'border:.28vw solid rgba(255,255,255,.25);border-top-color:__FTV_ACCENT_HEX__;animation:__ftv_spin .9s linear infinite;}' +
        '@keyframes __ftv_spin{to{transform:rotate(360deg);}}';
      (document.head || document.documentElement).appendChild(st);
      loaderEl = document.createElement('div');
      loaderEl.id = '__ftv_loader';
      loaderEl.innerHTML = '<div class="__ftv_bg"></div><div class="__ftv_card"></div>' +
        '<div class="__ftv_s"></div><div class="__ftv_t"></div><div class="__ftv_spin"></div>';
    }
    var url = meta.thumb ? 'url("' + String(meta.thumb).replace(/"/g, '%22') + '")' : '';
    loaderEl.children[0].style.backgroundImage = url;
    loaderEl.children[1].style.backgroundImage = url;
    loaderEl.children[1].style.display = url ? '' : 'none';
    loaderEl.children[2].textContent = meta.series || '';
    loaderEl.children[3].textContent = meta.title || '';
    loaderEl.classList.remove('__ftv_out');
    (document.body || document.documentElement).appendChild(loaderEl);
    if (loaderTimer) clearTimeout(loaderTimer);
    loaderTimer = setTimeout(hideLoader, 15000);   // never stuck up there
  }
  function hideLoader(){
    try { sessionStorage.removeItem(LOADING_KEY); } catch (e) {}
    if (loaderTimer) { clearTimeout(loaderTimer); loaderTimer = null; }
    if (!loaderEl || !loaderEl.parentNode || loaderEl.classList.contains('__ftv_out')) return;
    var el = loaderEl;
    el.classList.add('__ftv_out');
    setTimeout(function(){ if (el.classList.contains('__ftv_out') && el.parentNode) el.parentNode.removeChild(el); }, 450);
  }
  function playbackStarted(){ hideLoader(); holderReleaseSoon(); }
  // The app's overlay holder (MainActivity): its decoder is released once
  // the page's own video is really playing, and loaded again when it's left
  // (and on every page load), so it's ready before the next video starts.
  //
  // And only on pages that play video. The holder's open decoder spins well
  // over a CPU core for as long as it's loaded (measured on the Fire TV
  // Stick 4K 2nd gen, mde's homepage sitting idle: media.codec at 166% of a
  // core, the whole stick 44% idle; released, 78% idle), so on a page that's
  // only browsed it's let go a few seconds after the page settles, and
  // loaded again as soon as something is about to play: an episode or Live
  // page opening (here, on every route change, and from the app as a page
  // load starts), or the cursor landing on mde's Spotlight (withHolder).
  function holderIsReady(){
    try { return !(window.FtvApp && window.FtvApp.holderIsReady) || !!window.FtvApp.holderIsReady(); } catch (e) { return true; }
  }
  var holderIdleTimer = null, holderWaiters = [];
  function holderArm(){
    if (holderIdleTimer) { clearTimeout(holderIdleTimer); holderIdleTimer = null; }
    try { if (window.FtvApp && window.FtvApp.holderArm) window.FtvApp.holderArm(); } catch (e) {}
  }
  function holderRelease(){ try { if (window.FtvApp && window.FtvApp.holderRelease) window.FtvApp.holderRelease(); } catch (e) {} }
  // fn once the holder has the overlay slot (the app calls __ftvHolderReady),
  // or after 1.5s regardless.
  function withHolder(fn){
    if (holderIsReady()) { fn(); return; }
    var done = false, go = function(){ if (done) return; done = true; fn(); };
    holderWaiters.push(go);
    setTimeout(go, 2500);
    holderArm();
  }
  window.__ftvHolderReady = function(){
    var w = holderWaiters; holderWaiters = [];
    w.forEach(function(f){ try { f(); } catch (e) {} });
  };
  // A page whose point is a video: an episode, mde's Live. On fishtank,
  // everything but the Episodes list (its homepage is the live cameras).
  function playerPage(){
    var p = location.pathname;
    if (location.host.indexOf('mde.tv') >= 0) return isEpisodePath(p) || isLivePath() || p === '/random';
    p = p.replace(/\/+$/, '');
    return p !== '/episodes' && !(p === '' && (roomGrid() || gridComing()));
  }
  // Still loading, and it was the grid of pictures last time: taken to be
  // that again, so the holder's decoder isn't running all through startup.
  // If it turns out to be live cameras (a video going before there was any
  // grid), it's remembered and loaded again with the holder in place, as a
  // video that starts without it can play black.
  var gridSeen = false, gridGuess = false;
  try { gridGuess = FT && !!(window.FtvApp && window.FtvApp.homeRooms && window.FtvApp.homeRooms()); } catch (e) {}
  function gridComing(){
    if (!gridGuess || gridSeen || roomBox()) return false;
    if (![].some.call(document.querySelectorAll('video'), function(v){ return !v.paused; })) return true;
    gridGuess = false;
    try { window.FtvApp.setHomeRooms(false, true); } catch (e) {}
    location.reload();
    return false;
  }
  // fishtank's homepage showing just the rooms' pictures (off-season):
  // nothing plays until one is opened, and clickRoomTile brings the holder
  // back for that. With live cameras there are videos, and it stays.
  function roomGrid(){
    return location.host.indexOf('mde.tv') < 0 && location.pathname === '/' && !roomBox() &&
      !!document.querySelector('.grid button.group img') &&
      // (each tile has a preview video of its own, idle until hovered)
      ![].some.call(document.querySelectorAll('.grid video'), function(v){ return !v.paused; });
  }
  var gridWas = false;
  function roomsHolder(){
    var g = roomGrid();
    if (!g && !gridSeen && location.pathname === '/') gridComing();
    if (g !== gridWas) {
      gridWas = g;
      if (g) gridSeen = true;
      // A room's been opened: what changing camera needs, ready.
      if (!g && roomBox()) { roomStatic(); ftSound('blip.mp3'); ftSound('chunk-short.mp3'); }
      try { if (FT) window.FtvApp.setHomeRooms(g, g); } catch (e) {}
      holderSync();
    }
  }
  function pagePlaying(){
    var v = trackedVideo;
    if (v && document.contains(v) && !v.paused && v.currentTime > 0.5) return true;
    return !!(playerFrame && document.contains(playerFrame) && playerState.playing && playerState.time > 1);
  }
  function holderSync(){
    if (holderIdleTimer) { clearTimeout(holderIdleTimer); holderIdleTimer = null; }
    if (playerPage() || spotOn) { if (!pagePlaying()) holderArm(); return; }
    holderIdleTimer = setTimeout(function(){
      holderIdleTimer = null;
      if (playerPage() || spotOn) return;
      // (not under a video that's just starting)
      var vs = document.querySelectorAll('video');
      for (var i = 0; i < vs.length; i++) { if (!vs[i].paused && vs[i].currentTime < 0.5) { holderSync(); return; } }
      holderRelease();
    }, 3000);
  }
  window.__ftvHolderSync = holderSync;
  var holderRelTimer = null;
  // Tried again for a while: a resumed episode reports 'play' before its
  // time, and the holder left loaded under a playing video costs the stick
  // a whole core (fishtank's 1080p60 episodes then show ~43 frames a second
  // instead of 60).
  function holderReleaseSoon(n){
    if (holderRelTimer) clearTimeout(holderRelTimer);
    holderRelTimer = setTimeout(function(){
      holderRelTimer = null;
      if (pagePlaying()) holderRelease();
      else if ((n || 0) < 20 && playerPage()) holderReleaseSoon((n || 0) + 1);
    }, 1500);
  }
  // ...and whenever the player reports its time with the holder still loaded.
  function holderCheck(){
    if (!holderRelTimer && holderIsReady() && pagePlaying()) holderReleaseSoon();
  }
  // The site's router changes the address without a page load.
  ['pushState', 'replaceState'].forEach(function(k){
    var orig = history[k];
    if (typeof orig !== 'function' || orig.__ftv) return;
    var f = function(){ var r = orig.apply(this, arguments); try { holderSync(); } catch (e) {} return r; };
    f.__ftv = true;
    history[k] = f;
  });
  window.addEventListener('popstate', function(){ try { holderSync(); } catch (e) {} });
  holderSync();
  function rememberLoading(path, meta){
    try { sessionStorage.setItem(LOADING_KEY, JSON.stringify({ path: path, meta: meta || {}, at: Date.now() })); } catch (e) {}
  }
  // Start an episode: the loading screen first, then go. meta: { title, series, thumb }
  // mde: through the site's own router, as its links and autoplay do, so the
  // page isn't reloaded -- measured on a Fire TV Stick 4K, ~6s to playing
  // instead of ~18s, almost all of it the site's scripts starting up again.
  window.__ftvGo = function(path, meta){
    showLoader(meta);
    rememberLoading(path, meta);
    var r = location.host.indexOf('mde.tv') >= 0 && window.next && window.next.router;
    if (r && typeof r.push === 'function') {
      try { r.push(path); return; } catch (e) {}
    }
    location.assign(path);
  };
  // What a card on the page says about its episode, for the loading screen.
  function cardMeta(a){
    var spot = a.closest && a.closest('div[class*="_spotlight"]');   // (not its link, _spotlightLink)
    if (spot) {
      var sq = function(sel){ var e = spot.querySelector(sel); return e ? cleanTitle(e.textContent) : ''; };
      var cl = spot.querySelector('[class*="_clip"]');
      return { thumb: cl ? (cl.poster || cl.currentSrc || cl.src || '') : '',
               title: sq('[class*="_title"]'), series: sq('[class*="_kicker"]') };
    }
    var q = function(sel){ var e = a.querySelector(sel); return e ? cleanTitle(e.textContent) : ''; };
    var im = a.querySelector('img');
    return { thumb: im ? (im.currentSrc || im.src) : '',
             title: q('[class*="_title"]') || q('[class*="_name"]') || cleanTitle(a.textContent),
             series: q('[class*="_seriesName"]') || q('[class*="_series"]') || q('[class*="_meta"]') };
  }
  // A frame actually on screen (the player may have started before this
  // script was injected, so its play events were missed).
  document.addEventListener('timeupdate', function(e){
    // Only while the loading screen is up (this fires ~4x a second all episode).
    if (!loaderEl || !loaderEl.parentNode || loaderEl.classList.contains('__ftv_out')) return;
    var v = e.target;
    if (v && v.tagName === 'VIDEO' && v.currentTime > 0 && isEpisodePath(location.pathname) &&
        v.getBoundingClientRect().width >= window.innerWidth * 0.5) playbackStarted();
  }, true);
  // An episode page: the screen from the page that started it, or a new one.
  (function(){
    if (!isEpisodePath(location.pathname)) return;
    var saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(LOADING_KEY) || 'null'); } catch (e) {}
    if (saved && (saved.path !== location.pathname || Date.now() - saved.at > 30000)) saved = null;
    var v = document.querySelector('video');
    if (v && !v.paused && v.currentTime > 0) return;   // already playing
    var m = playbackMeta();
    if (saved && saved.meta) { m.title = m.title || saved.meta.title; m.thumb = m.thumb || saved.meta.thumb; m.series = m.series || saved.meta.series; }
    showLoader(m);
  })();

  // Next episode now (the player's Next button): what's queued, else what
  // autoplay would play.
  window.__ftvPlayNext = function(){
    if (location.host.indexOf('mde.tv') < 0) {
      var n = nextEpisode();
      if (!n) { osdNote('No next episode in this row'); return; }
      try {
        localStorage.setItem('__ftv_title_' + n.id, cleanTitle(n.title));
        if (n.row && n.row.length > 1) sessionStorage.setItem('__ftv_queue', JSON.stringify(n.row));
      } catch (e) {}
      window.__ftvGo('/episodes/' + n.id, { title: cleanTitle(n.title), thumb: ftThumb(n.id) });
      return;
    }
    var queued = loadPlayQueue().filter(function(x){ return x.path !== location.pathname; })[0];
    if (queued) { window.__ftvGo(queued.path, { title: queued.title, series: queued.series, thumb: queued.thumb }); return; }
    var m = /^\/series\/([^/]+)\/([^/]+)/.exec(location.pathname);
    if (!m) return;
    osdNote('Finding the next episode…');
    var api = 'https://api.mde.tv/v1/videos/';
    var get = function(u){ return fetch(api + u, { credentials: 'include' }).then(function(r){ return r.json(); }); };
    get(m[2]).then(function(j){
      var id = j.video && j.video.id;
      if (!id) return null;
      if (m[1] === 'pause-snack-continue' && pscNext(id)) return pscNext(id);
      return get('next/' + id).then(function(n){ return n.video; });
    }).then(function(v){
      if (!v) { osdNote('No next episode'); return; }
      window.__ftvGo('/series/' + v.series_tag + '/' + v.tag,
        { title: cleanTitle(v.title), series: v.series_name || '', thumb: v.medium_thumbnail || v.thumbnail || '' });
    }).catch(function(){ osdNote('Couldn’t find the next episode'); });
  };
  window.__ftvBack = function(){
    if (!isEpisodePath(location.pathname)) return false;
    var to = null;
    try { to = sessionStorage.getItem(BROWSE_KEY); sessionStorage.setItem(RETURN_KEY, location.pathname); } catch (e) {}
    if (!to) return false;
    undoFullscreen();
    if (cur) { zoomOff(cur); cur = null; }
    hideVeil();
    // Opened by a client-side route from that page (fishtank): going back
    // reuses the page from Next.js's cache, scroll position and all, and
    // this script keeps running, so it picks up the cursor itself.
    if (prevPath && prevPath === to.split('?')[0]) {
      prevPath = null;
      returnTo = location.pathname;
      returnUntil = Date.now() + 10000;
      try { sessionStorage.removeItem(RETURN_KEY); } catch (e) {}
      history.back();
    }
    else location.assign(to);
    return true;
  };
  // On the page BACK returned to, the episode just left gets the cursor
  // once its card exists (PSC's rows, say, are built a moment after load).
  var returnTo = null, returnUntil = 0;
  try { returnTo = sessionStorage.getItem(RETURN_KEY); sessionStorage.removeItem(RETURN_KEY); } catch (e) {}
  if (returnTo) returnUntil = Date.now() + 10000;
  function restoreReturnFocus(){
    if (!returnTo) return;
    if (Date.now() > returnUntil) { returnTo = null; return; }
    // Rendered, though not necessarily on screen yet: mark() scrolls to it.
    var a = document.querySelector('a[href="' + returnTo + '"]');
    if (!a || a.getBoundingClientRect().width < 8) return;
    returnTo = null;
    dirty = true;
    mark(a);
  }

  // The homepage puts the cursor back on the page being left (a show's
  // tile, a playlist), the way BACK from an episode already does.
  function noteReturn(){
    if (location.pathname === '/') return;
    try { sessionStorage.setItem(RETURN_KEY, location.pathname); } catch (e) {}
    returnTo = location.pathname;
    returnUntil = Date.now() + 10000;
  }
  // Came straight from the homepage by a client-side route: go back to it.
  // Next.js restores a back navigation from its client cache (and keeps the
  // scroll position) -- measured ~0.5s, where clicking the home link waits
  // on the server to render the homepage again (~4.4s on mde, no better
  // than a full reload). False if that isn't how we got here.
  window.__ftvHomeBack = function(){
    if (prevPath !== '/') return false;
    noteReturn();
    undoFullscreen();
    if (cur) { zoomOff(cur); cur = null; }
    hideVeil();
    prevPath = null;
    history.back();
    return true;
  };
  window.__ftvGoHome = function(){
    if (window.__ftvHomeBack()) return true;
    noteReturn();
    var link = document.querySelector('a[href="/"]') ||
               document.querySelector('a[href="' + location.origin + '/"]') ||
               document.querySelector('a[href="' + location.origin + '"]');
    if (!link) return false;
    undoFullscreen();
    if (cur) { zoomOff(cur); cur = null; }
    hideVeil();
    link.click();
    return true;
  };

  // ---- Theme (set from the phone remote) -------------------------------
  // Both sites keep their theme editor's choices in the browser, in
  // localforage's IndexedDB store, not on the account: mde as 'colors' and
  // 'background', fishtank as 'themeSettingsV2' ('themeSettings' before its
  // current look; any subset of its DEFAULT_THEME keys, colours must be
  // valid). Both wrap each value as {value, expiry}. The phone
  // reads them from window.__ftvTheme and writes with __ftvThemeSet. A
  // change shows by reloading the page -- unless something is playing, then
  // it shows on the next page load.
  var THEME_DB = location.host.indexOf('mde.tv') >= 0 ? 'mde' : 'fishtank';
  function themeStore(mode, fn){
    return new Promise(function(resolve, reject){
      var open = indexedDB.open(THEME_DB);
      open.onerror = function(){ reject(open.error); };
      open.onsuccess = function(){
        var db = open.result;
        if (!db.objectStoreNames.contains('keyvaluepairs')) { db.close(); reject(new Error('no store')); return; }
        var tx = db.transaction('keyvaluepairs', mode), st = tx.objectStore('keyvaluepairs'), out = fn(st);
        tx.oncomplete = function(){ db.close(); resolve(out && out.result !== undefined ? out.result : out); };
        tx.onerror = function(){ db.close(); reject(tx.error); };
      };
    });
  }
  function readTheme(){
    var got = {};
    return themeStore('readonly', function(st){
      (THEME_DB === 'mde' ? ['colors', 'background'] : ['themeSettingsV2', 'themeSettings']).forEach(function(k){
        var q = st.get(k); q.onsuccess = function(){ got[k] = q.result === undefined ? null : q.result; };
      });
    }).then(function(){
      window.__ftvTheme = THEME_DB === 'mde'
        ? { colors: got.colors && got.colors.value || null, background: got.background && got.background.value || null }
        : { settings: (got.themeSettingsV2 || got.themeSettings || {}).value || null };
      return window.__ftvTheme;
    }, function(){ window.__ftvTheme = null; });
  }
  window.__ftvTheme = null;
  try { readTheme(); } catch (e) {}
  // json: mde {colors: {...} or null, background: name or null};
  // fishtank {settings: {...} or null}. null puts the site's default back.
  window.__ftvThemeSet = function(json){
    var t;
    try { t = JSON.parse(json); } catch (e) { return 'bad'; }
    themeStore('readwrite', function(st){
      if (THEME_DB === 'mde') {
        if ('colors' in t) st.put({ value: t.colors, expiry: null }, 'colors');
        if ('background' in t) st.put({ value: t.background, expiry: null }, 'background');
      } else ['themeSettingsV2', 'themeSettings'].forEach(function(k){
        if (t.settings) st.put({ value: t.settings, expiry: null }, k); else st.delete(k);
      });
    }).then(readTheme).then(function(){ if (!playingVideo()) location.reload(); });
    return 'ok';
  };

  // BACK first closes whatever is open over the page (fishtank's login
  // dialog or menu, a site modal), as on any TV app, instead of leaving the
  // page behind it. True if there was one.
  function shown(e){
    var r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return r.width > 40 && r.height > 40 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity) > 0.1;
  }
  // ---- Long-press menu (mde) -------------------------------------------
  // Holding Select on a card opens a small menu beside it: Play, Play next,
  // Add to queue, Go to show, Shuffle the show, and Remove for Continue
  // watching. MainActivity calls __ftvLongPress once Select has been held;
  // while open, the arrows, Select and Back drive the menu.
  var lp = null;   // { el, bg, items: [{label, icon, run}], i }
  var LP_ICONS = {
    play: 'M144 96v320l256-160z',
    next: 'M112 96v320l224-160zM352 96h48v320h-48z',
    add: 'M232 96h48v136h136v48H280v136h-48V280H96v-48h136z',
    show: 'M96 96h136v136H96zM280 96h136v136H280zM96 280h136v136H96zM280 280h136v136H280z',
    shuffle: 'M96 152h80l160 208h48v-48l80 72-80 72v-48h-72L152 200H96zM96 360h56l40-52 30 40-46 60H96zM336 152h48v-48l80 72-80 72v-48h-24l-40 52-30-40 46-60z',
    remove: 'M150 116l106 106 106-106 34 34-106 106 106 106-34 34-106-106-106 106-34-34 106-106-106-106z'
  };
  function lpStyle(){
    if (document.getElementById('__ftv_lp_css')) return;
    var s = document.createElement('style');
    s.id = '__ftv_lp_css';
    s.textContent =
      '#__ftv_lp_bg{position:fixed;inset:0;z-index:2147483600;background:rgba(0,0,0,.45);opacity:0;transition:opacity .2s ease-out}' +
      '#__ftv_lp_bg.in{opacity:1}' +
      '#__ftv_lp{position:fixed;z-index:2147483601;min-width:250px;max-width:340px;padding:6px;box-sizing:border-box;' +
        'background:rgba(10,12,10,.97);border:1px solid rgba(__FTV_ACCENT_RGB__,.45);border-radius:6px;' +
        'box-shadow:0 14px 44px rgba(0,0,0,.7),0 0 24px rgba(__FTV_ACCENT_RGB__,.12);' +
        'opacity:0;transform:scale(.88);transition:opacity .16s ease-out,transform .24s cubic-bezier(.2,.9,.3,1.25)}' +
      '#__ftv_lp.in{opacity:1;transform:none}' +
      '#__ftv_lp.out{opacity:0;transform:scale(.94);transition:opacity .12s ease-in,transform .12s ease-in}' +
      '#__ftv_lp .hd{padding:6px 12px 8px;margin-bottom:4px;border-bottom:1px solid rgba(255,255,255,.08);color:#8a8a8a;' +
        'font:13px/1.2 sans-serif;letter-spacing:1px;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '#__ftv_lp .it{display:flex;align-items:center;gap:12px;padding:9px 12px;border-radius:4px;color:#e6e6e6;' +
        'font:400 21px/1 "FFGothic OneTwo Condensed",sans-serif;text-transform:uppercase;letter-spacing:.5px;' +
        'opacity:0;transform:translateX(-14px);transition:opacity .2s ease-out,transform .26s cubic-bezier(.2,.9,.3,1.2),background .12s,color .12s,box-shadow .12s}' +
      '#__ftv_lp.in .it{opacity:1;transform:none}' +
      '#__ftv_lp .it svg{width:16px;height:16px;flex:0 0 16px;fill:currentColor;opacity:.85}' +
      '#__ftv_lp .it.on{background:rgba(__FTV_ACCENT_RGB__,.2);color:__FTV_ACCENT_HEX__;box-shadow:inset 3px 0 0 __FTV_ACCENT_HEX__}' +
      '#__ftv_lp_toast{position:fixed;left:50%;bottom:48px;z-index:2147483602;padding:10px 18px;border-radius:4px;' +
        'background:rgba(10,12,10,.95);border:1px solid rgba(__FTV_ACCENT_RGB__,.5);color:__FTV_ACCENT_HEX__;' +
        'font:400 20px "FFGothic OneTwo Condensed",sans-serif;text-transform:uppercase;letter-spacing:.5px;' +
        'opacity:0;transform:translate(-50%,12px);transition:opacity .2s,transform .25s ease-out;pointer-events:none}' +
      '#__ftv_lp_toast.in{opacity:1;transform:translate(-50%,0)}' +
      // fishtank: its cream textured panels, dark text, orange selection and font.
      (location.host.indexOf('fishtank') < 0 ? '' :
      '#__ftv_lp{background:#dddec4 url(https://cdn.fishtank.live/images/patterns/otis-redding.png);border:0;border-top:2px solid rgba(255,255,255,.6);' +
        'border-radius:10px;box-shadow:0 14px 44px rgba(0,0,0,.55),2px 2px 0 rgba(0,0,0,.3)}' +
      '#__ftv_lp .hd{color:rgba(25,28,32,.6);border-bottom-color:rgba(25,28,32,.15);font:700 13px/1.2 sofia-pro-variable,sans-serif;letter-spacing:.5px}' +
      '#__ftv_lp .it{color:#191c20;border-radius:7px;font:600 20px/1 sofia-pro-variable,sans-serif;text-transform:none;letter-spacing:0}' +
      '#__ftv_lp .it.on{background:linear-gradient(to top,#e8703f,#df4e1e);color:#fff;box-shadow:none;text-shadow:rgba(0,0,0,.3) 1px 1px 2px}' +
      '#__ftv_lp_toast{background:#dddec4;border:0;border-radius:8px;color:#191c20;font:700 18px sofia-pro-variable,sans-serif;' +
        'text-transform:none;letter-spacing:0;box-shadow:0 6px 18px rgba(0,0,0,.4)}');
    (document.head || document.documentElement).appendChild(s);
  }
  var lpToastTimer = null;
  function lpToast(text){
    lpStyle();
    var t = document.getElementById('__ftv_lp_toast');
    if (!t) { t = document.createElement('div'); t.id = '__ftv_lp_toast'; document.body.appendChild(t); }
    t.textContent = text;
    requestAnimationFrame(function(){ t.classList.add('in'); });
    if (lpToastTimer) clearTimeout(lpToastTimer);
    lpToastTimer = setTimeout(function(){ t.classList.remove('in'); }, 2200);
  }
  function lpQueue(href, op){
    var tag = (/^\/series\/[^/]+\/([^/?#]+)/.exec(href) || [])[1];
    if (!tag) return;
    videoInfo(tag).then(function(v){
      if (!v) { lpToast('Couldn’t queue that'); return; }
      window.__ftvQueue(op, { path: href, title: cleanTitle(v.title), series: v.series_name || '',
        thumb: v.small_thumbnail || v.thumbnail || '', dur: v.duration || 0, video: v });
      lpToast(op === 'next' ? 'Plays next' : 'Added to queue');
    });
  }
  // fishtank: an episode card's menu (no shows to go to or shuffle there).
  function lpFishtankItems(a, href){
    var id = (/^\/episodes\/([0-9a-f-]{36})$/.exec(href) || [])[1];
    if (!id) return null;
    var s = ftSeasons && ftSeasons[id];
    var title = cleanTitle((s && s.list[s.i].title) || a.textContent);
    var meta = { title: title, thumb: ftThumb(id) };
    var entry = function(){
      try { localStorage.setItem('__ftv_title_' + id, title); } catch (e) {}
      return { path: href, title: title, thumb: ftThumb(id), row: s ? s.list : undefined };
    };
    var inCw = !!a.closest('#__ftv_recent_row');
    var isNext = inCw && loadRecent().some(function(x){ return x.path === href && x.next; });
    var items = [
      { label: isNext ? 'Play next episode' : 'Play', icon: 'play', run: function(){
        if (s) { try { sessionStorage.setItem('__ftv_queue', JSON.stringify(s.list)); } catch (e) {} }
        try { localStorage.setItem('__ftv_title_' + id, title); } catch (e) {}
        window.__ftvGo(href, meta); } },
      { label: 'Play next', icon: 'next', run: function(){ window.__ftvQueue('next', entry()); lpToast('Plays next'); } },
      { label: 'Add to queue', icon: 'add', run: function(){ window.__ftvQueue('add', entry()); lpToast('Added to queue'); } }
    ];
    if (inCw) items.push({ label: 'Remove from Continue Watching', icon: 'remove', run: function(){
      window.__ftvRecentRemove(href); lpToast('Removed'); } });
    return { head: s ? (s.name === 'Digest' ? 'Season 4 Digest' : s.name) + ' · ' + title : title, items: items };
  }
  function lpItemsFor(a){
    var href = (a.getAttribute('href') || '').split(/[?#]/)[0];
    if (location.host.indexOf('fishtank') >= 0) return lpFishtankItems(a, href);
    var m = /^\/series\/([^/]+)(?:\/([^/]+))?$/.exec(href);
    if (!m) return null;
    var tag = m[1], meta = cardMeta(a);
    var show = seriesNames[tag] || meta.series || 'the show';
    if (!m[2]) {
      return { head: show, items: [
        { label: 'Open show', icon: 'show', run: function(){ window.__ftvGo(href); } },
        { label: 'Shuffle', icon: 'shuffle', run: function(){ window.__ftvShuffle(tag); } }
      ] };
    }
    var up = a.closest('[data-ftv-upnext]');
    var row = mdeSiteRow();
    var inCw = !!up || !!(row && row.contains(a));
    var items = [
      { label: up ? 'Play next episode' : 'Play', icon: 'play', run: function(){ window.__ftvGo(href, meta); } },
      { label: 'Play next', icon: 'next', run: function(){ lpQueue(href, 'next'); } },
      { label: 'Add to queue', icon: 'add', run: function(){ lpQueue(href, 'add'); } },
      { label: 'Go to ' + show, icon: 'show', run: function(){ window.__ftvGo('/series/' + tag); } },
      { label: 'Shuffle ' + show, icon: 'shuffle', run: function(){ window.__ftvShuffle(tag); } }
    ];
    if (inCw) items.push({ label: 'Remove from Continue watching', icon: 'remove', run: function(){
      window.__ftvRecentRemove(href); lpToast('Removed'); } });
    return { head: (meta.title || show), items: items };
  }
  function lpPaint(){
    if (!lp) return;
    [].forEach.call(lp.el.querySelectorAll('.it'), function(e, k){ e.classList.toggle('on', k === lp.i); });
  }
  function lpClose(then){
    if (!lp) return;
    var m = lp; lp = null;
    m.el.classList.remove('in'); m.el.classList.add('out'); m.bg.classList.remove('in');
    setTimeout(function(){ m.el.remove(); m.bg.remove(); }, 160);
    if (cur) { try { mark(cur); } catch (e) {} }
    if (then) then();
  }
  window.__ftvLongPress = function(){
    if (lp || playingVideo() || !cur || silentCur) return 'no';
    var a = cur.closest && cur.closest('a[href]');
    // On a card's x: the card it belongs to.
    if (!a && cur.closest) { var li = cur.closest('li, [class*="_continue"]'); a = li && li.querySelector('a[href]'); }
    if (!a && spotWatchBtn(cur)) a = document.querySelector('div[class*="_spotlight"] a[href^="/series/"]');
    if (!a) return 'no';
    var spec = lpItemsFor(a);
    if (!spec) return 'no';
    lpStyle();
    var bg = document.createElement('div'); bg.id = '__ftv_lp_bg';
    var el = document.createElement('div'); el.id = '__ftv_lp';
    var hd = document.createElement('div'); hd.className = 'hd'; hd.textContent = spec.head;
    el.appendChild(hd);
    spec.items.forEach(function(it, k){
      var row = document.createElement('div');
      row.className = 'it';
      row.innerHTML = '<svg viewBox="0 0 512 512"><path d="' + LP_ICONS[it.icon] + '"/></svg>';
      row.appendChild(document.createTextNode(it.label));
      // One after another as it opens (the highlight itself stays instant).
      var d = (60 + k * 40) + 'ms';
      row.style.transitionDelay = d + ',' + d + ',0s,0s,0s';
      el.appendChild(row);
    });
    document.body.appendChild(bg);
    document.body.appendChild(el);
    // Beside the card: to its right if it fits, else its left; kept on screen.
    var r = a.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    var left = r.right + 14 + w <= vw - 12 ? r.right + 14 : Math.max(12, r.left - 14 - w);
    var top = Math.max(12, Math.min(r.top, vh - h - 12));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.style.transformOrigin = (left > r.left ? 'left ' : 'right ') + Math.max(0, Math.min(h, r.top + r.height / 2 - top)) + 'px';
    lp = { el: el, bg: bg, items: spec.items, i: 0 };
    lpPaint();
    requestAnimationFrame(function(){ requestAnimationFrame(function(){ el.classList.add('in'); bg.classList.add('in'); }); });
    if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound('select'); } catch (e) {} }
    return 'menu';
  };
  function lpMove(dir){
    if (dir === 'left' || dir === 'right') return;
    var n = lp.i + (dir === 'down' ? 1 : -1);
    if (n < 0 || n >= lp.items.length) return;
    lp.i = n;
    lpPaint();
    if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound(dir); } catch (e) {} }
  }
  function lpRun(){
    var it = lp.items[lp.i];
    if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound('select'); } catch (e) {} }
    lpClose(function(){ try { it.run(); } catch (e) {} });
  }

  // Signing in from the phone (PhoneRemote's /api/signin): fills in the
  // site's own email and password form and presses its Log In button, so
  // nothing but the site's normal login is used. Opens the form first if it
  // isn't up. Progress goes in __ftvSignInState for the app to poll:
  // 'working', then 'submitted' (the form went away; the app checks the
  // account), 'error' (with the form's message, if it showed one) or
  // 'noform' (no Log In button on this page). The password isn't kept: the
  // field is cleared again on failure.
  window.__ftvSignIn = function(email, pw){
    var st = window.__ftvSignInState = { state: 'working', msg: '' };
    function vis(e){ return !!(e && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'); }
    function form(){
      var p = [].filter.call(document.querySelectorAll('input[type=password]'), vis)[0];
      var f = p && p.closest('form');
      var e = f && [].filter.call(f.querySelectorAll('input[type=email], input[name=email], input[type=text]'), vis)[0];
      return e ? { f: f, e: e, p: p } : null;
    }
    function opener(){
      return [].filter.call(document.querySelectorAll('button, a'), vis)
        .filter(function(b){ return /^log ?in$/i.test(b.textContent.trim()); })[0];
    }
    function set(i, v){
      // React keeps its own copy of the value: go through the native setter.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
      i.dispatchEvent(new Event('change', { bubbles: true }));
    }
    var tries = 0;
    (function open(){
      var x = form();
      if (!x) {
        if (tries === 0) { var b = opener(); if (!b) { st.state = 'noform'; return; } b.click(); }
        if (++tries > 25) { st.state = 'noform'; return; }
        return setTimeout(open, 200);
      }
      set(x.e, email);
      set(x.p, pw);
      pw = null;
      var before = x.f.innerText;
      setTimeout(function(){
        var btn = x.f.querySelector('button[type=submit]');
        if (btn) btn.click(); else if (x.f.requestSubmit) x.f.requestSubmit(); else x.f.submit();
        var t0 = Date.now();
        (function watch(){
          if (!vis(x.p) || !document.contains(x.p)) { st.state = 'submitted'; return; }
          // A message the form didn't have before ("Invalid email or password").
          var now = x.f.innerText, seen = {};
          before.split('\n').forEach(function(l){ seen[l.trim()] = 1; });
          var added = now.split('\n').map(function(l){ return l.trim(); })
            .filter(function(l){ return l && !seen[l] && l.length < 200 && !/\.\.\.|…|loading|logging in|signing in/i.test(l); });
          if (added.length || Date.now() - t0 > 15000) {
            st.state = 'error';
            st.msg = added.join(' ');
            set(x.p, '');
            return;
          }
          setTimeout(watch, 300);
        })();
      }, 150);
    })();
    return 'started';
  };

  window.__ftvDismiss = function(){
    if (lp) { lpClose(); return true; }
    var i, j, list;
    // fishtank's pop-ups aren't marked as dialogs. A drop-down (the profile
    // menu): a small fixed panel of buttons, closed by the button that
    // opened it, beside it.
    list = document.querySelectorAll('div.fixed');
    for (i = 0; i < list.length; i++) {
      var d = list[i], dr = d.getBoundingClientRect();
      // (Hanging from the top-right, where menus open -- not, say, a chat panel.)
      if (dr.top < 30 || dr.top > window.innerHeight * 0.4 || dr.right < window.innerWidth * 0.6 ||
          dr.width >= window.innerWidth * 0.5 || !shown(d) || d.querySelectorAll('button, a[href]').length < 3) continue;
      var opener = null, sib = d.parentElement ? d.parentElement.querySelectorAll('button') : [];
      for (j = 0; j < sib.length; j++) if (!d.contains(sib[j])) opener = sib[j];
      if (opener) { opener.click(); dirty = true; return true; }
    }
    // A menu or panel over the whole screen (its start menu): a full-screen
    // fixed layer holding a smaller panel, whose close button sits in the
    // panel's top-right corner.
    for (i = 0; i < list.length; i++) {
      var L = list[i], lr = L.getBoundingClientRect();
      if (lr.width < window.innerWidth * 0.9 || lr.height < window.innerHeight * 0.9 || !shown(L)) continue;
      var btns = L.querySelectorAll('button');
      for (j = 0; j < btns.length; j++) {
        var b = btns[j], br = b.getBoundingClientRect(), p = b.parentElement && b.parentElement.closest('div'), pr = p && p.getBoundingClientRect();
        if (!pr || pr.width > window.innerWidth * 0.8 || pr.height > window.innerHeight * 0.9) continue;
        if (br.width < 60 && pr.right - br.right < 40 && br.top - pr.top < 40) { b.click(); dirty = true; return true; }
      }
    }
    var open = null;
    list = document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]');
    for (i = 0; i < list.length; i++) if (shown(list[i])) { open = list[i]; break; }
    if (!open) return false;
    var close = open.querySelector('[aria-label*="close" i], button[class*="close" i], [data-dismiss], [class*="_close"]');
    if (close) close.click();
    else {
      var esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', esc));
      document.dispatchEvent(new KeyboardEvent('keydown', esc));
    }
    dirty = true;
    return true;
  };

  window.__ftvActivate = function(){
    if (lp) { lpRun(); return; }
    if (roomBox()) { roomKey('select'); return; }
    if (playingVideo() && isLive()) { liveBarEl && liveBarEl.classList.contains('__ftv_show') ? hideLiveBar() : showLiveBar(); return; }
    if (playingVideo()) {
      // Select brings the controls up (on Pause) rather than pausing
      // straight away; then it presses whatever's highlighted. A scrub in
      // progress is committed first, as before. (Play/Pause still toggles.)
      if (window.__ftvScrubCommit()) return;
      if (!seekOverlayVisible) { osdFocus = OSD_PLAY; showSeekOverlay(); return; }
      if (osdFocus >= 0) { osdPress(); return; }
      window.__ftvTogglePlay();
      return;
    }
    if (silentCur) { revealStart(); return; }    // first press just reveals it
    if (!cur) { window.__ftvReset(); return; }
    var tile = roomGrid() && roomTiles().filter(function(x){ return x.el === cur; })[0];
    if (tile) { clickRoomTile(cur, tile.name); return; }
    if (isSpotPick(cur)) { playSpotPick(cur); return; }
    if (spotWatchBtn(cur)) { playSpotlight(); return; }
    if (window.FtvApp && window.FtvApp.navSound) { try { window.FtvApp.navSound('select'); } catch (e) {} }
    var tag = cur.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      // focus() alone never brings up the Fire TV keyboard: a field
      // focused from script isn't user input, so Chromium never connects
      // it to the IME and even a native showSoftInput() is ignored. Hand
      // back the field's centre in device pixels instead, and MainActivity
      // taps it with a real touch event, which opens the keyboard the same
      // way a finger would.
      cur.focus();
      var r = cur.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      return 'tap:' + Math.round((r.left + r.width / 2) * d) + ',' + Math.round((r.top + r.height / 2) * d);
    }
    var card = cur.closest && cur.closest('a[href]');
    if (card && isEpisodePath(card.getAttribute('href') || '')) {
      var cm = cardMeta(card);
      showLoader(cm);
      rememberLoading(card.getAttribute('href'), cm);
    }
    var ep = cur.closest && cur.closest('a[href^="/episodes/"]');
    if (ep) {
      var em = /\/episodes\/([0-9a-f-]{36})/.exec(ep.getAttribute('href'));
      if (em && !ep.closest('#__ftv_recent_row')) {
        try { localStorage.setItem('__ftv_title_' + em[1], cleanTitle(ep.textContent)); } catch (e) {}
        rememberQueue(ep);
      }
    }
    cur.click();
  };

  // The cursor shows as soon as the page has something to land on, so the
  // first press moves it. (It used to be placed invisibly, which made the
  // first press on every page do nothing but reveal it; that was to avoid
  // dimming the screen, and the dimming is long gone.) Waits a little for
  // the preferred start -- Continue watching renders after the rest -- then
  // settles for the default. Silent on a watch page, where the player owns
  // the keys.
  var placeTries = 0;
  (function place(){
    if (cur && !silentCur) return;   // the user got there first
    // (Injected at commit, the page is often still empty: keep trying.)
    dirty = true;
    var list = items(), pref = list.length ? preferredStart(list) : null;
    placeTries++;
    // mde's own Continue watching row comes from a request of its own, often
    // after the rest of the page: wait longer for it when the account has
    // something part-watched (the list syncAccount keeps).
    var waitFor = location.host.indexOf('mde.tv') >= 0 && location.pathname === '/' &&
      loadRecent().some(function(x){ return !x.next; }) || isLive() ? 12 : 4;   // (Live's picture comes late too)
    if (!pref && (placeTries < waitFor || (!list.length && placeTries < 12))) { setTimeout(place, 600); return; }
    if (list.length) mark(pref || pickDefault(list), playingVideo());
  })();
})();
