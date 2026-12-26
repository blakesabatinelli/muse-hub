/* Muse Hub UI: a pure renderer for state pushed by the native core.
 * Contract: docs/PROTOCOL.md ("UI <-> native", "Core -> UI messages", "UI -> core commands", "Themes", "Reading an article").
 * All state text is untrusted and is only ever written with textContent. Colors that come from state are
 * validated as #RRGGBB before they reach a style property.
 * Swipeable pages (Home, Calendar, Cards, News, Weather, Music, and House while the agents list devices) with a navigation rail, plus the page of an agent's
 * view (docs/PROTOCOL.md, "Agent views"), which is reached from the rail or Home and never by swiping. Rendering on a state
 * message only touches regions whose data changed, so scroll positions, swipes, the Week/Agenda choice and
 * the selected news category survive.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------ globals */

  var S = null;               // last full state snapshot
  var draft = null;           // settings draft, seeded when the sheet opens
  var draftBase = null;       // the same settings as they were then: the core saves only what differs
  var settingsOpen = false;
  var hadPairing = false;
  var armed = {};             // button key -> timeout id (two-tap confirmations)
  var curTheme = '';
  var page = 0;
  var PAGES = ['home', 'calendar', 'cards', 'news', 'weather', 'music'];
  var PAGE_LABELS = ['Home', 'Calendar', 'Cards', 'News', 'Weather', 'Music'];
  var MUSIC_PAGE = PAGES.indexOf('music');
  var HOUSE_PAGE = PAGES.length;  // the House page, right after Music; it is in the track only while houseOn
  var houseOn = false;            // state.house lists something: the House page exists
  var VIEW_PAGE = PAGES.length;   // index of the agent view page in the track, after the swipeable ones (the pages of a design sit between)
  var viewAgent = '';         // whose view the view page shows
  var booted = false;         // ui_state is not sent before the first get_state
  var uiSent = '';            // the last ui_state sent, so only a change is reported
  var touchedAt = 0;          // a real touch (not a navigate): decides whether an agent may move the screen
  var pendingNav = null;      // a navigate to a view that has not arrived in state yet
  var opt = {};               // card taps drawn at once, until the next state replaces them with the truth
  var vwKey = '';             // the view the view page was last built for
  var nowOverride = null;     // test hook: window.__setNow(ms)
  var lastTouch = Date.now();
  var lastMinute = -1;
  var sigs = {};              // region -> last rendered data signature
  var hl = { key: null, items: [], idx: 0, shown: '', jump: false, timer: null };
  var HEX = /^#[0-9a-fA-F]{6}$/;
  var FALLBACK = '#64748B';
  var SWATCHES = ['#2F6FED', '#E5484D', '#12A594', '#F76B15', '#8E4EC6', '#D6409F', '#2E9E5B', '#B8860B'];
  var SHIFTS = [[0, 0], [5, 3], [8, 6], [3, 8], [0, 5], [6, 1], [2, 6]];
  var CATS = ['General', 'Tech', 'Business', 'Entertainment'];
  var MAX_FEEDS = 20;
  var CAL_SYNC = [['hourly', 'Hourly'], ['three_daily', '3 times a day'], ['daily', 'Once a day'], ['manual', 'Only on Refresh']];
  var DAY = 86400000;
  var calMode = null;         // null = automatic (Week in landscape, Agenda in portrait)
  var wkOff = 0;              // first visible day of the week grid, in days from today (portrait only)
  var wkInit = false;         // week grid scrolled to the current time yet
  var wkDay0 = 0;
  var wkDaysShown = 0;
  var newsCat = 'All';
  var feedHealth = [];        // settings: {el, item} for the health line beside each feed row
  var feedReset = null;       // settings: set after "Restore recommended feeds": the feeds seen when it was tapped, until state brings different ones

  /* ------------------------------------------------------------ helpers */

  function send(obj) {
    try {
      if (window.HubNative && typeof window.HubNative.send === 'function') {
        window.HubNative.send(JSON.stringify(obj));
      }
    } catch (e) {
      if (window.console) console.warn('send failed', e);
    }
  }

  function nowMs() { return nowOverride === null ? Date.now() : nowOverride; }
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function setText(n, t) { if (n.textContent !== t) n.textContent = t; }
  /* the same, with one token (a short commit id) set in the monospace: the text content is unchanged, only a span wraps the token */
  function setTextMono(n, t, token) {
    var key = t + '|' + token;
    if (n._mk === key && n.textContent === t) return;
    n._mk = key;
    var i = token ? t.indexOf(' ' + token) + 1 : 0;   // the token follows a space
    if (i < 1) { n.textContent = t; return; }
    n.textContent = '';
    if (i > 0) n.appendChild(document.createTextNode(t.slice(0, i)));
    n.appendChild(el('span', 'sha', token));
    if (i + token.length < t.length) n.appendChild(document.createTextNode(t.slice(i + token.length)));
  }
  function str(v) { return typeof v === 'string' ? v : (v === null || v === undefined ? '' : String(v)); }
  function num(v, d) {
    if (v === null || v === undefined || v === '') return d;
    var n = Number(v);
    return isFinite(n) ? n : d;
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  /* true when this region's data differs from the last render */
  function changed(key, sig) {
    if (sigs[key] === sig) return false;
    sigs[key] = sig;
    return true;
  }
  function isPortrait() { return window.innerHeight >= window.innerWidth; }

  /* Static markup only (never state data). */
  function icon(markup, cls) {
    var s = document.createElement('span');
    s.className = 'ico' + (cls ? ' ' + cls : '');
    s.innerHTML = markup;
    return s;
  }

  function agentById(id) {
    var list = (S && S.agents) || [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    return null;
  }
  function agentName(id) {
    var a = agentById(id);
    return a && a.name ? str(a.name) : str(id);
  }
  function agentsSig() {
    return arr(S && S.agents).map(function (a) {
      return a ? [a.id, a.name, a.color, a.status, arr(a.wake)[0]].join('~') : '';
    }).join('|');
  }

  /* color math */
  function safeColor(c) { return typeof c === 'string' && HEX.test(c) ? c : FALLBACK; }
  function parseHex(h) {
    h = h.slice(1);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function toHex(c) {
    return '#' + c.map(function (v) {
      v = Math.max(0, Math.min(255, Math.round(v)));
      return (v < 16 ? '0' : '') + v.toString(16);
    }).join('');
  }
  function lin(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
  function lumin(c) { return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]); }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  /* darken until white text on it has at least 4.6:1 contrast */
  function deepen(hex) {
    var c = parseHex(hex), k = 0;
    while (1.05 / (lumin(c) + 0.05) < 4.6 && k < 40) { c = mix(c, [0, 0, 0], 0.07); k++; }
    return c;
  }
  /* per-agent CSS variables: --c accent, --cr its rgb, --cd deep (light theme text), --cl light (dark theme text), --cs tint */
  function setAgentVars(node, hexRaw) {
    var hex = safeColor(hexRaw), c = parseHex(hex), d = deepen(hex);
    var l = mix(c, [255, 255, 255], 0.38);
    node.style.setProperty('--c', hex);
    node.style.setProperty('--cr', c.join(','));
    node.style.setProperty('--cd', toHex(d));
    node.style.setProperty('--cl', toHex(l));
    node.style.setProperty('--cs', 'rgba(' + c.join(',') + ',.10)');
    return d;
  }
  /* per-event CSS variables: --ec solid, --ecr rgb for tints, --ecd ink on a light tint, --ecl ink on a dark tint */
  function setEventVars(node, hexRaw) {
    var hex = safeColor(hexRaw), c = parseHex(hex);
    node.style.setProperty('--ec', hex);
    node.style.setProperty('--ecr', c.join(','));
    node.style.setProperty('--ecd', toHex(mix(c, [0, 0, 0], 0.58)));
    node.style.setProperty('--ecl', toHex(mix(c, [255, 255, 255], 0.68)));
  }

  /* time */
  function clockParts(d) {
    var h = d.getHours();
    return { h: String(h % 12 || 12), m: pad(d.getMinutes()), ap: h >= 12 ? 'PM' : 'AM' };
  }
  function fmtTime(ts) {
    var d = new Date(ts), p = clockParts(d);
    return p.h + ':' + p.m + ' ' + p.ap;
  }
  /* 1:30p, 2p: for blocks too narrow for "1:30 PM" */
  function fmtTimeShort(ts) {
    var d = new Date(ts), h = d.getHours(), m = d.getMinutes();
    return (h % 12 || 12) + (m ? ':' + pad(m) : '') + (h >= 12 ? 'p' : 'a');
  }
  function hourLabel(h) { return (h % 12 || 12) + ' ' + (h >= 12 ? 'PM' : 'AM'); }
  function fmtHour(ts) { return hourLabel(new Date(ts).getHours()); }
  function startOfDay(ts) { var d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function addDays(ts, n) { var d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); }
  function dayDiff(a, b) { return Math.round((startOfDay(a) - startOfDay(b)) / DAY); }
  function dayLabel(ts, now) {
    var diff = dayDiff(ts, now);
    if (diff <= 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    return new Date(ts).toLocaleDateString('en-US', { weekday: 'long' });
  }
  function shortDay(ts, now) {
    var diff = dayDiff(ts, now);
    if (diff <= 0) return '';
    if (diff === 1) return 'Tomorrow';
    return new Date(ts).toLocaleDateString('en-US', { weekday: 'short' });
  }
  /* feed age */
  function rel(ts) {
    var s = Math.max(0, (nowMs() - ts) / 1000);
    if (s < 45) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
    var d = Math.round(h / 24);
    return d === 1 ? 'Yesterday' : d + ' days ago';
  }
  /* news age: "12 min ago", "3 h ago"; nothing when the feed gave no date */
  function newsAge(ts) {
    if (!(ts > 0)) return '';
    var s = Math.max(0, (nowMs() - ts) / 1000);
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' h ago';
    return Math.floor(h / 24) + ' d ago';
  }
  function updText(ts) {
    var a = newsAge(ts);
    return a ? 'Updated ' + a : '';
  }
  function fmtCountdown(ms) {
    var t = Math.max(0, Math.ceil(ms / 1000));
    var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  }
  function hhmm(s) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(str(s));
    if (!m) return null;
    var h = +m[1], mi = +m[2];
    return h > 23 || mi > 59 ? null : h * 60 + mi;
  }
  function isNight(now) {
    var n = (S && S.settings && S.settings.night) || {};
    var a = hhmm(n.start), b = hhmm(n.end);
    if (a === null || b === null || a === b) return false;
    var m = now.getHours() * 60 + now.getMinutes();
    return a < b ? (m >= a && m < b) : (m >= a || m < b);
  }

  /* news categories */
  function validCat(c) {
    var s = str(c).trim().toLowerCase();
    for (var i = 0; i < CATS.length; i++) if (CATS[i].toLowerCase() === s) return CATS[i];
    return 'General';
  }
  function catOf(n) { return validCat(n && n.category); }

  /* an article link is tappable only when it is a plain http(s) address; it is sent only if it is still in state.news.items */
  function linkOf(n) {
    var l = n && typeof n === 'object' && typeof n.link === 'string' ? n.link : '';
    return /^https?:\/\/\S+$/i.test(l) ? l : '';
  }
  /* an article opens on a tap only: little movement and a short press. A swipe or a scroll that starts on a row
   * ends with a pointerup too, and on some engines a click may follow it; that click must not open anything. */
  var tapG = null;
  document.addEventListener('pointerdown', function (e) { tapG = { x: e.clientX, y: e.clientY, t: e.timeStamp, up: 0, far: false }; }, true);
  document.addEventListener('pointermove', function (e) {
    if (tapG && !tapG.far && (Math.abs(e.clientX - tapG.x) > 10 || Math.abs(e.clientY - tapG.y) > 10)) tapG.far = true;
  }, true);
  document.addEventListener('pointerup', function (e) { if (tapG) tapG.up = e.timeStamp; }, true);
  document.addEventListener('pointercancel', function () { if (tapG) tapG.far = true; }, true);
  function wasTap(e) {
    var g = tapG;
    tapG = null;
    if (!g || !g.up || e.timeStamp - g.up > 500) return true;      // a click with no gesture behind it (keyboard, script)
    return !g.far && g.up - g.t < 900;
  }
  function openArticle(link) {
    if (!link) return false;
    var items = arr(S && S.news && S.news.items);
    for (var i = 0; i < items.length; i++) {
      if (linkOf(items[i]) === link) { send({ cmd: 'open_article', link: link }); return true; }
    }
    return false;
  }

  /* ------------------------------------------------------------ icons */

  /* Weather icons: one family. 48 grid, one stroke width, round caps and joins, no fills but the cloud's own
   * (which hides what is behind it). Structure in ink, the sun, moon and lightning in one warm tone. */
  var CLOUD = '<path class="cl" d="M15 37h19a7 7 0 0 0 .8-13.9A10 10 0 0 0 15.3 21 8 8 0 0 0 15 37z"/>';
  function g(inner, shift) { return shift ? '<g transform="translate(' + shift + ')">' + inner + '</g>' : inner; }
  var SUN_BIG = '<g class="tone"><circle cx="24" cy="24" r="7.5"/><path d="M24 8v4M24 36v4M8 24h4M36 24h4M12.7 12.7l2.8 2.8M32.5 32.5l2.8 2.8M12.7 35.3l2.8-2.8M32.5 15.5l2.8-2.8"/></g>';
  var SUN_SMALL = '<g class="tone"><circle cx="17" cy="17" r="5.5"/><path d="M17 5.5v2.5M5.5 17h2.5M8.9 8.9l1.8 1.8M25.1 8.9l-1.8 1.8M17 26.5V28"/></g>';
  var MOON_BIG = '<path class="tone" d="M30 8a16 16 0 1 0 10 28A13.5 13.5 0 0 1 30 8z"/>';
  var MOON_SMALL = '<path class="tone" d="M19 6a10.5 10.5 0 1 0 8 17.5A8.5 8.5 0 0 1 19 6z"/>';
  var RAIN = '<path d="M17 40l-2 5M25 40l-2 5M33 40l-2 5"/>';
  var DRIZ = '<path d="M17 41l-1 3M25 41l-1 3M33 41l-1 3"/>';
  var SNOW = '<path d="M17 41h.01M25 45h.01M33 41h.01" stroke-width="4.5"/>';
  var BOLT = '<path class="tone" d="M27 29l-6 9h6l-3 8"/>';
  var FOG = '<path d="M10 17h28M7 25h34M12 33h24M18 41h12"/>';

  function wxKey(code) {
    code = Number(code);
    if (code === 0) return 'clear';
    if (code === 1 || code === 2) return 'partly';
    if (code === 3) return 'cloud';
    if (code === 45 || code === 48) return 'fog';
    if (code >= 51 && code <= 57) return 'drizzle';
    if (code >= 61 && code <= 67) return 'rain';
    if (code >= 71 && code <= 77) return 'snow';
    if (code >= 80 && code <= 82) return 'showers';
    if (code === 85 || code === 86) return 'snowshowers';
    if (code >= 95 && code <= 99) return 'thunder';
    return 'cloud';
  }
  function wxMarkup(code, isDay) {
    var k = wxKey(code), sky = isDay ? SUN_SMALL : MOON_SMALL, inner;
    switch (k) {
      case 'clear': inner = isDay ? SUN_BIG : MOON_BIG; break;
      case 'partly': inner = sky + g(CLOUD, '3 3'); break;
      case 'fog': inner = FOG; break;
      case 'drizzle': inner = g(CLOUD, '0 -6') + DRIZ; break;
      case 'rain': inner = g(CLOUD, '0 -6') + RAIN; break;
      case 'snow': inner = g(CLOUD, '0 -6') + SNOW; break;
      case 'showers': inner = sky + g(CLOUD, '3 -1') + g(RAIN, '3 -1'); break;
      case 'snowshowers': inner = sky + g(CLOUD, '3 -1') + g(SNOW, '3 -1'); break;
      case 'thunder': inner = g(CLOUD, '0 -6') + BOLT; break;
      default: inner = g(CLOUD, '0 -2');
    }
    return '<svg class="wi" viewBox="0 0 48 48" aria-hidden="true">' + inner + '</svg>';
  }
  function wxIcon(code, isDay) { return icon(wxMarkup(code, isDay)); }

  /* UI icons: a 24 grid, 1.75 stroke, round caps and joins, no fills */
  var SV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  var ICONS = {
    cal: SV + '<rect x="4" y="5.5" width="16" height="14.5" rx="3"/><path d="M4 10.5h16M8.5 3.5v4M15.5 3.5v4"/></svg>',
    feed: SV + '<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-7.5L7.5 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5z"/><path d="M8 10h8M8 13h5"/></svg>',
    news: SV + '<path d="M4 5.5h12.5v13H6a2 2 0 0 1-2-2zM16.5 9H20v7.5a2 2 0 0 1-3.5 1.3"/><path d="M7 9.5h6.5M7 13h6.5"/></svg>',
    card: SV + '<rect x="4.5" y="3.5" width="15" height="17" rx="3"/><path d="M8.5 9h7M8.5 13h7M8.5 17h4"/></svg>',
    announce: SV + '<path d="M4 10v4h4l6 4V6L8 10z"/><path d="M17.5 9a4.5 4.5 0 0 1 0 6"/></svg>',
    reply: SV + '<path d="M4 5h16v11H11l-5 4v-4H4z"/></svg>',
    timer: SV + '<circle cx="12" cy="13" r="8"/><path d="M12 8v5l3 2M9.5 2.5h5"/></svg>',
    x: SV + '<path d="M6 6l12 12M18 6L6 18"/></svg>',
    check: SV.replace('1.75', '2.25') + '<path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    chev: SV + '<path d="M9 5l7 7-7 7"/></svg>',
    view: SV + '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 9.5h16M9.5 9.5V20"/></svg>',
    handoff: SV + '<path d="M4 8h13M13.5 4.5L17 8l-3.5 3.5M20 16H7M10.5 12.5L7 16l3.5 3.5"/></svg>',
    note: SV + '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
    prev: SV + '<path d="M6.5 5.5v13"/><path d="M18.5 6.5v11L9.5 12z"/></svg>',
    next: SV + '<path d="M17.5 5.5v13"/><path d="M5.5 6.5v11L14.5 12z"/></svg>',
    play: SV + '<path d="M8 5.5v13l11-6.5z"/></svg>',
    pause: SV + '<path d="M8.5 5.5v13M15.5 5.5v13"/></svg>',
    camera: SV + '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7H8l1.2-2h5.6L16 7h2.5A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="13" r="3.5"/></svg>',
    bulb: SV + '<path d="M12 3.5a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2h5c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3.5z"/><path d="M9.5 19.2h5M10.5 21.5h3"/></svg>',
    update: SV + '<path d="M12 4.5v10M7.5 10.5l4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/></svg>'
  };
  var RAIL_ICONS = [
    SV + '<path d="M4 11l8-6.5 8 6.5"/><path d="M6 9.5V19a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9.5"/><path d="M10 20v-5h4v5"/></svg>',
    ICONS.cal,
    ICONS.card,
    ICONS.news,
    SV + '<path d="M7.5 19h9.5a4 4 0 0 0 .5-7.97A5.6 5.6 0 0 0 6.6 12.3 3.4 3.4 0 0 0 7.5 19z"/></svg>',
    ICONS.note
  ];
  var KINDS = {
    card: ['Card', ICONS.card],
    announce: ['Announcement', ICONS.announce],
    reply: ['Reply', ICONS.reply],
    timer: ['Timer', ICONS.timer],
    handoff: ['Handoff', ICONS.handoff],
    camera: ['Camera', ICONS.camera],
    update: ['Update', ICONS.update]
  };

  function emptyState(iconKey, title, sub) {
    var d = el('div', 'empty');
    d.appendChild(icon(ICONS[iconKey]));
    d.appendChild(el('b', null, title));
    d.appendChild(el('span', null, sub));
    return d;
  }

  /* ------------------------------------------------------------ toast */

  /* A toast shows for 4 seconds, 10 when it carries a button. `agent` tints it in that agent's color. `action` is
   * {label, cmd}: tapping the button sends cmd to the core as it is and dismisses the toast; the hub's own toasts
   * may pass {label, run} to do something locally instead. */
  function toast(text, level, agent, action) {
    var box = $('toasts'), lvl = level === 'error' ? 'error' : 'info';
    var act = action && typeof action === 'object' && str(action.label).trim() &&
      (typeof action.run === 'function' || (action.cmd && typeof action.cmd === 'object' && typeof action.cmd.cmd === 'string')) ? action : null;
    var t = el('div', 'toast ' + lvl + (act ? ' has-act' : ''));
    var ag = agent ? agentById(str(agent)) : null;
    if (ag && lvl !== 'error') { t.classList.add('agent'); setAgentVars(t, ag.color); }
    t.appendChild(el('span', 'toast-t', str(text)));
    t.setAttribute('role', lvl === 'error' ? 'alert' : 'status');
    var gone = false;
    function dismiss() {
      if (gone) return;
      gone = true;
      t.classList.add('out');
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 320);
    }
    if (act) {
      var b = el('button', 'toast-act', str(act.label).trim());
      b.type = 'button';
      b.addEventListener('click', function () {
        if (typeof act.run === 'function') act.run(); else send(act.cmd);
        dismiss();
      });
      t.appendChild(b);
    }
    box.appendChild(t);
    while (box.children.length > 3) box.removeChild(box.firstChild);
    setTimeout(dismiss, act ? 10000 : 4000);
  }

  /* ------------------------------------------------------------ theme */

  function sunWindow(now) {
    var w = S && S.weather;
    var sr = w ? num(w.sunrise, 0) : 0, ss = w ? num(w.sunset, 0) : 0, t0 = startOfDay(now);
    if (sr > 0 && ss > sr && startOfDay(sr) === t0 && startOfDay(ss) === t0) return [sr, ss];
    var d = new Date(now);
    d.setHours(7, 0, 0, 0);
    var a = d.getTime();
    d.setHours(18, 0, 0, 0);
    return [a, d.getTime()];
  }
  function pickTheme(now) {
    if (isNight(new Date(now))) return 'night';
    var pref = S && S.settings && S.settings.theme;
    if (pref === 'light' || pref === 'dark') return pref;
    var w = sunWindow(now);
    return now >= w[0] && now < w[1] ? 'light' : 'dark';
  }
  function applyTheme() {
    var t = pickTheme(nowMs());
    if (t === curTheme) return;
    curTheme = t;
    document.documentElement.setAttribute('data-theme', t);
    if (t === 'night' && page !== 0) goTo(0, true);
    if (t === 'night') checkSure();
  }
  /* ------------------------------------------------------------ home render */

  function renderBanner() {
    var m = (S && S.mic) || {}, msg = '';
    if (m.ok === false) msg = str(m.detail) || 'Microphone is not available. Voice is off.';
    else if (m.wake_ready === false) msg = str(m.detail) || 'Wake word is not ready yet. Tap an assistant to talk.';
    var b = $('banner');
    if (b.hidden !== !msg) b.hidden = !msg;
    if (document.documentElement.hasAttribute('data-banner') === !msg) { if (msg) document.documentElement.setAttribute('data-banner', '1'); else document.documentElement.removeAttribute('data-banner'); }
    setText($('bannerText'), msg);
  }

  function renderClock() {
    var now = new Date(nowMs()), p = clockParts(now);
    setText($('ckH'), p.h);
    setText($('ckM'), p.m);
    setText($('clockAp'), p.ap);
    setText($('date'), now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }));
  }

  function fcItem(label, code, isDay, top, low) {
    var d = el('div', 'fc');
    d.appendChild(el('div', 'fc-l', label));
    d.appendChild(wxIcon(code, isDay));
    d.appendChild(el('div', 'fc-t', top));
    if (low !== undefined) d.appendChild(el('div', 'fc-lo', low));
    return d;
  }

  function renderWeather() {
    var w = S && S.weather;
    if (!changed('wx', JSON.stringify(w || null))) return;
    var now = $('wxNow'), head = $('wxHead'), fore = $('fore');
    clear(now); clear(head); clear(fore);
    setText($('wxLoc'), w && w.location ? str(w.location) : '');
    if (!w || typeof w !== 'object') {
      var e = el('div', 'wx-empty');
      e.appendChild(el('b', null, 'Weather is on its way'));
      e.appendChild(el('span', null, 'Set your location in Settings'));
      now.appendChild(e);
      var e2 = el('div', 'wx-empty big');
      e2.appendChild(wxIcon(2, true));
      e2.appendChild(el('b', null, 'Weather is on its way'));
      e2.appendChild(el('span', null, 'Set your location in Settings to see the forecast.'));
      head.appendChild(e2);
      return;
    }
    var unit = w.unit === 'C' ? 'C' : 'F';
    var isDay = w.is_day !== false;
    var hi = Math.round(num(w.high, 0)) + '°', lo = Math.round(num(w.low, 0)) + '°';

    /* home */
    now.appendChild(wxIcon(w.code, isDay));
    var temp = el('div', 'wx-temp', Math.round(num(w.temp, 0)) + '°');
    temp.appendChild(el('small', null, unit));
    now.appendChild(temp);
    var meta = el('div', 'wx-meta');
    meta.appendChild(el('div', 'wx-sum', str(w.summary)));
    var hl1 = el('div', 'wx-hl');
    hl1.appendChild(document.createTextNode('H '));
    hl1.appendChild(el('b', null, hi));
    hl1.appendChild(document.createTextNode('  L '));
    hl1.appendChild(el('b', null, lo));
    meta.appendChild(hl1);
    now.appendChild(meta);

    /* weather page */
    head.appendChild(wxIcon(w.code, isDay));
    var t2 = el('div', 'wx-temp', Math.round(num(w.temp, 0)) + '°');
    t2.appendChild(el('small', null, unit));
    head.appendChild(t2);
    var m2 = el('div', 'wx-meta');
    m2.appendChild(el('div', 'wx-sum', str(w.summary)));
    var h2 = el('div', 'wx-hl');
    h2.appendChild(document.createTextNode('H '));
    h2.appendChild(el('b', null, hi));
    h2.appendChild(document.createTextNode('  L '));
    h2.appendChild(el('b', null, lo));
    m2.appendChild(h2);
    var sr = num(w.sunrise, 0), ss = num(w.sunset, 0);
    if (sr > 0 && ss > 0) m2.appendChild(el('div', 'wx-sun', 'Sunrise ' + fmtTime(sr) + '   Sunset ' + fmtTime(ss)));
    head.appendChild(m2);

    var hourly = arr(w.hourly).slice(0, 8);
    if (hourly.length) {
      var hc = el('div', 'fore-sec'), hg = el('div', 'hourly');
      hourly.forEach(function (h) {
        var hr = new Date(num(h.ts, 0)).getHours();
        hg.appendChild(fcItem(fmtHour(num(h.ts, 0)), h.code, hr >= 6 && hr < 19, Math.round(num(h.temp, 0)) + '°'));
      });
      hc.appendChild(el('div', 'fore-h', 'Next hours'));
      hc.appendChild(hg); fore.appendChild(hc);
    }
    var daily = arr(w.daily).slice(0, 5);
    if (daily.length) {
      var dc = el('div', 'fore-sec'), dg = el('div', 'daily'), nowD = nowMs();
      daily.forEach(function (d) {
        var ts = num(d.ts, 0);
        var label = dayDiff(ts, nowD) === 0 ? 'Today' : new Date(ts).toLocaleDateString('en-US', { weekday: 'short' });
        dg.appendChild(fcItem(label, d.code, true, Math.round(num(d.high, 0)) + '°', Math.round(num(d.low, 0)) + '°'));
      });
      dc.appendChild(el('div', 'fore-h', 'Next 5 days'));
      dc.appendChild(dg); fore.appendChild(dc);
    }
  }

  /* ------------------------------------------------------------ calendar */

  /* the agents' names for the empty-state sentences: current names from state, "Bob or Pepper" */
  function agentNames() {
    var list = arr(S && S.agents).filter(function (a) { return a && typeof a === 'object'; });
    if (!list.length) list = arr(S && S.settings && S.settings.agents).filter(function (a) { return a && typeof a === 'object'; });
    return list.map(function (a) { return str(a.name).trim() || slotName(str(a.id)); }).filter(Boolean);
  }
  /* what the calendar surfaces say when nothing is connected: "Asking Bob for the calendar" while an agent is
   * being asked, otherwise where the calendar comes from */
  function calSetupLine() {
    var waiting = arr(S && S.agents).filter(function (a) {
      return a && typeof a === 'object' && a.calendar && typeof a.calendar === 'object' && a.calendar.status === 'waiting';
    }).map(function (a) { return str(a.name).trim() || slotName(str(a.id)); });
    if (waiting.length) return 'Asking ' + waiting.join(' and ') + ' for the calendar';
    var names = agentNames();
    return 'Your calendar appears here once it is connected to ' + (names.length ? names.join(' or ') : 'your assistants') + ' in the Muse app.';
  }
  /* nothing to show and nothing to draw: no events, no calendars in the legend, no load error */
  function calendarsEmpty(evs) {
    var cal = (S && S.calendar) || {};
    var lg = arr(cal.calendars).filter(function (c) { return c && typeof c === 'object' && str(c.name); });
    return !evs.length && !lg.length && !str(cal.error);
  }

  /* every well-formed event, sorted by start; color is validated here, once */
  function normEvents() {
    var cal = (S && S.calendar) || {};
    return arr(cal.events).filter(function (e) { return e && typeof e === 'object'; }).map(function (e) {
      var s = num(e.start, 0), en = num(e.end, s);
      if (en < s) en = s;
      return { e: e, s: s, en: en, allDay: !!e.all_day, color: safeColor(e.color), title: str(e.title) || '(No title)', cal: str(e.calendar), loc: str(e.location) };
    }).sort(function (a, b) { return a.s - b.s || b.en - a.en; });
  }
  function endEff(x) { return Math.max(x.en, x.s + 1800000); }
  function evSig(x) { return [x.e.title, x.s, x.en, x.allDay ? 1 : 0, x.cal, x.loc, str(x.e.color)].join('~'); }
  /* first and last day (as offsets from d0) an all-day event covers; the end is exclusive */
  function allDaySpan(x, d0) {
    return [dayDiff(x.s, d0), dayDiff(Math.max(x.en, x.s + 1) - 1, d0)];
  }

  /* Home "Today" tile: what is left today; when nothing is, the next ones with their day */
  function todayRows(evs, now) {
    var d0 = startOfDay(now), d1 = addDays(d0, 1), today = [], later = [];
    evs.forEach(function (x) {
      if (x.allDay) {
        var sp = allDaySpan(x, d0);
        if (sp[1] < 0) return;
        if (sp[0] <= 0) today.push(x); else later.push(x);
      } else if (x.s < d1) {
        if (endEff(x) > now) today.push(x);
      } else later.push(x);
    });
    today.sort(function (a, b) { return (a.allDay ? 0 : 1) - (b.allDay ? 0 : 1) || a.s - b.s; });
    later.sort(function (a, b) { return startOfDay(a.s) - startOfDay(b.s) || (a.allDay ? 0 : 1) - (b.allDay ? 0 : 1) || a.s - b.s; });
    return today.length ? { rows: today, later: false, ahead: later } : { rows: later, later: true, ahead: [] };
  }

  /* the Today list shows as many rows as fit under the heading: when the mic banner, a second timer or a long card
   * takes room, the last rows step aside and the count in the heading grows. Rows are hidden, never rebuilt. */
  var todayInfo = { total: 0, shown: 0 };
  function fitToday(home, info) {
    home = home || $('evHome'); info = info || todayInfo;
    var list = home.querySelector('.e-list');
    if (!list) return;
    var kids = list.children, i, vis;
    for (i = 0; i < kids.length; i++) if (kids[i].hidden) kids[i].hidden = false;
    vis = kids.length;
    while (vis > 1 && list.scrollHeight > list.clientHeight + 1) { vis--; kids[vis].hidden = true; }
    if (vis > 0 && kids[vis - 1].classList.contains('e-next')) { vis--; kids[vis].hidden = true; }
    var visToday = Math.min(vis, info.shown), more = info.total - visToday;
    var m = home.querySelector('.sh-more');
    if (m) { m.hidden = more <= 0; setText(m, more > 0 ? more + ' more' : ''); }
  }

  /* one event as a Today row: its calendar's color bar, the title, the time (with the day when it is not today) and the calendar */
  function eventRow(x, withDay, now) {
    var row = el('div', 'e');
    setEventVars(row, x.color);
    row.appendChild(el('i', 'e-bar'));
    var main = el('div', 'e-main');
    main.appendChild(el('div', 'e-title', x.title));
    var when = x.allDay ? 'All day' : fmtTime(x.s);
    if (withDay) {
      var sd = shortDay(startOfDay(x.s), now);
      if (sd) when = sd + ' ' + when;
    }
    var sub = el('div', 'e-sub');
    sub.appendChild(el('b', null, when));
    if (x.cal) sub.appendChild(document.createTextNode('  \u00b7  ' + x.cal));
    main.appendChild(sub);
    row.appendChild(main);
    return row;
  }

  function renderToday(evs) {
    var cal = (S && S.calendar) || {}, now = nowMs(), setup = calendarsEmpty(evs) ? calSetupLine() : '';
    var t = todayRows(evs, now), shown = t.rows.slice(0, 4);
    /* a short day is followed by the next days, so the surface is never a void: up to three rows in all */
    var extra = !t.later && shown.length && shown.length === t.rows.length && shown.length < 3 ? t.ahead.slice(0, 3 - shown.length) : [];
    var sig = [t.later ? 1 : 0, t.rows.length, setup, str(cal.error), startOfDay(now)].concat(shown.map(evSig), ['+'], extra.map(evSig)).join('|');
    if (!changed('evHome', sig)) return;
    var home = $('evHome');
    clear(home);
    var h = el('div', 'sh');
    h.appendChild(el('span', 'sh-t', t.later && t.rows.length ? 'Coming up' : 'Today'));
    var mo = el('span', 'sh-more', t.rows.length > shown.length ? (t.rows.length - shown.length) + ' more' : '');
    mo.hidden = t.rows.length <= shown.length;
    h.appendChild(mo);
    todayInfo = { total: t.rows.length, shown: shown.length };
    home.appendChild(h);
    if (!shown.length) {
      var q = el('div', 'quiet');
      q.appendChild(el('b', null, setup ? 'No calendars yet' : (cal.error ? 'Calendar could not load' : 'Nothing coming up')));
      if (setup) q.appendChild(el('span', null, setup));
      home.appendChild(q);
      return;
    }
    var list = el('div', 'e-list' + (shown.length >= 4 ? ' dense' : ''));
    shown.forEach(function (x) { list.appendChild(eventRow(x, t.later, now)); });
    if (extra.length) {
      list.appendChild(el('div', 'e-next', 'Coming up'));
      extra.forEach(function (x) { list.appendChild(eventRow(x, true, now)); });
    }
    home.appendChild(list);
    fitToday();
  }

  /* ---- week grid */

  function wkDays() { return isPortrait() ? 3 : 7; }
  function effMode() { return calMode || (isPortrait() ? 'agenda' : 'week'); }

  function buildLegend(lg) {
    var box = $('calLegend');
    clear(box);
    lg.forEach(function (c) {
      var chip = el('span', 'lg');
      var dot = document.createElement('i');
      dot.style.setProperty('--cc', c.color);
      chip.appendChild(dot);
      chip.appendChild(el('span', null, c.name));
      box.appendChild(chip);
    });
  }

  /* the week grid's pieces: the Calendar page's, or those of a week widget (then off is 0: it always starts today) */
  function buildWeek(evs, today0, nd, off, p) {
    p = p || { wv: $('weekView'), head: $('wkHead'), ad: $('wkAllday'), body: $('wkBody'), sc: $('weekScroll'), stock: true };
    off = off === undefined ? wkOff : off;
    var wv = p.wv, head = p.head, ad = p.ad, body = p.body, sc = p.sc;
    var st = sc.scrollTop, i, days = [], ends = [];
    wv.style.setProperty('--nd', String(nd));
    clear(head); clear(ad); clear(body);
    for (i = 0; i < nd; i++) { days.push(addDays(today0, off + i)); ends.push(addDays(today0, off + i + 1)); }

    /* day headers */
    head.appendChild(el('div'));
    days.forEach(function (d) {
      var h = el('div', 'wk-dh' + (d === today0 ? ' today' : ''));
      h.appendChild(el('span', 'wk-dw', new Date(d).toLocaleDateString('en-US', { weekday: 'short' })));
      h.appendChild(el('span', 'wk-dn', String(new Date(d).getDate())));
      head.appendChild(h);
    });

    /* all-day row: chips laid on the day columns, several lanes when they overlap */
    var spans = [];
    evs.forEach(function (x) {
      if (!x.allDay) return;
      var sp = allDaySpan(x, days[0]);
      if (sp[1] < 0 || sp[0] > nd - 1) return;
      spans.push({ x: x, a: Math.max(0, sp[0]), b: Math.min(nd - 1, sp[1]) });
    });
    spans.sort(function (p, q) { return p.a - q.a || (q.b - q.a) - (p.b - p.a); });
    var laneEnd = [], hidden = 0;
    spans.forEach(function (p) {
      var lane = 0;
      while (lane < laneEnd.length && laneEnd[lane] >= p.a) lane++;
      laneEnd[lane] = p.b;
      if (lane > 2) { hidden++; return; }
      var c = el('div', 'ad', p.x.title);
      setEventVars(c, p.x.color);
      c.style.gridColumn = (p.a + 2) + ' / ' + (p.b + 3);
      c.style.gridRow = String(lane + 1);
      ad.appendChild(c);
    });
    ad.appendChild(el('div', 'wk-adl', 'All day' + (hidden ? ' +' + hidden : '')));

    /* hour axis and day columns */
    var axis = el('div', 'wk-axis');
    for (var h = 1; h < 24; h++) {
      var lb = el('div', 'wk-hl', hourLabel(h));
      lb.style.top = 'calc(var(--hr) * ' + h + ')';
      axis.appendChild(lb);
    }
    body.appendChild(axis);
    days.forEach(function (d, di) {
      var col = el('div', 'wk-col' + (d === today0 ? ' today' : ''));
      var span = ends[di] - d, segs = [];
      evs.forEach(function (x) {
        if (x.allDay) return;
        var ee = endEff(x);
        if (x.s >= ends[di] || ee <= d) return;
        var a = Math.max(x.s, d), b = Math.min(ee, ends[di]);
        if (b <= a) return;
        segs.push({ x: x, a: a, b: Math.min(Math.max(b, a + 1800000), ends[di]), col: 0, n: 1, ee: ee });
      });
      /* overlapping events share the column side by side */
      segs.sort(function (p, q) { return p.a - q.a || q.b - p.b; });
      var cluster = [], cols = [], cEnd = 0;
      function flush() { cluster.forEach(function (s) { s.n = cols.length; }); cluster = []; cols = []; cEnd = 0; }
      segs.forEach(function (s) {
        if (cluster.length && s.a >= cEnd) flush();
        var k = 0;
        while (k < cols.length && cols[k] > s.a) k++;
        cols[k] = s.b; s.col = k;
        cluster.push(s);
        cEnd = Math.max(cEnd, s.b);
      });
      flush();
      segs.forEach(function (s) {
        var b = el('div', 'evb' + ((s.b - s.a) <= 2400000 ? ' short' : '') + (s.n > 1 ? ' nar' : ''));
        b.style.top = ((s.a - d) / span * 100) + '%';
        b.style.height = ((s.b - s.a) / span * 100) + '%';
        b.style.left = (s.col / s.n * 100) + '%';
        b.style.width = (100 / s.n) + '%';
        b.setAttribute('data-end', String(s.ee));
        if (s.ee <= nowMs()) b.classList.add('ended');
        var inn = el('div', 'evb-in');
        setEventVars(inn, s.x.color);
        inn.appendChild(el('div', 'evb-t', s.x.title));
        inn.appendChild(el('div', 'evb-s', s.n > 1 ? fmtTimeShort(s.x.s) : fmtTime(s.x.s)));
        b.appendChild(inn);
        col.appendChild(b);
      });
      if (d === today0) {
        var nl = el('div', 'wk-now');
        col.appendChild(nl);
      }
      body.appendChild(col);
    });
    updateNow();

    if (!p.stock) { sc.scrollTop = st; return; }
    if (!wkInit || wkDay0 !== today0) {
      if (sc.clientHeight > 0) { sc.scrollTop = wkTarget(evs, today0); wkInit = true; wkDay0 = today0; }
    } else sc.scrollTop = st;
  }

  /* scroll so the current time (or, at night, the first event today) is near the top */
  function wkTarget(evs, today0, bodyEl) {
    var body = bodyEl || $('wkBody'), hr = body.scrollHeight / 24, d = new Date(nowMs());
    var mins = d.getHours() * 60 + d.getMinutes(), anchor = mins;
    if (mins < 360 || mins > 1320) {
      anchor = 480;
      for (var i = 0; i < evs.length; i++) {
        var x = evs[i];
        if (!x.allDay && startOfDay(x.s) === today0) { var s = new Date(x.s); anchor = s.getHours() * 60 + s.getMinutes(); break; }
      }
    }
    return Math.max(0, (Math.floor(anchor / 60 - 1.3) - 0.35) * hr);
  }
  function ensureWkScroll() {
    if (wkInit || effMode() !== 'week') return;
    var sc = $('weekScroll');
    if (sc.clientHeight <= 0 || !sigs.wk) return;
    sc.scrollTop = wkTarget(normEvents(), startOfDay(nowMs()));
    wkInit = true; wkDay0 = startOfDay(nowMs());
  }

  /* the now line and the muted look of events that have ended; cheap, runs each minute */
  function updateNow() {
    var nls = document.querySelectorAll('.wk-body .wk-now'), now = nowMs(), j;
    for (j = 0; j < nls.length; j++) {
      var d = new Date(now);
      nls[j].style.top = ((d.getHours() * 60 + d.getMinutes()) / 1440 * 100) + '%';
    }
    var bs = document.querySelectorAll('.wk-body .evb');
    for (var i = 0; i < bs.length; i++) {
      var ended = Number(bs[i].getAttribute('data-end')) <= now;
      if (bs[i].classList.contains('ended') !== ended) bs[i].classList.toggle('ended', ended);
    }
  }

  /* ---- agenda */

  function agendaList(evs, now) {
    var today0 = startOfDay(now);
    return evs.filter(function (x) {
      return x.allDay ? Math.max(x.en, x.s + 1) > today0 : endEff(x) >= now;
    }).map(function (x) {
      return { x: x, day: Math.max(startOfDay(x.s), today0) };
    }).sort(function (a, b) {
      if (a.day !== b.day) return a.day - b.day;
      if (a.x.allDay !== b.x.allDay) return a.x.allDay ? -1 : 1;
      return a.x.s - b.x.s;
    }).slice(0, 80);
  }

  function buildAgenda(list, cal, now) {
    var box = $('calList'), sc = $('calScroll'), st = sc.scrollTop;
    clear(box);
    if (!list.length) {
      if (cal.error) box.appendChild(emptyState('cal', 'Calendar could not load', str(cal.error)));
      else box.appendChild(emptyState('cal', 'Nothing coming up', 'The next few days are clear.'));
      return;
    }
    var lastDay = null;
    list.forEach(function (it) {
      var x = it.x;
      if (it.day !== lastDay) {
        var h = el('div', 'day-h');
        h.appendChild(el('span', 'dh-n', dayLabel(it.day, now)));
        h.appendChild(el('span', 'dh-d', new Date(it.day).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })));
        box.appendChild(h);
        lastDay = it.day;
      }
      var row = el('div', 'ev');
      setEventVars(row, x.color);
      row.appendChild(el('i', 'ev-dot'));
      var tcell = el('div', 'ev-time');
      if (x.allDay) { tcell.className = 'ev-time allday'; tcell.textContent = 'All day'; }
      else tcell.textContent = fmtTime(x.s);
      row.appendChild(tcell);
      var main = el('div', 'ev-main');
      main.appendChild(el('div', 'ev-title', x.title));
      var subText = [x.cal, x.loc].filter(Boolean).join('  ·  ');
      if (subText) main.appendChild(el('div', 'ev-sub', subText));
      row.appendChild(main);
      box.appendChild(row);
    });
    sc.scrollTop = st;
  }

  function updateCalMode() {
    var m = effMode(), body = $('calBody'), port = isPortrait();
    if (body.getAttribute('data-mode') !== m) body.setAttribute('data-mode', m);
    $('calWeek').setAttribute('aria-pressed', m === 'week' ? 'true' : 'false');
    $('calAgenda').setAttribute('aria-pressed', m === 'agenda' ? 'true' : 'false');
    var navOn = m === 'week' && port;
    if ($('calNav').hidden === navOn) $('calNav').hidden = !navOn;
    $('wkPrev').disabled = wkOff <= 0;
    $('wkNext').disabled = wkOff >= 7 - wkDays();
  }

  function setCalMode(m) {
    if (m !== 'week' && m !== 'agenda') return;
    calMode = m;
    updateCalMode();
    ensureWkScroll();
  }

  function renderCalendar() {
    var cal = (S && S.calendar) || {}, now = nowMs(), today0 = startOfDay(now), nd = wkDays();
    var evs = normEvents(), er = str(cal.error), setup = calendarsEmpty(evs) ? calSetupLine() : '';
    if (nd !== wkDaysShown) { wkDaysShown = nd; if (nd === 7) wkOff = 0; sigs.wk = null; }
    wkOff = Math.max(0, Math.min(7 - nd, wkOff));

    var lg = arr(cal.calendars).filter(function (c) { return c && typeof c === 'object' && str(c.name); })
      .map(function (c) { return { name: str(c.name), color: safeColor(c.color) }; });
    if (changed('calLegend', JSON.stringify(lg))) buildLegend(lg);

    var ce = $('calErr');
    if (changed('calErr', er)) { ce.hidden = !er; setText(ce, er ? 'Calendar could not refresh: ' + er : ''); }

    var body = $('calBody'), emptyV = setup ? '1' : '0';
    if (body.getAttribute('data-empty') !== emptyV) body.setAttribute('data-empty', emptyV);
    if (changed('calEmpty', setup)) {
      var em = $('calEmpty');
      clear(em);
      if (setup) em.appendChild(emptyState('cal', 'No calendars yet', setup));
    }

    var wsig = [today0, nd, wkOff, er].concat(evs.map(evSig)).join('|');
    if (changed('wk', wsig)) buildWeek(evs, today0, nd);

    var list = agendaList(evs, now);
    var asig = [today0, er].concat(list.map(function (it) { return evSig(it.x); })).join('|');
    if (changed('agenda', asig)) buildAgenda(list, cal, now);

    renderToday(evs);
    updateCalMode();
    ensureWkScroll();
  }

  /* ------------------------------------------------------------ feed and timers */

  function feedItems() {
    var now = nowMs();
    return arr(S && S.feed).filter(function (f) {
      return f && typeof f === 'object' && !(f.expires && num(f.expires, 0) < now);
    }).map(function (f, i) { return { f: f, i: i }; }).sort(function (a, b) {
      return num(b.f.ts, 0) - num(a.f.ts, 0) || a.i - b.i;
    }).map(function (x) { return x.f; }).slice(0, 30);
  }

  function feedSig(f) {
    return [f.id, f.agent, f.kind, f.title, f.text, f.ts, f.from, f.answered, JSON.stringify(f.buttons || null), JSON.stringify(f.checklist || null)].join('~');
  }

  function feedMeta(f, kind, now) {
    var meta = el('div', 'meta');
    meta.setAttribute('title', KINDS[kind][0]);
    if (kind === 'camera' || kind === 'update') meta.appendChild(icon(KINDS[kind][1], 'meta-ico'));
    var who;
    if (kind === 'handoff') {
      /* a card one agent left for the other: "From Bob" in the sender's color; the card itself sits in the receiver's color */
      var from = agentById(str(f.from));
      who = el('span', 'who ag-c', from ? 'From ' + str(from.name || from.id) : 'Handoff');
      if (from) setAgentVars(who, from.color);
    } else who = el('span', 'who', agentName(f.agent));
    meta.appendChild(who);
    meta.appendChild(el('span', 'sep', '·'));
    var when = el('span', 'when', rel(num(f.ts, now)));
    when.setAttribute('data-ts', String(num(f.ts, now)));
    meta.appendChild(when);
    return meta;
  }

  /* The tappable parts of a card: a checklist and up to three buttons that can be used once. A tap is drawn at once
   * (opt) and sent as an interact; the next state replaces the drawing with what the core says. */
  function cardActions(card, f) {
    var o = opt[str(f.id)] || {};
    var rows = arr(f.checklist).filter(function (c) { return c && typeof c === 'object' && str(c.id); }).slice(0, 12);
    if (rows.length) {
      var list = el('div', 'c-list');
      list.setAttribute('role', 'group');
      rows.forEach(function (c) {
        var on = o.checks && o.checks[str(c.id)] !== undefined ? o.checks[str(c.id)] : c.checked === true;
        var row = el('button', 'c-row' + (on ? ' on' : ''));
        row.type = 'button';
        row.setAttribute('role', 'checkbox');
        row.setAttribute('aria-checked', on ? 'true' : 'false');
        var box = el('span', 'c-box');
        box.appendChild(icon(ICONS.check));
        row.appendChild(box);
        row.appendChild(el('span', 'c-t', str(c.text)));
        row.addEventListener('click', function () {
          var cur = opt[str(f.id)] || (opt[str(f.id)] = {});
          cur.checks = cur.checks || {};
          cur.checks[str(c.id)] = !on;
          send({ cmd: 'interact', target: 'card', id: str(f.id), kind: 'check', item: str(c.id), checked: !on });
          renderFeed(); renderDesign();
        });
        list.appendChild(row);
      });
      card.appendChild(list);
    }
    var btns = arr(f.buttons).filter(function (b) { return b && typeof b === 'object' && str(b.id) && str(b.label); }).slice(0, 3);
    if (btns.length) {
      var answered = o.answered || str(f.answered);
      var bar = el('div', 'c-btns');
      btns.forEach(function (b) {
        var chosen = answered && str(b.id) === answered;
        var bt = el('button', 'btn sm' + (chosen ? ' chosen' : ''));
        bt.type = 'button';
        if (chosen) bt.appendChild(icon(ICONS.check));
        bt.appendChild(document.createTextNode(str(b.label)));
        if (answered) {
          bt.disabled = true;
          bt.setAttribute('aria-pressed', chosen ? 'true' : 'false');
        } else {
          bt.addEventListener('click', function () {
            if (opt[str(f.id)] && opt[str(f.id)].answered) return;
            (opt[str(f.id)] = opt[str(f.id)] || {}).answered = str(b.id);
            send({ cmd: 'interact', target: 'card', id: str(f.id), kind: 'button', button: str(b.id) });
            renderFeed(); renderDesign();
          });
        }
        bar.appendChild(bt);
      });
      card.appendChild(bar);
    }
  }

  /* one card as the Cards page draws it: who and when, title, text, its buttons and checklist, and a way to dismiss it */
  function cardNode(f, now) {
    var kind = KINDS[f.kind] ? f.kind : 'card';
    var card = el('article', 'card kind-' + kind);
    var ag = agentById(f.agent);
    setAgentVars(card, ag ? ag.color : FALLBACK);
    card.appendChild(feedMeta(f, kind, now));
    if (str(f.title)) card.appendChild(el('h3', null, str(f.title)));
    if (str(f.text)) card.appendChild(el('p', null, str(f.text)));
    if (kind === 'card') cardActions(card, f);
    var x = el('button', 'x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Dismiss');
    x.setAttribute('data-id', str(f.id));
    x.appendChild(icon(ICONS.x));
    card.appendChild(x);
    return card;
  }

  function renderFeed() {
    var items = feedItems(), now = nowMs();
    var sig = agentsSig() + '#' + JSON.stringify(opt) + '#' + items.map(feedSig).join('|');
    if (!changed('feed', sig)) return;

    /* home: only the newest card, plus a "+N more" hint */
    var home = $('feedHome');
    clear(home);
    home.hidden = !items.length;
    $('hm').setAttribute('data-cards', items.length ? '1' : '0');
    if (items.length) {
      var f0 = items[0], k0 = KINDS[f0.kind] ? f0.kind : 'card';
      setAgentVars(home, (agentById(f0.agent) || {}).color);
      home.appendChild(el('i', 'e-bar'));
      var hm = el('div', 'e-main');
      var meta = feedMeta(f0, k0, now);
      if (items.length > 1) meta.appendChild(el('span', 'more', (items.length - 1) + ' more'));
      hm.appendChild(meta);
      hm.appendChild(el('h3', null, str(f0.title) || str(f0.text)));
      home.appendChild(hm);
    }

    /* cards page */
    var box = $('feedList'), sc = $('cardsScroll'), st = sc.scrollTop;
    clear(box);
    items.forEach(function (f) { box.appendChild(cardNode(f, now)); });
    sc.scrollTop = st;
    updateCardsEmpty();
  }

  function updateCardsEmpty() {
    var fl = $('feedList'), tl = $('timersList');
    var hasF = !!fl.querySelector('.card'), hasT = !!tl.querySelector('.timer');
    var e = fl.querySelector('.empty');
    if (!hasF && !hasT) {
      if (!e) fl.appendChild(emptyState('feed', 'Nothing here yet', 'Cards, reminders and replies from your assistants will show up here.'));
    } else if (e) fl.removeChild(e);
    var n = fl.querySelectorAll('.card').length, t = tl.querySelectorAll('.timer').length;
    var bits = [];
    if (t) bits.push(t + (t === 1 ? ' timer' : ' timers'));
    if (n) bits.push(n + (n === 1 ? ' card' : ' cards'));
    setText($('cardsSub'), bits.join(', '));
  }

  function timerRow(t, big) {
    var row = el('div', 'timer' + (big ? ' big' : ''));
    var ag = agentById(t.agent);
    setAgentVars(row, ag ? ag.color : FALLBACK);
    row.setAttribute('data-ends', String(num(t.ends, 0)));
    row.appendChild(document.createElement('i'));
    var l = el('div', 'timer-l', str(t.label) || 'Timer');
    if (big && t.agent) l.appendChild(el('small', null, agentName(t.agent)));
    row.appendChild(l);
    row.appendChild(el('div', 't-time', fmtCountdown(num(t.ends, 0) - nowMs())));
    var x = el('button', 'x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Cancel timer ' + (str(t.label) || ''));
    x.setAttribute('data-id', str(t.id));
    x.appendChild(icon(ICONS.x));
    row.appendChild(x);
    return row;
  }

  function renderTimers() {
    var list = arr(S && S.timers).filter(function (t) { return t && typeof t === 'object'; });
    var root = document.documentElement, perHome = isPortrait() || root.hasAttribute('data-banner') || root.hasAttribute('data-pbar') ? 1 : 2;   // one row when the column is short: portrait, or the mic banner or the player bar is up
    var sig = agentsSig() + '#' + perHome + '#' + list.map(function (t) { return [t.id, t.label, t.ends, t.agent].join('~'); }).join('|');
    if (!changed('timers', sig)) return;
    var box = $('timers'), full = $('timersList');
    clear(box); clear(full);
    box.hidden = !list.length;
    $('hm').setAttribute('data-timers', String(Math.min(list.length, perHome)));
    /* Home shows the soonest timers (two, one in portrait); the rest wait on the Cards page */
    var soon = list.slice().sort(function (a, b) { return num(a.ends, 0) - num(b.ends, 0); });
    if (soon.length) {
      soon.slice(0, perHome).forEach(function (t) { box.appendChild(timerRow(t, false)); });
    }
    var more = soon.length - perHome;
    $('timersMore').hidden = more <= 0;
    $('hm').setAttribute('data-more', more > 0 ? '1' : '0');
    setText($('timersMore'), more > 0 ? more + (more === 1 ? ' more timer' : ' more timers') : '');
    soon.forEach(function (t) { full.appendChild(timerRow(t, true)); });
    tickTimers();
    updateCardsEmpty();
  }

  function tickTimers() {
    var rows = document.querySelectorAll('.timer, .tchip'), now = nowMs();
    for (var i = 0; i < rows.length; i++) {
      var ends = Number(rows[i].getAttribute('data-ends')), left = ends - now;
      var tt = rows[i].querySelector('.t-time');
      if (!tt) continue;
      setText(tt, left <= 0 ? '0:00' : fmtCountdown(left));
      var done = left <= 0;
      if (rows[i].classList.contains('done') !== done) rows[i].classList.toggle('done', done);
    }
  }

  /* A timer that has ended rings until somebody stops it: a bar over everything, with the one button that matters. */
  function renderRing() {
    var list = timersSorted().filter(function (t) { return num(t.rang, 0) > 0; }), on = list.length > 0, root = document.documentElement;
    if (root.hasAttribute('data-ring') !== on) { if (on) root.setAttribute('data-ring', ''); else root.removeAttribute('data-ring'); }
    $('ring').hidden = !on;
    if (!on) { sigs.ring = null; return; }
    if (!changed('ring', list.map(function (t) { return [t.id, t.label, t.ends].join('~'); }).join('|'))) return;
    var names = list.map(function (t) { return str(t.label).trim() || 'Timer'; });
    setText($('ringT'), names.length > 1 ? names.length + ' timers are done' : names[0] + (/timer$/i.test(names[0]) ? ' is done' : ' timer is done'));
    $('ringS').setAttribute('data-ends', String(num(list[0].ends, 0)));
    $('ringS').setAttribute('data-names', names.length > 1 ? names.join(', ') : '');
    $('ringStop').disabled = false;
    tickRing();
  }
  function tickRing() {
    if ($('ring').hidden) return;
    var s = $('ringS'), names = s.getAttribute('data-names');
    var ago = Math.floor(Math.max(0, nowMs() - Number(s.getAttribute('data-ends'))) / 1000) * 1000;
    setText(s, names || 'Ended ' + fmtCountdown(ago) + ' ago');
  }

  var STATUS_LABEL = { unpaired: 'Set up', pairing: 'Pairing', connecting: 'Connecting', online: 'Online', offline: 'Offline', error: 'Needs attention' };
  function titleCase(s) { return s.replace(/\b([a-z])/g, function (m) { return m.toUpperCase(); }); }
  /* the core names its two slots a1 and a2; those ids are never shown: a nameless slot reads as its default name */
  var SLOT_NAMES = { a1: 'Assistant', a2: 'Second assistant' };
  function slotName(id) { return SLOT_NAMES[id] || titleCase(id); }

  /* the two agents at the top of the rail: an avatar (initial, ring in the agent's color, status dot) and the name.
   * Online agents can be tapped to talk. */
  function renderStrip() {
    if (!changed('strip', agentsSig())) return;
    var box = $('strip');
    clear(box);
    var list = arr(S && S.agents).filter(function (a) { return a && typeof a === 'object'; });
    list.forEach(function (a) {
      var status = STATUS_LABEL[a.status] ? a.status : 'offline';
      var b = el('button', 'ag st-' + status);
      b.type = 'button';
      setAgentVars(b, a.color);
      b.setAttribute('data-agent', str(a.id));
      b.setAttribute('data-status', status);
      var av = el('span', 'av');
      av.appendChild(el('span', 'av-i', Array.from(str(a.name).trim() || str(a.id) || '?')[0].toUpperCase()));
      av.appendChild(el('span', 'd'));
      b.appendChild(av);
      b.appendChild(el('span', 'ag-n', str(a.name)));
      if (status === 'unpaired' || status === 'pairing') b.appendChild(el('span', 'ag-note', STATUS_LABEL[status]));
      b.setAttribute('aria-label', str(a.name) + ', ' + STATUS_LABEL[status]);
      box.appendChild(b);
    });
  }

  /* the wake phrase hint tile: the real phrases from state */
  function renderHint() {
    if (!changed('hint', agentsSig())) return;
    var box = $('hint');
    clear(box);
    var list = arr(S && S.agents).filter(function (a) { return a && typeof a === 'object'; });
    var anyOn = list.some(function (a) { return a.status === 'online' || a.status === 'connecting'; });
    box.classList.toggle('off', !anyOn);
    var t = box;
    if (!list.length) {
      t.textContent = 'Tap an assistant to talk';
    } else {
      t.appendChild(document.createTextNode('Say '));
      list.forEach(function (a, i) {
        var w = arr(a.wake).map(str).filter(function (s) { return s.trim(); })[0];
        var phrase = w ? titleCase(w.trim()) : 'Hey ' + (str(a.name) || slotName(str(a.id)));
        if (i > 0) t.appendChild(document.createTextNode(i === list.length - 1 ? ' or ' : ', '));
        t.appendChild(el('b', null, '\u201c' + phrase + '\u201d'));
      });
    }
  }

  /* ------------------------------------------------------------ news */

  function itemKey(n) { return str(n.title) + '|' + str(n.source) + '|' + num(n.ts, 0) + '|' + catOf(n); }

  /* newest first by ts (undated items last), stable for equal ts */
  function newsSorted() {
    return arr(S && S.news && S.news.items).filter(function (n) { return n && typeof n === 'object' && str(n.title); })
      .map(function (n, i) { return { n: n, i: i, t: num(n.ts, 0) }; })
      .sort(function (a, b) { return (b.t > 0 ? b.t : -1) - (a.t > 0 ? a.t : -1) || a.i - b.i; })
      .map(function (x) { return x.n; }).slice(0, 60);
  }

  function buildChips(present) {
    var box = $('newsChips');
    clear(box);
    if (present.length < 1) return;
    ['All'].concat(present).forEach(function (c) {
      var b = el('button', 'chip', c);
      b.type = 'button';
      b.setAttribute('data-cat', c);
      b.setAttribute('aria-pressed', c === newsCat ? 'true' : 'false');
      box.appendChild(b);
    });
  }

  /* one headline row: source, age and category, the title, and a tap that opens the article when it has a link */
  function newsRow(it, lead) {
    var link = linkOf(it);
    var row = el(link ? 'button' : 'div', 'nw' + (lead ? ' lead' : '') + (link ? ' link' : ''));
    if (link) {
      row.type = 'button';
      row.addEventListener('click', function (e) { if (wasTap(e)) openArticle(link); });
    }
    var meta = el('span', 'nw-meta');
    meta.appendChild(el('span', 'nw-src', str(it.source) || 'News'));
    var ts = num(it.ts, 0), age = el('span', 'nw-age nage', newsAge(ts));
    age.setAttribute('data-ts', String(ts));
    meta.appendChild(age);
    meta.appendChild(el('span', 'nw-cat', catOf(it)));
    row.appendChild(meta);
    var h = el('span', 'nw-h', str(it.title));
    h.setAttribute('role', 'heading');
    h.setAttribute('aria-level', '3');
    row.appendChild(h);
    if (link) row.appendChild(el('span', 'nw-chev')).appendChild(icon(ICONS.chev));
    return row;
  }

  function renderNews(items) {
    var n = (S && S.news) || {}, feeds = arr(S && S.settings && S.settings.news_feeds);
    var present = CATS.filter(function (c) { return items.some(function (it) { return catOf(it) === c; }); });
    if (newsCat !== 'All' && present.indexOf(newsCat) < 0) newsCat = 'All';
    var sig = items.map(function (it) { return itemKey(it) + '|' + linkOf(it); }).join('\n') + '#' + num(n.updated, 0) + '#' + str(n.error) + '#' + feeds.length + '#' + newsCat;
    if (!changed('news', sig)) return;
    var upd = $('newsUpdated'), upTs = num(n.updated, 0);
    upd.setAttribute('data-ts', String(upTs));
    setText(upd, updText(upTs));
    var er = $('newsErr');
    er.hidden = !str(n.error);
    setText(er, str(n.error) ? 'News could not refresh: ' + str(n.error) : '');
    buildChips(present);

    var box = $('newsList'), sc = $('newsScroll'), st = sc.scrollTop;
    clear(box);
    var shown = newsCat === 'All' ? items : items.filter(function (it) { return catOf(it) === newsCat; });
    if (!shown.length) {
      box.appendChild(emptyState('news', feeds.length ? 'No headlines yet' : 'No news feeds yet',
        feeds.length ? 'Headlines will appear here once your feeds load.' : 'Add a news feed in Settings to see headlines here.'));
      return;
    }
    shown.forEach(function (it, i) { box.appendChild(newsRow(it, i === 0)); });
    sc.scrollTop = st;
  }

  /* Home headline: rotates through the 5 newest only. State pushes with the same newest 5
   * change nothing. A new newest headline is shown at the next rotation. */
  function showHeadline(n) {
    var t = $('headline');
    if (!n) {
      var feeds = arr(S && S.settings && S.settings.news_feeds);
      setText($('tSrc'), 'News');
      setText($('tAge'), '');
      $('tAge').setAttribute('data-ts', '0');
      setText($('tTitle'), feeds.length ? 'Headlines will appear here once your feeds load.' : 'Add a news feed in Settings to see headlines here.');
      t.classList.add('muted');
      hl.shown = '';
      return;
    }
    t.classList.remove('muted');
    var ts = num(n.ts, 0);
    setText($('tSrc'), str(n.source) || 'News');
    $('tAge').setAttribute('data-ts', String(ts));
    setText($('tAge'), newsAge(ts));
    setText($('tTitle'), str(n.title));
    hl.shown = itemKey(n);
  }

  /* the item the Home headline is showing right now */
  function shownHeadline() {
    for (var i = 0; i < hl.items.length; i++) if (itemKey(hl.items[i]) === hl.shown) return hl.items[i];
    return null;
  }

  function renderHeadline(sorted) {
    var items = sorted.slice(0, 5);
    var key = items.map(itemKey).join('\n');
    if (key === hl.key) return;
    var prevNewest = hl.items.length ? itemKey(hl.items[0]) : null;
    hl.key = key;
    hl.items = items;
    if (!items.length) { showHeadline(null); hl.idx = 0; hl.jump = false; return; }
    var at = -1;
    for (var i = 0; i < items.length; i++) if (itemKey(items[i]) === hl.shown) at = i;
    if (at < 0) { hl.idx = 0; hl.jump = false; showHeadline(items[0]); return; }   // shown one fell out of the newest 5
    hl.idx = at;
    if (itemKey(items[0]) !== prevNewest && at !== 0) hl.jump = true;               // new newest: go there next
  }

  function rotateMs() { return num(window.__rotateMs, 12000); }

  function rotateHeadline() {
    if (curTheme === 'night' || !hl.items.length) return;
    if (hl.items.length < 2 && !hl.jump) return;
    var next = hl.jump ? 0 : (hl.idx + 1) % hl.items.length;
    hl.jump = false;
    var t = $('headline'), visible = page === 0;
    function apply() {
      hl.idx = next;
      if (hl.items[next]) showHeadline(hl.items[next]);
      t.classList.remove('fade');
    }
    if (visible) { t.classList.add('fade'); setTimeout(apply, 300); } else apply();
  }

  /* ------------------------------------------------------------ agent views, Home tiles, prompt */

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function viewsList() {
    return arr(S && S.views).filter(function (v) { return isObj(v) && str(v.agent) && str(v.id); });
  }
  function viewFor(agent) {
    var l = viewsList();
    for (var i = 0; i < l.length; i++) if (str(l[i].agent) === agent) return l[i];
    return null;
  }
  function agentColorOf(id) { var a = agentById(id); return safeColor(a ? a.color : FALLBACK); }
  function fmtMin(m) { return String(Math.round(m * 10) / 10); }

  var BLOCKS = ['heading', 'text', 'steps', 'checklist', 'table', 'figures', 'progress', 'buttons', 'countdown'];
  /* a block is drawn when its type is known and it has something to show; anything else is skipped */
  function usable(b) {
    if (!isObj(b) || BLOCKS.indexOf(b.type) < 0) return false;
    switch (b.type) {
      case 'heading': case 'text': return !!str(b.text);
      case 'steps': case 'figures': case 'buttons': return arr(b.items).some(isObj);
      case 'checklist': return arr(b.items).some(function (i) { return isObj(i) && str(i.id); });
      case 'table': return arr(b.columns).length > 0 || arr(b.rows).length > 0;
      case 'countdown': return isFinite(Number(b.ends));
      default: return true;
    }
  }

  function clampStep(b) {
    var n = arr(b.items).filter(isObj).length, c = Math.round(num(b.current, 0));
    return Math.max(0, Math.min(n - 1, c));
  }

  /* One block, drawn from `b`, a private copy the taps may change at once; the node's _sig is what it was drawn from,
   * so a state that says the same changes nothing and one that says something else replaces it. */
  function buildBlock(b, vid) {
    var root, i;
    function mark() { root._sig = JSON.stringify(b); }
    function tell(extra) {
      var m = { cmd: 'interact', target: 'view', id: vid, block: str(b.id) };
      Object.keys(extra).forEach(function (k) { m[k] = extra[k]; });
      send(m);
    }
    if (b.type === 'heading') {
      root = el('h3', 'vb vb-heading', str(b.text));
    } else if (b.type === 'text') {
      root = el('p', 'vb vb-text', str(b.text));
    } else if (b.type === 'steps') {
      root = el('div', 'vb vb-steps');
      var items = arr(b.items).filter(isObj);
      var meta = el('div', 'st-n'), txt = el('div', 'st-t'), ctl = el('div', 'st-ctl');
      var back = el('button', 'btn st-b', 'Back'), next = el('button', 'btn primary st-b', 'Next'), tm = el('button', 'btn st-tm');
      back.type = next.type = tm.type = 'button';
      ctl.appendChild(back); ctl.appendChild(next); ctl.appendChild(tm);
      root.appendChild(meta); root.appendChild(txt); root.appendChild(ctl);
      var timerSent = false;
      var paint = function () {
        var cur = clampStep(b), it = items[cur], mins = num(it.timer_minutes, 0);
        setText(meta, 'Step ' + (cur + 1) + ' of ' + items.length);
        setText(txt, str(it.text));
        back.disabled = cur <= 0;
        next.disabled = cur >= items.length - 1;
        tm.hidden = !(mins > 0);
        tm.disabled = timerSent;
        setText(tm, timerSent ? 'Timer started' : 'Start ' + fmtMin(mins) + ' min timer');
      };
      var go = function (d) {
        var cur = clampStep(b), n = Math.max(0, Math.min(items.length - 1, cur + d));
        if (n === cur) return;
        b.current = n;
        timerSent = false;
        paint(); mark();
        tell({ kind: 'step', current: n });
      };
      back.addEventListener('click', function () { go(-1); });
      next.addEventListener('click', function () { go(1); });
      tm.addEventListener('click', function () {
        if (timerSent) return;
        timerSent = true; paint();
        tell({ kind: 'step_timer', item: clampStep(b) });
        setTimeout(function () { timerSent = false; paint(); }, 3000);
      });
      paint();
    } else if (b.type === 'checklist') {
      root = el('div', 'vb vb-checklist');
      root.setAttribute('role', 'group');
      arr(b.items).filter(function (it) { return isObj(it) && str(it.id); }).forEach(function (it) {
        var row = el('button', 'c-row');
        row.type = 'button';
        row.setAttribute('role', 'checkbox');
        var box = el('span', 'c-box');
        box.appendChild(icon(ICONS.check));
        row.appendChild(box);
        row.appendChild(el('span', 'c-t', str(it.text)));
        var paint = function () {
          row.classList.toggle('on', it.checked === true);
          row.setAttribute('aria-checked', it.checked === true ? 'true' : 'false');
        };
        row.addEventListener('click', function () {
          it.checked = !(it.checked === true);
          paint(); mark();
          tell({ kind: 'check', item: str(it.id), checked: it.checked });
        });
        paint();
        root.appendChild(row);
      });
    } else if (b.type === 'table') {
      root = el('div', 'vb vb-table');
      var tbl = document.createElement('table'), cols = arr(b.columns), rows = arr(b.rows).filter(Array.isArray);
      if (cols.length) {
        var hr = document.createElement('tr');
        cols.forEach(function (c) { var th = el('th', null, str(c)); th.scope = 'col'; hr.appendChild(th); });
        var th0 = document.createElement('thead');
        th0.appendChild(hr);
        tbl.appendChild(th0);
      }
      var tb = document.createElement('tbody');
      rows.forEach(function (r) {
        var tr = document.createElement('tr');
        r.forEach(function (c) { tr.appendChild(el('td', null, str(c))); });
        tb.appendChild(tr);
      });
      tbl.appendChild(tb);
      root.appendChild(tbl);
    } else if (b.type === 'figures') {
      root = el('div', 'vb vb-figures');
      arr(b.items).filter(isObj).slice(0, 6).forEach(function (it) {
        var f = el('div', 'fg');
        if (str(it.label)) f.appendChild(el('div', 'fg-l', str(it.label)));
        f.appendChild(el('div', 'fg-v', str(it.value)));
        if (str(it.detail)) f.appendChild(el('div', 'fg-d', str(it.detail)));
        root.appendChild(f);
      });
    } else if (b.type === 'progress') {
      root = el('div', 'vb vb-progress');
      var ph = el('div', 'pr-h');
      ph.appendChild(el('span', 'pr-l', str(b.label)));
      if (str(b.detail)) ph.appendChild(el('span', 'pr-d', str(b.detail)));
      root.appendChild(ph);
      var v = Math.max(0, Math.min(1, num(b.value, 0)));
      var bar = el('div', 'pr-bar'), fill = el('i');
      fill.style.width = (v * 100) + '%';
      bar.appendChild(fill);
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(Math.round(v * 100)));
      if (str(b.label)) bar.setAttribute('aria-label', str(b.label));
      root.appendChild(bar);
    } else if (b.type === 'buttons') {
      root = el('div', 'vb vb-buttons');
      arr(b.items).filter(function (it) { return isObj(it) && str(it.id) && str(it.label); }).slice(0, 4).forEach(function (it) {
        var bt = el('button', 'btn vb-btn', str(it.label));
        bt.type = 'button';
        bt.addEventListener('click', function () {
          bt.classList.add('sent');
          setTimeout(function () { bt.classList.remove('sent'); }, 1400);
          tell({ kind: 'button', button: str(it.id) });
        });
        root.appendChild(bt);
      });
    } else {
      root = el('div', 'vb vb-countdown');
      if (str(b.label)) root.appendChild(el('div', 'cd-l', str(b.label)));
      var cd = el('div', 'cd-t v-cd');
      cd.setAttribute('data-ends', String(Number(b.ends)));
      root.appendChild(cd);
    }
    root.setAttribute('data-bid', str(b.id));
    mark();
    return root;
  }

  /* live countdowns on the view page, "Done" once they pass */
  function tickCountdowns() {
    var cs = document.querySelectorAll('.v-cd'), now = nowMs();
    for (var i = 0; i < cs.length; i++) {
      var left = Number(cs[i].getAttribute('data-ends')) - now, done = left <= 0;
      setText(cs[i], done ? 'Done' : fmtCountdown(left));
      if (cs[i].classList.contains('done') !== done) cs[i].classList.toggle('done', done);
    }
  }

  /* bring the blocks on the page in line with the view: a block whose content is what it was drawn from stays as it is */
  function syncBlocks(v) {
    var box = $('vBlocks'), shown = arr(v.blocks).filter(usable), i;
    for (i = 0; i < shown.length; i++) {
      var sig = JSON.stringify(shown[i]), node = box.children[i];
      if (node && node.getAttribute('data-bid') === str(shown[i].id) && node._sig === sig) continue;
      var fresh = buildBlock(JSON.parse(sig), str(v.id));
      if (node) box.replaceChild(fresh, node); else box.appendChild(fresh);
    }
    while (box.children.length > shown.length) box.removeChild(box.lastChild);
    tickCountdowns();
  }

  function renderViewPage() {
    var v = viewFor(viewAgent);
    if (!v) return;
    var ag = agentById(str(v.agent));
    var head = [v.agent, v.id, v.title, ag ? ag.name : '', ag ? ag.color : ''].join('~');
    if (changed('vHead', head)) {
      setAgentVars($('pgView'), ag ? ag.color : FALLBACK);
      setText($('vTitle'), str(v.title));
      setText($('vFrom'), 'from ' + (ag ? str(ag.name || ag.id) : str(v.agent)));
    }
    var key = str(v.agent) + '/' + str(v.id);
    if (key !== vwKey) { vwKey = key; clear($('vBlocks')); $('vScroll').scrollTop = 0; }
    syncBlocks(v);
  }

  /* the rail's entries for open views, after the six pages; they exist only while their view does */
  function buildRailViews(list) {
    var box = $('railNav'), old = box.querySelectorAll('.rv'), i;
    for (i = 0; i < old.length; i++) box.removeChild(old[i]);
    list.forEach(function (v) {
      var ag = agentById(str(v.agent)), title = str(v.title) || 'View';
      var b = el('button', 'ri rv');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('data-view', str(v.agent));
      setAgentVars(b, ag ? ag.color : FALLBACK);
      b.setAttribute('aria-label', title + ', from ' + (ag ? str(ag.name || ag.id) : str(v.agent)));
      b.appendChild(icon(ICONS.view));
      b.appendChild(el('span', 'ri-l', title));
      box.appendChild(b);
    });
  }

  /* Home: the standing tiles, then a way back into each open view. Nothing at all when there are neither. */
  function tilesList() {
    var order = arr(S && S.agents).map(function (a) { return a && a.id; });
    return arr(S && S.tiles).filter(function (t) { return isObj(t) && str(t.agent) && (str(t.title) || str(t.value)); })
      .map(function (t, i) { return { t: t, i: i, o: order.indexOf(t.agent) }; })
      .sort(function (a, b) { return (a.o < 0 ? 99 : a.o) - (b.o < 0 ? 99 : b.o) || num(a.t.slot, 0) - num(b.t.slot, 0) || a.i - b.i; })
      .map(function (x) { return x.t; }).slice(0, 4);
  }

  /* one standing tile: the agent's color bar, title, value, detail, and the mark that removes it */
  function tileNode(t) {
    var d = el('div', 'gl tile' + (str(t.detail) ? ' has-d' : ''));
    setAgentVars(d, agentColorOf(str(t.agent)));
    d.appendChild(el('i', 'e-bar'));
    var m = el('div', 'gl-main');
    m.appendChild(el('div', 'gl-t', str(t.title)));
    m.appendChild(el('div', 'gl-v', str(t.value)));
    if (str(t.detail)) m.appendChild(el('div', 'gl-d', str(t.detail)));
    d.appendChild(m);
    /* removing a tile takes two taps: the first turns the mark into a labeled button, which goes back after 4 seconds */
    var x = el('button', 'gl-x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Remove ' + (str(t.title) || 'tile'));
    x.appendChild(icon(ICONS.x));
    var timer = 0;
    x.addEventListener('click', function () {
      if (x.classList.contains('armed')) {
        clearTimeout(timer);
        send({ cmd: 'clear_tile', agent: str(t.agent), slot: t.slot });
        x.classList.remove('armed');
        clear(x); x.appendChild(icon(ICONS.x));
        return;
      }
      x.classList.add('armed');
      clear(x); x.textContent = 'Remove';
      timer = setTimeout(function () { x.classList.remove('armed'); clear(x); x.appendChild(icon(ICONS.x)); }, 4000);
    });
    d.appendChild(x);
    return d;
  }

  function buildGlance(tiles, views) {
    var box = $('glance');
    clear(box);
    var tbox = el('div', 'gl-tiles'), vbox = el('div', 'gl-views');
    tbox.setAttribute('data-n', String(tiles.length));
    if (tiles.length) box.appendChild(tbox);
    if (views.length) box.appendChild(vbox);
    tiles.forEach(function (t) { tbox.appendChild(tileNode(t)); });
    views.forEach(function (v) {
      var ag = agentById(str(v.agent));
      var b = el('button', 'gl view');
      b.type = 'button';
      b.setAttribute('data-view', str(v.agent));
      setAgentVars(b, ag ? ag.color : FALLBACK);
      b.appendChild(el('i', 'e-bar'));
      var m = el('div', 'gl-main');
      m.appendChild(el('div', 'gl-t gl-from ag-c', 'From ' + (ag ? str(ag.name || ag.id) : str(v.agent))));
      m.appendChild(el('div', 'gl-v gl-vt', str(v.title) || 'View'));
      m.appendChild(el('div', 'gl-d', 'Open'));
      b.appendChild(m);
      b.appendChild(icon(ICONS.chev, 'gl-chev'));
      b.setAttribute('aria-label', (str(v.title) || 'View') + ', from ' + (ag ? str(ag.name || ag.id) : str(v.agent)));
      vbox.appendChild(b);
    });
  }

  function renderViews() {
    var views = viewsList(), tiles = tilesList();
    var vsig = agentsSig() + '#' + views.map(function (v) { return [v.id, v.agent, v.title].join('~'); }).join('|');
    if (changed('railViews', vsig)) { buildRailViews(views); fitRail(); }
    var gsig = vsig + '#' + tiles.map(function (t) { return [t.agent, t.slot, t.title, t.value, t.detail].join('~'); }).join('|');
    if (changed('glance', gsig)) buildGlance(tiles, views);
    var n = tiles.length + views.length, g = $('glance');
    if (g.hidden !== !n) g.hidden = !n;
    var hv = views.length ? '1' : null, de = document.documentElement;
    if (de.getAttribute('data-views') !== hv) { if (hv) de.setAttribute('data-views', hv); else de.removeAttribute('data-views'); }
    var hm = $('hm'), v = n ? '1' : '0';
    if (hm.getAttribute('data-glance') !== v) hm.setAttribute('data-glance', v);
    if (page === VIEW_PAGE) {
      if (!viewFor(viewAgent)) goTo(0);        // the view on screen is gone: back to Home
      else renderViewPage();
    }
    updateRail();
  }

  function openView(agent) {
    if (!viewFor(agent)) return false;
    viewAgent = agent;
    vwKey = '';
    goTo(VIEW_PAGE);
    return true;
  }

  /* ------------------------------------------------------------ the house (docs/PROTOCOL.md, "The house") */

  /* An agent lists devices and scenes; the hub draws them and passes taps back. Everything in state.house is checked here
   * against the contract's enums and limits; a device or scene that fails is dropped, the rest is drawn. */
  var HOUSE_KINDS = ['light', 'switch', 'plug', 'fan', 'lock', 'thermostat', 'blind', 'speaker', 'tv', 'vacuum', 'sensor', 'camera', 'other'];
  var HOUSE_STATES = { on: 'On', off: 'Off', locked: 'Locked', unlocked: 'Unlocked', open: 'Open', closed: 'Closed', idle: 'Idle', running: 'Running', unknown: 'Unknown', unavailable: 'Unavailable' };
  var HOUSE_LIT = { on: 1, open: 1, unlocked: 1, running: 1 };      // states that read as "on" at a glance
  var HOUSE_CAN = ['toggle', 'on', 'off', 'level', 'up', 'down', 'open', 'close', 'lock', 'unlock', 'start', 'stop'];
  var HOUSE_CAN_DEFAULT = { light: ['toggle'], switch: ['toggle'], plug: ['toggle'], fan: ['toggle'], speaker: ['toggle'], tv: ['toggle'], lock: ['lock', 'unlock'],
    blind: ['open', 'close'], thermostat: ['up', 'down'], vacuum: ['start', 'stop'], sensor: [], camera: [], other: [] };
  var HOUSE_BTN = { on: 'On', off: 'Off', up: '+', down: '-', open: 'Open', close: 'Close', lock: 'Lock', unlock: 'Unlock', start: 'Start', stop: 'Stop' };
  var HOUSE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
  var HOUSE_MAX_DEVICES = 80, HOUSE_MAX_SCENES = 8;              // the contract allows 40 devices and 8 scenes per agent
  var HOUSE_ICONS = {
    light: ICONS.bulb,
    switch: SV + '<rect x="7.5" y="3.5" width="9" height="17" rx="2.5"/><rect x="10" y="7" width="4" height="5" rx="1"/></svg>',
    plug: SV + '<path d="M9 3v5M15 3v5"/><path d="M6.5 8h11v3a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5V21"/></svg>',
    fan: SV + '<circle cx="12" cy="12" r="1.6"/><path d="M12 10.4c-2.2-1.6-2.6-6.4 0-6.4s2.2 4.8 0 6.4z"/><path d="M12 10.4c-2.2-1.6-2.6-6.4 0-6.4s2.2 4.8 0 6.4z" transform="rotate(120 12 12)"/><path d="M12 10.4c-2.2-1.6-2.6-6.4 0-6.4s2.2 4.8 0 6.4z" transform="rotate(240 12 12)"/></svg>',
    lock: SV + '<rect x="5.5" y="10.5" width="13" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></svg>',
    thermostat: SV + '<path d="M10 14.3V5.5a2 2 0 0 1 4 0v8.8a4 4 0 1 1-4 0z"/><path d="M12 9v7.5"/></svg>',
    blind: SV + '<path d="M4 4h16"/><path d="M6 4v13.5M18 4v13.5"/><path d="M6 8h12M6 12h12"/></svg>',
    speaker: SV + '<rect x="6" y="3.5" width="12" height="17" rx="3"/><circle cx="12" cy="14.5" r="3"/><path d="M12 7.5h.01"/></svg>',
    tv: SV + '<rect x="3.5" y="5" width="17" height="11.5" rx="2.5"/><path d="M9 20h6M12 16.5V20"/></svg>',
    vacuum: SV + '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3.5v3"/></svg>',
    sensor: SV + '<circle cx="12" cy="12" r="2"/><path d="M8 8a5.7 5.7 0 0 0 0 8M16 8a5.7 5.7 0 0 1 0 8M5.2 5.2a9.7 9.7 0 0 0 0 13.6M18.8 5.2a9.7 9.7 0 0 1 0 13.6"/></svg>',
    camera: ICONS.camera,
    other: SV + '<rect x="4.5" y="4.5" width="15" height="15" rx="4"/><path d="M12 12h.01"/></svg>'
  };

  function dflt(v, d) { return v === undefined || v === null ? d : v; }
  function textOk(v, max, min) { return typeof v === 'string' && v.trim().length >= min && v.length <= max; }

  /* one device from state, or null when it does not fit the contract */
  function houseDevice(x) {
    if (!isObj(x)) return null;
    if (typeof x.agent !== 'string' || !HOUSE_ID.test(x.agent) || typeof x.id !== 'string' || !HOUSE_ID.test(x.id)) return null;
    var room = dflt(x.room, ''), value = dflt(x.value, ''), level = dflt(x.level, null), pend = dflt(x.pending, null), can = x.can;
    if (!textOk(x.name, 40, 1) || !textOk(room, 30, 0) || !textOk(value, 20, 0)) return null;
    if (HOUSE_KINDS.indexOf(x.kind) < 0 || typeof x.state !== 'string' || !Object.prototype.hasOwnProperty.call(HOUSE_STATES, x.state)) return null;
    if (level !== null && !(typeof level === 'number' && level === Math.floor(level) && level >= 0 && level <= 100)) return null;
    if (pend !== null && !isObj(pend)) return null;
    if (can === undefined || can === null) can = HOUSE_CAN_DEFAULT[x.kind];
    if (!Array.isArray(can)) return null;
    return { agent: x.agent, id: x.id, name: x.name.trim(), room: room.trim(), kind: x.kind, state: x.state, value: value.trim(), level: level,
      can: HOUSE_CAN.filter(function (a) { return can.indexOf(a) >= 0; }), pending: pend !== null,
      next: isObj(pend) && typeof pend.action === 'string' ? { action: pend.action, level: typeof pend.level === 'number' ? pend.level : null } : null, failed: x.failed === true };
  }
  function houseScene(x) {
    if (!isObj(x) || typeof x.agent !== 'string' || !HOUSE_ID.test(x.agent) || typeof x.id !== 'string' || !HOUSE_ID.test(x.id)) return null;
    var pend = dflt(x.pending, null);
    if (!textOk(x.name, 40, 1) || (pend !== null && !isObj(pend))) return null;
    return { agent: x.agent, id: x.id, name: x.name.trim(), pending: pend !== null, failed: x.failed === true };
  }
  var houseMemo = { src: null, val: null };
  /* state.house, checked: {devices, scenes, agents}; the same object again while state.house is the same one */
  function houseOf() {
    var h = S && isObj(S.house) ? S.house : null;
    if (houseMemo.val && houseMemo.src === h) return houseMemo.val;
    var out = { devices: [], scenes: [], agents: [] }, seenD = {}, seenS = {}, seenA = {};
    if (h) {
      arr(h.devices).forEach(function (x) {
        var d = houseDevice(x);
        if (!d || out.devices.length >= HOUSE_MAX_DEVICES || seenD[d.agent + '/' + d.id]) return;
        seenD[d.agent + '/' + d.id] = 1;
        out.devices.push(d);
      });
      arr(h.scenes).forEach(function (x) {
        var s = houseScene(x);
        if (!s || out.scenes.length >= HOUSE_MAX_SCENES || seenS[s.agent + '/' + s.id]) return;
        seenS[s.agent + '/' + s.id] = 1;
        out.scenes.push(s);
      });
      arr(h.agents).forEach(function (a) {
        if (typeof a === 'string' && HOUSE_ID.test(a) && !seenA[a]) { seenA[a] = 1; out.agents.push(a); }
      });
    }
    houseMemo = { src: h, val: out };
    return out;
  }
  /* agents that may fill the page and have listed nothing yet (state.house.setup): the page then offers to ask them */
  function houseSetup() {
    var h = S && isObj(S.house) ? S.house : null, out = [];
    arr(h ? h.setup : null).forEach(function (id) { if (typeof id === 'string' && agentById(id) && out.indexOf(id) < 0 && out.length < 4) out.push(id); });
    return out;
  }
  function houseShown() { var h = houseOf(); return h.devices.length > 0 || h.scenes.length > 0 || houseSetup().length > 0; }
  function paintSetup(ids, bare) {
    if (!changed('hsSetup', agentsSig() + '#' + (bare ? 'b' : 'l') + '#' + ids.join(','))) return;
    var box = hs.setup;
    while (box.firstChild) box.removeChild(box.firstChild);
    box.hidden = ids.length === 0;
    if (!ids.length) return;
    box.appendChild(el('div', 'hs-setup-t', bare ? 'Nothing is listed yet. An assistant with a Muse Home Link can put your lights, locks and other devices here.'
      : 'Another assistant can add what it controls.'));
    var row = el('div', 'hs-setup-b');
    ids.forEach(function (id) {
      var b = el('button', 'btn' + (bare ? ' primary' : ''), 'Ask ' + agentName(id) + ' to set it up');
      b.type = 'button';
      b.setAttribute('data-setup', id);
      row.appendChild(b);
    });
    box.appendChild(row);
  }

  var hs = { sec: null, scenes: null, rooms: null, roomBox: Object.create(null), tiles: Object.create(null), sure: null, visit: false, setup: null, asked: Object.create(null) };

  /* the page is built once, when the first device arrives, and put into the track while there is something to show */
  function houseSection() {
    if (hs.sec) return hs.sec;
    var sec = el('section', 'page pg-house'), w = el('div', 'pg-w'), head = el('header', 'pg-h'), sc = el('div', 'scroll hs-scroll');
    sec.id = 'pgHouse';
    sec.setAttribute('data-name', 'house');
    sec.setAttribute('aria-label', 'House');
    head.appendChild(el('h2', null, 'House'));
    sc.id = 'hsScroll';
    hs.scenes = el('div', 'hs-scenes');
    hs.scenes.id = 'hsScenes';
    hs.scenes.setAttribute('role', 'group');
    hs.scenes.setAttribute('aria-label', 'Scenes');
    hs.scenes.hidden = true;
    hs.rooms = el('div', 'hs-rooms');
    hs.rooms.id = 'hsRooms';
    hs.setup = el('div', 'hs-setup');
    hs.setup.id = 'hsSetup';
    hs.setup.hidden = true;
    sc.appendChild(hs.scenes);
    sc.appendChild(hs.rooms);
    sc.appendChild(hs.setup);
    w.appendChild(head);
    w.appendChild(sc);
    sec.appendChild(w);
    sec.addEventListener('click', onHouseTap);
    hs.sec = sec;
    return sec;
  }

  function sendHouse(d, action, level) {
    var m = { cmd: 'house', agent: d.agent, id: d.id, action: action };
    if (action === 'level') m.level = level;
    send(m);
  }
  /* unlocking, and opening a lock or a garage, is asked about on screen first */
  function houseSure(d, action) {
    return action === 'unlock' || (action === 'open' && (d.kind === 'lock' || /garage/i.test(d.name)));
  }
  function houseBlocked(d) { return d.pending || d.state === 'unavailable'; }

  function onHouseTap(e) {
    var t = e.target.closest ? e.target.closest('.hs-scene, [data-act], [data-setup]') : null;
    if (!t || !wasTap(e)) return;
    if (t.hasAttribute('data-setup')) {
      /* one ask per assistant every few seconds, however many times it is tapped */
      var now = Date.now(), who = t.getAttribute('data-setup');
      if (now - (hs.asked[who] || 0) < 5000) return;
      hs.asked[who] = now;
      send({ cmd: 'house_setup', agent: who });
      return;
    }
    if (t.classList.contains('hs-scene')) {
      var s = t._s;
      if (s && !s.pending) send({ cmd: 'house', agent: s.agent, scene: s.id });
      return;
    }
    var tile = t.closest('.hs-tile'), d = tile ? tile._d : null, act = t.getAttribute('data-act');
    if (!d || houseBlocked(d) || d.can.indexOf(act) < 0) return;
    if (houseSure(d, act)) openSure(d, act); else sendHouse(d, act);
  }

  /* the confirmation sheet: nothing is sent until the verb is tapped. It is the House page's, and Settings uses it for
   * going back to an earlier version (hs.sure.live is then the action, with its own question and line) */
  function openSure(d, act) {
    var verb = act === 'unlock' ? 'Unlock' : 'Open';
    hs.sure = { agent: d.agent, id: d.id, act: act };
    setText($('sureT'), verb + ' ' + d.name + '?');
    setText($('sureYes'), verb);
    paintSureNote('');
    $('houseSure').hidden = false;
    $('sureNo').focus();
  }
  function paintSureNote(t) {
    var p = $('sureP');
    setText(p, t);
    if (p.hidden === !!t) p.hidden = !t;
  }
  function closeSure() {
    hs.sure = null;
    if (!$('houseSure').hidden) $('houseSure').hidden = true;
  }
  function houseDeviceBy(agent, id) {
    var l = houseOf().devices;
    for (var i = 0; i < l.length; i++) if (l[i].agent === agent && l[i].id === id) return l[i];
    return null;
  }
  function sureGo() {
    var q = hs.sure;
    if (q && q.live) { closeSure(); liveGo(q.live); return; }
    var d = q ? houseDeviceBy(q.agent, q.id) : null;
    closeSure();
    if (d && !houseBlocked(d) && d.can.indexOf(q.act) >= 0) sendHouse(d, q.act);
  }
  /* the sheet goes when what it asks about is gone, busy or unavailable, or when a conversation or the night view takes the screen */
  function checkSure() {
    var q = hs.sure;
    if (!q) return;
    if (q.live) { if (!settingsOpen || !liveCan(q.live) || (S && S.call) || curTheme === 'night') closeSure(); return; }
    var d = houseDeviceBy(q.agent, q.id);
    if (!d || houseBlocked(d) || !houseOn || (S && S.call) || curTheme === 'night') closeSure();
  }

  function workMark(cls, label) { var i = el('i', cls); i.setAttribute('role', 'img'); i.setAttribute('aria-label', label); return i; }

  function buildScene(s) {
    var b = el('button', 'hs-scene');
    b.type = 'button';
    b._s = s;
    b.setAttribute('data-agent', s.agent);
    b.setAttribute('data-scene', s.id);
    b.appendChild(el('span', 'hs-scene-t', s.name));
    if (s.pending) { b.disabled = true; b.setAttribute('aria-busy', 'true'); b.appendChild(workMark('hs-work', 'Working')); }
    else if (s.failed) b.appendChild(el('span', 'hs-scene-n', 'No answer'));
    return b;
  }
  function paintScenes(list) {
    if (!changed('hsScenes', JSON.stringify(list))) return;
    clear(hs.scenes);
    list.forEach(function (s) { hs.scenes.appendChild(buildScene(s)); });
    hs.scenes.hidden = !list.length;
  }

  /* a tile is built again only when its kind, its controls or its agent mark change; everything else is painted into it */
  function tileSig(d, multi) {
    return [d.kind, d.can.join(','), multi ? d.agent + '~' + agentColorOf(d.agent) + '~' + agentName(d.agent) : ''].join('|');
  }
  function wireRange(tile, rg, val) {
    var start = '';
    rg.addEventListener('pointerdown', function () { tile._drag = true; start = rg.value; });
    rg.addEventListener('pointerup', function () { if (rg.value === start) tile._drag = false; });
    rg.addEventListener('pointercancel', function () { tile._drag = false; });
    rg.addEventListener('blur', function () { tile._drag = false; });
    rg.addEventListener('input', function () { tile._drag = true; setText(val, rg.value + '%'); });
    rg.addEventListener('change', function () {
      var d = tile._d;
      tile._drag = false;
      tile._hold = Date.now() + 1500;
      setTimeout(function () { delete sigs.house; renderHouse(); }, 1550);
      if (d && !houseBlocked(d) && d.can.indexOf('level') >= 0) sendHouse(d, 'level', Math.round(Number(rg.value)));
    });
  }
  function buildTile(d, multi) {
    var tile = el('div', 'hs-tile'), head = el('div', 'hs-head'), sub = el('div', 'hs-sub');
    tile.setAttribute('data-agent', d.agent);
    tile.setAttribute('data-id', d.id);
    tile.setAttribute('data-kind', d.kind);
    tile._sig = tileSig(d, multi);
    tile._d = d;
    tile._hold = 0;
    if (d.can.indexOf('toggle') >= 0) {
      var hit = el('button', 'hs-hit');
      hit.type = 'button';
      hit.setAttribute('data-act', 'toggle');
      tile.appendChild(hit);
      tile.classList.add('tog');
    }
    head.appendChild(icon(HOUSE_ICONS[d.kind], 'hs-ico'));
    head.appendChild(el('span', 'hs-name'));
    if (multi) {
      var dot = el('i', 'hs-ag');
      dot.setAttribute('role', 'img');
      setAgentVars(dot, agentColorOf(d.agent));
      dot.setAttribute('aria-label', agentName(d.agent));
      head.appendChild(dot);
    }
    sub.appendChild(el('span', 'hs-state'));
    sub.appendChild(el('span', 'hs-mark'));
    tile.appendChild(head);
    tile.appendChild(sub);
    if (d.can.indexOf('level') >= 0) {
      var row = el('div', 'hs-lv hs-ctl'), rg = document.createElement('input'), val = el('span', 'hs-lv-v', '0%');
      rg.type = 'range'; rg.min = '0'; rg.max = '100'; rg.step = '1'; rg.value = '0';
      rg.className = 'hs-range';
      rg.setAttribute('aria-label', d.name + ' level');
      wireRange(tile, rg, val);
      row.appendChild(rg);
      row.appendChild(val);
      tile.appendChild(row);
    }
    var acts = d.can.filter(function (a) { return HOUSE_BTN[a]; });
    if (acts.length) {
      var bar = el('div', 'hs-btns hs-ctl');
      bar.setAttribute('role', 'group');
      acts.forEach(function (a) {
        var b = el('button', 'btn hs-b', HOUSE_BTN[a]);
        b.type = 'button';
        b.setAttribute('data-act', a);
        if (a === 'up') b.setAttribute('aria-label', d.kind === 'thermostat' ? 'Warmer' : 'Up');
        if (a === 'down') b.setAttribute('aria-label', d.kind === 'thermostat' ? 'Cooler' : 'Down');
        bar.appendChild(b);
      });
      tile.appendChild(bar);
    }
    return tile;
  }
  /* A tap shows where the device is headed at once, while the assistant does the work (it takes seconds): the state
   * the action leads to, drawn as if it had happened. If no answer comes the core clears `pending`, and the tile is
   * back to what the device last reported, with "No answer". Shown only; tile._d keeps what the core said. */
  var HOUSE_AFTER = { on: 'on', off: 'off', lock: 'locked', unlock: 'unlocked', open: 'open', close: 'closed', start: 'running', stop: 'idle' };
  function houseAhead(d) {
    var p = d.next, st = d.state, lv = d.level;
    if (p) {
      if (p.action === 'toggle') st = st === 'on' ? 'off' : (st === 'off' ? 'on' : st);
      else if (HOUSE_AFTER[p.action]) st = HOUSE_AFTER[p.action];
      else if (p.action === 'level' && p.level !== null) lv = Math.max(0, Math.min(100, Math.round(p.level)));
    }
    return { state: st, level: lv };
  }
  function paintTile(tile, d) {
    var dim = d.state === 'unavailable', busy = d.pending, off = busy || dim, i, ahead = houseAhead(d);
    tile._d = d;
    setAttr(tile, 'data-state', ahead.state);
    setAttr(tile, 'data-on', HOUSE_LIT[ahead.state] === 1 ? '1' : '0');
    setAttr(tile, 'data-busy', busy ? '1' : '0');
    setAttr(tile, 'data-dim', dim ? '1' : '0');
    setText(tile.querySelector('.hs-name'), d.name);
    setText(tile.querySelector('.hs-state'), HOUSE_STATES[ahead.state] + (d.value && !busy ? ' · ' + d.value : ''));
    var mk = tile.querySelector('.hs-mark'), want = busy ? 'w' : (d.failed ? 'f' : '');
    if (tile._mark !== want) {
      tile._mark = want;
      clear(mk);
      if (want === 'w') mk.appendChild(workMark('hs-work', 'Working'));
      else if (want === 'f') mk.appendChild(document.createTextNode('No answer'));
    }
    var hit = tile.querySelector('.hs-hit');
    if (hit) {
      hit.setAttribute('aria-label', d.name);
      setAttr(hit, 'aria-pressed', ahead.state === 'on' ? 'true' : 'false');
      if (hit.disabled !== off) hit.disabled = off;
    }
    var bs = tile.querySelectorAll('.hs-b');
    for (i = 0; i < bs.length; i++) if (bs[i].disabled !== off) bs[i].disabled = off;
    var rg = tile.querySelector('.hs-range');
    if (rg) {
      if (rg.disabled !== off) rg.disabled = off;
      if (!tile._drag && Date.now() >= tile._hold) {
        var lv = ahead.level === null ? 0 : ahead.level;
        if (rg.value !== String(lv)) rg.value = String(lv);
        setText(tile.querySelector('.hs-lv-v'), lv + '%');
      }
    }
  }

  /* put these nodes, in this order, into the parent: what is not wanted goes first, so nothing that stays is moved */
  function syncKids(parent, want) {
    var kids = Array.prototype.slice.call(parent.children), i;
    for (i = 0; i < kids.length; i++) if (want.indexOf(kids[i]) < 0) parent.removeChild(kids[i]);
    for (i = 0; i < want.length; i++) if (parent.children[i] !== want[i]) parent.insertBefore(want[i], parent.children[i] || null);
  }
  /* devices by room, rooms in the order the devices come, those with no room under "Other" */
  function paintRooms(devices, multi) {
    var order = [], groups = Object.create(null), secs = [], liveT = Object.create(null);
    devices.forEach(function (d) {
      var k = 'r' + (d.room || 'Other');
      if (!groups[k]) { groups[k] = { name: d.room || 'Other', list: [] }; order.push(k); }
      groups[k].list.push(d);
    });
    order.forEach(function (k) {
      var g = groups[k], box = hs.roomBox[k];
      if (!box) {
        box = { sec: el('section', 'hs-room'), grid: el('div', 'hs-grid') };
        box.sec.appendChild(el('h3', 'hs-h', g.name));
        box.sec.appendChild(box.grid);
        hs.roomBox[k] = box;
      }
      var nodes = g.list.map(function (d) {
        var tk = d.agent + '/' + d.id, tile = hs.tiles[tk];
        if (!tile || tile._sig !== tileSig(d, multi)) tile = hs.tiles[tk] = buildTile(d, multi);
        paintTile(tile, d);
        liveT[tk] = 1;
        return tile;
      });
      syncKids(box.grid, nodes);
      secs.push(box.sec);
    });
    Object.keys(hs.tiles).forEach(function (k) { if (!liveT[k]) delete hs.tiles[k]; });
    Object.keys(hs.roomBox).forEach(function (k) { if (!groups[k]) delete hs.roomBox[k]; });
    syncKids(hs.rooms, secs);
  }

  function renderHouse() {
    if (!houseOn || !hs.sec) { checkSure(); return; }
    var H = houseOf(), multi = H.agents.length > 1;
    if (changed('house', agentsSig() + '#' + (multi ? 'm' : 's') + '#' + JSON.stringify([H.devices, H.scenes]))) {
      paintScenes(H.scenes);
      paintRooms(H.devices, multi);
    }
    paintSetup(houseSetup(), H.devices.length === 0 && H.scenes.length === 0);
    checkSure();
  }

  /* ---- the camera: while an agent takes a photo the screen says so, above everything, in the agent's color */
  function renderCamera() {
    var c = S && isObj(S.camera) ? S.camera : null, p = $('camPill');
    if (!c) {
      if (!p.hidden) p.hidden = true;
      delete sigs.cam;
      return;
    }
    var ag = typeof c.agent === 'string' ? agentById(c.agent) : null;
    var who = ag ? agentName(ag.id) : 'An assistant', why = typeof c.why === 'string' ? c.why.trim().slice(0, 80) : '', color = safeColor(ag ? ag.color : FALLBACK);
    if (changed('cam', [who, why, color].join('~'))) {
      p.style.setProperty('--cp', toHex(mix(setAgentVars(p, color), [0, 0, 0], 0.22)));
      setText($('camT'), who + ' is looking through the camera');
      setText($('camWhy'), why);
      $('camWhy').hidden = !why;
    }
    if (p.hidden) p.hidden = false;
  }

  /* ---- an agent asks to talk (state.prompt) */

  var promptBtnsSig = '';
  function renderPrompt() {
    var p = S && S.prompt, ov = $('prompt');
    if (!isObj(p) || !str(p.agent)) {
      if (!ov.hidden) ov.hidden = true;
      sigs.prompt = null;
      updateBackdrop();
      return;
    }
    var ag = agentById(str(p.agent)), name = ag ? str(ag.name || ag.id) : str(p.agent);
    var mode = p.mode === 'open' ? 'open' : 'ask';
    var sig = [p.id, p.agent, mode, p.reason, name, ag ? ag.color : ''].join('~');
    if (changed('prompt', sig)) {
      var color = safeColor(ag ? ag.color : FALLBACK), d = deepen(color);
      setAgentVars(ov, color);
      ov.style.setProperty('--pm', toHex(mix(d, [0, 0, 0], 0.22)));
      ov.setAttribute('data-mode', mode);
      setText($('pmAv'), Array.from(name.trim() || '?')[0].toUpperCase());
      setText($('pmTitle'), name + (mode === 'open' ? ' is about to speak' : ' has a question'));
      setText($('pmReason'), str(p.reason));
      $('pmCount').hidden = mode !== 'open';
      var box = $('pmBtns');
      clear(box);
      var answer = function (accept) {
        send({ cmd: 'prompt_answer', id: str(p.id), accept: accept });
        var bs = box.querySelectorAll('button');
        for (var i = 0; i < bs.length; i++) bs[i].disabled = true;     // one answer; the next state takes the prompt away
      };
      if (mode === 'ask') {
        var talk = el('button', 'pm-btn primary', 'Talk');
        talk.type = 'button';
        talk.addEventListener('click', function () { answer(true); });
        box.appendChild(talk);
        var no = el('button', 'pm-btn', 'Not now');
        no.type = 'button';
        no.addEventListener('click', function () { answer(false); });
        box.appendChild(no);
      } else {
        var cancel = el('button', 'pm-btn', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', function () { answer(false); });
        box.appendChild(cancel);
      }
    }
    ov.setAttribute('data-ends', String(num(p.ends, 0)));
    if (ov.hidden) ov.hidden = false;
    tickPrompt();
    updateBackdrop();
  }

  function tickPrompt() {
    var ov = $('prompt');
    if (ov.hidden || ov.getAttribute('data-mode') !== 'open') return;
    setText($('pmCountT'), fmtCountdown(Number(ov.getAttribute('data-ends')) - nowMs()));
  }

  /* ------------------------------------------------------------ call overlay */

  /* what is said while the call is still opening is kept and sent, so there is nothing to wait for */
  var PHASES = { connecting: 'Listening', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking' };
  var HINTS = { connecting: 'Go ahead, I am listening', listening: 'Go ahead, I am listening', thinking: 'One moment', speaking: 'Tap anywhere here to interrupt' };
  var CAP_K = [[48, '--t7'], [100, '--t6'], [170, '--t5'], [260, '--t4'], [1e9, '--t3']];    // caption size (a token from the type scale) by text length
  var callColor = '';

  function setBackdropHidden(h) {
    var v = h ? 'true' : 'false';
    if ($('pager').getAttribute('aria-hidden') !== v) { $('pager').setAttribute('aria-hidden', v); $('rail').setAttribute('aria-hidden', v); $('pbar').setAttribute('aria-hidden', v); }
  }
  var callFull = false;       // the conversation covers the screen (it does not while a view is on screen: then it is a bar)
  function updateBackdrop() { setBackdropHidden(callFull || !$('prompt').hidden); }

  function renderCall() {
    var c = S && S.call, ov = $('call');
    if (!c || typeof c !== 'object') {
      if (!ov.hidden) ov.hidden = true;
      document.body.classList.remove('in-call');
      document.body.classList.remove('call-bar');
      callFull = false;
      updateBackdrop();
      callColor = '';
      return;
    }
    document.body.classList.add('in-call');
    /* while a view is on screen the conversation is a bar along the bottom, so the view stays readable */
    var bar = page === VIEW_PAGE;
    if (document.body.classList.contains('call-bar') !== bar) document.body.classList.toggle('call-bar', bar);
    callFull = !bar;
    updateBackdrop();
    var ag = agentById(c.agent), phase = PHASES[c.phase] ? c.phase : 'listening';
    var color = safeColor(ag ? ag.color : FALLBACK);
    if (color !== callColor) {
      callColor = color;
      /* near black with a trace of the agent's color; the color itself appears only in the orb */
      ov.style.setProperty('--ac', toHex(mix(parseHex(color), [14, 14, 13], 0.9)));
      setAgentVars(ov, color);
    }
    var cls = 'call ph-' + phase + (bar ? ' compact' : '');
    if (ov.className !== cls) ov.className = cls;
    if (ov.hidden) ov.hidden = false;
    setText($('callAgent'), ag ? str(ag.name) : str(c.agent));
    setText($('callPhase'), PHASES[phase] || titleCase(str(c.phase)));

    var cap = str(c.caption).trim(), len = cap.length, k = '--t3';
    for (var i = 0; i < CAP_K.length; i++) if (len <= CAP_K[i][0]) { k = CAP_K[i][1]; break; }
    var capEl = $('caption'), p = $('captionText');
    capEl.style.setProperty('--fs', 'var(' + k + ')');
    if (p.textContent !== cap) p.textContent = cap;
    capEl.classList.toggle('clipped', p.offsetHeight > capEl.clientHeight + 2);
    setText($('callHint'), phase === 'speaking' ? HINTS.speaking : (cap ? '' : HINTS[phase]));
  }

  /* ------------------------------------------------------------ music */

  /* The hub is a remote for the music app on the tablet (docs/PROTOCOL.md, "Music"): state.music says what is on, the
   * native shell sends the album art in its own message, and the commands go out as {cmd: 'music', action, ...}.
   * The page and the player bar are written only when the data they show changed; the progress line is advanced here,
   * once a second, from position_ms, at and the clock, so no state push is needed to keep it moving. */
  var ART_OK = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+\/=\s]*$/;   // the only two kinds of image source the screen accepts
  var ART_MAX = 2000000;      // characters; the shell sends at most 360 px a side
  var ART_KEEP = 8;           // art kept in memory, by id
  var arts = {};              // art id -> data URL ('' = that id has no art)
  var artIds = [];
  var mu = { mode: 'access', playing: false, pos: 0, at: 0, dur: 0, fill: '', art: null, browse: false };   // browse: the lists are on the page
  var volDrag = false;        // the volume thumb is held: a state push must not move it
  var volHold = 0;            // and for a moment after it is let go, until the core has caught up
  var pbarOn = false;
  var MU_STATUS = ['', 'starting', 'signed_out', 'ready'];   // state.music.status; anything else is ''

  function musicOf() {
    var m = S && isObj(S.music) ? S.music : {};
    return {
      access: m.access === true, installed: m.installed === true, app: str(m.app).trim(), pkg: str(m.package),
      title: str(m.title).trim(), artist: str(m.artist).trim(), album: str(m.album).trim(),
      playing: m.playing === true, pos: Math.max(0, num(m.position_ms, 0)), dur: Math.max(0, num(m.duration_ms, 0)), at: num(m.at, 0),
      vol: Math.max(0, Math.min(100, Math.round(num(m.volume, 0)))), art: str(m.art_id),
      browse: m.browse === true, status: typeof m.status === 'string' && MU_STATUS.indexOf(m.status) >= 0 ? m.status : ''
    };
  }
  /* which of the four situations the Music page is in */
  function musicMode(m) {
    if (!m.access) return 'access';
    if (m.title) return 'loaded';
    if (!m.installed && !m.pkg) return 'missing';
    return 'empty';
  }
  function fmtClock(ms) {
    var t = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(t / 3600), mi = Math.floor((t % 3600) / 60);
    return h ? h + ':' + pad(mi) + ':' + pad(t % 60) : mi + ':' + pad(t % 60);
  }
  /* where the track is now: position_ms at the moment `at`, then the clock while it plays, never past the end */
  function musicPos() {
    var p = mu.pos;
    if (mu.playing && mu.at > 0) p += Math.max(0, nowMs() - mu.at);
    return mu.dur > 0 ? Math.min(p, mu.dur) : p;
  }
  function paintProgress() {
    var has = mu.dur > 0, p = musicPos(), f = has ? Math.round(p / mu.dur * 1000) / 1000 : 0, v = String(f);
    if ($('muEl').hidden === has) { $('muEl').hidden = !has; $('muTot').hidden = !has; }
    if (has) { setText($('muEl'), fmtClock(p)); setText($('muTot'), fmtClock(mu.dur)); }
    if (mu.fill !== v) {
      mu.fill = v;
      $('muFill').style.setProperty('--p', v);
      $('muLine').setAttribute('aria-valuenow', String(Math.round(f * 100)));
    }
  }
  function tickMusic() {
    if (mu.mode === 'loaded' && page === MUSIC_PAGE) paintProgress();
  }

  /* the art: the image only when a message brought valid data for the id state names, a quiet note glyph otherwise */
  function setArt(box, id, data) {
    var img = box.querySelector('img');
    if (data === '') {
      if (img) box.removeChild(img);
      if (box.hasAttribute('data-art')) box.removeAttribute('data-art');
      return;
    }
    if (!img) {
      /* the image element exists only while there is art to show */
      img = document.createElement('img');
      img.id = id; img.alt = ''; img.draggable = false;
      img.addEventListener('load', function () { box.setAttribute('data-art', '1'); });
      img.addEventListener('error', function () { if (img.parentNode) box.removeChild(img); box.removeAttribute('data-art'); });
      box.appendChild(img);
    }
    img.src = data;
  }
  function paintArt(m) {
    var d = arts[m.art];
    d = typeof d === 'string' ? d : '';
    if (mu.art === d) return;
    mu.art = d;
    setArt($('muArt'), 'muImg', d);
    setArt($('pbArt'), 'pbImg', d);
  }
  function onMusicArt(msg) {
    if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 64 || typeof msg.data !== 'string') return;
    var d = msg.data;
    if (d !== '' && !(d.length <= ART_MAX && ART_OK.test(d))) return;
    if (!Object.prototype.hasOwnProperty.call(arts, msg.id)) {
      artIds.push(msg.id);
      var cur = S && isObj(S.music) ? str(S.music.art_id) : '';
      while (artIds.length > ART_KEEP) {
        var old = artIds.shift();
        if (old === cur) artIds.push(old); else delete arts[old];
      }
    }
    arts[msg.id] = d;
    if (S) paintArt(musicOf());
  }

  function mcmd(action, extra) {
    var m = { cmd: 'music', action: action };
    if (extra) Object.keys(extra).forEach(function (k) { m[k] = extra[k]; });
    send(m);
  }
  function setAttr(n, k, v) { if (n.getAttribute(k) !== v) n.setAttribute(k, v); }

  var MU_GATE = {
    access: ['Music needs your permission', 'The hub needs permission to control music apps on this tablet.'],
    missing: ['Apple Music is not on this tablet yet', 'Install it from apple.com, then come back here to sign in and play.']
  };

  function renderMusic() {
    var m = musicOf(), mode = S ? musicMode(m) : 'access';
    mu.mode = mode;
    mu.playing = m.playing; mu.pos = m.pos; mu.dur = m.dur; mu.at = m.at;
    var open = mode === 'loaded' || mode === 'empty';
    var web = m.browse && open;      // the page is also a browser: the lists beside what is playing
    mu.browse = web;
    if (changed('music', JSON.stringify([mode, m.app, m.title, m.artist, m.album, m.playing, m.pkg, m.browse, m.status]))) {
      setAttr($('mu'), 'data-mode', mode);
      setAttr($('mu'), 'data-browse', web ? '1' : '0');
      setAttr($('pgMusic'), 'data-browse', web ? '1' : '0');
      placeFind(web);
      /* the web player lives inside the hub: the button opens it to sign in or browse, not another app */
      var inHub = m.pkg === 'web';
      var gone = m.browse && (m.status === 'starting' || m.status === 'signed_out');   // the note says it, or there is nothing to open yet
      setText($('muOpen'), m.browse ? 'Browse Apple Music' : (inHub ? 'Sign in and browse' : 'Open Apple Music'));
      if ($('muOpen').hidden === (open && !gone)) $('muOpen').hidden = !(open && !gone);
      setText($('muGo'), m.browse ? 'Search' : 'Play');
      var gate = MU_GATE[mode] || ['', ''];
      setText($('muGateT'), gate[0]);
      setText($('muGateS'), gate[1]);
      if ($('muAllow').hidden === (mode === 'access')) $('muAllow').hidden = mode !== 'access';
      var loaded = mode === 'loaded';
      setText($('muStat'), loaded ? (m.playing ? 'Playing' : 'Paused') + (m.app ? ' on ' + m.app : '') : '');
      $('muStat').hidden = !loaded;
      setText($('muTitle'), loaded ? m.title : 'Nothing is playing');
      /* with lists beside it the page explains the state there, not in a paragraph under the title */
      setText($('muArtist'), loaded ? m.artist : (m.browse ? '' : (inHub
        ? 'Tap Sign in and browse and sign in to Apple Music once. Then search here, or ask an assistant to play something.'
        : 'Search for a song, an artist or an album, or open Apple Music to browse.')));
      $('muArtist').hidden = loaded ? !m.artist : m.browse;
      setText($('muAlbum'), m.album);
      $('muAlbum').hidden = !loaded || !m.album;
      setText($('pbTitle'), m.title);
      setText($('pbArtist'), m.artist);
      $('pbArtist').hidden = !m.artist;
      var pl = m.playing ? '1' : '0', lab = m.playing ? 'Pause' : 'Play';
      ['muToggle', 'pbToggle'].forEach(function (id) { setAttr($(id), 'data-playing', pl); setAttr($(id), 'aria-label', lab); });
    }
    paintArt(m);
    if (!volDrag && Date.now() >= volHold) {
      var v = $('muVol');
      if (v.value !== String(m.vol)) v.value = String(m.vol);
      setText($('muVolV'), m.vol + '%');
    }
    if (page === MUSIC_PAGE) paintProgress();
    askLists(m, web);
    if (ml.busy && ml.busy.title !== m.title) clearBusy();
    if (web) paintBrowse(m);
    /* the player bar: a track is loaded, and neither the Music page nor the night view is up */
    var want = mode === 'loaded' && page !== MUSIC_PAGE && curTheme !== 'night';
    if (want !== pbarOn) {
      pbarOn = want;
      $('pbar').hidden = !want;
      if (want) document.documentElement.setAttribute('data-pbar', '1'); else document.documentElement.removeAttribute('data-pbar');
      refit();
    }
  }

  /* ---- the lists (docs/PROTOCOL.md, "Lists on the Music page"): the web player answers find and library with music_list
   * messages, its row pictures come as music_thumb. Everything in them is checked here; what is malformed is dropped. */
  var LIST_STATUS = ['loading', 'ok', 'none', 'failed', 'starting', 'signed_out'];
  var LIST_KIND = { song: 'Song', album: 'Album', playlist: 'Playlist', station: 'Station', artist: 'Artist' };
  var ITEM_OK = /^(songs|albums|playlists|stations|artists|library-songs|library-albums|library-playlists):[A-Za-z0-9._-]{1,80}$/;
  var TID_OK = /^[A-Za-z0-9._-]{1,64}$/;
  var THUMB_MAX = 120000;     // characters of a thumbnail data URL; the shell sends 120 px
  var THUMB_KEEP = 150;       // thumbnails kept in memory, the oldest leave first
  var LIST_SECS = 6, LIST_ROWS = 25, LIST_TEXT = 200;
  var ASK_STALE = 300000;     // a list this old (or an ask this old without an answer) is asked again when the page is opened
  var OPEN_GAP = 1500;        // the open command goes out at most this often
  var BUSY_MS = 6000;         // a tapped row shows it was heard for this long, or until the title changes
  var thumbs = Object.create(null);   // art id -> data URL
  var thumbIds = [];
  var ml = {
    msg: null,                // the latest valid music_list: {for, query, status, sections}
    seq: 0,                   // counts the messages, so the rows are rebuilt only for a new one
    ask: null,                // the last ask sent: {action: 'library'} or {action: 'find', query}
    askAt: 0, listAt: 0,      // when it was sent, and when an answer last came
    prev: '',                 // state.music.status at the last render
    openAt: 0,                // when open was last sent
    drawn: -1,                // seq of the message whose rows are in the page
    shown: null,              // what those rows are for: {f, q}
    busy: null                // the tapped row: {item, title, timer}
  };

  function cleanRow(r) {
    if (!isObj(r)) return null;
    var item = r.item, kind = r.kind, title = r.title, sub = r.sub, art = r.art_id;
    if (typeof item !== 'string' || !ITEM_OK.test(item)) return null;
    if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(LIST_KIND, kind)) return null;
    if (typeof title !== 'string' || !title.trim()) return null;
    if (sub !== undefined && sub !== null && typeof sub !== 'string') return null;
    return {
      item: item, kind: kind, title: title.trim().slice(0, LIST_TEXT), sub: str(sub).trim().slice(0, LIST_TEXT),
      art: typeof art === 'string' && TID_OK.test(art) ? art : ''
    };
  }
  function cleanSections(v) {
    var out = [], list = arr(v);
    for (var i = 0; i < list.length && i < LIST_SECS * 4 && out.length < LIST_SECS; i++) {
      var sec = list[i];
      if (!isObj(sec) || typeof sec.title !== 'string' || !sec.title.trim() || !Array.isArray(sec.items)) continue;
      var rows = [];
      for (var j = 0; j < sec.items.length && j < LIST_ROWS * 4 && rows.length < LIST_ROWS; j++) {
        var row = cleanRow(sec.items[j]);
        if (row) rows.push(row);
      }
      if (rows.length) out.push({ title: sec.title.trim().slice(0, 80), rows: rows });
    }
    return out;
  }
  function onMusicList(msg) {
    var f = msg.for, st = msg.status;
    if (f !== 'find' && f !== 'library') return;
    if (typeof st !== 'string' || LIST_STATUS.indexOf(st) < 0) return;
    var secs = st === 'ok' ? cleanSections(msg.sections) : [];
    if (st === 'ok' && !secs.length) st = 'none';
    ml.msg = { for: f, query: typeof msg.query === 'string' ? msg.query.trim().slice(0, LIST_TEXT) : '', status: st, sections: secs };
    ml.seq++;
    if (st === 'ok' || st === 'none' || st === 'failed') ml.listAt = Date.now();
    if (S) {
      var m = musicOf();
      if (m.browse && (mu.mode === 'loaded' || mu.mode === 'empty')) paintBrowse(m);
    }
  }
  function onMusicThumb(msg) {
    var id = msg.id, d = msg.data;
    if (typeof id !== 'string' || !TID_OK.test(id) || typeof d !== 'string') return;
    if (!(d.length <= THUMB_MAX && ART_OK.test(d))) return;
    if (!(id in thumbs)) {
      thumbIds.push(id);
      while (thumbIds.length > THUMB_KEEP) delete thumbs[thumbIds.shift()];
    }
    thumbs[id] = d;
    var boxes = $('muList').querySelectorAll('.mu-th[data-tid="' + id + '"]');
    for (var i = 0; i < boxes.length; i++) setThumb(boxes[i], d);
  }
  function setThumb(box, data) {
    var img = box.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = ''; img.draggable = false;
      img.addEventListener('load', function () { box.setAttribute('data-art', '1'); });
      img.addEventListener('error', function () { if (img.parentNode) box.removeChild(img); box.removeAttribute('data-art'); });
      box.appendChild(img);
    }
    if (img.getAttribute('src') !== data) img.src = data;
  }

  /* the search field sits under what is playing, or in the browser part when there is one */
  function placeFind(web) {
    var f = $('muFind'), to = web ? $('muFindSlot') : $('muBody');
    if (f.parentNode !== to) to.appendChild(f);
  }
  function sendAsk(a) {
    ml.ask = a;
    ml.askAt = Date.now();
    if (a.action === 'find') mcmd('find', { query: a.query }); else mcmd('library');
  }
  /* what the lists were last asked for: the search, while the field still holds it, otherwise the library */
  function lastAsk() {
    var q = $('muQ').value.trim();
    return ml.ask && ml.ask.action === 'find' && q && ml.ask.query === q ? { action: 'find', query: q } : { action: 'library' };
  }
  /* The page asks by itself, and only when the player is ready: when the page is opened without a recent list, and again
   * when the player becomes ready after starting or sign-in. The ask time is kept, so a render is never an ask by itself. */
  function askLists(m, web) {
    var was = ml.prev;
    ml.prev = m.browse ? m.status : '';
    if (!web || m.status !== 'ready') return;
    if (was === 'starting' || was === 'signed_out') { sendAsk(lastAsk()); return; }
    if (page === MUSIC_PAGE && Date.now() - Math.max(ml.askAt, ml.listAt) >= ASK_STALE) sendAsk(lastAsk());
  }
  var NOTE_NONE = 'Nothing here yet. Search for something to play.';
  /* what the browser part shows: rows, or one line (with at most one button) in their place */
  function browseView(m) {
    if (m.status === 'starting') return { note: 'Apple Music is starting. This takes about a minute after the hub restarts.' };
    if (m.status === 'signed_out') return { note: 'Sign in to Apple Music once and the hub plays from your library.', btn: 'Sign in to Apple Music', act: 'open' };
    var l = ml.msg;
    if (l) {
      if (l.status === 'ok') return { rows: true };
      if (l.status === 'loading') return { note: l.for === 'find' ? 'Looking...' : 'Loading your music...' };
      if (l.status === 'none') return { note: l.for === 'find' ? 'Nothing found for "' + l.query + '".' : NOTE_NONE };
      if (l.status === 'failed') return { note: 'Apple Music did not answer.', btn: 'Try again', act: 'retry' };
      if (l.status === 'starting' && m.status !== 'ready') return { note: 'Apple Music is starting. This takes about a minute after the hub restarts.' };
      if (l.status === 'signed_out' && m.status !== 'ready') return { note: 'Sign in to Apple Music once and the hub plays from your library.', btn: 'Sign in to Apple Music', act: 'open' };
    }
    /* no answer yet (or one that the state has outdated): the ask is on its way */
    return { note: m.status === 'ready' ? 'Loading your music...' : NOTE_NONE };
  }
  function paintBrowse(m) {
    var v = browseView(m), q = $('muQ').value;
    var clear = q !== '' || !!(ml.msg && ml.msg.for === 'find');
    if ($('muClear').hidden === clear) $('muClear').hidden = !clear;
    var box = $('muNoteBox'), list = $('muList');
    if (v.rows) {
      if (!box.hidden) box.hidden = true;
      if (list.hidden) list.hidden = false;
      if (ml.drawn !== ml.seq) drawRows();
      applyBusy();
      return;
    }
    if (!list.hidden) list.hidden = true;
    if (box.hidden) box.hidden = false;
    setText($('muNote'), v.note);
    var b = $('muNoteBtn');
    setText(b, v.btn || '');
    if (b.hidden === !!v.btn) b.hidden = !v.btn;
    setAttr(b, 'data-act', v.act || '');
  }
  function drawRows() {
    var list = $('muList'), l = ml.msg, prev = ml.drawn >= 0 && ml.shown, top = list.scrollTop;
    ml.drawn = ml.seq;
    var same = !!prev && prev.f === l.for && prev.q === l.query;
    ml.shown = { f: l.for, q: l.query };
    clear(list);
    var frag = document.createDocumentFragment();
    l.sections.forEach(function (sec) {
      frag.appendChild(el('div', 'mu-sec', sec.title));
      sec.rows.forEach(function (r) {
        var b = el('button', 'mu-row'), th = el('span', 'mu-th'), tx = el('span', 'mu-rt');
        b.type = 'button';
        b.setAttribute('data-item', r.item);
        var ph = el('span', 'mu-ph');
        ph.appendChild(icon(ICONS.note));
        th.appendChild(ph);
        if (r.art) {
          th.setAttribute('data-tid', r.art);
          if (typeof thumbs[r.art] === 'string') setThumb(th, thumbs[r.art]);
        }
        tx.appendChild(el('span', 'mu-rt-t', r.title));
        var sub = el('span', 'mu-rt-s', r.sub);
        if (!r.sub) sub.hidden = true;
        tx.appendChild(sub);
        b.appendChild(th); b.appendChild(tx);
        b.appendChild(el('span', 'mu-kind', LIST_KIND[r.kind]));
        frag.appendChild(b);
      });
    });
    list.appendChild(frag);
    list.scrollTop = same ? top : 0;
  }
  function applyBusy() {
    var rows = $('muList').querySelectorAll('.mu-row');
    for (var i = 0; i < rows.length; i++) {
      var on = !!ml.busy && rows[i].getAttribute('data-item') === ml.busy.item;
      if (on) { if (rows[i].getAttribute('data-busy') !== '1') rows[i].setAttribute('data-busy', '1'); }
      else if (rows[i].hasAttribute('data-busy')) rows[i].removeAttribute('data-busy');
    }
  }
  function clearBusy() {
    if (!ml.busy) return;
    clearTimeout(ml.busy.timer);
    ml.busy = null;
    applyBusy();
  }
  function tapRow(b) {
    if (b.getAttribute('data-busy') === '1') return;
    var item = b.getAttribute('data-item');
    if (!item) return;
    clearBusy();
    ml.busy = { item: item, title: musicOf().title, timer: setTimeout(clearBusy, BUSY_MS) };
    applyBusy();
    mcmd('play_item', { item: item });
  }
  /* open goes out at most once in 1.5 seconds, however many taps arrive */
  function openMusic() {
    var t = Date.now();
    if (t - ml.openAt < OPEN_GAP) return;
    ml.openAt = t;
    mcmd('open');
  }
  function submitFind() {
    var q = $('muQ').value.trim();
    if (!mu.browse) {
      $('muQ').value = '';
      if (!q) return;
      mcmd('search', { query: q });
      $('muQ').blur();
      return;
    }
    /* with lists the field keeps its words, so the results say what they are for; a search is always sent, the shell answers
     * "starting" or "signed out" when it cannot do it yet */
    $('muQ').value = q;
    if (!q) { paintBrowse(musicOf()); return; }
    sendAsk({ action: 'find', query: q });
    $('muQ').blur();
    paintBrowse(musicOf());
  }
  function clearFind() {
    $('muQ').value = '';
    ml.ask = { action: 'library' };
    if (ml.msg && ml.msg.for === 'find') ml.msg = null;
    if (musicOf().status === 'ready') sendAsk(ml.ask);
    paintBrowse(musicOf());
  }
  function retryAsk() {
    var l = ml.msg;
    sendAsk(l && l.for === 'find' && l.query ? { action: 'find', query: l.query } : { action: 'library' });
  }

  function initMusic() {
    var put = function (id, keys) { keys.forEach(function (k) { $(id).appendChild(icon(ICONS[k])); }); };
    put('muPrev', ['prev']); put('muNext', ['next']); put('pbNext', ['next']);
    put('muToggle', ['play', 'pause']); put('pbToggle', ['play', 'pause']);
    put('muVolI', ['announce']); put('muClear', ['x']);
  }

  /* ------------------------------------------------------------ settings */

  function feedOf(f) {
    if (typeof f === 'string') return { url: f, category: 'General' };
    var c = f && typeof f === 'object' ? f : {};
    return { url: str(c.url), category: validCat(c.category) };
  }

  function seedDraft(st) {
    var s = (st && st.settings) || {}, loc = s.location || {}, night = s.night || {};
    return {
      agents: arr(s.agents).map(function (a) {
        return { id: str(a.id), name: str(a.name), wake: arr(a.wake).map(str), color: safeColor(a.color), calendar: a.calendar !== false, permissions: permsOf(a.permissions) };
      }),
      location: { name: str(loc.name), lat: loc.lat === undefined || loc.lat === null ? '' : String(loc.lat), lon: loc.lon === undefined || loc.lon === null ? '' : String(loc.lon) },
      unit: s.unit === 'C' ? 'C' : 'F',
      calendars: arr(s.calendars).map(function (c) { return { name: str(c && c.name), url: str(c && c.url) }; }),
      news_feeds: arr(s.news_feeds).slice(0, MAX_FEEDS).map(feedOf),
      call_idle_s: s.call_idle_s === undefined || s.call_idle_s === null ? '20' : String(s.call_idle_s),
      mic_threshold: s.mic_threshold === undefined || s.mic_threshold === null ? '0' : String(s.mic_threshold),
      night: { start: str(night.start) || '22:00', end: str(night.end) || '06:00' },
      timezone: str(s.timezone),
      theme: s.theme === 'light' || s.theme === 'dark' ? s.theme : 'auto',
      calendar_sync: CAL_SYNC.some(function (o) { return o[0] === s.calendar_sync; }) ? s.calendar_sync : 'three_daily',
      voice_gain: clampGain(s.voice_gain),
      wake_sensitivity: clampSens(s.wake_sensitivity)
    };
  }

  /* what an agent may do (docs/PROTOCOL.md, "What an agent may do"): eight switches and the way it may start a
   * conversation; an older core that sends none means everything on (but the camera) and "ask" */
  var PERMS = [['screen', 'Change what is on screen'], ['views', 'Show its own views and Home tiles'],
    ['settings', 'Change hub settings'], ['handoff', 'Leave cards for the other assistant'],
    ['design', "Redesign the hub's look and layout"], ['music', 'Play and control music'],
    ['house', 'Control the house'], ['announce', 'Speak up with announcements'], ['camera', 'Use the camera']];
  var SPEAK = [['off', 'Never'], ['ask', 'Ask on screen first'], ['open', 'Open the microphone after a short warning']];
  function permsOf(p) {
    var q = isObj(p) ? p : {}, sf = 'ask';
    SPEAK.forEach(function (o) { if (q.speak_first === o[0]) sf = o[0]; });
    return { screen: q.screen !== false, views: q.views !== false, settings: q.settings !== false, handoff: q.handoff !== false, design: q.design !== false, music: q.music !== false,
      house: q.house !== false, announce: q.announce !== false, camera: q.camera === true, speak_first: sf };   // the camera is the one switch that is off unless state says it is on
  }
  /* wake_sensitivity: 1 (strict) to 5 (eager); an older core without it means 3, what it always did */
  function clampSens(v) { return Math.max(1, Math.min(5, Math.round(num(v, 3)))); }

  /* voice_gain: percent 30 to 100 in steps of 5; an older core without it means 70 */
  function clampGain(v) {
    var n = num(v, 70);
    return Math.max(30, Math.min(100, Math.round(n / 5) * 5));
  }

  function mkInput(o) {
    var i = document.createElement('input');
    i.type = o.type || 'text';
    i.value = o.value === undefined || o.value === null ? '' : o.value;
    if (o.id) i.id = o.id;
    if (o.ph) i.placeholder = o.ph;
    if (o.mode) i.setAttribute('inputmode', o.mode);
    if (o.cls) i.className = o.cls;
    if (o.label) i.setAttribute('aria-label', o.label);
    i.setAttribute('autocomplete', 'off');
    i.setAttribute('autocapitalize', 'off');
    i.setAttribute('autocorrect', 'off');
    i.spellcheck = false;
    if (o.on) i.addEventListener('input', function () { o.on(i.value); });
    return i;
  }
  function field(label, input, hint) {
    var w = el('label', 'field');
    w.appendChild(el('span', 'flabel', label));
    w.appendChild(input);
    if (hint) w.appendChild(el('span', 'hint-s', hint));
    return w;
  }
  function btn(text, cls, fn, id) {
    var b = el('button', 'btn' + (cls ? ' ' + cls : ''), text);
    b.type = 'button';
    if (id) b.id = id;
    if (fn) b.addEventListener('click', fn);
    return b;
  }
  /* a button that needs a second tap within 4 seconds */
  function twoTap(key, label, armedLabel, fn, id) {
    var b = btn(label, 'danger', null, id);
    b.addEventListener('click', function () {
      if (armed[key]) {
        clearTimeout(armed[key]); delete armed[key];
        b.textContent = label; b.classList.remove('armed');
        fn();
      } else {
        b.textContent = armedLabel; b.classList.add('armed');
        armed[key] = setTimeout(function () {
          delete armed[key]; b.textContent = label; b.classList.remove('armed');
        }, 4000);
      }
    });
    return b;
  }

  function buildSwatches(a, holder) {
    clear(holder);
    var list = SWATCHES.slice();
    if (list.map(function (c) { return c.toLowerCase(); }).indexOf(a.color.toLowerCase()) < 0) list.unshift(a.color);
    list.forEach(function (hex) {
      var b = el('button', 'swatch');
      b.type = 'button';
      b.style.setProperty('--sw', hex);
      b.setAttribute('aria-label', 'Color ' + hex);
      var on = hex.toLowerCase() === a.color.toLowerCase();
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) b.appendChild(icon(ICONS.check));
      b.addEventListener('click', function () { a.color = hex; buildSwatches(a, holder); });
      holder.appendChild(b);
    });
  }

  function buildAgentCard(a) {
    var card = el('div', 'agent-card');
    card.setAttribute('data-agent', a.id);
    card.style.setProperty('--c', a.color);
    var head = el('div', 'a-head');
    head.appendChild(el('div', 'a-title', agentName(a.id) || a.name));
    var chat = el('span', 'a-chat', 'main chat');
    chat.hidden = true;
    head.appendChild(chat);
    var st = el('span', 'a-status');
    st.appendChild(document.createElement('i'));
    st.appendChild(el('span', 'a-status-t'));
    head.appendChild(st);
    card.appendChild(head);
    card.appendChild(el('div', 'a-detail'));
    var slot = el('div', 'pair-slot');
    card.appendChild(slot);

    card.appendChild(field('Name', mkInput({ id: 'set-name-' + a.id, value: a.name, on: function (v) { a.name = v; } })));
    card.appendChild(field('Wake phrases', mkInput({ id: 'set-wake-' + a.id, value: a.wake.join(', '), ph: 'hey ' + (a.name || a.id).toLowerCase(), on: function (v) {
      a.wake = v.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    } }), 'Separate several phrases with commas.'));

    var sw = el('div', 'field');
    sw.appendChild(el('span', 'flabel', 'Color'));
    var holder = el('div', 'swatches');
    sw.appendChild(holder);
    buildSwatches(a, holder);
    card.appendChild(sw);

    /* this agent's owner's calendar: a draft switch, and a live line from state about how it is going */
    var csw = el('label', 'a-sw');
    var cst = el('span', 'a-sw-t');
    cst.id = 'cal-label-' + a.id;
    csw.appendChild(cst);
    var cb = document.createElement('input');
    cb.type = 'checkbox'; cb.id = 'set-cal-' + a.id;
    cb.setAttribute('role', 'switch');
    cb.checked = a.calendar !== false;
    cb.addEventListener('change', function () { a.calendar = cb.checked; });
    csw.appendChild(cb);
    card.appendChild(csw);
    var cline = el('div', 'hint-s a-cal-st');
    cline.id = 'cal-status-' + a.id;
    cline.hidden = true;
    card.appendChild(cline);

    /* what this agent may do: a switch each and one three-way choice, all draft fields */
    var ph = el('div', 'flabel a-perm-h', 'Permissions');
    card.appendChild(ph);
    PERMS.forEach(function (o) {
      var row = el('label', 'a-sw a-perm');
      row.appendChild(el('span', 'a-sw-t', o[1]));
      var pb = document.createElement('input');
      pb.type = 'checkbox'; pb.id = 'set-perm-' + a.id + '-' + o[0];
      pb.setAttribute('role', 'switch');
      pb.checked = o[0] === 'camera' ? a.permissions.camera === true : a.permissions[o[0]] !== false;
      pb.addEventListener('change', function () { a.permissions[o[0]] = pb.checked; });
      row.appendChild(pb);
      card.appendChild(row);
      if (o[0] === 'camera') card.appendChild(el('div', 'hint-s a-perm-note', 'Lets this assistant take a photo whenever it decides to. The screen always shows when it does.'));
    });
    var sf = el('div', 'a-speak');
    sf.setAttribute('role', 'radiogroup');
    sf.setAttribute('aria-labelledby', 'speak-h-' + a.id);
    var sh = el('div', 'flabel a-perm-h', 'Start a conversation');
    sh.id = 'speak-h-' + a.id;
    sf.appendChild(sh);
    SPEAK.forEach(function (o) {
      var r = el('button', 'a-rad');
      r.type = 'button'; r.id = 'set-speak-' + a.id + '-' + o[0];
      r.setAttribute('role', 'radio');
      r.setAttribute('aria-checked', a.permissions.speak_first === o[0] ? 'true' : 'false');
      r.appendChild(el('span', 'a-rad-t', o[1]));
      r.appendChild(el('span', 'a-rad-m'));
      r.addEventListener('click', function () {
        a.permissions.speak_first = o[0];
        sf.querySelectorAll('.a-rad').forEach(function (x) { x.setAttribute('aria-checked', x === r ? 'true' : 'false'); });
      });
      sf.appendChild(r);
    });
    card.appendChild(sf);

    var tokIn = mkInput({ id: 'set-token-' + a.id, type: 'password', ph: 'mgst_...', label: 'SDK token for ' + (a.name || a.id) });
    var tf = el('div', 'field');
    tf.appendChild(el('span', 'flabel', 'SDK token'));
    var tr = el('div', 'token-row');
    tr.appendChild(tokIn);
    tr.appendChild(btn('Save', 'sm', function () {
      var v = tokIn.value.trim();
      if (!v) { toast('Paste the SDK token first', 'error'); return; }
      send({ cmd: 'set_token', agent: a.id, token: v });
      tokIn.value = '';
    }, 'token-save-' + a.id));
    tf.appendChild(tr);
    card.appendChild(tf);
    var ok = el('div', 'token-ok');
    ok.appendChild(icon(ICONS.check));
    ok.appendChild(el('span', null, 'Token saved'));
    ok.hidden = true;
    card.appendChild(ok);

    var bs = el('div', 'a-btns');
    bs.appendChild(btn('Pair with Muse app', null, function () { send({ cmd: 'pair_start', agent: a.id }); }, 'pair-' + a.id));
    bs.appendChild(twoTap('unpair:' + a.id, 'Unpair', 'Tap again to confirm', function () { send({ cmd: 'unpair', agent: a.id }); }, 'unpair-' + a.id));
    bs.appendChild(btn('Import pairing', null, function () { send({ cmd: 'import_pairing', agent: a.id }); }, 'import-' + a.id));
    card.appendChild(bs);
    return card;
  }

  /* "Restore recommended feeds": the core replaces the feed list at once (not part of the draft); when the next
   * state brings different feeds, only the feed rows of the draft are refreshed from it */
  function feedsKey(list) { return JSON.stringify(arr(list).slice(0, MAX_FEEDS).map(feedOf)); }
  function restoreFeeds() {
    feedReset = feedsKey(S && S.settings && S.settings.news_feeds);
    send({ cmd: 'reset_news_feeds' });
  }
  function syncFeedReset() {
    if (feedReset === null || !draft) return;
    var list = S && S.settings && S.settings.news_feeds;
    if (feedsKey(list) === feedReset) return;
    feedReset = null;
    draft.news_feeds = arr(list).slice(0, MAX_FEEDS).map(feedOf);
    var holder = $('newsRows');
    if (holder) { buildFeedRows(holder); syncAddFeed(); }
  }

  function syncAddFeed() {
    var b = $('add-feed');
    if (b) b.disabled = draft.news_feeds.length >= MAX_FEEDS;
  }

  function buildCalRows(holder, list) {
    clear(holder);
    list.forEach(function (item, idx) {
      var row = el('div', 'row');
      row.appendChild(mkInput({ value: item.name, ph: 'Name', cls: 'r-name', label: 'Calendar name', on: function (v) { item.name = v; } }));
      row.appendChild(mkInput({ value: item.url, ph: 'Private ICS URL', mode: 'url', cls: 'r-url', label: 'Calendar ICS URL', on: function (v) { item.url = v; } }));
      var rm = btn('', 'sm icon', function () { list.splice(idx, 1); buildCalRows(holder, list); });
      rm.setAttribute('aria-label', 'Remove');
      rm.appendChild(icon(ICONS.x));
      row.appendChild(rm);
      holder.appendChild(row);
    });
  }

  function buildFeedRows(holder) {
    var list = draft.news_feeds;
    clear(holder);
    feedHealth = [];
    list.forEach(function (item, idx) {
      var row = el('div', 'row feed');
      var main = el('div', 'r-main');
      main.appendChild(mkInput({ value: item.url, ph: 'https://example.com/feed.xml', mode: 'url', cls: 'r-url', label: 'News feed URL', on: function (v) { item.url = v; updateFeedHealth(); } }));
      var fh = el('div', 'fh');
      main.appendChild(fh);
      feedHealth.push({ el: fh, item: item });
      row.appendChild(main);
      var sel = document.createElement('select');
      sel.className = 'r-cat';
      sel.setAttribute('aria-label', 'News category');
      CATS.forEach(function (c) {
        var o = document.createElement('option');
        o.value = c; o.textContent = c;
        sel.appendChild(o);
      });
      sel.value = item.category;
      sel.addEventListener('change', function () { item.category = validCat(sel.value); });
      row.appendChild(sel);
      var rm = btn('', 'sm icon', function () { list.splice(idx, 1); buildFeedRows(holder); syncAddFeed(); });
      rm.setAttribute('aria-label', 'Remove');
      rm.appendChild(icon(ICONS.x));
      row.appendChild(rm);
      holder.appendChild(row);
    });
    updateFeedHealth();
  }

  /* health of each saved feed, matched by url against state.news.sources; live, never part of the draft */
  function updateFeedHealth() {
    var src = S && S.news && S.news.sources;
    feedHealth.forEach(function (h) {
      var url = h.item.url.trim(), s = null, text = '', cls = 'fh';
      if (url && Array.isArray(src)) {
        for (var i = 0; i < src.length; i++) if (src[i] && str(src[i].url) === url) { s = src[i]; break; }
      }
      if (s) {
        if (s.ok === false) { text = 'not loading'; cls += ' bad'; }
        else { var n = Math.max(0, Math.round(num(s.count, 0))); text = 'ok, ' + n + (n === 1 ? ' headline' : ' headlines'); cls += ' ok'; }
      }
      if (h.el.className !== cls) h.el.className = cls;
      setText(h.el, text);
    });
  }

  /* The "Design" section: the design in force, a way back to the stock look, and the earlier designs. These act at once
   * (design_stock, design_restore) and are not part of the settings draft; the box follows live state. */
  var designSig = null;
  function updateDesignBox() {
    var box = $('designBox');
    if (!box) return;
    var d = curDesign(), hist = arr(S && S.design_history).filter(function (h) { return isObj(h) && str(h.id); }).slice(0, 10);
    var sig = agentsSig() + '#' + (d ? [d.id, d.name, d.by, d.note].join('~') : '') + '#' + hist.map(function (h) { return [h.id, h.name, h.by, h.ts].join('~'); }).join('|');
    if (sig === designSig) return;
    designSig = sig;
    clear(box);
    function by(id) {
      var ag = agentById(str(id)), s = el('span', 'ds-by ag-c', 'by ' + (ag ? str(ag.name || ag.id) : str(id)));
      if (ag) setAgentVars(s, ag.color);
      return s;
    }
    function once(b, fn) {
      b.addEventListener('click', function () {
        var all = box.querySelectorAll('button');
        for (var i = 0; i < all.length; i++) all[i].disabled = true;
        fn();
        setTimeout(function () { for (var j = 0; j < all.length; j++) all[j].disabled = all[j].getAttribute('data-keep') === '1'; }, 2500);
      });
    }
    var cur = el('div', 'ds-cur');
    if (d) {
      var top = el('div', 'ds-top');
      top.appendChild(el('b', 'ds-name', str(d.name).trim() || 'Untitled design'));
      if (str(d.by)) top.appendChild(by(d.by));
      cur.appendChild(top);
      if (str(d.note)) cur.appendChild(el('div', 'ds-note', str(d.note)));
    } else {
      cur.appendChild(el('b', 'ds-name', 'Stock look'));
      cur.appendChild(el('div', 'ds-note', "The hub's own look and layout."));
    }
    box.appendChild(cur);
    var stock = btn('Use the stock look', null, null, 'design-stock');
    stock.disabled = !d;
    if (!d) stock.setAttribute('data-keep', '1');
    once(stock, function () { send({ cmd: 'design_stock' }); });
    box.appendChild(stock);
    box.appendChild(el('div', 'flabel ds-h', 'Earlier designs'));
    if (!hist.length) box.appendChild(el('div', 'hint-s', 'Designs that are replaced are kept here.'));
    var list = el('div', 'ds-list');
    hist.forEach(function (h) {
      var row = el('div', 'ds-row'), main = el('div', 'ds-main');
      main.appendChild(el('div', 'ds-rname', str(h.name).trim() || 'Untitled design'));
      var sub = el('div', 'ds-sub');
      if (str(h.by)) { sub.appendChild(by(h.by)); sub.appendChild(document.createTextNode('  \u00b7  ')); }
      var when = el('span', 'when', rel(num(h.ts, nowMs())));
      when.setAttribute('data-ts', String(num(h.ts, nowMs())));
      sub.appendChild(when);
      main.appendChild(sub);
      row.appendChild(main);
      var use = btn('Use', 'sm', null, 'design-use-' + str(h.id).replace(/[^A-Za-z0-9_-]/g, ''));
      use.setAttribute('aria-label', 'Use ' + (str(h.name).trim() || 'this design'));
      once(use, function () { send({ cmd: 'design_restore', id: str(h.id) }); });
      row.appendChild(use);
      list.appendChild(row);
    });
    box.appendChild(list);
  }

  /* The "Live updates" section (docs/PROTOCOL.md, "Live updates"). state.live is untrusted: null, absent or anything that is not a
   * shape of it means no section at all. Its buttons and switch act at once (never through Save) and are not part of the settings
   * draft, so they work while the draft has changes. Texts are rewritten only when they differ, and the relative times follow the
   * minute tick. */
  var LIVE_STATES = ['factory', 'live', 'trying'];
  var LIVE_PROBLEMS = ['no_token', 'offline', 'refused', 'bad_bundle'];
  var LIVE_PROBLEM_TEXT = {
    no_token: 'No repository token on this tablet. Run tools/load-tokens.sh from the computer.',
    offline: 'Could not reach GitHub. It will try again.',
    refused: 'GitHub refused the token. Check that it can read this repository.',
    bad_bundle: 'The newest commit could not be used. See below.'
  };
  var liveCheckUntil = 0, liveActUntil = 0;
  function liveStr(v, n) { v = typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : ''; return v.length > n ? v.slice(0, n) : v; }
  function liveLine(v, n) { return liveStr(String(typeof v === 'string' ? v : '').split('\n')[0], n).trim(); }
  function liveSha(v) { v = typeof v === 'string' ? v.trim().slice(0, 40) : ''; return /^[0-9a-fA-F]{1,40}$/.test(v) ? v : ''; }
  function liveMs(v) { return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0; }
  function liveOf() {
    var l = S && S.live;
    if (!isObj(l)) return null;
    var st = LIVE_STATES.indexOf(l.state) >= 0 ? l.state : '';
    if (typeof l.enabled !== 'boolean' && !st) return null;
    var b = null;
    if (isObj(l.last_bad)) {
      b = { sha: liveSha(l.last_bad.sha), message: liveLine(l.last_bad.message, 120), author: liveLine(l.last_bad.author, 60), why: liveStr(l.last_bad.why, 300) };
      if (!b.sha && !b.message && !b.author && !b.why.trim()) b = null;
    }
    return {
      enabled: l.enabled === true, repo: liveLine(l.repo, 100), branch: liveLine(l.branch, 60), state: st || 'factory',
      sha: liveSha(l.sha), message: liveLine(l.message, 120), author: liveLine(l.author, 60), at_ms: liveMs(l.at_ms),
      previous: l.previous === true, checked_ms: liveMs(l.checked_ms),
      problem: LIVE_PROBLEMS.indexOf(l.problem) >= 0 ? l.problem : '', last_bad: b
    };
  }
  function liveAgo(ts) {
    var s = Math.max(0, (nowMs() - ts) / 1000);
    if (s < 45) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
    var h = Math.round(m / 60);
    if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
    var d = Math.round(h / 24);
    return d + (d === 1 ? ' day ago' : ' days ago');
  }
  function liveCan(action) {
    var L = liveOf();
    return !!L && (action === 'previous' ? L.previous : action === 'factory' ? L.state !== 'factory' : false);
  }
  function liveTexts(L) {
    var run, by = '', sha7 = L.sha.slice(0, 7);
    if (L.state === 'factory') run = 'Running the version installed on this tablet.';
    else {
      run = (L.state === 'trying' ? 'Trying' : 'Running') + (sha7 ? ' ' + sha7 : '') + (L.message ? ': ' + L.message : '');
      if (L.state === 'live') by = [L.author ? 'by ' + L.author : '', L.at_ms ? liveAgo(L.at_ms) : ''].filter(Boolean).join(', ');
    }
    var repo = L.enabled ? 'Following ' + (L.repo || 'the repository') + (L.branch ? ' (' + L.branch + ')' : '') : 'Not following the repository';
    var last = L.problem ? LIVE_PROBLEM_TEXT[L.problem] : (L.checked_ms ? 'Checked ' + liveAgo(L.checked_ms) : 'Not checked yet');
    var note = '', why = '', badSha = '';
    if (L.last_bad) {
      var bd = L.last_bad;
      note = 'Undone: ' + [bd.sha.slice(0, 7), bd.message ? '"' + bd.message + '"' : '', bd.author ? 'by ' + bd.author : ''].filter(Boolean).join(' ');
      why = bd.why;
      badSha = bd.sha.slice(0, 7);
    }
    return { run: run, by: by, repo: repo, last: last, note: note, why: why, sha: L.state === 'factory' ? '' : sha7, badSha: badSha };
  }
  function buildLiveSection() {
    var sec = el('div', 'lv');
    sec.id = 'liveSection';
    sec.appendChild(el('h3', 'set-h', 'Live updates'));
    var run = el('p', 'lv-line lv-main');
    run.id = 'live-run';
    run.appendChild(el('span', 'lv-t'));
    var mk = workMark('hs-work lv-work', 'Working');
    mk.hidden = true;
    run.appendChild(mk);
    sec.appendChild(run);
    var by = el('p', 'lv-sub'); by.id = 'live-by'; sec.appendChild(by);
    var repo = el('p', 'lv-line lv-gap'); repo.id = 'live-repo'; sec.appendChild(repo);
    var last = el('p', 'lv-line lv-gap'); last.id = 'live-last'; sec.appendChild(last);
    var note = el('div', 'lv-note');
    note.id = 'live-note';
    note.appendChild(el('p', 'lv-note-t')).id = 'live-note-t';
    note.appendChild(el('p', 'lv-why')).id = 'live-note-why';
    sec.appendChild(note);
    var bar = el('div', 'lv-btns');
    bar.appendChild(btn('Check now', null, liveCheck, 'live-btn-check'));
    bar.appendChild(btn('Previous version', null, function () { openLiveSure('previous'); }, 'live-btn-previous'));
    bar.appendChild(btn('Factory version', null, function () { openLiveSure('factory'); }, 'live-btn-factory'));
    sec.appendChild(bar);
    var row = el('label', 'a-sw lv-sw');
    row.appendChild(el('span', 'a-sw-t', 'Follow the repository'));
    var sw = document.createElement('input');
    sw.type = 'checkbox'; sw.id = 'live-follow';
    sw.setAttribute('role', 'switch');
    sw.addEventListener('change', function () { send({ cmd: 'live', action: sw.checked ? 'enable' : 'disable' }); });
    row.appendChild(sw);
    sec.appendChild(row);
    return sec;
  }
  /* the section comes and goes with state.live; the texts and the buttons follow it in place (no rebuild, so a tap is never lost) */
  function updateLiveBox() {
    if (!settingsOpen) return;
    var L = liveOf(), sec = $('liveSection');
    if (!L) { if (sec) sec.parentNode.removeChild(sec); return; }
    if (!sec) {
      var after = $('designBox'), body = $('sheetBody');
      sec = buildLiveSection();
      body.insertBefore(sec, after ? after.nextSibling : body.firstChild);
    }
    var t = liveTexts(L), now = Date.now();
    function hide(id, h) { var n = $(id); if (n.hidden !== h) n.hidden = h; }
    setTextMono(sec.querySelector('.lv-t'), t.run, t.sha);
    var wk = sec.querySelector('.lv-work');
    if (wk.hidden !== (L.state !== 'trying')) wk.hidden = L.state !== 'trying';
    setText($('live-by'), t.by); hide('live-by', !t.by);
    setText($('live-repo'), t.repo);
    setText($('live-last'), t.last);
    setTextMono($('live-note-t'), t.note, t.badSha); setText($('live-note-why'), t.why);
    hide('live-note-why', !t.why);
    hide('live-note', !t.note && !t.why);
    function off(id, v) { var n = $(id); if (n.disabled !== v) n.disabled = v; }
    off('live-btn-check', L.problem === 'no_token' || now < liveCheckUntil);
    hide('live-btn-previous', !L.previous);
    hide('live-btn-factory', L.state === 'factory');
    off('live-btn-previous', now < liveActUntil); off('live-btn-factory', now < liveActUntil);
    var sw = $('live-follow');
    if (sw.checked !== L.enabled) sw.checked = L.enabled;
  }
  /* a button that was just used rests for 3 seconds */
  function liveRest() { setTimeout(updateLiveBox, 3050); }
  function liveCheck() {
    var L = liveOf();
    if (!L || L.problem === 'no_token' || Date.now() < liveCheckUntil) return;
    liveCheckUntil = Date.now() + 3000;
    send({ cmd: 'live', action: 'check' });
    updateLiveBox(); liveRest();
  }
  function openLiveSure(action) {
    if (!liveCan(action)) return;
    hs.sure = { live: action };
    setText($('sureT'), action === 'previous' ? 'Go back to the previous version?' : 'Go back to the version installed on this tablet?');
    paintSureNote('The hub restarts. A newer commit will be followed again.');
    setText($('sureYes'), 'Go back');
    $('houseSure').hidden = false;
    $('sureNo').focus();
  }
  function liveGo(action) {
    if (!liveCan(action) || Date.now() < liveActUntil) return;
    liveActUntil = Date.now() + 3000;
    send({ cmd: 'live', action: action });
    updateLiveBox(); liveRest();
  }

  function buildSettings() {
    var body = $('sheetBody');
    clear(body);
    body.appendChild(el('h3', 'set-h', 'Design'));
    var dbox = el('div', 'ds');
    dbox.id = 'designBox';
    body.appendChild(dbox);
    designSig = null;
    updateDesignBox();
    updateLiveBox();
    body.appendChild(el('h3', 'set-h', 'Assistants'));
    var grid = el('div', 'agent-grid');
    draft.agents.forEach(function (a) { grid.appendChild(buildAgentCard(a)); });
    body.appendChild(grid);

    body.appendChild(el('h3', 'set-h', 'Look and voice'));
    var tf = el('div', 'field');
    tf.appendChild(el('span', 'flabel', 'Theme'));
    var tseg = el('div', 'seg');
    [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].forEach(function (o) {
      var b = el('button', null, o[1]);
      b.type = 'button'; b.id = 'set-theme-' + o[0];
      b.setAttribute('aria-pressed', draft.theme === o[0] ? 'true' : 'false');
      b.addEventListener('click', function () {
        draft.theme = o[0];
        tseg.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
      });
      tseg.appendChild(b);
    });
    tf.appendChild(tseg);
    tf.appendChild(el('span', 'hint-s', 'Auto is light by day and dark in the evening.'));
    body.appendChild(tf);
    var vf = el('div', 'field');
    var vh = el('div', 'vol-h');
    vh.appendChild(el('span', 'flabel', 'Voice level'));
    var vval = el('span', 'vol-val', draft.voice_gain + '%');
    vval.id = 'set-voice-val';
    vh.appendChild(vval);
    vf.appendChild(vh);
    var vr = document.createElement('input');
    vr.type = 'range'; vr.id = 'set-voice'; vr.min = '30'; vr.max = '100'; vr.step = '5';
    vr.value = String(draft.voice_gain);
    vr.setAttribute('aria-label', 'Voice level');
    vr.addEventListener('input', function () {
      draft.voice_gain = clampGain(vr.value);
      vval.textContent = draft.voice_gain + '%';
    });
    vf.appendChild(vr);
    vf.appendChild(el('span', 'hint-s', 'How loud the assistants speak, before the tablet volume.'));
    body.appendChild(vf);

    body.appendChild(el('h3', 'set-h', 'Microphone'));
    var wf = el('div', 'field');
    var wh = el('div', 'vol-h');
    wh.appendChild(el('span', 'flabel', 'Wake word sensitivity'));
    var wval = el('span', 'vol-val', String(draft.wake_sensitivity));
    wval.id = 'set-wake-sens-val';
    wh.appendChild(wval);
    wf.appendChild(wh);
    var wr = document.createElement('input');
    wr.type = 'range'; wr.id = 'set-wake-sens'; wr.min = '1'; wr.max = '5'; wr.step = '1';
    wr.value = String(draft.wake_sensitivity);
    wr.setAttribute('aria-label', 'Wake word sensitivity');
    wr.addEventListener('input', function () {
      draft.wake_sensitivity = clampSens(wr.value);
      wval.textContent = String(draft.wake_sensitivity);
    });
    wf.appendChild(wr);
    var ends = el('div', 'range-ends');
    ends.appendChild(el('span', null, 'Strict'));
    ends.appendChild(el('span', null, 'Eager'));
    wf.appendChild(ends);
    wf.appendChild(el('span', 'hint-s', 'Lower it if the hub wakes when nobody called it. Raise it if you have to repeat yourself.'));
    body.appendChild(wf);

    body.appendChild(el('h3', 'set-h', 'Location and units'));
    var three = el('div', 'three');
    three.appendChild(field('Location name', mkInput({ id: 'set-loc-name', value: draft.location.name, on: function (v) { draft.location.name = v; } })));
    three.appendChild(field('Latitude', mkInput({ id: 'set-lat', value: draft.location.lat, mode: 'decimal', on: function (v) { draft.location.lat = v; } })));
    three.appendChild(field('Longitude', mkInput({ id: 'set-lon', value: draft.location.lon, mode: 'decimal', on: function (v) { draft.location.lon = v; } })));
    body.appendChild(three);
    var uf = el('div', 'field');
    uf.appendChild(el('span', 'flabel', 'Temperature unit'));
    var seg = el('div', 'seg');
    ['F', 'C'].forEach(function (u) {
      var b = el('button', null, '°' + u);
      b.type = 'button'; b.id = 'set-unit-' + u;
      b.setAttribute('aria-pressed', draft.unit === u ? 'true' : 'false');
      b.addEventListener('click', function () {
        draft.unit = u;
        seg.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
      });
      seg.appendChild(b);
    });
    uf.appendChild(seg);
    body.appendChild(uf);

    var cf = el('div', 'field');
    cf.appendChild(el('span', 'flabel', 'Ask the assistants for calendars'));
    var cseg = el('div', 'seg');
    CAL_SYNC.forEach(function (o) {
      var b = el('button', null, o[1]);
      b.type = 'button'; b.id = 'set-calsync-' + o[0];
      b.setAttribute('aria-pressed', draft.calendar_sync === o[0] ? 'true' : 'false');
      b.addEventListener('click', function () {
        draft.calendar_sync = o[0];
        cseg.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
      });
      cseg.appendChild(b);
    });
    cf.appendChild(cseg);
    cf.appendChild(el('span', 'hint-s', 'Each request shows up as a message from the assistant on its owner\'s phone. The hub never asks during the night hours. Refresh data always asks.'));
    body.appendChild(cf);

    body.appendChild(el('h3', 'set-h', 'Calendar links'));
    body.appendChild(el('p', 'hint-s', 'Optional. Paste a private iCal address to add a calendar that is not connected to an assistant.'));
    var calHolder = el('div'); calHolder.id = 'calRows';
    body.appendChild(calHolder);
    buildCalRows(calHolder, draft.calendars);
    body.appendChild(btn('Add calendar', 'sm', function () {
      draft.calendars.push({ name: '', url: '' });
      buildCalRows(calHolder, draft.calendars);
      var inputs = calHolder.querySelectorAll('input.r-name');
      if (inputs.length) inputs[inputs.length - 1].focus();
    }, 'add-cal'));

    body.appendChild(el('h3', 'set-h', 'News feeds'));
    var newsHolder = el('div'); newsHolder.id = 'newsRows';
    body.appendChild(newsHolder);
    buildFeedRows(newsHolder);
    var tools = el('div', 'feed-tools');
    tools.appendChild(btn('Add feed', 'sm', function () {
      if (draft.news_feeds.length >= MAX_FEEDS) return;
      draft.news_feeds.push({ url: '', category: 'General' });
      buildFeedRows(newsHolder);
      syncAddFeed();
      var inputs = newsHolder.querySelectorAll('input.r-url');
      if (inputs.length) inputs[inputs.length - 1].focus();
    }, 'add-feed'));
    tools.appendChild(twoTap('reset-feeds', 'Restore recommended feeds', 'Tap again to restore', restoreFeeds, 'reset-feeds'));
    body.appendChild(tools);
    body.appendChild(el('span', 'hint-s', 'Up to ' + MAX_FEEDS + ' feeds. Each one is filed under the category you pick. Restoring replaces the list at once.'));
    syncAddFeed();

    body.appendChild(el('h3', 'set-h', 'Calls, microphone and night'));
    var two = el('div', 'two');
    two.appendChild(field('Call idle seconds', mkInput({ id: 'set-idle', value: draft.call_idle_s, mode: 'numeric', on: function (v) { draft.call_idle_s = v; } }), 'The call ends after this much silence.'));
    two.appendChild(field('Mic threshold', mkInput({ id: 'set-mic', value: draft.mic_threshold, mode: 'decimal', on: function (v) { draft.mic_threshold = v; } }), '0 uses the automatic level.'));
    two.appendChild(field('Night starts', mkInput({ id: 'set-night-start', type: 'time', value: draft.night.start, on: function (v) { draft.night.start = v; } })));
    two.appendChild(field('Night ends', mkInput({ id: 'set-night-end', type: 'time', value: draft.night.end, on: function (v) { draft.night.end = v; } })));
    body.appendChild(two);
    body.appendChild(field('Timezone', mkInput({ id: 'set-tz', value: draft.timezone, ph: 'Europe/London', on: function (v) { draft.timezone = v; } })));

    updateSettingsLive();
  }

  /* the sentence under an agent's calendar switch, from live state (never the draft); nothing when off or unknown */
  function agentCalLine(a) {
    var c = a && a.calendar;
    if (!c || typeof c !== 'object') return '';
    var name = str(a.name).trim() || slotName(str(a.id));
    switch (c.status) {
      case 'ok':
        var n = Math.max(0, Math.round(num(c.count, 0))), up = num(c.updated, 0);
        return n + (n === 1 ? ' event' : ' events') + (up > 0 ? ', updated ' + rel(up) : '');
      case 'waiting': return 'Asking ' + name + ' for the calendar';
      case 'no_access': return name + ' has no calendar connected. Connect one in the Muse app, then tap Refresh data.';
      case 'unanswered': return name + ' did not answer. The hub will ask again.';
      case 'offline': return name + ' is not connected';
      default: return '';
    }
  }
  function updateAgentCalLines() {
    var cards = document.querySelectorAll('#sheetBody .agent-card');
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute('data-agent'), a = agentById(id);
      var lab = cards[i].querySelector('.a-sw-t'), line = cards[i].querySelector('.a-cal-st');
      if (!lab || !line) continue;
      var name = a && str(a.name).trim() ? str(a.name).trim() : (agentName(id) || slotName(id));
      setText(lab, 'Show ' + name + "'s calendar");
      var t = agentCalLine(a);
      if (line.hidden === !!t) line.hidden = !t;
      setText(line, t);
    }
  }

  /* Update only the dynamic bits (status, pairing, token flag, feed health). Never touches draft inputs. */
  function updateSettingsLive() {
    if (!settingsOpen) return;
    syncFeedReset();
    var cards = document.querySelectorAll('#sheetBody .agent-card');
    var pairing = S && S.pairing;
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i], id = card.getAttribute('data-agent');
      var a = agentById(id) || { id: id, status: 'offline', detail: '' };
      var status = STATUS_LABEL[a.status] ? a.status : 'offline';
      var stEl = card.querySelector('.a-status');
      stEl.className = 'a-status st-' + status;
      stEl.querySelector('.a-status-t').textContent = STATUS_LABEL[status] === 'Set up' ? 'Not paired' : STATUS_LABEL[status];
      card.querySelector('.a-detail').textContent = str(a.detail);
      card.querySelector('.token-ok').hidden = !a.has_token;
      card.querySelector('.a-chat').hidden = a.chat !== 'main';
      var mine = pairing && pairing.agent === id;
      card.querySelector('#pair-' + cssId(id)).disabled = !!pairing;
      card.querySelector('#unpair-' + cssId(id)).disabled = status === 'unpaired' && !a.has_token;
      var slot = card.querySelector('.pair-slot');
      clear(slot);
      if (mine) slot.appendChild(buildPairPanel(pairing, a));
    }
    updateAgentCalLines();
    updateFeedHealth();
    updateDesignBox();
    updateLiveBox();
    tickPair();
  }
  function cssId(id) { return String(id).replace(/[^A-Za-z0-9_-]/g, '\\$&'); }

  var STEPS = { open: 'Waiting for the Muse app to connect', connected: 'Connected, finishing setup', verifying: 'Verifying the pairing', failed: 'Pairing did not work' };
  function buildPairPanel(p, a) {
    var panel = el('div', 'pair-panel');
    panel.id = 'pairPanel';
    var ble = str(p.ble_name) || str(a.ble_name);
    var line = el('p');
    line.appendChild(document.createTextNode('In the Muse app: Settings > Devices > turn on Developer mode > Add Device > choose '));
    line.appendChild(el('b', null, ble));
    panel.appendChild(line);
    var row = el('div', 'pair-row');
    var cnt = el('div', 'pair-count');
    cnt.setAttribute('data-ends', String(num(p.ends, 0)));
    row.appendChild(cnt);
    var step = str(p.step) === 'failed' ? 'failed' : (STEPS[p.step] ? p.step : 'open');
    var stp = el('div', 'pair-step' + (step === 'failed' ? ' failed' : ''), STEPS[step] + (str(p.detail) ? ': ' + str(p.detail) : ''));
    row.appendChild(stp);
    row.appendChild(btn('Cancel', 'sm', function () { send({ cmd: 'pair_cancel' }); }, 'pair-cancel'));
    panel.appendChild(row);
    return panel;
  }
  function tickPair() {
    var c = document.querySelector('#sheetBody .pair-count');
    if (!c) return;
    var left = Number(c.getAttribute('data-ends')) - Date.now();
    var t = fmtCountdown(Math.max(0, left));
    if (c.textContent !== t) c.textContent = t;
  }

  function collectSettings() {
    var d = draft, errs = [];
    /* a location may be left unset, or given by name alone (the hub looks it up); coordinates, when given, come in pairs */
    var latS = String(d.location.lat).trim(), lonS = String(d.location.lon).trim();
    var lat = latS === '' ? null : parseFloat(latS), lon = lonS === '' ? null : parseFloat(lonS);
    if ((lat === null) !== (lon === null)) errs.push('Give both latitude and longitude, or leave both empty.');
    else if (lat !== null) {
      if (!isFinite(lat) || lat < -90 || lat > 90) errs.push('Latitude must be a number from -90 to 90.');
      if (!isFinite(lon) || lon < -180 || lon > 180) errs.push('Longitude must be a number from -180 to 180.');
    }
    var idle = parseInt(d.call_idle_s, 10);
    if (!isFinite(idle) || idle < 8 || idle > 120) errs.push('Call idle seconds must be between 8 and 120.');
    var mic = parseFloat(d.mic_threshold);
    if (!isFinite(mic) || mic < 0) errs.push('Mic threshold must be 0 or more.');
    if (hhmm(d.night.start) === null || hhmm(d.night.end) === null) errs.push('Night hours need a start and an end time.');
    if (!str(d.timezone).trim()) errs.push('Timezone is required, for example Europe/London.');
    if (errs.length) return { errors: errs };
    return {
      settings: {
        agents: d.agents.map(function (a) {
          var name = a.name.trim() || slotName(a.id);
          var wake = a.wake.length ? a.wake : ['hey ' + name.toLowerCase()];
          var pm = a.permissions;
          return { id: a.id, name: name, wake: wake, color: a.color, calendar: a.calendar !== false,
            permissions: { screen: pm.screen, views: pm.views, settings: pm.settings, handoff: pm.handoff, design: pm.design, music: pm.music,
              house: pm.house, announce: pm.announce, camera: pm.camera, speak_first: pm.speak_first } };
        }),
        location: { name: d.location.name.trim(), lat: lat, lon: lon },
        unit: d.unit,
        calendars: d.calendars.filter(function (c) { return c.url.trim(); }).map(function (c) {
          return { name: c.name.trim() || 'Calendar', url: c.url.trim() };
        }),
        news_feeds: d.news_feeds.map(function (f) { return { url: f.url.trim(), category: validCat(f.category) }; })
          .filter(function (f) { return f.url; }).slice(0, MAX_FEEDS),
        call_idle_s: idle,
        mic_threshold: mic,
        night: { start: d.night.start, end: d.night.end },
        timezone: d.timezone.trim(),
        voice_gain: clampGain(d.voice_gain),
        wake_sensitivity: clampSens(d.wake_sensitivity),
        calendar_sync: d.calendar_sync,
        theme: d.theme
      }
    };
  }

  function showErr(list) {
    var e = $('setErr');
    e.hidden = !list || !list.length;
    e.textContent = list ? list.join(' ') : '';
  }

  function openSettings() {
    if (!S) return;
    draft = seedDraft(S);
    feedReset = null;
    settingsOpen = true;
    showErr(null);
    $('settings').hidden = false;
    buildSettings();
    draftBase = collectSettings().settings || null;     // before anything is edited
    $('sheetBody').scrollTop = 0;
    reportUi();
  }
  function closeSettings() {
    if (hs.sure && hs.sure.live) closeSure();
    settingsOpen = false;
    draft = null;
    feedReset = null;
    feedHealth = [];
    Object.keys(armed).forEach(function (k) { clearTimeout(armed[k]); delete armed[k]; });
    $('settings').hidden = true;
    clear($('sheetBody'));
    reportUi();
  }

  /* ------------------------------------------------------------ the house design */

  /* docs/PROTOCOL.md, "The house design". state.design is untrusted. Whatever reaches a style is checked here first: custom
   * property names come from a list, colors are #RRGGBB or rgba(), numbers are range-checked, enums and the font stack are
   * matched against what the protocol allows. Anything else is ignored. The look is set on #dash (the wrapper of the rail and
   * the pages), never on the root, so the overlays keep the hub's own styling. */

  var LOOK_COLORS = ['--page', '--surface', '--surface-raised', '--well', '--field', '--ink', '--ink-2', '--ink-3', '--hairline', '--hairline-2',
    '--accent', '--on-accent', '--press', '--toast-bg', '--toast-ink', '--idle'];
  var RGBA = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d{1,3}|1\.0{1,3})\s*\)$/;
  var TRIPLE = /^\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*$/;
  var STACKS = ['Georgia, "Noto Serif", "Droid Serif", serif', '"Roboto Mono", "Droid Sans Mono", monospace',
    '"Roboto Condensed", sans-serif-condensed, "Arial Narrow", sans-serif'];
  var DENSITY = { airy: 1.25, regular: 1, compact: 0.8 };
  var CORNERS = { sharp: [2, 4], soft: [8, 16], round: [14, 28] };
  var MOTION = { none: 0, calm: 1, lively: 1.5 };
  var BACKDROPS = ['none', 'gradient', 'glow'];
  var SPACE = [4, 8, 12, 16, 24, 32, 48, 64];
  var COLS = 12, ROWS = 8;
  var customs = [];           // the design's pages: {id, title, layout}
  var pagesKey = null;        // what the pager and rail were last built for
  var lookKey = null;         // what the look was last applied from
  var lookNames = [];         // the custom properties the look set on #dash
  var grids = {};             // 'home' or a page id -> {el, key, items}
  var homeShown = false;      // Home draws the designed grid
  var chipKey = '';

  function curDesign() {
    var d = S && S.design;
    return isObj(d) && str(d.id) ? d : null;
  }
  function plain(s) { return String(s).replace(/\s+/g, ' ').trim(); }
  function stockStack() { return plain(getComputedStyle(document.documentElement).getPropertyValue('--font')); }
  function okColor(v) {
    if (typeof v !== 'string') return null;
    if (HEX.test(v)) return v;
    var m = RGBA.exec(v);
    return m && +m[1] <= 255 && +m[2] <= 255 && +m[3] <= 255 ? v : null;
  }
  function pick(v, list, d) { return typeof v === 'string' && list.indexOf(v) >= 0 ? v : d; }

  /* design.look as values that are safe to apply, or null when the design sets no look */
  function lookOf(d) {
    var lk = d && isObj(d.look) ? d.look : null;
    if (!lk) return null;
    var out = { vars: {}, base: pick(lk.base, ['light', 'dark'], ''), k: 1, density: pick(lk.density, Object.keys(DENSITY), 'regular'),
      corners: pick(lk.corners, Object.keys(CORNERS), 'soft'), motion: pick(lk.motion, Object.keys(MOTION), 'calm'), bd: '', kind: 'none' };
    var v = isObj(lk.vars) ? lk.vars : {};
    Object.keys(v).forEach(function (name) {
      var val = v[name], c;
      if (LOOK_COLORS.indexOf(name) >= 0) { c = okColor(val); if (c) out.vars[name] = c; }
      else if (name === '--accent-rgb') {
        c = typeof val === 'string' ? TRIPLE.exec(val) : null;
        if (c && +c[1] <= 255 && +c[2] <= 255 && +c[3] <= 255) out.vars[name] = +c[1] + ', ' + +c[2] + ', ' + +c[3];
      } else if (name === '--font') {
        if (typeof val === 'string' && (STACKS.indexOf(plain(val)) >= 0 || plain(val) === stockStack())) out.vars[name] = plain(val);
      } else if (name === '--w-clock') {
        c = Number(val);
        if (typeof val !== 'boolean' && val !== '' && val !== null && isFinite(c) && c >= 100 && c <= 900) out.vars[name] = String(Math.round(c));
      }
    });
    var sc = Number(lk.scale);
    if (lk.scale !== null && lk.scale !== '' && typeof lk.scale !== 'boolean' && isFinite(sc)) out.k = Math.round(Math.max(0.9, Math.min(1.15, sc)) * 100) / 100;
    var b = isObj(lk.backdrop) ? lk.backdrop : {};
    var kind = pick(b.kind, BACKDROPS, 'none'), col = okHex(arr(b.colors)[0]);
    if (kind !== 'none' && col) { out.kind = kind; out.bd = col; }
    return out;
  }
  function okHex(c) { return typeof c === 'string' && HEX.test(c) ? c : ''; }

  /* put the look on #dash, or take all of it off again; the night view never wears a design */
  function applyLook() {
    var dash = $('dash'), L = curTheme === 'night' ? null : lookOf(curDesign());
    var key = L ? JSON.stringify(L) : '';
    if (key === lookKey) return;
    lookKey = key;
    lookNames.forEach(function (n) { dash.style.removeProperty(n); });
    lookNames = [];
    ['data-look', 'data-theme', 'data-backdrop', 'data-motion'].forEach(function (a) { dash.removeAttribute(a); });
    if (!L) { if (!dash.getAttribute('style')) dash.removeAttribute('style'); return; }
    function put(n, v) { dash.style.setProperty(n, v); lookNames.push(n); }
    Object.keys(L.vars).forEach(function (n) { put(n, L.vars[n]); });
    put('--k', String(L.k));
    var d = DENSITY[L.density], r = CORNERS[L.corners], m = MOTION[L.motion];
    put('--d', String(d));
    SPACE.forEach(function (px, i) { put('--s' + (i + 1), (Math.round(px * d * 100) / 100) + 'px'); });
    put('--r1', r[0] + 'px');
    put('--r2', r[1] + 'px');
    put('--dur', Math.round(220 * m) + 'ms');
    put('--dur-press', Math.round(120 * m) + 'ms');
    dash.setAttribute('data-look', '1');
    if (L.base) dash.setAttribute('data-theme', L.base);
    if (L.motion === 'none') dash.setAttribute('data-motion', 'none');
    if (L.kind !== 'none') { put('--bd', L.bd); dash.setAttribute('data-backdrop', L.kind); }
  }

  /* ---- the pages of the design: after Weather in the pager, one rail entry each */

  var PAGE_ICON = SV + '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/></svg>';

  function pagesOf(d) {
    var out = [], seen = {};
    arr(d && d.pages).forEach(function (p) {
      if (!isObj(p) || !str(p.id) || seen[str(p.id)] || out.length >= 3) return;
      seen[str(p.id)] = 1;
      out.push({ id: str(p.id), title: str(p.title).trim() || 'Page', layout: arr(p.layout) });
    });
    return out;
  }
  /* where the pages of the design start in the track: after the six pages, and after the House page while there is one */
  function cbase() { return PAGES.length + (houseOn ? 1 : 0); }
  function customIdx(id) {
    for (var i = 0; i < customs.length; i++) if (customs[i].id === id) return cbase() + i;
    return -1;
  }
  function onCustom() { return page >= cbase() && page < VIEW_PAGE; }

  function buildRailCustoms() {
    var box = $('railNav'), old = box.querySelectorAll('.rc'), i, anchor = box.querySelector('.rv');
    for (i = 0; i < old.length; i++) box.removeChild(old[i]);
    customs.forEach(function (c, k) {
      var b = el('button', 'ri rc');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('data-page', String(cbase() + k));
      b.setAttribute('data-custom', c.id);
      b.setAttribute('aria-label', c.title);
      b.appendChild(icon(PAGE_ICON));
      b.appendChild(el('span', 'ri-l', c.title));
      box.insertBefore(b, anchor);
    });
  }

  /* the House page's entry in the rail: after Music, present while the page is */
  function buildRailHouse() {
    var box = $('railNav'), old = box.querySelector('.rh');
    if (old) box.removeChild(old);
    if (!houseOn) return;
    var b = el('button', 'ri rh');
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('data-page', String(HOUSE_PAGE));
    b.setAttribute('data-name', 'house');
    b.appendChild(icon(ICONS.bulb));
    b.appendChild(el('span', 'ri-l', 'House'));
    box.insertBefore(b, box.querySelector('.rc, .rv'));
  }

  /* keep the pager and the rail in line with design.pages and with the House page (there while state.house lists something);
   * when the page on screen is gone, go Home */
  function syncPages(d) {
    var list = pagesOf(d), hon = houseShown(), key = list.map(function (p) { return p.id + '~' + p.title; }).join('|') + '#' + (hon ? 'h' : '');
    var wasId = onCustom() ? customs[page - cbase()].id : '', wasView = page === VIEW_PAGE, wasHouse = houseOn && page === HOUSE_PAGE;
    customs = list;
    if (key === pagesKey) return;
    pagesKey = key;
    if (hon !== houseOn) {
      houseOn = hon;
      if (hon) {
        delete sigs.house; delete sigs.hsScenes; delete sigs.hsSetup;
        track.insertBefore(houseSection(), $('pgMusic').nextSibling);
      } else if (hs.sec && hs.sec.parentNode) track.removeChild(hs.sec);
    }
    var secs = track.querySelectorAll('.pg-custom'), i;
    for (i = 0; i < secs.length; i++) { delete grids[secs[i].getAttribute('data-id')]; track.removeChild(secs[i]); }
    list.forEach(function (c) {
      var sec = el('section', 'page pg-custom');
      sec.setAttribute('data-name', 'custom');
      sec.setAttribute('data-id', c.id);
      sec.setAttribute('aria-label', c.title);
      var g = el('div', 'dg');
      sec.appendChild(g);
      track.insertBefore(sec, $('pgView'));
      grids[c.id] = { el: g, key: null, items: [] };
      g._g = grids[c.id];
      wireGo(sec);
    });
    VIEW_PAGE = cbase() + list.length;
    buildRailHouse();
    buildRailCustoms();
    if (wasHouse && !hon) goTo(0, true);
    else if (wasId) { var at = customIdx(wasId); if (at < 0) goTo(0, true); else goTo(at, true); }
    else if (wasView) goTo(VIEW_PAGE, true);
    else updateRail();
  }

  /* tappable regions on a page of the design go where their data-go says, as on Home */
  function wireGo(sec) {
    sec.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.x')) return;
      var g = e.target.closest ? e.target.closest('[data-go]') : null;
      if (g && curTheme !== 'night') goTo(Number(g.getAttribute('data-go')));
    });
    sec.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.hasAttribute && e.target.hasAttribute('data-go') && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.target.click(); }
    });
  }

  /* ---- widgets: a 12 by 8 grid; every widget draws the same data as the page it comes from, fitted to its cell */

  var W = {};                 // widget type -> {box, ref: [w, h] in widget units, go, sig(spec), build(it), fit(it, w, h, wu, pad)}
  var WIDGET_BLOCKS = ['heading', 'text', 'table', 'figures', 'progress', 'countdown'];

  function whole(v, lo, hi) { var n = Number(v); return typeof v !== 'boolean' && v !== '' && v !== null && n === Math.floor(n) && n >= lo && n <= hi ? n : 0; }

  /* the widgets of a layout that can be drawn: a known type, whole numbers on the grid, no overlap; in reading order */
  function validLayout(layout) {
    var out = [], taken = {};
    arr(layout).forEach(function (sp, idx) {
      if (!isObj(sp) || !Object.prototype.hasOwnProperty.call(W, str(sp.widget))) return;
      var col = whole(sp.col, 1, COLS), row = whole(sp.row, 1, ROWS), w = whole(sp.w, 1, COLS), h = whole(sp.h, 1, ROWS);
      if (!col || !row || !w || !h || col + w - 1 > COLS || row + h - 1 > ROWS) return;
      var o = isObj(sp.options) ? sp.options : {}, x, y, hit = false;
      if (sp.widget === 'block' && !(isObj(o.block) && WIDGET_BLOCKS.indexOf(o.block.type) >= 0 && usable(o.block))) return;
      for (x = col; x < col + w && !hit; x++) for (y = row; y < row + h; y++) if (taken[x + ',' + y]) { hit = true; break; }
      if (hit) return;
      for (x = col; x < col + w; x++) for (y = row; y < row + h; y++) taken[x + ',' + y] = 1;
      out.push({ id: str(sp.id) || ('w' + idx), widget: str(sp.widget), col: col, row: row, w: w, h: h, options: o });
    });
    return out.sort(function (a, b) { return a.row - b.row || a.col - b.col; });
  }

  /* ---- sizing: each widget measures its cell and derives its own unit, since Chrome 100 has no container queries */

  function unitPx() {
    var p = $('uProbe');
    if (!p) { p = el('i', 'u-probe'); p.id = 'uProbe'; p.setAttribute('aria-hidden', 'true'); $('dash').appendChild(p); }
    return p.getBoundingClientRect().width || 10;
  }
  function radiusPx() { return parseFloat(getComputedStyle($('dash')).getPropertyValue('--r2')) || 16; }
  function overflowing(n) { return n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1; }
  function unhide(kids) { for (var i = 0; i < kids.length; i++) if (kids[i].hidden) kids[i].hidden = false; }
  /* hide trailing children until the list fits; at least `keep` stay; returns how many were hidden */
  function trimTail(lst, keep) {
    var kids = lst.children, n = kids.length, vis = n;
    unhide(kids);
    while (vis > keep && overflowing(lst)) { vis--; kids[vis].hidden = true; }
    return n - vis;
  }
  /* keep only the children of the first row of a wrapping grid */
  function firstRow(lst) {
    var kids = lst.children, i, top;
    unhide(kids);
    if (!kids.length) return;
    top = kids[0].offsetTop;
    for (i = 1; i < kids.length; i++) if (kids[i].offsetTop > top + 2) kids[i].hidden = true;
  }
  /* parts marked data-opt give way, the highest number first, until the widget fits */
  function fitOpt(n) {
    var o = Array.prototype.slice.call(n.querySelectorAll('[data-opt]')), i;
    o.forEach(function (x) { x.hidden = false; });
    o.sort(function (a, b) { return Number(b.getAttribute('data-opt')) - Number(a.getAttribute('data-opt')); });
    for (i = 0; i < o.length && overflowing(n); i++) o[i].hidden = true;
  }
  function setMore(head, n) {
    var m = head && head.querySelector('.sh-more');
    if (!m) return;
    m.hidden = n <= 0 || head.hidden;
    setText(m, n > 0 ? n + ' more' : '');
  }
  function wHead(title) {
    var h = el('div', 'sh');
    h.appendChild(el('span', 'sh-t', title));
    var m = el('span', 'sh-more');
    m.hidden = true;
    h.appendChild(m);
    return h;
  }
  function wQuiet(title, sub) {
    var q = el('div', 'quiet wq');
    q.appendChild(el('b', null, title));
    if (sub) q.appendChild(el('span', null, sub));
    return q;
  }
  /* A list widget: all rows, then fewer (at least one). When even one does not fit, the heading gives way, and then the
   * rows lose their small print a step at a time (classes s1 to s6 on the list, cumulative, defined per widget in the stylesheet). */
  function fitStack(it) {
    var n = it.el, head = n.querySelector('.sh'), lst = n.querySelector('.wl');
    if (!lst) return;
    var foot = n.querySelector('.wm');
    if (!foot) { foot = el('div', 'wm'); n.appendChild(foot); }
    var kids = lst.children, k, j, hid = 0, cfg = [[0, 0], [1, 0], [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6]];
    lst.hidden = false;
    lst.classList.remove('cut');
    for (k = 0; k < cfg.length; k++) {
      if (head) head.hidden = !!cfg[k][0];
      for (j = 1; j <= 6; j++) lst.classList.toggle('s' + j, j <= cfg[k][1]);
      foot.hidden = true;
      hid = trimTail(lst, 1);
      /* with the heading gone the count of what is left out moves to the foot */
      if (hid > 0 && head && head.hidden) { foot.hidden = false; setText(foot, hid + ' more'); hid = trimTail(lst, 1); setText(foot, hid + ' more'); }
      if (!overflowing(lst)) break;
      /* the last resort in a cell that is only one row high: the rows without their count */
      if (k === cfg.length - 1 && !foot.hidden) { foot.hidden = true; hid = trimTail(lst, 1); }
    }
    if (overflowing(lst)) { lst.hidden = true; foot.hidden = true; if (head) head.hidden = false; hid = kids.length; }
    lst.classList.toggle('cut', hid > 0 && kids.length - hid >= 2);
    setMore(head, hid);
  }
  /* the largest size, from hi down to lo, at which node fits in host (the size is node's --fs) */
  function fitFont(node, host, hi, lo) {
    var fs = Math.max(lo, Math.round(hi));
    node.style.setProperty('--fs', fs + 'px');
    while (fs > lo && overflowing(host)) { fs = Math.max(lo, Math.floor(fs * 0.92)); node.style.setProperty('--fs', fs + 'px'); }
    return fs;
  }
  /* as many lines of text as fit in host, and an ellipsis after them */
  function fitLines(node, host, max) {
    var n = max;
    node.style.setProperty('-webkit-line-clamp', String(n));
    while (n > 1 && overflowing(host)) { n--; node.style.setProperty('-webkit-line-clamp', String(n)); }
  }

  /* ---- clock and date */

  W.clock = {
    box: false, ref: [26, 9],
    sig: function (sp) { return sp.options.seconds === true ? 's' : 'm'; },
    build: function (it) {
      var secs = it.spec.options.seconds === true, c = el('div', 'clock'), inn = el('span', 'wc-in'), t = el('span', 'wc-t');
      t.appendChild(el('span', 'wc-h', '--'));
      t.appendChild(el('span', 'colon', ':'));
      t.appendChild(el('span', 'wc-m', '--'));
      if (secs) {
        var s = el('span', 'wc-s');
        s.appendChild(el('span', 'colon', ':'));
        s.appendChild(el('span', 'wc-ss', '--'));
        t.appendChild(s);
      }
      inn.appendChild(t);
      inn.appendChild(el('span', 'ap', ''));
      inn.appendChild(el('i', 'wc-b'));      // sits on the baseline, so the script can see where the digits stand
      c.appendChild(inn);
      it.el.appendChild(c);
      it.el.setAttribute('role', 'timer');
      it.el.setAttribute('aria-label', 'Time');
      tickDesign();
    },
    fit: function (it, w, h) {
      var inn = it.el.querySelector('.wc-in'), n = it.el;
      /* measure the widest the time gets (two digits each, with am or pm), then take the largest size that fits the cell */
      var h0 = n.querySelector('.wc-h'), m0 = n.querySelector('.wc-m'), s0 = n.querySelector('.wc-ss'), a0 = n.querySelector('.ap');
      setText(h0, '88'); setText(m0, '88'); if (s0) setText(s0, '88'); setText(a0, 'PM');
      n.style.setProperty('--t-clock', '100px');
      n.style.setProperty('--t3', '24px');
      var ratio = Math.max(1, inn.getBoundingClientRect().width) / 100;
      var fs = Math.max(20, Math.floor(Math.min(w * 0.97 / ratio, h * 0.88)));
      n.style.setProperty('--t-clock', fs + 'px');
      n.style.setProperty('--t3', Math.round(fs * 0.24) + 'px');
      tickDesign();
      placeClock(n);
    }
  };
  /* Where the ink of a run of glyphs sits in the face in use, from canvas metrics: how far it rises above and falls below
   * the baseline and how far its left edge is from where the text starts. */
  var inkCx = null;
  function inkMetrics(node, fs, text) {
    try {
      inkCx = inkCx || document.createElement('canvas').getContext('2d');
      var cs = getComputedStyle(node);
      inkCx.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + fs + 'px ' + cs.fontFamily;
      var m = inkCx.measureText(text);
      return { asc: m.actualBoundingBoxAscent, desc: m.actualBoundingBoxDescent, left: -m.actualBoundingBoxLeft, adv: m.width };
    } catch (e) { return null; }
  }
  /* The digits are what the eye sees: put their ink in the middle of the cell, and start it at the cell's left edge (the date
   * line below starts there too, see W.date). */
  function placeClock(n) {
    var c = n.querySelector('.clock'), t = n.querySelector('.wc-t'), b = n.querySelector('.wc-b'), h = n.querySelector('.wc-h');
    if (!c || !t || !b || !h) return;
    var first = (h.textContent || '8').charAt(0);
    c.style.transform = '';
    var fs = parseFloat(getComputedStyle(t).fontSize), all = inkMetrics(t, fs, '0123456789'), one = inkMetrics(t, fs, first);
    n._fc = first;
    if (!all || !one) return;
    /* the clock sets tabular digits, which the canvas does not: a tabular digit is centred in a wider cell, so its ink starts further in */
    var tn = h.firstChild;
    if (tn && tn.nodeType === 3) {
      var rg = document.createRange();
      rg.setStart(tn, 0); rg.setEnd(tn, 1);
      one.left += (rg.getBoundingClientRect().width - (parseFloat(getComputedStyle(t).letterSpacing) || 0) - one.adv) / 2;
    }
    var box = n.getBoundingClientRect(), mid = b.getBoundingClientRect().bottom - (all.asc - all.desc) / 2;
    c.style.transform = 'translate(' + (-one.left).toFixed(1) + 'px,' + (box.top + box.height / 2 - mid).toFixed(1) + 'px)';
  }
  function clockText(n, d) {
    var p = clockParts(d), s = n.querySelector('.wc-ss');
    setText(n.querySelector('.wc-h'), p.h);
    setText(n.querySelector('.wc-m'), p.m);
    if (s) setText(s, pad(d.getSeconds()));
    setText(n.querySelector('.ap'), p.ap);
  }
  function tickDesign() {
    var cs = document.querySelectorAll('.w-clock'), d = new Date(nowMs());
    for (var i = 0; i < cs.length; i++) if (cs[i].querySelector('.wc-in')) {
      clockText(cs[i], d);
      /* the hour's first digit decides the left bearing: when it changes (12 to 1) the clock steps back to the edge */
      if (cs[i]._fc !== undefined && cs[i]._fc !== (cs[i].querySelector('.wc-h').textContent || '8').charAt(0)) placeClock(cs[i]);
    }
  }

  W.date = {
    box: false, ref: [22, 5],
    sig: function () { return String(startOfDay(nowMs())); },
    build: function (it) {
      var d = new Date(nowMs()), c = el('div', 'wd');
      c.appendChild(el('span', 'wd-w', d.toLocaleDateString('en-US', { weekday: 'long' })));
      c.appendChild(el('span', 'wd-d', d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })));
      it.el.appendChild(c);
    },
    fit: function (it, w, h, wu) {
      var c = it.el.querySelector('.wd'), a = c.firstChild, b = c.lastChild, cap = unitPx() * 5.5;
      c.classList.remove('two');
      c.style.setProperty('--fs', '100px');
      var wa = a.getBoundingClientRect().width, wb = b.getBoundingClientRect().width;
      /* one line, or two stacked: whichever allows the larger type */
      var one = Math.min(w * 0.97 / ((wa + wb) / 100 + 0.32), h * 0.8), two = Math.min(w * 0.97 / (Math.max(wa, wb) / 100), h * 0.43);
      var fs = Math.max(14, Math.floor(Math.min(cap, Math.max(one, two))));
      c.classList.toggle('two', two > one);
      c.style.setProperty('--fs', fs + 'px');
      /* the ink of the first letter starts at the cell's left edge, where the clock's digits start */
      var m = inkMetrics(a, fs, str(a.textContent).charAt(0));
      c.style.transform = m ? 'translateX(' + (-m.left).toFixed(1) + 'px)' : '';
    }
  };

  /* ---- weather */

  W.weather = {
    box: true, ref: [26, 8], go: 4,
    sig: function (sp) { return JSON.stringify([S && S.weather || null, sp.options.detail]); },
    build: function (it) {
      var n = it.el, w = S && S.weather, o = it.spec.options;
      var detail = o.detail === 'hours' || o.detail === 'days' ? o.detail : 'now';
      if (!isObj(w)) {
        var e = el('div', 'wx-empty');
        e.appendChild(el('b', null, 'Weather is on its way'));
        e.appendChild(el('span', null, 'Set your location in Settings'));
        n.appendChild(e);
        return;
      }
      var unit = w.unit === 'C' ? 'C' : 'F', isDay = w.is_day !== false;
      var top = el('div', 'wxw-top');
      top.appendChild(wxIcon(w.code, isDay));
      var temp = el('div', 'wx-temp', Math.round(num(w.temp, 0)) + '°');
      temp.appendChild(el('small', null, unit));
      top.appendChild(temp);
      var meta = el('div', 'wx-meta');
      meta.appendChild(el('div', 'wx-sum', str(w.summary)));
      var hl1 = el('div', 'wx-hl');
      hl1.appendChild(document.createTextNode('H '));
      hl1.appendChild(el('b', null, Math.round(num(w.high, 0)) + '°'));
      hl1.appendChild(document.createTextNode('  L '));
      hl1.appendChild(el('b', null, Math.round(num(w.low, 0)) + '°'));
      meta.appendChild(hl1);
      var sr = num(w.sunrise, 0), ss = num(w.sunset, 0);
      if (detail === 'now' && sr > 0 && ss > 0) {
        var sun = el('div', 'wx-sun', 'Sunrise ' + fmtTime(sr) + '   Sunset ' + fmtTime(ss));
        sun.setAttribute('data-opt', '2');
        meta.appendChild(sun);
      }
      if (str(w.location)) {
        var loc = el('div', 'wx-loc', str(w.location));
        loc.setAttribute('data-opt', '3');
        meta.appendChild(loc);
      }
      top.appendChild(meta);
      n.appendChild(top);
      var strip = null;
      if (detail === 'hours') {
        strip = el('div', 'wxw-fore hourly');
        arr(w.hourly).slice(0, 8).forEach(function (h) {
          var hr = new Date(num(h.ts, 0)).getHours();
          strip.appendChild(fcItem(fmtHour(num(h.ts, 0)), h.code, hr >= 6 && hr < 19, Math.round(num(h.temp, 0)) + '°'));
        });
      } else if (detail === 'days') {
        strip = el('div', 'wxw-fore daily');
        var nowD = nowMs();
        arr(w.daily).slice(0, 5).forEach(function (d) {
          var ts = num(d.ts, 0);
          var label = dayDiff(ts, nowD) === 0 ? 'Today' : new Date(ts).toLocaleDateString('en-US', { weekday: 'short' });
          strip.appendChild(fcItem(label, d.code, true, Math.round(num(d.high, 0)) + '°', Math.round(num(d.low, 0)) + '°'));
        });
      }
      if (strip && strip.children.length) { strip.setAttribute('data-opt', '1'); n.appendChild(strip); }
    },
    /* the forecast is what the cell is for: shrink the unit a step at a time before it gives way (the sun times and the place go first);
     * when the line of highs and lows still does not fit across, the icon makes room */
    fit: function (it, w, h, wu) {
      var n = it.el, strip = n.querySelector('.wxw-fore'), top = n.querySelector('.wxw-top'), hl = n.querySelector('.wx-hl'), sum = n.querySelector('.wx-sum'), steps = [1, 0.9, 0.8, 0.72], i, m, ok = false;
      if (!top) {
        /* no weather yet: the line that says why, and the one that says what to do only when the cell has room for it */
        var q = n.querySelector('.wx-empty span');
        if (q) { q.hidden = false; if (overflowing(n)) q.hidden = true; }
        return;
      }
      var across = function () { return !hl || hl.scrollWidth <= hl.clientWidth + 1; };
      /* the sunrise and sunset line is one line that must not run on into the card's padding (the card itself would not notice it) */
      var sun = n.querySelector('.wx-sun'), sunFits = function () { return !sun || sun.hidden || sun.scrollWidth <= sun.clientWidth + 1; };
      var whole = function () { return !sum || (sum.scrollHeight <= sum.clientHeight + 1 && sum.scrollWidth <= sum.clientWidth + 1); };
      top.firstChild.hidden = false;
      /* at each size the summary and the highs and lows first sit beside the temperature, then (m = 1) under it, so a narrow cell
       * wraps the words rather than cutting them */
      for (i = 0; i < steps.length && !ok; i++) {
        for (m = 0; m < 2 && !ok; m++) {
          top.classList.toggle('stack', m === 1);
          n.style.setProperty('--wu', Math.round(wu * steps[i] * 10) / 10 + 'px');
          if (strip) { strip.hidden = false; firstRow(strip); }
          fitOpt(n);
          ok = (!strip || !strip.hidden) && across() && whole() && !overflowing(n) && sunFits();
        }
      }
      /* nothing fits whole: the smallest size with the words beside the temperature, the summary ending in an ellipsis */
      if (!ok) {
        top.classList.remove('stack');
        n.style.setProperty('--wu', Math.round(wu * steps[steps.length - 1] * 10) / 10 + 'px');
        if (strip) { strip.hidden = false; firstRow(strip); }
        fitOpt(n);
      }
      if (!across()) { top.firstChild.hidden = true; fitOpt(n); }
      if (!sunFits()) sun.hidden = true;
    }
  };

  /* ---- today, the week, cards, timers, tiles */

  function todayModel() {
    var evs = normEvents(), cal = (S && S.calendar) || {}, now = nowMs();
    var setup = calendarsEmpty(evs) ? calSetupLine() : '', t = todayRows(evs, now);
    var shown = t.rows.slice(0, 8);
    var extra = !t.later && shown.length && shown.length === t.rows.length && shown.length < 6 ? t.ahead.slice(0, 6 - shown.length) : [];
    var sig = [t.later ? 1 : 0, t.rows.length, setup, str(cal.error), startOfDay(now)].concat(shown.map(evSig), ['+'], extra.map(evSig)).join('|');
    return { t: t, shown: shown, extra: extra, setup: setup, err: str(cal.error), now: now, sig: sig };
  }
  W.today = {
    box: true, ref: [30, 14], go: 1,
    sig: function () { return todayModel().sig; },
    build: function (it) {
      var n = it.el, m = todayModel(), head = wHead(m.t.later && m.t.rows.length ? 'Coming up' : 'Today');
      n.appendChild(head);
      it.info = { total: m.t.rows.length, shown: m.shown.length };
      if (!m.shown.length) {
        n.appendChild(wQuiet(m.setup ? 'No calendars yet' : (m.err ? 'Calendar could not load' : 'Nothing coming up'), m.setup));
        return;
      }
      var list = el('div', 'e-list');
      m.shown.forEach(function (x) { list.appendChild(eventRow(x, m.t.later, m.now)); });
      if (m.extra.length) {
        list.appendChild(el('div', 'e-next', 'Coming up'));
        m.extra.forEach(function (x) { list.appendChild(eventRow(x, true, m.now)); });
      }
      n.appendChild(list);
    },
    /* The unit steps down (1, .85, .72) until three events show, or as many as exist; at each size the gaps first close a little before
     * a row is left out. The slack that is left is shared between the rows that stay. */
    fit: function (it, w, h, wu) {
      var list = it.el.querySelector('.e-list');
      if (!list) return;
      var steps = [1, 0.85, 0.72], rows = list.querySelectorAll('.e').length, want = Math.min(3, rows), best = 0, bestN = -1, k;
      var hidden = function () { return list.querySelectorAll('[hidden]').length; };
      var shown = function () { return list.querySelectorAll('.e:not([hidden])').length; };
      var at = function (step) {
        it.el.style.setProperty('--wu', Math.round(wu * steps[step] * 10) / 10 + 'px');
        list.classList.remove('cut', 'tight');
        fitToday(it.el, it.info);
        var was = hidden();
        if (was > 0) {
          list.classList.add('tight');
          fitToday(it.el, it.info);
          if (hidden() >= was) { list.classList.remove('tight'); fitToday(it.el, it.info); }
        }
      };
      for (k = 0; k < steps.length; k++) {
        at(k);
        if (shown() > bestN) { bestN = shown(); best = k; }
        if (shown() >= want) break;
      }
      if (k === steps.length || best !== k) at(best);
      /* two rows or more with some left out: the slack is shared between the ones that stay rather than left at the bottom */
      list.classList.toggle('cut', hidden() > 0 && list.children.length - hidden() >= 2);
    }
  };

  /* how much wider than the stock face the face in use sets a word (a day column has to hold the words of an event) */
  var factors = {};
  function fontFactor(node) {
    var fam = getComputedStyle(node).fontFamily;
    if (factors[fam] !== undefined) return factors[fam];
    var f = 1;
    try {
      var cx = document.createElement('canvas').getContext('2d'), w = function (face) { cx.font = '100px ' + face; return cx.measureText('Rehearsal Parent').width; };
      f = Math.max(1, Math.min(1.4, w(fam) / w(stockStack())));
    } catch (e) { f = 1; }
    factors[fam] = f;
    return f;
  }
  W.week = {
    box: true, ref: [52, 30],
    sig: function () {
      var cal = (S && S.calendar) || {};
      return [startOfDay(nowMs()), str(cal.error)].concat(normEvents().map(evSig)).join('|');
    },
    build: function (it) {
      var wv = el('div', 'wk'), head = el('div', 'wk-head'), ad = el('div', 'wk-allday'), sc = el('div', 'wk-scroll'), body = el('div', 'wk-body');
      sc.appendChild(body); wv.appendChild(head); wv.appendChild(ad); wv.appendChild(sc);
      it.el.appendChild(wv);
      it.wk = { wv: wv, head: head, ad: ad, body: body, sc: sc };
      it.nd = 0;
      sc.addEventListener('scroll', function () {
        if (!it.wkRaf) it.wkRaf = requestAnimationFrame(function () { it.wkRaf = 0; wkEdges(it.wk); });
      }, { passive: true });
    },
    fit: function (it, w, h, wu, pad) {
      var nd = Math.max(2, Math.min(7, Math.floor((w - 2 * pad - wu * 6) / (wu * 9 * fontFactor(it.el)))));
      var sc = it.wk.sc;
      if (nd === it.nd && it.wkSig === it.sig) {
        wkFitBlocks(it.wk);
        if (sc.clientHeight !== it.wkCh) { it.wkCh = sc.clientHeight; sc.scrollTop = wkClean(it.wk, sc.scrollTop); }     // the cell changed height
        wkEdges(it.wk);
        return;
      }
      var evs = normEvents(), today0 = startOfDay(nowMs()), first = !it.nd;
      it.nd = nd; it.wkSig = it.sig;
      buildWeek(evs, today0, nd, 0, it.wk);
      wkFitBlocks(it.wk);
      it.wkCh = sc.clientHeight;
      sc.scrollTop = wkClean(it.wk, first ? wkTarget(evs, today0, it.wk.body) : sc.scrollTop);
      wkEdges(it.wk);
    }
  };
  /* a line (an event's title or time, an hour label) that the top or the bottom edge of the view would cut through is not shown,
   * so the view shows whole lines only, as it scrolls too */
  function wkEdges(p) {
    var r = p.sc.getBoundingClientRect(), top = r.top + p.sc.clientTop, bot = top + p.sc.clientHeight;
    Array.prototype.forEach.call(p.body.querySelectorAll('.evb-t, .evb-s, .wk-hl'), function (e) {
      if (!e.getClientRects().length) return;
      var b = e.getBoundingClientRect(), v = (b.top < top - 0.5 && b.bottom > top + 0.5) || (b.top < bot - 0.5 && b.bottom > bot + 0.5) ? 'hidden' : '';
      if (e.style.visibility !== v) e.style.visibility = v;
    });
  }
  /* An event block of the widget's week shows what fits it: the title in full and the time under it, else the title alone, else
   * fewer lines of it; a line is never cut by the bottom of its block. */
  function wkFitBlocks(p) {
    Array.prototype.forEach.call(p.body.querySelectorAll('.evb'), function (b) {
      var inn = b.firstChild, t = inn.querySelector('.evb-t'), s = inn.querySelector('.evb-s'), k = b.classList.contains('short') ? 1 : 3;
      var cut = function () { return inn.scrollHeight > inn.clientHeight + 1; };
      t.style.removeProperty('-webkit-line-clamp');
      s.hidden = false;
      if (!cut()) return;
      s.hidden = true;
      while (k > 1 && cut()) { k--; t.style.setProperty('-webkit-line-clamp', String(k)); }
    });
  }
  /* The scroll position nearest to `want` (within three hours) at which neither edge of the view cuts through a line of an event
   * (its title or its time) or an hour label; a block may run on past the edge, its words may not be cut. When every position
   * cuts something, the nearest one with the fewest cuts. */
  function wkClean(p, want) {
    var sc = p.sc, body = p.body, ch = sc.clientHeight, max = Math.max(0, body.scrollHeight - ch), hr = body.scrollHeight / 24;
    want = Math.max(0, Math.min(max, want));
    if (ch <= 0) return want;
    var base = body.getBoundingClientRect().top, spans = [], best = want, bestN = 1e9, st, k, n;
    Array.prototype.forEach.call(body.querySelectorAll('.evb-t, .evb-s, .wk-hl'), function (e) { if (!e.getClientRects().length) return; var b = e.getBoundingClientRect(); spans.push([b.top - base, b.bottom - base]); });
    var cands = [want];
    for (k = 1; k <= 24; k++) { cands.push(want + k * hr / 8, want - k * hr / 8); }
    cands.forEach(function (c) {
      st = Math.max(0, Math.min(max, c));
      n = 0;
      spans.forEach(function (x) { if ((x[0] < st - 0.5 && x[1] > st + 0.5) || (x[0] < st + ch - 0.5 && x[1] > st + ch + 0.5)) n++; });
      if (n < bestN || (n === bestN && Math.abs(st - want) < Math.abs(best - want) - 0.5)) { bestN = n; best = st; }
    });
    return best;
  }

  function cardsList(o) {
    var ag = str(o.agent);
    return feedItems().filter(function (f) { return !ag || str(f.agent) === ag; });
  }
  W.cards = {
    box: true, ref: [30, 16],
    sig: function (sp) { return agentsSig() + '#' + JSON.stringify(opt) + '#' + cardsList(sp.options).map(feedSig).join('|'); },
    click: function (e) {
      var b = e.target.closest ? e.target.closest('.x') : null;
      if (b) send({ cmd: 'dismiss', id: b.getAttribute('data-id') });
    },
    build: function (it) {
      var n = it.el, o = it.spec.options, list = cardsList(o), now = nowMs(), ag = str(o.agent) ? agentById(str(o.agent)) : null;
      n.appendChild(wHead(ag ? str(ag.name || ag.id) + "'s cards" : 'Cards'));
      if (!list.length) { n.appendChild(wQuiet('Nothing here yet', 'Cards from your assistants show up here.')); return; }
      var lst = el('div', 'wl');
      list.forEach(function (f) { lst.appendChild(cardNode(f, now)); });
      n.appendChild(lst);
    },
    fit: fitStack
  };

  function timersSorted() {
    return arr(S && S.timers).filter(isObj).slice().sort(function (a, b) { return num(a.ends, 0) - num(b.ends, 0); });
  }
  function timersSig() { return agentsSig() + '#' + timersSorted().map(function (t) { return [t.id, t.label, t.ends, t.agent].join('~'); }).join('|'); }
  W.timers = {
    box: true, ref: [26, 7],
    sig: timersSig,
    click: function (e) {
      var b = e.target.closest ? e.target.closest('.x') : null;
      if (b) send({ cmd: 'cancel_timer', id: b.getAttribute('data-id') });
    },
    build: function (it) {
      var n = it.el, list = timersSorted();
      /* no timer running, no timers cell: it stays out of the way until one starts */
      if (!list.length) { n.style.display = 'none'; return; }
      n.style.display = '';
      n.appendChild(wHead('Timers'));
      var lst = el('div', 'wl');
      list.forEach(function (t) { lst.appendChild(timerRow(t, false)); });
      n.appendChild(lst);
      tickTimers();
    },
    fit: fitStack
  };

  W.tiles = {
    box: true, ref: [26, 9],
    sig: function () { return agentsSig() + '#' + tilesList().map(function (t) { return [t.agent, t.slot, t.title, t.value, t.detail].join('~'); }).join('|'); },
    build: function (it) {
      var n = it.el, list = tilesList();
      n.appendChild(wHead('At a glance'));
      if (!list.length) { n.appendChild(wQuiet('No tiles yet')); return; }
      var lst = el('div', 'wl gl-grid');
      list.forEach(function (t) { lst.appendChild(tileNode(t)); });
      n.appendChild(lst);
    },
    fit: fitStack
  };

  /* ---- headline, news, note */

  W.headline = {
    box: false, ref: [40, 7],
    sig: function () { var n = newsSorted()[0]; return n ? itemKey(n) + '|' + linkOf(n) : '#' + arr(S && S.settings && S.settings.news_feeds).length; },
    build: function (it) {
      var n0 = newsSorted()[0], n = it.el, row = el('div', 'hl-row');
      var main = el('button', 'hl-main'), meta = el('span', 'hl-meta'), title = el('span', 'hl-title');
      main.type = 'button';
      if (n0) {
        var ts = num(n0.ts, 0), age = el('span', 'hl-age nage', newsAge(ts));
        age.setAttribute('data-ts', String(ts));
        meta.appendChild(el('span', 'hl-src', str(n0.source) || 'News'));
        meta.appendChild(age);
        title.textContent = str(n0.title);
        var link = linkOf(n0);
        main.addEventListener('click', function (e) {
          if (!wasTap(e)) return;
          if (link && openArticle(link)) return;
          if (curTheme !== 'night') goTo(3);
        });
      } else {
        meta.appendChild(el('span', 'hl-src', 'News'));
        title.textContent = arr(S && S.settings && S.settings.news_feeds).length ? 'Headlines will appear here once your feeds load.' : 'Add a news feed in Settings to see headlines here.';
        n.classList.add('muted');
        main.addEventListener('click', function (e) { if (wasTap(e) && curTheme !== 'night') goTo(3); });
      }
      main.appendChild(meta); main.appendChild(title);
      row.appendChild(main);
      var all = el('button', 'hl-all', 'All news');
      all.type = 'button';
      all.setAttribute('data-go', '3');
      all.appendChild(icon(ICONS.chev));
      row.appendChild(all);
      n.appendChild(row);
    },
    fit: function (it, w, h, wu) {
      var n = it.el, meta = n.querySelector('.hl-meta'), title = n.querySelector('.hl-title'), all = n.querySelector('.hl-all');
      if (!title) return;
      /* the "All news" link gives way in a narrow cell; then the title loses lines, then the small print goes.
       * One line first: the headline is a slim footer, not a squeezed box. */
      var combos = [[0, 1], [1, 1], [0, 2], [1, 2], [0, 3]], k, pass;
      for (pass = 0; pass < 2; pass++) {
        all.hidden = pass === 1 || w < wu * 34;
        for (k = 0; k < combos.length; k++) {
          meta.hidden = !!combos[k][0];
          title.style.setProperty('-webkit-line-clamp', String(combos[k][1]));
          if (!overflowing(n)) break;
        }
        if (!overflowing(n)) break;
      }
    }
  };

  function newsFor(o) {
    var cat = str(o.category);
    return newsSorted().filter(function (it) { return !cat || catOf(it) === cat; });
  }
  W.news = {
    box: true, ref: [32, 20],
    sig: function (sp) { return newsFor(sp.options).map(function (it) { return itemKey(it) + '|' + linkOf(it); }).join('\n') + '#' + str(sp.options.category) + '#' + arr(S && S.settings && S.settings.news_feeds).length; },
    build: function (it) {
      var n = it.el, o = it.spec.options, list = newsFor(o), cat = str(o.category);
      n.appendChild(wHead(cat ? cat + ' news' : 'News'));
      if (!list.length) {
        var feeds = arr(S && S.settings && S.settings.news_feeds);
        n.appendChild(wQuiet(feeds.length ? 'No headlines yet' : 'No news feeds yet', feeds.length ? 'Headlines appear once your feeds load.' : 'Add a news feed in Settings.'));
        return;
      }
      var lst = el('div', 'wl nw-list');
      list.slice(0, 20).forEach(function (x) { lst.appendChild(newsRow(x, false)); });
      n.appendChild(lst);
    },
    fit: fitStack
  };

  W.note = {
    box: true, ref: [22, 8],
    sig: function (sp) { var d = curDesign(); return [sp.options.title, sp.options.text, d && d.by, agentById(d && d.by) ? agentById(d.by).color : ''].join('~'); },
    build: function (it) {
      var o = it.spec.options, d = curDesign(), ag = agentById(str(d && d.by));
      var row = el('div', 'nt');
      setAgentVars(row, ag ? ag.color : FALLBACK);
      row.appendChild(el('i', 'e-bar'));
      var main = el('div', 'nt-main');
      if (str(o.title)) main.appendChild(el('div', 'nt-t clampable', str(o.title)));
      if (str(o.text)) main.appendChild(el('div', 'nt-x clampable', str(o.text)));
      row.appendChild(main);
      it.el.appendChild(row);
    },
    fit: function (it) {
      var n = it.el, t = n.querySelector('.nt-t'), x = n.querySelector('.nt-x');
      if (t) { t.hidden = false; t.style.setProperty('-webkit-line-clamp', '2'); }
      if (x) {
        x.hidden = false;
        fitLines(x, n, 14);
        if (overflowing(n)) { x.hidden = true; if (t) fitLines(t, n, 2); }
      } else if (t) fitLines(t, n, 4);
    }
  };

  /* ---- block: one view block (heading, text, table, figures, progress, countdown), drawn by the view's own renderer */

  W.block = {
    box: true, ref: [24, 9],
    sig: function (sp) { return JSON.stringify(sp.options.block); },
    build: function (it) {
      var b = JSON.parse(JSON.stringify(it.spec.options.block));
      var wrap = el('div', 'bw bw-' + b.type);
      it.bn = buildBlock(b, 'w');
      wrap.appendChild(it.bn);
      var more = el('div', 'bw-more');
      more.hidden = true;
      wrap.appendChild(more);
      it.el.appendChild(wrap);
      it.bw = wrap;
      tickCountdowns();
    },
    fit: function (it, w, h, wu) {
      var b = it.spec.options.block, node = it.bn, host = it.bw, vu = unitPx(), more = host.querySelector('.bw-more'), k;
      var iw = host.clientWidth, ih = host.clientHeight;
      if (b.type === 'heading') {
        fitFont(node, host, Math.min(ih * 0.62, iw * 0.2, vu * 6), 16);
        fitLines(node, host, 6);
      } else if (b.type === 'text') {
        fitLines(node, host, 30);
      } else if (b.type === 'countdown') {
        var lab = node.querySelector('.cd-l'), lh = lab ? lab.offsetHeight : 0;
        fitFont(node.querySelector('.cd-t'), host, Math.min((ih - lh) * 0.9, iw / 3.6, vu * 12), 20);
      } else if (b.type === 'table') {
        var rows = Array.prototype.slice.call(node.querySelectorAll('tbody tr')), vis = rows.length;
        rows.forEach(function (r) { r.hidden = false; });
        more.hidden = true;
        while (vis > 1 && overflowing(host)) {
          vis--;
          rows[vis].hidden = true;
          more.hidden = false;
          setText(more, (rows.length - vis) + ' more');
        }
        for (k = vis; k < rows.length; k++) rows[k].hidden = true;
      } else if (b.type === 'figures') {
        var items = Array.prototype.slice.call(node.children), n = items.length, cols = Math.max(1, Math.min(n, Math.floor(iw / (wu * 8))));
        items.forEach(function (f) { f.hidden = false; });
        more.hidden = true;
        node.style.setProperty('--cols', String(cols));
        var rowsN = Math.ceil(n / cols), maxLen = 1;
        items.forEach(function (f) { maxLen = Math.max(maxLen, Array.from(f.querySelector('.fg-v').textContent).length); });
        var fs = fitFont(node, host, Math.min(ih / rowsN * 0.48, iw / cols / (maxLen * 0.6), vu * 9), 16);
        /* too much for the cell: lose the small lines, then trailing figures with a count */
        if (overflowing(host)) node.classList.add('nod');
        var shown = n;
        while (shown > 1 && overflowing(host)) { shown--; items[shown].hidden = true; more.hidden = false; setText(more, (n - shown) + ' more'); }
        node.style.setProperty('--fs', fs + 'px');
      }
    }
  };

  /* ---- the grids */

  var gridRO = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
    entries.forEach(function (e) { if (e.target._g) layoutGrid(e.target._g); });
  }) : null;

  function layoutItem(it) {
    var n = it.el, r = n.getBoundingClientRect(), T = it.t;
    if (r.width < 4 || r.height < 4) return;
    var vu = unitPx(), wu = Math.round(Math.max(vu * 0.5, Math.min(vu * 1.15, r.width / T.ref[0], r.height / T.ref[1])) * 10) / 10;
    var pad = 0;
    /* one inner padding for every box widget of a layout, so neighbours line up; only a cell too short for it gives some back */
    if (T.box) pad = Math.max(Math.round(radiusPx() * 0.45), Math.min(Math.round(Math.min(r.width, r.height) * 0.12), Math.round(vu * 1.7)), 6);
    pad = Math.min(pad, Math.max(4, Math.floor((r.height - 48) / 2)));      // a cell one row high keeps a 44px row inside it
    n.style.setProperty('--wu', wu + 'px');
    n.style.setProperty('--wp', pad + 'px');
    if (T.fit) T.fit(it, r.width, r.height, wu, pad);
  }
  function layoutGrid(g) {
    if (!g.el.offsetWidth) return;
    g.items.forEach(layoutItem);
  }

  /* bring a grid in line with its layout: new widgets only when the design or its layout changed, and a widget redrawn only
   * when the data it draws changed (so scroll positions, ticking times and taps in progress are left alone) */
  function syncGrid(g, layout, key) {
    var rebuilt = false, fresh = false;
    if (g.key !== key) {
      g.key = key; rebuilt = true;
      clear(g.el);
      g.items = [];
      validLayout(layout).forEach(function (sp) {
        var T = W[sp.widget], n = el('div', 'w w-' + sp.widget + (T.box ? ' box' : ' bare'));
        n.setAttribute('data-w', sp.widget);
        n.setAttribute('data-wid', sp.id);
        n.style.setProperty('--gc', sp.col + ' / span ' + sp.w);
        n.style.setProperty('--gr', sp.row + ' / span ' + sp.h);
        n.style.setProperty('--gh', String(sp.h));
        if (T.go) { n.setAttribute('data-go', String(T.go)); n.setAttribute('role', 'button'); n.setAttribute('tabindex', '0'); }
        if (T.click) n.addEventListener('click', T.click);
        g.el.appendChild(n);
        g.items.push({ spec: sp, el: n, t: T, sig: null });
      });
    }
    g.items.forEach(function (it) {
      var sig = it.t.sig(it.spec);
      if (sig === it.sig) return;
      it.sig = sig;
      it.nd = 0;
      clear(it.el);
      it.el.classList.remove('muted');
      it.t.build(it);
      it.dirty = true;
      fresh = true;
      if (!rebuilt) layoutItem(it);
    });
    if (rebuilt) { g.el._g = g; if (gridRO) gridRO.observe(g.el); layoutGrid(g); }
    return fresh || rebuilt;
  }

  /* ---- Home's attribution, the timer chip, and the whole */

  function renderAttrib(d) {
    var a = $('attrib'), on = !!d && curTheme !== 'night';
    if (a.hidden === on) a.hidden = !on;
    if (!on) { sigs.attrib = null; return; }
    var ag = agentById(str(d.by)), sig = [d.id, d.name, d.by, ag ? ag.name + ag.color : ''].join('~');
    if (!changed('attrib', sig)) return;
    clear(a);
    a.appendChild(document.createTextNode((str(d.name).trim() || 'This design') + (str(d.by) ? ', by ' : '')));
    if (str(d.by)) {
      var who = el('span', 'ag-c', ag ? str(ag.name || ag.id) : str(d.by));
      if (ag) setAgentVars(who, ag.color);
      a.appendChild(who);
    }
  }

  /* a running timer is never invisible: on a designed page with no timers widget the soonest one shows as a chip in the corner */
  function chipFor(g) {
    return !!g && !!curDesign() && curTheme !== 'night' && timersSorted().length > 0 && !g.items.some(function (it) { return it.spec.widget === 'timers'; });
  }
  function chipWanted() {
    var g = null;
    if (page === 0 && homeShown) g = grids.home;
    else if (onCustom()) g = grids[customs[page - cbase()].id];
    return chipFor(g);
  }
  function renderChip() {
    var c = $('tchip'), want = chipWanted();
    /* the chip has its own strip above the grid it belongs to (data-chip makes the room), so it never covers a widget */
    Object.keys(grids).forEach(function (k) {
      var on = chipFor(grids[k]);
      if (grids[k].el.hasAttribute('data-chip') !== on) { if (on) grids[k].el.setAttribute('data-chip', ''); else grids[k].el.removeAttribute('data-chip'); }
    });
    if (c.hidden === want) c.hidden = !want;
    if (!want) { chipKey = ''; return; }
    var t = timersSorted()[0], ag = agentById(str(t.agent)), key = [t.id, t.label, t.ends, t.agent, ag ? ag.color : ''].join('~');
    if (key === chipKey) return;
    chipKey = key;
    clear(c);
    c.setAttribute('data-ends', String(num(t.ends, 0)));
    setAgentVars(c, ag ? ag.color : FALLBACK);
    c.appendChild(el('i'));
    c.appendChild(el('span', 'tchip-l', str(t.label) || 'Timer'));
    c.appendChild(el('span', 't-time', fmtCountdown(num(t.ends, 0) - nowMs())));
    tickTimers();
  }

  /* the rail never loses Settings: when its entries do not fit, they sit closer (1), the agents lose their names (2), and then the entries scroll (3) */
  function fitRail() {
    var r = $('rail'), lvl = 0;
    if (!r) return;
    if (r.hasAttribute('data-tight')) r.removeAttribute('data-tight');
    if (window.innerHeight > window.innerWidth) return;
    while (lvl < 3 && r.scrollHeight > r.clientHeight + 1) { lvl++; r.setAttribute('data-tight', String(lvl)); }
  }

  /* everything the house design changes on screen; cheap when nothing changed */
  function renderDesign() {
    var d = curDesign(), night = curTheme === 'night';
    applyLook();
    syncPages(d);
    var homeSpecs = d && Array.isArray(d.home) && !night ? validLayout(d.home) : [];
    var want = homeSpecs.length > 0, hg = $('dgHome'), pg = $('pgHome');
    if (!grids.home) grids.home = { el: hg, key: null, items: [] };
    if (want !== homeShown) {
      homeShown = want;
      hg.hidden = !want;
      if (want) pg.setAttribute('data-designed', '1'); else pg.removeAttribute('data-designed');
    }
    if (want) syncGrid(grids.home, d.home, d.id + '|' + JSON.stringify(d.home));
    else if (grids.home.key !== null) { clear(hg); grids.home.key = null; grids.home.items = []; }
    customs.forEach(function (c) { syncGrid(grids[c.id], c.layout, d.id + '|' + JSON.stringify(c.layout)); });
    renderAttrib(d);
    renderChip();
    tickDesign();
    fitRail();
  }
  /* test hook and clock jumps: draw every widget again */
  function resetDesign() {
    Object.keys(grids).forEach(function (k) { grids[k].items.forEach(function (it) { it.sig = null; }); });
    chipKey = '';
  }

  /* ------------------------------------------------------------ pager and rail */

  var pager = $('pager'), track = $('track');
  var drag = null, suppressUntil = 0;

  /* the last page reached by swiping: Weather, or the last page of the design after it (never an agent's view) */
  function lastSwipe() { return cbase() - 1 + customs.length; }
  function offset(i, dx) { return 'translate3d(calc(' + (-i * 100) + '% + ' + Math.round(dx) + 'px),0,0)'; }

  /* the six pages, then one entry per open view (data-view); the one for the page on screen is current */
  function updateRail() {
    var items = $('railNav').children, pg = $('track').children, i;
    for (i = 0; i < items.length; i++) {
      var v = items[i].getAttribute('data-view');
      var on = v !== null ? (page === VIEW_PAGE && v === viewAgent) : Number(items[i].getAttribute('data-page')) === page;
      if (items[i].getAttribute('aria-current') !== (on ? 'page' : 'false')) {
        items[i].setAttribute('aria-current', on ? 'page' : 'false');
        items[i].setAttribute('aria-selected', on ? 'true' : 'false');
      }
    }
    for (i = 0; i < pg.length; i++) {
      var hid = i === page ? 'false' : 'true';
      if (pg[i].getAttribute('aria-hidden') !== hid) pg[i].setAttribute('aria-hidden', hid);
    }
    pager.setAttribute('data-page', String(page));
  }

  /* tell the core which page is on screen: on every change, and once at the start (never before the first get_state) */
  function reportUi() {
    if (!booted) return;
    var p = settingsOpen ? 'settings' : (page === VIEW_PAGE ? 'view' : (onCustom() ? 'custom' : (houseOn && page === HOUSE_PAGE ? 'house' : PAGES[page])));
    var cid = p === 'custom' ? customs[page - cbase()].id : '';
    var key = p + '|' + (p === 'view' ? viewAgent : cid);
    if (key === uiSent) return;
    uiSent = key;
    var m = { cmd: 'ui_state', page: p };
    if (p === 'view') m.agent = viewAgent;
    if (p === 'custom') m.id = cid;
    send(m);
  }

  function goTo(i, instant) {
    i = Math.max(0, Math.min(VIEW_PAGE, Math.round(num(i, 0))));
    if (i === VIEW_PAGE && !viewFor(viewAgent)) i = 0;
    page = i;
    track.classList.remove('drag');
    if (instant) track.classList.add('instant');
    track.style.transform = offset(i, 0);
    if (instant) { void track.offsetWidth; track.classList.remove('instant'); }
    updateRail();
    if (i === VIEW_PAGE) renderViewPage();
    if (S) { renderCall(); renderChip(); renderMusic(); }
    reportUi();
    /* the core is told once each time the House page is opened, so it can ask for a fresh list */
    var onHouse = houseOn && i === HOUSE_PAGE;
    if (onHouse && !hs.visit) send({ cmd: 'house_seen' });
    hs.visit = onHouse;
    if (i === 1) ensureWkScroll();
  }

  function goPage(p) {
    var i = typeof p === 'string' ? (p.indexOf('custom:') === 0 ? customIdx(p.slice(7)) : (p === 'house' ? (houseOn ? HOUSE_PAGE : -1) : PAGES.indexOf(p))) : p;
    if (i === -1 || i === undefined || i === null) return;
    goTo(i);
  }

  function buildRail() {
    var box = $('railNav');
    PAGE_LABELS.forEach(function (label, i) {
      var b = el('button', 'ri');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('data-page', String(i));
      b.appendChild(icon(RAIL_ICONS[i]));
      b.appendChild(el('span', 'ri-l', label));
      box.appendChild(b);
    });
    updateRail();
  }

  pager.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drag || settingsOpen || (S && S.call) || curTheme === 'night' || page === VIEW_PAGE) return;
    if (e.target.closest && e.target.closest('input[type="range"]')) return;   // the volume slider is dragged sideways: that is not a swipe
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, lt: e.timeStamp, v: 0, on: false, w: pager.clientWidth || 1 };
  });
  pager.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) <= Math.abs(dy)) { drag = null; return; }      // a vertical gesture belongs to the list
      drag.on = true;
      track.classList.add('drag');
      try { pager.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    }
    var dt = e.timeStamp - drag.lt;
    if (dt > 0) drag.v = (e.clientX - drag.lx) / dt;
    drag.lx = e.clientX; drag.lt = e.timeStamp;
    var eff = dx;
    if ((page === 0 && dx > 0) || (page === lastSwipe() && dx < 0)) eff = dx * 0.3;   // resist at the ends
    track.style.transform = offset(page, eff);
  });
  function endDrag(e, cancelled) {
    var d = drag;
    drag = null;
    if (!d || !d.on || e.pointerId !== d.id) return;
    var dx = e.clientX - d.x, w = d.w, target = page;
    var v = e.timeStamp - d.lt > 80 ? 0 : d.v;
    if (cancelled) dx = d.lx - d.x;
    if (Math.abs(dx) > 0.3 * w || (!cancelled && Math.abs(dx) > 0.15 * w && Math.abs(v) > 0.5)) target = dx < 0 ? page + 1 : page - 1;
    suppressUntil = Date.now() + 350;
    goTo(Math.max(0, Math.min(lastSwipe(), target)));
  }
  pager.addEventListener('pointerup', function (e) { endDrag(e, false); });
  pager.addEventListener('pointercancel', function (e) {
    if (drag && !drag.on) drag = null; else endDrag(e, true);
  });
  pager.addEventListener('lostpointercapture', function (e) { if (e.target === pager && drag && drag.on) { drag = null; goTo(page); } });
  /* a drag must not end in a tap on whatever is under the finger */
  pager.addEventListener('click', function (e) {
    if (Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  /* ------------------------------------------------------------ tick */

  function applyShift() {
    var i = Math.floor(nowMs() / (4 * 60000)) % SHIFTS.length, h = $('pgHome');
    h.style.setProperty('--sx', SHIFTS[i][0] + 'px');
    h.style.setProperty('--sy', SHIFTS[i][1] + 'px');
  }

  function refreshAges() {
    var ws = document.querySelectorAll('[data-ts]');
    for (var i = 0; i < ws.length; i++) {
      var ts = Number(ws[i].getAttribute('data-ts')), c = ws[i].classList;
      setText(ws[i], c.contains('when') ? rel(ts) : c.contains('upd') ? updText(ts) : newsAge(ts));
    }
  }

  function idleMs() { return num(window.__idleMs, 90000); }

  /* once a second: timers, the idle return, and (each minute) clock, theme, ages, now line */
  function tick(force) {
    var d = new Date(nowMs()), minute = Math.floor(d.getTime() / 60000);
    if (force || minute !== lastMinute) {
      lastMinute = minute;
      applyTheme();
        applyShift();
      renderClock();
      refreshAges();
      if (settingsOpen) { updateAgentCalLines(); updateLiveBox(); }
      if (S) { renderCalendar(); renderFeed(); renderDesign(); renderMusic(); }
      updateNow();
    }
    tickTimers();
    tickRing();
    tickMusic();
    tickPair();
    tickCountdowns();
    tickDesign();
    tickPrompt();
    /* a view stays up while someone cooks from it with their hands full: only the other pages go back to Home */
    if (page !== 0 && page !== VIEW_PAGE && !settingsOpen && !(S && S.call) && Date.now() - lastTouch > idleMs()) goTo(0);
  }

  /* ------------------------------------------------------------ messages */

  function onState(msg) {
    S = msg;
    /* what a tap drew at once gives way to what the core says */
    if (Object.keys(opt).length) { opt = {}; delete sigs.feed; }
    applyTheme();
    renderBanner();
    renderClock();
    renderWeather();
    renderCalendar();
    renderFeed();
    renderTimers();
    renderRing();
    renderStrip();
    renderHint();
    var news = newsSorted();
    renderNews(news);
    renderHeadline(news);
    renderMusic();
    renderDesign();
    renderHouse();
    renderViews();
    applyPendingNav();
    renderPrompt();
    renderCall();
    renderCamera();
    fitToday();
    var pairing = !!(S.pairing && typeof S.pairing === 'object');
    if (pairing && !hadPairing && !settingsOpen && !S.call) openSettings();
    hadPairing = pairing;
    if (settingsOpen) updateSettingsLive();
    document.body.setAttribute('data-ready', '1');
    sayDrawn();
  }

  /* Once per page load: this page has put a whole state on screen. The updater trusts new code only after this, so it is said last,
   * after everything above went through, and not while the page is on show without a word on it. */
  var drawnSaid = false;
  function sayDrawn() {
    if (drawnSaid) return;
    var on = $('track').children[page];
    if (document.visibilityState === 'visible' && !(on && on.offsetHeight && on.innerText.trim())) return;
    drawnSaid = true;
    send({ cmd: 'drawn' });
  }

  function receive(json) {
    var msg;
    try { msg = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) {
      if (window.console) console.warn('bad message', e);
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state') onState(msg);
    else if (msg.type === 'toast') toast(msg.text, msg.level, msg.agent, msg.action);
    else if (msg.type === 'navigate') onNavigate(msg);
    else if (msg.type === 'music_art') onMusicArt(msg);
    else if (msg.type === 'music_list') onMusicList(msg);
    else if (msg.type === 'music_thumb') onMusicThumb(msg);
  }

  /* An agent asked the screen to change. Obey at once and say who did it, unless someone is using the screen (Settings
   * or pairing is open, or a touch in the last 10 seconds): then show a toast whose Show button does it. Either way it
   * counts as activity, like a touch. A view may arrive in state just after its navigate, so that one waits a moment. */
  function pageLabel(t) {
    if (t.view) { var v = viewFor(t.agent); return v && str(v.title) ? str(v.title) : 'a view'; }
    if (t.custom) { var at = customIdx(t.custom); return at >= 0 ? customs[at - cbase()].title : 'a page'; }
    if (t.house) return 'House';
    return PAGE_LABELS[t.idx];
  }
  /* the page it points at is in state (a view or a page of the design may arrive just after its navigate) */
  function navReady(t) { return t.view ? !!viewFor(t.agent) : (t.custom ? customIdx(t.custom) >= 0 : (t.house ? houseOn : true)); }
  function showTarget(t) {
    if (t.view) openView(t.agent); else if (t.custom) goTo(customIdx(t.custom)); else if (t.house) goTo(HOUSE_PAGE); else goTo(t.idx);
  }
  function onNavigate(msg) {
    lastTouch = Date.now();
    var pg = str(msg.page), by = str(msg.by) || str(msg.agent), t;
    if (pg === 'view') {
      if (!str(msg.agent)) return;
      t = { view: true, agent: str(msg.agent), idx: VIEW_PAGE };
    } else if (pg === 'custom') {
      if (!str(msg.id)) return;
      t = { view: false, custom: str(msg.id), agent: '', idx: -1 };
    } else if (pg === 'house') {
      t = { view: false, house: true, agent: '', idx: HOUSE_PAGE };
    } else {
      var i = PAGES.indexOf(pg);
      if (i < 0) return;
      t = { view: false, agent: '', idx: i };
    }
    t.by = by;
    t.busy = settingsOpen || !!(S && S.pairing) || Date.now() - touchedAt < 10000;
    if (!navReady(t)) { pendingNav = { t: t, until: Date.now() + 3000 }; return; }
    doNavigate(t);
  }
  function doNavigate(t) {
    var who = agentName(t.by), label = pageLabel(t);
    if (t.busy) {
      toast(who + ' wants to show ' + label, 'info', t.by, { label: 'Show', run: function () {
        if (!navReady(t)) return;
        showTarget(t);
      } });
      return;
    }
    showTarget(t);
    toast(who + ' opened ' + label, 'info', t.by);
  }
  function applyPendingNav() {
    if (!pendingNav) return;
    var p = pendingNav;
    if (Date.now() > p.until) { pendingNav = null; return; }
    if (!navReady(p.t)) return;
    pendingNav = null;
    doNavigate(p.t);
  }

  window.hub = { receive: receive, openSettings: openSettings, goPage: goPage, calMode: setCalMode, showView: openView };
  /* test hook: freeze "now" (ms since epoch) for clock, theme and ages; null releases it */
  window.__setNow = function (ms) {
    nowOverride = ms === null || ms === undefined ? null : Number(ms);
    sigs = {};
    resetDesign();
    tick(true);
    if (S) { renderWeather(); renderTimers(); renderRing(); renderHint(); var n = newsSorted(); renderNews(n); renderViews(); renderPrompt(); }
  };

  /* ------------------------------------------------------------ events */

  function on(id, ev, fn) { $(id).addEventListener(ev, fn); }

  on('strip', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.ag') : null;
    if (!b) return;
    var id = b.getAttribute('data-agent'), st = b.getAttribute('data-status');
    if (st === 'online') send({ cmd: 'start_call', agent: id });
    else if (st === 'unpaired' || st === 'pairing') openSettings();
    else {
      var a = agentById(id);
      toast(agentName(id) + ' is not connected' + (a && str(a.detail) ? ': ' + str(a.detail) : ''), 'error');
    }
  });
  on('railNav', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.ri') : null;
    if (!b || curTheme === 'night') return;
    if (b.hasAttribute('data-view')) openView(b.getAttribute('data-view'));
    else goTo(Number(b.getAttribute('data-page')));
  });
  on('glance', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.gl.view') : null;
    if (b && curTheme !== 'night') openView(b.getAttribute('data-view'));
  });
  on('vClose', 'click', function () {
    var v = viewFor(viewAgent);
    if (v) send({ cmd: 'close_view', id: str(v.id) });
  });
  on('pgHome', 'click', function (e) {
    if (e.target.closest && e.target.closest('.x')) return;
    var g = e.target.closest ? e.target.closest('[data-go]') : null;
    if (g && curTheme !== 'night') goTo(Number(g.getAttribute('data-go')));
  });
  /* the Home headline opens its article when it has a link, otherwise the News page */
  on('hlBtn', 'click', function (e) {
    if (!wasTap(e)) return;
    var n = shownHeadline();
    if (n && openArticle(linkOf(n))) return;
    if (curTheme !== 'night') goTo(3);
  });
  /* tappable regions that are not buttons answer Enter and Space too */
  on('pgHome', 'keydown', function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.hasAttribute && e.target.hasAttribute('data-go') && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.target.click(); }
  });
  on('feedList', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.x') : null;
    if (b) send({ cmd: 'dismiss', id: b.getAttribute('data-id') });
  });
  function cancelTimer(e) {
    var b = e.target.closest ? e.target.closest('.x') : null;
    if (b) send({ cmd: 'cancel_timer', id: b.getAttribute('data-id') });
  }
  on('ringStop', 'click', function () {
    var b = $('ringStop');
    b.disabled = true;                              // the next state takes the bar away; if it never comes, it can be tapped again
    setTimeout(function () { b.disabled = false; }, 2000);
    send({ cmd: 'stop_timers' });
  });
  on('timers', 'click', cancelTimer);
  on('timersList', 'click', cancelTimer);
  on('newsChips', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.chip') : null;
    if (!b) return;
    newsCat = b.getAttribute('data-cat') || 'All';
    delete sigs.news;
    $('newsScroll').scrollTop = 0;
    renderNews(newsSorted());
    $('newsScroll').scrollTop = 0;
  });
  on('calWeek', 'click', function () { setCalMode('week'); });
  on('calAgenda', 'click', function () { setCalMode('agenda'); });
  function shiftWeek(n) {
    wkOff = Math.max(0, Math.min(7 - wkDays(), wkOff + n));
    delete sigs.wk;
    renderCalendar();
  }
  on('wkPrev', 'click', function () { shiftWeek(-1); });
  on('wkNext', 'click', function () { shiftWeek(1); });
  on('gearBtn', 'click', openSettings);
  on('endBtn', 'click', function () { send({ cmd: 'end_call' }); });
  on('callStage', 'click', function () {
    if (S && S.call && S.call.phase === 'speaking') send({ cmd: 'barge_in' });
  });
  on('refreshBtn', 'click', function () { send({ cmd: 'refresh' }); });
  on('cancelBtn', 'click', closeSettings);
  on('saveBtn', 'click', function () {
    var r = collectSettings();
    if (r.errors) { showErr(r.errors); return; }
    showErr(null);
    send(draftBase ? { cmd: 'save_settings', settings: r.settings, base: draftBase } : { cmd: 'save_settings', settings: r.settings });
    closeSettings();
  });
  /* rotating the tablet changes how many days the week grid shows; the player bar coming or going changes the height the pages have */
  function refit() { if (S) { renderCalendar(); renderTimers(); fitToday(); fitRail(); } }
  window.addEventListener('resize', refit);
  /* the local fonts swap in after the first layout, and the row counts and the rail were fitted to the fallback ones: fit them again */
  if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', refit);

  /* the House page is wired when it is built; its confirmation sheet is here: the verb sends, Cancel and a tap outside do not */
  on('sureYes', 'click', sureGo);
  on('sureNo', 'click', closeSure);
  on('houseSure', 'click', function (e) { if (e.target === $('houseSure')) closeSure(); });

  /* music: the page, the player bar */
  on('muOpen', 'click', openMusic);
  on('muAllow', 'click', function () { mcmd('access'); });
  on('muToggle', 'click', function () { mcmd('toggle'); });
  on('muPrev', 'click', function () { mcmd('previous'); });
  on('muNext', 'click', function () { mcmd('next'); });
  on('pbToggle', 'click', function () { mcmd('toggle'); });
  on('pbNext', 'click', function () { mcmd('next'); });
  on('pbOpen', 'click', function () { if (curTheme !== 'night') goTo(MUSIC_PAGE); });
  on('muFind', 'submit', function (e) { e.preventDefault(); submitFind(); });
  on('muQ', 'input', function () { if (mu.browse) paintBrowse(musicOf()); });
  on('muClear', 'click', clearFind);
  on('muNoteBtn', 'click', function () {
    var act = $('muNoteBtn').getAttribute('data-act');
    if (act === 'open') openMusic(); else if (act === 'retry') retryAsk();
  });
  on('muList', 'click', function (e) {
    var b = e.target.closest ? e.target.closest('.mu-row') : null;
    if (b && wasTap(e)) tapRow(b);
  });
  /* the volume is sent once, when the thumb is let go; until then (and for a moment after) a state push does not move it */
  (function () {
    var v = $('muVol'), start = '';
    v.addEventListener('pointerdown', function () { volDrag = true; start = v.value; });
    v.addEventListener('pointerup', function () { if (v.value === start) volDrag = false; });
    v.addEventListener('pointercancel', function () { volDrag = false; });
    v.addEventListener('blur', function () { volDrag = false; });
    v.addEventListener('input', function () { volDrag = true; setText($('muVolV'), v.value + '%'); });
    v.addEventListener('change', function () {
      volDrag = false;
      volHold = Date.now() + 1500;
      mcmd('volume', { percent: Math.round(Number(v.value)) });
    });
  })();

  /* any touch counts as activity for the 90 second return to Home */
  function touched() { lastTouch = touchedAt = Date.now(); }
  document.addEventListener('pointerdown', touched, true);
  document.addEventListener('wheel', touched, true);
  document.addEventListener('keydown', touched, true);

  /* Kiosk: never navigate, no context menu. */
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  document.addEventListener('click', function (e) {
    var a = e.target.closest ? e.target.closest('a') : null;
    if (a) e.preventDefault();
  }, true);
  document.addEventListener('dragstart', function (e) { e.preventDefault(); });

  /* ------------------------------------------------------------ boot */

  buildRail();
  initMusic();
  goTo(0, true);
  applyTheme();
  tick(true);
  showHeadline(null);
  hl.timer = setInterval(rotateHeadline, rotateMs());
  setInterval(tick, 1000);
  send({ cmd: 'get_state' });
  booted = true;
  reportUi();
})();
