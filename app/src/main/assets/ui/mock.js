/* Mock core for desktop browsers. Loaded only when window.HubNative is absent.
 * Logs every command UI -> core to window.__sent and answers with believable state.
 * Scenarios via URL hash: #call-listening #call-speaking #unpaired #pairing #night #settings
 *   #agent-calendar-none #agent-calendar-waiting (the agents' calendars: no access / being asked)
 *   #dark #light (pin the theme) #page-calendar #page-calendar-agenda #page-cards #page-news #page-weather
 *   #agents (two open views, three Home tiles, a card with buttons and a checklist, a handoff card)
 *   #ring #ring-call (a timer that rings, on Home and during a conversation)
 *   #agents-view (the same, with Pepper's view open) #prompt-ask #prompt-open (an agent asks to talk)
 *   #design-rainy #design-paper #design-custom-page (a house design: dark and serif with a designed Home and a page,
 *   a light look on the stock Home, and a design that is only a custom page)
 *   #music (a track playing, on the Music page) #music-setup (no notification access) #music-empty (nothing loaded)
 *   #music-web #music-web-playing #music-web-signedout #music-web-starting (the web player's lists: ready and nothing loaded,
 *   ready with a track, not signed in, still starting)
 *   #house (fifteen made-up devices of every kind in three rooms and Other, two agents, three scenes; opens the House page)
 *   #house-empty (the house lists nothing: there is no House page) #camera (the camera pill, with a why)
 *   #live (Settings open on a live update: an earlier version to go back to, and an undone commit with its why)
 *   #live-factory (Settings open on the version installed on the tablet, with no repository token)
 * Hooks for the preview console: __mock.emit(message), __mock.navigate(page, agent, by, id), __mock.toast(message),
 *   __mock.prompt with an object or null, __mock.state(), __mock.push(),
 *   __mock.design('rainy' | 'paper' | 'custom-page' | a design object | null),
 *   __mock.music(an object of state.music fields, or null for nothing loaded), __mock.musicArt(id, data),
 *   __mock.musicList(a music_list message), __mock.musicThumb(id, data)
 *   __mock.house(an object, pushed as state.house as it is), __mock.camera(an object or null, pushed as state.camera as it is)
 *   __mock.live(an object or null, pushed as state.live as it is; null by default, so there is no Live updates section)
 * A house command marks its device (or scene) pending at once and applies the change 900 ms later; a device or scene whose id
 * contains "dead" stays pending for 3 s and then shows "No answer" (failed) for 3 s.
 * A live command answers like the core: check stamps checked_ms (nothing without a token), previous and factory change what is
 * running 600 ms later, enable and disable flip enabled.
 */
(function () {
  'use strict';
  if (window.HubNative) return;

  var scenario = (location.hash || '').replace(/^#/, '');
  window.__sent = [];

  var MIN = 60000, HOUR = 3600000;
  var now = Date.now();

  function at(dayOffset, h, m) {
    var d = new Date();
    d.setHours(h, m || 0, 0, 0);
    d.setDate(d.getDate() + dayOffset);
    return d.getTime();
  }
  function midnight(dayOffset) { return at(dayOffset, 0, 0); }
  function hhmm(ts) {
    var d = new Date(ts);
    return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
  }
  function nextHalfHour(ts) { return Math.ceil(ts / (30 * MIN)) * 30 * MIN; }

  /* Night window is relative to the clock so the default scenario is never accidentally dark. */
  var night = scenario === 'night'
    ? { start: hhmm(now - HOUR), end: hhmm(now + 5 * HOUR) }
    : { start: hhmm(now + 12 * HOUR), end: hhmm(now + 16 * HOUR) };

  var S = {
    type: 'state',
    call: null,
    agents: [
      { id: 'bob', name: 'Bob', wake: ['hey bob'], color: '#2F6FED', status: 'online', detail: 'Connected', ble_name: 'MuseGadgetA1B2C3', has_token: true, chat: 'dedicated',
        calendar: { enabled: true, status: 'ok', count: 9, updated: now - 5 * MIN } },
      { id: 'pepper', name: 'Pepper', wake: ['hey pepper'], color: '#E5484D', status: 'online', detail: 'Connected', ble_name: 'MuseGadgetD4E5F6', has_token: true, chat: 'dedicated',
        calendar: { enabled: true, status: 'ok', count: 9, updated: now - 5 * MIN } }
    ],
    pairing: null,
    views: [],
    tiles: [],
    prompt: null,
    feed: [
      { id: 'c1', agent: 'bob', kind: 'card', title: 'Dinner plan', text: 'Tacos at 6:30. Pick up limes and tortillas on the way home.', ts: now - 2 * MIN, expires: null },
      { id: 'a1', agent: 'pepper', kind: 'announce', title: 'School pickup', text: 'The bus is running about ten minutes late today.', ts: now - 35 * MIN, expires: null },
      { id: 'r1', agent: 'bob', kind: 'reply', title: 'Weekend weather', text: 'Saturday looks sunny and warm, a good day for the park.', ts: now - 2 * HOUR, expires: null },
      { id: 'k1', agent: 'pepper', kind: 'timer', title: 'Pasta timer', text: 'Timer set for eight minutes.', ts: now - 6 * MIN, expires: null }
    ],
    timers: [{ id: 't1', label: 'Pasta', ends: now + 5 * MIN + 12000, agent: 'pepper', rang: 0 }],
    design: null,
    design_history: [],
    house: { devices: [], scenes: [], agents: [] },
    camera: null,
    live: null,
    music: { access: false, installed: true, app: '', package: '', title: '', artist: '', album: '', playing: false,
             position_ms: 0, duration_ms: 0, at: 0, volume: 40, art_id: '', browse: false, status: '' },
    weather: {
      location: 'Rivermead', unit: 'F', temp: 72, code: 2, is_day: true, summary: 'Partly cloudy', high: 80, low: 61,
      hourly: [2, 3, 3, 61, 61, 3, 2, 0].map(function (code, i) {
        return { ts: Math.ceil(now / HOUR) * HOUR + i * HOUR, temp: [74, 75, 74, 70, 68, 69, 71, 72][i], code: code };
      }),
      daily: [3, 61, 80, 2, 0].map(function (code, i) {
        return { ts: midnight(i + 1) + 12 * HOUR, high: [79, 74, 71, 77, 82][i], low: [60, 58, 57, 59, 63][i], code: code };
      }),
      sunrise: at(0, 6, 52), sunset: at(0, 17, 48),
      updated: now - 4 * MIN
    },
    calendar: { events: [], calendars: [], updated: now - 5 * MIN, error: null },
    news: {
      items: [
        { title: 'City council approves new bike lanes along the river trail', source: 'Local News', link: 'https://example.com/1', ts: now - 4 * MIN, category: 'General' },
        { title: 'Chipmaker unveils a low power processor aimed at home devices', source: 'Tech Daily', link: 'https://example.com/2', ts: now - 12 * MIN, category: 'Tech' },
        { title: 'Farmers markets across the region extend their hours for summer', source: 'Harbor Gazette', link: 'https://example.com/3', ts: now - 27 * MIN, category: 'General' },
        { title: 'Film festival announces its opening night lineup and venues', source: 'Screen Beat', link: 'https://example.com/4', ts: now - 48 * MIN, category: 'Entertainment' },
        { title: 'Airport adds two nonstop routes starting this fall', source: 'AP', link: 'https://example.com/5', ts: now - 70 * MIN, category: 'Business' },
        { title: 'Open source team ships a major update to its browser engine', source: 'Tech Daily', link: 'https://example.com/6', ts: now - 2 * HOUR, category: 'Tech' },
        { title: 'State parks report record spring attendance and plan more trail work', source: 'Valley Courier', link: 'https://example.com/7', ts: now - 3 * HOUR, category: 'General' },
        { title: 'Local bakery wins national award for its sourdough', source: 'Harbor Gazette', link: 'https://example.com/8', ts: now - 4 * HOUR, category: 'Business' },
        { title: 'Chart topping band adds a second night to its Rivermead stop', source: 'Screen Beat', link: 'https://example.com/9', ts: now - 5 * HOUR, category: 'Entertainment' },
        { title: 'Utility crews finish upgrades to the downtown power grid', source: 'Metro Radio', link: 'https://example.com/10', ts: now - 7 * HOUR, category: 'General' },
        { title: 'Regional bank reports steady growth in small business lending', source: 'Business Wire', link: 'https://example.com/11', ts: now - 9 * HOUR, category: 'Business' },
        { title: 'Startup shows a pocket sized robot that folds the laundry', source: 'Tech Daily', link: 'https://example.com/12', ts: now - 13 * HOUR, category: 'Tech' },
        { title: 'Museum announces a free admission weekend for families', source: 'Metro Radio', link: 'https://example.com/13', ts: now - 22 * HOUR, category: 'General' },
        { title: 'Heritage tree program plants five hundred oaks this season', source: 'Local News', link: 'https://example.com/14', ts: 0, category: 'General' }
      ],
      sources: [
        { url: 'https://feeds.example.com/news/rss.xml', name: 'Local News', category: 'General', ok: true, count: 6 },
        { url: 'https://feeds.example.com/tech/rss.xml', name: 'Tech Daily', category: 'Tech', ok: true, count: 3 },
        { url: 'https://feeds.example.com/biz/rss.xml', name: 'Business Wire', category: 'Business', ok: true, count: 3 },
        { url: 'https://feeds.example.com/film/rss.xml', name: 'Screen Beat', category: 'Entertainment', ok: true, count: 2 },
        { url: 'https://feeds.example.com/broken/rss.xml', name: '', category: 'General', ok: false, count: 0 }
      ],
      updated: now - 6 * MIN,
      error: null
    },
    mic: { ok: true, wake_ready: true, detail: '' },
    settings: {
      agents: [
        { id: 'bob', name: 'Bob', wake: ['hey bob'], color: '#2F6FED', calendar: true,
          permissions: { screen: true, views: true, settings: true, handoff: true, design: true, music: true, house: true, announce: true, camera: false, speak_first: 'ask' } },
        { id: 'pepper', name: 'Pepper', wake: ['hey pepper'], color: '#E5484D', calendar: true,
          permissions: { screen: true, views: true, settings: true, handoff: true, design: true, music: true, house: true, announce: true, camera: false, speak_first: 'ask' } }
      ],
      location: { name: 'Rivermead', lat: 45.0, lon: 10.0 },
      unit: 'F',
      calendars: [
        { name: 'Family', url: 'https://calendar.example.com/private/family/basic.ics' },
        { name: 'Kids', url: 'https://calendar.example.com/private/kids/basic.ics' }
      ],
      news_feeds: [
        { url: 'https://feeds.example.com/news/rss.xml', category: 'General' },
        { url: 'https://feeds.example.com/tech/rss.xml', category: 'Tech' },
        { url: 'https://feeds.example.com/biz/rss.xml', category: 'Business' },
        { url: 'https://feeds.example.com/film/rss.xml', category: 'Entertainment' },
        { url: 'https://feeds.example.com/broken/rss.xml', category: 'General' }
      ],
      call_idle_s: 20,
      mic_threshold: 0,
      voice_gain: 70,
      wake_sensitivity: 3,
      calendar_sync: 'three_daily',
      theme: 'auto',
      night: night,
      timezone: 'America/Chicago'
    },
    version: '0.1.0'
  };

  /* ---- calendar: a week of events from the two agents' calendars and one iCal link ----
   * Wall-clock times, so the default picture is the same on any day: one event already over this morning,
   * two that overlap, one all-day today and one that spans three days. */
  var CALS = {
    Family: { id: 'ics:Family', name: 'Family', color: '#7986CB', source: 'ics', account: '' },
    "Bob's calendar": { id: 'agent:bob', name: "Bob's calendar", color: '#2F6FED', source: 'agent', account: '' },
    "Pepper's calendar": { id: 'agent:pepper', name: "Pepper's calendar", color: '#E5484D', source: 'agent', account: '' }
  };
  var BOB = "Bob's calendar", PEPPER = "Pepper's calendar";
  function ev(cal, title, start, end, allDay, loc) {
    return { title: title, start: start, end: end, all_day: !!allDay, calendar: cal, location: loc || '', color: CALS[cal].color };
  }
  var ALL_EVENTS = [
    ev('Family', 'Trash and recycling day', midnight(0), midnight(1), true),
    ev('Family', 'Grandparents visiting', midnight(2), midnight(5), true),
    ev(BOB, 'Morning standup', at(0, 8, 30), at(0, 9, 0), false, 'Video call'),
    ev(BOB, 'Design review', at(0, 13, 30), at(0, 15, 0), false, 'Room 4'),
    ev(PEPPER, 'Piano lesson', at(0, 14, 0), at(0, 15, 30), false, 'Studio Four'),
    ev(PEPPER, 'Soccer practice', at(0, 17, 30), at(0, 19, 0), false, 'Cedar Field'),
    ev('Family', 'Dinner at Grandma\'s', at(0, 19, 30), at(0, 21, 0), false),
    ev('Family', 'Dentist, Ada', at(1, 9, 0), at(1, 10, 0), false, 'Elm Street Dental'),
    ev(BOB, 'Team planning', at(1, 11, 0), at(1, 12, 30), false),
    ev(PEPPER, 'Swim lessons', at(2, 16, 0), at(2, 17, 0), false, 'Community pool'),
    ev(PEPPER, 'Parent-teacher conferences', at(3, 15, 0), at(3, 16, 0), false, 'Room 12'),
    ev(BOB, 'Quarterly review', at(4, 10, 0), at(4, 11, 30), false),
    ev('Family', 'Farmers market', at(5, 9, 0), at(5, 11, 0), false),
    ev('Family', 'Movie night', at(6, 19, 0), at(6, 21, 30), false)
  ];
  /* scenarios with no calendar at all pin the calendar empty */
  var calLocked = false;
  /* rebuild calendar.events and the legend from what is shown: the iCal link always, an agent's calendar while it is on
   * and answering */
  function recomputeCalendar() {
    if (calLocked) return;
    var live = {};
    S.agents.forEach(function (a) {
      var c = a.calendar;
      if (!c || !c.enabled || c.status !== 'ok') live['agent:' + a.id] = false;
    });
    var on = function (n) { return live[CALS[n].id] !== false; };
    S.calendar.events = ALL_EVENTS.filter(function (e) { return on(e.calendar); });
    S.calendar.calendars = Object.keys(CALS).filter(on).map(function (n) { return CALS[n]; });
  }
  recomputeCalendar();

  /* ---- what the agents leave on the hub: views, tiles, cards that can be answered, a handoff ---- */
  function agentsContent() {
    S.feed.unshift(
      { id: 'cb1', agent: 'bob', kind: 'card', title: 'Tacos tonight?', text: 'I can start the shopping list for you.', ts: now - MIN, expires: null,
        buttons: [{ id: 'yes', label: 'Yes' }, { id: 'not_tonight', label: 'Not tonight' }], answered: null,
        checklist: [{ id: 'i1', text: 'Limes', checked: false }, { id: 'i2', text: 'Cilantro', checked: true }, { id: 'i3', text: 'Tortillas', checked: false }] },
      { id: 'h1', agent: 'pepper', kind: 'handoff', from: 'bob', title: 'For Pepper', text: 'Pick up Wren at 4. The bus is late.', ts: now - 3 * MIN, expires: null }
    );
    S.views = [
      { id: 'v1', agent: 'pepper', title: 'Weeknight tacos', ts: now - 4 * MIN, expires: now + 4 * HOUR, blocks: [
        { id: 'b1', type: 'heading', text: 'Tacos for four' },
        { id: 'b2', type: 'text', text: 'Twenty minutes and one pan.\nKeep the heat at medium so the spices do not scorch.' },
        { id: 'b3', type: 'figures', items: [{ label: 'Prep', value: '10', detail: 'minutes' }, { label: 'Cook', value: '12', detail: 'minutes' }, { label: 'Serves', value: '4', detail: '' }] },
        { id: 'b4', type: 'steps', current: 1, items: [
          { text: 'Warm the tortillas in a dry pan, then wrap them in a towel.', timer_minutes: null },
          { text: 'Brown the beef with the spices until no pink is left.', timer_minutes: 8 },
          { text: 'Fold in the beans and simmer.', timer_minutes: 4 },
          { text: 'Set out the toppings and serve.', timer_minutes: null }] },
        { id: 'b5', type: 'checklist', items: [{ id: 'i1', text: 'Ground beef', checked: false }, { id: 'i2', text: 'Tortillas', checked: true }, { id: 'i3', text: 'Black beans', checked: false }, { id: 'i4', text: 'Limes', checked: false }] },
        { id: 'b6', type: 'table', columns: ['Who', 'Heat', 'Extras'], rows: [['Rowan', 'Hot', 'Jalapeno'], ['Wren', 'Mild', 'Cheese only'], ['Ada', 'Mild', 'No onion']] },
        { id: 'b7', type: 'progress', label: 'Shopping', value: 0.5, detail: '2 of 4 items' },
        { id: 'b8', type: 'countdown', label: 'Dinner', ends: now + 25 * MIN },
        { id: 'b9', type: 'buttons', items: [{ id: 'another_recipe', label: 'Another recipe' }, { id: 'done', label: 'Done' }] }
      ] },
      { id: 'v2', agent: 'bob', title: 'Saturday packing list', ts: now - 9 * MIN, expires: now + 6 * HOUR, blocks: [
        { id: 'b1', type: 'checklist', items: [{ id: 'i1', text: 'Sunscreen', checked: true }, { id: 'i2', text: 'Water bottles', checked: false }, { id: 'i3', text: 'Folding chairs', checked: false }] },
        { id: 'b2', type: 'progress', label: 'Packed', value: 0.33, detail: '1 of 3' }
      ] }
    ];
    S.tiles = [
      { agent: 'bob', slot: 1, title: 'Commute', value: '24 min', detail: 'Route 9 is clear', updated: now - 6 * MIN, refresh_minutes: 30 },
      { agent: 'bob', slot: 2, title: 'Trash', value: 'Tonight', detail: '', updated: now - 20 * MIN, refresh_minutes: 0 },
      { agent: 'pepper', slot: 1, title: 'Game', value: '7:00 pm', detail: 'Northfield at home', updated: now - 12 * MIN, refresh_minutes: 60 }
    ];
  }


  /* ---- the house design: sample designs, as the core hands them to the UI ---- */
  var RAINY_VARS = {
    '--page': '#16202B', '--surface': '#242D38', '--surface-raised': '#2F3842', '--well': '#27303B', '--field': '#2D3540',
    '--ink': '#E9EEF3', '--ink-2': '#B4BAC1', '--ink-3': '#90979F', '--hairline': '#343D47', '--hairline-2': '#555E67',
    '--accent': '#5CC8FF', '--accent-rgb': '92, 200, 255', '--on-accent': '#000000', '--press': 'rgba(233, 238, 243, .07)',
    '--toast-bg': '#E9EEF3', '--toast-ink': '#16202B', '--idle': '#90979F',
    '--font': 'Georgia, "Noto Serif", "Droid Serif", serif', '--w-clock': '300'
  };
  var PAPER_VARS = {
    '--page': '#F3EDE2', '--surface': '#FAF7F2', '--surface-raised': '#FCFBF8', '--well': '#E3DDD2', '--field': '#FCFBF8',
    '--ink': '#2B2118', '--ink-2': '#5D544A', '--ink-3': '#726B62', '--hairline': '#D7D0C6', '--hairline-2': '#B7B0A5',
    '--accent': '#B4532A', '--accent-rgb': '180, 83, 42', '--on-accent': '#FFFFFF', '--press': 'rgba(43, 33, 24, .07)',
    '--toast-bg': '#2B2118', '--toast-ink': '#F3EDE2', '--idle': '#726B62',
    '--font': 'Georgia, "Noto Serif", "Droid Serif", serif', '--w-clock': '400'
  };
  function gameDayPage() {
    return { id: 'p1', title: 'Game day', layout: [
      { id: 'w1', widget: 'block', col: 1, row: 1, w: 6, h: 3, options: { block: { type: 'countdown', label: 'Kickoff', ends: Date.now() + 90 * MIN } } },
      { id: 'w2', widget: 'block', col: 7, row: 1, w: 6, h: 3, options: { block: { type: 'figures', items: [
        { label: 'Northfield', value: '8-1', detail: '' }, { label: 'Eastbrook', value: '7-2', detail: '' }] } } },
      { id: 'w3', widget: 'news', col: 1, row: 4, w: 6, h: 5, options: { category: '' } },
      { id: 'w4', widget: 'week', col: 7, row: 4, w: 6, h: 5, options: {} }
    ] };
  }
  var DESIGNS = {
    rainy: function () {
      return { by: 'pepper', name: 'Rainy evening', note: 'It is pouring, so everything went blue.',
        look: { vars: RAINY_VARS, base: 'dark', font: 'serif', clock_weight: 'light', scale: 1.0, density: 'airy', corners: 'round', motion: 'calm',
          backdrop: { kind: 'gradient', colors: ['#0C1219'] } },
        home: [
          { id: 'w1', widget: 'clock', col: 1, row: 1, w: 7, h: 3, options: { seconds: false } },
          { id: 'w2', widget: 'weather', col: 8, row: 1, w: 5, h: 3, options: { detail: 'hours' } },
          { id: 'w3', widget: 'today', col: 1, row: 4, w: 5, h: 4, options: {} },
          { id: 'w4', widget: 'cards', col: 6, row: 4, w: 4, h: 4, options: { agent: '' } },
          { id: 'w5', widget: 'note', col: 10, row: 4, w: 3, h: 2, options: { title: 'Rain until nine', text: 'Soup weather.' } },
          { id: 'w6', widget: 'tiles', col: 10, row: 6, w: 3, h: 2, options: {} },
          { id: 'w7', widget: 'headline', col: 1, row: 8, w: 12, h: 1, options: {} }
        ],
        pages: [gameDayPage()] };
    },
    paper: function () {
      return { by: 'bob', name: 'Sunday paper', note: 'Slow morning.',
        look: { vars: PAPER_VARS, base: 'light', font: 'serif', clock_weight: 'regular', scale: 1.1, density: 'regular', corners: 'sharp', motion: 'calm',
          backdrop: { kind: 'none', colors: [] } },
        home: null, pages: [] };
    },
    'custom-page': function () {
      return { by: 'bob', name: 'Game day', note: 'A page for tonight.', look: null, home: null, pages: [gameDayPage()] };
    }
  };
  function makeDesign(spec) {
    var d = typeof spec === 'string' ? (DESIGNS[spec] ? DESIGNS[spec]() : null) : JSON.parse(JSON.stringify(spec));
    if (!d) return null;
    d.id = d.id || ('d' + (++designSeq));
    d.by = d.by || 'pepper';
    d.name = d.name || 'Untitled';
    d.note = d.note || '';
    d.ts = d.ts || Date.now();
    if (d.look === undefined) d.look = null;
    if (d.home === undefined) d.home = null;
    if (!d.pages) d.pages = [];
    return d;
  }
  var designSeq = 0, designUndo = null, designStore = {};   // designStore: every design by id, so the history can bring one back
  function remember(d) {
    if (!d) return;
    S.design_history = S.design_history.filter(function (h) { return h.id !== d.id; });
    designStore[d.id] = d;
    S.design_history.unshift({ id: d.id, name: d.name, by: d.by, ts: d.ts });
    S.design_history = S.design_history.slice(0, 10);
  }
  /* what the core does on hub.design.set: the one in force moves to the history, the family gets a toast with Undo */
  function setDesign(d, quiet) {
    var before = S.design;
    designUndo = before ? { token: 'ud' + (++designSeq), design: before } : { token: 'ud' + (++designSeq), design: null };
    remember(before);
    S.design = d;
    S.design_history = S.design_history.filter(function (h) { return !d || h.id !== d.id; });
    push();
    if (d && !quiet) {
      emit({ type: 'toast', level: 'info', agent: d.by, text: agentName(d.by) + ' redesigned the hub: ' + d.name + '.' + (d.note ? ' ' + d.note : ''),
        action: { label: 'Undo', cmd: { cmd: 'design_undo', token: designUndo.token } } });
    }
  }

  /* ---- music: a small library of made-up tracks, art drawn on a canvas, and the commands of the player ---- */
  var TRACKS = [
    { title: 'Slow Morning', artist: 'The Lantern Club', album: 'Porch Light', dur: 257000, hue: 24 },
    { title: 'Salt and Citrus', artist: 'Marina Vale', album: 'Low Tide Letters', dur: 198000, hue: 190 },
    { title: 'Kitchen Table Blues', artist: 'Odell and the Wrens', album: 'Sunday Supper', dur: 304000, hue: 340 },
    { title: 'Paper Boats', artist: 'Juniper Hall', album: 'Small Weather', dur: 171000, hue: 130 }
  ];
  var trackAt = 0, searchN = 0, artCache = {};
  var EMPTY_MUSIC = { access: true, installed: true, app: '', package: '', title: '', artist: '', album: '', playing: false,
                      position_ms: 0, duration_ms: 0, at: 0, volume: 40, art_id: '', browse: false, status: '' };

  /* a square of soft circles in one hue, as a JPEG data URL (the shell sends 360 px at most; the row pictures are drawn at 96) */
  function makeArt(hue, size) {
    var px = size || 240, key = hue + ':' + px, n = 240;
    if (artCache[key]) return artCache[key];
    var cv = document.createElement('canvas'), cx = cv.getContext('2d'), i;
    cv.width = px; cv.height = px;
    cx.scale(px / n, px / n);
    cx.fillStyle = 'hsl(' + hue + ', 38%, 30%)';
    cx.fillRect(0, 0, n, n);
    for (i = 0; i < 5; i++) {
      cx.beginPath();
      cx.arc(30 + i * 45, 60 + ((i * 53) % 130), 50 + i * 12, 0, Math.PI * 2);
      cx.fillStyle = 'hsla(' + (hue + i * 14) + ', ' + (46 + i * 6) + '%, ' + (44 + i * 6) + '%, .55)';
      cx.fill();
    }
    artCache[key] = cv.toDataURL('image/jpeg', 0.8);
    return artCache[key];
  }
  function musicPosNow() {
    var m = S.music;
    var p = m.position_ms + (m.playing && m.at > 0 ? Math.max(0, Date.now() - m.at) : 0);
    return m.duration_ms > 0 ? Math.min(p, m.duration_ms) : p;
  }
  /* the shell sends the art when the track changes and after every get_state */
  function sendArt() {
    var id = S.music.art_id;
    if (!/^[tq]\d+$/.test(id)) return;       // only the sample tracks and searches have art; other ids are left to __mock.musicArt
    var hue = id.charAt(0) === 'q' ? 270 : TRACKS[Number(id.slice(1)) % TRACKS.length].hue;
    emit({ type: 'music_art', id: id, data: makeArt(hue) });
  }
  function loadTrack(i) {
    trackAt = ((i % TRACKS.length) + TRACKS.length) % TRACKS.length;
    var t = TRACKS[trackAt];
    Object.assign(S.music, { app: 'Apple Music', package: 'com.apple.android.music', title: t.title, artist: t.artist, album: t.album,
      playing: true, position_ms: 0, duration_ms: t.dur, at: Date.now(), art_id: 't' + trackAt });
  }
  /* the web player's lists: a made-up catalogue; "zzz" in a query finds nothing and "fail" is an answer that never came */
  var CATALOG = [
    { item: 'songs:101', kind: 'song', title: 'Slow Morning', sub: 'The Lantern Club', hue: 24 },
    { item: 'songs:102', kind: 'song', title: 'Salt and Citrus', sub: 'Marina Vale', hue: 190 },
    { item: 'songs:103', kind: 'song', title: 'Kitchen Table Blues', sub: 'Odell and the Wrens', hue: 340 },
    { item: 'songs:104', kind: 'song', title: 'Paper Boats', sub: 'Juniper Hall', hue: 130 },
    { item: 'songs:105', kind: 'song', title: 'Porch Light', sub: 'The Lantern Club', hue: 24 },
    { item: 'songs:106', kind: 'song', title: 'Low Tide Letters', sub: 'Marina Vale', hue: 200 },
    { item: 'songs:107', kind: 'song', title: 'Sunday Supper', sub: 'Odell and the Wrens', hue: 350 },
    { item: 'songs:108', kind: 'song', title: 'Small Weather', sub: 'Juniper Hall', hue: 140 },
    { item: 'songs:109', kind: 'song', title: 'A song with a title that goes on and on until it has to be cut somewhere', sub: 'A band with a name that is nearly as long as the song title above', hue: 280 },
    { item: 'songs:110', kind: 'song', title: 'Window Seat', sub: 'Pim Alder', hue: 60 },
    { item: 'albums:201', kind: 'album', title: 'Porch Light', sub: 'The Lantern Club', hue: 24 },
    { item: 'albums:202', kind: 'album', title: 'Low Tide Letters', sub: 'Marina Vale', hue: 200 },
    { item: 'albums:203', kind: 'album', title: 'Sunday Supper', sub: 'Odell and the Wrens', hue: 350 },
    { item: 'albums:204', kind: 'album', title: 'Small Weather', sub: 'Juniper Hall', hue: 140 },
    { item: 'playlists:301', kind: 'playlist', title: 'Cooking Together', sub: 'Curated for the kitchen', hue: 20 },
    { item: 'playlists:302', kind: 'playlist', title: 'Quiet Evening', sub: '', hue: 250 },
    { item: 'playlists:303', kind: 'playlist', title: 'Rainy Day Mix', sub: 'Curated for you', hue: 215 },
    { item: 'stations:401', kind: 'station', title: 'The Lantern Club Radio', sub: 'Station', hue: 24 },
    { item: 'stations:402', kind: 'station', title: 'Marina Vale Radio', sub: 'Station', hue: 190 }
  ];
  var KIND_SECTION = { song: 'Songs', album: 'Albums', playlist: 'Playlists', station: 'Stations' };
  var listSeq = 0;
  function rowOf(r) { return { item: r.item, kind: r.kind, title: r.title, sub: r.sub, art_id: 'm' + r.item.replace(/\D/g, '') }; }
  function rowsOf(kinds, from) { return CATALOG.filter(function (r) { return kinds.indexOf(r.kind) >= 0; }).map(rowOf); }
  function answerList(c) {
    var mine = ++listSeq, find = c.action === 'find', q = find ? String(c.query || '').trim() : '';
    var base = { type: 'music_list', for: find ? 'find' : 'library', query: q, sections: [] };
    var send = function (status, sections) { emit(Object.assign({}, base, { status: status, sections: sections || [] })); };
    if (S.music.status !== 'ready') { send(S.music.status === 'signed_out' ? 'signed_out' : 'starting'); return; }
    send('loading');
    setTimeout(function () {
      if (mine !== listSeq) return;       // a newer ask replaced this one
      var low = q.toLowerCase(), secs = [], art = {};
      if (find && low.indexOf('fail') >= 0) { send('failed'); return; }
      if (find) {
        if (low.indexOf('zzz') < 0) {
          Object.keys(KIND_SECTION).forEach(function (k) {
            var rows = CATALOG.filter(function (r) { return r.kind === k && (r.title + ' ' + r.sub).toLowerCase().indexOf(low) >= 0; }).map(rowOf);
            if (rows.length) secs.push({ title: KIND_SECTION[k], items: rows });
          });
        }
      } else {
        secs.push({ title: 'Played recently', items: CATALOG.filter(function (r) { return r.kind === 'song' || r.kind === 'album'; }).slice(0, 12).map(rowOf) });
        secs.push({ title: 'Your playlists', items: rowsOf(['playlist']) });
      }
      if (!secs.length) { send('none'); return; }
      send('ok', secs);
      secs.forEach(function (sec) { sec.items.forEach(function (r) { art[r.art_id] = 1; }); });
      CATALOG.forEach(function (r) {
        var id = 'm' + r.item.replace(/\D/g, '');
        if (art[id]) { emit({ type: 'music_thumb', id: id, data: makeArt(r.hue, 96) }); art[id] = 0; }
      });
    }, 150);
  }
  function playItem(item) {
    var r = CATALOG.filter(function (x) { return x.item === item; })[0];
    if (!r) return;
    searchN++;
    Object.assign(S.music, { app: 'Apple Music', package: 'web', title: r.title, artist: r.sub, album: r.kind === 'song' ? '' : KIND_SECTION[r.kind].slice(0, -1),
      playing: true, position_ms: 0, duration_ms: 214000, at: Date.now(), art_id: 'q' + searchN });
  }
  function musicCmd(c) {
    var m = S.music;
    switch (c.action) {
      case 'toggle': case 'play': case 'pause':
        if (!m.title) break;
        var p = musicPosNow(), on = c.action === 'toggle' ? !m.playing : c.action === 'play';
        m.position_ms = p; m.at = Date.now(); m.playing = on;
        break;
      case 'next': case 'previous':
        if (!m.title) break;
        loadTrack(trackAt + (c.action === 'next' ? 1 : -1));
        break;
      case 'search':
        var q = String(c.query || '').trim();
        if (!q) break;
        searchN++;
        Object.assign(m, { app: 'Apple Music', package: 'com.apple.android.music', title: q, artist: 'Best match', album: 'Search results',
          playing: true, position_ms: 0, duration_ms: 214000, at: Date.now(), art_id: 'q' + searchN });
        break;
      case 'volume':
        if (typeof c.percent === 'number') m.volume = Math.max(0, Math.min(100, Math.round(c.percent)));
        break;
      case 'find': case 'library':
        if (m.browse) answerList(c);
        return;
      case 'play_item':
        if (m.browse) playItem(String(c.item || ''));
        break;
      case 'open': toast('Opening Apple Music'); return;
      case 'access': toast('Opening the system screen for notification access'); return;
      default: return;
    }
    push();
    sendArt();
  }

  /* ---- the house: made-up devices of every kind, in every state, with every control ---- */
  function dev(agentId, id, name, room, kind, state, extra) {
    var d = { agent: agentId, id: id, name: name, room: room, kind: kind, state: state, value: '', level: null, can: [], updated_ms: now - 2 * MIN, pending: null, failed: false };
    Object.keys(extra || {}).forEach(function (k) { d[k] = extra[k]; });
    return d;
  }
  function houseContent() {
    S.house = {
      devices: [
        dev('bob', 'lamp', 'Floor lamp', 'Living room', 'light', 'on', { level: 70, can: ['toggle', 'level'] }),
        dev('bob', 'tv', 'Television', 'Living room', 'tv', 'off', { can: ['toggle'] }),
        dev('bob', 'speaker', 'Speaker', 'Living room', 'speaker', 'idle', { value: 'Paused', level: 35, can: ['toggle', 'level'] }),
        dev('pepper', 'front-door', 'Front door', 'Living room', 'lock', 'locked', { can: ['lock', 'unlock'] }),
        dev('pepper', 'back-door', 'Back door', 'Living room', 'lock', 'unlocked', { can: ['lock', 'unlock'] }),
        dev('pepper', 'thermostat', 'Thermostat', 'Living room', 'thermostat', 'idle', { value: '68\u00B0', can: ['up', 'down'] }),
        dev('bob', 'coffee', 'Coffee maker', 'Kitchen', 'plug', 'off', { can: ['on', 'off'] }),
        dev('bob', 'cabinet', 'Under cabinet lights', 'Kitchen', 'switch', 'on', { can: ['toggle'] }),
        dev('bob', 'fan', 'Ceiling fan', 'Kitchen', 'fan', 'on', { level: 40, can: ['on', 'off', 'level'] }),
        dev('pepper', 'fridge', 'Fridge sensor', 'Kitchen', 'sensor', 'idle', { value: '38\u00B0' }),
        dev('pepper', 'blind', 'Bedroom blind', 'Bedroom', 'blind', 'open', { can: ['open', 'close'] }),
        dev('pepper', 'vacuum', 'Robot vacuum', 'Bedroom', 'vacuum', 'running', { can: ['start', 'stop'] }),
        dev('pepper', 'nursery', 'Nursery camera', 'Bedroom', 'camera', 'unavailable'),
        dev('pepper', 'garage', 'Garage door', '', 'other', 'closed', { can: ['open', 'close'] }),
        dev('bob', 'dead-humidifier', 'Humidifier', '', 'other', 'unknown', { can: ['toggle'] })
      ],
      scenes: [
        { agent: 'bob', id: 'movie', name: 'Movie night', pending: null, failed: false },
        { agent: 'bob', id: 'goodnight', name: 'Good night', pending: null, failed: false },
        { agent: 'pepper', id: 'away', name: 'Away', pending: null, failed: false }
      ],
      agents: ['bob', 'pepper']
    };
  }

  /* ---- scenarios ---- */
  if (scenario === 'house') {
    houseContent();
  } else if (scenario === 'camera') {
    S.camera = { agent: 'bob', why: 'Checking whether the front door is closed', since_ms: now };
  } else if (scenario === 'live' || scenario === 'live-factory') {
    S.live = scenario === 'live'
      ? { enabled: true, repo: 'example/muse-hub', branch: 'main', state: 'live', sha: '3f9c2ab71d0e5c84a6b7e19f0d2c3a4b5e6f7a8b',
          message: 'Bigger clock on the kitchen screen', author: 'Sam Rivera', at_ms: now - 5 * MIN, previous: true, checked_ms: now - 2 * MIN, problem: '',
          last_bad: { sha: '9d41e07c2b8a5f3e6d1c0b9a8f7e6d5c4b3a2f1e', message: 'Add a faster weather refresh', author: 'Jo Park',
            why: 'AttributeError: module hubcore.weather has no attribute fetch_now\nhubcore/api.py:41' } }
      : { enabled: true, repo: 'example/muse-hub', branch: 'main', state: 'factory', sha: '', message: '', author: '', at_ms: 0, previous: false,
          checked_ms: 0, problem: 'no_token', last_bad: null };
  } else if (scenario === 'agents' || scenario === 'agents-view') {
    agentsContent();
  } else if (scenario === 'design-rainy' || scenario === 'design-paper' || scenario === 'design-custom-page') {
    if (scenario !== 'design-paper') agentsContent();
    S.design = makeDesign(scenario.slice(7));
    designStore.d0 = makeDesign('paper'); designStore.d0.id = 'd0'; designStore.d0.ts = now - 26 * HOUR;
    S.design_history = [{ id: 'd0', name: 'Sunday paper', by: 'bob', ts: now - 26 * HOUR }];
    if (scenario === 'design-rainy') {
      designStore.d00 = makeDesign('custom-page'); designStore.d00.id = 'd00'; designStore.d00.by = 'pepper'; designStore.d00.ts = now - 3 * 24 * HOUR;
      S.design_history.push({ id: 'd00', name: 'Game day', by: 'pepper', ts: now - 3 * 24 * HOUR });
    }
  } else if (scenario === 'music') {
    loadTrack(0);
    S.music.access = true; S.music.position_ms = 61000; S.music.at = Date.now();
  } else if (scenario === 'music-setup') {
    S.music.access = false;
  } else if (scenario === 'music-empty') {
    S.music.access = true;
  } else if (/^music-web/.test(scenario)) {
    S.music.access = true; S.music.package = 'web'; S.music.browse = true;
    S.music.status = scenario === 'music-web-signedout' ? 'signed_out' : scenario === 'music-web-starting' ? 'starting' : 'ready';
    if (scenario === 'music-web-playing') { loadTrack(0); S.music.package = 'web'; S.music.position_ms = 61000; S.music.at = Date.now(); }
  } else if (scenario === 'prompt-ask') {
    S.prompt = { id: 'p1', agent: 'bob', reason: 'Dinner is in 20 minutes. Want me to preheat the oven?', mode: 'ask', ends: now + 30000 };
  } else if (scenario === 'prompt-open') {
    S.prompt = { id: 'p2', agent: 'pepper', reason: 'The bus is running late, so I will tell you about pickup.', mode: 'open', ends: now + 5000 };
  } else if (scenario === 'ring' || scenario === 'ring-call') {
    S.timers.unshift({ id: 't0', label: 'Rice', ends: now - 42000, agent: 'bob', rang: now - 41000 });
    if (scenario === 'ring-call') S.call = { agent: 'bob', phase: 'listening', caption: '', since: now - 8000 };
  } else if (scenario === 'call-listening') {
    S.call = { agent: 'bob', phase: 'listening', caption: '', since: now - 8000 };
  } else if (scenario === 'call-speaking') {
    S.call = { agent: 'pepper', phase: 'speaking', since: now - 20000,
      caption: 'Sure, I set a ten minute timer for the pasta. I will let you know the moment it is done.' };
  } else if (scenario === 'unpaired') {
    S.agents.forEach(function (a) { a.status = 'unpaired'; a.detail = 'Not paired yet'; a.has_token = false; });
    S.weather = null;
    S.calendar = { events: [], calendars: [], updated: 0, error: null };
    S.agents.forEach(function (a) { a.calendar = { enabled: true, status: 'offline', count: 0, updated: 0 }; });
    S.settings.calendars = [];
    S.settings.news_feeds = [];
    S.news = { items: [], sources: [], updated: 0, error: null };
    S.feed = [];
    S.timers = [];
  } else if (scenario === 'agent-calendar-none') {
    S.agents.forEach(function (a) { a.calendar = { enabled: true, status: 'no_access', count: 0, updated: 0 }; });
    S.settings.calendars = [];
    S.calendar = { events: [], calendars: [], updated: 0, error: null };
    calLocked = true;
  } else if (scenario === 'agent-calendar-waiting') {
    S.agents[0].calendar = { enabled: true, status: 'waiting', count: 0, updated: 0 };
    S.agents[1].status = 'offline'; S.agents[1].detail = 'Not connected';
    S.agents[1].calendar = { enabled: true, status: 'offline', count: 0, updated: 0 };
    S.settings.calendars = [];
    S.calendar = { events: [], calendars: [], updated: 0, error: null };
    calLocked = true;
  } else if (scenario === 'dark' || scenario === 'light') {
    S.settings.theme = scenario;
  } else if (scenario === 'pairing') {
    S.agents[0].status = 'pairing';
    S.agents[0].detail = 'Waiting for the Muse app';
    S.pairing = { agent: 'bob', ble_name: 'MuseGadgetA1B2C3', ends: now + 9 * MIN + 41000, step: 'open', detail: '' };
  }

  /* the recommended feed set the core restores on reset_news_feeds */
  var RECOMMENDED_FEEDS = [
    { name: 'World', url: 'https://feeds.example.com/rec/world.xml', category: 'General' },
    { name: 'Local', url: 'https://feeds.example.com/rec/local.xml', category: 'General' },
    { name: 'Technology', url: 'https://feeds.example.com/rec/tech.xml', category: 'Tech' },
    { name: 'Business', url: 'https://feeds.example.com/rec/business.xml', category: 'Business' },
    { name: 'Film and TV', url: 'https://feeds.example.com/rec/film.xml', category: 'Entertainment' },
    { name: 'Music', url: 'https://feeds.example.com/rec/music.xml', category: 'Entertainment' }
  ];

  /* ---- command handling ---- */
  var simTimers = [];
  function later(fn, ms) { simTimers.push(setTimeout(fn, ms)); }
  function stopSim() { simTimers.forEach(clearTimeout); simTimers = []; }

  function push() {
    var msg = JSON.stringify(S);
    setTimeout(function () { if (window.hub) window.hub.receive(msg); }, 0);
  }
  function toast(text, level) {
    var msg = JSON.stringify({ type: 'toast', text: text, level: level || 'info' });
    setTimeout(function () { if (window.hub) window.hub.receive(msg); }, 0);
  }
  function agent(id) { return S.agents.filter(function (a) { return a.id === id; })[0]; }
  function emit(obj) {
    var msg = JSON.stringify(obj);
    setTimeout(function () { if (window.hub) window.hub.receive(msg); }, 0);
  }
  function findBy(list, id) { return list.filter(function (x) { return x.id === id; })[0]; }

  function handle(c) {
    var a;
    switch (c.cmd) {
      case 'get_state':
        push();
        if (scenario === 'settings' || scenario === 'live' || scenario === 'live-factory') setTimeout(function () { window.hub.openSettings(); }, 30);
        if (scenario === 'page-calendar-agenda') setTimeout(function () { window.hub.goPage('calendar'); window.hub.calMode('agenda'); }, 30);
        else if (/^page-/.test(scenario)) setTimeout(function () { window.hub.goPage(scenario.slice(5)); }, 30);
        else if (scenario === 'agents-view') setTimeout(function () { window.hub.showView('pepper'); }, 30);
        else if (scenario === 'house') setTimeout(function () { window.hub.goPage('house'); }, 30);
        else if (scenario === 'design-custom-page') setTimeout(function () { window.hub.goPage('custom:p1'); }, 30);
        else if (/^music/.test(scenario)) setTimeout(function () { window.hub.goPage('music'); sendArt(); }, 30);
        else sendArt();
        break;
      case 'start_call':
        stopSim();
        S.call = { agent: c.agent, phase: 'connecting', caption: '', since: Date.now() };
        push();
        later(function () { if (S.call) { S.call.phase = 'listening'; push(); } }, 700);
        later(function () { if (S.call) { S.call.phase = 'thinking'; push(); } }, 4500);
        later(function () {
          if (S.call) {
            S.call.phase = 'speaking';
            S.call.caption = 'Happy to help. It is seventy two and partly cloudy right now, with a high of eighty this afternoon.';
            push();
          }
        }, 6500);
        break;
      case 'end_call':
        stopSim(); S.call = null; push(); break;
      case 'barge_in':
        if (S.call) { stopSim(); S.call.phase = 'listening'; S.call.caption = ''; push(); }
        break;
      case 'dismiss':
        S.feed = S.feed.filter(function (f) { return f.id !== c.id; }); push(); break;
      case 'cancel_timer':
        S.timers = S.timers.filter(function (t) { return t.id !== c.id; }); push(); break;
      case 'stop_timers':
        S.timers = S.timers.filter(function (t) { return !t.rang; }); push(); break;
      case 'pair_start':
        a = agent(c.agent);
        if (a) {
          a.status = 'pairing'; a.detail = 'Waiting for the Muse app';
          S.pairing = { agent: a.id, ble_name: a.ble_name, ends: Date.now() + 10 * MIN, step: 'open', detail: '' };
          push();
          later(function () { if (S.pairing) { S.pairing.step = 'connected'; push(); } }, 5000);
          later(function () { if (S.pairing) { S.pairing.step = 'verifying'; push(); } }, 7000);
          later(function () {
            if (S.pairing) { a.status = 'online'; a.detail = 'Connected'; S.pairing = null; push(); toast(a.name + ' is paired'); }
          }, 9000);
        }
        break;
      case 'pair_cancel':
        stopSim();
        if (S.pairing) { a = agent(S.pairing.agent); if (a) { a.status = a.has_token ? 'offline' : 'unpaired'; a.detail = 'Pairing cancelled'; } }
        S.pairing = null; push(); break;
      case 'unpair':
        a = agent(c.agent);
        if (a) { a.status = 'unpaired'; a.detail = 'Not paired yet'; a.has_token = false; }
        push(); toast('Unpaired ' + (a ? a.name : c.agent)); break;
      case 'import_pairing':
        a = agent(c.agent);
        if (a) { a.status = 'connecting'; a.detail = 'Importing pairing'; push(); later(function () { a.status = 'online'; a.detail = 'Connected'; push(); }, 1500); }
        toast('Looking for pairing files'); break;
      case 'set_token':
        a = agent(c.agent);
        if (a) a.has_token = true;
        push(); toast('Token saved'); break;
      case 'save_settings':
        if (c.settings) {
          S.settings = c.settings;
          c.settings.agents.forEach(function (sa) {
            var ag = agent(sa.id);
            if (ag) {
              ag.name = sa.name; ag.wake = sa.wake; ag.color = sa.color;
              if (ag.calendar) {
                ag.calendar.enabled = sa.calendar !== false;
                ag.calendar.status = !ag.calendar.enabled ? 'off' : (ag.status === 'online' ? 'ok' : 'offline');
              }
            }
          });
          recomputeCalendar();
          if (S.weather) S.weather.unit = c.settings.unit;
        }
        push(); toast('Settings saved'); break;
      case 'refresh':
        toast('Refreshing weather, calendar and news'); break;
      case 'reset_news_feeds':
        S.settings.news_feeds = RECOMMENDED_FEEDS.map(function (f) { return { url: f.url, category: f.category }; });
        S.news.sources = RECOMMENDED_FEEDS.map(function (f) { return { url: f.url, name: f.name, category: f.category, ok: true, count: 4 }; });
        push(); toast('Recommended news feeds restored'); break;
      case 'open_article':
        break;
      case 'interact': interact(c); break;
      case 'music': musicCmd(c); break;
      case 'house': houseCmd(c); break;
      case 'live': liveCmd(c); break;
      case 'close_view':
        S.views = S.views.filter(function (v) { return v.id !== c.id; }); push(); break;
      case 'clear_tile':
        S.tiles = S.tiles.filter(function (t) { return !(t.agent === c.agent && t.slot === c.slot); }); push(); break;
      case 'prompt_answer':
        if (S.prompt && S.prompt.id === c.id) {
          var who = S.prompt.agent;
          S.prompt = null;
          push();
          if (c.accept) handle({ cmd: 'start_call', agent: who });
        }
        break;
      case 'undo_settings':
        toast('Settings restored'); break;
      case 'design_undo':
        if (designUndo && designUndo.token === c.token) {
          var back = designUndo.design;
          designUndo = null;
          S.design = back;
          S.design_history = S.design_history.filter(function (h) { return !back || h.id !== back.id; });
          push(); toast('Design change undone');
        } else toast('That design is no longer the one on screen. Open Settings to change the look.');
        break;
      case 'design_stock':
        if (S.design) { remember(S.design); S.design = null; designUndo = null; push(); toast('Stock look restored.'); }
        break;
      case 'design_restore':
        var h = findBy(S.design_history, c.id);
        if (h && designStore[h.id]) { setDesign(designStore[h.id], true); toast('Design restored: ' + h.name + '.'); }
        break;
      default:
        break;
    }
  }

  /* what the core does with a live command: the earlier bundle is the one before the current commit, and going back leaves it running */
  function liveCmd(c) {
    var L = S.live;
    if (!L) return;
    if (c.action === 'check') {
      if (L.problem === 'no_token') return;
      L.checked_ms = Date.now(); push();
    } else if (c.action === 'previous') {
      if (!L.previous) return;
      later(function () {
        Object.assign(L, { state: 'live', sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', message: 'Bigger weather icons', author: 'Jo Park',
          at_ms: Date.now() - 26 * HOUR, previous: false });
        push();
      }, 600);
    } else if (c.action === 'factory') {
      if (L.state === 'factory') return;
      later(function () {
        Object.assign(L, { state: 'factory', sha: '', message: '', author: '', at_ms: 0, previous: false });
        push();
      }, 600);
    } else if (c.action === 'enable' || c.action === 'disable') {
      L.enabled = c.action === 'enable'; push();
    }
  }

  /* what the core does with a tap on the house: refuse it when the agent is not connected or a conversation runs, otherwise
   * mark the device (or scene) pending now and let the agent "answer" 900 ms later. "dead" in an id: no answer, failed after 3 s. */
  function houseNum(v) { var m = /^(.*?)(-?\d+)(.*)$/.exec(String(v || '')); return m ? { a: m[1], n: Number(m[2]), b: m[3] } : null; }
  function houseApply(d, c) {
    var n;
    switch (c.action) {
      case 'toggle': d.state = d.state === 'on' ? 'off' : 'on'; break;
      case 'on': d.state = 'on'; break;
      case 'off': d.state = 'off'; break;
      case 'level': d.level = Math.max(0, Math.min(100, Math.round(Number(c.level) || 0))); break;
      case 'lock': d.state = 'locked'; break;
      case 'unlock': d.state = 'unlocked'; break;
      case 'open': d.state = 'open'; break;
      case 'close': d.state = 'closed'; break;
      case 'start': d.state = 'running'; break;
      case 'stop': d.state = 'idle'; break;
      case 'up': case 'down':
        n = houseNum(d.value);
        if (n) d.value = n.a + (n.n + (c.action === 'up' ? 1 : -1)) + n.b;
        break;
      default: break;
    }
  }
  function houseCmd(c) {
    var h = S.house || {}, a = agent(c.agent), item, list;
    if (!a || a.status !== 'online' || S.call) { toast((a ? a.name : String(c.agent)) + ' is not connected', 'error'); return; }
    if (typeof c.scene === 'string') {
      list = Array.isArray(h.scenes) ? h.scenes : [];
      item = list.filter(function (s) { return s.agent === c.agent && s.id === c.scene; })[0];
    } else {
      list = Array.isArray(h.devices) ? h.devices : [];
      item = list.filter(function (d) { return d.agent === c.agent && d.id === c.id; })[0];
      if (item && (!Array.isArray(item.can) || item.can.indexOf(c.action) < 0)) return;
    }
    if (!item || item.pending) return;
    var dead = String(item.id).indexOf('dead') >= 0;
    item.failed = false;
    item.pending = typeof c.scene === 'string' ? { since_ms: Date.now() } : { action: c.action, level: c.action === 'level' ? c.level : null, since_ms: Date.now() };
    push();
    setTimeout(function () {
      if (!dead) {
        if (typeof c.scene !== 'string') { houseApply(item, c); item.updated_ms = Date.now(); }
        item.pending = null;
        push();
        return;
      }
      setTimeout(function () {
        item.pending = null; item.failed = true;
        push();
        setTimeout(function () { item.failed = false; push(); }, 3000);
      }, 2100);
    }, 900);
  }

  /* what the core does with a tap on a card or a view */
  function interact(c) {
    var item, block, row, v;
    if (c.target === 'card') {
      item = findBy(S.feed, c.id);
      if (!item || item.kind !== 'card') return;
      if (c.kind === 'button') {
        if (item.answered || !(item.buttons || []).some(function (b) { return b.id === c.button; })) return;
        item.answered = c.button;
      } else if (c.kind === 'check') {
        row = findBy(item.checklist || [], c.item);
        if (!row || typeof c.checked !== 'boolean') return;
        row.checked = c.checked;
      } else return;
      push();
      return;
    }
    v = findBy(S.views, c.id);
    block = v ? findBy(v.blocks, c.block) : null;
    if (!block) return;
    if (c.kind === 'check' && block.type === 'checklist') {
      row = findBy(block.items, c.item);
      if (!row || typeof c.checked !== 'boolean') return;
      row.checked = c.checked;
    } else if (c.kind === 'step' && block.type === 'steps') {
      if (typeof c.current !== 'number' || c.current < 0 || c.current >= block.items.length) return;
      block.current = c.current;
    } else if (c.kind === 'step_timer' && block.type === 'steps') {
      var step = block.items[c.item];
      if (!step || !step.timer_minutes) return;
      S.timers.push({ id: 'st' + Date.now(), label: step.text.slice(0, 40), ends: Date.now() + step.timer_minutes * MIN, agent: v.agent, rang: 0 });
    } else if (c.kind === 'button' && block.type === 'buttons') {
      toast('Told ' + agentName(v.agent) + ': ' + c.button);
      return;
    } else return;
    push();
  }
  function agentName(id) { var a = agent(id); return a ? a.name : id; }

  window.HubNative = {
    send: function (json) {
      var c = JSON.parse(json);
      window.__sent.push(c);
      handle(c);
    }
  };
  window.__mock = {
    state: function () { return JSON.parse(JSON.stringify(S)); },
    push: push,
    emit: emit,
    navigate: function (page, agentId, by, id) {
      var m = { type: 'navigate', page: page, agent: agentId || null, by: by || agentId || 'bob' };
      if (id) m.id = id;
      emit(m);
    },
    design: function (spec) {
      if (spec === null) { S.design = null; designUndo = null; push(); return; }
      setDesign(makeDesign(spec));
    },
    toast: function (message) { var m = { type: 'toast' }; Object.keys(message || {}).forEach(function (k) { m[k] = message[k]; }); emit(m); },
    prompt: function (p) { S.prompt = p || null; push(); },
    /* an object of state.music fields (the rest is filled in: access and installed on, the app named when a title is given), or null for nothing loaded */
    music: function (o) {
      var m = Object.assign({}, EMPTY_MUSIC, o || {});
      if (m.title && !m.app) { m.app = 'Apple Music'; m.package = m.browse ? 'web' : 'com.apple.android.music'; }
      if (m.title && !m.at) m.at = Date.now();
      S.music = m;
      push();
      sendArt();
    },
    musicArt: function (id, data) { emit({ type: 'music_art', id: id, data: data }); },
    /* raw messages of the web player's lists: a music_list message as it is, and the picture of a row */
    musicList: function (msg) { var m = { type: 'music_list' }; Object.keys(msg || {}).forEach(function (k) { m[k] = msg[k]; }); emit(m); },
    musicThumb: function (id, data) { emit({ type: 'music_thumb', id: id, data: data }); },
    /* state.house and state.camera exactly as given (nothing is filled in or checked), pushed at once */
    house: function (o) { S.house = JSON.parse(JSON.stringify(o === undefined ? null : o)); push(); },
    camera: function (o) { S.camera = o === undefined || o === null ? null : JSON.parse(JSON.stringify(o)); push(); },
    /* state.live exactly as given (nothing is filled in or checked), null for none, pushed at once */
    live: function (o) { S.live = o === undefined || o === null ? null : JSON.parse(JSON.stringify(o)); push(); }
  };
})();
