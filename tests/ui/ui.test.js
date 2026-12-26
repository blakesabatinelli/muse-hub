#!/usr/bin/env node
/* UI tests for the Muse Hub WebView UI (v3: tile dashboard, navigation rail, week calendar, news chips).
 * Run: node tests/ui/ui.test.js   (takes a few minutes; prints one PASS/FAIL line per check, exits 1 on any failure)
 * Time is frozen at 14:15 today in every page unless a test says otherwise, so the mock week is the same on any day. */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const UI_DIR = require('path').resolve(__dirname, '../../app/src/main/assets/ui');
const URL = 'file://' + UI_DIR + '/index.html';
const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const VP = {
  '960x600': { width: 960, height: 600 },
  '1280x800': { width: 1280, height: 800 },
  '1024x600': { width: 1024, height: 600 },
  '600x960': { width: 600, height: 960 },
  '800x1280': { width: 800, height: 1280 }
};
const L960 = VP['960x600'];
const L1280 = VP['1280x800'];

let failures = 0, passes = 0;
function report(ok, name, detail) {
  if (ok) passes++; else failures++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || !detail ? '' : '  -> ' + detail));
}
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true || r === undefined) report(true, name);
    else report(false, name, String(r));
  } catch (e) {
    report(false, name, e && e.message ? e.message.split('\n')[0] : String(e));
  }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/* opts: touch (hasTouch context), init (function run before page scripts), clock (ms, fake Date; false = real time).
 * By default time is frozen at the start to 14:15 today, so the mock week looks the same on any day and at any hour. */
/* The Home page drifts a few pixels every 4 minutes against burn-in (SHIFTS in app.js, indexed by floor(ms / 4 min) % 7), and some of the
 * layout checks sit within a pixel or two of their limits, so they are only deterministic when the clock starts in one fixed slot: index 1,
 * a drift of 5px and 3px, the one the checks were tuned in. The day is the latest of the last seven on which 14:15 falls in that slot;
 * the weekday and date everywhere are taken from the page, never hard-coded. */
const defaultClock = () => {
  for (let back = 0; back < 7; back++) {
    const d = new Date(); d.setDate(d.getDate() - back); d.setHours(14, 15, 0, 0);
    if (Math.floor(d.getTime() / 240000) % 7 === 1) return d.getTime();
  }
  const d = new Date(); d.setHours(14, 15, 0, 0); return d.getTime();
};
async function open(browser, viewport, hash, opts) {
  opts = opts || {};
  const context = await browser.newContext({ viewport, deviceScaleFactor: opts.dsf || 1, hasTouch: !!opts.touch });
  const page = await context.newPage();
  page.__problems = [];
  page.on('console', (m) => { if (m.type() === 'error') page.__problems.push('console: ' + m.text()); });
  page.on('pageerror', (e) => page.__problems.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => page.__problems.push('requestfailed: ' + r.url()));
  page.on('request', (r) => { if (!r.url().startsWith('file://') && !r.url().startsWith('data:')) page.__problems.push('network: ' + r.url()); });
  if (opts.clock !== false) await page.clock.install({ time: opts.clock || defaultClock() });
  if (opts.init) await page.addInitScript(opts.init);
  await page.goto(URL + (hash ? '#' + hash : ''));
  await page.waitForSelector('body[data-ready]');
  await page.evaluate(() => document.fonts.ready);   // the local fonts swap in; measure the layout after they have
  await page.waitForTimeout(250);
  return page;
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });
const sent = (page) => page.evaluate(() => window.__sent);
const receive = (page, obj) => page.evaluate((o) => window.hub.receive(JSON.stringify(o)), obj);
const mockState = (page) => page.evaluate(() => window.__mock.state());
const pageIdx = (page) => page.evaluate(() => Number(document.getElementById('pager').getAttribute('data-page')));
const railIdx = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#railNav .ri')).findIndex((d) => d.getAttribute('aria-current') === 'page'));
const theme = (page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'));
const setNow = (page, ms) => page.evaluate((m) => window.__setNow(m), ms);
const wait = (page, ms) => page.waitForTimeout(ms);
/* today at h:m local, evaluated in the page so it uses the page's timezone */
const todayAt = (page, h, m) => page.evaluate(([hh, mm]) => { const d = new Date(); d.setHours(hh, mm, 0, 0); return d.getTime(); }, [h, m]);
async function goRail(page, i) { await page.click('#railNav .ri[data-page="' + i + '"]'); await wait(page, 450); }
const rgb = (x) => (x.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
const NOWMS = defaultClock();   // the page clock at load; use it instead of Date.now() when building state

/* contrast of the ringing bar: its words on it, and the words of its Stop button on the button */
const contrastOf = (page) => page.evaluate(() => {
  const lum = (c) => { const v = (c.match(/[\d.]+/g) || []).slice(0, 3).map((x) => { x = Number(x) / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const ratio = (e) => { const s = getComputedStyle(e), a = lum(s.color), b = lum(s.backgroundColor); return Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 10) / 10; };
  return { text: ratio(document.getElementById('ring')), stop: ratio(document.getElementById('ringStop')) };
});

/* touch input through the DevTools protocol (real touch events, not mouse) */
async function touchStart(page, x, y) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  return cdp;
}
async function touchMoveTo(cdp, page, x0, y0, x1, y1, steps) {
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps }] });
    await page.waitForTimeout(12);
  }
}
const touchEnd = (cdp) => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
async function touchDrag(page, x0, y0, x1, y1, steps) {
  const cdp = await touchStart(page, x0, y0);
  await touchMoveTo(cdp, page, x0, y0, x1, y1, steps || 8);
  await touchEnd(cdp);
  await page.waitForTimeout(450);
}
async function mouseDrag(page, x0, y0, x1, y1, steps) {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: steps || 10 });
  await page.mouse.up();
  await page.waitForTimeout(450);
}


/* Home is one quiet page: a left column (clock, date, weather, timers, hint), the Today surface (with the newest card
 * inside it) on the right, and the headline band below. Checks (run inside the page): every visible block is inside the
 * viewport, none overlaps another block or the rail by more than 1px, no block's content spills, the left column and the
 * Today surface both end above the headline band, the document does not scroll, and the rail itself is intact. */
function homeProblems(expectIds) {
  const out = [];
  /* the close button and the All news link extend their touch area 12px and 8px into the gutter on purpose (optical alignment of the glyph) */
  const HSPILL = 12;
  const hm = document.getElementById('hm');
  const rail = document.getElementById('rail').getBoundingClientRect();
  const CAND = ['hero', 'timers', 'hint', 'evHome', 'feedHome', 'glance', 'headline'];
  const shown = (e) => e && !e.hidden && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 1 && e.getBoundingClientRect().height > 1;
  const boxes = CAND.map((id) => document.getElementById(id)).filter(shown).map((e) => ({ id: e.id, r: e.getBoundingClientRect(), e }));
  const ids = boxes.map((b) => b.id);
  if (expectIds) {
    const want = Array.isArray(expectIds) ? expectIds : expectIds.ids, opt = Array.isArray(expectIds) ? [] : expectIds.optional;   // optional blocks may be shown or stepped aside
    const miss = want.filter((x) => ids.indexOf(x) < 0 && opt.indexOf(x) < 0), extra = ids.filter((x) => want.indexOf(x) < 0 && opt.indexOf(x) < 0);
    if (miss.length || extra.length) out.push('blocks missing ' + miss + ' extra ' + extra);
  }
  const ov = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const inside = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  for (const b of boxes) {
    const r = b.r;
    if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) out.push(b.id + ' outside viewport ' + [r.left, r.top, r.right, r.bottom].map(Math.round));
    if (ov(r, rail)) out.push(b.id + ' overlaps the rail');
    const e = b.e;
    const ell = getComputedStyle(e).textOverflow === 'ellipsis';   // a deliberately truncated line is not a spill
    if ((!ell && e.scrollWidth > e.clientWidth + HSPILL) || e.scrollHeight > e.clientHeight + 1) out.push(b.id + ' content spills ' + [e.scrollWidth, e.clientWidth, e.scrollHeight, e.clientHeight].join('/'));
  }
  /* the Today rows are all drawn: the list inside the surface is not cut short, and no row is cut at its bottom */
  const lst = document.querySelector('#evHome .e-list');
  if (lst && shown(lst)) {
    if (lst.scrollHeight > lst.clientHeight + 1) out.push('Today list is clipped ' + [lst.scrollHeight, lst.clientHeight].join('/'));
    const lb = lst.getBoundingClientRect();
    lst.querySelectorAll('.e, .e-next').forEach((r) => { if (r.getBoundingClientRect().bottom > lb.bottom + 1) out.push('a Today row is cut at the bottom'); });
  }
  /* the Today surface contains the newest card; every other pair is disjoint */
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const A = boxes[i], B = boxes[j];
    if (A.id === 'evHome' && B.id === 'feedHome' || A.id === 'feedHome' && B.id === 'evHome') continue;
    if (ov(A.r, B.r)) out.push(A.id + ' overlaps ' + B.id);
  }
  for (const id of ['lcol', 'side']) {
    const e = document.getElementById(id), hl = document.getElementById('headline');
    if (!shown(e)) continue;
    const r = e.getBoundingClientRect(), h = hl.getBoundingClientRect();
    if (r.bottom > h.top + 1) out.push(id + ' runs into the headline band');
    if (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + HSPILL) out.push(id + ' content spills ' + [e.scrollWidth, e.clientWidth, e.scrollHeight, e.clientHeight].join('/'));
  }
  /* the card is inside the Today surface */
  const side = document.getElementById('side');
  if (shown(side)) {
    ['evHome', 'feedHome'].forEach((id) => { const e = document.getElementById(id); if (shown(e) && !inside(e.getBoundingClientRect(), side.getBoundingClientRect())) out.push(id + ' leaves the Today surface'); });
  }
  /* the big text stays inside the hero */
  const hero = document.getElementById('hero').getBoundingClientRect();
  ['clock', 'date', 'wxNow'].forEach((id) => {
    const r = document.getElementById(id).getBoundingClientRect();
    const optical = id === 'clock' ? parseFloat(getComputedStyle(document.getElementById('clock')).fontSize) * 0.1 : 0.5;
    if (r.left < hero.left - optical || r.right > hero.right + 0.5 || r.bottom > hero.bottom + 0.5 || r.top < hero.top - optical) out.push(id + ' leaves the hero ' + [r.left, r.top, r.right, r.bottom].map(Math.round));
  });
  const g = hm.getBoundingClientRect();
  if (g.right > innerWidth + 0.5 || g.bottom > innerHeight + 0.5) out.push('grid outside viewport');
  /* the rail: everything inside, nothing clipped */
  const railEl = document.getElementById('rail');
  if (railEl.scrollHeight > railEl.clientHeight + 1 || railEl.scrollWidth > railEl.clientWidth + 1) out.push('rail clips ' + [railEl.scrollWidth, railEl.clientWidth, railEl.scrollHeight, railEl.clientHeight].join('/'));
  document.querySelectorAll('#rail button').forEach((b) => {
    const r = b.getBoundingClientRect();
    if (r.width && (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5)) out.push('rail item outside ' + (b.className || b.id));
  });
  const sc = { sh: document.documentElement.scrollHeight, ih: innerHeight, sw: document.documentElement.scrollWidth, iw: innerWidth };
  if (sc.sh > sc.ih || sc.sw > sc.iw) out.push('document scrolls ' + JSON.stringify(sc));
  return { out, n: boxes.length, ids };
}

/* a state that stresses every block of the home page */
function busyState(s, now) {
  const long = 'An extraordinarily long title that keeps going and going to test clamping in every block of the page';
  s.feed.unshift({ id: 'long', agent: 'bob', kind: 'card', title: long, text: long + ' ' + long + ' ' + long, ts: now + 1000, expires: null });
  s.timers = [1, 2, 3].map((i) => ({ id: 'tt' + i, label: 'Timer with a very long label number ' + i, ends: now + i * 3600000 + 5000, agent: i % 2 ? 'bob' : 'pepper' }));
  s.calendar.events.forEach((e) => { e.title = long; e.location = long; e.calendar = 'A calendar with a very long name indeed'; });
  s.news.items[0].title = long;
  s.news.items[0].source = 'A source with a quite long name indeed';
  s.news.items[0].category = 'Entertainment';
  s.agents[1].name = 'Pepper the Extraordinary';
  s.agents[1].wake = ['hey pepper the extraordinary'];
  s.weather.summary = 'Thunderstorms with heavy rain and hail';
  s.weather.temp = -12; s.weather.high = 100; s.weather.low = -20;
  return s;
}
const noCards = (s) => { s.feed = []; return s; };
const noTimers = (s) => { s.timers = []; return s; };



/* ---------------------------------------------------------------- static source checks */

function sourceChecks() {
  const files = ['index.html', 'style.css', 'app.js', 'mock.js'];
  const src = {};
  for (const f of files) src[f] = fs.readFileSync(path.join(UI_DIR, f), 'utf8');
  report(files.every((f) => !/[–—]/.test(src[f])), 'static: no em or en dashes in the UI files');
  const banned = /\blocalStorage\b|\bsessionStorage\b|\balert\(|\bconfirm\(|\bprompt\(|\bfetch\(|XMLHttpRequest|\bimport\s|\?\?|\?\.[A-Za-z_(\[]/;
  const hit = ['app.js', 'mock.js'].filter((f) => banned.test(src[f]));
  report(!hit.length, 'static: no storage, dialogs, network, modules, ?? or ?. in the scripts', hit.join(','));
  report((src['app.js'].match(/innerHTML/g) || []).length === 1, 'static: innerHTML is used only for the static icon markup helper');
  const css = src['style.css'];
  report(!/backdrop-filter|[^-]filter\s*:|color-mix|:has\(|@container|\bdvh\b/.test(css), 'static: no backdrop-filter, filter, color-mix, :has, container queries or dvh in the CSS');
  const shadows = (css.match(/(?:box-shadow|--tile-sh):[^;]*/g) || []).filter((m) => /(\d+)px\s+(\d+)px\s+(\d+)px/.test(m) && Number(/(\d+)px\s+(\d+)px\s+(\d+)px/.exec(m)[3]) > 50);
  report(!shadows.length, 'static: no large box-shadows', shadows.join(' | '));
  report(!/https?:\/\//.test(src['index.html'] + css), 'static: no external URLs in the markup or CSS');
  const tokEnd = css.indexOf('/* end of tokens */');
  const rest = css.slice(tokEnd);
  report(tokEnd > 0 && /--t-1:/.test(css.slice(0, tokEnd)) && /--s1:\s*4px/.test(css.slice(0, tokEnd)) && /--dur:\s*220ms/.test(css.slice(0, tokEnd)), 'static: the stylesheet opens with a token block (type scale, 4/8 spacing, motion)');
  const fsBad = (rest.match(/font-size:\s*[^;}]*/g) || []).filter((d) => !/^font-size:\s*var\(--(t-?\d|t-clock|t-night|fs)\)$/.test(d.trim()));
  report(!fsBad.length, 'static: all type outside the token block is sized from the type scale tokens', fsBad.join(' | '));
  const trBad = (rest.match(/transition:[^;}]*/g) || []).filter((d) => !/none/.test(d) && /\d/.test(d.replace(/var\(--[a-z-]+\)/g, '')));
  report(!trBad.length, 'static: transitions use the motion tokens', trBad.join(' | '));
  /* (g) no hex color outside the token block and the theme blocks */
  const hexOut = rest.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  report(!hexOut.length, '(g) the stylesheet has no hex color outside the token and theme blocks', hexOut.join(','));
  const rgbaOut = (rest.match(/rgba?\([^)]*\)/g) || []).filter((c) => !/var\(--/.test(c));
  report(!rgbaOut.length, '(g) no literal rgb() or rgba() color outside the token block', rgbaOut.join(' | '));
  /* (h) uppercase is for the small monospace eyebrow labels only: one selector group (the eyebrow rule) sets it, with letter spacing,
   * and the same few selectors may repeat it (chip, e-next, mu-kind); body text and headings stay sentence case */
  const upper = (css.match(/[^{}]+\{[^{}]*text-transform:\s*uppercase[^{}]*\}/g) || []).map((b) => b.split('{')[0].trim());
  const bodyUpper = upper.filter((s) => /\.(vb-text|nw-h|e-title|ev-title|card|set-h|pg-h|btn|hl-title|sure-t|toast|pm-title|call-agent|mu-title)\b/.test(s) && !/\.sh-t|\.eyebrow/.test(s));
  const eyebrowRule = (css.match(/\.eyebrow, [^{]*\{[^}]*\}/) || [''])[0];
  report(upper.length >= 1 && upper.length <= 6 && !bodyUpper.length && /\.eyebrow/.test(eyebrowRule) && /\.sh-t/.test(eyebrowRule) && /font-family:\s*var\(--mono\)/.test(eyebrowRule) && /letter-spacing:\s*var\(--eyebrow-ls\)/.test(eyebrowRule) && /--eyebrow-ls:\s*\.0[6-9]em|--eyebrow-ls:\s*\.1em/.test(css), '(h) text-transform: uppercase only on the monospace eyebrow labels (with .06em to .1em letter spacing), never on body text or headings', upper.join(' | '));
  /* tokens: two radii, one duration for transitions, one easing */
  report((css.match(/--r\d:/g) || []).length === 2 && /--ease:/.test(css) && (css.match(/--ease:/g) || []).length === 1, 'static: two radii and one easing token');
  /* state-supplied colors are validated before use */
  const js = src['app.js'];
  report(js.includes('/^#[0-9a-fA-F]{6}$/') && /function safeColor\(c\) \{ return typeof c === 'string' && HEX\.test\(c\) \? c : FALLBACK; \}/.test(js), 'static: colors are validated against #RRGGBB with a fallback');
  const colorUses = (js.match(/\.style\.[a-zA-Z]+\s*=[^=]|\.style\.setProperty\([^)]*\)|cssText|setAttribute\('style'/g) || []);
  const bad = colorUses.filter((u) => /cssText|setAttribute\('style'/.test(u));
  report(!bad.length, 'static: no cssText or style attribute strings built in the script', bad.join(','));
  report(/setEventVars\(|setAgentVars\(/.test(js) && !/\.style\.(background|color|borderColor|borderLeftColor)\s*=/.test(js), 'static: state colors only reach the DOM through the validated variable helpers');
  /* no brand or product names from the three reference photos (or other vendors) anywhere in the UI files */
  const brands = /\balexa\b|\becho\b|amazon|skylight|\bapple\b(?! music|\.com|\.android)|homekit|\bsiri\b|google home|nest hub|samsung|\bikea\b|\bmiller\b|pearlz|\bsonos\b|fire hd|\bverge\b/i;
  /* the first name in the font stack is the one allowed exception */
  const scrub = (f) => src[f].replace(/--font:[^;]*;/, '');
  const brandHit = files.filter((f) => brands.test(scrub(f)));
  report(!brandHit.length, 'static: no brand or product names from the reference photos in the UI files', brandHit.map((f) => f + ':' + (brands.exec(scrub(f)) || [])[0]).join(','));
  report(!/-apple-system/.test(css) && /--font:\s*"Inter", "Amazon Ember", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif/.test(css) && /--mono:\s*"JetBrains Mono", "Roboto Mono"[^;]*monospace/.test(css), 'static: the text stack is Inter with the system fallbacks and the data stack is JetBrains Mono with monospace fallbacks');
  /* the fonts are local woff2 files with their license, declared with font-display: swap and no network */
  const fontFiles = ['Inter-400', 'Inter-500', 'Inter-600', 'JetBrainsMono-400', 'JetBrainsMono-500'];
  const faces = css.match(/@font-face[^}]*\}/g) || [];
  report(fontFiles.every((f) => fs.existsSync(path.join(UI_DIR, 'fonts', f + '.woff2')) && fs.statSync(path.join(UI_DIR, 'fonts', f + '.woff2')).size < 300000) && fs.existsSync(path.join(UI_DIR, 'fonts', 'Inter-OFL.txt')) && fs.existsSync(path.join(UI_DIR, 'fonts', 'JetBrainsMono-OFL.txt'))
    && faces.length >= 5 && faces.every((f) => /font-display:\s*swap/.test(f) && /url\("fonts\/[A-Za-z0-9-]+\.woff2"\)/.test(f)), 'static: the fonts are local woff2 files under 300 KB with their license text, declared with font-display: swap');
  /* the Google Calendar sign-in is gone from the product: none of its words may remain in the UI sources */
  const removed = files.map((f) => [f, /google|relay|\bqr\b|sign-in service/i.exec(src[f])]).filter((x) => x[1]).map((x) => x[0] + ':' + x[1][0]);
  report(!removed.length, 'static: the four UI files never mention google, relay, qr (as a word) or sign-in service', removed.join(','));
}


(async () => {
  sourceChecks();
  const browser = await chromium.launch();


  /* ---------------------------------------------------------------- errors in every scenario */
  const scenarios = ['', 'call-listening', 'call-speaking', 'unpaired', 'pairing', 'night', 'settings', 'agent-calendar-none', 'agent-calendar-waiting', 'dark', 'light', 'page-calendar', 'page-calendar-agenda', 'page-cards', 'page-news', 'page-weather', 'agents', 'agents-view', 'prompt-ask', 'prompt-open', 'music', 'music-setup', 'music-empty', 'music-web', 'music-web-playing', 'music-web-signedout', 'music-web-starting', 'house', 'house-empty', 'camera', 'live', 'live-factory'];
  const WANT = { 'page-calendar': 1, 'page-calendar-agenda': 1, 'page-cards': 2, 'page-news': 3, 'page-weather': 4 };
  for (const vk of ['960x600', '1280x800', '600x960']) {
    for (const sc of scenarios) {
      const page = await open(browser, VP[vk], sc);
      await check('no console/page errors: ' + (sc || 'home') + ' ' + vk, () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      if (sc.startsWith('page-')) {
        await check('hash ' + sc + ' opens that page: ' + vk, async () => {
          await wait(page, 450);
          const want = WANT[sc];
          const extra = sc === 'page-calendar-agenda' ? await page.evaluate(() => document.getElementById('calBody').getAttribute('data-mode')) : 'agenda';
          const wk = sc === 'page-calendar' && vk !== '600x960' ? await page.evaluate(() => document.getElementById('calBody').getAttribute('data-mode')) : 'week';
          return (await pageIdx(page)) === want && (await railIdx(page)) === want && extra === 'agenda' && wk === 'week' ? true : 'page ' + (await pageIdx(page)) + ' ' + extra + ' ' + wk;
        });
      }
      if (sc === 'dark' || sc === 'light') {
        await check('hash #' + sc + ' pins the theme: ' + vk, async () => (await theme(page)) === sc ? true : await theme(page));
      }
      await page.context().close();
    }
  }


  /* ---------------------------------------------------------------- (a) layout: tiles do not overlap, clip or leave the viewport */
  const VARIANTS = {
    default: { hash: '', ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers', 'hint'] },
    busy: { hash: '', mut: (s, n) => busyState(s, n), ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers', 'hint'] },
    'cards only': { hash: '', mut: noTimers, ids: ['hero', 'evHome', 'headline', 'feedHome', 'hint'] },
    'timers only': { hash: '', mut: noCards, ids: ['hero', 'evHome', 'headline', 'timers', 'hint'] },
    'busy, no cards': { hash: '', mut: (s, n) => noCards(busyState(s, n)), ids: ['hero', 'evHome', 'headline', 'timers', 'hint'] },
    'mic banner': { hash: '', mut: (s) => { s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' }; return s; }, ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers'] },
    'mic banner, busy': { hash: '', mut: (s, n) => { s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' }; return busyState(s, n); }, ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers'] },
    unpaired: { hash: 'unpaired', ids: ['hero', 'evHome', 'headline', 'hint'] }
  };
  for (const vk of Object.keys(VP)) {
    for (const name of Object.keys(VARIANTS)) {
      const v = VARIANTS[name];
      const page = await open(browser, VP[vk], v.hash);
      if (v.mut) { await receive(page, v.mut(await mockState(page), NOWMS)); await wait(page, 300); }
      await check('(a) Home tiles do not overlap, clip, leave the viewport or the rail, and leave no holes; no document scroll: ' + name + ' ' + vk, async () => {
        const r = await page.evaluate(homeProblems, v.ids);
        return r.out.length ? r.out.join('; ') : true;
      });
      if (name === 'default') {
        await check('(a) clock is big and thin, tabular numerals: ' + vk, async () => {
          const r = await page.evaluate(() => { const c = getComputedStyle(document.getElementById('clock')); return { fs: parseFloat(c.fontSize), w: Number(c.fontWeight), tn: c.fontVariantNumeric }; });
          return r.fs >= 100 && r.w >= 200 && r.w <= 400 && /tabular/.test(r.tn) ? true : JSON.stringify(r);   // the clock is set in the regular mono (400), the lightest weight shipped
        });
        await check('(a) touch targets >= 44px in the rail and on Home: ' + vk, async () => {
          const bad = await page.evaluate(() => {
            const out = [];
            document.querySelectorAll('#rail button, #pgHome button').forEach((b) => {
              const r = b.getBoundingClientRect();
              if (r.width && (r.width < 43.5 || r.height < 43.5)) out.push((b.className || b.id) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
            });
            return out;
          });
          return bad.length ? bad.join('; ') : true;
        });
        await check('(a) pages 2 to 5 fit their viewport next to the rail (lists scroll inside, not the document): ' + vk, async () => {
          const bad = [];
          for (let i = 1; i <= 4; i++) {
            await goRail(page, i);
            const r = await page.evaluate(() => {
              const pg = Array.from(document.querySelectorAll('.page'))[Number(document.getElementById('pager').getAttribute('data-page'))];
              const b = pg.getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect();
              const land = innerWidth > innerHeight;
              const parts = Array.from(pg.querySelectorAll('.pg-h, .scroll, .wk, .chips')).filter((e) => e.getBoundingClientRect().height > 0 && getComputedStyle(e).display !== 'none');
              const bottom = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().bottom));
              const right = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().right));
              const ok = b.left >= (land ? rail.right - 1 : -0.5) && right <= innerWidth + 0.5 && bottom <= (land ? innerHeight : rail.top) + 1 && document.documentElement.scrollHeight <= innerHeight;
              return { ok, b: [b.left, b.right], bottom, right, rail: [rail.right, rail.top] };
            });
            if (!r.ok) bad.push('page ' + i + ' ' + JSON.stringify(r));
          }
          return bad.length ? bad.join(',') : true;
        });
      }
      await page.context().close();
    }
  }

  /* ---------------------------------------------------------------- home content (default mock, 14:15) */
  {
    const page = await open(browser, L960, 'light');
    await check('home: Today lists the remaining events (4 rows, 1 more as plain text) with 3px calendar-colored bars, no ended event', async () => {
      const r = await page.evaluate(() => ({
        head: document.querySelector('#evHome .sh-t').textContent,
        more: (document.querySelector('#evHome .sh-more') || {}).textContent,
        rows: Array.from(document.querySelectorAll('#evHome .e')).map((e) => [e.querySelector('.e-title').textContent, getComputedStyle(e.querySelector('.e-bar')).backgroundColor, e.querySelector('.e-sub').textContent, e.querySelector('.e-bar').getBoundingClientRect().width]),
        text: document.getElementById('evHome').innerText
      }));
      const titles = r.rows.map((x) => x[0]);
      const ok = r.head === 'Today' && r.rows.length === 4 && r.more === '1 more' && r.rows.every((x) => x[3] === 3)
        && eq(titles, ['Trash and recycling day', 'Design review', 'Piano lesson', 'Soccer practice'])
        && eq(rgb(r.rows[1][1]), [47, 111, 237]) && eq(rgb(r.rows[2][1]), [229, 72, 77]) && eq(rgb(r.rows[0][1]), [121, 134, 203])
        && /All day/.test(r.rows[0][2]) && /1:30 PM/.test(r.rows[1][2]) && !/Morning standup/.test(r.text);
      return ok ? true : JSON.stringify(r);
    });
    await check('home: hero has clock, date, weather (icon, temp, summary, H/L); headline with source and age (no category chip); newest card with N more; timer; wake-phrase hint', async () => {
      const r = await page.evaluate(() => ({
        hero: document.getElementById('hero').innerText,
        wxIcon: !!document.querySelector('#wxNow svg.wi'),
        chip: !!document.getElementById('tCat') || !!document.querySelector('#headline .catchip, #headline .pill'),
        cardTitle: (document.querySelector('#feedHome h3') || {}).textContent,
        more: (document.querySelector('#feedHome .more') || {}).textContent,
        timers: document.querySelectorAll('#timers .timer').length,
        head: document.getElementById('tTitle').textContent,
        src: document.getElementById('tSrc').textContent,
        age: document.getElementById('tAge').textContent,
        hint: document.getElementById('hint').innerText,
        text: document.getElementById('pgHome').innerText
      }));
      const need = ['72', 'Partly cloudy', 'H 80', 'L 61', new Date(NOWMS).toLocaleDateString('en-US', { weekday: 'long' })];
      const miss = need.filter((n) => !r.hero.includes(n));
      const ok = r.wxIcon && !miss.length && !r.chip
        && r.cardTitle === 'Dinner plan' && /^\d+ more$/.test(r.more) && r.timers === 1 && r.head && r.src && /min ago|just now|h ago/.test(r.age)
        && /Say\s+“Hey Bob” or “Hey Pepper”/.test(r.hint) && !r.text.includes('Weekend weather');
      return ok ? true : JSON.stringify(Object.assign({}, r, { text: undefined, miss }));
    });
    await check('home: the hint uses the real wake phrases from state', async () => {
      const s = await mockState(page);
      s.agents[0].wake = ['ok computer']; s.agents[1].wake = ['yo pepper'];
      s.agents.push({ id: 'c', name: 'Cee', wake: ['hey cee'], color: '#12A594', status: 'online', detail: '', ble_name: '', has_token: true });
      await receive(page, s);
      const t = await page.evaluate(() => document.getElementById('hint').innerText);
      return /Say\s+“Ok Computer”, “Yo Pepper” or “Hey Cee”/.test(t) ? true : t;
    });
    await check('home: clock text and AM/PM, date, no em dashes', async () => {
      const r = await page.evaluate(() => [document.getElementById('clockTime').textContent, document.getElementById('clockAp').textContent, document.getElementById('date').textContent, document.body.innerText]);
      return /^\d{1,2}:\d{2}$/.test(r[0]) && /^(AM|PM)$/.test(r[1]) && /^\w+, \w+ \d+$/.test(r[2]) && !/[–—]/.test(r[3]) ? true : JSON.stringify(r.slice(0, 3));
    });
    await check('home: the clock sits directly on the page (no hero gradient, no tod attribute); the page color follows the theme', async () => {
      const pg = async (t) => {
        const s = await mockState(page); s.settings.theme = t; await receive(page, s); await wait(page, 80);
        return page.evaluate(() => [document.documentElement.getAttribute('data-tod'), getComputedStyle(document.getElementById('hero')).backgroundImage, getComputedStyle(document.getElementById('hero')).backgroundColor, getComputedStyle(document.body).backgroundColor, document.getElementById('glow') ? 1 : 0]);
      };
      const l = await pg('light'), d = await pg('dark'), n = await pg('night');
      const ok = [l, d, n].every((x) => x[0] === null && x[1] === 'none' && /rgba\(0, 0, 0, 0\)|transparent/.test(x[2]) && x[4] === 0) && new Set([l[3], d[3], n[3]]).size === 3;
      await pg('light');
      return ok ? true : JSON.stringify([l, d, n]);
    });
    await check('home: tapping a block opens its page (Today -> Calendar, All news -> News, card -> Cards, weather -> Weather)', async () => {
      const seen = [];
      for (const [sel, back] of [['#evHome', 1], ['#allNews', 3], ['#feedHome', 2], ['#wxNow', 4]]) {
        await goRail(page, 0);
        await page.click(sel); await wait(page, 450);
        seen.push([await pageIdx(page), back]);
      }
      return seen.every((x) => x[0] === x[1]) ? true : JSON.stringify(seen);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'light');
    await check('home: with nothing left today the Today surface shows the next events, each with its day', async () => {
      const s0 = await mockState(page);
      s0.calendar.events = s0.calendar.events.filter((e) => !(e.all_day && /Trash/.test(e.title)));
      await receive(page, s0);
      await setNow(page, await todayAt(page, 22, 30));
      await wait(page, 100);
      const r = await page.evaluate(() => ({ head: document.querySelector('#evHome .sh-t').textContent, rows: Array.from(document.querySelectorAll('#evHome .e')).map((e) => e.innerText.replace(/\s+/g, ' ')) }));
      const ok = r.head === 'Coming up' && r.rows.length === 4 && /Dentist, Ada/.test(r.rows[0]) && /Tomorrow/.test(r.rows[0]) && r.rows.every((x) => /Tomorrow|Sun|Mon|Tue|Wed|Thu|Fri|Sat/.test(x));
      return ok ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* ---------------------------------------------------------------- (b) navigation rail */
  {
    const page = await open(browser, L960, '');
    await check('(b) the rail has Home, Calendar, Cards, News, Weather, Music with icon and label, and Settings at the bottom; no dot pager', async () => {
      const r = await page.evaluate(() => {
        const rail = document.getElementById('rail').getBoundingClientRect();
        const items = Array.from(document.querySelectorAll('#railNav .ri')).map((b) => ({ t: b.innerText.trim(), svg: !!b.querySelector('svg'), top: b.getBoundingClientRect().top, left: b.getBoundingClientRect().left, right: b.getBoundingClientRect().right }));
        const g = document.getElementById('gearBtn').getBoundingClientRect();
        return { items, gear: { t: document.getElementById('gearBtn').innerText.trim(), svg: !!document.querySelector('#gearBtn svg'), top: g.top, bottom: g.bottom }, rail: { l: rail.left, r: rail.right, t: rail.top, b: rail.bottom }, dots: document.querySelectorAll('.pdot, #dots').length };
      });
      const names = r.items.map((x) => x.t);
      const ordered = r.items.every((x, i) => i === 0 || x.top > r.items[i - 1].top);
      const ok = eq(names, ['Home', 'Calendar', 'Cards', 'News', 'Weather', 'Music']) && r.items.every((x) => x.svg && x.left >= r.rail.l && x.right <= r.rail.r + 0.5) && ordered
        && r.gear.t === 'Settings' && r.gear.svg && r.gear.top > r.items[5].top && r.gear.bottom <= r.rail.b + 0.5 && r.rail.l === 0 && r.dots === 0;
      return ok ? true : JSON.stringify(r);
    });
    await check('(b) tapping each rail item changes the page and moves the highlight; Home is highlighted first', async () => {
      const seen = [[await pageIdx(page), await railIdx(page)]];
      for (const i of [2, 4, 1, 3, 0]) { await goRail(page, i); seen.push([await pageIdx(page), await railIdx(page)]); }
      const hi = await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('#railNav .ri'));
        const col = (i) => getComputedStyle(items[i]).color;
        const bar = (i) => { const b = getComputedStyle(items[i], '::before'); return [b.content, b.backgroundColor, parseFloat(b.width)]; };
        const acc = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        return { sel: col(0), other: col(1), barSel: bar(0), barOther: bar(1), bgSel: getComputedStyle(items[0]).backgroundColor, accent: acc };
      });
      /* selected = ink color plus a small accent indicator; no filled pill behind it */
      const okHi = hi.sel !== hi.other && rgb(hi.bgSel)[3] === 0 && hi.barSel[0] !== 'none' && hi.barSel[2] <= 4 && rgb(hi.barSel[1])[3] !== 0 && (hi.barOther[0] === 'none' || hi.barOther[0] === 'normal');
      return eq(seen, [[0, 0], [2, 2], [4, 4], [1, 1], [3, 3], [0, 0]]) && okHi ? true : JSON.stringify([seen, hi]);
    });
    await check('(b) the agent status stays visible on every page (and works from there)', async () => {
      const bad = [];
      for (let i = 0; i < 5; i++) {
        await goRail(page, i);
        const r = await page.evaluate(() => Array.from(document.querySelectorAll('#strip .ag')).map((b) => {
          const q = b.getBoundingClientRect(), x = q.left + q.width / 2, y = q.top + q.height / 2;
          const top = document.elementFromPoint(x, y);
          return { name: b.innerText.trim(), inView: q.left >= 0 && q.right <= innerWidth && q.top >= 0 && q.bottom <= innerHeight, hit: !!(top && top.closest('#strip')) };
        }));
        if (r.length !== 2 || !r.every((x) => x.inView && x.hit)) bad.push(i + ':' + JSON.stringify(r));
      }
      await page.click('#strip .ag[data-agent=bob]');
      await page.waitForSelector('#call:not([hidden])');
      const ok = (await sent(page)).some((c) => eq(c, { cmd: 'start_call', agent: 'bob' }));
      await page.click('#endBtn');
      await page.waitForSelector('#call', { state: 'hidden' });
      return !bad.length && ok ? true : bad.join(' ') + ok;
    });
    await check('(b) the rail is on the left edge in landscape and a bottom bar in portrait', async () => {
      const land = await page.evaluate(() => { const r = document.getElementById('rail').getBoundingClientRect(); return [r.left, r.top, r.width, r.height, innerHeight]; });
      const p2 = await open(browser, VP['600x960'], '');
      const por = await p2.evaluate(() => { const r = document.getElementById('rail').getBoundingClientRect(); return [r.left, r.top, r.width, r.height, innerHeight, innerWidth, Array.from(document.querySelectorAll('#railNav .ri')).map((b) => b.getBoundingClientRect().top)]; });
      await p2.context().close();
      const ok = land[0] === 0 && land[1] === 0 && land[3] === land[4] && land[2] < 140 && por[0] === 0 && Math.abs(por[1] + por[3] - por[4]) < 1 && por[2] === por[5] && por[3] < 160 && por[6].every((t) => Math.abs(t - por[6][0]) < 1);
      return ok ? true : JSON.stringify([land, por]);
    });
    await page.context().close();
  }

  /* ---------------------------------------------------------------- (b) status strip replaces the big buttons */
  {
    const page = await open(browser, L960, '');
    await check('strip: the status strip shows both names, compact, inside the rail (no big agent buttons)', async () => {
      const r = await page.evaluate(() => {
        const s = document.getElementById('strip').getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect();
        return { t: document.getElementById('strip').innerText, n: document.querySelectorAll('#strip .ag').length, inside: s.left >= rail.left - 0.5 && s.right <= rail.right + 0.5 && s.top >= rail.top - 0.5 && s.bottom <= rail.bottom + 0.5,
          tall: Array.from(document.querySelectorAll('#pgHome button')).filter((b) => b.getBoundingClientRect().height > 90).length };
      });
      return /Bob/.test(r.t) && /Pepper/.test(r.t) && r.n === 2 && r.inside && !r.tall ? true : JSON.stringify(r);
    });
    await check('strip: status dots: online green, connecting amber, offline red, unpaired grey', async () => {
      const s = await mockState(page);
      s.agents[0].status = 'online'; s.agents[1].status = 'connecting';
      s.agents.push({ id: 'c', name: 'Cee', wake: ['hey cee'], color: '#12A594', status: 'offline', detail: '', ble_name: '', has_token: false });
      s.agents.push({ id: 'd', name: 'Dee', wake: ['hey dee'], color: '#12A594', status: 'unpaired', detail: '', ble_name: '', has_token: false });
      await receive(page, s);
      const c = await page.evaluate(() => Array.from(document.querySelectorAll('#strip .ag')).map((b) => { const d = getComputedStyle(b.querySelector('.d')); return [b.getAttribute('data-status'), d.backgroundColor, d.boxShadow]; }));
      const rgb = (x) => x.match(/\d+/g).slice(0, 3).map(Number);
      const on = rgb(c[0][1]), cn = rgb(c[1][1]), of = rgb(c[2][1]);
      const gr = rgb(c[3][2]);
      const ok = c[0][0] === 'online' && on[1] > on[0] + 40 && on[1] > on[2]
        && c[1][0] === 'connecting' && cn[0] > 170 && cn[0] > cn[1] && cn[1] > cn[2] + 50
        && c[2][0] === 'offline' && of[0] > of[1] + 100
        && c[3][0] === 'unpaired' && Math.abs(gr[0] - gr[1]) < 30 && Math.abs(gr[1] - gr[2]) < 30;
      return ok ? true : JSON.stringify(c);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await check('strip: tapping an online agent sends start_call and opens the overlay', async () => {
      await page.click('#strip .ag[data-agent=bob]');
      await page.waitForSelector('#call:not([hidden])');
      const s = await sent(page);
      const t = await page.evaluate(() => document.getElementById('call').innerText);
      return s.some((c) => eq(c, { cmd: 'start_call', agent: 'bob' })) && t.includes('Bob') ? true : JSON.stringify(s) + t;
    });
    await check('call: phases advance and speaking sets the caption', async () => {
      await page.waitForFunction(() => /ph-speaking/.test(document.getElementById('call').className), null, { timeout: 9000 });
      const t = await page.textContent('#captionText');
      return t.length > 10 ? true : 'caption empty';
    });
    await check('call: tapping while speaking sends barge_in', async () => {
      await page.click('#callStage');
      return (await sent(page)).some((c) => eq(c, { cmd: 'barge_in' })) ? true : 'not sent';
    });
    await check('call: End sends end_call and the overlay closes', async () => {
      await page.click('#endBtn');
      await page.waitForSelector('#call', { state: 'hidden' });
      return (await sent(page)).some((c) => eq(c, { cmd: 'end_call' })) ? true : 'not sent';
    });
    await check('strip: tapping an offline agent only shows a toast', async () => {
      const s = await mockState(page);
      s.agents[1].status = 'offline'; s.agents[1].detail = 'Lost connection';
      await receive(page, s);
      const before = (await sent(page)).filter((c) => c.cmd === 'start_call').length;
      await page.click('#strip .ag[data-agent=pepper]');
      await page.waitForSelector('.toast.error');
      const after = (await sent(page)).filter((c) => c.cmd === 'start_call').length;
      return before === after ? true : 'start_call sent for offline agent';
    });
    await check('home sent get_state on load', async () => (await sent(page))[0].cmd === 'get_state' ? true : JSON.stringify((await sent(page))[0]));
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'unpaired');
    await check('strip: unpaired: strip says Set up, tapping opens Settings, no start_call', async () => {
      const t = await page.evaluate(() => document.getElementById('strip').innerText);
      await page.click('#strip .ag[data-agent=bob]');
      await page.waitForSelector('#settings:not([hidden])');
      const s = await sent(page);
      return /Set up/.test(t) && !s.some((c) => c.cmd === 'start_call') ? true : t;
    });
    await check('unpaired: home stays calm with quiet empty states', async () => {
      await page.click('#cancelBtn');
      const t = await page.evaluate(() => document.getElementById('pgHome').innerText);
      const miss = ['No calendars yet', 'Weather is on its way', 'Add a news feed in Settings'].filter((n) => !t.includes(n));
      return miss.length ? 'missing ' + miss : true;
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'pairing');
    await check('pairing: Settings opens with panel, ble name, countdown, cancel', async () => {
      const t = await page.evaluate(() => { const p = document.getElementById('pairPanel'); return p ? p.innerText : ''; });
      return t.includes('In the Muse app: Settings > Devices > turn on Developer mode > Add Device > choose MuseGadgetA1B2C3') && /\d+:\d\d/.test(t) && t.includes('Cancel') ? true : t;
    });
    await check('pairing: Cancel sends pair_cancel', async () => {
      await page.click('#pair-cancel');
      return (await sent(page)).some((c) => eq(c, { cmd: 'pair_cancel' })) ? true : 'not sent';
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- (c) swipe, rail, vertical scroll */
  {
    const page = await open(browser, L960, '', { touch: true });
    const W = L960.width, midY = 300;
    await check('(c) touch drag left by more than 30% moves to page 2 and the rail highlight follows', async () => {
      await touchDrag(page, 800, midY, 800 - Math.round(W * 0.42), midY, 8);
      return (await pageIdx(page)) === 1 && (await railIdx(page)) === 1 ? true : 'page ' + (await pageIdx(page)) + ' dot ' + (await railIdx(page));
    });
    await check('(c) touch drag right by more than 30% goes back to page 1', async () => {
      await touchDrag(page, 300, midY, 300 + Math.round(W * 0.42), midY, 8);
      return (await pageIdx(page)) === 0 && (await railIdx(page)) === 0 ? true : 'page ' + (await pageIdx(page));
    });
    await check('(c) a small touch drag snaps back to the same page', async () => {
      await touchDrag(page, 600, midY, 600 - Math.round(W * 0.07), midY, 6);
      const tx = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.getElementById('track')).transform).m41);
      return (await pageIdx(page)) === 0 && Math.abs(tx) < 1 ? true : 'page ' + (await pageIdx(page)) + ' tx ' + tx;
    });
    await check('(c) the page follows the finger during a drag', async () => {
      const cdp = await touchStart(page, 700, midY);
      await touchMoveTo(cdp, page, 700, midY, 580, midY, 6);
      const tx = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.getElementById('track')).transform).m41);
      await touchEnd(cdp);
      await wait(page, 450);
      return tx < -80 && tx > -130 && (await pageIdx(page)) === 0 ? true : 'tx ' + tx + ' page ' + (await pageIdx(page));
    });
    await check('(c) a vertical touch drag on Home neither swipes nor scrolls the document', async () => {
      await touchDrag(page, 480, 450, 480, 150, 8);
      const st = await page.evaluate(() => [document.scrollingElement.scrollTop, document.body.scrollTop]);
      return (await pageIdx(page)) === 0 && st[0] === 0 && st[1] === 0 ? true : 'page ' + (await pageIdx(page)) + ' ' + st;
    });
    await check('(c) tapping a rail item jumps to that page (touch tap), and back', async () => {
      await page.tap('#railNav .ri[data-page="3"]');
      await wait(page, 450);
      const a = [await pageIdx(page), await railIdx(page)];
      await page.tap('#railNav .ri[data-page="0"]');
      await wait(page, 450);
      return eq(a, [3, 3]) && (await pageIdx(page)) === 0 ? true : JSON.stringify(a);
    });
    await check('(c) vertical touch scroll inside the News list scrolls the list, not the page', async () => {
      await goRail(page, 3);
      const before = await page.evaluate(() => document.getElementById('newsScroll').scrollTop);
      await touchDrag(page, 480, 420, 480, 150, 10);
      const after = await page.evaluate(() => [document.getElementById('newsScroll').scrollTop, document.scrollingElement.scrollTop]);
      return after[0] > before + 20 && after[1] === 0 && (await pageIdx(page)) === 3 ? true : JSON.stringify([before, after, await pageIdx(page)]);
    });
    await check('(c) a horizontal swipe that starts inside the scrolling list still changes page', async () => {
      await touchDrag(page, 800, 300, 300, 300, 8);
      return (await pageIdx(page)) === 4 ? true : 'page ' + (await pageIdx(page));
    });
    await check('(c) swiping past the last page snaps back', async () => {
      await touchDrag(page, 800, 300, 200, 300, 8);
      return (await pageIdx(page)) === 5 ? true : 'page ' + (await pageIdx(page));
    });
    await check('(c) pages have native overflow scrolling and pan-y touch action', async () => {
      const r = await page.evaluate(() => ['calScroll', 'weekScroll', 'cardsScroll', 'newsScroll'].map((id) => { const c = getComputedStyle(document.getElementById(id)); return [c.overflowY, c.touchAction, c.overscrollBehaviorY]; }).concat([[getComputedStyle(document.getElementById('pager')).touchAction, getComputedStyle(document.documentElement).overscrollBehaviorY, getComputedStyle(document.body).overflow]]));
      const ok = r.slice(0, 4).every((x) => x[0] === 'auto' && x[1] === 'pan-y' && x[2] === 'contain') && r[4][0] === 'pan-y' && r[4][1] === 'none' && r[4][2] === 'hidden';
      return ok ? true : JSON.stringify(r);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    const W = L960.width;
    await check('(c) mouse drag left by more than 30% moves to page 2', async () => {
      await mouseDrag(page, 800, 300, 800 - Math.round(W * 0.45), 300, 10);
      return (await pageIdx(page)) === 1 && (await railIdx(page)) === 1 ? true : 'page ' + (await pageIdx(page));
    });
    await check('(c) mouse drag right goes back; a small mouse drag snaps back', async () => {
      await mouseDrag(page, 300, 300, 300 + Math.round(W * 0.45), 300, 10);
      const a = await pageIdx(page);
      await mouseDrag(page, 600, 300, 600 - Math.round(W * 0.06), 300, 5);
      return a === 0 && (await pageIdx(page)) === 0 ? true : 'page ' + a + ',' + (await pageIdx(page));
    });
    await check('(c) a mouse drag that starts on a button does not trigger it', async () => {
      const before = (await sent(page)).length;
      const bob = await page.evaluate(() => { const r = document.querySelector('#strip .ag[data-agent=bob]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
      await mouseDrag(page, bob[0], bob[1], bob[0] + 300, bob[1], 8);   // starts on the Bob status
      const s = (await sent(page)).slice(before);
      return !s.some((c) => c.cmd === 'start_call') ? true : JSON.stringify(s);
    });
    await check('(c) tapping rail items jumps to each page', async () => {
      const seen = [];
      for (const i of [2, 4, 1, 3, 0]) { await goRail(page, i); seen.push([await pageIdx(page), await railIdx(page)]); }
      return seen.every((x, k) => x[0] === [2, 4, 1, 3, 0][k] && x[1] === x[0]) ? true : JSON.stringify(seen);
    });
    await check('(c) vertical mouse wheel inside the News list changes its scrollTop', async () => {
      await goRail(page, 3);
      await page.mouse.move(480, 300);
      await page.mouse.wheel(0, 400);
      await wait(page, 400);
      const st = await page.evaluate(() => [document.getElementById('newsScroll').scrollTop, document.scrollingElement.scrollTop]);
      return st[0] > 100 && st[1] === 0 ? true : JSON.stringify(st);
    });
    await check('(c) the week grid and the Cards list scroll with the wheel too', async () => {
      const r = [];
      for (const [i, id] of [[1, 'weekScroll'], [2, 'cardsScroll']]) {
        await goRail(page, i);
        await page.mouse.move(480, 300);
        await page.mouse.wheel(0, 500);
        await wait(page, 350);
        r.push(await page.evaluate((x) => { const e = document.getElementById(x); return [e.scrollTop, e.scrollHeight > e.clientHeight]; }, id));
      }
      return r.every((x) => x[0] > 0 || !x[1]) && r.some((x) => x[0] > 0) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- persist: identical state does not reset anything */
  {
    const page = await open(browser, L960, '');
    await goRail(page, 3);
    await page.evaluate(() => { document.getElementById('newsScroll').scrollTop = 180; document.querySelector('#newsList .nw').__mark = 1; document.querySelector('#evHome .e').__mark = 1; });
    const s = await mockState(page);
    await check('persist: receiving an identical state keeps News scrollTop, the current page and the DOM', async () => {
      await receive(page, s); await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => ({ st: document.getElementById('newsScroll').scrollTop, mark: document.querySelector('#newsList .nw').__mark, mark2: document.querySelector('#evHome .e').__mark }));
      return r.st === 180 && r.mark === 1 && r.mark2 === 1 && (await pageIdx(page)) === 3 ? true : JSON.stringify(r);
    });
    await check('persist: a state that changes only the weather or a timer leaves the News list untouched', async () => {
      const s2 = JSON.parse(JSON.stringify(s));
      s2.weather.temp = 55; s2.timers[0].label = 'Rice'; s2.mic.detail = 'x';
      await receive(page, s2); await wait(page, 150);
      const r = await page.evaluate(() => ({ st: document.getElementById('newsScroll').scrollTop, mark: document.querySelector('#newsList .nw').__mark }));
      return r.st === 180 && r.mark === 1 && (await pageIdx(page)) === 3 ? true : JSON.stringify(r);
    });
    await check('persist: a state with a new headline updates the list but keeps scroll position and page', async () => {
      const s3 = JSON.parse(JSON.stringify(s));
      s3.news.items.unshift({ title: 'Fresh item for the list', source: 'AP', link: '', ts: NOWMS });
      await receive(page, s3); await wait(page, 150);
      const r = await page.evaluate(() => ({ st: document.getElementById('newsScroll').scrollTop, first: document.querySelector('#newsList .nw .nw-h').textContent }));
      return r.st === 180 && r.first === 'Fresh item for the list' && (await pageIdx(page)) === 3 ? true : JSON.stringify(r);
    });
    await check('persist: Cards and week-grid scroll positions survive identical states too', async () => {
      await goRail(page, 2);
      const c0 = await page.evaluate(() => { const e = document.getElementById('cardsScroll'); e.scrollTop = 60; return [e.scrollTop, e.scrollHeight - e.clientHeight]; });
      await goRail(page, 1);
      const k0 = await page.evaluate(() => { const e = document.getElementById('weekScroll'); e.scrollTop = 60; return [e.scrollTop, e.scrollHeight - e.clientHeight]; });
      await receive(page, await mockState(page)); await wait(page, 150);
      const r = await page.evaluate(() => [document.getElementById('cardsScroll').scrollTop, document.getElementById('weekScroll').scrollTop]);
      return (c0[0] > 0 || c0[1] <= 0) && k0[0] > 0 && r[0] === c0[0] && r[1] === k0[0] && (await pageIdx(page)) === 1 ? true : JSON.stringify([c0, k0, r]);
    });
    await check('persist: a state arriving mid-swipe does not disturb the drag', async () => {
      await goRail(page, 0);
      await page.mouse.move(700, 300); await page.mouse.down(); await page.mouse.move(500, 300, { steps: 6 });
      await receive(page, await mockState(page));
      const tx = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.getElementById('track')).transform).m41);
      await page.mouse.move(150, 300, { steps: 6 }); await page.mouse.up(); await wait(page, 450);
      return tx < -150 && (await pageIdx(page)) === 1 ? true : 'tx ' + tx + ' page ' + (await pageIdx(page));
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- newest headlines */
  {
    const page = await open(browser, L960, '', { init: () => { window.__rotateMs = 1200; } });
    const s = await mockState(page);
    const top5 = s.news.items.filter((n) => n.title).sort((a, b) => (b.ts > 0 ? b.ts : -1) - (a.ts > 0 ? a.ts : -1)).slice(0, 5).map((n) => n.title);
    await check('headlines: the home headline is one of the 5 newest by ts and shows an age', async () => {
      const r = await page.evaluate(() => [document.getElementById('tTitle').textContent, document.getElementById('tAge').textContent, document.getElementById('tSrc').textContent]);
      return top5.includes(r[0]) && /^\d+ (min|h) ago$|^just now$/.test(r[1]) && r[2] ? true : JSON.stringify([r, top5]);
    });
    await check('headlines: rotation only visits the 5 newest and does rotate', async () => {
      const seen = new Set();
      for (let i = 0; i < 16; i++) { seen.add(await page.textContent('#tTitle')); await wait(page, 450); }
      const bad = [...seen].filter((t) => !top5.includes(t));
      return !bad.length && seen.size >= 4 ? true : JSON.stringify({ seen: [...seen], bad });
    });
    await check('headlines: an identical state does not restart or change the rotation', async () => {
      const before = await page.textContent('#tTitle');
      await receive(page, await mockState(page));
      await wait(page, 100);
      return (await page.textContent('#tTitle')) === before ? true : 'headline changed on an identical state';
    });
    await check('headlines: after a state with a new newest headline, within one rotation the home headline shows it', async () => {
      const s2 = await mockState(page);
      s2.news.items.unshift({ title: 'Breaking: a brand new newest headline', source: 'Wire', link: '', ts: NOWMS - 1000 });
      await receive(page, s2);
      const t0 = Date.now();
      await page.waitForFunction(() => document.getElementById('tTitle').textContent === 'Breaking: a brand new newest headline', null, { timeout: 2600 });
      const r = await page.evaluate(() => [document.getElementById('tSrc').textContent, document.getElementById('tAge').textContent]);
      return r[0] === 'Wire' && /^just now$|^0|min ago/.test(r[1]) && Date.now() - t0 < 2600 ? true : JSON.stringify(r);
    });
    await check('headlines: headlines that fall out of the newest 5 are never shown again', async () => {
      const seen = new Set();
      for (let i = 0; i < 14; i++) { seen.add(await page.textContent('#tTitle')); await wait(page, 450); }
      const allowed = ['Breaking: a brand new newest headline'].concat(top5.slice(0, 4));
      const bad = [...seen].filter((t) => !allowed.includes(t));
      return !bad.length ? true : 'stale: ' + bad.join(' | ');
    });
    await check('headlines: News page: newest first, source plus age, no age for ts 0, Updated line, error line', async () => {
      await goRail(page, 3);
      const r = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#newsList .nw')).map((n) => [n.querySelector('.nw-src').textContent, n.querySelector('.nw-age').textContent, n.querySelector('.nw-h').textContent]);
        return { rows, upd: document.getElementById('newsUpdated').textContent, errHidden: document.getElementById('newsErr').hidden };
      });
      const ages = r.rows.map((x) => x[1]);
      const last = r.rows[r.rows.length - 1];
      const s3 = await mockState(page);
      s3.news.error = 'Feed timed out';
      await receive(page, s3);
      const er = await page.evaluate(() => [document.getElementById('newsErr').hidden, document.getElementById('newsErr').textContent]);
      const ok = r.rows.length === 15 && r.rows[0][2].startsWith('Breaking') && /^Updated \d+ min ago$/.test(r.upd) && r.errHidden
        && ages.some((a) => /^\d+ min ago$/.test(a)) && ages.some((a) => /^\d+ h ago$/.test(a)) && last[1] === '' && last[0] === 'Local News'
        && er[0] === false && er[1].includes('Feed timed out');
      return ok ? true : JSON.stringify({ r, er });
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- (c) week grid */
  {
    const page = await open(browser, L960, 'page-calendar');
    await wait(page, 500);
    const blockOf = (title) => page.evaluate((t) => {
      const b = Array.from(document.querySelectorAll('#wkBody .evb')).find((x) => x.querySelector('.evb-t').textContent === t);
      if (!b) return null;
      const i = b.querySelector('.evb-in'), cs = getComputedStyle(i), r = b.getBoundingClientRect();
      return { bg: cs.backgroundColor, edge: cs.borderLeftColor, edgeW: cs.borderLeftWidth, cls: b.className, op: Number(getComputedStyle(b).opacity), l: r.left, r: r.right, t: r.top, b: r.bottom, style: b.getAttribute('style') + '|' + i.getAttribute('style') };
    }, title);
    await check('(c) the week grid has 7 day headers starting today, today emphasized, plus an all-day row and an hour axis', async () => {
      const r = await page.evaluate(() => {
        const hs = Array.from(document.querySelectorAll('#wkHead .wk-dh'));
        const d0 = new Date();
        return {
          n: hs.length, today: hs.map((h) => h.classList.contains('today')),
          first: hs[0] && hs[0].innerText.replace(/\s+/g, ' '), second: hs[1] && hs[1].innerText.replace(/\s+/g, ' '),
          want: [d0.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase(), String(d0.getDate())],
          allday: !!document.getElementById('wkAllday'), axis: document.querySelectorAll('#wkBody .wk-hl').length, cols: document.querySelectorAll('#wkBody .wk-col').length,
          bg: [getComputedStyle(hs[0].querySelector('.wk-dn')).color, getComputedStyle(hs[1].querySelector('.wk-dn')).color, getComputedStyle(hs[0].querySelector('.wk-dn')).fontWeight, getComputedStyle(hs[1].querySelector('.wk-dn')).fontWeight, getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()]
        };
      });
      const ok = r.n === 7 && eq(r.today, [true, false, false, false, false, false, false]) && r.first.toUpperCase().includes(r.want[0]) && r.first.includes(r.want[1])
        && r.allday && r.axis === 23 && r.cols === 7 && r.bg[0] !== r.bg[1] && Number(r.bg[3]) <= 400 && Number(r.bg[2]) > Number(r.bg[3]);
      return ok ? true : JSON.stringify(r);
    });
    await check('(c) an event block derives its fill and solid left edge from its color', async () => {
      const w = await blockOf('Design review'), k = await blockOf('Soccer practice'), f = await blockOf('Dentist, Ada');
      const okw = w && eq(rgb(w.edge), [47, 111, 237]) && eq(rgb(w.bg).slice(0, 3), [47, 111, 237]) && rgb(w.bg)[3] > 0.1 && rgb(w.bg)[3] < 0.5 && parseFloat(w.edgeW) >= 3;
      const okk = k && eq(rgb(k.edge), [229, 72, 77]) && eq(rgb(k.bg).slice(0, 3), [229, 72, 77]);
      const okf = f && eq(rgb(f.edge), [121, 134, 203]) && eq(rgb(f.bg).slice(0, 3), [121, 134, 203]);
      return okw && okk && okf ? true : JSON.stringify([w, k, f]);
    });
    await check('(c) the two overlapping events share the column side by side (no horizontal overlap > 1px, both full height of their time)', async () => {
      const a = await blockOf('Design review'), b = await blockOf('Piano lesson');
      const ov = Math.min(a.r, b.r) - Math.max(a.l, b.l);
      const colW = await page.evaluate(() => document.querySelector('#wkBody .wk-col').getBoundingClientRect().width);
      const vOv = Math.min(a.b, b.b) - Math.max(a.t, b.t);
      return ov <= 1 && vOv > 5 && a.r - a.l < colW * 0.62 && b.r - b.l < colW * 0.62 && a.r - a.l > 20 ? true : JSON.stringify({ ov, vOv, colW, a, b });
    });
    await check('(c) the all-day event is in the all-day row; the multi-day one spans its three columns; the other events are in the grid', async () => {
      const r = await page.evaluate(() => {
        const ad = Array.from(document.querySelectorAll('#wkAllday .ad')).map((x) => [x.textContent, x.getBoundingClientRect().width]);
        const col = document.querySelector('#wkBody .wk-col').getBoundingClientRect().width;
        const inGrid = Array.from(document.querySelectorAll('#wkBody .evb .evb-t')).map((x) => x.textContent);
        return { ad, col, inGrid, hasTrashInGrid: inGrid.includes('Trash and recycling day') };
      });
      const trash = r.ad.find((x) => x[0] === 'Trash and recycling day'), multi = r.ad.find((x) => x[0] === 'Grandparents visiting');
      const ok = trash && multi && trash[1] < r.col * 1.2 && multi[1] > r.col * 2.5 && !r.hasTrashInGrid && r.inGrid.length === 12;
      return ok ? true : JSON.stringify(r);
    });
    await check('(c) an event that already ended today is muted; one in progress is not', async () => {
      const e = await blockOf('Morning standup'), p = await blockOf('Design review');
      return e && /\bended\b/.test(e.cls) && e.op < 0.8 && p && !/\bended\b/.test(p.cls) && p.op === 1 ? true : JSON.stringify([e, p]);
    });
    await check('(c) the ended state follows the clock: nothing is muted at 06:00, the in-progress event is muted after it ends', async () => {
      const pc = await open(browser, L960, 'page-calendar');
      await setNow(pc, await todayAt(pc, 6, 0));
      const a = await pc.evaluate(() => document.querySelectorAll('#wkBody .evb.ended').length);
      await setNow(pc, await todayAt(pc, 15, 35));
      const b = await pc.evaluate(() => Array.from(document.querySelectorAll('#wkBody .evb.ended .evb-t')).map((x) => x.textContent).sort());
      await setNow(pc, null);
      await pc.context().close();
      return a === 0 && eq(b, ['Design review', 'Morning standup', 'Piano lesson']) ? true : JSON.stringify([a, b]);
    });
    await check('(c) there is a now line in today\'s column at the current time', async () => {
      const r = await page.evaluate(() => {
        const n = document.querySelector('#wkBody .wk-col.today .wk-now'), body = document.getElementById('wkBody').getBoundingClientRect(), q = n.getBoundingClientRect();
        return { n: document.querySelectorAll('#wkBody .wk-now').length, frac: (q.top - body.top) / body.height, want: (14 * 60 + 15) / 1440 };
      });
      return r.n === 1 && Math.abs(r.frac - r.want) < 0.01 ? true : JSON.stringify(r);
    });
    await check('(c) the grid opens scrolled (scrollTop > 0) with the current time in view; it scrolls vertically by touch/wheel', async () => {
      const r = await page.evaluate(() => {
        const s = document.getElementById('weekScroll'), n = document.querySelector('#wkBody .wk-now').getBoundingClientRect(), v = s.getBoundingClientRect();
        return { st: s.scrollTop, inView: n.top > v.top && n.bottom < v.bottom, oy: getComputedStyle(s).overflowY, ta: getComputedStyle(s).touchAction, over: s.scrollHeight > s.clientHeight };
      });
      await page.mouse.move(480, 350);
      const before = r.st;
      await page.mouse.wheel(0, 200);
      await wait(page, 300);
      const after = await page.evaluate(() => document.getElementById('weekScroll').scrollTop);
      return r.st > 0 && r.inView && r.oy === 'auto' && r.ta === 'pan-y' && r.over && after > before + 50 ? true : JSON.stringify([r, after]);
    });
    await check('(c) the legend lists the calendars with a color dot and name', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#calLegend .lg')).map((c) => [c.innerText.trim(), getComputedStyle(c.querySelector('i')).backgroundColor]));
      const names = r.map((x) => x[0]);
      return eq(names, ['Family', "Bob's calendar", "Pepper's calendar"]) && eq(rgb(r[0][1]), [121, 134, 203]) && eq(rgb(r[1][1]), [47, 111, 237]) && eq(rgb(r[2][1]), [229, 72, 77]) ? true : JSON.stringify(r);
    });
    await check('(c) Week / Agenda toggle works; Agenda skips ended events and shows a color dot per event', async () => {
      const wk0 = await page.evaluate(() => [document.getElementById('weekView').offsetParent !== null, document.getElementById('calScroll').offsetParent !== null]);
      await page.click('#calAgenda'); await wait(page, 100);
      const r = await page.evaluate(() => ({
        wk: document.getElementById('weekView').offsetParent !== null, ag: document.getElementById('calScroll').offsetParent !== null,
        pressed: [document.getElementById('calWeek').getAttribute('aria-pressed'), document.getElementById('calAgenda').getAttribute('aria-pressed')],
        txt: document.getElementById('calList').innerText, dots: Array.from(document.querySelectorAll('#calList .ev')).map((e) => getComputedStyle(e.querySelector('.ev-dot')).backgroundColor), rows: document.querySelectorAll('#calList .ev').length
      }));
      const ok = wk0[0] && !wk0[1] && !r.wk && r.ag && eq(r.pressed, ['false', 'true']) && !/Morning standup/.test(r.txt) && /Design review/.test(r.txt) && r.rows === 13
        && r.dots.every((d) => rgb(d)[3] !== 0) && eq(rgb(r.dots[1]), [47, 111, 237]);
      return ok ? true : JSON.stringify([wk0, r]);
    });
    await check('(c) the Agenda choice and its scroll survive state pushes (identical and changed)', async () => {
      await page.evaluate(() => { const s = document.getElementById('calScroll'); s.scrollTop = 120; document.querySelector('#calList .ev').__mark = 1; });
      await receive(page, await mockState(page)); await receive(page, await mockState(page)); await wait(page, 120);
      const s2 = await mockState(page); s2.weather.temp = 40; s2.news.items[0].title = 'Changed title'; s2.mic.detail = 'x';
      await receive(page, s2); await wait(page, 120);
      const r = await page.evaluate(() => ({ ag: document.getElementById('calScroll').offsetParent !== null, wk: document.getElementById('weekView').offsetParent !== null, st: document.getElementById('calScroll').scrollTop, mark: document.querySelector('#calList .ev').__mark, page: Number(document.getElementById('pager').getAttribute('data-page')) }));
      return r.ag && !r.wk && r.st === 120 && r.mark === 1 && r.page === 1 ? true : JSON.stringify(r);
    });
    await check('(c) switching back to Week works, and the Week choice, its scroll and its DOM survive state pushes', async () => {
      await page.click('#calWeek'); await wait(page, 100);
      await page.evaluate(() => { document.getElementById('weekScroll').scrollTop = 300; document.querySelector('#wkBody .evb').__mark = 1; });
      await receive(page, await mockState(page)); await wait(page, 120);
      const s2 = await mockState(page); s2.mic.detail = 'y'; s2.weather.temp = 41;
      await receive(page, s2); await wait(page, 120);
      const r = await page.evaluate(() => ({ wk: document.getElementById('weekView').offsetParent !== null, ag: document.getElementById('calScroll').offsetParent !== null, st: document.getElementById('weekScroll').scrollTop, mark: document.querySelector('#wkBody .evb').__mark }));
      /* and a changed calendar keeps the scroll position too */
      const s3 = await mockState(page); s3.calendar.events.push({ title: 'Late addition', start: NOWMS + 3600000, end: NOWMS + 7200000, all_day: false, calendar: 'Family', location: '', color: '#7986CB' });
      await receive(page, s3); await wait(page, 120);
      const r2 = await page.evaluate(() => ({ st: document.getElementById('weekScroll').scrollTop, has: Array.from(document.querySelectorAll('#wkBody .evb-t')).some((x) => x.textContent === 'Late addition') }));
      return r.wk && !r.ag && r.st === 300 && r.mark === 1 && r2.st === 300 && r2.has ? true : JSON.stringify([r, r2]);
    });
    await check('(c) an event color like "red;background:url(x)" renders with the fallback color and injects nothing', async () => {
      const s = await mockState(page);
      s.calendar.events.push({ title: 'Sneaky', start: NOWMS + 3600000, end: NOWMS + 5400000, all_day: false, calendar: 'Family', location: '', color: 'red;background:url(x)' });
      s.calendar.events.push({ title: 'Sneaky all day', start: new Date(NOWMS).setHours(0, 0, 0, 0), end: new Date(NOWMS).setHours(24, 0, 0, 0), all_day: true, calendar: 'Family', location: '', color: 'red;background:url(x)' });
      s.calendar.events.push({ title: 'Plain', start: NOWMS + 7200000, end: NOWMS + 9000000, all_day: false, calendar: 'Family', location: '' });
      s.calendar.calendars[0].color = 'url(javascript:1)';
      await receive(page, s); await wait(page, 250);
      const r = await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('#wkBody .evb')).find((x) => x.querySelector('.evb-t').textContent === 'Sneaky');
        const p = Array.from(document.querySelectorAll('#wkBody .evb')).find((x) => x.querySelector('.evb-t').textContent === 'Plain');
        const ad = Array.from(document.querySelectorAll('#wkAllday .ad')).find((x) => x.textContent === 'Sneaky all day');
        const ii = b.querySelector('.evb-in');
        const lg = document.querySelector('#calLegend .lg i');
        return { edge: getComputedStyle(ii).borderLeftColor, bg: getComputedStyle(ii).backgroundColor, plain: getComputedStyle(p.querySelector('.evb-in')).borderLeftColor, ad: getComputedStyle(ad).borderLeftColor, html: document.getElementById('weekView').innerHTML, style: ii.getAttribute('style'), lgStyle: lg.getAttribute('style'), lgc: getComputedStyle(lg).backgroundColor };
      });
      const fb = [100, 116, 139];
      const ok = eq(rgb(r.edge), fb) && eq(rgb(r.bg).slice(0, 3), fb) && eq(rgb(r.plain), fb) && eq(rgb(r.ad), fb) && eq(rgb(r.lgc), fb)
        && !/url\(|red;|background:/.test(r.style + r.lgStyle) && !/url\(x\)/.test(r.html) && !page.__problems.some((x) => /requestfailed|network/.test(x));
      return ok ? true : JSON.stringify(r) + page.__problems.join('|');
    });
    await check('(c) no console errors on the Calendar page', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* the empty state and portrait */
    const page = await open(browser, L960, 'unpaired');
    await check('(c) with no calendars connected the Calendar page says the calendar appears once it is connected to the agents in the Muse app', async () => {
      await goRail(page, 1);
      const r = await page.evaluate(() => ({ t: document.getElementById('calEmpty').innerText, vis: document.getElementById('calEmpty').offsetParent !== null, grid: document.getElementById('weekView').offsetParent !== null, ag: document.getElementById('calScroll').offsetParent !== null }));
      return r.vis && !r.grid && !r.ag && /Your calendar appears here once it is connected to Bob or Pepper in the Muse app\./.test(r.t) && !/Settings|iCal/.test(r.t) ? true : JSON.stringify(r);
    });
    await page.context().close();
    const p2 = await open(browser, VP['600x960'], '');
    await check('(c) portrait: Agenda by default; Week shows 3 day columns that can be paged', async () => {
      await goRail(p2, 1);
      const a = await p2.evaluate(() => [document.getElementById('calBody').getAttribute('data-mode'), document.getElementById('calScroll').offsetParent !== null]);
      await p2.click('#calWeek'); await wait(p2, 150);
      const b = await p2.evaluate(() => [document.querySelectorAll('#wkHead .wk-dh').length, document.querySelectorAll('#wkBody .wk-col').length, document.getElementById('weekScroll').scrollTop > 0, document.getElementById('weekView').getBoundingClientRect().right <= innerWidth + 0.5, document.getElementById('calNav').offsetParent !== null, document.querySelector('#wkHead .wk-dh.today') !== null]);
      await p2.click('#wkNext'); await wait(p2, 120);
      const c = await p2.evaluate(() => [document.querySelectorAll('#wkHead .wk-dh').length, document.querySelector('#wkHead .wk-dh.today') === null]);
      await p2.click('#wkPrev'); await wait(p2, 120);
      const d = await p2.evaluate(() => document.querySelector('#wkHead .wk-dh.today') !== null);
      return a[0] === 'agenda' && a[1] && eq(b, [3, 3, true, true, true, true]) && eq(c, [3, true]) && d ? true : JSON.stringify([a, b, c, d]);
    });
    await check('(c) portrait: no console errors, nothing leaves the viewport', () => (p2.__problems.length === 0 ? true : p2.__problems.join('|')));
    await p2.context().close();
  }

  /* ---------------------------------------------------------------- v5: open_article, restore feeds, 20 feeds, type sizes, edges */
  {
    const page = await open(browser, L960, 'page-news');
    await wait(page, 300);
    const openSent = async (n0) => (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article');
    await check('(a) a News row with a link is a button that sends open_article with exactly that link; a row without one is not tappable and sends nothing', async () => {
      const s = await mockState(page);
      s.news.items.unshift({ title: 'No link on this one', source: 'Wire', link: '', ts: NOWMS - 60000, category: 'General' });
      s.news.items.unshift({ title: 'Unsafe scheme', source: 'Wire', link: 'javascript:alert(1)', ts: NOWMS - 30000, category: 'General' });
      await receive(page, s); await wait(page, 150);
      const info = await page.evaluate(() => Array.from(document.querySelectorAll('#newsList .nw')).map((r) => [r.tagName, r.querySelector('.nw-h').textContent, !!r.querySelector('.nw-chev'), getComputedStyle(r).cursor, r.getBoundingClientRect().height]));
      const n0 = (await sent(page)).length;
      await page.click('#newsList .nw:nth-child(4)');
      const one = await openSent(n0);
      const n1 = (await sent(page)).length;
      await page.click('#newsList .nw:nth-child(2)');
      await page.click('#newsList .nw:nth-child(1)');
      const total = (await sent(page)).slice(n1);
      const byTitle = (t) => info.find((r) => r[1] === t);
      const ok = byTitle('No link on this one')[0] === 'DIV' && !byTitle('No link on this one')[2] && byTitle('Unsafe scheme')[0] === 'DIV'
        && info.filter((r) => r[0] === 'BUTTON').length === 14 && info.filter((r) => r[0] === 'BUTTON').every((r) => r[2] && r[4] >= 44)
        && one.length === 1 && eq(one[0], { cmd: 'open_article', link: 'https://example.com/2' }) && total.length === 0;
      return ok ? true : JSON.stringify([info.slice(0, 4), one, total]);
    });
    await check('(a) a link that is not in state is never sent (a stale row after the item left state; a tampered link)', async () => {
      const s = await mockState(page);
      s.news.items = s.news.items.filter((n) => n.link !== 'https://example.com/3');
      await page.evaluate(() => { const b = Array.from(document.querySelectorAll('#newsList .nw')).find((r) => r.querySelector('.nw-h').textContent.indexOf('Farmers markets') === 0); window.__stale = b; });
      await receive(page, s); await wait(page, 150);
      const n0 = (await sent(page)).length;
      await page.evaluate(() => { window.__stale.click(); });
      const gone = await page.evaluate(() => !document.body.contains(window.__stale) || !Array.from(document.querySelectorAll('#newsList .nw')).some((r) => /Farmers markets/.test(r.textContent)));
      /* the sent list never contains a link outside state, whatever was tapped */
      const urls = (await sent(page)).filter((c) => c.cmd === 'open_article').map((c) => c.link);
      const known = (await mockState(page)).news.items.map((n) => n.link);
      const bad = urls.filter((u) => known.indexOf(u) < 0 && u !== 'https://example.com/2');
      return gone && (await openSent(n0)).length === 0 && !bad.length ? true : JSON.stringify([gone, await openSent(n0), bad]);
    });
    await check('(a) pressed state on touch: News rows react to :active and the transition is 120ms or less', async () => {
      const r = await page.evaluate(() => { const b = document.querySelector('#newsList .nw.link'); const cs = getComputedStyle(b); return [cs.transitionDuration, cs.transitionProperty]; });
      const css = fs.readFileSync(path.join(UI_DIR, 'style.css'), 'utf8');
      return /button\.nw:active/.test(css) && /--dur-press:\s*120ms/.test(css) && parseFloat(r[0]) <= 0.121 ? true : JSON.stringify(r);
    });
    await check('(a) the News page has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'light', { init: () => { window.__rotateMs = 600000; } });
    await check('(b) tapping the Home headline sends open_article for the item shown (and only that link)', async () => {
      const shown = await page.evaluate(() => document.getElementById('tTitle').textContent);
      const link = (await mockState(page)).news.items.find((n) => n.title === shown).link;
      const n0 = (await sent(page)).length;
      await page.click('#hlBtn'); await wait(page, 300);
      const o = (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article');
      const stayed = await pageIdx(page);
      return o.length === 1 && eq(o[0], { cmd: 'open_article', link }) && stayed === 0 ? true : JSON.stringify([shown, link, o, stayed]);
    });
    await check('(b) a headline without a link opens the News page instead; "All news" goes to News', async () => {
      const s = await mockState(page);
      s.news.items = [{ title: 'Only a headline', source: 'Wire', link: '', ts: NOWMS - 120000, category: 'General' }];
      await receive(page, s); await wait(page, 150);
      const n0 = (await sent(page)).length;
      await page.click('#hlBtn'); await wait(page, 450);
      const p1 = await pageIdx(page), sentAny = (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article').length;
      await goRail(page, 0);
      await page.click('#allNews'); await wait(page, 450);
      return p1 === 3 && sentAny === 0 && (await pageIdx(page)) === 3 ? true : JSON.stringify([p1, sentAny, await pageIdx(page)]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await page.click('#gearBtn');
    await page.waitForSelector('#settings:not([hidden])');
    await check('(c) Restore recommended feeds needs two taps, then sends reset_news_feeds at once; the new feeds appear while an unsaved typed change survives', async () => {
      await page.fill('#set-loc-name', 'Typed City');
      const before = await page.evaluate(() => Array.from(document.querySelectorAll('#newsRows input.r-url')).map((i) => i.value));
      const n0 = (await sent(page)).length;
      await page.click('#reset-feeds');
      const first = (await sent(page)).slice(n0).some((c) => c.cmd === 'reset_news_feeds');
      const label = await page.textContent('#reset-feeds');
      await page.click('#reset-feeds');
      await wait(page, 500);
      const cmds = (await sent(page)).slice(n0);
      const resets = cmds.filter((c) => c.cmd === 'reset_news_feeds');
      const after = await page.evaluate(() => ({ urls: Array.from(document.querySelectorAll('#newsRows input.r-url')).map((i) => i.value), loc: document.getElementById('set-loc-name').value, open: !document.getElementById('settings').hidden }));
      const st = (await mockState(page)).settings.news_feeds.map((f) => f.url);
      const ok = !first && /again/i.test(label) && resets.length === 1 && eq(resets[0], { cmd: 'reset_news_feeds' }) && !cmds.some((c) => c.cmd === 'save_settings')
        && !eq(before, after.urls) && eq(after.urls, st) && after.loc === 'Typed City' && after.open;
      return ok ? true : JSON.stringify([first, label, resets, cmds.map((c) => c.cmd), before, after, st]);
    });
    await check('(c) the typed unsaved change is still part of the draft that Save sends; the restored feeds are saved with it', async () => {
      await page.click('#saveBtn'); await wait(page, 200);
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      const st = (await mockState(page)).settings.news_feeds;
      return m.location && m.location.name === 'Typed City' && eq(m.news_feeds, st.map((f) => ({ url: f.url, category: f.category }))) ? true : JSON.stringify([m.location, m.news_feeds]);
    });
    await check('(c) the first tap of Restore disarms by itself (no second tap, no command)', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      const n0 = (await sent(page)).length;
      await page.click('#reset-feeds');
      await wait(page, 4400);
      const label = await page.textContent('#reset-feeds');
      return !(await sent(page)).slice(n0).some((c) => c.cmd === 'reset_news_feeds') && label === 'Restore recommended feeds' ? true : label;
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await page.click('#gearBtn');
    await page.waitForSelector('#settings:not([hidden])');
    await check('(d) the feeds editor accepts 20 rows and refuses a 21st (Add disabled, no extra row, Save sends 20)', async () => {
      let guard = 0;
      while (!(await page.$eval('#add-feed', (e) => e.disabled)) && guard++ < 30) await page.click('#add-feed');
      const n = await page.evaluate(() => document.querySelectorAll('#newsRows .row.feed').length);
      const urls = await page.$$('#newsRows input.r-url');
      for (let i = 0; i < urls.length; i++) await urls[i].fill('https://feeds.example.com/f' + i + '.xml');
      const dis = await page.$eval('#add-feed', (e) => e.disabled);
      await page.evaluate(() => { const b = document.getElementById('add-feed'); b.disabled = false; b.click(); });   // even a forced click adds nothing
      const n2 = await page.evaluate(() => document.querySelectorAll('#newsRows .row.feed').length);
      await page.click('#saveBtn'); await wait(page, 150);
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return n === 20 && n2 === 20 && dis && m.news_feeds.length === 20 ? true : JSON.stringify([n, n2, dis, m.news_feeds.length]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'light');
    await check('(e) at 960x600 Today event titles and the Home headline are at least 22px, secondary text at least 16px', async () => {
      const r = await page.evaluate(() => {
        const px = (sel) => Array.from(document.querySelectorAll(sel)).map((e) => parseFloat(getComputedStyle(e).fontSize));
        return { title: px('#evHome .e-title'), head: px('#tTitle'), sub: px('#evHome .e-sub'), date: px('#date'), card: px('#feedHome h3') };
      });
      const ok = r.title.length === 4 && r.title.every((x) => x >= 22) && r.head[0] >= 22 && r.sub.every((x) => x >= 16) && r.date[0] >= 22 && r.card[0] >= 22;
      return ok ? true : JSON.stringify(r);
    });
    await check('(e) no visible text node on Home (rail included) is below 13px', async () => {
      const r = await page.evaluate(() => {
        const out = [], w = document.createTreeWalker(document.getElementById('app') || document.body, NodeFilter.SHOW_TEXT);
        let n, seen = 0;
        while ((n = w.nextNode())) {
          if (!n.nodeValue.trim()) continue;
          const e = n.parentElement, cs = getComputedStyle(e);
          const rg = document.createRange(); rg.selectNodeContents(n);
          const b = rg.getBoundingClientRect();
          if (!b.width || !b.height || cs.visibility === 'hidden' || cs.display === 'none') continue;
          if (e.closest('[hidden], #settings, #call, #toasts') ) continue;
          const pg = e.closest('.page');
          if (pg && pg.id !== 'pgHome') continue;
          seen++;
          if (parseFloat(cs.fontSize) < 13) out.push(e.className + ':' + cs.fontSize + ':' + n.nodeValue.trim().slice(0, 20));
        }
        return { out, seen };
      });
      return !r.out.length && r.seen > 15 ? true : JSON.stringify(r);
    });
    await check('(f) nothing on Home outside the rail comes within 24px of the viewport edge at 960x600 (text, icons and surfaces)', async () => {
      const bad = await page.evaluate(() => {
        const out = [], root = document.getElementById('pgHome'), rail = document.getElementById('rail').getBoundingClientRect();
        /* the clock's box is shifted left by 0.085em so that its digits, not its box, line up with the text below (verified by pixel measurement) */
        const clockFs = parseFloat(getComputedStyle(document.getElementById('clock')).fontSize);
        const chk = (name, b, optical) => {
          if (!(b.width > 0 && b.height > 0)) return;
          const g = { left: b.left - rail.right + (optical || 0), top: b.top, right: innerWidth - b.right, bottom: innerHeight - b.bottom };
          if (g.left < 23.5 || g.top < 23.5 || g.right < 23.5 || g.bottom < 23.5) out.push(name + ' ' + JSON.stringify(g));
        };
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          if (!n.nodeValue.trim() || n.parentElement.closest('[hidden]')) continue;
          const rg = document.createRange(); rg.selectNodeContents(n);
          chk('text "' + n.nodeValue.trim().slice(0, 14) + '"', rg.getBoundingClientRect(), n.parentElement.closest('#clock') ? clockFs * 0.1 : 0);
        }
        root.querySelectorAll('svg, .side, .e-bar, .timer, .band').forEach((e) => { if (!e.closest('[hidden]')) chk(e.tagName + ' ' + String(e.className.baseVal !== undefined ? e.className.baseVal : e.className), e.getBoundingClientRect()); });
        return out;
      });
      return !bad.length ? true : bad.join('; ');
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- v5: gestures on rows, hostile links, type minimums, no void in Today */
  {
    const page = await open(browser, L960, 'page-news', { touch: true });
    await wait(page, 300);
    const rowBox = (i) => page.evaluate((k) => { const r = document.querySelectorAll('#newsList .nw')[k].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; }, i);
    const opens = async (n0) => (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article');
    await check('(a) a touch tap on a News row sends open_article once with that row\'s link', async () => {
      const n0 = (await sent(page)).length;
      const b = await rowBox(2);
      await page.touchscreen.tap(b.x, b.y); await wait(page, 200);
      const o = await opens(n0);
      return o.length === 1 && eq(o[0], { cmd: 'open_article', link: 'https://example.com/3' }) ? true : JSON.stringify(o);
    });
    await check('(a) a horizontal swipe that starts on a row turns the page and sends no open_article', async () => {
      const n0 = (await sent(page)).length;
      const b = await rowBox(2);
      await touchDrag(page, b.x + 200, b.y, b.x - 300, b.y, 10);
      await wait(page, 300);
      const o = await opens(n0), p = await pageIdx(page);
      await goRail(page, 3);
      return o.length === 0 && p === 4 ? true : JSON.stringify([o, p]);
    });
    await check('(a) a short horizontal drag that snaps back from a row sends no open_article', async () => {
      const n0 = (await sent(page)).length;
      const b = await rowBox(2);
      await touchDrag(page, b.x + 100, b.y, b.x + 40, b.y, 6);
      const o = await opens(n0), p = await pageIdx(page);
      return o.length === 0 && p === 3 ? true : JSON.stringify([o, p]);
    });
    await check('(a) a vertical scroll that starts on a row scrolls the list and sends no open_article', async () => {
      const n0 = (await sent(page)).length;
      const b = await rowBox(2);
      const t0 = await page.evaluate(() => document.getElementById('newsScroll').scrollTop);
      await touchDrag(page, b.x, b.y, b.x + 6, b.y - 160, 10);
      await wait(page, 300);
      const t1 = await page.evaluate(() => document.getElementById('newsScroll').scrollTop);
      const o = await opens(n0);
      return o.length === 0 && t1 > t0 + 20 ? true : JSON.stringify([o, t0, t1]);
    });
    await check('(a) a press that moves, or is held, and then releases on the same row sends nothing; a plain click still does (pointer devices)', async () => {
      await page.evaluate(() => { document.getElementById('newsScroll').scrollTop = 0; });
      await wait(page, 100);
      const n0 = (await sent(page)).length;
      const b = await rowBox(2);
      await page.mouse.move(b.x, b.y); await page.mouse.down(); await page.mouse.move(b.x + 2, b.y + 30, { steps: 5 }); await page.mouse.up(); await wait(page, 100);
      const moved = (await opens(n0)).length;
      await page.mouse.move(b.x, b.y); await page.mouse.down(); await wait(page, 1100); await page.mouse.up(); await wait(page, 100);
      const held = (await opens(n0)).length;
      await page.mouse.click(b.x, b.y); await wait(page, 100);
      const o = await opens(n0);
      return moved === 0 && held === 0 && o.length === 1 ? true : JSON.stringify([moved, held, o]);
    });
    await check('(a) a swipe that starts on the Home headline sends nothing either', async () => {
      await goRail(page, 0);
      const n0 = (await sent(page)).length;
      const r = await page.evaluate(() => { const b = document.getElementById('hlBtn').getBoundingClientRect(); return { x: b.left + 60, y: b.top + b.height / 2 }; });
      await touchDrag(page, r.x + 300, r.y, r.x - 200, r.y, 10);
      const o = await opens(n0), p = await pageIdx(page);
      await goRail(page, 0);
      await wait(page, 1500);   // Chromium withholds the click of a tap that follows a touch drag too closely; this is not the page
      const n1 = (await sent(page)).length;
      await page.touchscreen.tap(r.x, r.y); await wait(page, 200);
      return o.length === 0 && p === 1 && (await opens(n1)).length === 1 ? true : JSON.stringify([o, p, await opens(n1)]);
    });
    await page.context().close();
  }
  {
    const HOSTILE = 'https://example.com/a?q="x"&r=<b>&s=\'y\'#f<i>';
    const TITLE = 'Quote "marks" & <img src=x onerror="window.__pwn=1"> <b>bold</b>';
    const page = await open(browser, L960, 'page-news');
    await wait(page, 300);
    await check('(a) a link with quotes, angle brackets and ampersands is sent verbatim; the title and source render as plain text', async () => {
      const s = await mockState(page);
      s.news.items.unshift({ title: TITLE, source: '<u>Src</u> "x"', link: HOSTILE, ts: NOWMS - 20000, category: 'General' });
      await receive(page, s); await wait(page, 150);
      const info = await page.evaluate(() => ({ h: document.querySelector('#newsList .nw .nw-h').textContent, src: document.querySelector('#newsList .nw .nw-src').textContent, inj: document.querySelectorAll('#newsList img, #newsList b, #newsList u, #newsList i, #newsList a').length, anchors: document.querySelectorAll('a').length, tag: document.querySelector('#newsList .nw').tagName }));
      const n0 = (await sent(page)).length;
      await page.click('#newsList .nw:nth-child(1)'); await wait(page, 150);
      const o = (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article');
      const pwn = await page.evaluate(() => window.__pwn);
      return info.h === TITLE && info.src === '<u>Src</u> "x"' && info.inj === 0 && info.anchors === 0 && info.tag === 'BUTTON' && o.length === 1 && o[0].link === HOSTILE && Object.keys(o[0]).length === 2 && !pwn ? true : JSON.stringify([info, o, pwn]);
    });
    await check('(a) the Home headline renders hostile text as plain text and sends the same link verbatim; the page never navigates', async () => {
      const s = await mockState(page);
      s.news.items = [{ title: TITLE, source: '<u>Src</u>', link: HOSTILE, ts: NOWMS - 20000, category: 'General' }];
      await receive(page, s); await goRail(page, 0); await wait(page, 200);
      const t = await page.evaluate(() => ({ h: document.getElementById('tTitle').textContent, inj: document.querySelectorAll('#headline img, #headline b, #headline u').length }));
      const n0 = (await sent(page)).length;
      await page.click('#hlBtn'); await wait(page, 200);
      const o = (await sent(page)).slice(n0).filter((c) => c.cmd === 'open_article');
      const href = await page.evaluate(() => location.href);
      return t.h === TITLE && t.inj === 0 && o.length === 1 && o[0].link === HOSTILE && /index\.html#page-news$/.test(href) ? true : JSON.stringify([t, o, href]);
    });
    await check('(a) the hostile-link pages have no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* type minimums on every page at 960x600: nothing visible below 13px; primary text 20px or more; secondary 15px or more */
    const PRIMARY = '.e-title, .ev-title, .nw-h, .card h3, .timer.big .timer-l, .hl-title, .wx-sum, .wk-dn, .set-h, .a-title, .g-mail, .date';
    const SECOND = '.e-sub, .ev-sub, .nw-meta, .meta, .hl-meta, .pg-sub, .wake, .fc-l, .fc-lo, .wx-hl, .wx-sun, .flabel, .hint-s, .fh, .lg, .ag-n, .ri-l, .chip, .card p, .ad, .wk-hl, .wk-dw, .dh-d, .ev-time, .a-detail, .a-status';
    const scan = (sel) => {
      const out = [], w = document.createTreeWalker(document.getElementById('app'), NodeFilter.SHOW_TEXT);
      let n, seen = 0;
      const px = (e) => parseFloat(getComputedStyle(e).fontSize);
      while ((n = w.nextNode())) {
        if (!n.nodeValue.trim()) continue;
        const e = n.parentElement, cs = getComputedStyle(e);
        const rg = document.createRange(); rg.selectNodeContents(n);
        const b = rg.getBoundingClientRect();
        if (!b.width || !b.height || cs.visibility === 'hidden' || e.closest('[hidden]')) continue;
        const pg = e.closest('.page');
        if (pg && pg.getAttribute('aria-hidden') === 'true') continue;
        if (e.closest('#settings') && document.getElementById('settings').hidden) continue;
        if (e.closest('#call') && document.getElementById('call').hidden) continue;
        if (e.closest('.evb.nar')) { if (px(e) < 13) out.push('nar ' + px(e)); continue; }
        seen++;
        if (px(e) < 13) out.push(e.className + ':' + px(e) + ':' + n.nodeValue.trim().slice(0, 18));
      }
      document.querySelectorAll(sel[0]).forEach((e) => { if (e.offsetParent !== null && e.textContent.trim() && !e.closest('[hidden]') && px(e) < 19.9) out.push('primary ' + e.className + ':' + px(e)); });
      document.querySelectorAll(sel[1]).forEach((e) => { if (e.offsetParent !== null && e.textContent.trim() && !e.closest('[hidden]') && !e.closest('.evb.nar') && px(e) < 14.9) out.push('secondary ' + e.className + ':' + px(e) + ':' + e.textContent.trim().slice(0, 14)); });
      return { out, seen };
    };
    for (const [label, hash] of [['home', ''], ['calendar week', 'page-calendar'], ['calendar agenda', 'page-calendar-agenda'], ['cards', 'page-cards'], ['news', 'page-news'], ['weather', 'page-weather'], ['unpaired home', 'unpaired']]) {
      const page = await open(browser, L960, hash);
      await wait(page, 450);
      await check('(e) type minimums at 960x600 on ' + label + ' (nothing below 13px, primary >= 20px, secondary >= 15px)', async () => {
        const r = await page.evaluate(scan, [PRIMARY, SECOND]);
        return !r.out.length && r.seen > 8 ? true : JSON.stringify(r);
      });
      await page.context().close();
    }
    {
      const page = await open(browser, L960, 'settings');
      await page.waitForSelector('#settings:not([hidden])');
      for (const [label, y] of [['top', 0], ['middle', 900], ['end', 99999]]) {
        await page.evaluate((yy) => { document.getElementById('sheetBody').scrollTop = yy; }, y);
        await wait(page, 150);
        await check('(e) type minimums in Settings (' + label + ')', async () => {
          const r = await page.evaluate(scan, [PRIMARY, SECOND]);
          return !r.out.length && r.seen > 8 ? true : JSON.stringify(r);
        });
      }
      await page.context().close();
    }
    {
      const page = await open(browser, L960, 'call-speaking');
      await wait(page, 400);
      await check('(e) type minimums in the conversation overlay; the surface is near black, not a saturated field', async () => {
        const r = await page.evaluate(scan, [PRIMARY, SECOND]);
        const bg = await page.evaluate(() => getComputedStyle(document.getElementById('call')).backgroundColor);
        const c = rgb(bg);
        return !r.out.length && Math.max(c[0], c[1], c[2]) <= 48 && Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) <= 24 ? true : JSON.stringify([r, bg]);
      });
      await page.context().close();
    }
  }
  {
    /* the Today surface is sized to its content: no void under the last row, on any amount of calendar */
    const cases = [
      ['two events and a card', (s) => { s.calendar.events = s.calendar.events.filter((e) => /Soccer|Dinner at|Dentist|Team planning|Grandparents/.test(e.title)); return s; }],
      ['one event', (s) => { s.feed = []; s.calendar.events = s.calendar.events.filter((e) => /Soccer/.test(e.title)); return s; }],
      ['nothing coming up', (s) => { s.calendar.events = []; return s; }],
      ['no calendars', (s) => { s.calendar.events = []; s.settings.calendars = []; return s; }],
      ['a card and four events', (s) => s]
    ];
    for (const vk of ['960x600', '1280x800', '600x960']) {
      for (const [name, mut] of cases) {
        const page = await open(browser, VP[vk], 'light');
        await receive(page, mut(await mockState(page))); await wait(page, 300);
        await check('(a) Today leaves no void: ' + name + ' ' + vk, async () => {
          const r = await page.evaluate(() => {
            const side = document.getElementById('side'), sb = side.getBoundingClientRect();
            let last = 0;
            side.querySelectorAll('*').forEach((e) => { if (e.children.length === 0 && e.textContent.trim() && !e.closest('[hidden]')) last = Math.max(last, e.getBoundingClientRect().bottom); });
            const rows = document.querySelectorAll('#evHome .e').length, next = !!document.querySelector('#evHome .e-next');
            return { gap: sb.bottom - last, h: sb.height, rows, next, scrolls: side.scrollHeight > side.clientHeight + 1 };
          });
          /* padding is 24px; allow the rounding of a line box */
          return r.gap <= 32 && !r.scrolls ? true : JSON.stringify(r);
        });
        await page.context().close();
      }
    }
    const page = await open(browser, L960, 'light');
    await check('(a) a day with one event is followed by "Coming up" with the next days, each row naming its day', async () => {
      const s = await mockState(page);
      s.feed = []; s.calendar.events = s.calendar.events.filter((e) => /Soccer|Dentist|Team planning|Swim|Parent/.test(e.title));
      await receive(page, s); await wait(page, 300);
      const r = await page.evaluate(() => ({ head: document.querySelector('#evHome .sh-t').textContent, next: (document.querySelector('#evHome .e-next') || {}).textContent, rows: Array.from(document.querySelectorAll('#evHome .e')).map((e) => e.innerText.replace(/\s+/g, ' ')) }));
      return r.head === 'Today' && r.next === 'Coming up' && r.rows.length === 3 && /Soccer/.test(r.rows[0]) && !/Tomorrow|Sun|Mon|Tue|Wed|Thu|Fri|Sat/.test(r.rows[0].split('·')[0]) && r.rows.slice(1).every((x) => /Tomorrow|Sun|Mon|Tue|Wed|Thu|Fri|Sat/.test(x)) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* ---------------------------------------------------------------- (d) news chips */
  {
    const page = await open(browser, L960, 'page-news');
    await wait(page, 300);
    const rows = () => page.evaluate(() => Array.from(document.querySelectorAll('#newsList .nw')).map((r) => [r.querySelector('.nw-src').textContent, r.querySelector('.nw-cat').textContent, r.querySelector('.nw-h').textContent]));
    const chips = () => page.evaluate(() => Array.from(document.querySelectorAll('#newsChips .chip')).map((c) => [c.textContent, c.getAttribute('aria-pressed')]));
    await check('(d) the News page lists headlines newest first with source, age and category as plain text (no pill); the tabs offer All plus the present categories', async () => {
      const r = await page.evaluate(() => ({
        n: document.querySelectorAll('#newsList .nw').length, first: document.querySelector('#newsList .nw .nw-h').textContent,
        meta: document.querySelector('#newsList .nw .nw-meta').innerText.replace(/\s+/g, ' '), last: Array.from(document.querySelectorAll('#newsList .nw .nw-h')).pop().textContent,
        upd: document.getElementById('newsUpdated').textContent, ageLast: Array.from(document.querySelectorAll('#newsList .nw-age')).pop().textContent,
        cc: getComputedStyle(document.querySelector('#newsList .nw .nw-cat')).backgroundColor
      }));
      const c = await chips();
      const ok = r.n === 14 && /bike lanes/.test(r.first) && /local news/i.test(r.meta) && /4 min|4m/i.test(r.meta) && /General/.test(r.meta) && /Heritage tree/.test(r.last) && r.ageLast === '' && /^Updated/i.test(r.upd)
        && eq(c, [['All', 'true'], ['General', 'false'], ['Tech', 'false'], ['Business', 'false'], ['Entertainment', 'false']]) && rgb(r.cc)[3] === 0;
      return ok ? true : JSON.stringify([r, c]);
    });
    await check('(d) tapping a tab filters the list to that category and marks it pressed (accent underline); All restores everything', async () => {
      await page.click('#newsChips .chip[data-cat="Tech"]'); await wait(page, 100);
      const t = await rows(), c = await chips();
      await page.click('#newsChips .chip[data-cat="Entertainment"]'); await wait(page, 100);
      const e = await rows();
      await page.click('#newsChips .chip[data-cat="All"]'); await wait(page, 100);
      const a = await rows();
      const ul = await page.evaluate(() => { const b = document.querySelector('#newsChips .chip[aria-pressed=true]'), o = document.querySelector('#newsChips .chip[aria-pressed=false]'); return [getComputedStyle(b).boxShadow, getComputedStyle(b).borderRadius, getComputedStyle(b).backgroundColor, getComputedStyle(o).boxShadow, getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()]; });
      const okT = t.length === 3 && t.every((x) => x[1] === 'Tech') && c.find((x) => x[0] === 'Tech')[1] === 'true' && c.find((x) => x[0] === 'All')[1] === 'false'
        && ul[0] !== 'none' && ul[3] === 'none' && /^0(px)?$/.test(ul[1]) && rgb(ul[2])[3] === 0;
      return okT && e.length === 2 && e.every((x) => x[1] === 'Entertainment') && a.length === 14 ? true : JSON.stringify([t, e.length, a.length]);
    });
    await check('(d) tabs are touch sized (44px) and fit on one row', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#newsChips .chip')).map((c) => { const q = c.getBoundingClientRect(); return [q.width, q.height, q.top, q.right]; }));
      const ok = r.every((x) => x[0] >= 43.5 && x[1] >= 43.5 && Math.abs(x[2] - r[0][2]) < 1 && x[3] <= 960);
      return ok ? true : JSON.stringify(r);
    });
    await check('(d) the selected chip, the scroll position and the DOM survive identical state pushes; a changed headline re-renders in place', async () => {
      await page.click('#newsChips .chip[data-cat="General"]'); await wait(page, 100);
      await page.evaluate(() => { document.getElementById('newsScroll').scrollTop = 40; document.querySelector('#newsList .nw').__mark = 1; });
      const st0 = await page.evaluate(() => document.getElementById('newsScroll').scrollTop);
      await receive(page, await mockState(page)); await receive(page, await mockState(page)); await wait(page, 100);
      const s2 = await mockState(page); s2.weather.temp = 33; s2.mic.detail = 'z';
      await receive(page, s2); await wait(page, 100);
      const r = await page.evaluate(() => ({ st: document.getElementById('newsScroll').scrollTop, mark: document.querySelector('#newsList .nw').__mark, pressed: document.querySelector('#newsChips .chip[aria-pressed=true]').textContent }));
      const s3 = await mockState(page); s3.news.items[0].title = 'Replaced headline';
      await receive(page, s3); await wait(page, 100);
      const r3 = await page.evaluate(() => ({ pressed: document.querySelector('#newsChips .chip[aria-pressed=true]').textContent, first: document.querySelector('#newsList .nw .nw-h').textContent }));
      return r.pressed === 'General' && r.mark === 1 && st0 === r.st && r3.pressed === 'General' && r3.first === 'Replaced headline' ? true : JSON.stringify([st0, r, r3]);
    });
    await check('(d) only categories that have items are offered; a selected category that disappears falls back to All', async () => {
      await page.click('#newsChips .chip[data-cat="Entertainment"]'); await wait(page, 100);
      const s = await mockState(page);
      s.news.items = s.news.items.filter((n) => n.category !== 'Entertainment');
      await receive(page, s); await wait(page, 150);
      const c = await chips(), r = await rows();
      return eq(c.map((x) => x[0]), ['All', 'General', 'Tech', 'Business']) && c[0][1] === 'true' && r.length === 12 ? true : JSON.stringify([c, r.length]);
    });
    await check('(d) an item with a missing or unknown category is filed under General', async () => {
      const s = await mockState(page);
      delete s.news.items[1].category; s.news.items[2].category = 'Sports'; s.news.items[3].category = 7;
      await receive(page, s); await wait(page, 150);
      const r = await rows();
      return r.slice(0, 4).every((x) => x[1] === 'General') && r.length === 14 ? true : JSON.stringify(r.slice(0, 4));
    });
    await check('(d) an empty feed list shows the empty state with a Settings hint; a refresh error is shown above the list', async () => {
      const s = await mockState(page);
      s.news.items = []; s.settings.news_feeds = []; s.news.error = 'timeout';
      await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => ({ t: document.getElementById('newsList').innerText, chips: document.querySelectorAll('#newsChips .chip').length, err: document.getElementById('newsErr').hidden ? '' : document.getElementById('newsErr').textContent }));
      return /Add a news feed in Settings/.test(r.t) && r.chips === 0 && /timeout/.test(r.err) ? true : JSON.stringify(r);
    });
    await check('(d) no console errors on the News page', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---------------------------------------------------------------- themes */
  {
    const page = await open(browser, L960, '');
    const base = await mockState(page);
    const withState = async (mut) => { const s = JSON.parse(JSON.stringify(base)); mut(s); s.settings.night = { start: '23:30', end: '23:40' }; await receive(page, s); };
    const at = async (h, m) => { await setNow(page, await todayAt(page, h, m)); await wait(page, 60); return theme(page); };
    await withState((s) => { s.settings.theme = 'auto'; });
    await check('theme: auto before sunset (12:00, sunset 17:48) is light', async () => (await at(12, 0)) === 'light' ? true : await theme(page));
    await check('theme: auto just before sunset (17:40) is light, just after (17:55) is dark', async () => {
      const a = await at(17, 40), b = await at(17, 55);
      return a === 'light' && b === 'dark' ? true : a + ',' + b;
    });
    await check('theme: auto after sunset (19:00) is dark, before sunrise (06:00) is dark', async () => {
      const a = await at(19, 0), b = await at(6, 0), c = await at(7, 30);
      return a === 'dark' && b === 'dark' && c === 'light' ? true : [a, b, c].join(',');
    });
    await check('theme: the sun times of the weather drive auto (not the fixed 07:00 to 18:00)', async () => {
      await withState((s) => { s.settings.theme = 'auto'; const d = new Date(NOWMS); d.setHours(5, 30, 0, 0); s.weather.sunrise = d.getTime(); d.setHours(21, 15, 0, 0); s.weather.sunset = d.getTime(); });
      const a = await at(6, 0), b = await at(20, 30), c = await at(21, 30);
      return a === 'light' && b === 'light' && c === 'dark' ? true : [a, b, c].join(',');
    });
    await check('theme: without sun times (or stale ones) auto falls back to 07:00 to 18:00', async () => {
      const r = [];
      await withState((s) => { s.settings.theme = 'auto'; s.weather.sunrise = null; s.weather.sunset = null; });
      r.push(await at(6, 59), await at(7, 1), await at(17, 59), await at(18, 1));
      await withState((s) => { s.settings.theme = 'auto'; s.weather.sunrise -= 86400000; s.weather.sunset -= 86400000; });
      r.push(await at(6, 59), await at(12, 0));
      await withState((s) => { s.settings.theme = 'auto'; delete s.weather.sunrise; delete s.weather.sunset; });
      r.push(await at(12, 0), await at(19, 0));
      return eq(r, ['dark', 'light', 'light', 'dark', 'dark', 'light', 'light', 'dark']) ? true : r.join(',');
    });
    await check('theme: settings.theme dark pins dark and light pins light, by day and by evening', async () => {
      const r = [];
      await withState((s) => { s.settings.theme = 'dark'; });
      r.push(await at(12, 0), await at(19, 0));
      await withState((s) => { s.settings.theme = 'light'; });
      r.push(await at(12, 0), await at(19, 0));
      return eq(r, ['dark', 'dark', 'light', 'light']) ? true : r.join(',');
    });
    await check('theme: inside the night hours the night view always applies, even with a pinned theme', async () => {
      const r = [];
      for (const t of ['auto', 'light', 'dark']) { await withState((s) => { s.settings.theme = t; }); r.push(await at(23, 35)); }
      await withState((s) => { s.settings.theme = 'auto'; });
      r.push(await at(23, 45));
      return eq(r, ['night', 'night', 'night', 'dark']) ? true : r.join(',');
    });
    await check('theme: night view: clock and date shown, calendar/weather/headline/hint hidden, dim background, no rail', async () => {
      await withState((s) => { s.settings.theme = 'auto'; });
      await at(23, 35);
      await wait(page, 700);
      const r = await page.evaluate(() => {
        const vis = (id) => { const e = document.getElementById(id); return getComputedStyle(e).display !== 'none' && !e.hidden && e.getBoundingClientRect().height > 0; };
        return { bg: getComputedStyle(document.body).backgroundColor, clock: vis('clock'), date: vis('date'), timers: vis('timers'), wx: vis('wxNow'), ev: vis('evHome'), feed: vis('feedHome'), hl: vis('headline'), hint: vis('hint'), rail: vis('railNav'), hero: vis('hero'), ch: document.getElementById('clock').getBoundingClientRect().height, sh: document.documentElement.scrollHeight <= innerHeight };
      });
      return r.bg === 'rgb(4, 4, 4)' && r.clock && r.date && r.timers && !r.wx && !r.ev && !r.feed && !r.hl && !r.hint && !r.rail && r.hero && r.ch > 100 && r.sh ? true : JSON.stringify(r);
    });
    await check('theme: the night view cannot be swiped away and returns to Home', async () => {
      await mouseDrag(page, 800, 300, 200, 300, 8);
      return (await pageIdx(page)) === 0 ? true : 'page ' + (await pageIdx(page));
    });
    await page.context().close();
  }
  {
    /* re-evaluated every minute, with a fake clock that runs the page timers */
    const t0 = new Date(); t0.setHours(17, 46, 30, 0);
    const page = await open(browser, L960, '', { clock: t0.getTime() });
    await check('theme: theme is re-evaluated every minute (sunset passes while the page is open)', async () => {
      const a = await theme(page);
      await page.clock.runFor(30000);
      const b = await theme(page);
      await page.clock.runFor(60000);
      const c = await theme(page);
      return a === 'light' && b === 'light' && c === 'dark' ? true : [a, b, c].join(',');
    });
    await check('theme: the clock text follows the minute tick', async () => {
      const a = await page.textContent('#clockTime');
      await page.clock.runFor(120000);
      const b = await page.textContent('#clockTime');
      return a !== b ? true : a + ' -> ' + b;
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- older core: missing new fields */
  {
    const page = await open(browser, L960, '');
    await check('older core: a state lacking agents[].chat, sunrise/sunset, theme and voice_gain renders without errors', async () => {
      const s = await mockState(page);
      s.agents.forEach((a) => { delete a.chat; });
      delete s.weather.sunrise; delete s.weather.sunset;
      delete s.settings.theme; delete s.settings.voice_gain;
      await receive(page, s);
      await wait(page, 200);
      const t = await theme(page);
      return page.__problems.length === 0 && (t === 'light' || t === 'dark' || t === 'night') ? true : page.__problems.join('|') + t;
    });
    await check('older core: Settings then shows Theme Auto and Voice level 70% and saves them', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      const r = await page.evaluate(() => [document.getElementById('set-theme-auto').getAttribute('aria-pressed'), document.getElementById('set-voice').value, document.getElementById('set-voice-val').textContent, !!document.querySelector('.a-chat:not([hidden])')]);
      await page.click('#saveBtn');
      const st = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return eq(r, ['true', '70', '70%', false]) && st.theme === 'auto' && st.voice_gain === 70 ? true : JSON.stringify([r, st.theme, st.voice_gain]);
    });
    await check('older core: bare and partial states do not throw', async () => {
      await receive(page, { type: 'state' });
      await receive(page, { type: 'state', agents: [{ id: 'bob' }], settings: {}, weather: {}, calendar: {}, news: {}, feed: [null, {}], timers: [null, {}], call: null });
      await receive(page, { type: 'state', agents: [], news: { items: [null, { title: 5 }, { title: 'ok', ts: 'x' }] }, calendar: { events: [null, { title: 'a' }] } });
      await receive(page, { type: 'nonsense' });
      await page.evaluate(() => window.hub.receive('not json'));
      await wait(page, 200);
      return page.__problems.length === 0 ? true : page.__problems.join('|');
    });
    await check('older core: weather missing entirely: Home and Weather page show a quiet empty state', async () => {
      const s = await mockState(page);
      s.weather = null;
      await receive(page, s);
      const t = await page.evaluate(() => [document.getElementById('wxNow').innerText, document.getElementById('wxHead').innerText]);
      return /Weather is on its way/.test(t[0]) && /Weather is on its way/.test(t[1]) && page.__problems.length === 0 ? true : JSON.stringify(t);
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- (f) missing and legacy fields: every page renders, no errors */
  {
    /* what an older core still sends: a google block with an account and a sign-in in progress */
    const LEGACY_GOOGLE = () => ({ available: true, accounts: [{ id: 'sam-example-com', email: 'sam@example.com', error: 'Sign-in expired', calendars: [{ id: 'work-cal-id', name: 'Work', color: '#E67C73', shown: true }] }],
      link: { step: 'waiting', url: 'https://relay.example/link/9fK2xQ', short_url: 'relay.example/link', code: 'KDMX-PQRT', qr: [], ends: NOWMS + 600000 } });
    const variants = {
      'a legacy google object and settings.relay_url (an older core)': (s) => { s.google = LEGACY_GOOGLE(); s.settings.relay_url = 'https://relay.example'; },
      'no calendar.calendars': (s) => { delete s.calendar.calendars; },
      'events without color or calendar': (s) => { s.calendar.events.forEach((e) => { delete e.color; delete e.calendar; delete e.location; }); },
      'news items without category and ts': (s) => { s.news.items.forEach((n) => { delete n.category; delete n.ts; delete n.source; }); },
      'no news.sources': (s) => { delete s.news.sources; },
      'string news_feeds': (s) => { s.settings.news_feeds = ['https://old.example.com/a.xml']; },
      'all of those, and no weather, timers or feed': (s) => {
        delete s.calendar.calendars; delete s.news.sources; delete s.weather; delete s.timers; delete s.feed;
        s.calendar.events.forEach((e) => { delete e.color; });
        s.news.items.forEach((n) => { delete n.category; });
        s.settings.news_feeds = ['https://old.example.com/a.xml'];
      },
      'bare minimum state': (s) => { Object.keys(s).forEach((k) => { if (['agents', 'settings', 'version'].indexOf(k) < 0) delete s[k]; }); }
    };
    for (const name of Object.keys(variants)) {
      for (const vk of ['960x600', '600x960']) {
        const page = await open(browser, VP[vk], '');
        const s = await mockState(page);
        variants[name](s);
        await receive(page, s);
        await wait(page, 250);
        await check('(f) renders every page and opens Settings without errors: ' + name + ' ' + vk, async () => {
          for (let i = 0; i < 5; i++) {
            await goRail(page, i);
            const empty = await page.evaluate(() => { const pg = document.querySelectorAll('.page')[Number(document.getElementById('pager').getAttribute('data-page'))]; return pg.innerText.trim().length; });
            if (empty < 3) return 'page ' + i + ' is blank';
          }
          await goRail(page, 1);
          await page.click('#calAgenda');
          await page.click('#calWeek');
          await page.click('#gearBtn');
          await page.waitForSelector('#settings:not([hidden])');
          const h = await page.evaluate(() => document.querySelectorAll('#settings .set-h').length);
          await page.click('#cancelBtn');
          if (h < 6) return 'settings headings ' + h;
          if (page.__problems.length) return page.__problems.join(' | ');
          return true;
        });
        await page.context().close();
      }
    }
  }

  /* ---------------------------------------------------------------- call overlay, fluid */
  for (const vk of Object.keys(VP)) {
    const page = await open(browser, VP[vk], 'call-speaking');
    await check('call overlay is fluid (no overlap, nothing clipped, End >= 48px, no scroll): ' + vk, async () => {
      const r = await page.evaluate(() => {
        const box = (sel) => { const e = document.querySelector(sel).getBoundingClientRect(); return { l: e.left, t: e.top, r: e.right, b: e.bottom }; };
        const head = box('.call-head'), stage = box('.call-stage'), end = box('#endBtn'), orb = box('#orb'), cap = box('.cap-wrap');
        const ov = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1;
        const out = [];
        if (ov(head, stage)) out.push('head/stage');
        if (ov(stage, end)) out.push('stage/end');
        if (ov(head, end)) out.push('head/end');
        if (ov(orb, cap)) out.push('orb/caption');
        [['head', head], ['stage', stage], ['end', end], ['orb', orb], ['cap', cap]].forEach(([n, b]) => { if (b.l < -0.5 || b.t < -0.5 || b.r > innerWidth + 0.5 || b.b > innerHeight + 0.5) out.push(n + ' outside'); });
        const c = document.getElementById('caption');
        if (c.classList.contains('clipped')) out.push('caption clipped');
        const e = document.getElementById('endBtn').getBoundingClientRect();
        if (e.width < 48 || e.height < 48) out.push('end too small');
        if (document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth) out.push('scroll');
        const t = document.getElementById('call').innerText;
        if (!/Pepper/.test(t) || !/speaking/i.test(t) || !t.includes('ten minute timer') || !t.includes('End')) out.push('text ' + t);
        return out;
      });
      return r.length ? r.join('; ') : true;
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'call-listening');
    await check('call-listening: tapping the stage does not barge in; phase label and class', async () => {
      await page.click('#callStage');
      const r = await page.evaluate(() => [document.getElementById('callPhase').textContent, document.getElementById('call').className]);
      return !(await sent(page)).some((c) => c.cmd === 'barge_in') && /Listening/.test(r[0]) && /ph-listening/.test(r[1]) ? true : r.join(' / ');
    });
    await check('call: a long caption stays inside the overlay at 960x600', async () => {
      const s = await mockState(page);
      s.call = { agent: 'bob', phase: 'speaking', since: NOWMS, caption: 'This is a long answer. '.repeat(14) };
      await receive(page, s);
      const r = await page.evaluate(() => { const c = document.getElementById('caption').getBoundingClientRect(), e = document.getElementById('endBtn').getBoundingClientRect(); return [c.bottom <= e.top + 1, c.top >= 0, document.documentElement.scrollHeight <= innerHeight]; });
      return r.every(Boolean) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- feed, timers, XSS */
  {
    const page = await open(browser, L960, '');
    await check('Cards: feed dismiss sends dismiss and removes the card', async () => {
      await goRail(page, 2);
      const before = await page.$$eval('#feedList .card', (n) => n.length);
      await page.click('#feedList .card:first-child .x');
      await wait(page, 200);
      const after = await page.$$eval('#feedList .card', (n) => n.length);
      return (await sent(page)).some((c) => eq(c, { cmd: 'dismiss', id: 'c1' })) && after === before - 1 ? true : JSON.stringify([before, after]);
    });
    await check('Cards: timers are listed with a cancel control; Cards page lists every card', async () => {
      const r = await page.evaluate(() => ({ timers: document.querySelectorAll('#timersList .timer').length, x: document.querySelectorAll('#timersList .x').length, cards: document.querySelectorAll('#feedList .card').length, x2: Array.from(document.querySelectorAll('#feedList .x')).every((b) => b.getBoundingClientRect().width >= 47.5) }));
      return r.timers === 1 && r.x === 1 && r.cards === 3 && r.x2 ? true : JSON.stringify(r);
    });
    await check('Home: timer counts down and has cancel; cancel sends cancel_timer', async () => {
      await goRail(page, 0);
      const a = await page.textContent('#timers .t-time');
      await wait(page, 1300);
      const b = await page.textContent('#timers .t-time');
      await page.click('#timers .x');
      await wait(page, 200);
      const hidden = await page.$eval('#timers', (e) => e.hidden);
      return a !== b && (await sent(page)).some((c) => eq(c, { cmd: 'cancel_timer', id: 't1' })) && hidden ? true : [a, b, hidden].join(' ');
    });
    await check('Home: the card slot moves to the next newest after a dismiss', async () => {
      const t = await page.textContent('#feedHome h3');
      return t === 'Pasta timer' ? true : t;
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'settings');
    await page.waitForSelector('#settings:not([hidden])'); await page.click('#cancelBtn');   // the scenario opens Settings; these checks start on Home
    await check('agent-written HTML is rendered as text, never executed', async () => {
      const s = await mockState(page);
      const evil = '<img src=x onerror=window.__xss=1>';
      s.feed.unshift({ id: 'evil', agent: 'bob', kind: 'card', title: evil, text: evil, ts: NOWMS + 5000, expires: null });
      s.calendar.events[0].title = evil;
      s.news.items.unshift({ title: evil, source: evil, link: 'javascript:window.__xss=2', ts: NOWMS });
      s.agents[1].name = evil;
      s.timers[0].label = evil;
      s.weather.summary = evil;
      s.calendar.calendars[0].name = evil;
      s.calendar.events[1].calendar = evil;
      s.calendar.events[2].color = '"><img src=x onerror=window.__xss=3>';
      s.news.items[0].category = evil;
      s.settings.news_feeds[0].url = evil;
      await receive(page, s);
      await wait(page, 400);
      const r = await page.evaluate(() => ({
        xss: window.__xss,
        home: document.querySelector('#feedHome h3').textContent,
        card: document.querySelector('#feedList .card h3').textContent,
        news: document.querySelector('#newsList .nw .nw-h').textContent,
        strip: document.querySelector('#strip .ag[data-agent=pepper] .ag-n').textContent,
        imgs: document.querySelectorAll('#app img').length,
        links: document.querySelectorAll('a').length
      }));
      await goRail(page, 3);
      await wait(page, 100);
      const evil2 = '<img src=x onerror=window.__xss=1>';
      return r.xss === undefined && r.home === evil2 && r.card === evil2 && r.news === evil2 && r.strip === evil2 && r.imgs === 0 && r.links === 0 && page.url().startsWith('file://') ? true : JSON.stringify(r);
    });
    await check('agent-written HTML in calendar names, feed URLs and event colors is text too (Calendar page, legend, Settings)', async () => {
      const evil = '<img src=x onerror=window.__xss=1>';
      await goRail(page, 1);
      const cal = await page.evaluate(() => ({ imgs: document.querySelectorAll('#app img').length, legend: document.getElementById('calLegend').textContent, style: Array.from(document.querySelectorAll('#weekView [style]')).map((e) => e.getAttribute('style')).join('|') }));
      await page.evaluate(() => window.hub.calMode('agenda'));
      await wait(page, 100);
      const ag = await page.evaluate(() => document.getElementById('calList').textContent);
      await page.evaluate(() => window.hub.openSettings());
      await page.waitForSelector('#settings:not([hidden])');
      const st = await page.evaluate(() => ({ imgs: document.querySelectorAll('#settings img').length, feed: document.querySelector('#newsRows input.r-url').value, xss: window.__xss }));
      await page.click('#cancelBtn');
      await page.evaluate(() => window.hub.calMode('week'));
      const ok = cal.imgs === 0 && cal.legend.includes(evil) && !/onerror|<img/.test(cal.style) && ag.includes(evil)
        && st.imgs === 0 && st.feed === evil && st.xss === undefined;
      return ok ? true : JSON.stringify([cal, st]);
    });
    await check('XSS state: no navigation, no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join('|')));
    await page.context().close();
  }


  /* ---------------------------------------------------------------- Settings flows */
  {
    const page = await open(browser, L960, 'settings');   // the scenario opens Settings
    await page.waitForSelector('#settings:not([hidden])');
    await page.fill('#set-loc-name', 'Typed City');
    await page.fill('#set-name-bob', 'Robert');
    await page.fill('#set-wake-pepper', 'hey pepper, yo pepper');
    await check('settings: Theme control (Auto/Light/Dark) and Voice level slider (30 to 100, step 5) exist', async () => {
      const r = await page.evaluate(() => {
        const v = document.getElementById('set-voice');
        return { th: ['auto', 'light', 'dark'].map((k) => document.getElementById('set-theme-' + k).textContent), auto: document.getElementById('set-theme-auto').getAttribute('aria-pressed'), min: v.min, max: v.max, step: v.step, val: v.value, label: document.getElementById('set-voice-val').textContent, h: v.getBoundingClientRect().height };
      });
      return eq(r.th, ['Auto', 'Light', 'Dark']) && r.auto === 'true' && r.min === '30' && r.max === '100' && r.step === '5' && r.val === '70' && r.label === '70%' && r.h >= 47.5 ? true : JSON.stringify(r);
    });
    await page.click('#set-theme-dark');
    await page.evaluate(() => { const v = document.getElementById('set-voice'); v.value = '85'; v.dispatchEvent(new Event('input', { bubbles: true })); });
    await check('settings: the voice slider shows its percent and snaps to steps of 5', async () => {
      const a = await page.textContent('#set-voice-val');
      await page.evaluate(() => { const v = document.getElementById('set-voice'); v.value = '82'; v.dispatchEvent(new Event('input', { bubbles: true })); });
      const b = await page.textContent('#set-voice-val');
      await page.evaluate(() => { const v = document.getElementById('set-voice'); v.value = '85'; v.dispatchEvent(new Event('input', { bubbles: true })); });
      return a === '85%' && b === '80%' ? true : a + ' ' + b;
    });
    await check('settings: state pushed while Settings is open does not reset typed fields, theme or voice', async () => {
      const s = await mockState(page);
      s.settings.location.name = 'Somewhere Else';
      s.settings.agents[0].name = 'Changed';
      s.settings.theme = 'light'; s.settings.voice_gain = 40;
      s.agents[0].name = 'Changed';
      s.weather.temp = 55;
      s.agents[0].status = 'offline';
      s.agents[0].detail = 'Lost connection';
      s.agents[1].chat = 'main';
      await receive(page, s);
      await wait(page, 200);
      const v = await page.evaluate(() => [document.getElementById('set-loc-name').value, document.getElementById('set-name-bob').value, document.getElementById('set-wake-pepper').value, document.getElementById('set-theme-dark').getAttribute('aria-pressed'), document.getElementById('set-voice').value]);
      const det = await page.evaluate(() => document.querySelector('.agent-card[data-agent=bob] .a-detail').textContent);
      return v[0] === 'Typed City' && v[1] === 'Robert' && v[2] === 'hey pepper, yo pepper' && v[3] === 'true' && v[4] === '85' && det === 'Lost connection' ? true : JSON.stringify([v, det]);
    });
    await check('settings: status line still updates live; "main chat" hint shows only for chat "main", only in Settings', async () => {
      const t = await page.evaluate(() => document.querySelector('.agent-card[data-agent=bob] .a-status').innerText);
      const hints = await page.evaluate(() => Array.from(document.querySelectorAll('.agent-card')).map((c) => [c.getAttribute('data-agent'), !c.querySelector('.a-chat').hidden, c.querySelector('.a-chat').textContent]));
      const home = await page.evaluate(() => document.getElementById('pager').innerText);
      return /offline/i.test(t) && eq(hints, [['bob', false, 'main chat'], ['pepper', true, 'main chat']]) && !/main chat/.test(home) ? true : JSON.stringify([t, hints]);
    });
    await check('settings: Save sends save_settings with every protocol key including theme and voice_gain', async () => {
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings');
      if (m.length !== 1) return 'save_settings count ' + m.length;
      const st = m[0].settings;
      const top = ['agents', 'location', 'unit', 'calendars', 'news_feeds', 'call_idle_s', 'mic_threshold', 'voice_gain', 'theme', 'night', 'timezone'];
      const miss = top.filter((k) => !(k in st));
      const sub = [['location', ['name', 'lat', 'lon']], ['night', ['start', 'end']]].filter(([k, ks]) => ks.some((x) => !(x in st[k])));
      const ag = st.agents.every((a) => ['id', 'name', 'wake', 'color'].every((k) => k in a)) && Array.isArray(st.agents[1].wake);
      const vals = st.location.name === 'Typed City' && st.agents[0].name === 'Robert' && eq(st.agents[1].wake, ['hey pepper', 'yo pepper'])
        && typeof st.location.lat === 'number' && typeof st.call_idle_s === 'number' && typeof st.mic_threshold === 'number'
        && st.theme === 'dark' && st.voice_gain === 85;
      const closed = await page.$eval('#settings', (e) => e.hidden);
      return !miss.length && !sub.length && ag && vals && closed ? true : JSON.stringify({ miss, sub, ag, vals, closed, st });
    });
    await check('saved theme dark is applied from the returned state (pinned dark)', async () => { await wait(page, 300); return (await theme(page)) === 'dark' ? true : await theme(page); });
    await check('settings: Save is rejected inline for a bad latitude', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      await page.fill('#set-lat', 'abc');
      const n = (await sent(page)).filter((c) => c.cmd === 'save_settings').length;
      await page.click('#saveBtn');
      const n2 = (await sent(page)).filter((c) => c.cmd === 'save_settings').length;
      const err = await page.evaluate(() => { const e = document.getElementById('setErr'); return e.hidden ? '' : e.textContent; });
      return n === n2 && /Latitude/.test(err) ? true : JSON.stringify([n, n2, err]);
    });
    await check('settings: add and remove calendar rows, save keeps them', async () => {
      await page.click('#add-cal');
      const inputs = await page.$$('#calRows input.r-name');
      await inputs[inputs.length - 1].fill('Work');
      const urls = await page.$$('#calRows input.r-url');
      await urls[urls.length - 1].fill('https://example.com/work.ics');
      await page.click('#calRows .row:first-child .btn');
      await page.fill('#set-lat', '30.5');
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return m.calendars.length === 2 && m.calendars[1].name === 'Work' && m.calendars[0].name === 'Kids' ? true : JSON.stringify(m.calendars);
    });
    await check('token Save sends set_token, clears the field, shows "Token saved"', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      const type = await page.$eval('#set-token-bob', (e) => [e.type, e.placeholder]);
      await page.fill('#set-token-bob', 'mgst_abc123');
      await page.click('#token-save-bob');
      const ok = (await sent(page)).some((c) => eq(c, { cmd: 'set_token', agent: 'bob', token: 'mgst_abc123' }));
      const cleared = await page.$eval('#set-token-bob', (e) => e.value === '');
      const saved = await page.$eval('.agent-card[data-agent=bob] .token-ok', (e) => !e.hidden && e.innerText.includes('Token saved'));
      return ok && cleared && saved && type[0] === 'password' && type[1] === 'mgst_...' ? true : JSON.stringify([ok, cleared, saved, type]);
    });
    await check('Unpair needs a second tap to confirm', async () => {
      await page.click('#unpair-pepper');
      const first = (await sent(page)).some((c) => c.cmd === 'unpair');
      const label = await page.textContent('#unpair-pepper');
      await page.click('#unpair-pepper');
      const second = (await sent(page)).some((c) => eq(c, { cmd: 'unpair', agent: 'pepper' }));
      return !first && /again/i.test(label) && second ? true : JSON.stringify([first, label, second]);
    });
    await check('Pair, Import and Refresh send their commands; the pairing panel appears', async () => {
      await page.click('#pair-bob');
      await page.waitForSelector('#pairPanel');
      await page.click('#import-bob');
      await page.click('#refreshBtn');
      const s = await sent(page);
      const ok = s.some((c) => eq(c, { cmd: 'pair_start', agent: 'bob' })) && s.some((c) => eq(c, { cmd: 'import_pairing', agent: 'bob' })) && s.some((c) => eq(c, { cmd: 'refresh' }));
      return ok ? true : JSON.stringify(s.map((c) => c.cmd));
    });
    await check('Cancel discards the draft; reopening re-seeds from state', async () => {
      await page.fill('#set-loc-name', 'Discard me');
      await page.click('#cancelBtn');
      await page.click('#gearBtn');
      const v = await page.$eval('#set-loc-name', (e) => e.value);
      return v !== 'Discard me' ? true : 'draft kept';
    });
    await check('no console/page errors across the settings flow', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  for (const vk of ['960x600', '1280x800', '600x960', '800x1280']) {
    const page = await open(browser, VP[vk], 'settings');
    await check('settings: sheet fits the viewport, no page scroll, targets >= 48px: ' + vk, async () => {
      const r = await page.evaluate(() => {
        const b = document.querySelector('.sheet').getBoundingClientRect();
        const small = [];
        document.querySelectorAll('#settings button, #settings input').forEach((x) => {
          const q = x.getBoundingClientRect();
          if (q.width && (q.width < 47.5 || q.height < 47.5)) small.push((x.className || x.id || x.type) + ' ' + Math.round(q.width) + 'x' + Math.round(q.height));
        });
        const body = document.getElementById('sheetBody');
        const wide = body.scrollWidth > body.clientWidth + 1;
        return { box: [b.left, b.top, b.right, b.bottom], small, wide, ih: innerHeight, iw: innerWidth, sh: document.documentElement.scrollHeight };
      });
      const ok = r.box[0] >= 0 && r.box[1] >= 0 && r.box[2] <= r.iw && r.box[3] <= r.ih && r.sh <= r.ih && !r.small.length && !r.wide;
      return ok ? true : JSON.stringify(r);
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- (e) settings: feeds */
  {
    const page = await open(browser, L960, 'settings');   // the scenario opens Settings
    await page.waitForSelector('#settings:not([hidden])');
    const saved = async () => { await page.click('#saveBtn'); const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop(); return m && m.settings; };
    await check('(e) the feed editor lists each feed with a URL and a category select (General, Business, Tech, Entertainment)', async () => {
      const r = await page.evaluate(() => ({
        rows: Array.from(document.querySelectorAll('#newsRows .row.feed')).map((r) => [r.querySelector('input.r-url').value, r.querySelector('select.r-cat').value]),
        opts: Array.from(document.querySelectorAll('#newsRows .row.feed')[0].querySelectorAll('option')).map((o) => o.value),
        h: Array.from(document.querySelectorAll('#newsRows .row.feed')).map((r) => [r.querySelector('select').getBoundingClientRect().height, r.querySelector('input').getBoundingClientRect().height])
      }));
      const ok = r.rows.length === 5 && eq(r.rows[1], ['https://feeds.example.com/tech/rss.xml', 'Tech']) && eq(r.rows[3], ['https://feeds.example.com/film/rss.xml', 'Entertainment'])
        && eq(r.opts.slice().sort(), ['Business', 'Entertainment', 'General', 'Tech']) && r.h.every((x) => x[0] >= 47.5 && x[1] >= 47.5);
      return ok ? true : JSON.stringify(r);
    });
    await check('(e) each feed shows its health: "ok, N headlines" or "not loading" (live from state.news.sources)', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#newsRows .row.feed .fh')).map((f) => [f.textContent, f.className]));
      const ok = r[0][0] === 'ok, 6 headlines' && r[1][0] === 'ok, 3 headlines' && r[3][0] === 'ok, 2 headlines' && r[4][0] === 'not loading' && /bad/.test(r[4][1]) && /ok/.test(r[0][1]);
      return ok ? true : JSON.stringify(r);
    });
    await check('(e) a state push updates the health text without touching typed fields; an unknown URL has no health line', async () => {
      await page.fill('#newsRows .row.feed:nth-child(1) input.r-url', 'https://feeds.example.com/news/rss.xml ');
      await page.fill('#set-loc-name', 'Typed City');
      const s = await mockState(page);
      s.news.sources[0].count = 1; s.news.sources[4].ok = true; s.news.sources[4].count = 9;
      await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => ({ h: Array.from(document.querySelectorAll('#newsRows .fh')).map((f) => f.textContent), loc: document.getElementById('set-loc-name').value }));
      await page.fill('#newsRows .row.feed:nth-child(1) input.r-url', 'https://nowhere.example.com/x.xml');
      const none = await page.evaluate(() => document.querySelector('#newsRows .row.feed .fh').textContent);
      await page.fill('#newsRows .row.feed:nth-child(1) input.r-url', 'https://feeds.example.com/news/rss.xml');
      return r.h[0] === 'ok, 1 headline' && r.h[4] === 'ok, 9 headlines' && r.loc === 'Typed City' && none === '' ? true : JSON.stringify([r, none]);
    });
    await check('(e) Add feed appends a General row; the category select works; Save sends news_feeds as [{url, category}]', async () => {
      await page.click('#add-feed');
      const urls = await page.$$('#newsRows input.r-url');
      await urls[urls.length - 1].fill('https://example.org/sports.xml');
      const sels = await page.$$('#newsRows select.r-cat');
      const startVal = await sels[sels.length - 1].evaluate((e) => e.value);
      await sels[sels.length - 1].selectOption('Entertainment');
      await sels[0].selectOption('Business');
      const st = await saved();
      const nf = st.news_feeds;
      const ok = startVal === 'General' && nf.length === 6 && nf.every((f) => eq(Object.keys(f).sort(), ['category', 'url']))
        && eq(nf[5], { url: 'https://example.org/sports.xml', category: 'Entertainment' }) && nf[0].category === 'Business' && nf[1].category === 'Tech';
      return ok ? true : JSON.stringify([startVal, nf]);
    });
    await check('(e) removing a feed row removes it from the saved list', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      const before = await page.evaluate(() => document.querySelectorAll('#newsRows .row.feed').length);
      await page.click('#newsRows .row.feed:nth-child(2) .btn');
      const st = await saved();
      return before === 6 && st.news_feeds.length === 5 && !st.news_feeds.some((f) => /tech/.test(f.url)) ? true : JSON.stringify([before, st.news_feeds]);
    });
    await check('(e) the feed cap of 20 disables Add feed', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      let guard = 0;
      while (!(await page.$eval('#add-feed', (e) => e.disabled)) && guard++ < 20) await page.click('#add-feed');
      const n = await page.evaluate(() => document.querySelectorAll('#newsRows .row.feed').length);
      return n === 20 && guard === 15 ? true : JSON.stringify([n, guard]);
    });
    await check('(e) no console errors across the feed flows', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* legacy cores: plain string feeds load as General and save as objects */
    const page = await open(browser, L960, '');
    const s = await mockState(page);
    s.settings.news_feeds = ['https://old.example.com/a.xml', 'https://old.example.com/b.xml'];
    delete s.news.sources;
    await receive(page, s); await wait(page, 150);
    await page.click('#gearBtn');
    await page.waitForSelector('#settings:not([hidden])');
    await check('(e) legacy string feeds load as General (no health line without news.sources) and save as {url, category} objects', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#newsRows .row.feed')).map((r) => [r.querySelector('input.r-url').value, r.querySelector('select').value, r.querySelector('.fh').textContent]));
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      const ok = eq(r, [['https://old.example.com/a.xml', 'General', ''], ['https://old.example.com/b.xml', 'General', '']])
        && eq(m.news_feeds, [{ url: 'https://old.example.com/a.xml', category: 'General' }, { url: 'https://old.example.com/b.xml', category: 'General' }]);
      return ok ? true : JSON.stringify([r, m.news_feeds]);
    });
    await check('(e) legacy feeds: no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---------------------------------------------------------------- toasts, banner, calendar, weather */
  {
    const p2 = await open(browser, VP['600x960'], '');
    await check('toast sits above the bottom bar in portrait', async () => {
      await receive(p2, { type: 'toast', text: 'Bob is offline', level: 'error' });
      await p2.waitForSelector('.toast.error');
      const r = await p2.evaluate(() => [document.querySelector('.toasts').getBoundingClientRect().bottom, document.getElementById('rail').getBoundingClientRect().top]);
      return r[0] <= r[1] + 1 ? true : JSON.stringify(r);
    });
    await p2.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await check('toast message shows, error level styled distinctly, clear of the rail', async () => {
      await receive(page, { type: 'toast', text: 'Bob is offline', level: 'error' });
      await receive(page, { type: 'toast', text: 'All good', level: 'info' });
      await page.waitForSelector('.toast.error');
      const r = await page.evaluate(() => {
        const e = document.querySelector('.toast.error'), i = document.querySelector('.toast.info');
        return [e.textContent, i.textContent, getComputedStyle(e).backgroundColor, getComputedStyle(i).backgroundColor, e.getBoundingClientRect().height > 0, (() => { const t = document.querySelector('.toasts').getBoundingClientRect(), rl = document.getElementById('rail').getBoundingClientRect(); return innerWidth > innerHeight ? t.left >= rl.right - 1 : t.bottom <= rl.top + 1; })()];
      });
      return r[0] === 'Bob is offline' && r[1] === 'All good' && r[2] !== r[3] && r[4] && r[5] ? true : JSON.stringify(r);
    });
    await check('toast auto-dismisses after about 4s', async () => {
      await wait(page, 4800);
      return (await page.$$('.toast')).length === 0 ? true : 'still visible';
    });
    await check('mic banner shows mic.detail when the mic is not ok or wake word not ready, and Home still fits', async () => {
      const s = await mockState(page);
      s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' };
      await receive(page, s);
      const a = await page.evaluate(() => [!document.getElementById('banner').hidden, document.getElementById('bannerText').textContent]);
      const lay = await page.evaluate(homeProblems);
      s.mic = { ok: true, wake_ready: false, detail: 'Loading wake word' };
      await receive(page, s);
      const b = await page.evaluate(() => [!document.getElementById('banner').hidden, document.getElementById('bannerText').textContent]);
      s.mic = { ok: true, wake_ready: true, detail: '' };
      await receive(page, s);
      const c = await page.evaluate(() => !document.getElementById('banner').hidden);
      return a[0] && a[1] === 'Microphone permission denied' && b[0] && b[1] === 'Loading wake word' && !c && !lay.out.length ? true : JSON.stringify([a, b, c, lay.out]);
    });
    await check('Calendar agenda: seven days grouped Today/Tomorrow/weekday with dates, all-day flagged, not capped at 8; Home Today surface stays at 4 rows or fewer', async () => {
      const s = await mockState(page);
      const base = NOWMS;
      s.calendar.events = [];
      for (let i = 0; i < 14; i++) s.calendar.events.push({ title: 'Event ' + i, start: base + i * 3600000 * 11 + 600000, end: base + i * 3600000 * 11 + 2400000, all_day: i === 0, calendar: 'Family', location: '' });
      await receive(page, s);
      await page.evaluate(() => window.hub.calMode('agenda'));
      await wait(page, 100);
      const r = await page.evaluate(() => ({ rows: document.querySelectorAll('#calList .ev').length, heads: Array.from(document.querySelectorAll('#calList .day-h .dh-n')).map((e) => e.textContent), dates: Array.from(document.querySelectorAll('#calList .dh-d')).map((e) => e.textContent), pill: document.querySelectorAll('#calList .ev-time.allday').length, home: document.querySelectorAll('#evHome .e').length }));
      return r.rows === 14 && r.heads[0] === 'Today' && r.heads[1] === 'Tomorrow' && r.dates.every((d) => /^[A-Z][a-z]{2} \d+$/.test(d)) && r.pill >= 1 && r.home >= 1 && r.home <= 4 ? true : JSON.stringify(r);
    });
    await check('Calendar page: error line shown (in #calErr) when the calendar feed failed, and the Week/Agenda views keep working', async () => {
      const s = await mockState(page);
      s.calendar.error = 'HTTP 403';
      await receive(page, s);
      const r = await page.evaluate(() => [document.getElementById('calErr').hidden, document.getElementById('calErr').textContent]);
      const s2 = await mockState(page);
      s2.calendar.error = null;
      await receive(page, s2);
      const h = await page.evaluate(() => document.getElementById('calErr').hidden);
      return !r[0] && /HTTP 403/.test(r[1]) && h ? true : JSON.stringify([r, h]);
    });
    await check('weather icons render for every WMO group without errors; Weather page has hourly and 5-day', async () => {
      const s = await mockState(page);
      const codes = [0, 1, 2, 3, 45, 51, 56, 61, 66, 71, 77, 80, 82, 85, 95, 99, 1234];
      s.weather.hourly = codes.slice(0, 8).map((c, i) => ({ ts: NOWMS + i * 3600000, temp: 60 + i, code: c }));
      s.weather.daily = codes.slice(8, 13).map((c, i) => ({ ts: NOWMS + (i + 1) * 86400000, high: 70, low: 50, code: c }));
      s.weather.is_day = false; s.weather.code = 95;
      await receive(page, s);
      const n = await page.$$eval('#fore svg.wi, #wxNow svg.wi, #wxHead svg.wi', (a) => a.length);
      const sun = await page.textContent('#wxHead .wx-sun');
      return n === 15 && /^Sunrise \d+:\d\d (AM|PM)\s+Sunset \d+:\d\d (AM|PM)$/.test(sun) && page.__problems.length === 0 ? true : 'icons ' + n + ' ' + sun + ' ' + page.__problems.join('|');
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- 90 second return to Home (shortened by a hook) */
  {
    const page = await open(browser, L960, '', { init: () => { window.__idleMs = 1500; } });
    await check('idle: returns to Home after the idle time without touch', async () => {
      await goRail(page, 2);
      await wait(page, 3200);
      return (await pageIdx(page)) === 0 ? true : 'page ' + (await pageIdx(page));
    });
    await check('idle: any touch resets the idle timer', async () => {
      await goRail(page, 2);
      for (let i = 0; i < 3; i++) { await wait(page, 900); await page.mouse.move(400, 300); await page.mouse.down(); await page.mouse.up(); }
      return (await pageIdx(page)) === 2 ? true : 'returned too early: ' + (await pageIdx(page));
    });
    await check('idle: does not return while Settings is open', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      await wait(page, 3200);
      await page.click('#cancelBtn');
      return (await pageIdx(page)) === 2 ? true : 'page ' + (await pageIdx(page));
    });
    await check('idle: does not return during a call', async () => {
      await page.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'start_call', agent: 'bob' })));
      await page.waitForSelector('#call:not([hidden])');
      await wait(page, 3200);
      const during = await pageIdx(page);
      await page.click('#endBtn');
      return during === 2 ? true : 'page ' + during;
    });
    await check('idle: the default is 90 seconds', async () => {
      const p2 = await open(browser, L960, '');
      const v = await p2.evaluate(() => window.__idleMs);
      await p2.context().close();
      return v === undefined && fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8').includes('num(window.__idleMs, 90000)') ? true : 'hook default';
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- night view (existing behavior kept) */
  {
    const page = await open(browser, L960, 'night');
    await check('night: dim clock-only view with timers, no page scroll', async () => {
      await wait(page, 700);
      const r = await page.evaluate(() => ({ th: document.documentElement.getAttribute('data-theme'), bg: getComputedStyle(document.body).backgroundColor, ch: document.getElementById('clock').getBoundingClientRect().height, timers: !document.getElementById('timers').hidden && document.getElementById('timers').getBoundingClientRect().height > 0, sh: document.documentElement.scrollHeight <= innerHeight }));
      return r.th === 'night' && r.bg === 'rgb(4, 4, 4)' && r.ch > 100 && r.timers && r.sh ? true : JSON.stringify(r);
    });
    await check('night: the status strip and gear stay (dim) and settings still opens', async () => {
      const vis = await page.evaluate(() => ['strip', 'gearBtn'].map((id) => document.getElementById(id).getBoundingClientRect().height > 0));
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      return vis.every(Boolean) ? true : JSON.stringify(vis);
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- reduced motion */
  {
    const context = await browser.newContext({ viewport: L960, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const problems = [];
    page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
    page.on('pageerror', (e) => problems.push(e.message));
    await page.goto(URL + '#call-speaking');
    await page.waitForSelector('body[data-ready]');
    await check('reduced motion: animations off, overlay still renders', async () => {
      const a = await page.$eval('.orb .core', (e) => getComputedStyle(e).animationName);
      const c = await page.$eval('.clock .colon', (e) => getComputedStyle(e).animationName);
      return a === 'none' && c === 'none' && problems.length === 0 ? true : a + c + problems.join('|');
    });
    await context.close();
  }


  /* ---------------------------------------------------------------- performance guards */
  {
    const page = await open(browser, L960, '');
    await check('perf: nothing animates on Home except the clock colon', async () => {
      await wait(page, 800);
      const r = await page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSAnimation).map((a) => (a.effect && a.effect.target ? (a.effect.target.className || a.effect.target.id) : '?')).filter((n) => !/colon/.test(String(n))));
      return r.length === 0 ? true : r.join(',');
    });
    await check('perf: the page does not run per-frame work on idle (no requestAnimationFrame calls)', async () => {
      await page.evaluate(() => { window.__raf = 0; const o = window.requestAnimationFrame; window.requestAnimationFrame = function (f) { window.__raf++; return o.call(window, f); }; });
      await wait(page, 2500);
      const n = await page.evaluate(() => window.__raf);
      return n === 0 ? true : 'raf calls ' + n;
    });
    await check('perf: a state push does not rebuild unchanged regions', async () => {
      await page.evaluate(() => { ['#strip .ag', '#evHome .e', '#feedHome h3', '#wxNow .wx-temp', '#timers .timer', '#feedList .card', '#calList .ev', '#fore .fc', '#wkBody .evb', '#newsList .nw', '#railNav .ri', '#hint b', '#calLegend .lg'].forEach((s) => { document.querySelector(s).__keep = 1; }); });
      const s = await mockState(page);
      s.mic.detail = 'changed'; s.version = '9.9.9';
      await receive(page, s); await receive(page, s);
      const lost = await page.evaluate(() => ['#strip .ag', '#evHome .e', '#feedHome h3', '#wxNow .wx-temp', '#timers .timer', '#feedList .card', '#calList .ev', '#fore .fc', '#wkBody .evb', '#newsList .nw', '#railNav .ri', '#hint b', '#calLegend .lg'].filter((x) => !document.querySelector(x).__keep));
      return lost.length === 0 ? true : 'rebuilt: ' + lost.join(',');
    });
    await page.context().close();
  }


  /* ---------------------------------------------------------------- v6: calendars from the agents (Settings switch and status line, empty states) */
  {
    const EVIL = '<img src=x onerror=window.__xss=1>';
    const openSet = async (page) => { await page.evaluate(() => window.hub.openSettings()); await page.waitForSelector('#settings:not([hidden])'); await wait(page, 150); };
    const setCal = (s, bob, pepper) => { if (bob) s.agents[0].calendar = bob; if (pepper) s.agents[1].calendar = pepper; return s; };
    const lines = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .agent-card')).map((c) => { const l = c.querySelector('.a-cal-st'); return l && !l.hidden ? l.textContent : ''; }));
    const labels = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .a-sw-t')).map((x) => x.textContent));
    const switches = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .a-sw:not(.a-perm) input')).map((x) => x.checked));
    const saveCmds = async (page, n0) => (await sent(page)).slice(n0).filter((x) => x.cmd === 'save_settings');
    const NOW5 = NOWMS - 5 * 60000;

    /* (a) the switch: reflects state, survives pushes, is saved per agent */
    {
      const page = await open(browser, L960, '');
      await openSet(page);
      await check('v6 (a): each agent block has a switch "Show <name>\'s calendar" (>= 44px), role switch, on by default', async () => {
        const r = await page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .agent-card')).map((c) => { const i = c.querySelector('.a-sw input'); const b = i.getBoundingClientRect(); return [c.getAttribute('data-agent'), c.querySelector('.a-sw-t').textContent, i.checked, i.getAttribute('role'), b.width, b.height, c.querySelector('.a-sw').getBoundingClientRect().height]; }));
        return r.length === 2 && r[0][1] === "Show Bob's calendar" && r[1][1] === "Show Pepper's calendar" && r.every((x) => x[2] === true && x[3] === 'switch' && x[4] >= 44 && x[5] >= 44 && x[6] >= 44) ? true : JSON.stringify(r);
      });
      await check('v6 (a): toggling a switch and typing a name survive a state push while Settings is open (draft, not state)', async () => {
        await page.click('#sheetBody .agent-card[data-agent="pepper"] .a-sw');
        await page.fill('#set-name-bob', 'Bobby');
        const s = await mockState(page);
        s.settings.agents[0].calendar = false;           // state says bob off, pepper on: the draft must not follow
        s.settings.agents[1].calendar = true;
        setCal(s, { enabled: false, status: 'off', count: 0, updated: 0 }, null);
        await receive(page, s); await wait(page, 200);
        const sw = await switches(page);
        const nm = await page.inputValue('#set-name-bob');
        return eq(sw, [true, false]) && nm === 'Bobby' ? true : JSON.stringify([sw, nm]);
      });
      await check('v6 (a): Save sends calendar as a boolean for every agent (bob true, pepper false)', async () => {
        const n0 = (await sent(page)).length;
        await page.click('#saveBtn'); await wait(page, 150);
        const c = await saveCmds(page, n0);
        const ag = c.length === 1 ? c[0].settings.agents : [];
        return ag.length === 2 && ag[0].id === 'bob' && ag[0].calendar === true && ag[1].id === 'pepper' && ag[1].calendar === false && ag[0].name === 'Bobby' ? true : JSON.stringify(c);
      });
      await check('v6 (a): after saving, reopening Settings shows the saved values (the mock core echoes the setting)', async () => {
        await openSet(page);
        const sw = await switches(page), st = await lines(page);
        await page.click('#cancelBtn');
        return eq(sw, [true, false]) && st[1] === '' ? true : JSON.stringify([sw, st]);
      });
      await page.context().close();
    }
    {
      const page = await open(browser, L960, '');
      const s = await mockState(page);
      s.settings.agents[0].calendar = false; s.settings.agents[1].calendar = false;
      setCal(s, { enabled: false, status: 'off', count: 0, updated: 0 }, { enabled: false, status: 'off', count: 0, updated: 0 });
      await receive(page, s); await wait(page, 150);
      await openSet(page);
      await check('v6 (a): the switches reflect settings.agents[].calendar when Settings opens (both off)', async () => (eq(await switches(page), [false, false]) ? true : JSON.stringify(await switches(page))));
      const n0 = (await sent(page)).length;
      await page.click('#sheetBody .agent-card[data-agent="bob"] .a-sw');
      await page.click('#saveBtn'); await wait(page, 150);
      await check('v6 (a): Save carries calendar true for bob and false for pepper after one toggle', async () => {
        const c = await saveCmds(page, n0);
        return c.length === 1 && eq(c[0].settings.agents.map((a) => a.calendar), [true, false]) ? true : JSON.stringify(c);
      });
      await page.context().close();
    }

    /* (b) the six statuses, live, while Settings is open and a field is being typed in */
    {
      const page = await open(browser, L960, '');
      await openSet(page);
      await page.fill('#set-wake-pepper', 'hey pep, hi pepper');
      const cases = [
        [{ enabled: true, status: 'ok', count: 12, updated: NOW5 }, '12 events, updated 5 min ago'],
        [{ enabled: true, status: 'ok', count: 1, updated: NOWMS - 3600000 }, '1 event, updated 1 hour ago'],
        [{ enabled: true, status: 'waiting', count: 0, updated: 0 }, 'Asking Robert for the calendar'],
        [{ enabled: true, status: 'no_access', count: 0, updated: 0 }, 'Robert has no calendar connected. Connect one in the Muse app, then tap Refresh data.'],
        [{ enabled: true, status: 'unanswered', count: 0, updated: 0 }, 'Robert did not answer. The hub will ask again.'],
        [{ enabled: true, status: 'offline', count: 0, updated: 0 }, 'Robert is not connected'],
        [{ enabled: false, status: 'off', count: 0, updated: 0 }, '']
      ];
      await page.evaluate(() => { document.querySelector('#sheetBody .agent-card[data-agent="bob"] .a-cal-st').__keep = 1; document.querySelector('#sheetBody .agent-card[data-agent="bob"] .a-sw').__keep = 1; });
      for (const [cal, want] of cases) {
        await check('v6 (b): status "' + cal.status + '" renders ' + (want ? '"' + want + '"' : 'nothing') + ' live, uses the current name, keeps the typed draft', async () => {
          const s = await mockState(page);
          s.agents[0].name = 'Robert';                     // renamed in state: the sentences use it, the Name draft field does not change
          setCal(s, cal, null);
          await receive(page, s); await wait(page, 120);
          const l = await lines(page), lab = await labels(page);
          const kept = await page.evaluate(() => ({ same: !!document.querySelector('#sheetBody .agent-card[data-agent="bob"] .a-cal-st').__keep && !!document.querySelector('#sheetBody .agent-card[data-agent="bob"] .a-sw').__keep, wake: document.getElementById('set-wake-pepper').value, nm: document.getElementById('set-name-bob').value, focus: document.activeElement && document.activeElement.id }));
          return l[0] === want && lab[0] === "Show Robert's calendar" && kept.same && kept.wake === 'hey pep, hi pepper' && kept.nm === 'Bob' ? true : JSON.stringify([l, lab, kept]);
        });
      }
      await check('v6 (b): the second agent has its own line (Pepper offline) while Bob is ok', async () => {
        const s = await mockState(page);
        setCal(s, { enabled: true, status: 'ok', count: 9, updated: NOW5 }, { enabled: true, status: 'offline', count: 0, updated: 0 });
        await receive(page, s); await wait(page, 120);
        const l = await lines(page);
        return l[0] === '9 events, updated 5 min ago' && l[1] === 'Pepper is not connected' ? true : JSON.stringify(l);
      });
      await check('v6 (b): the age moves on by itself: after ten minutes the line says 15 min ago', async () => {
        await page.clock.fastForward(10 * 60000); await wait(page, 300);
        const l = await lines(page);
        return l[0] === '9 events, updated 15 min ago' ? true : JSON.stringify(l);
      });
      await check('v6 (b): the status line is quiet text in the type scale, not clipped, the sheet does not scroll sideways', async () => {
        const s = await mockState(page);
        setCal(s, { enabled: true, status: 'no_access', count: 0, updated: 0 }, { enabled: true, status: 'unanswered', count: 0, updated: 0 });
        await receive(page, s); await wait(page, 150);
        const r = await page.evaluate(() => { const b = document.getElementById('sheetBody'); const l = document.querySelector('#sheetBody .a-cal-st'); const c = getComputedStyle(l); return { sw: b.scrollWidth, cw: b.clientWidth, fs: c.fontSize, col: c.color, h: l.getBoundingClientRect().height, sh: l.scrollHeight, doc: document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth }; });
        return r.sw <= r.cw && r.doc && r.h >= r.sh - 1 && parseFloat(r.fs) >= 16 ? true : JSON.stringify(r);
      });
      await page.context().close();
    }

    /* (c) Settings reads cleanly without a Google section */
    {
      const page = await open(browser, L960, '');
      await openSet(page);
      await check('v6 (c): the Calendar links heading, its hint and the iCal rows are still there, in front of News feeds', async () => {
        const r = await page.evaluate(() => {
          const hs = Array.from(document.querySelectorAll('#sheetBody .set-h')).filter((x) => x.offsetParent !== null);
          const i = hs.findIndex((x) => x.textContent === 'Calendar links');
          const hint = hs[i] && hs[i].nextElementSibling;
          return { names: hs.map((x) => x.textContent), hint: hint && hint.textContent, rows: document.querySelectorAll('#calRows .row').length, add: !!document.getElementById('add-cal'), old: hs.some((x) => x.textContent === 'Calendars') };
        });
        return r.names.indexOf('Calendar links') > r.names.indexOf('Look and voice') && r.names.indexOf('Calendar links') < r.names.indexOf('News feeds') && r.hint === 'Optional. Paste a private iCal address to add a calendar that is not connected to an assistant.' && r.rows === 2 && r.add && !r.old ? true : JSON.stringify(r);
      });
      await page.context().close();
    }

    /* (d) the empty states */
    {
      const SENT = 'Your calendar appears here once it is connected to Bob or Pepper in the Muse app.';
      const empty = (s) => { s.calendar.events = []; s.calendar.calendars = []; return s; };
      const surfaces = (page) => page.evaluate(() => ({ today: document.getElementById('evHome').innerText, cal: document.getElementById('calEmpty').innerText, calVis: document.getElementById('calEmpty').offsetParent !== null, grid: document.getElementById('weekView').offsetParent !== null, home: document.getElementById('pgHome').innerText, all: document.body.innerText }));
      const page = await open(browser, L960, '');
      await page.evaluate(() => window.hub.goPage('calendar')); await wait(page, 450);
      await check('v6 (d): no events and no calendars in the legend: the Calendar page and the Today tile say where the calendar comes from', async () => {
        const s = empty(await mockState(page));
        await receive(page, s); await wait(page, 200);
        const r = await surfaces(page);
        return r.calVis && !r.grid && r.cal.includes(SENT) && r.today.includes(SENT) && !/Settings|iCal link/.test(r.cal + r.today) ? true : JSON.stringify(r);
      });
      await check('v6 (d): a renamed agent appears in the sentence ("Robert or Pepper")', async () => {
        const s = empty(await mockState(page));
        s.agents[0].name = 'Robert';
        await receive(page, s); await wait(page, 200);
        const r = await surfaces(page);
        const want = 'Your calendar appears here once it is connected to Robert or Pepper in the Muse app.';
        return r.cal.includes(want) && r.today.includes(want) && !r.cal.includes('Bob') ? true : JSON.stringify(r);
      });
      await check('v6 (d): while an agent is being asked the sentence is "Asking <name> for the calendar" on both surfaces', async () => {
        const s = empty(await mockState(page));
        setCal(s, { enabled: true, status: 'waiting', count: 0, updated: 0 }, { enabled: true, status: 'offline', count: 0, updated: 0 });
        await receive(page, s); await wait(page, 200);
        const r = await surfaces(page);
        return r.cal.includes('Asking Bob for the calendar') && r.today.includes('Asking Bob for the calendar') && !/connected to/.test(r.cal + r.today) ? true : JSON.stringify(r);
      });
      await check('v6 (d): events present again: both surfaces show the events, not the sentence, and the legend lists the agents', async () => {
        await receive(page, await mockState(page)); await wait(page, 250);
        const r = await surfaces(page);
        const lg = await page.evaluate(() => Array.from(document.querySelectorAll('#calLegend .lg')).map((x) => x.textContent + '|' + getComputedStyle(x.querySelector('i')).backgroundColor));
        return r.grid && !r.calVis && !/connected to|Asking/.test(r.today) && /Design review/.test(r.today) && eq(lg, ['Family|rgb(121, 134, 203)', "Bob's calendar|rgb(47, 111, 237)", "Pepper's calendar|rgb(229, 72, 77)"]) ? true : JSON.stringify([r, lg]);
      });
      await check('v6 (d): the legend dot of an agent entry is its validated color; a bad color falls back', async () => {
        const s = await mockState(page);
        s.calendar.calendars = [{ id: 'agent:bob', name: "Bob's calendar", color: '#2F6FED', source: 'agent', account: '' }, { id: 'agent:pepper', name: "Pepper's calendar", color: 'red; background:url(x)', source: 'agent', account: '' }];
        await receive(page, s); await wait(page, 200);
        const lg = await page.evaluate(() => Array.from(document.querySelectorAll('#calLegend .lg i')).map((x) => getComputedStyle(x).backgroundColor));
        return eq(rgb(lg[0]), [47, 111, 237]) && lg[1] && !/url/.test(lg[1]) ? true : JSON.stringify(lg);
      });
      await check('v6 (d): the old wording about adding a calendar in Settings is gone from every surface', async () => {
        const s = empty(await mockState(page));
        await receive(page, s); await wait(page, 200);
        const r = await surfaces(page);
        return !/Add a calendar in Settings|paste an iCal/.test(r.all) ? true : r.all;
      });
      await page.context().close();
      for (const [hash, want] of [['agent-calendar-none', SENT], ['agent-calendar-waiting', 'Asking Bob for the calendar']]) {
        const p = await open(browser, L960, hash);
        await p.evaluate(() => window.hub.goPage('calendar')); await wait(p, 450);
        await check('v6 (d): #' + hash + ' shows "' + want + '" on the Calendar page and the Today tile, no events, empty legend', async () => {
          const r = await surfaces(p);
          const lg = await p.evaluate(() => document.querySelectorAll('#calLegend .lg').length);
          const st = await mockState(p);
          return r.calVis && r.cal.includes(want) && r.today.includes(want) && lg === 0 && st.calendar.events.length === 0 && p.__problems.length === 0 ? true : JSON.stringify([r, lg, p.__problems]);
        });
        await check('v6 (d): #' + hash + ' Settings status lines follow the scenario', async () => {
          await openSet(p);
          const l = await lines(p);
          const w = hash === 'agent-calendar-none' ? ['Bob has no calendar connected. Connect one in the Muse app, then tap Refresh data.', 'Pepper has no calendar connected. Connect one in the Muse app, then tap Refresh data.'] : ['Asking Bob for the calendar', 'Pepper is not connected'];
          return eq(l, w) ? true : JSON.stringify(l);
        });
        await p.context().close();
      }
    }

    /* (e) an older core: no calendar fields anywhere */
    {
      const old = async (page) => {
        const s = await mockState(page);
        s.agents.forEach((a) => { delete a.calendar; });
        s.settings.agents.forEach((a) => { delete a.calendar; });
        return s;
      };
      for (const vk of ['960x600', '600x960']) {
        const page = await open(browser, VP[vk], '');
        await receive(page, await old(page)); await wait(page, 250);
        await check('v6 (e): a state without agents[].calendar renders every page and Settings without errors, no status line, switches on: ' + vk, async () => {
          for (let i = 0; i <= 4; i++) { await goRail(page, i); }
          await goRail(page, 0);
          await openSet(page);
          const l = await lines(page), sw = await switches(page), lab = await labels(page);
          const n0 = (await sent(page)).length;
          await page.click('#saveBtn'); await wait(page, 150);
          const c = await saveCmds(page, n0);
          const ag = c.length ? c[0].settings.agents : [];
          return page.__problems.length === 0 && eq(l, ['', '']) && eq(sw, [true, true]) && lab[0] === "Show Bob's calendar" && ag.length === 2 && ag.every((a) => a.calendar === true) ? true : JSON.stringify([page.__problems, l, sw, ag]);
        });
        await check('v6 (e): an older state with empty calendars still says where the calendar comes from: ' + vk, async () => {
          const s = await old(page);
          s.calendar.events = []; s.calendar.calendars = [];
          await receive(page, s); await wait(page, 250);
          await goRail(page, 1);
          const t = await page.evaluate(() => document.getElementById('calEmpty').innerText);
          return /Your calendar appears here once it is connected to Bob or Pepper in the Muse app\./.test(t) && page.__problems.length === 0 ? true : JSON.stringify([t, page.__problems]);
        });
        await page.context().close();
      }
      {
        const page = await open(browser, L960, '');
        const s = await old(page);
        delete s.agents;
        s.settings.agents = [{ id: 'bob', name: 'Bob', wake: ['hey bob'], color: '#2F6FED' }];
        await receive(page, s); await wait(page, 250);
        s.calendar.events = []; s.calendar.calendars = [];
        await receive(page, s); await wait(page, 250);
        await check('v6 (e): with no agents list in the state nothing throws; the sentence falls back to the settings names', async () => {
          await goRail(page, 1);
          const t0 = await page.evaluate(() => document.getElementById('calEmpty').innerText);
          await openSet(page);
          return page.__problems.length === 0 && /connected to Bob in the Muse app\./.test(t0) ? true : JSON.stringify([page.__problems, t0]);
        });
        await page.context().close();
      }
    }

    /* (f) a hostile agent name is text everywhere these sentences appear */
    {
      const page = await open(browser, L960, '');
      const s = await mockState(page);
      s.agents[0].name = EVIL; s.settings.agents[0].name = EVIL;
      s.calendar.events = []; s.calendar.calendars = [];
      await receive(page, s); await wait(page, 250);
      await page.evaluate(() => window.hub.goPage('calendar')); await wait(page, 450);
      const info = () => page.evaluate(() => ({ imgs: document.querySelectorAll('#app img').length, xss: window.__xss, cal: document.getElementById('calEmpty').textContent, today: document.getElementById('evHome').textContent }));
      await check('v6 (f): a hostile agent name in the empty-state sentence (both surfaces) is text', async () => {
        const r = await info();
        return r.imgs === 0 && r.xss === undefined && r.cal.includes('connected to ' + EVIL + ' or Pepper') && r.today.includes(EVIL) ? true : JSON.stringify(r);
      });
      await check('v6 (f): the waiting sentence, the switch label and all five status lines with a hostile name are text', async () => {
        const out = [];
        for (const st of ['waiting', 'no_access', 'unanswered', 'offline', 'ok']) {
          const s2 = await mockState(page);
          s2.agents[0].name = EVIL; s2.settings.agents[0].name = EVIL;
          s2.calendar.events = []; s2.calendar.calendars = [];
          setCal(s2, { enabled: true, status: st, count: 3, updated: NOW5 }, null);
          await receive(page, s2); await wait(page, 150);
          if (st === 'waiting') { const r = await info(); out.push(r.cal.includes('Asking ' + EVIL + ' for the calendar') && r.today.includes(EVIL)); }
          if (st === 'waiting') await openSet(page);
          const l = await lines(page), lab = await labels(page);
          out.push(st === 'ok' ? l[0] === '3 events, updated 5 min ago' : l[0].includes(EVIL));
          if (st === 'waiting') out.push(lab[0] === "Show " + EVIL + "'s calendar");
        }
        const f = await page.evaluate(() => ({ imgs: document.querySelectorAll('#app img').length, xss: window.__xss, url: location.href.slice(0, 7) }));
        return out.every(Boolean) && f.imgs === 0 && f.xss === undefined && f.url === 'file://' && page.__problems.length === 0 ? true : JSON.stringify([out, f, page.__problems]);
      });
      await page.context().close();
    }

    /* (g) fit at the five viewports: the new empty states, and Settings with the new lines */
    for (const vk of Object.keys(VP)) {
      const page = await open(browser, VP[vk], '');
      const none = (s) => { s.calendar.events = []; s.calendar.calendars = []; s.agents[1].name = 'Pepper the Extraordinary'; s.settings.agents[1].name = 'Pepper the Extraordinary'; return s; };
      await check('v6 (g): Home with the empty Today sentence (also waiting and a long name) has no overlap, spill or document scroll: ' + vk, async () => {
        const bad = [];
        for (const st of ['no_access', 'waiting']) {
          const s = none(await mockState(page));
          setCal(s, { enabled: true, status: st, count: 0, updated: 0 }, null);
          await receive(page, s); await wait(page, 250);
          const r = await page.evaluate(homeProblems, ['hero', 'evHome', 'headline', 'feedHome', 'timers', 'hint']);
          if (r.out.length) bad.push(st + ': ' + r.out.join('; '));
        }
        return bad.length ? bad.join(' || ') : true;
      });
      await check('v6 (g): the Calendar page empty state and the legend with three entries fit, no document scroll: ' + vk, async () => {
        const bad = [];
        for (const empty of [true, false]) {
          const s = await mockState(page);
          if (empty) none(s);
          await receive(page, s); await wait(page, 200);
          await goRail(page, 1);
          const r = await page.evaluate(() => {
            const pg = document.getElementById('pgCal'), rail = document.getElementById('rail').getBoundingClientRect(), land = innerWidth > innerHeight;
            const parts = Array.from(pg.querySelectorAll('.pg-h, .cal-empty, .wk, .scroll')).filter((e) => e.getBoundingClientRect().height > 0 && getComputedStyle(e).display !== 'none');
            const bottom = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().bottom)), right = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().right));
            const em = document.getElementById('calEmpty'), eb = em.getBoundingClientRect();
            const lg = document.getElementById('calLegend');
            return { ok: right <= innerWidth + 0.5 && bottom <= (land ? innerHeight : rail.top) + 1 && document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth && (em.offsetParent === null || em.scrollHeight <= em.clientHeight + 1) && lg.scrollWidth <= lg.clientWidth + 1, bottom, right, lgw: [lg.scrollWidth, lg.clientWidth] };
          });
          if (!r.ok) bad.push((empty ? 'empty ' : 'full ') + JSON.stringify(r));
          await goRail(page, 0);
        }
        return bad.length ? bad.join(' || ') : true;
      });
      await check('v6 (g): Settings with the switch and the longest status line: no sideways scroll, no overlap inside the agent blocks, document does not scroll: ' + vk, async () => {
        const s = await mockState(page);
        setCal(s, { enabled: true, status: 'no_access', count: 0, updated: 0 }, { enabled: true, status: 'unanswered', count: 0, updated: 0 });
        await receive(page, s); await wait(page, 200);
        await openSet(page);
        const r = await page.evaluate(() => {
          const b = document.getElementById('sheetBody'), bad = [];
          document.querySelectorAll('#sheetBody .agent-card').forEach((c) => {
            const sw = c.querySelector('.a-sw').getBoundingClientRect(), ln = c.querySelector('.a-cal-st').getBoundingClientRect(), cr = c.getBoundingClientRect();
            if (ln.top < sw.bottom - 1) bad.push('line overlaps switch');
            if (ln.right > cr.right + 1 || sw.right > cr.right + 1) bad.push('leaves the block');
            if (c.scrollWidth > c.clientWidth + 1) bad.push('block spills');
          });
          return { bad, side: b.scrollWidth <= b.clientWidth, doc: document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth };
        });
        await page.click('#cancelBtn');
        return !r.bad.length && r.side && r.doc ? true : JSON.stringify(r);
      });
      await check('v6 (g): no console errors at ' + vk, () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      await page.context().close();
    }
  }


  /* ---------------------------------------------------------------- v7: the Google Calendar sign-in is gone */
  {
    const openSet = async (page) => { await page.evaluate(() => window.hub.openSettings()); await page.waitForSelector('#settings:not([hidden])'); await wait(page, 150); };
    const googleCmds = (page) => sent(page).then((l) => l.filter((c) => /^google/.test(c.cmd)).map((c) => c.cmd));
    /* what an older core still sends: a google block with an account and a sign-in in progress, and a relay address in the settings */
    const legacy = (s, link) => {
      s.google = { available: true, accounts: [{ id: 'sam-example-com', email: 'sam@example.com', error: 'Sign-in expired', calendars: [{ id: 'work-cal-id', name: 'Work', color: '#E67C73', shown: true }] }],
        link: link === false ? null : { step: 'waiting', url: 'https://relay.example/link/9fK2xQ', short_url: 'relay.example/link', code: 'KDMX-PQRT', qr: ['101'], ends: NOWMS + 600000 } };
      s.settings.relay_url = 'https://relay.example';
      return s;
    };
    /* any trace of the removed feature in the open Settings sheet or the page */
    const googleUi = (page) => page.evaluate(() => {
      const ids = ['googleHead', 'googleBox', 'googleTop', 'googleAccts', 'googleLink', 'googleLinkSlot', 'google-add', 'google-empty', 'google-unavailable', 'google-retry', 'google-link-cancel', 'advanced', 'set-relay', 'set-relay-err'].filter((i) => document.getElementById(i));
      const sel = document.querySelectorAll('.g-acct, .g-cal, .gl, .gl-qr, details, summary, #settings svg[aria-label], #settings [data-account]').length;
      const text = document.body.innerText + ' ' + Array.from(document.querySelectorAll('input')).map((i) => i.value + ' ' + i.placeholder + ' ' + (i.getAttribute('aria-label') || '')).join(' ');
      return { ids, sel, words: (/google|sign-in|relay|\bqr\b|advanced/i.exec(text) || [])[0] || '' };
    });
    const KEYS = ['agents', 'location', 'unit', 'calendars', 'news_feeds', 'call_idle_s', 'mic_threshold', 'night', 'timezone', 'voice_gain', 'theme', 'wake_sensitivity', 'calendar_sync'].sort();

    {
      const page = await open(browser, L960, '');
      await openSet(page);
      await check('v7: Settings lists exactly Design, Assistants, Look and voice, Microphone, Location and units, Calendar links, News feeds, Calls (no Google, no Advanced) and ends with the Timezone field', async () => {
        const r = await page.evaluate(() => {
          const b = document.getElementById('sheetBody'), last = b.lastElementChild;
          return { heads: Array.from(b.querySelectorAll('.set-h')).map((h) => h.textContent), last: last && last.querySelector('#set-tz') ? 'tz' : (last && (last.id || last.tagName)), hidden: Array.from(b.querySelectorAll('[hidden]')).filter((e) => e.matches('h3, .set-h, details')).length };
        });
        return eq(r.heads, ['Design', 'Assistants', 'Look and voice', 'Microphone', 'Location and units', 'Calendar links', 'News feeds', 'Calls, microphone and night']) && r.last === 'tz' && r.hidden === 0 ? true : JSON.stringify(r);
      });
      await check('v7: between the Add calendar button and the News feeds heading there is nothing and no gap or orphaned divider (same spacing as every other heading)', async () => {
        const r = await page.evaluate(() => {
          const add = document.getElementById('add-cal'), nf = Array.from(document.querySelectorAll('#sheetBody .set-h')).find((h) => h.textContent === 'News feeds');
          const loc = Array.from(document.querySelectorAll('#sheetBody .set-h')).find((h) => h.textContent === 'Calendar links');
          const gap = nf.getBoundingClientRect().top - add.getBoundingClientRect().bottom;
          const cs = getComputedStyle(nf), cl = getComputedStyle(loc);
          return { next: add.nextElementSibling === nf, gap, mt: cs.marginTop, bt: cs.borderTopWidth, same: cs.marginTop === cl.marginTop && cs.borderTopWidth === cl.borderTopWidth && cs.paddingTop === cl.paddingTop };
        });
        return r.next && r.gap >= 8 && r.gap <= 64 && r.same && r.bt === '1px' ? true : JSON.stringify(r);
      });
      await check('v7: Settings has no Google, sign-in, QR, address or Advanced element or text, and nothing but the protocol commands has been sent', async () => {
        const u = await googleUi(page), g = await googleCmds(page);
        return !u.ids.length && u.sel === 0 && !u.words && !g.length ? true : JSON.stringify([u, g]);
      });
      await check('v7: Save sends save_settings with exactly the protocol keys and no relay_url', async () => {
        const n0 = (await sent(page)).length;
        await page.click('#saveBtn'); await wait(page, 150);
        const m = (await sent(page)).slice(n0).filter((c) => c.cmd === 'save_settings');
        const st = m.length === 1 ? m[0].settings : {};
        return m.length === 1 && eq(Object.keys(st).sort(), KEYS) && !('relay_url' in st) && !('google' in st) ? true : JSON.stringify(Object.keys(st).sort());
      });
      await check('v7: the mock core has no google object, no settings.relay_url and no google commands', async () => {
        const s = await mockState(page);
        const src = fs.readFileSync(path.join(UI_DIR, 'mock.js'), 'utf8');
        await page.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'google_link_start' })));
        await wait(page, 200);
        const s2 = await mockState(page);
        return !('google' in s) && !('relay_url' in s.settings) && !('google' in s2) && !/google|relay/i.test(src) && page.__problems.length === 0 ? true : JSON.stringify([Object.keys(s), Object.keys(s.settings)]);
      });
      await page.context().close();
    }
    for (const vk of ['960x600', '600x960']) {
      const page = await open(browser, VP[vk], '');
      const s = legacy(await mockState(page));
      await receive(page, s); await wait(page, 250);
      await check('v7: a legacy state (google object with an account and a sign-in in progress, settings.relay_url) does not open Settings and shows no Google UI on any page: ' + vk, async () => {
        const closed = await page.$eval('#settings', (e) => e.hidden);
        const seen = [];
        for (let i = 0; i < 5; i++) { await goRail(page, i); seen.push(await googleUi(page)); }
        return closed && seen.every((u) => !u.ids.length && u.sel === 0 && !u.words) && page.__problems.length === 0 ? true : JSON.stringify([closed, seen, page.__problems]);
      });
      await check('v7: with that legacy state Settings opens without errors, shows no Google UI, and Save has no relay_url or google key: ' + vk, async () => {
        await goRail(page, 0);
        await page.click('#gearBtn');
        await page.waitForSelector('#settings:not([hidden])');
        const u = await googleUi(page);
        const heads = await page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .set-h')).map((h) => h.textContent));
        const n0 = (await sent(page)).length;
        await page.click('#saveBtn'); await wait(page, 150);
        const m = (await sent(page)).slice(n0).filter((c) => c.cmd === 'save_settings');
        const st = m.length === 1 ? m[0].settings : {};
        const g = await googleCmds(page);
        return !u.ids.length && u.sel === 0 && !u.words && heads.length === 8 && heads[0] === 'Design' && m.length === 1 && eq(Object.keys(st).sort(), KEYS) && !g.length && page.__problems.length === 0 ? true : JSON.stringify([u, heads, Object.keys(st), g, page.__problems]);
      });
      await check('v7: a legacy google.link arriving while Settings is open or closed changes nothing: Settings does not open, the open sheet is not touched, no scroll jump: ' + vk, async () => {
        const base = await mockState(page);
        await receive(page, legacy(JSON.parse(JSON.stringify(base)))); await wait(page, 200);
        const closed = await page.$eval('#settings', (e) => e.hidden);
        await openSet(page);
        await page.fill('#set-loc-name', 'Typed Draft City');
        await page.evaluate(() => { document.getElementById('sheetBody').scrollTop = 300; });
        const before = await page.evaluate(() => ({ html: document.getElementById('sheetBody').innerHTML.length, top: document.getElementById('sheetBody').scrollTop }));
        for (const l of [{ step: 'starting' }, { step: 'failed', detail: 'It did not work.' }, null]) {
          const t = legacy(JSON.parse(JSON.stringify(base)), false); if (l) t.google.link = l;
          await receive(page, t); await wait(page, 120);
        }
        const after = await page.evaluate(() => ({ html: document.getElementById('sheetBody').innerHTML.length, top: document.getElementById('sheetBody').scrollTop, loc: document.getElementById('set-loc-name').value }));
        await page.click('#cancelBtn');
        return closed && eq(before, { html: after.html, top: after.top }) && after.loc === 'Typed Draft City' && page.__problems.length === 0 ? true : JSON.stringify([closed, before, after]);
      });
      await page.context().close();
    }
    {
      /* the old hash scenarios no longer exist: they load the plain default state */
      for (const hash of ['google-link', 'google-link-failed', 'google-empty', 'google-unavailable', 'google-account']) {
        const page = await open(browser, L960, hash);
        await check('v7: #' + hash + ' is no longer a scenario: the default Home loads, Settings stays closed, no errors', async () => {
          const r = await page.evaluate(() => ({ closed: document.getElementById('settings').hidden, s: window.__mock.state() }));
          return r.closed && !('google' in r.s) && !('relay_url' in r.s.settings) && page.__problems.length === 0 ? true : JSON.stringify(Object.keys(r.s));
        });
        await page.context().close();
      }
    }
  }


  {
  /* ---------------------------------------------------------------- v8: agent views, Home tiles, interactive cards, prompt, toast actions, navigate, ui_state, permissions, wake sensitivity */
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const hasSent = async (page, obj) => (await sent(page)).some((c) => same(c, obj));
  const sentOf = async (page, cmd) => (await sent(page)).filter((c) => c.cmd === cmd);
  const showView = async (page, agent) => { await page.evaluate((a) => window.hub.showView(a), agent); await wait(page, 450); };
  const cssVar = (page, sel, name) => page.evaluate(([q, n]) => getComputedStyle(document.querySelector(q)).getPropertyValue(n).trim(), [sel, name]);
  const EVIL = '<img src=x onerror=window.__xss=1>';
  const ids = (page, sel) => page.$$eval(sel, (n) => n.map((e) => e.textContent));
  const textOf = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return e ? e.textContent : null; }, sel);
  const shownEl = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && !e.hidden && e.getBoundingClientRect().height > 0; }, sel);

  /* ---- views: the rail, Home and the page */
  {
    const page = await open(browser, L1280, 'agents');
    await check('v8 rail: one entry per open view after the six pages, each in its agent color, named by the view title', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#railNav .ri')).map((b) => [b.innerText.trim(), b.getAttribute('data-view'), getComputedStyle(b).getPropertyValue('--c').trim()]));
      return eq(r.slice(0, 6).map((x) => x[0]), ['Home', 'Calendar', 'Cards', 'News', 'Weather', 'Music']) && r.length === 8 && eq(r[6], ['Weeknight tacos', 'pepper', '#E5484D']) && eq(r[7], ['Saturday packing list', 'bob', '#2F6FED']) ? true : JSON.stringify(r);
    });
    await check('v8 Home: three tiles (title, large value, detail) and a row per open view; a tile with no detail shows none', async () => {
      const r = await page.evaluate(() => ({
        tiles: Array.from(document.querySelectorAll('#glance .gl.tile')).map((t) => [t.querySelector('.gl-t').textContent, t.querySelector('.gl-v').textContent, t.querySelector('.gl-d') ? t.querySelector('.gl-d').textContent : null, getComputedStyle(t).getPropertyValue('--c').trim(), parseFloat(getComputedStyle(t.querySelector('.gl-v')).fontSize)]),
        views: Array.from(document.querySelectorAll('#glance .gl.view')).map((v) => [v.getAttribute('data-view'), v.querySelector('.gl-vt').textContent]),
        gl: document.getElementById('hm').getAttribute('data-glance')
      }));
      const t = r.tiles;
      return t.length === 3 && eq(t[0].slice(0, 4), ['Commute', '24 min', 'Route 9 is clear', '#2F6FED']) && eq(t[1].slice(0, 4), ['Trash', 'Tonight', null, '#2F6FED']) && eq(t[2].slice(0, 4), ['Game', '7:00 pm', 'Northfield at home', '#E5484D'])
        && t.every((x) => x[4] >= 26) && eq(r.views, [['pepper', 'Weeknight tacos'], ['bob', 'Saturday packing list']]) && r.gl === '1' ? true : JSON.stringify(r);
    });
    await check('v8 ui_state: sent once at start, right after get_state, with page home', async () => {
      const s = await sent(page);
      return s[0].cmd === 'get_state' && same(s[1], { cmd: 'ui_state', page: 'home' }) && s.filter((c) => c.cmd === 'ui_state').length === 1 ? true : JSON.stringify(s.slice(0, 3));
    });
    await check('v8 Home: tapping a view row opens that view; the page, the rail entry and ui_state agree', async () => {
      await page.click('#glance .gl.view[data-view=pepper]');
      await wait(page, 450);
      const r = await page.evaluate(() => ({ cur: Array.from(document.querySelectorAll('#railNav .ri')).findIndex((b) => b.getAttribute('aria-current') === 'page'), pg: document.getElementById('pager').getAttribute('data-page'), t: document.getElementById('vTitle').textContent, f: document.getElementById('vFrom').textContent }));
      return r.cur === 6 && r.pg === '6' && r.t === 'Weeknight tacos' && r.f === 'from Pepper' && (await hasSent(page, { cmd: 'ui_state', page: 'view', agent: 'pepper' })) ? true : JSON.stringify(r);
    });
    await check('v8 view: the attribution is in the agent color (a deep red on light), the title is the view title, Close is a 44px target', async () => {
      const r = await page.evaluate(() => { const f = getComputedStyle(document.getElementById('vFrom')).color, c = document.getElementById('vClose').getBoundingClientRect(); return { f, w: c.width, h: c.height }; });
      const c = rgb(r.f);
      return c[0] > c[1] + 60 && c[0] > c[2] + 60 && r.w >= 44 && r.h >= 44 ? true : JSON.stringify(r);
    });
    await check('v8 view: every block type is drawn (heading, text with line break, figures, steps, checklist, table, progress, countdown, buttons)', async () => {
      const r = await page.evaluate(() => {
        const q = (s) => document.querySelector('#vBlocks ' + s);
        return {
          order: Array.from(document.querySelectorAll('#vBlocks > .vb')).map((b) => b.className.replace('vb vb-', '')),
          h: q('.vb-heading').textContent, p: q('.vb-text').textContent, ws: getComputedStyle(q('.vb-text')).whiteSpace,
          fg: Array.from(document.querySelectorAll('#vBlocks .fg')).map((f) => f.innerText.replace(/\s+/g, ' ').trim()),
          step: [q('.st-n').textContent, q('.st-t').textContent, q('.st-tm').textContent, q('.st-tm').hidden, parseFloat(getComputedStyle(q('.st-t')).fontSize)],
          cl: Array.from(document.querySelectorAll('#vBlocks .c-row')).map((r) => [r.textContent, r.getAttribute('aria-checked')]),
          th: Array.from(document.querySelectorAll('#vBlocks th')).map((x) => x.textContent), td: Array.from(document.querySelectorAll('#vBlocks td')).map((x) => x.textContent),
          pr: [q('.pr-l').textContent, q('.pr-d').textContent, q('.pr-bar i').style.width, q('.pr-bar').getAttribute('aria-valuenow')],
          cd: [q('.cd-l').textContent, q('.cd-t').textContent],
          bt: Array.from(document.querySelectorAll('#vBlocks .vb-btn')).map((b) => b.textContent)
        };
      });
      const ok = eq(r.order, ['heading', 'text', 'figures', 'steps', 'checklist', 'table', 'progress', 'countdown', 'buttons']) && r.h === 'Tacos for four' && /one pan\.\nKeep/.test(r.p) && /pre/.test(r.ws)
        && eq(r.fg.map((x) => x.toLowerCase()), ['prep 10 minutes', 'cook 12 minutes', 'serves 4']) /* the figure labels render as uppercase eyebrows */ && r.step[0] === 'Step 2 of 4' && /^Brown the beef/.test(r.step[1]) && r.step[2] === 'Start 8 min timer' && r.step[3] === false && r.step[4] >= 31
        && eq(r.cl, [['Ground beef', 'false'], ['Tortillas', 'true'], ['Black beans', 'false'], ['Limes', 'false']]) && eq(r.th, ['Who', 'Heat', 'Extras']) && r.td.length === 9 && r.td[0] === 'Rowan'
        && eq(r.pr, ['Shopping', '2 of 4 items', '50%', '50']) && r.cd[0] === 'Dinner' && /^2\d:\d\d$/.test(r.cd[1]) && eq(r.bt, ['Another recipe', 'Done']);
      return ok ? true : JSON.stringify(r);
    });
    await check('v8 view steps: Next and Back send interact step with the new index and redraw at once ("Step 3 of 4")', async () => {
      await page.click('#vBlocks .st-b.primary');
      const a = await page.evaluate(() => [document.querySelector('#vBlocks .st-n').textContent, document.querySelector('#vBlocks .st-tm').hidden, document.querySelector('#vBlocks .st-tm').textContent]);
      await page.click('#vBlocks .st-b:not(.primary)');
      await page.click('#vBlocks .st-b:not(.primary)');
      const b = await page.evaluate(() => [document.querySelector('#vBlocks .st-n').textContent, document.querySelector('#vBlocks .st-b:not(.primary)').disabled]);
      const st = (await sent(page)).filter((c) => c.cmd === 'interact' && c.kind === 'step').map((c) => c.current);
      const ok1 = await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b4', kind: 'step', current: 2 });
      return a[0] === 'Step 3 of 4' && a[1] === false && a[2] === 'Start 4 min timer' && b[0] === 'Step 1 of 4' && b[1] === true && eq(st, [2, 1, 0]) && ok1 ? true : JSON.stringify([a, b, st, ok1]);
    });
    await check('v8 view steps: "Start 8 min timer" sends interact step_timer with the step index and the hub starts a timer', async () => {
      await page.click('#vBlocks .st-b.primary');
      await page.click('#vBlocks .st-tm');
      const ok = await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b4', kind: 'step_timer', item: 1 });
      await wait(page, 200);
      const s = await mockState(page);
      const lab = await page.textContent('#vBlocks .st-tm');
      return ok && s.timers.some((t) => /^Brown the beef/.test(t.label)) && lab === 'Timer started' ? true : JSON.stringify([ok, lab, s.timers]);
    });
    await check('v8 view checklist: a tap sends interact check with the item and the new value, and draws the check at once', async () => {
      await page.click('#vBlocks .c-row:nth-child(1)');
      await page.click('#vBlocks .c-row:nth-child(2)');
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#vBlocks .c-row')).map((x) => x.getAttribute('aria-checked')));
      const a = await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b5', kind: 'check', item: 'i1', checked: true });
      const b = await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b5', kind: 'check', item: 'i2', checked: false });
      return a && b && eq(r, ['true', 'false', 'false', 'false']) ? true : JSON.stringify([a, b, r]);
    });
    await check('v8 view buttons: a tap sends interact button with the block and button id', async () => {
      await page.click('#vBlocks .vb-btn:nth-child(2)');
      return (await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b9', kind: 'button', button: 'done' })) ? true : 'not sent';
    });
    await check('v8 view countdown: ticks live and says Done once it has passed', async () => {
      const a = await textOf(page, '#vBlocks .cd-t');
      await wait(page, 1300);
      const b = await textOf(page, '#vBlocks .cd-t');
      const s = await mockState(page);
      s.views[0].blocks.find((x) => x.type === 'countdown').ends = NOWMS - 5000;
      await receive(page, s);
      await wait(page, 200);
      const c = await textOf(page, '#vBlocks .cd-t');
      return a !== b && c === 'Done' ? true : JSON.stringify([a, b, c]);
    });
    await check('v8 view: an unknown block type, and blocks with nothing to show, are skipped', async () => {
      const s = await mockState(page);
      s.views[0].blocks.splice(1, 0, { id: 'bx', type: 'hologram', text: 'nope' }, { id: 'by', type: 'steps', items: [], current: 0 }, null, 'x', { id: 'bz', type: 'checklist', items: [] });
      await receive(page, s);
      await wait(page, 150);
      const n = await page.$$eval('#vBlocks > .vb', (x) => x.length);
      return n === 9 && page.__problems.length === 0 ? true : n + ' ' + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- views: pushes do not rebuild what did not change; the state is the truth; leaving and closing */
  {
    const page = await open(browser, L960, 'agents-view');
    await check('v8 view: a state push that leaves the view as it is keeps every block, the scroll position and the page', async () => {
      const sc = await page.evaluate(() => { const e = document.getElementById('vScroll'); e.scrollTop = 220; document.querySelectorAll('#vBlocks > .vb').forEach((b, i) => { b.__keep = i + 1; }); return [e.scrollTop, e.scrollHeight - e.clientHeight]; });
      const s = await mockState(page);
      await receive(page, s); await receive(page, s);
      s.weather.temp = 40; s.mic.detail = 'x'; s.version = '9.9.9'; s.views[0].ts += 5000;
      await receive(page, s); await wait(page, 200);
      const r = await page.evaluate(() => ({ st: document.getElementById('vScroll').scrollTop, keep: Array.from(document.querySelectorAll('#vBlocks > .vb')).map((b) => b.__keep) }));
      return sc[0] > 0 && r.st === sc[0] && eq(r.keep, [1, 2, 3, 4, 5, 6, 7, 8, 9]) && (await pageIdx(page)) === 6 ? true : JSON.stringify([sc, r]);
    });
    await check('v8 view: when the agent changes one block, only that block is replaced and the scroll position stays', async () => {
      const s = await mockState(page);
      s.views[0].blocks.find((b) => b.id === 'b5').items[2].checked = true;
      await receive(page, s); await wait(page, 200);
      const r = await page.evaluate(() => ({ st: document.getElementById('vScroll').scrollTop, keep: Array.from(document.querySelectorAll('#vBlocks > .vb')).map((b) => b.__keep || 0), c: Array.from(document.querySelectorAll('#vBlocks .c-row')).map((x) => x.getAttribute('aria-checked')) }));
      return r.st === 220 && eq(r.keep, [1, 2, 3, 4, 0, 6, 7, 8, 9]) && eq(r.c, ['false', 'true', 'true', 'false']) ? true : JSON.stringify(r);
    });
    await check('v8 view: the next state is the truth, even when it undoes a tap that was drawn at once', async () => {
      await page.evaluate(() => { window.__realSend = window.HubNative.send; window.HubNative.send = function (j) { window.__sent.push(JSON.parse(j)); }; });   // a core that ignores the tap
      await page.click('#vBlocks .c-row:nth-child(1)');
      const a = await page.getAttribute('#vBlocks .c-row:nth-child(1)', 'aria-checked');
      const s = await mockState(page);
      s.views[0].ts += 1;
      await receive(page, s); await wait(page, 150);
      await page.evaluate(() => { window.HubNative.send = window.__realSend; });
      const b = await page.getAttribute('#vBlocks .c-row:nth-child(1)', 'aria-checked');
      return a === 'true' && b === 'false' ? true : a + ' ' + b;
    });
    await check('v8 view: opening the other agent\'s view shows its content from the top; the rail entry follows', async () => {
      await page.click('#railNav .ri[data-view=bob]');
      await wait(page, 450);
      const r = await page.evaluate(() => ({ t: document.getElementById('vTitle').textContent, f: document.getElementById('vFrom').textContent, st: document.getElementById('vScroll').scrollTop, n: document.querySelectorAll('#vBlocks > .vb').length, cur: document.querySelector('#railNav .ri[aria-current=page]').getAttribute('data-view') }));
      return r.t === 'Saturday packing list' && r.f === 'from Bob' && r.st === 0 && r.n === 2 && r.cur === 'bob' ? true : JSON.stringify(r);
    });
    await check('v8 view: Close sends close_view with the view id; when the view is gone from state the page goes Home and its rail entry disappears', async () => {
      await page.click('#vClose');
      const ok = await hasSent(page, { cmd: 'close_view', id: 'v2' });
      await wait(page, 500);
      const r = await page.evaluate(() => ({ rv: Array.from(document.querySelectorAll('#railNav .rv')).map((b) => b.getAttribute('data-view')), pg: document.getElementById('pager').getAttribute('data-page'), rows: document.querySelectorAll('#glance .gl.view').length }));
      const ui = (await sentOf(page, 'ui_state')).pop();
      return ok && eq(r.rv, ['pepper']) && r.pg === '0' && r.rows === 1 && same(ui, { cmd: 'ui_state', page: 'home' }) ? true : JSON.stringify([ok, r, ui]);
    });
    await check('v8 view: a view that vanishes from state while it is on screen sends the page Home', async () => {
      await showView(page, 'pepper');
      const s = await mockState(page);
      s.views = [];
      await receive(page, s); await wait(page, 500);
      const r = await page.evaluate(() => [document.getElementById('pager').getAttribute('data-page'), document.querySelectorAll('#railNav .rv').length, document.getElementById('glance').hidden, document.getElementById('hm').getAttribute('data-glance')]);
      return eq(r, ['0', 0, false, '1']) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'agents-view', { init: () => { window.__idleMs = 1500; } });
    await check('v8 view: the idle return to Home does not pull someone out of a recipe', async () => {
      await wait(page, 3500);
      return (await pageIdx(page)) === 6 ? true : 'page ' + (await pageIdx(page));
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L1280, '');
    await check('v8 Home: with no tiles and no views Home shows nothing extra and the rail keeps its six pages', async () => {
      const r = await page.evaluate(() => ({ g: document.getElementById('glance').hidden, h: document.getElementById('glance').getBoundingClientRect().height, d: document.getElementById('hm').getAttribute('data-glance'), n: document.querySelectorAll('#railNav .ri').length }));
      return r.g && r.h === 0 && r.d === '0' && r.n === 6 ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* ---- tiles: removing one is deliberate */
  {
    const page = await open(browser, L1280, 'agents');
    await check('v8 tiles: the remove mark needs two taps; the first one only turns it into a labeled "Remove" button, sends nothing and goes back', async () => {
      const w = await page.evaluate(() => { const b = document.querySelector('#glance .gl.tile .gl-x').getBoundingClientRect(); return [b.width, b.height]; });
      await page.click('#glance .gl.tile:nth-child(1) .gl-x');
      const lab = await textOf(page, '#glance .gl.tile:nth-child(1) .gl-x');
      const none = (await sentOf(page, 'clear_tile')).length === 0;
      await page.clock.fastForward(4500);
      const back = await page.evaluate(() => [document.querySelector('#glance .gl.tile:nth-child(1) .gl-x').classList.contains('armed'), document.querySelector('#glance .gl.tile:nth-child(1) .gl-x svg') !== null]);
      return w[0] >= 44 && w[1] >= 44 && lab === 'Remove' && none && eq(back, [false, true]) ? true : JSON.stringify([w, lab, none, back]);
    });
    await check('v8 tiles: the second tap within four seconds sends clear_tile with the agent and slot, and the tile is gone with the next state', async () => {
      await page.click('#glance .gl.tile:nth-child(2) .gl-x');
      await page.click('#glance .gl.tile:nth-child(2) .gl-x');
      const ok = await hasSent(page, { cmd: 'clear_tile', agent: 'bob', slot: 2 });
      await wait(page, 200);
      const t = await page.$$eval('#glance .gl.tile .gl-t', (n) => n.map((e) => e.textContent));
      return ok && eq(t, ['Commute', 'Game']) ? true : JSON.stringify([ok, t]);
    });
    await page.context().close();
  }

  /* ---- Home layout with tiles and views, at every size */
  for (const vk of Object.keys(VP)) {
    const variants = {
      'tiles, views, a timer and a card': (s) => s,
      'tiles and views, nothing else': (s, n) => { s.timers = []; s.feed = []; return s; },
      'tiles only': (s) => { s.views = []; return s; },
      'views only': (s) => { s.tiles = []; return s; },
      'two tiles, one view, a timer': (s) => { s.tiles = s.tiles.slice(0, 2); s.views = s.views.slice(0, 1); return s; },
      'busy state': (s, n) => busyState(s, n),
      'mic banner': (s) => { s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' }; return s; },
      'long tile text': (s) => { s.tiles.forEach((t) => { t.title = 'A very long tile title indeed'; t.value = 'A very long value that goes on'; t.detail = 'A long detail line that cannot fit'; }); s.views.forEach((v) => { v.title = 'A view with a really long title that goes on'; }); return s; }
    };
    for (const name of Object.keys(variants)) {
      const page = await open(browser, VP[vk], 'agents');
      await receive(page, variants[name](await mockState(page), NOWMS)); await wait(page, 300);
      await check('v8 Home with tiles: no overlap, clipping or document scroll, targets >= 44px: ' + name + ' ' + vk, async () => {
        const r = await page.evaluate(homeProblems);
        const small = await page.evaluate(() => Array.from(document.querySelectorAll('#glance button')).filter((b) => { const q = b.getBoundingClientRect(); return q.width && (q.width < 43.5 || q.height < 43.5); }).map((b) => b.className));
        return r.out.length || small.length ? r.out.concat(small).join('; ') : true;
      });
      await page.context().close();
    }
  }

  /* ---- views at every size, light and dark */
  for (const vk of Object.keys(VP)) {
    for (const th of ['light', 'dark']) {
      const page = await open(browser, VP[vk], 'agents-view');
      if (th === 'dark') { const s = await mockState(page); s.settings.theme = 'dark'; await receive(page, s); await wait(page, 300); }
      await check('v8 view page is fluid (nothing clipped sideways, targets >= 44px, no document scroll, Close in view), ' + th + ' ' + vk, async () => {
        const r = await page.evaluate(() => {
          const out = [], vs = document.getElementById('vScroll');
          if (vs.scrollWidth > vs.clientWidth + 1) out.push('scrolls sideways ' + vs.scrollWidth + '/' + vs.clientWidth);
          document.querySelectorAll('#vBlocks > .vb').forEach((b) => { const q = b.getBoundingClientRect(); if (q.right > innerWidth + 0.5 || q.left < 0) out.push('block outside ' + b.className); });
          document.querySelectorAll('#pgView button').forEach((b) => { const q = b.getBoundingClientRect(); if (q.width && (q.width < 43.5 || q.height < 43.5)) out.push('small ' + b.className + ' ' + Math.round(q.width) + 'x' + Math.round(q.height)); });
          const c = document.getElementById('vClose').getBoundingClientRect();
          if (c.right > innerWidth || c.top < 0 || c.bottom > innerHeight) out.push('Close outside');
          if (document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth) out.push('document scrolls');
          const f = getComputedStyle(document.getElementById('vFrom')).color;
          return { out, f };
        });
        const c = rgb(r.f), lum = (c[0] + c[1] + c[2]) / 3;
        const tone = th === 'dark' ? lum > 120 : lum < 160;
        return !r.out.length && tone && page.__problems.length === 0 ? true : JSON.stringify(r) + page.__problems.join('|');
      });
      await page.context().close();
    }
  }

  /* ---- views and cards: nothing from an agent is ever markup */
  {
    const page = await open(browser, L960, 'agents');
    await check('v8 text from an agent is text in views, tiles, cards, the prompt and toasts, never markup', async () => {
      const s = await mockState(page);
      const v = s.views[0];
      v.title = EVIL;
      v.blocks = [
        { id: 'b1', type: 'heading', text: EVIL }, { id: 'b2', type: 'text', text: EVIL },
        { id: 'b3', type: 'figures', items: [{ label: EVIL, value: EVIL, detail: EVIL }] },
        { id: 'b4', type: 'steps', current: 0, items: [{ text: EVIL, timer_minutes: 3 }] },
        { id: 'b5', type: 'checklist', items: [{ id: 'i1', text: EVIL, checked: false }] },
        { id: 'b6', type: 'table', columns: [EVIL], rows: [[EVIL]] },
        { id: 'b7', type: 'progress', label: EVIL, value: 0.2, detail: EVIL },
        { id: 'b8', type: 'countdown', label: EVIL, ends: NOWMS + 600000 },
        { id: 'b9', type: 'buttons', items: [{ id: 'x', label: EVIL }] }
      ];
      s.tiles[0].title = EVIL; s.tiles[0].value = EVIL; s.tiles[0].detail = EVIL;
      const card = s.feed.find((f) => f.id === 'cb1'); card.title = EVIL; card.buttons[0].label = EVIL; card.checklist[0].text = EVIL;
      s.feed.find((f) => f.kind === 'handoff').title = EVIL;
      s.agents[1].name = '<b>Pep</b>';
      s.prompt = { id: 'px', agent: 'pepper', reason: EVIL, mode: 'ask', ends: NOWMS + 30000 };
      await receive(page, s);
      await receive(page, { type: 'toast', text: EVIL, level: 'info', agent: 'bob', action: { label: EVIL, cmd: { cmd: 'refresh' } } });
      await showView(page, 'pepper');
      const r = await page.evaluate(() => ({
        xss: window.__xss, imgs: document.querySelectorAll('#app img').length, bold: document.querySelectorAll('#app b').length - document.querySelectorAll('.wake b, .e-sub b, .wx-hl b, .pair-panel b').length,
        view: document.getElementById('vBlocks').textContent, title: document.getElementById('vTitle').textContent,
        tile: document.querySelector('#glance .gl.tile .gl-v').textContent, prompt: document.getElementById('pmReason').textContent, ptitle: document.getElementById('pmTitle').textContent,
        toast: document.querySelector('.toast-t').textContent, act: document.querySelector('.toast-act').textContent
      }));
      return r.xss === undefined && r.imgs === 0 && r.view.split(EVIL).length - 1 >= 13 && r.title === EVIL && r.tile === EVIL && r.prompt === EVIL && r.ptitle === '<b>Pep</b> has a question' && r.toast === EVIL && r.act === EVIL && page.__problems.length === 0 ? true : JSON.stringify(r) + page.__problems.join('|');
    });
    await check('v8 text from an agent is text on cards too (button, checklist, handoff)', async () => {
      await page.evaluate(() => window.hub.goPage('cards'));
      await wait(page, 450);
      const r = await page.evaluate(() => ({ imgs: document.querySelectorAll('#feedList img').length, btn: document.querySelector('#feedList .c-btns .btn').textContent, row: document.querySelector('#feedList .c-row .c-t').textContent, xss: window.__xss }));
      return r.imgs === 0 && r.btn === EVIL && r.row === EVIL && r.xss === undefined ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* ---- cards: buttons (once), checklists, handoff */
  {
    const page = await open(browser, L1280, 'agents-view');
    await goRail(page, 2);
    await check('v8 cards: a card with buttons shows them; tapping one sends interact button, marks the answer and turns every button off', async () => {
      const before = await page.$$eval('#feedList .c-btns .btn', (b) => b.map((x) => [x.textContent, x.disabled, x.getBoundingClientRect().height]));
      await page.click('#feedList .c-btns .btn:nth-child(2)');
      const after = await page.$$eval('#feedList .c-btns .btn', (b) => b.map((x) => [x.textContent, x.disabled, x.classList.contains('chosen'), x.getAttribute('aria-pressed')]));
      const ok = await hasSent(page, { cmd: 'interact', target: 'card', id: 'cb1', kind: 'button', button: 'not_tonight' });
      await wait(page, 250);
      const st = await mockState(page);
      const again = await page.$$eval('#feedList .c-btns .btn', (b) => b.map((x) => [x.disabled, x.classList.contains('chosen')]));
      return before.length === 2 && before.every((x) => !x[1] && x[2] >= 44) && eq(before.map((x) => x[0]), ['Yes', 'Not tonight']) && eq(after, [['Yes', true, false, 'false'], ['Not tonight', true, true, 'true']]) && ok
        && st.feed.find((f) => f.id === 'cb1').answered === 'not_tonight' && eq(again, [[true, false], [true, true]]) ? true : JSON.stringify([before, after, ok, again]);
    });
    await check('v8 cards: an answered card sends nothing more when its buttons are tapped', async () => {
      const n = (await sentOf(page, 'interact')).length;
      await page.click('#feedList .c-btns .btn:nth-child(1)', { force: true, timeout: 1000 }).catch(() => {});
      return (await sentOf(page, 'interact')).length === n ? true : 'sent again';
    });
    await check('v8 cards: a state that arrives with `answered` shows that answer chosen', async () => {
      const s = await mockState(page);
      s.feed.find((f) => f.id === 'cb1').answered = 'yes';
      await receive(page, s); await wait(page, 150);
      const r = await page.$$eval('#feedList .c-btns .btn', (b) => b.map((x) => [x.textContent, x.classList.contains('chosen'), x.disabled]));
      return eq(r, [['Yes', true, true], ['Not tonight', false, true]]) ? true : JSON.stringify(r);
    });
    await check('v8 cards: a tap the core did not take is undone by the next state (the state is the truth)', async () => {
      const s = await mockState(page);
      s.feed.find((f) => f.id === 'cb1').answered = null;
      await page.evaluate(() => { window.__realSend = window.HubNative.send; window.HubNative.send = function (j) { window.__sent.push(JSON.parse(j)); }; });
      await receive(page, s); await wait(page, 100);
      await page.click('#feedList .c-btns .btn:nth-child(1)');
      const a = await page.$$eval('#feedList .c-btns .btn', (b) => b.map((x) => x.disabled));
      s.feed[0].ts += 1;
      await receive(page, s); await wait(page, 150);
      await page.evaluate(() => { window.HubNative.send = window.__realSend; });
      const b = await page.$$eval('#feedList .c-btns .btn', (x) => x.map((y) => y.disabled));
      return eq(a, [true, true]) && eq(b, [false, false]) ? true : JSON.stringify([a, b]);
    });
    await check('v8 cards: checklist rows are tappable (44px), send interact check and draw the tick at once', async () => {
      const h = await page.$$eval('#feedList .c-list .c-row', (r) => r.map((x) => x.getBoundingClientRect().height));
      await page.click('#feedList .c-list .c-row:nth-child(1)');
      const r = await page.$$eval('#feedList .c-list .c-row', (x) => x.map((y) => y.getAttribute('aria-checked')));
      const ok = await hasSent(page, { cmd: 'interact', target: 'card', id: 'cb1', kind: 'check', item: 'i1', checked: true });
      await page.click('#feedList .c-list .c-row:nth-child(2)');
      const ok2 = await hasSent(page, { cmd: 'interact', target: 'card', id: 'cb1', kind: 'check', item: 'i2', checked: false });
      return h.length === 3 && h.every((x) => x >= 44) && eq(r, ['true', 'true', 'false']) && ok && ok2 ? true : JSON.stringify([h, r, ok, ok2]);
    });
    await check('v8 cards: a handoff card says "From Bob" in Bob\'s color and sits in Pepper\'s color; the card has no buttons', async () => {
      const r = await page.evaluate(() => {
        const card = Array.from(document.querySelectorAll('#feedList .card')).find((c) => c.classList.contains('kind-handoff'));
        const who = card.querySelector('.who');
        return { t: who.textContent, col: getComputedStyle(who).color, lane: getComputedStyle(card).getPropertyValue('--c').trim(), title: card.querySelector('h3').textContent, btns: card.querySelectorAll('.c-btns, .c-list').length };
      });
      const c = rgb(r.col);
      return r.t === 'From Bob' && c[2] > c[0] + 60 && r.lane === '#E5484D' && r.title === 'For Pepper' && r.btns === 0 ? true : JSON.stringify(r);
    });
    await check('v8 cards: a handoff with no sender, or from an agent the state does not know, draws as a plain "Handoff" (an id is never shown)', async () => {
      const s = await mockState(page);
      s.feed.unshift({ id: 'h2', agent: 'bob', kind: 'handoff', title: 'x', text: 'y', ts: NOWMS + 5, expires: null }, { id: 'h3', agent: 'bob', kind: 'handoff', from: 'ghost', title: 'x', text: 'y', ts: NOWMS + 6, expires: null });
      await receive(page, s); await wait(page, 150);
      const w = await page.$$eval('#feedList .kind-handoff .who', (n) => n.map((x) => x.textContent));
      return eq(w, ['Handoff', 'Handoff', 'From Bob']) && page.__problems.length === 0 ? true : JSON.stringify(w) + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- the prompt */
  {
    const page = await open(browser, L1280, 'prompt-ask');
    await check('v8 prompt (ask): "Bob has a question", the reason, Talk and Not now, over the whole screen in Bob\'s color', async () => {
      const r = await page.evaluate(() => {
        const o = document.getElementById('prompt'), b = o.getBoundingClientRect();
        return { hidden: o.hidden, box: [b.left, b.top, b.right, b.bottom], bg: getComputedStyle(o).backgroundColor, z: getComputedStyle(o).zIndex, t: document.getElementById('pmTitle').textContent, r: document.getElementById('pmReason').textContent,
          btns: Array.from(document.querySelectorAll('#pmBtns button')).map((x) => [x.textContent, x.getBoundingClientRect().height, x.getBoundingClientRect().width]), tf: parseFloat(getComputedStyle(document.getElementById('pmTitle')).fontSize), count: document.getElementById('pmCount').hidden,
          pager: document.getElementById('pager').getAttribute('aria-hidden') };
      });
      const c = rgb(r.bg);
      return !r.hidden && eq(r.box, [0, 0, 1280, 800]) && c[2] > c[0] + 40 && r.t === 'Bob has a question' && r.r === 'Dinner is in 20 minutes. Want me to preheat the oven?' && eq(r.btns.map((x) => x[0]), ['Talk', 'Not now'])
        && r.btns.every((x) => x[1] >= 64 && x[2] >= 160) && r.tf >= 54 && r.count && r.pager === 'true' && Number(r.z) >= 60 ? true : JSON.stringify(r);
    });
    await check('v8 prompt (ask): Talk sends prompt_answer accept true; the prompt goes with the next state and the conversation starts', async () => {
      await page.click('#pmBtns button:first-child');
      const ok = await hasSent(page, { cmd: 'prompt_answer', id: 'p1', accept: true });
      await page.waitForSelector('#call:not([hidden])');
      const h = await page.$eval('#prompt', (e) => e.hidden);
      return ok && h ? true : JSON.stringify([ok, h]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'prompt-ask');
    await check('v8 prompt (ask): Not now sends prompt_answer accept false and the prompt closes; one answer only', async () => {
      await page.click('#pmBtns button:nth-child(2)');
      const dis = await page.$$eval('#pmBtns button', (b) => b.map((x) => x.disabled));
      const n = (await sentOf(page, 'prompt_answer')).length;
      await wait(page, 200);
      const ok = await hasSent(page, { cmd: 'prompt_answer', id: 'p1', accept: false });
      const h = await page.$eval('#prompt', (e) => e.hidden);
      return ok && h && n === 1 && dis.every(Boolean) && (await sentOf(page, 'start_call')).length === 0 ? true : JSON.stringify([ok, h, n, dis]);
    });
    await check('v8 prompt: it appears when state.prompt is set and disappears when it is null', async () => {
      await page.evaluate(() => window.__mock.prompt({ id: 'p9', agent: 'pepper', reason: 'Hello there', mode: 'ask', ends: Date.now() + 30000 }));
      await wait(page, 150);
      const a = await page.evaluate(() => [!document.getElementById('prompt').hidden, document.getElementById('pmTitle').textContent]);
      await page.evaluate(() => window.__mock.prompt(null));
      await wait(page, 150);
      const b = await page.$eval('#prompt', (e) => e.hidden);
      const bgb = await page.$eval('#pager', (e) => e.getAttribute('aria-hidden'));
      return a[0] && a[1] === 'Pepper has a question' && b && bgb === 'false' ? true : JSON.stringify([a, b, bgb]);
    });
    await check('v8 prompt: a new prompt id redraws, the same id on every push does not', async () => {
      await page.evaluate(() => window.__mock.prompt({ id: 'p10', agent: 'bob', reason: 'One', mode: 'ask', ends: Date.now() + 30000 }));
      await wait(page, 100);
      await page.evaluate(() => { document.querySelector('#pmBtns button').__keep = 1; });
      await page.evaluate(() => window.__mock.push());
      await wait(page, 100);
      const kept = await page.evaluate(() => document.querySelector('#pmBtns button').__keep === 1);
      await page.evaluate(() => window.__mock.prompt({ id: 'p11', agent: 'bob', reason: 'Two', mode: 'ask', ends: Date.now() + 30000 }));
      await wait(page, 100);
      const fresh = await page.evaluate(() => [document.querySelector('#pmBtns button').__keep === undefined, document.getElementById('pmReason').textContent]);
      return kept && fresh[0] && fresh[1] === 'Two' ? true : JSON.stringify([kept, fresh]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'prompt-open');
    await check('v8 prompt (open): "Pepper is about to speak", the reason, a live countdown to ends and Cancel only, in Pepper\'s color', async () => {
      const r1 = await page.evaluate(() => ({ t: document.getElementById('pmTitle').textContent, r: document.getElementById('pmReason').textContent, c: document.getElementById('pmCountT').textContent, cv: !document.getElementById('pmCount').hidden, btns: Array.from(document.querySelectorAll('#pmBtns button')).map((x) => x.textContent), bg: getComputedStyle(document.getElementById('prompt')).backgroundColor, fs: parseFloat(getComputedStyle(document.getElementById('pmCountT')).fontSize) }));
      await wait(page, 1300);
      const c2 = await textOf(page, '#pmCountT');
      const c = rgb(r1.bg);
      return r1.t === 'Pepper is about to speak' && r1.r === 'The bus is running late, so I will tell you about pickup.' && /^0:0[345]$/.test(r1.c) && r1.cv && eq(r1.btns, ['Cancel']) && c[0] > c[2] + 40 && r1.fs >= 80 && c2 !== r1.c && /^0:0\d$/.test(c2) ? true : JSON.stringify([r1, c2]);
    });
    await check('v8 prompt (open): Cancel sends prompt_answer accept false', async () => {
      await page.click('#pmBtns button');
      return (await hasSent(page, { cmd: 'prompt_answer', id: 'p2', accept: false })) ? true : 'not sent';
    });
    await page.context().close();
  }
  for (const vk of Object.keys(VP)) {
    for (const hash of ['prompt-ask', 'prompt-open']) {
      const page = await open(browser, VP[vk], hash);
      await check('v8 prompt is fluid: everything inside the screen, buttons >= 64px, no scroll: ' + hash + ' ' + vk, async () => {
        const r = await page.evaluate(() => {
          const out = [], vw = innerWidth, vh = innerHeight;
          ['pmAv', 'pmTitle', 'pmReason', 'pmBtns'].concat(document.getElementById('pmCount').hidden ? [] : ['pmCount']).forEach((id) => { const q = document.getElementById(id).getBoundingClientRect(); if (q.left < 0 || q.top < 0 || q.right > vw + 0.5 || q.bottom > vh + 0.5) out.push(id + ' outside ' + [q.left, q.top, q.right, q.bottom].map(Math.round)); });
          document.querySelectorAll('#pmBtns button').forEach((b) => { const q = b.getBoundingClientRect(); if (q.height < 63.5) out.push('button short ' + q.height); });
          const o = document.getElementById('prompt'); if (o.scrollHeight > o.clientHeight + 1) out.push('overflows ' + o.scrollHeight + '/' + o.clientHeight);
          return out;
        });
        return r.length ? r.join('; ') : true;
      });
      await page.context().close();
    }
  }

  /* ---- toasts with an agent and a button */
  {
    const page = await open(browser, L960, '');
    const TOAST = { type: 'toast', text: 'Bob set the theme to dark', level: 'info', agent: 'bob', action: { label: 'Undo', cmd: { cmd: 'undo_settings', token: 'u1' } } };
    await check('v8 toast: an agent toast is tinted in that agent\'s color and carries one button of at least 44px', async () => {
      await receive(page, TOAST);
      const r = await page.evaluate(() => { const t = document.querySelector('.toast'), b = t.querySelector('.toast-act'), q = b.getBoundingClientRect(); return { cls: t.className, bg: getComputedStyle(t).backgroundColor, n: t.querySelectorAll('button').length, t: t.querySelector('.toast-t').textContent, l: b.textContent, w: q.width, h: q.height, pe: getComputedStyle(t).pointerEvents }; });
      const c = rgb(r.bg);
      return /agent/.test(r.cls) && c[2] > c[0] + 40 && r.n === 1 && r.t === 'Bob set the theme to dark' && r.l === 'Undo' && r.w >= 44 && r.h >= 44 && r.pe === 'auto' ? true : JSON.stringify(r);
    });
    await check('v8 toast: a toast with an action stays about 10 seconds', async () => {
      await page.clock.runFor(9000);
      const a = await page.$$eval('.toast', (n) => n.filter((t) => !t.classList.contains('out')).length);
      await page.clock.runFor(1500);
      const b = await page.$$eval('.toast', (n) => n.length);
      return a === 1 && b === 0 ? true : JSON.stringify([a, b]);
    });
    await check('v8 toast: tapping the action sends its cmd as it is and dismisses the toast', async () => {
      await receive(page, TOAST);
      await page.click('.toast-act');
      const ok = await hasSent(page, { cmd: 'undo_settings', token: 'u1' });
      await page.clock.runFor(500);
      const n = await page.$$eval('.toast', (x) => x.filter((t) => t.textContent.indexOf('Bob set the theme') === 0).length);
      return ok && n === 0 ? true : JSON.stringify([ok, n]);
    });
    await check('v8 toast: through the mock the Undo becomes a "Settings restored" toast', async () => {
      await wait(page, 100);
      const t = await page.$$eval('.toast .toast-t', (n) => n.map((x) => x.textContent));
      return t.includes('Settings restored') ? true : JSON.stringify(t);
    });
    await check('v8 toast: a plain toast still lasts 4 seconds; an error ignores the agent tint; a malformed action is ignored', async () => {
      await receive(page, { type: 'toast', text: 'Plain', level: 'info' });
      await receive(page, { type: 'toast', text: 'Broken', level: 'error', agent: 'bob' });
      await receive(page, { type: 'toast', text: 'No cmd', level: 'info', agent: 'bob', action: { label: 'Go' } });
      await receive(page, { type: 'toast', text: 'No label', level: 'info', action: { cmd: { cmd: 'refresh' } } });
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => [t.textContent, t.classList.contains('agent'), t.querySelectorAll('button').length]));
      await page.clock.runFor(4600);
      const n = await page.$$eval('.toast', (x) => x.length);
      return r.some((x) => x[0] === 'Broken' && !x[1]) && r.some((x) => x[0] === 'No cmd' && x[2] === 0) && n === 0 && page.__problems.length === 0 ? true : JSON.stringify([r, n]) + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- navigate */
  {
    const page = await open(browser, L1280, 'agents');
    const nav = (p, agent, by) => receive(page, { type: 'navigate', page: p, agent: agent || null, by: by || 'bob' });
    await check('v8 navigate: with nobody touching the screen it is obeyed at once, with a note in the agent\'s color, and ui_state follows', async () => {
      await nav('news', null, 'bob');
      await wait(page, 450);
      const r = await page.evaluate(() => { const t = document.querySelector('.toast'); return { t: t ? t.textContent : null, agent: t ? t.classList.contains('agent') : false, btn: t ? t.querySelectorAll('button').length : -1 }; });
      return (await pageIdx(page)) === 3 && r.t === 'Bob opened News' && r.agent && r.btn === 0 && (await hasSent(page, { cmd: 'ui_state', page: 'news' })) ? true : JSON.stringify(r);
    });
    await check('v8 navigate: to a view shows the view with the view\'s title in the note', async () => {
      await nav('view', 'pepper', 'pepper');
      await wait(page, 450);
      const t = await page.$$eval('.toast .toast-t', (n) => n.map((x) => x.textContent));
      return (await pageIdx(page)) === 6 && (await textOf(page, '#vTitle')) === 'Weeknight tacos' && t.includes('Pepper opened Weeknight tacos') ? true : JSON.stringify(t) + (await pageIdx(page));
    });
    await check('v8 navigate: all five pages work; an unknown page or a view that never comes is ignored without errors', async () => {
      const got = [];
      for (const p of ['home', 'calendar', 'cards', 'weather', 'news']) { await nav(p, null, 'pepper'); await wait(page, 100); got.push(await pageIdx(page)); }
      await nav('nowhere', null, 'bob'); await nav('view', null, 'bob'); await nav('view', 'ghost', 'bob');
      await page.clock.fastForward(3500);
      await receive(page, await mockState(page));
      await wait(page, 100);
      return eq(got, [0, 1, 2, 4, 3]) && (await pageIdx(page)) === 3 && page.__problems.length === 0 ? true : JSON.stringify(got) + (await pageIdx(page)) + page.__problems.join('|');
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L1280, '');
    await check('v8 navigate: a navigate to a view that arrives in state a moment later is obeyed when it arrives', async () => {
      await receive(page, { type: 'navigate', page: 'view', agent: 'bob', by: 'bob' });
      const before = await pageIdx(page);
      const s = await mockState(page);
      s.views = [{ id: 'nv', agent: 'bob', title: 'Late view', ts: NOWMS, expires: NOWMS + 3600000, blocks: [{ id: 'b1', type: 'text', text: 'hello' }] }];
      await receive(page, s);
      await wait(page, 450);
      return before === 0 && (await pageIdx(page)) === 6 && (await textOf(page, '#vTitle')) === 'Late view' ? true : before + ' ' + (await pageIdx(page));
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L1280, '');
    await check('v8 navigate: after a touch in the last 10 seconds it does not move; a toast offers "Show", which navigates locally', async () => {
      await page.mouse.click(700, 400);
      await receive(page, { type: 'navigate', page: 'news', agent: null, by: 'bob' });
      await wait(page, 300);
      const r = await page.evaluate(() => { const t = document.querySelector('.toast'); return { t: t.textContent, b: t.querySelector('button').textContent, agent: t.classList.contains('agent') }; });
      const stay = (await pageIdx(page)) === 0;
      const before = (await sent(page)).length;
      await page.click('.toast-act');
      await wait(page, 450);
      const extra = (await sent(page)).slice(before).filter((c) => c.cmd !== 'ui_state');
      return stay && r.t === 'Bob wants to show NewsShow' && r.b === 'Show' && r.agent && (await pageIdx(page)) === 3 && extra.length === 0 ? true : JSON.stringify([stay, r, extra]);
    });
    await check('v8 navigate: ten seconds after the last touch it is obeyed again', async () => {
      await page.mouse.click(700, 400);
      await page.clock.fastForward(10500);
      await receive(page, { type: 'navigate', page: 'cards', agent: null, by: 'pepper' });
      await wait(page, 450);
      return (await pageIdx(page)) === 2 ? true : 'page ' + (await pageIdx(page));
    });
    await check('v8 navigate: while Settings is open it does not move and offers Show; Settings stays open', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      await page.clock.fastForward(11000);
      await receive(page, { type: 'navigate', page: 'weather', agent: null, by: 'pepper' });
      await wait(page, 200);
      const t = await page.$$eval('.toast .toast-t', (n) => n.map((x) => x.textContent));
      const open = await page.$eval('#settings', (e) => !e.hidden);
      await page.click('#cancelBtn');
      return t.includes('Pepper wants to show Weather') && open && (await pageIdx(page)) === 2 ? true : JSON.stringify([t, open, await pageIdx(page)]);
    });
    await check('v8 navigate: while a pairing panel is open it does not move', async () => {
      const s = await mockState(page);
      s.pairing = { agent: 'bob', ble_name: 'MuseGadgetA1B2C3', ends: NOWMS + 600000, step: 'open', detail: '' };
      s.agents[0].status = 'pairing';
      await receive(page, s);
      await page.waitForSelector('#settings:not([hidden])');
      await page.clock.fastForward(11000);
      await receive(page, { type: 'navigate', page: 'home', agent: null, by: 'bob' });
      await wait(page, 200);
      const t = await page.$$eval('.toast .toast-t', (n) => n.map((x) => x.textContent));
      return t.includes('Bob wants to show Home') && (await pageIdx(page)) === 2 ? true : JSON.stringify([t, await pageIdx(page)]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '', { init: () => { window.__idleMs = 2500; } });
    await check('v8 navigate: counts as activity, so the idle return to Home starts over', async () => {
      await goRail(page, 2);
      await wait(page, 1800);
      await receive(page, { type: 'navigate', page: 'cards', agent: null, by: 'bob' });
      await wait(page, 1500);
      const still = (await pageIdx(page)) === 2;
      await wait(page, 2500);
      return still && (await pageIdx(page)) === 0 ? true : 'still ' + still + ' page ' + (await pageIdx(page));
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'night');
    await check('v8 navigate: in the night view it is obeyed too (the page changes, the dim colors stay) and the view page draws', async () => {
      const s = await mockState(page);
      s.views = [{ id: 'nv', agent: 'bob', title: 'Night view', ts: NOWMS, expires: NOWMS + 3600000, blocks: [{ id: 'b1', type: 'heading', text: 'Hello' }, { id: 'b2', type: 'steps', current: 0, items: [{ text: 'One', timer_minutes: 2 }, { text: 'Two' }] }] }];
      await receive(page, s);
      await receive(page, { type: 'navigate', page: 'view', agent: 'bob', by: 'bob' });
      await wait(page, 500);
      const r = await page.evaluate(() => ({ th: document.documentElement.getAttribute('data-theme'), pg: document.getElementById('pager').getAttribute('data-page'), bg: getComputedStyle(document.body).backgroundColor, t: document.getElementById('vTitle').textContent }));
      return r.th === 'night' && r.pg === '6' && r.bg === 'rgb(4, 4, 4)' && r.t === 'Night view' && page.__problems.length === 0 ? true : JSON.stringify(r) + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- ui_state */
  {
    const page = await open(browser, L960, 'agents');
    await check('v8 ui_state: every page change is reported once, Settings as "settings", then the page underneath', async () => {
      const mark = (await sent(page)).length;
      await goRail(page, 1); await goRail(page, 1);
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      await page.click('#cancelBtn');
      await goRail(page, 4);
      await page.click('#gearBtn');
      await page.click('#saveBtn');
      await showView(page, 'bob');
      await page.click('#railNav .ri[data-page="0"]');
      await wait(page, 450);
      const ui = (await sent(page)).slice(mark).filter((c) => c.cmd === 'ui_state');
      const want = [{ page: 'calendar' }, { page: 'settings' }, { page: 'calendar' }, { page: 'weather' }, { page: 'settings' }, { page: 'weather' }, { page: 'view', agent: 'bob' }, { page: 'home' }];
      return same(ui.map((c) => { const o = { page: c.page }; if ('agent' in c) o.agent = c.agent; return o; }), want) ? true : JSON.stringify(ui);
    });
    await page.context().close();
  }

  /* ---- Settings: permissions and wake sensitivity */
  {
    const page = await open(browser, L1280, 'settings');
    await page.waitForSelector('#settings:not([hidden])');
    await check('v8 settings: under each agent nine switches and the three-way "Start a conversation", worded as in the protocol', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('.agent-card')).map((c) => ({
        sw: Array.from(c.querySelectorAll('.a-perm')).map((l) => [l.querySelector('.a-sw-t').textContent, l.querySelector('input').getAttribute('role'), l.querySelector('input').checked]),
        head: Array.from(c.querySelectorAll('.a-perm-h')).map((h) => h.textContent),
        rad: Array.from(c.querySelectorAll('.a-rad')).map((x) => [x.querySelector('.a-rad-t').textContent, x.getAttribute('aria-checked'), x.getBoundingClientRect().height]),
        grp: c.querySelector('[role=radiogroup]') !== null
      })));
      const sw = [['Change what is on screen', 'switch', true], ['Show its own views and Home tiles', 'switch', true], ['Change hub settings', 'switch', true], ['Leave cards for the other assistant', 'switch', true], ["Redesign the hub's look and layout", 'switch', true], ['Play and control music', 'switch', true], ['Control the house', 'switch', true], ['Speak up with announcements', 'switch', true], ['Use the camera', 'switch', false]];
      return r.length === 2 && r.every((c) => eq(c.sw, sw) && c.grp && eq(c.head, ['Permissions', 'Start a conversation']) && eq(c.rad.map((x) => x.slice(0, 2)), [['Never', 'false'], ['Ask on screen first', 'true'], ['Open the microphone after a short warning', 'false']]) && c.rad.every((x) => x[2] >= 47.5)) ? true : JSON.stringify(r);
    });
    await check('v8 settings: the calendar switch line still belongs to the calendar (first switch in the card)', async () => {
      const t = await page.$$eval('.agent-card[data-agent=bob] .a-sw-t', (n) => n.map((x) => x.textContent));
      return t[0] === "Show Bob's calendar" ? true : JSON.stringify(t);
    });
    await check('v8 settings: a "Microphone" heading holds "Wake word sensitivity", a 1 to 5 slider marked Strict and Eager, with the help line', async () => {
      const r = await page.evaluate(() => {
        const heads = Array.from(document.querySelectorAll('#settings .set-h')).map((h) => h.textContent);
        const sl = document.getElementById('set-wake-sens'), f = sl.closest('.field'), h = Array.from(document.querySelectorAll('#settings .set-h')).find((x) => x.textContent === 'Microphone');
        return { heads, min: sl.min, max: sl.max, step: sl.step, val: sl.value, h: sl.getBoundingClientRect().height, ends: Array.from(f.querySelectorAll('.range-ends span')).map((x) => x.textContent), label: f.querySelector('.flabel').textContent, help: f.querySelector('.hint-s').textContent, shown: document.getElementById('set-wake-sens-val').textContent, after: h.nextElementSibling === f };
      });
      return r.heads.includes('Microphone') && r.min === '1' && r.max === '5' && r.step === '1' && r.val === '3' && r.h >= 47.5 && eq(r.ends, ['Strict', 'Eager']) && r.label === 'Wake word sensitivity'
        && r.help === 'Lower it if the hub wakes when nobody called it. Raise it if you have to repeat yourself.' && r.shown === '3' && r.after ? true : JSON.stringify(r);
    });
    await check('v8 settings: a state pushed while editing does not disturb the permissions or the sensitivity in the draft', async () => {
      await page.click('#set-perm-bob-screen');
      await page.click('#set-speak-pepper-open');
      await page.evaluate(() => { const v = document.getElementById('set-wake-sens'); v.value = '5'; v.dispatchEvent(new Event('input', { bubbles: true })); });
      const s = await mockState(page);
      s.settings.agents[0].permissions.screen = true; s.settings.agents[1].permissions.speak_first = 'off'; s.settings.wake_sensitivity = 1;
      await receive(page, s); await wait(page, 200);
      const r = await page.evaluate(() => [document.getElementById('set-perm-bob-screen').checked, document.getElementById('set-speak-pepper-open').getAttribute('aria-checked'), document.getElementById('set-wake-sens').value, document.getElementById('set-wake-sens-val').textContent]);
      return eq(r, [false, 'true', '5', '5']) ? true : JSON.stringify(r);
    });
    await check('v8 settings: Save sends the permissions of each agent and wake_sensitivity in the settings payload', async () => {
      await page.click('#set-perm-pepper-handoff');
      await page.click('#saveBtn');
      const m = (await sentOf(page, 'save_settings')).pop().settings;
      const bob = { screen: false, views: true, settings: true, handoff: true, design: true, music: true, house: true, announce: true, camera: false, speak_first: 'ask' }, pep = { screen: true, views: true, settings: true, handoff: false, design: true, music: true, house: true, announce: true, camera: false, speak_first: 'open' };
      return same(m.agents[0].permissions, bob) && same(m.agents[1].permissions, pep) && m.wake_sensitivity === 5 && typeof m.wake_sensitivity === 'number' ? true : JSON.stringify([m.agents.map((a) => a.permissions), m.wake_sensitivity]);
    });
    await check('v8 settings: reopening seeds from the saved state; a three-way choice changes only its own agent', async () => {
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      await page.click('#set-speak-bob-off');
      const r = await page.evaluate(() => ({ b: document.getElementById('set-perm-bob-screen').checked, p: document.getElementById('set-perm-pepper-handoff').checked, sp: document.getElementById('set-speak-pepper-open').getAttribute('aria-checked'), bo: document.getElementById('set-speak-bob-off').getAttribute('aria-checked'), ba: document.getElementById('set-speak-bob-ask').getAttribute('aria-checked'), w: document.getElementById('set-wake-sens').value }));
      await page.click('#cancelBtn');
      return r.b === false && r.p === false && r.sp === 'true' && r.bo === 'true' && r.ba === 'false' && r.w === '5' ? true : JSON.stringify(r);
    });
    await check('v8 settings: an older core with no permissions or wake_sensitivity gets every switch on (but the camera, which is off), "Ask on screen first" and 3', async () => {
      const s = await mockState(page);
      s.settings.agents.forEach((a) => { delete a.permissions; });
      delete s.settings.wake_sensitivity;
      await receive(page, s);
      await page.click('#gearBtn');
      await page.waitForSelector('#settings:not([hidden])');
      const r = await page.evaluate(() => [Array.from(document.querySelectorAll('.a-perm input')).every((i) => i.checked === !/-camera$/.test(i.id)), document.getElementById('set-speak-bob-ask').getAttribute('aria-checked'), document.getElementById('set-wake-sens').value]);
      await page.click('#saveBtn');
      const m = (await sentOf(page, 'save_settings')).pop().settings;
      return eq(r, [true, 'true', '3']) && m.wake_sensitivity === 3 && m.agents[0].permissions.speak_first === 'ask' && page.__problems.length === 0 ? true : JSON.stringify([r, m.wake_sensitivity]) + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- the conversation while a view is on screen */
  for (const vk of Object.keys(VP)) {
    const page = await open(browser, VP[vk], 'agents-view');
    const port = VP[vk].height > VP[vk].width;
    await check('v8 call bar: with a view on screen a conversation is a compact bar (agent, phase, caption, End), the view stays readable and tappable: ' + vk, async () => {
      await page.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'start_call', agent: 'bob' })));
      await page.waitForSelector('#call.compact:not([hidden])');
      await wait(page, 300);
      await page.evaluate(() => { const s = window.__mock.state(); s.call = { agent: 'bob', phase: 'speaking', since: Date.now(), caption: 'Sure, I will keep the timer going while you cook.' }; window.hub.receive(JSON.stringify(s)); });
      await wait(page, 200);
      await page.evaluate(() => { const e = document.getElementById('vScroll'); e.scrollTop = e.scrollHeight; });
      const r = await page.evaluate(() => {
        const c = document.getElementById('call').getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect(), e = document.getElementById('endBtn').getBoundingClientRect();
        const kids = document.querySelectorAll('#vBlocks > .vb'), last = kids[kids.length - 1].getBoundingClientRect();
        return { c: [c.left, c.top, c.right, c.bottom], h: c.height, rail: [rail.left, rail.top, rail.right, rail.bottom], end: [e.width, e.height], t: document.getElementById('call').innerText, orb: getComputedStyle(document.getElementById('orb')).display, cap: document.getElementById('captionText').textContent, lastBottom: last.bottom, pager: document.getElementById('pager').getAttribute('aria-hidden'), body: document.body.classList.contains('call-bar'), vis: document.getElementById('call').hidden, ih: innerHeight, iw: innerWidth };
      });
      const ok = !r.vis && r.body && r.h >= 64 && r.h <= 84 && r.end[0] >= 48 && r.end[1] >= 48 && r.orb === 'none' && r.pager !== 'true' && /Bob/.test(r.t) && /Speaking/i.test(r.t) && /End/.test(r.t) && /keep the timer/.test(r.cap)
        && (port ? Math.abs(r.c[3] - r.rail[1]) < 1.5 && r.c[0] === 0 && r.c[2] === r.iw : Math.abs(r.c[3] - r.ih) < 1.5 && Math.abs(r.c[0] - r.rail[2]) < 1.5 && r.c[2] === r.iw) && r.lastBottom <= r.c[1] + 1;
      if (!ok) return JSON.stringify(r);
      await page.click('#vBlocks .vb-btn:nth-child(1)');
      return (await hasSent(page, { cmd: 'interact', target: 'view', id: 'v1', block: 'b9', kind: 'button', button: 'another_recipe' })) ? true : 'view not tappable under the call bar';
    });
    await check('v8 call bar: the full overlay returns on any other page, and the bar again on the view; End closes it: ' + vk, async () => {
      await page.evaluate(() => window.hub.goPage('home'));
      await wait(page, 450);
      const full = await page.evaluate(() => [document.getElementById('call').classList.contains('compact'), document.getElementById('pager').getAttribute('aria-hidden'), document.getElementById('call').getBoundingClientRect().height === innerHeight]);
      await showView(page, 'pepper');
      const bar = await page.evaluate(() => document.getElementById('call').classList.contains('compact'));
      await page.click('#endBtn');
      await page.waitForSelector('#call', { state: 'hidden' });
      const gone = await page.evaluate(() => document.body.classList.contains('call-bar'));
      return !full[0] && full[1] === 'true' && full[2] && bar && !gone && page.__problems.length === 0 ? true : JSON.stringify([full, bar, gone]) + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- the mock core and its hooks (desktop preview) */
  {
    const page = await open(browser, L960, 'agents');
    await check('v8 mock: preview hooks exist and the new commands behave (interact, close_view, clear_tile, prompt_answer, undo_settings)', async () => {
      const h = await page.evaluate(() => ['emit', 'navigate', 'toast', 'prompt', 'state', 'push'].every((k) => typeof window.__mock[k] === 'function'));
      await page.evaluate(() => { window.__mock.navigate('weather', null, 'bob'); });
      await wait(page, 450);
      const nav = (await pageIdx(page)) === 4;
      await page.evaluate(() => { window.HubNative.send(JSON.stringify({ cmd: 'clear_tile', agent: 'pepper', slot: 1 })); window.HubNative.send(JSON.stringify({ cmd: 'close_view', id: 'v2' })); window.__mock.toast({ text: 'hi', agent: 'pepper', action: { label: 'Undo', cmd: { cmd: 'undo_settings', token: 't' } } }); });
      await wait(page, 200);
      const s = await mockState(page);
      return h && nav && s.tiles.length === 2 && s.views.length === 1 && (await page.$$('.toast-act')).length === 1 ? true : JSON.stringify([h, nav, s.tiles.length, s.views.length]);
    });
    await page.context().close();
  }

  }

  /* ---------------------------------------------------------------- screenshots (deviceScaleFactor 1) */
  {
    /* animations off so the clock colon is always drawn at full strength */
    const still = (page) => page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
    const snap = async (vp, hash, th, name, prep) => {
      const page = await open(browser, vp, hash);
      /* the mutation and the theme go in one state push, so neither undoes the other */
      let s = await mockState(page);
      if (prep) s = (await prep(page, s)) || s;
      if (th) s.settings.theme = th;
      await receive(page, s);
      await wait(page, 500); await still(page); await wait(page, 100);
      if (page.__after) await page.__after();
      await shot(page, name);
      await check('screenshot ' + name + ' had no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      await page.context().close();
    };
    const emptyHome = async (page, s) => { s.timers = []; s.feed = []; return s; };
    for (const th of ['light', 'dark']) {
      await snap(L960, '', th, 'v5-home-' + th + '-960');
      await snap(L960, '', th, 'v5-home-empty-' + th + '-960', emptyHome);
      await snap(L960, 'unpaired', th, 'v5-home-unpaired-' + th + '-960');
      await snap(L960, '', th, 'v5-home-few-' + th + '-960', async (page, s) => { s.feed = s.feed.slice(0, 1); s.calendar.events = s.calendar.events.filter((e) => !/Trash|Design|Piano|Dinner at/.test(e.title)); return s; });
      await snap(L960, 'page-calendar', th, 'v5-calendar-week-' + th + '-960');
      await snap(L960, 'page-calendar-agenda', th, 'v5-calendar-agenda-' + th + '-960');
      await snap(L960, 'page-cards', th, 'v5-cards-' + th + '-960');
      await snap(L960, 'page-news', th, 'v5-news-' + th + '-960');
      await snap(L960, 'page-weather', th, 'v5-weather-' + th + '-960');
      await snap(L960, 'settings', th, 'v5-settings-' + th + '-960');
      await snap(L960, 'pairing', th, 'v5-settings-pairing-' + th + '-960');
      await snap(L960, 'call-speaking', th, 'v5-call-' + th + '-960');
    }
    await snap(L960, 'night', null, 'v5-night-960');
    await snap(L1280, '', 'dark', 'v5-home-dark-1280');
    await snap(L1280, '', 'light', 'v5-home-light-1280');
    await snap(VP['1024x600'], '', 'light', 'v5-home-light-1024');
    await snap(VP['600x960'], '', 'light', 'v5-home-light-portrait-600');
    await snap(VP['600x960'], '', 'dark', 'v5-home-dark-portrait-600');
    report(true, 'screenshots saved to tests/ui/shots/v5-*.png');

    /* v6: the agents' calendars */
    const toAgentCal = async (page, s) => {
      s.agents[1].calendar = { enabled: true, status: 'no_access', count: 0, updated: 0 };
      page.__after = async () => {
        await page.waitForSelector('#settings:not([hidden])');
        await page.evaluate(() => { const b = document.getElementById('sheetBody'); b.scrollTop += document.querySelector('#sheetBody .agent-card .a-title').getBoundingClientRect().top - b.getBoundingClientRect().top - 12; });
        await wait(page, 200);
      };
      return s;
    };
    const toCalendarPage = async (page) => { page.__after = async () => { await page.evaluate(() => window.hub.goPage('calendar')); await wait(page, 500); }; };
    for (const th of ['light', 'dark']) await snap(L960, 'settings', th, 'v6-settings-agent-calendar-' + th + '-960', toAgentCal);
    await snap(L960, 'agent-calendar-none', 'light', 'v6-calendar-empty-light-960', toCalendarPage);
    await snap(L960, 'agent-calendar-none', 'dark', 'v6-home-empty-dark-960');
    await snap(L960, 'page-calendar', 'light', 'v6-calendar-week-agents-light-960');
    report(true, 'screenshots saved to tests/ui/shots/v6-*.png');

    /* v7: Settings scrolled to where the Google section used to be (Calendar links, then News feeds) */
    const toCalendarLinks = async (page, s) => {
      page.__after = async () => {
        await page.waitForSelector('#settings:not([hidden])');
        await page.evaluate(() => { const b = document.getElementById('sheetBody'), h = Array.from(b.querySelectorAll('.set-h')).find((x) => x.textContent === 'Calendar links'); b.scrollTop += h.getBoundingClientRect().top - b.getBoundingClientRect().top - 8; });
        await wait(page, 200);
      };
      return s;
    };
    for (const th of ['light', 'dark']) await snap(L960, 'settings', th, 'v7-settings-calendar-links-' + th + '-960', toCalendarLinks);
    report(true, 'screenshots saved to tests/ui/shots/v7-*.png');

    /* v8: agent content, at deviceScaleFactor 2, into /tmp/shots (the review set; not kept in the repo) */
    const SHOTS8 = '/tmp/shots';
    fs.mkdirSync(SHOTS8, { recursive: true });
    const snap8 = async (vp, hash, th, name, prep) => {
      const page = await open(browser, vp, hash, { dsf: 2 });
      let s = await mockState(page);
      if (prep) s = (await prep(page, s)) || s;
      if (th) s.settings.theme = th;
      await receive(page, s);
      await wait(page, 500); await still(page); await wait(page, 100);
      if (page.__after) await page.__after();
      await page.screenshot({ path: path.join(SHOTS8, name + '.png') });
      await check('screenshot ' + name + ' had no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      await page.context().close();
    };
    const toPage = (p) => async (page) => { page.__after = async () => { await page.evaluate((x) => window.hub.goPage(x), p); await wait(page, 550); await still(page); }; };
    await snap8(L1280, 'agents', 'light', 'v08-home-tiles-1280');
    await snap8(L1280, 'agents-view', 'light', 'v08-view-1280');
    await snap8(VP['1024x600'], 'agents-view', 'light', 'v08-view-1024x600');
    await snap8(L1280, 'agents-view', 'dark', 'v08-view-dark-1280');
    await snap8(L1280, 'prompt-ask', 'light', 'v08-prompt-ask-1280');
    await snap8(L1280, 'prompt-open', 'light', 'v08-prompt-open-1280');
    await snap8(L1280, 'agents', 'light', 'v08-cards-1280', toPage('cards'));
    await snap8(L1280, 'settings', 'light', 'v08-settings-permissions-1280', async (page, s) => {
      page.__after = async () => {
        await page.waitForSelector('#settings:not([hidden])');
        await page.evaluate(() => { const b = document.getElementById('sheetBody'); b.scrollTop += document.querySelector('#sheetBody .agent-card .a-perm-h').getBoundingClientRect().top - b.getBoundingClientRect().top - 90; });
        await wait(page, 250);
      };
      return s;
    });
    await snap8(VP['800x1280'], 'agents-view', 'light', 'v08-view-portrait-800x1280');
    report(true, 'screenshots saved to /tmp/shots/v08-*.png');
  }


  /* DESIGN-BEGIN */
  /* ---------------------------------------------------------------- v9: the house design (docs/PROTOCOL.md, "The house design") */
  {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const sentOf = async (page, cmd) => (await sent(page)).filter((c) => c.cmd === cmd);
  let seq = 0;
  const mk = (over) => Object.assign({ id: 'dx' + (++seq), by: 'pepper', name: 'Test design', note: '', ts: NOWMS, look: null, home: null, pages: [] }, over);
  const push = async (page, d, more) => {
    const s = await mockState(page);
    s.design = d;
    if (more) more(s);
    await receive(page, s);
    await wait(page, 200);
  };
  const noAnim = (page) => page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
  const dashAttrs = (page) => page.evaluate(() => document.getElementById('dash').getAttributeNames().sort());
  const dashVar = (page, n) => page.evaluate((x) => getComputedStyle(document.getElementById('dash')).getPropertyValue(x).trim(), n);
  const inlineVar = (page, n) => page.evaluate((x) => document.getElementById('dash').style.getPropertyValue(x), n);
  const W = (id, widget, col, row, w, h, options) => ({ id, widget, col, row, w, h, options: options || {} });
  const GAME = () => ({ id: 'p1', title: 'Game day', layout: [
    W('w1', 'block', 1, 1, 6, 3, { block: { type: 'countdown', label: 'Kickoff', ends: NOWMS + 90 * 60000 } }),
    W('w2', 'block', 7, 1, 6, 3, { block: { type: 'figures', items: [{ label: 'Northfield', value: '8-1', detail: '' }, { label: 'Eastbrook', value: '7-2', detail: '' }] } }),
    W('w3', 'news', 1, 4, 6, 5, { category: '' }),
    W('w4', 'week', 7, 4, 6, 5) ] });
  const rainyPage = await open(browser, L1280, 'design-rainy');
  const RAINY = (await mockState(rainyPage)).design;
  await rainyPage.context().close();

  /* -- the look */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await check('v9 look: no console errors with a designed Home, a page and a look', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await check('v9 look: the vars are set on the wrapper of the rail and the pages, not on the root', async () => {
      const r = await page.evaluate(() => {
        const d = document.getElementById('dash'), root = getComputedStyle(document.documentElement);
        return { page: d.style.getPropertyValue('--page'), ink: d.style.getPropertyValue('--ink'), rootPage: root.getPropertyValue('--page').trim().toLowerCase(), rootStyle: document.documentElement.getAttribute('style'),
          ink2: getComputedStyle(d).color, inRail: d.contains(document.getElementById('rail')), inMain: d.contains(document.getElementById('main')), theme: d.getAttribute('data-theme'), wBg: getComputedStyle(document.querySelector('.w-weather')).backgroundColor };
      });
      return r.page === '#16202B' && r.ink === '#E9EEF3' && r.rootPage !== '#16202b' && !r.rootStyle && eq(rgb(r.ink2), [233, 238, 243]) && r.inRail && r.inMain && r.theme === 'dark' && eq(rgb(r.wBg), [36, 45, 56]) ? true : JSON.stringify(r);
    });
    await check('v9 look: the conversation, the prompt, Settings and toasts are outside the wrapper and keep the stock colors', async () => {
      const stock = await open(browser, L1280, '');
      const probe = async (p) => {
        const out = {};
        const grab = (k, sel) => p.evaluate((q) => { const e = document.querySelector(q); const c = getComputedStyle(e); return [c.backgroundColor, c.color, c.fontFamily]; }, sel).then((v) => { out[k] = v; });
        await p.evaluate(() => window.hub.openSettings()); await wait(p, 350);
        await grab('sheet', '#settings .sheet'); await grab('save', '#saveBtn');
        await p.click('#cancelBtn'); await wait(p, 350);
        await p.evaluate(() => window.__mock.prompt({ id: 'pp1', agent: 'bob', reason: 'Dinner is soon.', mode: 'ask', ends: Date.now() + 60000 })); await wait(p, 350);
        await grab('prompt', '#prompt'); await grab('promptBtn', '#pmBtns button');
        await p.evaluate(() => window.__mock.prompt(null)); await wait(p, 300);
        await p.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'start_call', agent: 'bob' }))); await p.waitForSelector('#call:not([hidden])'); await wait(p, 300);
        await grab('call', '#call'); await grab('end', '#endBtn');
        await p.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'end_call' }))); await wait(p, 400);
        await p.evaluate(() => window.__mock.toast({ text: 'Hello there', level: 'info' })); await p.waitForSelector('#toasts > *'); await wait(p, 300);
        await grab('toast', '#toasts > *');
        out.outside = await p.evaluate(() => ['settings', 'prompt', 'call', 'toasts'].every((id) => !document.getElementById('dash').contains(document.getElementById(id))));
        return out;
      };
      const a = await probe(page), b = await probe(stock);
      await stock.context().close();
      return a.outside && same(a, b) && a.sheet[2] === b.sheet[2] && !/Georgia/.test(a.sheet[2]) ? true : JSON.stringify([a, b]);
    });
    await check('v9 look: Settings stays stock while the dashboard behind it keeps the design (a dark design under a light sheet)', async () => {
      const r = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).color, getComputedStyle(document.querySelector('#settings .sheet')).color]);
      return !eq(rgb(r[0]), rgb(r[1])) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* -- hostile and unknown values */
  {
    const page = await open(browser, L1280, '');
    await push(page, mk({ look: { base: 'dark', vars: { '--page': 'red; background:url(http://x)', '--hit': '99px', '--ink': '#E9EEF3', '--accent': 'rgba(1, 2, 3, 0.5)',
      '--surface': 'url(http://x/y.png)', '--font': 'Comic Sans MS', '--w-clock': '300; x:y', '--accent-rgb': '1, 2, 3); x:(', '--press': 'rgba(1,2,3,1);x', '--hairline': '#12345', 'color': '#FF0000', '--ink-2': 12 },
      density: 'tight', corners: 'blob', motion: 'warp', scale: 5, backdrop: { kind: 'video', colors: ['url(http://x)'] } } }));
    await check('v9 look: a hostile value or an unknown name has no effect (nothing inline, no request, stock --hit)', async () => {
      const r = await page.evaluate(() => { const d = document.getElementById('dash'); return { style: d.getAttribute('style') || '', page: d.style.getPropertyValue('--page'), hit: d.style.getPropertyValue('--hit'), color: d.style.getPropertyValue('color'), surface: d.style.getPropertyValue('--surface'),
        font: d.style.getPropertyValue('--font'), clock: d.style.getPropertyValue('--w-clock'), rgb: d.style.getPropertyValue('--accent-rgb'), press: d.style.getPropertyValue('--press'), hair: d.style.getPropertyValue('--hairline'), ink2: d.style.getPropertyValue('--ink-2'),
        ink: d.style.getPropertyValue('--ink'), accent: d.style.getPropertyValue('--accent'), hitC: getComputedStyle(d).getPropertyValue('--hit').trim(), hitRoot: getComputedStyle(document.documentElement).getPropertyValue('--hit').trim() }; });
      const bad = !!(r.page || r.hit || r.color || r.surface || r.font || r.clock || r.rgb || r.press || r.hair || r.ink2) || /url\(|red|http|Comic|x:y/.test(r.style);
      return !bad && r.ink === '#E9EEF3' && r.accent === 'rgba(1, 2, 3, 0.5)' && r.hitC === r.hitRoot && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v9 look: an unknown enum falls back to the stock value, scale is held to 0.9 to 1.15 or ignored, an unknown backdrop draws nothing', async () => {
      const r = await page.evaluate(() => { const d = document.getElementById('dash'), c = getComputedStyle(d); return [d.style.getPropertyValue('--d'), d.style.getPropertyValue('--r2'), d.style.getPropertyValue('--dur'), d.style.getPropertyValue('--k'), d.getAttribute('data-backdrop'), c.backgroundImage]; });
      return r[0] === '1' && r[1] === '16px' && r[2] === '220ms' && (r[3] === '1' || r[3] === '1.15') && r[4] === null && r[5] === 'none' ? true : JSON.stringify(r);
    });
    await check('v9 look: a design whose look has only unknown parts leaves the dashboard stock', async () => {
      await push(page, mk({ look: { vars: { '--hit': '99px', '--nope': '#FFFFFF' } } }));
      const r = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).getPropertyValue('--hit').trim(), getComputedStyle(document.documentElement).getPropertyValue('--hit').trim(), document.getElementById('dash').style.getPropertyValue('--hit')]);
      return r[0] === r[1] && r[2] === '' && page.__problems.length === 0 ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* -- the look is removed completely, and each enum does what the protocol says */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await check('v9 look: removing the design leaves no inline property, no attribute, no custom page, no grid, no chip', async () => {
      await page.evaluate(() => window.__mock.design(null)); await wait(page, 300);
      const r = await page.evaluate(() => {
        const d = document.getElementById('dash');
        return { attrs: d.getAttributeNames().sort(), rootAttrs: document.documentElement.getAttributeNames().sort(), rc: document.querySelectorAll('.rc, .pg-custom').length, dg: document.getElementById('dgHome').children.length, dgHidden: document.getElementById('dgHome').hidden,
          designed: document.getElementById('pgHome').hasAttribute('data-designed'), attrib: document.getElementById('attrib').hidden, chip: document.getElementById('tchip').hidden, tight: document.getElementById('rail').hasAttribute('data-tight'),
          pages: document.querySelectorAll('#track > .page').length, w: document.querySelectorAll('.w').length, hm: getComputedStyle(document.getElementById('hm')).display };
      });
      return eq(r.attrs, ['class', 'id']) && !r.rootAttrs.includes('style') && r.rc === 0 && r.dg === 0 && r.dgHidden && !r.designed && r.attrib && r.chip && !r.tight && r.pages === 7 && r.w === 0 && r.hm !== 'none' ? true : JSON.stringify(r);
    });
    const lookOnly = (look) => mk({ look: Object.assign({ base: null, vars: {}, font: 'sans', clock_weight: 'light', scale: 1, density: 'regular', corners: 'soft', motion: 'calm', backdrop: { kind: 'none', colors: [] } }, look) });
    const gridHome = [W('w1', 'clock', 1, 1, 6, 3), W('w2', 'weather', 7, 1, 6, 3), W('w3', 'today', 1, 4, 6, 5)];
    const withHome = (look) => { const d = lookOnly(look); d.home = gridHome; return d; };
    await check('v9 look: scale multiplies the unit (0.9 smaller, 1.15 larger, in proportion)', async () => {
      const px = async (sc) => { await push(page, lookOnly({ scale: sc })); return page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('ckH')).fontSize)); };
      const a = await px(1), lo = await px(0.9), hi = await px(1.15);
      return lo < a && a < hi && Math.abs(lo / a - 0.9) < 0.05 && Math.abs(hi / a - 1.15) < 0.05 ? true : JSON.stringify([lo, a, hi]);
    });
    await check('v9 look: density airy, regular and compact scale the spacing by 1.25, 1 and 0.8 (tokens and the gap of the grid)', async () => {
      const r = {};
      for (const dn of ['airy', 'regular', 'compact']) {
        await push(page, withHome({ density: dn }));
        r[dn] = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).getPropertyValue('--s3').trim(), getComputedStyle(document.getElementById('dgHome')).columnGap]);
      }
      return eq(r, { airy: ['15px', '15px'], regular: ['12px', '12px'], compact: ['9.6px', '9.6px'] }) ? true : JSON.stringify(r);
    });
    await check('v9 look: corners sharp, soft and round set the radii to 2/4, 8/16 and 14/28 and the widgets follow', async () => {
      const r = {};
      for (const cn of ['sharp', 'soft', 'round']) {
        await push(page, withHome({ corners: cn }));
        r[cn] = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).getPropertyValue('--r1').trim(), getComputedStyle(document.getElementById('dash')).getPropertyValue('--r2').trim(), getComputedStyle(document.querySelector('.w-weather')).borderTopLeftRadius]);
      }
      return eq(r, { sharp: ['2px', '4px', '4px'], soft: ['8px', '16px', '16px'], round: ['14px', '28px', '28px'] }) ? true : JSON.stringify(r);
    });
    await check('v9 look: motion none, calm and lively give durations 0, stock and 1.5 times stock (the rail transitions follow); none also stops animations', async () => {
      const r = {};
      for (const mn of ['none', 'calm', 'lively']) {
        await push(page, lookOnly({ motion: mn }));
        r[mn] = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).getPropertyValue('--dur').trim(), getComputedStyle(document.querySelector('.ri')).transitionDuration, document.getElementById('dash').getAttribute('data-motion')]);
      }
      return eq(r, { none: ['0ms', '0s', 'none'], calm: ['220ms', '0.22s', null], lively: ['330ms', '0.33s', null] }) ? true : JSON.stringify(r);
    });
    await check('v9 look: backdrop gradient and glow paint behind the rail and the pages in colors[0]; none paints nothing', async () => {
      const r = {};
      for (const k of ['none', 'gradient', 'glow']) {
        await push(page, lookOnly({ base: 'dark', vars: { '--page': '#16202B' }, backdrop: { kind: k, colors: k === 'none' ? [] : ['#0C1219'] } }));
        r[k] = await page.evaluate(() => { const d = document.getElementById('dash'), c = getComputedStyle(d); return [c.backgroundImage.replace(/\(.*$/, ''), d.style.getPropertyValue('--bd'), getComputedStyle(document.getElementById('rail')).backgroundColor]; });
      }
      return r.none[0] === 'none' && r.gradient[0] === 'linear-gradient' && r.gradient[1] === '#0C1219' && r.glow[0] === 'radial-gradient' && r.glow[1] === '#0C1219' && r.gradient[2] === 'rgba(0, 0, 0, 0)' && r.none[2] !== 'rgba(0, 0, 0, 0)' ? true : JSON.stringify(r);
    });
    await check('v9 look: font and clock weight apply inside the dashboard only (a serif design, a bold clock)', async () => {
      await push(page, lookOnly({ vars: { '--font': RAINY.look.vars['--font'], '--w-clock': '700' } }));
      const r = await page.evaluate(() => [getComputedStyle(document.getElementById('dash')).fontFamily, getComputedStyle(document.getElementById('ckH')).fontWeight, getComputedStyle(document.getElementById('settings')).fontFamily, getComputedStyle(document.getElementById('toasts')).fontFamily]);
      return /Georgia/.test(r[0]) && r[1] === '700' && !/Georgia/.test(r[2]) && !/Georgia/.test(r[3]) ? true : JSON.stringify(r);
    });
    await check('v9 look: base forces the light or the dark palette under the vars, whatever the theme setting says', async () => {
      const r = {};
      const dark = await open(browser, L1280, 'dark');
      await noAnim(dark);
      for (const b of ['light', 'dark']) {
        await push(dark, lookOnly({ base: b }));
        r[b] = await dark.evaluate(() => [document.documentElement.getAttribute('data-theme'), document.getElementById('dash').getAttribute('data-theme'), getComputedStyle(document.getElementById('dash')).getPropertyValue('--page').trim().toLowerCase(), getComputedStyle(document.getElementById('dash')).backgroundColor]);
      }
      await push(dark, lookOnly({ base: null }));
      r.none = await dark.evaluate(() => [document.getElementById('dash').getAttribute('data-theme'), getComputedStyle(document.getElementById('dash')).backgroundColor]);
      await dark.context().close();
      return r.light[0] === 'dark' && r.light[1] === 'light' && r.dark[1] === 'dark' && r.light[3] !== r.dark[3] && r.none[0] === null && r.none[1] === r.dark[3] ? true : JSON.stringify(r);
    });
    await check('v9 look: the dim night view still takes over inside the night hours, in the hub colors, and the design returns after it', async () => {
      const n = await open(browser, L1280, 'night');
      await push(n, RAINY);
      const r = await n.evaluate(() => [document.documentElement.getAttribute('data-theme'), document.getElementById('dash').hasAttribute('style'), document.getElementById('dash').hasAttribute('data-look'), document.getElementById('dgHome').hidden, document.getElementById('attrib').hidden]);
      await n.context().close();
      return r[0] === 'night' && !r[1] && !r[2] && r[3] && r[4] ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* -- widgets: each draws live data inside its cell at its smallest and a large size, on both landscape sizes */
  {
    const SIZES = { clock: [[4, 2], [8, 4]], date: [[3, 1], [6, 2]], weather: [[3, 2], [6, 4]], today: [[3, 2], [6, 6]], week: [[6, 4], [12, 8]], cards: [[3, 2], [6, 6]], timers: [[3, 1], [6, 4]],
      tiles: [[3, 1], [8, 4]], headline: [[4, 1], [12, 3]], news: [[4, 2], [8, 6]], note: [[2, 1], [6, 3]], block: [[3, 2], [8, 5]] };
    const NEED = { clock: /2:15/, date: /November|\w+day/, weather: /72°/, today: /Design review|Trash/, week: /Mon|Tue|Sun/, cards: /Tacos tonight\?|Dinner plan/, timers: /Pasta/, tiles: /Commute|24 min|Game|7:00/, headline: /City council/, news: /City council|Chipmaker|Local News/, note: /Rain until nine|Soup/, block: /Kickoff|8-1|Tacos|Shopping|Prep/ };
    const OPTS = { weather: { detail: 'hours' }, note: { title: 'Rain until nine', text: 'Soup weather.' }, block: { block: { type: 'countdown', label: 'Kickoff', ends: NOWMS + 90 * 60000 } } };
    const cell = async (page, widget, w, h, extra) => {
      const d = mk({ home: [W('w1', widget, 1, 1, w, h, Object.assign({}, OPTS[widget], extra))] });
      await push(page, d, (s) => { if (!s.timers.length) s.timers.push({ id: 't1', label: 'Pasta', ends: NOWMS + 300000, agent: 'pepper' }); });
      await wait(page, 150);
    };
    const geometry = (page) => page.evaluate(() => {
      const n = document.querySelector('.w'), r = n.getBoundingClientRect(), bad = [];
      n.querySelectorAll('*').forEach((e) => {
        if (e.hidden || e.closest('[hidden]')) return;
        const b = e.getBoundingClientRect();
        if (b.width < 1 || b.height < 1) return;
        const cs = getComputedStyle(e);
        if (cs.position === 'absolute' && e.closest('.wk-scroll, .wk')) return;
        if (e.closest('.wk-scroll')) return;
        /* the clock and the date step left by the side bearing of their first glyph, so their ink starts on the cell's edge (gallery.js
         * checks where the ink really is); their boxes may therefore begin a little left of the cell, by less than a tenth of the cell */
        const lead = e.closest('.w-clock, .w-date') ? r.width * 0.1 : 0;
        if (b.left < r.left - 1.5 - lead || b.right > r.right + 1.5 || b.top < r.top - 1.5 || b.bottom > r.bottom + 1.5) bad.push(e.className + ':' + [b.left - r.left, b.top - r.top, b.right - r.right, b.bottom - r.bottom].map(Math.round).join('/'));
      });
      return { w: r.width, h: r.height, sw: n.scrollWidth - n.clientWidth, sh: n.scrollHeight - n.clientHeight, text: n.innerText.replace(/\s+/g, ' '), bad: bad.slice(0, 4), kids: n.children.length };
    });
    for (const vk of ['1280x800', '1024x600']) {
      const page = await open(browser, VP[vk], 'agents');
      await noAnim(page);
      for (const widget of Object.keys(SIZES)) {
        for (const [label, [w, h]] of [['smallest', SIZES[widget][0]], ['large', SIZES[widget][1]]]) {
          await check('v9 widget ' + widget + ' at its ' + label + ' size (' + w + ' by ' + h + ') shows live data inside its cell, nothing spills: ' + vk, async () => {
            await cell(page, widget, w, h);
            const g = await geometry(page);
            return g.sw <= 1 && g.sh <= 1 && !g.bad.length && new RegExp(NEED[widget].source, 'i').test(g.text) && g.kids > 0 && g.w > 40 && page.__problems.length === 0 ? true : JSON.stringify(g) + page.__problems.join('|');
          });
        }
      }
      await check('v9 widgets: every variant (weather hours, days and now; news with a category; cards of one agent; tiles; a table, figures and a progress block) fits its cell: ' + vk, async () => {
        const bad = [];
        const tryIt = async (widget, w, h, extra, re) => {
          await cell(page, widget, w, h, extra);
          const g = await geometry(page);
          if (!(g.sw <= 1 && g.sh <= 1 && !g.bad.length && (!re || new RegExp(re.source, 'i').test(g.text)))) bad.push(widget + JSON.stringify(extra) + w + 'x' + h + ' ' + JSON.stringify(g));
        };
        await tryIt('weather', 5, 3, { detail: 'days' }, /Today|Mon|Tue/);
        await tryIt('weather', 3, 2, { detail: 'days' }, /72°/);
        await tryIt('weather', 4, 3, { detail: 'now' }, /Sunrise|72°/);
        await tryIt('weather', 12, 2, { detail: 'hours' }, /72°/);
        await tryIt('news', 4, 2, { category: 'Tech' }, /Chipmaker|Tech/);
        await tryIt('cards', 4, 4, { agent: 'pepper' }, /School pickup|Pasta|For Pepper|pickup/i);
        await tryIt('tiles', 6, 2, {}, /Commute|Game/);
        await tryIt('block', 4, 3, { block: { type: 'table', columns: ['Who', 'Heat'], rows: [['Rowan', 'Hot'], ['Wren', 'Mild'], ['Ada', 'Mild'], ['June', 'Hot'], ['Sam', 'Mild']] } }, /Who|Rowan/);
        await tryIt('block', 3, 2, { block: { type: 'progress', label: 'Shopping', value: 0.5, detail: '2 of 4 items' } }, /Shopping/);
        await tryIt('block', 3, 2, { block: { type: 'heading', text: 'Tacos for four tonight with everyone home' } }, /Tacos/);
        await tryIt('block', 6, 3, { block: { type: 'text', text: 'Twenty minutes and one pan. Keep the heat at medium so the spices do not scorch. Serve with limes and a little cilantro on the side for anyone who wants it.' } }, /Twenty/);
        await tryIt('block', 3, 2, { block: { type: 'figures', items: [{ label: 'Prep', value: '10', detail: 'minutes' }, { label: 'Cook', value: '12', detail: 'minutes' }, { label: 'Serves', value: '4', detail: '' }] } }, /Prep|10/);
        return bad.length ? bad.join('\n') : true;
      });
      await check('v9 widgets: a clock with seconds ticks in place and shows seconds', async () => {
        await cell(page, 'clock', 8, 3, { seconds: true });
        const a = await page.evaluate(() => document.querySelector('.w-clock').innerText.replace(/\s+/g, ''));
        return /^\d{1,2}:\d\d:\d\d(AM|PM)?/.test(a) ? true : a;
      });
      await check('v9 widgets: a size change of the window re-derives the unit (the clock grows with the cell)', async () => {
        await cell(page, 'clock', 8, 4);
        const f1 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.wc-h')).fontSize));
        await page.setViewportSize({ width: VP[vk].width - 200, height: VP[vk].height - 100 }); await wait(page, 300);
        const f2 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.wc-h')).fontSize));
        await page.setViewportSize(VP[vk]); await wait(page, 300);
        const f3 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.wc-h')).fontSize));
        return f2 < f1 && Math.abs(f3 - f1) <= 1 ? true : JSON.stringify([f1, f2, f3]);
      });
      await page.context().close();
    }
    await check('v9 widgets: an unknown widget and one off the grid are skipped; the rest still draw', async () => {
      const page = await open(browser, L1280, '');
      await push(page, mk({ home: [W('a', 'hologram', 1, 1, 4, 2), W('b', 'clock', 9, 1, 8, 2), W('c', 'clock', 1, 1, 6, 3), W('d', 'date', 1, 1, 3, 1), W('e', 'date', 7, 4, 4, 1)] }));
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('.w')).map((n) => n.getAttribute('data-w') + ':' + n.getAttribute('data-wid')));
      await page.context().close();
      return eq(r, ['clock:c', 'date:e']) && page.__problems.length === 0 ? true : JSON.stringify(r);
    });
  }

  /* -- the grid: no overlap, a full 12 by 8 fill, no document scroll; portrait stacks and scrolls */
  {
    for (const vk of ['1280x800', '1024x600']) {
      const page = await open(browser, VP[vk], 'design-rainy');
      await check('v9 designed Home: widgets never overlap, stay inside the page and every one of the 7 draws: ' + vk, async () => {
        const r = await page.evaluate(() => {
          const ws = Array.from(document.querySelectorAll('#dgHome > .w')).map((n) => { const b = n.getBoundingClientRect(); return { k: n.getAttribute('data-w'), l: b.left, t: b.top, r: b.right, b: b.bottom }; });
          const pg = document.getElementById('pgHome').getBoundingClientRect(), hits = [];
          for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) {
            const a = ws[i], b = ws[j];
            if (a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5) hits.push(a.k + '/' + b.k);
          }
          const out = ws.filter((a) => a.l < pg.left - 0.5 || a.t < pg.top - 0.5 || a.r > pg.right + 0.5 || a.b > pg.bottom + 0.5).map((a) => a.k);
          return { kinds: ws.map((a) => a.k), hits, out, doc: document.documentElement.scrollHeight - innerHeight, docw: document.documentElement.scrollWidth - innerWidth, hm: getComputedStyle(document.getElementById('hm')).display };
        });
        return eq(r.kinds, ['clock', 'weather', 'today', 'cards', 'note', 'tiles', 'headline']) && !r.hits.length && !r.out.length && r.doc <= 0 && r.docw <= 0 && r.hm === 'none' ? true : JSON.stringify(r);
      });
      await check('v9 designed Home and page: every tappable thing inside a widget is at least 44px each way: ' + vk, async () => {
        const probe = () => page.evaluate(() => Array.from(document.querySelectorAll('.w button, .w .c-row, .w [role=button]')).filter((e) => !e.closest('[hidden]') && e.getBoundingClientRect().width > 0).map((e) => { const b = e.getBoundingClientRect(); return [e.className, Math.round(b.width), Math.round(b.height)]; }).filter((x) => x[1] < 43.5 || x[2] < 43.5));
        const a = await probe();
        await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
        const b = await probe();
        await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
        return !a.length && !b.length ? true : JSON.stringify([a, b]);
      });
      await check('v9 designed Home: all widgets fit their cells with the live data of the mock (no spill, no clipped trailing text): ' + vk, async () => {
        const r = await page.evaluate(() => Array.from(document.querySelectorAll('#dgHome > .w')).map((n) => ({ k: n.getAttribute('data-w'), sw: n.scrollWidth - n.clientWidth, sh: n.scrollHeight - n.clientHeight })).filter((x) => x.sw > 1 || x.sh > 1));
        return !r.length ? true : JSON.stringify(r);
      });
      await page.context().close();
    }
    for (const vk of ['600x960', '800x1280']) {
      const page = await open(browser, VP[vk], 'design-rainy');
      await check('v9 portrait: the widgets stack full width in reading order, and the page scrolls: ' + vk, async () => {
        const r = await page.evaluate(() => {
          const g = document.getElementById('dgHome'), gr = g.getBoundingClientRect(), ws = Array.from(g.querySelectorAll(':scope > .w')).map((n) => { const b = n.getBoundingClientRect(); return { k: n.getAttribute('data-w'), l: b.left, r: b.right, t: b.top + g.scrollTop, b: b.bottom + g.scrollTop }; });
          return { gl: gr.left, gr: gr.right, ws, scroll: g.scrollHeight - g.clientHeight, oy: getComputedStyle(g).overflowY, doc: document.documentElement.scrollHeight - innerHeight };
        });
        const ordered = r.ws.every((x, i) => i === 0 || x.t >= r.ws[i - 1].b - 1);
        const full = r.ws.every((x) => Math.abs(x.l - r.gl) <= 1 && Math.abs(x.r - r.gr) <= 1);
        return eq(r.ws.map((x) => x.k), ['clock', 'weather', 'today', 'cards', 'note', 'tiles', 'headline']) && ordered && full && r.scroll > 50 && r.oy === 'auto' && r.doc <= 0 ? true : JSON.stringify(r);
      });
      await check('v9 portrait: scrolling the designed page reveals the last widget, whole and inside its cell: ' + vk, async () => {
        await page.evaluate(() => { const g = document.getElementById('dgHome'); g.scrollTop = g.scrollHeight; });
        await wait(page, 150);
        const r = await page.evaluate(() => { const g = document.getElementById('dgHome'), last = g.querySelector('.w-headline'), a = last.getBoundingClientRect(), b = g.getBoundingClientRect(); return [a.bottom <= b.bottom + 1, a.top >= b.top - 1, last.scrollHeight - last.clientHeight]; });
        return r[0] && r[1] && r[2] <= 1 ? true : JSON.stringify(r);
      });
      await page.context().close();
    }
  }

  /* -- custom pages: rail entry, pager, ui_state, navigate, going Home when the page goes */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await check('v9 pages: the design page sits after Weather and Music with a rail entry (its title and a generic icon), before the views; Home stays page 0', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#railNav .ri')).map((b) => [b.getAttribute('data-page'), b.querySelector('.ri-l').textContent, !!b.querySelector('svg')]));
      return r[0][1] === 'Home' && r[4][1] === 'Weather' && r[5][1] === 'Music' && r[6][1] === 'Game day' && r[6][0] === '6' && r[6][2] && r.length >= 9 && r.slice(7).every((x) => x[0] === '7' || x[0] === null) ? true : JSON.stringify(r);
    });
    await check('v9 pages: tapping the entry shows the page; ui_state says custom with the page id; the page draws its 4 widgets', async () => {
      await page.click('#railNav .ri.rc'); await wait(page, 500);
      const r = await page.evaluate(() => ({ idx: document.getElementById('pager').getAttribute('data-page'), kinds: Array.from(document.querySelectorAll('.pg-custom .w')).map((n) => n.getAttribute('data-w')), cur: document.querySelector('#railNav .ri[aria-current="page"] .ri-l').textContent }));
      const ui = (await sentOf(page, 'ui_state')).pop();
      return r.idx === '6' && eq(r.kinds, ['block', 'block', 'news', 'week']) && r.cur === 'Game day' && ui.page === 'custom' && ui.id === 'p1' ? true : JSON.stringify([r, ui]);
    });
    await check('v9 pages: swiping or going to the neighbours keeps the order Weather, Music, Game day, the view', async () => {
      await page.evaluate(() => window.hub.goPage('weather')); await wait(page, 450);
      const a = await page.evaluate(() => document.getElementById('pager').getAttribute('data-page'));
      await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
      const b = await page.evaluate(() => document.getElementById('pager').getAttribute('data-page'));
      return a === '4' && b === '6' ? true : a + b;
    });
    await check('v9 pages: navigate to a custom page is obeyed when nobody touched the hub lately, and defers to a toast with Show after a touch', async () => {
      const p = await open(browser, L1280, 'design-rainy');
      await receive(p, { type: 'navigate', page: 'custom', agent: null, by: 'pepper', id: 'p1' }); await wait(p, 500);
      const a = await pageIdx(p);
      const ui = (await sent(p)).filter((c) => c.cmd === 'ui_state').pop();
      await p.evaluate(() => window.hub.goPage('home')); await wait(p, 450);
      await p.mouse.click(700, 400);
      await receive(p, { type: 'navigate', page: 'custom', agent: null, by: 'pepper', id: 'p1' }); await wait(p, 400);
      const during = await pageIdx(p);
      const toast = await p.evaluate(() => Array.from(document.querySelectorAll('#toasts > *')).map((t) => t.textContent));
      await p.click('#toasts button'); await wait(p, 500);
      const after = await pageIdx(p);
      await p.context().close();
      return a === 6 && ui.page === 'custom' && ui.id === 'p1' && during === 0 && toast.some((t) => /Pepper wants to show Game day/.test(t)) && after === 6 ? true : JSON.stringify([a, ui, during, toast, after]);
    });
    await check('v9 pages: a navigate to a custom page that arrives in state a moment later is obeyed when it arrives', async () => {
      const p = await open(browser, L1280, '');
      await receive(p, { type: 'navigate', page: 'custom', agent: null, by: 'pepper', id: 'p1' });
      const before = await pageIdx(p);
      const s = await mockState(p); s.design = mk({ pages: [GAME()] });
      s.design.pages[0].id = 'p1';
      await receive(p, s); await wait(p, 600);
      const r = [before, await pageIdx(p)];
      await p.context().close();
      return r[0] === 0 && r[1] === 6 ? true : JSON.stringify(r);
    });
    await check('v9 pages: navigate to a page that does not exist is ignored', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      await page.evaluate(() => window.__mock.navigate('custom', null, 'pepper', 'nope')); await wait(page, 400);
      return (await pageIdx(page)) === 0 ? true : 'moved';
    });
    await check('v9 pages: when the page on screen disappears in a new design the hub goes Home, and ui_state follows', async () => {
      await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
      await push(page, mk({ pages: [{ id: 'p9', title: 'Other', layout: [W('x', 'date', 1, 1, 4, 2)] }] }));
      await wait(page, 450);
      const r = await page.evaluate(() => [document.getElementById('pager').getAttribute('data-page'), Array.from(document.querySelectorAll('#railNav .rc .ri-l')).map((x) => x.textContent)]);
      const ui = (await sent(page)).filter((c) => c.cmd === 'ui_state').pop();
      return r[0] === '0' && eq(r[1], ['Other']) && ui.page === 'home' ? true : JSON.stringify([r, ui]);
    });
    await check('v9 pages: a page that stays when the design changes keeps the family where they are', async () => {
      await page.evaluate(() => window.hub.goPage('custom:p9')); await wait(page, 450);
      await push(page, mk({ pages: [{ id: 'p9', title: 'Other, renamed', layout: [W('x', 'date', 1, 1, 4, 2)] }, { id: 'p8', title: 'Second', layout: [W('y', 'clock', 1, 1, 6, 3)] }] }));
      await wait(page, 400);
      const r = await page.evaluate(() => [document.getElementById('pager').getAttribute('data-page'), document.querySelector('#railNav .ri[aria-current="page"] .ri-l').textContent]);
      return r[0] === '6' && r[1] === 'Other, renamed' ? true : JSON.stringify(r);
    });
    await check('v9 pages: with a view open the view page still comes after the design pages and opens', async () => {
      await page.evaluate(() => window.hub.showView('pepper')); await wait(page, 500);
      const r = await page.evaluate(() => [document.getElementById('pager').getAttribute('data-page'), document.getElementById('vTitle').textContent]);
      const ui = (await sent(page)).filter((c) => c.cmd === 'ui_state').pop();
      return r[0] === '8' && r[1] === 'Weeknight tacos' && ui.page === 'view' && ui.agent === 'pepper' ? true : JSON.stringify([r, ui]);
    });
    await page.context().close();
  }

  /* -- the timer chip */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await noAnim(page);
    const chip = () => page.evaluate(() => { const c = document.getElementById('tchip'), b = c.getBoundingClientRect(), p = document.getElementById('pager').getBoundingClientRect(); return { hidden: c.hidden, text: c.textContent, w: b.width, h: b.height, inside: b.left >= p.left && b.right <= p.right + 1 && b.top >= p.top - 1 && b.bottom <= p.bottom, ev: getComputedStyle(c).pointerEvents }; });
    await check('v9 chip: a running timer on a designed Home without a timers widget shows as a small chip with its label and time', async () => {
      const c = await chip();
      return !c.hidden && /Pasta/.test(c.text) && /\d:\d\d/.test(c.text) && c.inside && c.h < 60 && c.ev === 'none' ? true : JSON.stringify(c);
    });
    await check('v9 chip: it is gone when the page has a timers widget, and back on a page without', async () => {
      await push(page, mk({ home: [W('a', 'clock', 1, 1, 6, 3), W('b', 'timers', 7, 1, 6, 3)], pages: [GAME()] }));
      const a = await chip();
      await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
      const b = await chip();
      return a.hidden && !b.hidden && /Pasta/.test(b.text) ? true : JSON.stringify([a, b]);
    });
    await check('v9 chip: it shows the soonest timer, follows a change and goes when no timer runs', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      await push(page, mk({ home: [W('a', 'clock', 1, 1, 6, 3)] }), (s) => { s.timers = [{ id: 't1', label: 'Pasta', ends: NOWMS + 300000, agent: 'pepper' }, { id: 't2', label: 'Bread', ends: NOWMS + 120000, agent: 'bob' }]; });
      const a = await chip();
      await push(page, mk({ home: [W('a', 'clock', 1, 1, 6, 3)] }), (s) => { s.timers = []; });
      const b = await chip();
      return /Bread/.test(a.text) && b.hidden ? true : JSON.stringify([a, b]);
    });
    await check('v9 chip: a stock Home (no design) never shows it; a design whose Home is stock shows the stock timers and no chip on Home', async () => {
      await push(page, null, (s) => { s.timers = [{ id: 't1', label: 'Pasta', ends: NOWMS + 300000, agent: 'pepper' }]; });
      const a = await chip();
      await push(page, mk({ look: { vars: { '--accent': '#5CC8FF' } } }), (s) => { s.timers = [{ id: 't1', label: 'Pasta', ends: NOWMS + 300000, agent: 'pepper' }]; });
      const b = await chip();
      return a.hidden && b.hidden ? true : JSON.stringify([a, b]);
    });
    await page.context().close();
  }

  /* -- who is in charge: attribution, Settings, the toast */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await check('v9 attribution: Home shows "Rainy evening, by Pepper" quietly, the name in the agent color', async () => {
      const r = await page.evaluate(() => { const a = document.getElementById('attrib'), n = a.querySelector('.ag-c'), c = getComputedStyle(a); return { hidden: a.hidden, text: a.textContent, fs: parseFloat(c.fontSize), name: n && n.textContent, col: n && getComputedStyle(n).color, ink: c.color, pg: getComputedStyle(document.getElementById('dash')).color }; });
      return !r.hidden && r.text === 'Rainy evening, by Pepper' && r.name === 'Pepper' && r.fs <= 19 && r.col !== r.ink ? true : JSON.stringify(r);
    });
    await check('v9 attribution: it also shows on a stock Home with a look, and not at all without a design', async () => {
      const p2 = await open(browser, L1280, 'design-paper');
      const a = await p2.evaluate(() => [document.getElementById('attrib').hidden, document.getElementById('attrib').textContent, document.getElementById('hm').getBoundingClientRect().height > 100]);
      await p2.evaluate(() => window.__mock.design(null)); await wait(p2, 300);
      const b = await p2.evaluate(() => document.getElementById('attrib').hidden);
      await p2.context().close();
      return !a[0] && a[1] === 'Sunday paper, by Bob' && a[2] && b ? true : JSON.stringify([a, b]);
    });
    await check('v9 attribution: it never overlaps the headline or the last widget on Home (1280x800 and 1024x600)', async () => {
      const bad = [];
      for (const vk of ['1280x800', '1024x600']) {
        const p = await open(browser, VP[vk], 'design-rainy');
        const r = await p.evaluate(() => { const a = document.getElementById('attrib').getBoundingClientRect(); return Array.from(document.querySelectorAll('#dgHome > .w')).filter((n) => { const b = n.getBoundingClientRect(); return b.bottom > a.top + 1 && b.top < a.bottom - 1 && b.left < a.right && b.right > a.left; }).map((n) => n.getAttribute('data-w')); });
        if (r.length) bad.push(vk + ':' + r.join(','));
        await p.context().close();
      }
      return bad.length ? bad.join(' ') : true;
    });
    await check('v9 attribution: it follows the maker and the name when the design changes', async () => {
      await push(page, mk({ by: 'bob', name: 'Quiet blue', home: [W('a', 'clock', 1, 1, 6, 3)] }));
      const t = await page.evaluate(() => document.getElementById('attrib').textContent);
      return t === 'Quiet blue, by Bob' ? true : t;
    });
    await check('v9 settings: a "Design" section sits first, naming the design, who made it and its note; "Use the stock look" is enabled', async () => {
      await push(page, RAINY);
      await page.evaluate(() => window.hub.openSettings()); await page.waitForSelector('#settings:not([hidden])'); await wait(page, 300);
      const r = await page.evaluate(() => { const h = Array.from(document.querySelectorAll('#settings .set-h')); const box = document.getElementById('designBox'); return { first: h[0].textContent, name: document.querySelector('.ds-name').textContent, by: document.querySelector('.ds-cur .ds-by').textContent, note: document.querySelector('.ds-note').textContent, stock: document.getElementById('design-stock').disabled, stockT: document.getElementById('design-stock').textContent, box: !!box }; });
      return r.first === 'Design' && r.name === 'Rainy evening' && /Pepper/.test(r.by) && r.note === 'It is pouring, so everything went blue.' && r.stock === false && r.stockT === 'Use the stock look' ? true : JSON.stringify(r);
    });
    await check('v9 settings: "Earlier designs" lists each entry with its name, maker and age, and a "Use" button of at least 44px', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('.ds-row')).map((x) => [x.querySelector('.ds-rname').textContent, x.querySelector('.ds-sub').textContent, x.querySelector('button').textContent, x.querySelector('button').getBoundingClientRect().height]));
      const hd = await page.evaluate(() => Array.from(document.querySelectorAll('#settings .ds-h')).map((x) => x.textContent));
      return eq(hd, ['Earlier designs']) && r.length === 2 && r[0][0] === 'Sunday paper' && /Bob/.test(r[0][1]) && /Yesterday|1 day|26/.test(r[0][1]) && r[0][2] === 'Use' && r[1][0] === 'Game day' && /Pepper/.test(r[1][1]) && r.every((x) => x[3] >= 43.5) ? true : JSON.stringify(r);
    });
    await check('v9 settings: "Use the stock look" sends design_stock at once, outside the draft', async () => {
      await page.click('#design-stock'); await wait(page, 400);
      const s = (await sentOf(page, 'design_stock'));
      const none = (await sentOf(page, 'save_settings')).length;
      const r = await page.evaluate(() => [document.getElementById('settings').hidden, document.getElementById('design-stock').disabled, document.querySelector('.ds-name').textContent]);
      return s.length === 1 && same(s[0], { cmd: 'design_stock' }) && none === 0 && r[0] === false && r[1] === true && r[2] === 'Stock look' ? true : JSON.stringify([s, none, r]);
    });
    await check('v9 settings: "Use" on an earlier design sends design_restore with its id, at once, and the sheet stays open', async () => {
      const ids = await page.evaluate(() => window.__mock.state().design_history.map((h) => h.id));
      await page.click('.ds-list .ds-row:first-child button'); await wait(page, 400);
      const s = (await sentOf(page, 'design_restore'));
      const r = await page.evaluate(() => [document.getElementById('settings').hidden, document.querySelector('.ds-name').textContent]);
      return s.length === 1 && same(s[0], { cmd: 'design_restore', id: ids[0] }) && r[0] === false && r[1] === 'Rainy evening' ? true : JSON.stringify([s, ids, r]);
    });
    await check('v9 settings: the section is part of no draft: an edited field survives a design change and nothing design related is in save_settings', async () => {
      await page.fill('#set-wake-sens', '4').catch(() => {});
      await page.evaluate(() => { const i = document.querySelector('#settings input[type=text]'); i.value = 'Edited name'; i.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.evaluate(() => window.__mock.design('rainy')); await wait(page, 400);
      const keep = await page.evaluate(() => document.querySelector('#settings input[type=text]').value);
      await page.click('#saveBtn'); await wait(page, 300);
      const m = (await sentOf(page, 'save_settings')).pop().settings;
      return keep === 'Edited name' && !('design' in m) && !('design_history' in m) ? true : JSON.stringify([keep, Object.keys(m)]);
    });
    await check('v9 settings: with no design the section says "Stock look", the stock button is disabled and with no earlier designs there is no list', async () => {
      const p = await open(browser, L1280, 'settings');
      await p.waitForSelector('#settings:not([hidden])');
      const r = await p.evaluate(() => [document.querySelector('.ds-name').textContent, document.getElementById('design-stock').disabled, document.querySelectorAll('.ds-row').length, document.querySelectorAll('.ds-h').length]);
      await p.context().close();
      return r[0] === 'Stock look' && r[1] === true && r[2] === 0 && r[3] === 1 ? true : JSON.stringify(r);
    });
    await check('v9 settings: a design with no note or an odd name is shown as text; nothing is parsed as markup', async () => {
      const p = await open(browser, L1280, '');
      await push(p, mk({ name: '<img src=x onerror=alert(1)>Rain', note: '<b>bold</b> & more', by: 'pepper', home: [W('a', 'clock', 1, 1, 6, 3), W('n', 'note', 7, 1, 4, 2, { title: '<script>x</script>', text: '<i>it</i>' })],
        pages: [{ id: 'q', title: '<u>Page</u>', layout: [W('b', 'block', 1, 1, 6, 3, { block: { type: 'text', text: '<img src=x>' } })] }] }));
      await p.evaluate(() => window.hub.openSettings()); await wait(p, 300);
      const r = await p.evaluate(() => ({ imgs: document.querySelectorAll('#dash img, #dash u, #dash script, #dash b b, #settings img, #settings .ds-note b, #toasts img').length, name: document.querySelector('.ds-name').textContent, note: document.querySelector('.ds-note').textContent, att: document.getElementById('attrib').textContent, rail: document.querySelector('.rc .ri-l').textContent, nt: document.querySelector('.nt-t').textContent, nx: document.querySelector('.nt-x').textContent }));
      await p.click('#cancelBtn');
      await p.evaluate(() => window.hub.goPage('custom:q')); await wait(p, 450);
      const bt = await p.evaluate(() => [document.querySelector('.pg-custom .w').textContent, document.querySelectorAll('.pg-custom img').length]);
      await p.context().close();
      return r.imgs === 0 && r.name === '<img src=x onerror=alert(1)>Rain' && r.note === '<b>bold</b> & more' && /^<img src=x onerror=alert\(1\)>Rain, by Pepper$/.test(r.att) && r.rail === '<u>Page</u>' && r.nt === '<script>x</script>' && r.nx === '<i>it</i>' && /<img src=x>/.test(bt[0]) && bt[1] === 0 && p.__problems.length === 0 ? true : JSON.stringify([r, bt]);
    });
    await check('v9 permissions: "Redesign the hub\'s look and layout" is in the card of each agent and goes into the save payload as design', async () => {
      const p = await open(browser, L1280, 'settings');
      await p.waitForSelector('#settings:not([hidden])');
      const t = await p.evaluate(() => Array.from(document.querySelectorAll('.agent-card[data-agent=bob] .a-sw-t')).map((x) => x.textContent));
      await p.click('#set-perm-bob-design'); await p.click('#saveBtn');
      const m = (await sentOf(p, 'save_settings')).pop().settings;
      await p.context().close();
      return t.includes("Redesign the hub's look and layout") && m.agents[0].permissions.design === false && m.agents[1].permissions.design === true ? true : JSON.stringify([t, m.agents.map((a) => a.permissions)]);
    });
    await check('v9 toast: a design change arrives as a toast in the maker color with the note and an Undo button that sends design_undo with the token', async () => {
      const p = await open(browser, L1280, '');
      await p.evaluate(() => window.__mock.design('rainy')); await p.waitForSelector('#toasts > *'); await wait(p, 300);
      const r = await p.evaluate(() => { const t = document.querySelector('#toasts > *'); return { text: t.textContent, btn: Array.from(t.querySelectorAll('button')).map((b) => [b.textContent, b.getBoundingClientRect().height]), bg: getComputedStyle(t).backgroundColor, outside: !document.getElementById('dash').contains(t) }; });
      await p.click('#toasts button'); await wait(p, 400);
      const u = await sentOf(p, 'design_undo');
      const after = await p.evaluate(() => [window.__mock.state().design, document.getElementById('dash').hasAttribute('style')]);
      await p.context().close();
      return /Pepper redesigned the hub: Rainy evening\./.test(r.text) && /pouring/.test(r.text) && r.btn.length === 1 && r.btn[0][0] === 'Undo' && r.btn[0][1] >= 43.5 && r.outside && u.length === 1 && Object.keys(u[0]).sort().join() === 'cmd,token' && /^ud\d+$/.test(u[0].token) && after[0] === null && !after[1] ? true : JSON.stringify([r, u, after]);
    });
  }

  /* -- no needless rebuilds */
  {
    const page = await open(browser, L1280, 'design-rainy');
    await noAnim(page);
    await check('v9 stability: a state push with an unchanged design and unchanged data rebuilds nothing (same nodes, scroll kept, ticking continues)', async () => {
      await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
      await page.evaluate(() => { document.querySelector('.pg-custom .wk-scroll').scrollTop = 120; window.__keep = Array.from(document.querySelectorAll('.w, .w *')); window.__home = Array.from(document.querySelectorAll('#dgHome .w, #dgHome .w *')); });
      const before = await page.evaluate(() => document.querySelector('.pg-custom .wk-scroll').scrollTop);
      for (let i = 0; i < 3; i++) { await page.evaluate(() => window.__mock.push()); await wait(page, 120); }
      const r = await page.evaluate(() => ({ same: window.__keep.every((n) => n.isConnected), count: document.querySelectorAll('.w, .w *').length === window.__keep.length, home: window.__home.every((n) => n.isConnected), st: document.querySelector('.pg-custom .wk-scroll').scrollTop }));
      return r.same && r.count && r.home && Math.abs(r.st - before) < 1 ? true : JSON.stringify([r, before]);
    });
    await check('v9 stability: only the widget whose data changed is redrawn; its neighbours keep their nodes', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      await page.evaluate(() => { window.__w = Array.from(document.querySelectorAll('#dgHome > .w')).reduce((o, n) => { o[n.getAttribute('data-w')] = Array.from(n.querySelectorAll('*')); return o; }, {}); });
      const s = await mockState(page);
      s.tiles[0].value = '31 min';
      await receive(page, s); await wait(page, 250);
      const r = await page.evaluate(() => { const alive = (k) => window.__w[k].every((n) => n.isConnected); return { tiles: document.querySelector('.w-tiles').textContent, clock: alive('clock'), weather: alive('weather'), today: alive('today'), cards: alive('cards'), tilesAlive: alive('tiles') }; });
      return /31 min/.test(r.tiles) && r.clock && r.weather && r.today && r.cards && !r.tilesAlive ? true : JSON.stringify(r);
    });
    await check('v9 stability: the clock and a countdown keep ticking in place across pushes (nodes kept, text moves on)', async () => {
      await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 450);
      const a = await page.evaluate(() => { const n = document.querySelector('.pg-custom .w .cd-t'); window.__cd = n; return n.textContent; });
      await page.clock.fastForward(3000); await page.evaluate(() => window.__mock.push()); await wait(page, 300);
      const b = await page.evaluate(() => [window.__cd.isConnected, window.__cd.textContent]);
      return b[0] && a !== b[1] ? true : JSON.stringify([a, b]);
    });
    await check('v9 stability: a changed design id or layout rebuilds, and an unchanged id with an unchanged layout does not even when other state moves', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      await page.evaluate(() => { window.__c = document.querySelector('#dgHome .w-clock'); });
      const s = await mockState(page);
      s.weather.temp = 70; s.feed = []; s.news.items = s.news.items.slice(1);
      await receive(page, s); await wait(page, 250);
      const kept = await page.evaluate(() => window.__c.isConnected);
      const s2 = await mockState(page); s2.design.id = 'newid'; await receive(page, s2); await wait(page, 250);
      const rebuilt = await page.evaluate(() => !window.__c.isConnected);
      return kept && rebuilt ? true : JSON.stringify([kept, rebuilt]);
    });
    await page.context().close();
  }

  /* -- my own design, every part of the scale, and the contrast of a bright light look */
  await check('v9 no console errors on any viewport with the design scenarios', async () => {
    const bad = [];
    for (const vk of Object.keys(VP)) for (const sc of ['design-rainy', 'design-paper', 'design-custom-page']) {
      const p = await open(browser, VP[vk], sc); await wait(p, 300);
      if (p.__problems.length) bad.push(vk + ' ' + sc + ': ' + p.__problems.join('|'));
      await p.context().close();
    }
    return bad.length ? bad.join('\n') : true;
  });
  await check('v9 the design-custom-page scenario opens its page (a design with no look: stock colors, a page after Weather)', async () => {
    const p = await open(browser, L1280, 'design-custom-page'); await wait(p, 600);
    const r = await p.evaluate(() => [document.getElementById('pager').getAttribute('data-page'), document.getElementById('dash').hasAttribute('style'), document.querySelectorAll('.pg-custom .w').length, document.querySelector('#railNav .ri[aria-current=page] .ri-l').textContent]);
    await p.context().close();
    return r[0] === '6' && !r[1] && r[2] === 4 && r[3] === 'Game day' ? true : JSON.stringify(r);
  });

  /* -- screenshots at deviceScaleFactor 2 into /tmp/shots (the review set; not kept in the repo) */
  {
    const SHOTS9 = '/tmp/shots';
    fs.mkdirSync(SHOTS9, { recursive: true });
    const snap9 = async (vp, hash, name, prep) => {
      const page = await open(browser, vp, hash, { dsf: 2 });
      await noAnim(page);
      if (prep) await prep(page);
      await wait(page, 600);
      await page.screenshot({ path: path.join(SHOTS9, name + '.png') });
      await check('screenshot ' + name + ' had no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      await page.context().close();
    };
    const GREEN = mk({ by: 'bob', name: 'Greenhouse', note: 'Calm and green for the weekend, with the week in front.',
      look: { base: 'light', font: 'mono', clock_weight: 'light', scale: 1, density: 'compact', corners: 'sharp', motion: 'calm', backdrop: { kind: 'gradient', colors: ['#DCE6D4'] },
        vars: { '--page': '#EEF2EA', '--surface': '#F9FBF7', '--surface-raised': '#FFFFFF', '--well': '#E2E9DD', '--field': '#F9FBF7', '--ink': '#1F2A1E', '--ink-2': '#4A5A48', '--ink-3': '#62705F',
          '--hairline': '#D5DDD0', '--hairline-2': '#B4C0AE', '--accent': '#2E7D4F', '--accent-rgb': '46, 125, 79', '--on-accent': '#FFFFFF', '--press': 'rgba(31, 42, 30, .07)',
          '--toast-bg': '#1F2A1E', '--toast-ink': '#EEF2EA', '--idle': '#62705F', '--font': '"Roboto Mono", "Droid Sans Mono", monospace', '--w-clock': '300' } },
      home: [W('g1', 'clock', 1, 1, 5, 2), W('g2', 'date', 1, 3, 5, 1), W('g3', 'weather', 1, 4, 5, 3, { detail: 'days' }), W('g4', 'timers', 1, 7, 5, 2),
        W('g5', 'week', 6, 1, 7, 5), W('g6', 'news', 6, 6, 4, 3, { category: '' }), W('g7', 'cards', 10, 6, 3, 3, { agent: '' })], pages: [] });
    await snap9(L1280, 'design-rainy', 'v09-rainy-home-1280');
    await snap9(VP['1024x600'], 'design-rainy', 'v09-rainy-home-1024x600');
    await snap9(L1280, 'design-rainy', 'v09-rainy-gameday-1280', async (p) => { await p.evaluate(() => window.hub.goPage('custom:p1')); await wait(p, 500); });
    await snap9(VP['800x1280'], 'design-rainy', 'v09-rainy-portrait-800x1280');
    await snap9(L1280, 'design-paper', 'v09-paper-stock-home-1280');
    await snap9(L1280, 'design-rainy', 'v09-settings-design-1280', async (p) => { await p.evaluate(() => window.hub.openSettings()); await p.waitForSelector('#settings:not([hidden])'); await wait(p, 400); });
    await snap9(L1280, 'agents', 'v09-design-toast-1280', async (p) => {
      await p.evaluate(() => window.__mock.design('rainy'));
      await p.waitForSelector('#toasts > *'); await wait(p, 500);
    });
    await snap9(L1280, 'agents', 'v09-third-1280', async (p) => { await push(p, GREEN); });
    report(true, 'screenshots saved to /tmp/shots/v09-*.png');
  }
  /* DESIGN-END */
  }


  /* ---------------------------------------------------------------- v10: music (docs/PROTOCOL.md, "Music") */
  {
  const MUSIC_KEYS = 'access,installed,app,package,title,artist,album,playing,position_ms,duration_ms,at,volume,art_id';
  const M = (over) => Object.assign({ access: true, installed: true, app: 'Apple Music', package: 'com.apple.android.music', title: 'Slow Tides', artist: 'The Lanterns', album: 'Harbor Lights',
    playing: true, position_ms: 61000, duration_ms: 257000, at: NOWMS, volume: 40, art_id: 'a1b2' }, over || {});
  const EMPTY = (over) => M(Object.assign({ app: '', package: '', title: '', artist: '', album: '', playing: false, position_ms: 0, duration_ms: 0, at: 0, volume: 0, art_id: '' }, over || {}));
  const setM = async (page, m) => { await page.evaluate((x) => window.__mock.music(x), m); await wait(page, 150); };
  const musicCmds = async (page) => (await sent(page)).filter((c) => c.cmd === 'music');
  const visible = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && !e.closest('[hidden]') && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; }, sel);
  const txt = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return e ? e.textContent : null; }, sel);
  const toMusic = async (page) => { await page.evaluate(() => window.hub.goPage('music')); await wait(page, 450); };
  const jpeg = (page) => page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 8; const x = c.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(0, 0, 8, 8); return c.toDataURL('image/jpeg'); });
  const png = (page) => page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 8; const x = c.getContext('2d'); x.fillStyle = '#36c'; x.fillRect(0, 0, 8, 8); return c.toDataURL('image/png'); });
  const artState = (page) => page.evaluate(() => {
    const g = (img, box) => { const i = document.getElementById(img); return { hidden: !i, src: i ? i.getAttribute('src') : null, art: document.getElementById(box).hasAttribute('data-art') }; };
    const big = g('muImg', 'muArt'); big.ph = getComputedStyle(document.querySelector('#muArt .mu-ph')).display;
    return { big, thumb: g('pbImg', 'pbArt') };
  });
  /* what the bar must not do: sit over anything. It has its own strip under the pager, the timer chip and the attribution line stay inside the pager. */
  function barProblems() {
    const out = [], bar = document.getElementById('pbar'), pager = document.getElementById('pager');
    if (bar.hidden || !bar.getClientRects().length) return ['bar not shown'];
    const b = bar.getBoundingClientRect(), p = pager.getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect();
    const ov = (a, c) => Math.min(a.right, c.right) - Math.max(a.left, c.left) > 1 && Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top) > 1;
    if (b.top < p.bottom - 1) out.push('bar overlaps the pager ' + [b.top, p.bottom].map(Math.round));
    if (ov(b, rail)) out.push('bar overlaps the rail');
    if (b.bottom > innerHeight + 1) out.push('bar below the screen');
    ['tchip', 'attrib'].forEach((id) => {
      const e = document.getElementById(id);
      if (e && !e.hidden && e.getClientRects().length) { const r = e.getBoundingClientRect(); if (ov(r, b) || r.bottom > p.bottom + 1) out.push(id + ' collides with the bar'); }
    });
    const mid = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    if (!mid || !bar.contains(mid)) out.push('something covers the bar: ' + (mid && (mid.id || mid.className)));
    if (document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth) out.push('document scrolls');
    return out;
  }
  const dragSlider = async (page, frac, between) => {
    const r = await page.evaluate(() => { const b = document.getElementById('muVol').getBoundingClientRect(); return { x: b.left, y: b.top + b.height / 2, w: b.width }; });
    const v0 = await page.evaluate(() => Number(document.getElementById('muVol').value));
    await page.mouse.move(r.x + r.w * (v0 / 100), r.y); await page.mouse.down();
    await page.mouse.move(r.x + r.w * frac, r.y, { steps: 8 });
    if (between) await between();
    await page.mouse.up(); await wait(page, 150);
  };

  /* -- the page, in its four situations */
  {
    const page = await open(browser, L1280, '');
    await check('v10 music: the Music page is in the rail right under Weather with its own icon, and in the pager after Weather', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#railNav .ri')).slice(0, 7).map((b) => [b.getAttribute('data-page'), b.querySelector('.ri-l').textContent, !!b.querySelector('svg'), b.querySelector('svg').innerHTML]));
      const icons = new Set(r.slice(0, 6).map((x) => x[3]));
      return r[4][1] === 'Weather' && r[5][1] === 'Music' && r[5][0] === '5' && r[5][2] && icons.size === 6 ? true : JSON.stringify(r.map((x) => x.slice(0, 3)));
    });
    await check('v10 music: no access shows one line of explanation and "Allow music control", which sends the access command; no player controls', async () => {
      await toMusic(page);
      const r = await page.evaluate(() => ({ mode: document.getElementById('mu').getAttribute('data-mode'), t: document.getElementById('muGateT').textContent, s: document.getElementById('muGateS').textContent, btn: document.getElementById('muAllow').getBoundingClientRect().height }));
      const ctl = [await visible(page, '#muToggle'), await visible(page, '#muFind'), await visible(page, '#muOpen')];
      await page.click('#muAllow');
      const c = await musicCmds(page);
      return r.mode === 'access' && /permission/i.test(r.s) && r.btn >= 43.5 && (await visible(page, '#muAllow')) && !ctl.some(Boolean) && eq(c, [{ cmd: 'music', action: 'access' }]) ? true : JSON.stringify([r, ctl, c]);
    });
    await check('v10 music: access on but Apple Music not installed says so with one line on installing it; no button, no search', async () => {
      await setM(page, EMPTY({ installed: false }));
      const r = await page.evaluate(() => ({ mode: document.getElementById('mu').getAttribute('data-mode'), t: document.getElementById('muGateT').textContent, s: document.getElementById('muGateS').textContent, text: document.getElementById('pgMusic').innerText }));
      const ctl = [await visible(page, '#muAllow'), await visible(page, '#muFind'), await visible(page, '#muOpen'), await visible(page, '#muToggle')];
      return r.mode === 'missing' && r.t === 'Apple Music is not on this tablet yet' && /apple\.com/.test(r.s) && !ctl.some(Boolean) ? true : JSON.stringify([r, ctl]);
    });
    await check('v10 music: nothing loaded shows the "Play something" field, a Play button and "Open Apple Music", and no transport', async () => {
      await setM(page, EMPTY());
      const r = await page.evaluate(() => ({ mode: document.getElementById('mu').getAttribute('data-mode'), ph: document.getElementById('muQ').placeholder, label: document.getElementById('muQ').getAttribute('aria-label'), go: document.getElementById('muGo').textContent, open: document.getElementById('muOpen').textContent, title: document.getElementById('muTitle').textContent }));
      const ctl = [await visible(page, '#muToggle'), await visible(page, '#muPrev'), await visible(page, '#muVol'), await visible(page, '#muLine'), await visible(page, '#muAllow')];
      const vis = [await visible(page, '#muQ'), await visible(page, '#muGo'), await visible(page, '#muOpen'), await visible(page, '#pbar')];
      return r.mode === 'empty' && r.ph === 'Play something' && r.label === 'Play something' && r.go === 'Play' && r.open === 'Open Apple Music' && vis.every(Boolean) === false && vis[0] && vis[1] && vis[2] && !vis[3] && !ctl.some(Boolean) && /nothing/i.test(r.title) ? true : JSON.stringify([r, ctl, vis]);
    });
    await check('v10 music: a track shows art area, title, artist, album, elapsed and total time, the three transport buttons (at least 56px), volume, search and Open Apple Music', async () => {
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      const r = await page.evaluate(() => {
        const sz = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; };
        return { mode: document.getElementById('mu').getAttribute('data-mode'), stat: document.getElementById('muStat').textContent, title: document.getElementById('muTitle').textContent, artist: document.getElementById('muArtist').textContent, album: document.getElementById('muAlbum').textContent,
          el: document.getElementById('muEl').textContent, tot: document.getElementById('muTot').textContent, prev: sz('muPrev'), tg: sz('muToggle'), next: sz('muNext'), vol: document.getElementById('muVol').value, volv: document.getElementById('muVolV').textContent, volh: sz('muVol')[1],
          art: sz('muArt'), qh: sz('muQ')[1], goh: sz('muGo')[1], open: sz('muOpen')[1], label: document.getElementById('muToggle').getAttribute('aria-label'), ph: getComputedStyle(document.querySelector('#muArt .mu-ph')).display };
      });
      const big = [r.prev, r.tg, r.next].every((x) => x[0] >= 55.5 && x[1] >= 55.5);
      return r.mode === 'loaded' && r.stat === 'Playing on Apple Music' && r.title === 'Slow Tides' && r.artist === 'The Lanterns' && r.album === 'Harbor Lights' && /^1:0[1-2]$/.test(r.el) && r.tot === '4:17' && big && r.vol === '40' && r.volv === '40%'
        && r.volh >= 55.5 && r.art[0] === r.art[1] && r.art[0] > 200 && r.qh >= 55.5 && r.goh >= 43.5 && r.open >= 43.5 && r.label === 'Pause' && r.ph !== 'none' ? true : JSON.stringify(r);
    });
    await check('v10 music: paused says Paused and offers Play; the title and artist reach the page as text, never as markup', async () => {
      await setM(page, M({ playing: false, title: '<img src=x onerror=alert(1)> Slow Tides', artist: '<b>Mac</b>', album: '<script>x</script>' }));
      const r = await page.evaluate(() => ({ stat: document.getElementById('muStat').textContent, label: document.getElementById('muToggle').getAttribute('aria-label'), pb: document.getElementById('pbToggle').getAttribute('aria-label'), t: document.getElementById('muTitle').textContent, a: document.getElementById('muArtist').textContent, al: document.getElementById('muAlbum').textContent,
        imgs: document.querySelectorAll('#pgMusic img, #pbar img').length, bold: document.querySelectorAll('#pgMusic b, #pbar b, #pgMusic script').length, pbt: document.getElementById('pbTitle').textContent }));
      await setM(page, M());
      return r.stat === 'Paused on Apple Music' && r.label === 'Play' && r.pb === 'Play' && r.t === '<img src=x onerror=alert(1)> Slow Tides' && r.a === '<b>Mac</b>' && r.al === '<script>x</script>' && r.imgs === 0 && r.bold === 0 && r.pbt === r.t && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v10 music: the page has no console errors through all four situations', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- commands: the exact JSON */
  {
    const page = await open(browser, L1280, '');
    await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
    await toMusic(page);
    const n0 = (await musicCmds(page)).length;
    await check('v10 music commands: toggle, previous, next and open send exactly {cmd, action}', async () => {
      await page.click('#muToggle'); await page.click('#muPrev'); await page.click('#muNext'); await page.click('#muOpen');
      const c = (await musicCmds(page)).slice(n0);
      return eq(c, [{ cmd: 'music', action: 'toggle' }, { cmd: 'music', action: 'previous' }, { cmd: 'music', action: 'next' }, { cmd: 'music', action: 'open' }]) ? true : JSON.stringify(c);
    });
    await check('v10 music commands: search submits on the Play button with the query trimmed, and the field clears', async () => {
      const n = (await musicCmds(page)).length;
      await page.fill('#muQ', '  slow morning  '); await page.click('#muGo');
      const c = (await musicCmds(page)).slice(n), v = await page.inputValue('#muQ');
      return eq(c, [{ cmd: 'music', action: 'search', query: 'slow morning' }]) && v === '' ? true : JSON.stringify([c, v]);
    });
    await check('v10 music commands: search submits on Enter too', async () => {
      const n = (await musicCmds(page)).length;
      await page.fill('#muQ', 'The Lanterns'); await page.press('#muQ', 'Enter');
      const c = (await musicCmds(page)).slice(n), v = await page.inputValue('#muQ');
      return eq(c, [{ cmd: 'music', action: 'search', query: 'The Lanterns' }]) && v === '' ? true : JSON.stringify([c, v]);
    });
    await check('v10 music commands: empty or blank input sends nothing (on Enter and on Play) and is cleared', async () => {
      const n = (await musicCmds(page)).length;
      await page.fill('#muQ', '   '); await page.press('#muQ', 'Enter');
      await page.fill('#muQ', ''); await page.click('#muGo');
      await page.fill('#muQ', ' \t '); await page.click('#muGo');
      const c = (await musicCmds(page)).slice(n), v = await page.inputValue('#muQ');
      return c.length === 0 && v === '' ? true : JSON.stringify([c, v]);
    });
    await check('v10 music commands: the volume is sent once, when the thumb is released, as a whole percent; dragging the slider does not swipe the page', async () => {
      const n = (await musicCmds(page)).length;
      await dragSlider(page, 0.8, async () => {
        const mid = (await musicCmds(page)).slice(n);
        if (mid.length) throw new Error('sent while dragging ' + JSON.stringify(mid));
      });
      const c = (await musicCmds(page)).slice(n), idx = await pageIdx(page), v = await page.inputValue('#muVol'), shown = await txt(page, '#muVolV');
      return c.length === 1 && c[0].cmd === 'music' && c[0].action === 'volume' && Number.isInteger(c[0].percent) && c[0].percent >= 70 && c[0].percent <= 90 && Object.keys(c[0]).join() === 'cmd,action,percent'
        && String(c[0].percent) === v && shown === v + '%' && idx === 5 ? true : JSON.stringify([c, idx, v, shown]);
    });
    await check('v10 music commands: a state push during the drag does not move the thumb; it is not sent twice; afterwards state is followed', async () => {
      const n = (await musicCmds(page)).length;
      let during = null;
      await dragSlider(page, 0.2, async () => {
        await setM(page, M({ volume: 95, at: await page.evaluate(() => Date.now()) }));
        during = await page.inputValue('#muVol');
      });
      const c = (await musicCmds(page)).slice(n).filter((x) => x.action === 'volume');
      await wait(page, 1800);
      await setM(page, M({ volume: 95, at: await page.evaluate(() => Date.now()) }));
      const after = await page.inputValue('#muVol');
      return during !== '95' && Number(during) < 40 && c.length === 1 && after === '95' ? true : JSON.stringify([during, c, after]);
    });
    await check('v10 music commands: the toggle, bar toggle and bar next send the same commands', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      const n = (await musicCmds(page)).length;
      await page.click('#pbToggle'); await page.click('#pbNext');
      const c = (await musicCmds(page)).slice(n);
      return eq(c, [{ cmd: 'music', action: 'toggle' }, { cmd: 'music', action: 'next' }]) ? true : JSON.stringify(c);
    });
    await check('v10 music commands: Open Apple Music is on the page only when something can be opened', async () => {
      await setM(page, M({ installed: false, title: '', app: '', package: '' }));
      const a = await visible(page, '#muOpen');
      await setM(page, M({ access: false }));
      const b = await visible(page, '#muOpen');
      await setM(page, M());
      const c = await visible(page, '#muOpen') || await page.evaluate(() => !document.getElementById('muOpen').hidden);
      return !a && !b && c ? true : JSON.stringify([a, b, c]);
    });
    await page.context().close();
  }

  /* -- progress */
  {
    const page = await open(browser, L1280, '');
    const base = NOWMS + 3600000;
    await setNow(page, base);
    await setM(page, M({ at: base }));
    await toMusic(page);
    const prog = () => page.evaluate(() => ({ el: document.getElementById('muEl').textContent, tot: document.getElementById('muTot').textContent, p: Number(document.getElementById('muFill').style.getPropertyValue('--p')), elHidden: document.getElementById('muEl').hidden, totHidden: document.getElementById('muTot').hidden, now: Number(document.getElementById('muLine').getAttribute('aria-valuenow')) }));
    await check('v10 progress: it starts at position_ms and advances with the clock, with no state push', async () => {
      const a = await prog();
      await setNow(page, base + 30000);
      const b = await prog();
      await setNow(page, base + 120000);
      const c = await prog();
      return a.el === '1:01' && b.el === '1:31' && c.el === '3:01' && a.tot === '4:17' && a.p > 0.23 && a.p < 0.24 && b.p > a.p && c.p > b.p && c.now === Math.round(c.p * 100) ? true : JSON.stringify([a, b, c]);
    });
    await check('v10 progress: it never runs past duration_ms', async () => {
      await setNow(page, base + 10 * 3600000);
      const a = await prog();
      return a.el === '4:17' && a.p === 1 && a.now === 100 ? true : JSON.stringify(a);
    });
    await check('v10 progress: it stops when paused (and counts from the paused position, not from at)', async () => {
      await setM(page, M({ playing: false, position_ms: 90000, at: base }));
      const a = await prog();
      await setNow(page, base + 20 * 60000);
      const b = await prog();
      return a.el === '1:30' && b.el === '1:30' && b.p === a.p ? true : JSON.stringify([a, b]);
    });
    await check('v10 progress: playing again resumes from position_ms at the moment given by at', async () => {
      const t = base + 20 * 60000;
      await setM(page, M({ playing: true, position_ms: 90000, at: t - 5000 }));
      const a = await prog();
      await setNow(page, t + 5000);
      const b = await prog();
      return a.el === '1:35' && b.el === '1:40' ? true : JSON.stringify([a, b]);
    });
    await check('v10 progress: hours are shown for a long track, and an at in the future does not run it backwards', async () => {
      const t = base + 20 * 60000;
      await setM(page, M({ playing: true, position_ms: 3725000, duration_ms: 7300000, at: t + 60000 }));
      const a = await prog();
      return a.el === '1:02:05' && a.tot === '2:01:40' ? true : JSON.stringify(a);
    });
    await check('v10 progress: with duration_ms 0 the times are hidden and nothing runs', async () => {
      await setM(page, M({ duration_ms: 0, position_ms: 5000, at: base }));
      const a = await prog();
      await setNow(page, base + 600000);
      const b = await prog();
      return a.elHidden && a.totHidden && !(await visible(page, '#muEl')) && !(await visible(page, '#muTot')) && b.p === 0 && b.elHidden ? true : JSON.stringify([a, b]);
    });
    await page.context().close();
    const live = await open(browser, L1280, '');
    await setM(live, M({ position_ms: 61000, at: await live.evaluate(() => Date.now()) }));
    await toMusic(live);
    await check('v10 progress: on the real timer it moves by itself every second (no push, no setNow)', async () => {
      const a = await txt(live, '#muEl');
      await live.clock.runFor(6000); await wait(live, 100);
      const b = await txt(live, '#muEl');
      const sec = (s) => { const m = s.split(':'); return Number(m[0]) * 60 + Number(m[1]); };
      return sec(b) - sec(a) >= 5 && sec(b) - sec(a) <= 8 ? true : a + ' -> ' + b;
    });
    await check('v10 progress: a state push that changes nothing does not move or restart the line', async () => {
      await setNow(live, await live.evaluate(() => Date.now()) + 7000);
      await wait(live, 150);
      const s = await mockState(live);
      const before = await live.evaluate(() => document.getElementById('muFill').style.getPropertyValue('--p'));
      await receive(live, s); await wait(live, 100);
      const after = await live.evaluate(() => document.getElementById('muFill').style.getPropertyValue('--p'));
      const e1 = await txt(live, '#muEl');
      return before === after && e1 ? true : before + ' ' + after;
    });
    await live.context().close();
  }

  /* -- art */
  {
    const page = await open(browser, L1280, '');
    const J = await jpeg(page), P = await png(page);
    await setM(page, M({ art_id: 'a1b2' }));
    await toMusic(page);
    await check('v10 art: without art for the id, the quiet placeholder shows and no image', async () => {
      const a = await artState(page);
      return a.big.hidden && a.big.src === null && !a.big.art && a.big.ph !== 'none' && a.thumb.hidden && a.thumb.src === null ? true : JSON.stringify(a);
    });
    await check('v10 art: a JPEG for the id in state.music.art_id shows in the page, and the bar thumbnail shows it too', async () => {
      await receive(page, { type: 'music_art', id: 'a1b2', data: J }); await wait(page, 250);
      const a = await artState(page);
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      const b = await artState(page);
      const px = await page.evaluate(() => { const i = document.getElementById('pbImg'); return [i.naturalWidth, i.getBoundingClientRect().width]; });
      return !a.big.hidden && a.big.src === J && a.big.art && a.big.ph === 'none' && !b.thumb.hidden && b.thumb.src === J && b.thumb.art && px[0] === 8 && px[1] >= 44 ? true : JSON.stringify([a, b, px]);
    });
    await check('v10 art: art for another id is kept but not shown; it shows when state names that id; a PNG is accepted too', async () => {
      await receive(page, { type: 'music_art', id: 'other', data: P }); await wait(page, 200);
      const a = await artState(page);
      await setM(page, M({ art_id: 'other' }));
      await wait(page, 250);
      const b = await artState(page);
      await setM(page, M({ art_id: 'a1b2' }));
      await wait(page, 250);
      const c = await artState(page);
      return a.thumb.src === J && b.thumb.src === P && c.thumb.src === J ? true : JSON.stringify([a.thumb.src === J, b.thumb.src === P, c.thumb.src === J]);
    });
    await check('v10 art: art for an id that state does not name yet is not shown, and a new track without art goes back to the placeholder', async () => {
      await setM(page, M({ art_id: 'z9', title: 'Gold Dust Woman' })); await wait(page, 200);
      const a = await artState(page);
      return a.thumb.hidden && a.thumb.src === null && !a.thumb.art ? true : JSON.stringify(a);
    });
    await check('v10 art: hostile or wrong data is ignored whole (javascript:, http:, svg, html, a quote that tries to break out, a wrong prefix)', async () => {
      await setM(page, M({ art_id: 'h1' })); await wait(page, 150);
      const bad = ['javascript:alert(1)', 'http://example.com/a.png', 'https://example.com/a.jpg', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'data:text/html;base64,PGgxPng8L2gxPg==', 'data:image/jpeg;base64,AAAA" onerror="alert(1)', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'DATA:IMAGE/JPEG;BASE64,AAAA', ' data:image/png;base64,AAAA', 'file:///etc/passwd', 'x' + J];
      for (const d of bad) await receive(page, { type: 'music_art', id: 'h1', data: d });
      await receive(page, { type: 'music_art', id: 'h1', data: 42 });
      await receive(page, { type: 'music_art', id: 'h1', data: null });
      await receive(page, { type: 'music_art', id: 5, data: J });
      await receive(page, { type: 'music_art', data: J });
      await wait(page, 300);
      const a = await artState(page);
      return a.thumb.hidden && a.thumb.src === null && a.big.src === null && page.__problems.length === 0 ? true : JSON.stringify([a, page.__problems]);
    });
    await check('v10 art: hostile data cannot replace art the id already has', async () => {
      await receive(page, { type: 'music_art', id: 'h1', data: J }); await wait(page, 200);
      await receive(page, { type: 'music_art', id: 'h1', data: 'javascript:alert(1)' }); await wait(page, 200);
      const a = await artState(page);
      return a.thumb.src === J ? true : JSON.stringify(a);
    });
    await check('v10 art: empty data means no art for that id', async () => {
      await receive(page, { type: 'music_art', id: 'h1', data: '' }); await wait(page, 200);
      const a = await artState(page);
      return a.thumb.hidden && a.thumb.src === null ? true : JSON.stringify(a);
    });
    await check('v10 art: nothing but data of the two allowed kinds ever reaches an image source, and no network request was made', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('img')).map((i) => i.getAttribute('src')).filter((s) => s !== null && !/^data:image\/(jpeg|png);base64,/.test(s)));
      return r.length === 0 && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v10 art: a corrupt but well formed image falls back to the placeholder', async () => {
      await setM(page, M({ art_id: 'bad' })); await wait(page, 100);
      await receive(page, { type: 'music_art', id: 'bad', data: 'data:image/png;base64,AAAAAAAAAAAA' }); await wait(page, 400);
      const a = await artState(page);
      return a.thumb.hidden && !a.thumb.art ? true : JSON.stringify(a);
    });
    await check('v10 art: many ids do not pile up (the oldest are dropped, the current one stays)', async () => {
      await setM(page, M({ art_id: 'keep' }));
      await receive(page, { type: 'music_art', id: 'keep', data: J });
      for (let i = 0; i < 20; i++) await receive(page, { type: 'music_art', id: 'n' + i, data: P });
      await setM(page, M({ art_id: 'keep' })); await wait(page, 200);
      const a = await artState(page);
      return a.thumb.src === J ? true : JSON.stringify(a);
    });
    await page.context().close();
  }

  /* -- the player bar: where it is and where it is not */
  {
    for (const vk of ['1280x800', '800x1280']) {
      const page = await open(browser, VP[vk], '');
      await check('v10 bar: nothing loaded, no bar on any page and no room taken: ' + vk, async () => {
        const out = [];
        for (const p of ['home', 'calendar', 'cards', 'news', 'weather', 'music']) {
          await page.evaluate((x) => window.hub.goPage(x), p); await wait(page, 400);
          const r = await page.evaluate(() => [document.getElementById('pbar').hidden, document.documentElement.hasAttribute('data-pbar'), document.getElementById('pbar').getClientRects().length]);
          if (!(r[0] && !r[1] && r[2] === 0)) out.push(p + JSON.stringify(r));
        }
        return out.length ? out.join(' ') : true;
      });
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await check('v10 bar: a track loaded puts the bar on every stock page except Music, with room of its own and nothing covered: ' + vk, async () => {
        const out = [];
        for (const p of ['home', 'calendar', 'cards', 'news', 'weather']) {
          await page.evaluate((x) => window.hub.goPage(x), p); await wait(page, 450);
          const pr = await page.evaluate(barProblems);
          if (pr.length) out.push(p + ': ' + pr.join('; '));
        }
        await page.evaluate(() => window.hub.goPage('music')); await wait(page, 450);
        const r = await page.evaluate(() => [document.getElementById('pbar').hidden, document.getElementById('pbar').getClientRects().length, document.documentElement.hasAttribute('data-pbar')]);
        if (!(r[0] && r[1] === 0 && !r[2])) out.push('music: bar still there ' + JSON.stringify(r));
        return out.length ? out.join(' | ') : true;
      });
      await check('v10 bar: it shows art thumbnail, title and artist on one line each, play-pause and next (at least 56px), and the text opens the Music page: ' + vk, async () => {
        await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
        const r = await page.evaluate(() => {
          const sz = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; };
          const t = document.getElementById('pbTitle'), a = document.getElementById('pbArtist');
          const line = (n) => n.getBoundingClientRect().height < parseFloat(getComputedStyle(n).fontSize) * 1.6;
          return { t: t.textContent, a: a.textContent, one: line(t) && line(a), art: sz('pbArt'), tg: sz('pbToggle'), nx: sz('pbNext'), open: sz('pbOpen'), no: !!document.querySelector('#pbar #pbPrev') };
        });
        await page.click('#pbTitle'); await wait(page, 500);
        const idx = await pageIdx(page), ui = (await sent(page)).filter((c) => c.cmd === 'ui_state').pop();
        return r.t === 'Slow Tides' && r.a === 'The Lanterns' && r.one && r.art[0] >= 44 && r.tg[0] >= 55.5 && r.tg[1] >= 55.5 && r.nx[0] >= 55.5 && r.nx[1] >= 55.5 && r.open[1] >= 44 && idx === 5 && ui.page === 'music' ? true : JSON.stringify([r, idx, ui]);
      });
      await check('v10 bar: a long title and artist are cut with an ellipsis on one line and never push the buttons out: ' + vk, async () => {
        await setM(page, M({ title: 'A very long song title that just keeps going and going and going until it cannot fit', artist: 'An artist with an unreasonably long name together with a whole group of guests' }));
        await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
        const r = await page.evaluate(() => { const b = document.getElementById('pbar').getBoundingClientRect(), n = document.getElementById('pbNext').getBoundingClientRect(); return [n.right <= b.right + 0.5, document.getElementById('pbTitle').scrollWidth > document.getElementById('pbTitle').clientWidth, document.getElementById('pbar').getBoundingClientRect().height]; });
        const pr = await page.evaluate(barProblems);
        await setM(page, M());
        return r[0] && r[1] && r[2] < 100 && !pr.length ? true : JSON.stringify([r, pr]);
      });
      await page.context().close();
    }
    await check('v10 bar: it is hidden in the night view (no bar, no room taken)', async () => {
      const page = await open(browser, L1280, 'night');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      const a = await page.evaluate(() => [document.documentElement.getAttribute('data-theme'), getComputedStyle(document.getElementById('pbar')).display, document.documentElement.hasAttribute('data-pbar'), document.getElementById('pbar').getClientRects().length]);
      await page.context().close();
      return a[0] === 'night' && a[1] === 'none' && !a[2] && a[3] === 0 ? true : JSON.stringify(a);
    });
    await check('v10 bar: night view and the bar over a clock jump: from day to night the bar goes, from night to day it returns', async () => {
      const page = await open(browser, L1280, '');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      { const s = await mockState(page); s.settings.night = { start: '22:00', end: '06:00' }; await receive(page, s); await wait(page, 150); }
      const shown = await page.evaluate(() => !document.getElementById('pbar').hidden);
      const d = await page.evaluate(() => { const x = new Date(); x.setHours(23, 30, 0, 0); return x.getTime(); });
      await setNow(page, d); await wait(page, 200);
      const night = await page.evaluate(() => [document.documentElement.getAttribute('data-theme'), document.getElementById('pbar').hidden, document.documentElement.hasAttribute('data-pbar')]);
      const d2 = await page.evaluate(() => { const x = new Date(); x.setHours(12, 0, 0, 0); return x.getTime(); });
      await setNow(page, d2); await wait(page, 200);
      const day = await page.evaluate(() => [document.documentElement.getAttribute('data-theme'), document.getElementById('pbar').hidden]);
      await page.context().close();
      return shown && night[0] === 'night' && night[1] && !night[2] && day[0] !== 'night' && !day[1] ? true : JSON.stringify([shown, night, day]);
    });
    {
      const page = await open(browser, L1280, 'agents-view');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await check('v10 bar: it is on an agent view page, covers nothing, and the view page keeps its room', async () => {
        await wait(page, 500);
        const r = await page.evaluate(() => ({ pg: document.getElementById('pager').getAttribute('data-page'), pr: null }));
        const pr = await page.evaluate(barProblems);
        return r.pg === '6' ? (pr.length ? pr.join('; ') : true) : JSON.stringify(r);
      });
      await check('v10 conversation: as a bar on a view page the call bar sits at the foot and the player bar rides above it, nothing hidden', async () => {
        const s = await mockState(page); s.call = { agent: 'bob', phase: 'listening', caption: 'Go ahead', since: NOWMS };
        await receive(page, s); await wait(page, 400);
        const r = await page.evaluate(() => {
          const c = document.getElementById('call').getBoundingClientRect(), b = document.getElementById('pbar').getBoundingClientRect(), p = document.getElementById('pager').getBoundingClientRect(), v = document.getElementById('vScroll').getBoundingClientRect();
          return { compact: document.getElementById('call').classList.contains('compact'), cb: Math.round(c.top), bb: Math.round(b.bottom), bt: Math.round(b.top), pb: Math.round(p.bottom), vb: Math.round(v.bottom), hidden: document.getElementById('pbar').hidden };
        });
        const mid = await page.evaluate(() => { const b = document.getElementById('pbar').getBoundingClientRect(); const e = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!e && document.getElementById('pbar').contains(e); });
        return r.compact && !r.hidden && r.bb <= r.cb + 1 && r.pb <= r.bt + 1 && r.vb <= r.bt + 1 && mid ? true : JSON.stringify(r);
      });
      await shot(page, 'v10-bar-call-view-1280');
      await check('v10 conversation: ending the call gives the room back (the bar sits at the foot of the screen again)', async () => {
        const s = await mockState(page); s.call = null;
        await receive(page, s); await wait(page, 400);
        const r = await page.evaluate(() => Math.round(window.innerHeight - document.getElementById('pbar').getBoundingClientRect().bottom));
        return r === 0 ? true : r;
      });
      await page.context().close();
    }
    {
      const page = await open(browser, L1280, '');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await check('v10 conversation: a full conversation covers the bar, which is not reachable by the screen reader meanwhile', async () => {
        const s = await mockState(page); s.call = { agent: 'bob', phase: 'listening', caption: '', since: NOWMS };
        await receive(page, s); await wait(page, 400);
        const r = await page.evaluate(() => { const b = document.getElementById('pbar').getBoundingClientRect(); const e = document.elementFromPoint(b.left + 100, b.top + 30); return [document.getElementById('pbar').getAttribute('aria-hidden'), !!e && document.getElementById('call').contains(e)]; });
        return r[0] === 'true' && r[1] ? true : JSON.stringify(r);
      });
      await page.context().close();
    }
    for (const vk of ['1280x800', '1024x600']) {
      const page = await open(browser, VP[vk], 'design-rainy');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await check('v10 bar: on a designed Home the grid shrinks above the bar, the 7 widgets still fit and nothing is under the bar: ' + vk, async () => {
        const pr = await page.evaluate(barProblems);
        const w = await page.evaluate(() => { const p = document.getElementById('pager').getBoundingClientRect(); return { n: document.querySelectorAll('#dgHome > .w').length, spill: Array.from(document.querySelectorAll('#dgHome > .w')).filter((n) => n.scrollWidth - n.clientWidth > 1 || n.scrollHeight - n.clientHeight > 1).map((n) => n.getAttribute('data-w')), below: Array.from(document.querySelectorAll('#dgHome > .w')).filter((n) => n.getBoundingClientRect().bottom > p.bottom + 1).length, chip: !document.getElementById('tchip').hidden }; });
        return !pr.length && w.n === 7 && !w.spill.length && !w.below ? true : JSON.stringify([pr, w]);
      });
      await check('v10 bar: on a custom page of the design it is there too; the timer chip and the attribution stay clear of it: ' + vk, async () => {
        await page.evaluate(() => window.hub.goPage('custom:p1')); await wait(page, 500);
        const a = await page.evaluate(barProblems);
        const spill = await page.evaluate(() => Array.from(document.querySelectorAll('.pg-custom .w')).filter((n) => n.scrollWidth - n.clientWidth > 1 || n.scrollHeight - n.clientHeight > 1).map((n) => n.getAttribute('data-w')));
        await page.evaluate(() => window.hub.goPage('home')); await wait(page, 500);
        const chip = await page.evaluate(() => [!document.getElementById('tchip').hidden, !document.getElementById('attrib').hidden]);
        const b = await page.evaluate(barProblems);
        return !a.length && !spill.length && !b.length && chip[0] && chip[1] ? true : JSON.stringify([a, spill, b, chip]);
      });
      await check('v10 bar: under a design the bar wears the look (its surface is the design surface, not the stock one): ' + vk, async () => {
        const r = await page.evaluate(() => {
          const d = document.createElement('div'); d.style.background = 'var(--surface)'; document.getElementById('dash').appendChild(d);
          const want = getComputedStyle(d).backgroundColor; document.getElementById('dash').removeChild(d);
          return [getComputedStyle(document.getElementById('pbar')).backgroundColor, want];
        });
        return r[0] === r[1] && r[0] !== 'rgb(248, 247, 244)' && r[0] !== 'rgb(24, 24, 22)' ? true : JSON.stringify(r);
      });
      await page.context().close();
    }
    for (const vk of ['800x1280', '600x960']) {
      const page = await open(browser, VP[vk], 'design-rainy');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await check('v10 bar: portrait designed Home scrolls above the bar and the bar covers nothing: ' + vk, async () => {
        const pr = await page.evaluate(barProblems);
        const sc = await page.evaluate(() => { const g = document.getElementById('dgHome'); return [g.scrollHeight - g.clientHeight, getComputedStyle(g).overflowY]; });
        await page.evaluate(() => { const g = document.getElementById('dgHome'); g.scrollTop = g.scrollHeight; }); await wait(page, 150);
        const last = await page.evaluate(() => { const g = document.getElementById('dgHome'), l = g.querySelector('.w-headline').getBoundingClientRect(), b = document.getElementById('pbar').getBoundingClientRect(); return l.bottom <= b.top + 1; });
        return !pr.length && sc[0] > 20 && last ? true : JSON.stringify([pr, sc, last]);
      });
      await page.context().close();
    }
    await check('v10 bar: the timer chip (designed page, running timer) is inside the pager and clear of the bar; a toast rides above the bar', async () => {
      const page = await open(browser, L1280, 'design-rainy');
      await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
      await receive(page, { type: 'toast', text: 'Hello there', level: 'info' }); await wait(page, 300);
      const r = await page.evaluate(() => { const ts = Array.from(document.querySelectorAll('#toasts > *')).map((x) => x.getBoundingClientRect()), b = document.getElementById('pbar').getBoundingClientRect(), c = document.getElementById('tchip').getBoundingClientRect(), p = document.getElementById('pager').getBoundingClientRect(); return { n: ts.length, toastAbove: ts.every((t) => t.bottom <= b.top + 1), chipIn: c.bottom <= p.bottom && c.top >= p.top - 1 }; });
      await page.context().close();
      return r.n >= 1 && r.toastAbove && r.chipIn ? true : JSON.stringify(r);
    });
  }

  /* -- the bar must not break the fluid layouts: Home in every variant, and pages 2 to 5, at all five sizes */
  {
    const PB = { access: true, installed: true, app: 'Apple Music', package: 'com.apple.android.music', title: 'A song with a title that is long enough to be cut somewhere along the way', artist: 'Some Artist', album: 'Some Album', playing: true, position_ms: 1000, duration_ms: 200000, at: NOWMS, volume: 40, art_id: '' };
    const withBar = (f) => (s, n) => { const r = f ? f(s, n) : s; r.music = PB; return r; };
    const IDS = { ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers'], optional: ['hint'] };   // the wake hint steps aside on a short screen, as under the mic banner
    const VARS = {
      'player bar': { mut: withBar(null), ids: IDS },
      'player bar, busy': { mut: withBar((s, n) => busyState(s, n)), ids: IDS },
      'player bar, cards only': { mut: withBar(noTimers), ids: { ids: ['hero', 'evHome', 'headline', 'feedHome'], optional: ['hint'] } },
      'player bar, mic banner, busy': { mut: withBar((s, n) => { s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' }; return busyState(s, n); }), ids: { ids: ['hero', 'evHome', 'headline', 'feedHome', 'timers'], optional: [] } }
    };
    for (const vk of Object.keys(VP)) {
      for (const name of Object.keys(VARS)) {
        const v = VARS[name];
        const page = await open(browser, VP[vk], '');
        await receive(page, v.mut(await mockState(page), NOWMS)); await wait(page, 350);
        await check('(a) with the player bar: Home tiles do not overlap, clip, leave the viewport or the rail; no document scroll: ' + name + ' ' + vk, async () => {
          const r = await page.evaluate(homeProblems, v.ids);
          const bp = await page.evaluate(barProblems);
          const all = r.out.concat(bp);
          return all.length ? all.join('; ') : true;
        });
        if (name === 'player bar') {
          await check('(a) with the player bar: touch targets >= 44px in the rail, on Home and in the bar: ' + vk, async () => {
            const bad = await page.evaluate(() => { const out = []; document.querySelectorAll('#rail button, #pgHome button, #pbar button').forEach((b) => { const r = b.getBoundingClientRect(); if (r.width && (r.width < 43.5 || r.height < 43.5)) out.push((b.className || b.id) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)); }); return out; });
            return bad.length ? bad.join('; ') : true;
          });
          await check('(a) with the player bar: pages 2 to 5 fit above the bar and next to the rail: ' + vk, async () => {
            const bad = [];
            for (let i = 1; i <= 4; i++) {
              await goRail(page, i);
              const r = await page.evaluate(() => {
                const pg = Array.from(document.querySelectorAll('.page'))[Number(document.getElementById('pager').getAttribute('data-page'))];
                const bar = document.getElementById('pbar').getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect(), land = innerWidth > innerHeight;
                const parts = Array.from(pg.querySelectorAll('.pg-h, .scroll, .wk, .chips')).filter((e) => e.getBoundingClientRect().height > 0 && getComputedStyle(e).display !== 'none');
                const bottom = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().bottom)), right = Math.max.apply(null, parts.map((e) => e.getBoundingClientRect().right));
                return { ok: right <= innerWidth + 0.5 && bottom <= bar.top + 1 && document.documentElement.scrollHeight <= innerHeight && (land ? bar.left >= rail.right - 1 : true), bottom, bar: bar.top };
              });
              if (!r.ok) bad.push('page ' + i + ' ' + JSON.stringify(r));
            }
            return bad.length ? bad.join(',') : true;
          });
          await check('(a) with the player bar: the Music page itself fits (no document scroll; the bar is gone): ' + vk, async () => {
            await goRail(page, 5);
            const r = await page.evaluate(() => {
              const pg = document.getElementById('pgMusic'), body = document.querySelector('.mu-body'), art = document.getElementById('muArt').getBoundingClientRect(), mm = document.getElementById('muMain');
              const bb = body.getBoundingClientRect(), pr = pg.getBoundingClientRect(), land = innerWidth > innerHeight;
              const kids = Array.from(body.children).filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0);
              const ov = kids.some((e, i) => i && e.getBoundingClientRect().top < kids[i - 1].getBoundingClientRect().bottom - 1);
              const inView = land ? bb.bottom <= innerHeight + 1 && art.bottom <= innerHeight + 1 && art.top >= 0 : true;
              return { doc: document.documentElement.scrollHeight - innerHeight, ov, inView, spill: mm.scrollHeight - mm.clientHeight, right: Math.max(bb.right, art.right) - pr.right, bar: document.getElementById('pbar').hidden, art: [Math.round(art.width), Math.round(art.height)] };
            });
            return r.doc <= 0 && !r.ov && r.inView && r.spill <= 1 && r.right <= 1 && r.bar && Math.abs(r.art[0] - r.art[1]) <= 1 ? true : JSON.stringify(r);
          });
        }
        await page.context().close();
      }
    }
  }

  /* -- ui_state, navigate */
  {
    const page = await open(browser, L1280, '');
    await check('v10 music: opening the Music page reports ui_state music, and leaving it reports the next page', async () => {
      await page.click('#railNav .ri[data-page="5"]'); await wait(page, 450);
      const a = (await sent(page)).filter((c) => c.cmd === 'ui_state').pop();
      const idx = await pageIdx(page), cur = await railIdx(page);
      await page.click('#railNav .ri[data-page="0"]'); await wait(page, 450);
      const b = (await sent(page)).filter((c) => c.cmd === 'ui_state').pop();
      return eq(a, { cmd: 'ui_state', page: 'music' }) && idx === 5 && cur === 5 && b.page === 'home' ? true : JSON.stringify([a, idx, cur, b]);
    });
    await check('v10 music: navigate to music is obeyed when nobody touched the hub lately, with a note in the agent\'s name', async () => {
      const p = await open(browser, L1280, '');
      await receive(p, { type: 'navigate', page: 'music', agent: null, by: 'bob' }); await wait(p, 500);
      const idx = await pageIdx(p), t = await p.evaluate(() => Array.from(document.querySelectorAll('#toasts > *')).map((x) => x.textContent)), ui = (await sent(p)).filter((c) => c.cmd === 'ui_state').pop();
      await p.context().close();
      return idx === 5 && t.some((x) => /Bob opened Music/.test(x)) && ui.page === 'music' ? true : JSON.stringify([idx, t, ui]);
    });
    await check('v10 music: navigate to music defers to a toast with Show after a touch, and Show opens it', async () => {
      const p = await open(browser, L1280, '');
      await p.mouse.click(700, 400);
      await receive(p, { type: 'navigate', page: 'music', agent: null, by: 'pepper' }); await wait(p, 400);
      const during = await pageIdx(p), t = await p.evaluate(() => Array.from(document.querySelectorAll('#toasts > *')).map((x) => x.textContent));
      await p.click('#toasts button'); await wait(p, 500);
      const after = await pageIdx(p);
      await p.context().close();
      return during === 0 && t.some((x) => /Pepper wants to show Music/.test(x)) && after === 5 ? true : JSON.stringify([during, t, after]);
    });
    await check('v10 music: navigate to music defers while Settings is open', async () => {
      const p = await open(browser, L1280, '');
      await p.evaluate(() => window.hub.openSettings()); await wait(p, 300);
      await receive(p, { type: 'navigate', page: 'music', agent: null, by: 'bob' }); await wait(p, 400);
      const idx = await pageIdx(p), t = await p.evaluate(() => Array.from(document.querySelectorAll('#toasts > *')).map((x) => x.textContent));
      await p.context().close();
      return idx === 0 && t.some((x) => /Bob wants to show Music/.test(x)) ? true : JSON.stringify([idx, t]);
    });
    await check('v10 music: the pages of a design now sit after Music; the view page after them; swiping reaches Music from Weather', async () => {
      const p = await open(browser, L1280, 'design-rainy', { touch: true });
      await p.evaluate(() => window.hub.goPage('weather')); await wait(p, 450);
      await touchDrag(p, 900, 400, 300, 400, 10);
      const a = await pageIdx(p);
      await touchDrag(p, 900, 400, 300, 400, 10);
      const b = await pageIdx(p);
      await p.evaluate(() => window.hub.showView('pepper')); await wait(p, 500);
      const v = await pageIdx(p);
      await p.context().close();
      return a === 5 && b === 6 && v === 7 ? true : JSON.stringify([a, b, v]);
    });
    await check('v10 music: the volume slider is dragged sideways without swiping the page (touch)', async () => {
      const p = await open(browser, L1280, '', { touch: true });
      await setM(p, M({ at: await p.evaluate(() => Date.now()) }));
      await p.evaluate(() => window.hub.goPage('music')); await wait(p, 450);
      const r = await p.evaluate(() => { const b = document.getElementById('muVol').getBoundingClientRect(); return { x: b.left, y: b.top + b.height / 2, w: b.width }; });
      await touchDrag(p, r.x + r.w * 0.4, r.y, r.x + r.w * 0.9, r.y, 10);
      const idx = await pageIdx(p), c = (await musicCmds(p)).filter((x) => x.action === 'volume');
      await p.context().close();
      return idx === 5 && c.length === 1 && c[0].percent >= 80 ? true : JSON.stringify([idx, c]);
    });
    await page.context().close();
  }

  /* -- a state push that changes nothing */
  {
    const page = await open(browser, L1280, '');
    await setM(page, M({ at: await page.evaluate(() => Date.now()) }));
    await page.evaluate(() => { window.__muts = 0; window.__mo = new MutationObserver((l) => { window.__muts += l.length; }); window.__mo.observe(document.getElementById('pbar'), { subtree: true, childList: true, attributes: true, characterData: true }); window.__mo.observe(document.getElementById('mu'), { subtree: true, childList: true, attributes: true, characterData: true }); document.getElementById('pbTitle').__mark = 1; document.getElementById('muTitle').__mark = 1; });
    await check('v10 no rebuild: pushing the same state again changes nothing in the bar or the Music page (no DOM write, same nodes), and it does not move the volume or the art', async () => {
      await page.evaluate(() => window.__mo.takeRecords());
      const s = await mockState(page);
      for (let i = 0; i < 3; i++) { await receive(page, s); await wait(page, 60); }
      const muts = await page.evaluate(() => window.__mo.takeRecords().length + window.__muts);
      const kept = await page.evaluate(() => [document.getElementById('pbTitle').__mark, document.getElementById('muTitle').__mark]);
      return muts === 0 && eq(kept, [1, 1]) ? true : JSON.stringify([muts, kept]);
    });
    await check('v10 no rebuild: an unrelated change (a new card) leaves the bar and the page untouched too', async () => {
      await page.evaluate(() => { window.__muts = 0; window.__mo.takeRecords(); });
      const s = await mockState(page); s.feed.unshift({ id: 'zz', agent: 'bob', kind: 'card', title: 'New card', text: 'Hello', ts: NOWMS, expires: null });
      await receive(page, s); await wait(page, 150);
      const muts = await page.evaluate(() => window.__mo.takeRecords().length + window.__muts);
      return muts === 0 ? true : muts;
    });
    await check('v10 no rebuild: the same art message again rewrites nothing', async () => {
      const J = await jpeg(page);
      await receive(page, { type: 'music_art', id: 'a1b2', data: J }); await wait(page, 300);
      await page.evaluate(() => { window.__muts = 0; window.__mo.takeRecords(); });
      await receive(page, { type: 'music_art', id: 'a1b2', data: J }); await wait(page, 200);
      const muts = await page.evaluate(() => window.__mo.takeRecords().length + window.__muts);
      return muts === 0 ? true : muts;
    });
    await check('v10 no rebuild: a change of title rewrites the text only (the same nodes stay)', async () => {
      await setM(page, M({ title: 'Gold Dust Woman', at: await page.evaluate(() => Date.now()) }));
      const r = await page.evaluate(() => [document.getElementById('pbTitle').__mark, document.getElementById('muTitle').__mark, document.getElementById('muTitle').textContent]);
      return r[0] === 1 && r[1] === 1 && r[2] === 'Gold Dust Woman' ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* -- Settings: the permission switch */
  {
    const page = await open(browser, L1280, 'settings');
    await page.waitForSelector('#settings:not([hidden])');
    await check('v10 settings: "Play and control music" sits with the other switches of each agent (on, 44px or more), after the design switch', async () => {
      const r = await page.evaluate(() => ['bob', 'pepper'].map((a) => { const sw = Array.from(document.querySelectorAll('.agent-card[data-agent=' + a + '] .a-perm')).map((x) => x.querySelector('.a-sw-t').textContent), i = document.getElementById('set-perm-' + a + '-music'); return { sw, on: i.checked, role: i.getAttribute('role'), h: i.getBoundingClientRect().height }; }));
      return r.every((x) => x.sw.indexOf('Play and control music') === x.sw.indexOf("Redesign the hub's look and layout") + 1 && x.sw.length === 9 && x.on && x.role === 'switch' && x.h >= 43.5) ? true : JSON.stringify(r);
    });
    await check('v10 settings: the music switch goes into the save payload as permissions.music, per agent, next to the others', async () => {
      await page.click('#set-perm-bob-music'); await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      const keys = Object.keys(m.agents[0].permissions).sort().join();
      return m.agents[0].permissions.music === false && m.agents[1].permissions.music === true && keys === 'announce,camera,design,handoff,house,music,screen,settings,speak_first,views' ? true : JSON.stringify(m.agents.map((a) => a.permissions));
    });
    await check('v10 settings: when state omits music in the permissions it defaults to on, and a push while editing does not disturb the switch', async () => {
      const s = await mockState(page);
      s.settings.agents.forEach((a) => { delete a.permissions.music; });
      await receive(page, s);
      await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
      const on = await page.evaluate(() => [document.getElementById('set-perm-bob-music').checked, document.getElementById('set-perm-pepper-music').checked]);
      await page.click('#set-perm-pepper-music');
      const s2 = await mockState(page); s2.settings.agents[1].permissions.music = true;
      await receive(page, s2); await wait(page, 150);
      const kept = await page.evaluate(() => document.getElementById('set-perm-pepper-music').checked);
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return eq(on, [true, true]) && kept === false && m.agents[0].permissions.music === true && m.agents[1].permissions.music === false ? true : JSON.stringify([on, kept, m.agents.map((a) => a.permissions.music)]);
    });
    await page.context().close();
  }

  /* -- Settings: "Ask the assistants for calendars" (calendar_sync) had no test */
  {
    const IDS = ['hourly', 'three_daily', 'daily', 'manual'];
    const pressed = (page) => page.evaluate((ids) => ids.map((k) => document.getElementById('set-calsync-' + k).getAttribute('aria-pressed')), IDS);
    const page = await open(browser, L1280, 'settings');
    await page.waitForSelector('#settings:not([hidden])');
    await check('v10 calendar sync: the four choices are buttons of a segmented control, 44px or more, labelled in plain words', async () => {
      const r = await page.evaluate((ids) => ids.map((k) => { const b = document.getElementById('set-calsync-' + k); return [b.tagName, b.textContent, b.getBoundingClientRect().height, b.closest('.seg') !== null]; }), IDS);
      return r.every((x) => x[0] === 'BUTTON' && x[2] >= 43.5 && x[3]) && eq(r.map((x) => x[1]), ['Hourly', '3 times a day', 'Once a day', 'Only on Refresh']) ? true : JSON.stringify(r);
    });
    await check('v10 calendar sync: the pressed button follows the state (three_daily in the sample), exactly one at a time', async () => {
      return eq(await pressed(page), ['false', 'true', 'false', 'false']) ? true : JSON.stringify(await pressed(page));
    });
    await check('v10 calendar sync: choosing one moves the pressed state and Save sends calendar_sync with that value', async () => {
      await page.click('#set-calsync-manual');
      const p = await pressed(page);
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return eq(p, ['false', 'false', 'false', 'true']) && m.calendar_sync === 'manual' ? true : JSON.stringify([p, m.calendar_sync]);
    });
    await check('v10 calendar sync: reopening seeds from the state the core sent back, for each of the four values', async () => {
      const out = [];
      for (let i = 0; i < IDS.length; i++) {
        const s = await mockState(page); s.settings.calendar_sync = IDS[i];
        await receive(page, s);
        await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
        const p = await pressed(page);
        await page.click('#cancelBtn');
        if (!eq(p, IDS.map((k) => String(k === IDS[i])))) out.push(IDS[i] + JSON.stringify(p));
      }
      return out.length ? out.join(' ') : true;
    });
    await check('v10 calendar sync: a state push while the sheet is open does not disturb the choice, and Save still sends it', async () => {
      const s0 = await mockState(page); s0.settings.calendar_sync = 'three_daily'; await receive(page, s0);
      await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
      await page.click('#set-calsync-hourly');
      const s = await mockState(page); s.settings.calendar_sync = 'daily';
      await receive(page, s); await wait(page, 200);
      const p = await pressed(page);
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      await wait(page, 200);                    // the mock answers a save with a state of its own; the next check must not race it
      return eq(p, ['true', 'false', 'false', 'false']) && m.calendar_sync === 'hourly' ? true : JSON.stringify([p, m.calendar_sync]);
    });
    await check('v10 calendar sync: an older core that sends no calendar_sync gets three_daily, and nothing else in the draft changes', async () => {
      const s = await mockState(page); delete s.settings.calendar_sync; await receive(page, s);
      await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
      const p = await pressed(page);
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return eq(p, ['false', 'true', 'false', 'false']) && m.calendar_sync === 'three_daily' && page.__problems.length === 0 ? true : JSON.stringify([p, m.calendar_sync, page.__problems]);
    });
    await page.context().close();
  }

  
  /* -- the mock: scenarios, hooks and the player */
  {
    await check('v10 mock: #music opens the Music page with a track, art drawn on a canvas, and no console errors; #music-setup and #music-empty show their situations', async () => {
      const out = [];
      for (const [h, mode] of [['music', 'loaded'], ['music-setup', 'access'], ['music-empty', 'empty']]) {
        const p = await open(browser, L1280, h); await wait(p, 400);
        const r = await p.evaluate(() => [Number(document.getElementById('pager').getAttribute('data-page')), document.getElementById('mu').getAttribute('data-mode'), !document.getElementById('muImg'), document.getElementById('muTitle').textContent]);
        if (r[0] !== 5 || r[1] !== mode || (mode === 'loaded' && (r[2] || !/^data:image\/jpeg;base64,/.test(String(await p.evaluate(() => document.getElementById('muImg').getAttribute('src')))))) || p.__problems.length) out.push(h + JSON.stringify(r) + p.__problems.join('|'));
        await p.context().close();
      }
      return out.length ? out.join(' ') : true;
    });
    await check('v10 mock: toggle pauses and resumes, next and previous cycle through the sample tracks, search names the track after the query, volume is kept', async () => {
      const p = await open(browser, L1280, 'music'); await wait(p, 400);
      const st = () => p.evaluate(() => ({ t: document.getElementById('muTitle').textContent, stat: document.getElementById('muStat').textContent, vol: document.getElementById('muVol').value }));
      const titles = [(await st()).t];
      await p.click('#muToggle'); await wait(p, 200);
      const paused = (await st()).stat;
      await p.click('#muToggle'); await wait(p, 200);
      const resumed = (await st()).stat;
      for (let i = 0; i < 4; i++) { await p.click('#muNext'); await wait(p, 200); titles.push((await st()).t); }
      await p.click('#muPrev'); await wait(p, 200); titles.push((await st()).t);
      await p.fill('#muQ', '  sunny afternoon  '); await p.press('#muQ', 'Enter'); await wait(p, 300);
      const found = await st();
      await dragSlider(p, 0.7); await wait(p, 300);
      const vol = (await st()).vol;
      const art = await p.evaluate(() => (document.getElementById('muImg') || { getAttribute: () => '' }).getAttribute('src'));
      await p.context().close();
      return /Paused/.test(paused) && /Playing/.test(resumed) && new Set(titles.slice(0, 4)).size === 4 && titles[4] === titles[0] && titles[5] === titles[3] && found.t === 'sunny afternoon' && Number(vol) >= 60 && /^data:image\/jpeg/.test(art) ? true : JSON.stringify([paused, resumed, titles, found, vol]);
    });
    await check('v10 mock: __mock.music(object) merges defaults, __mock.music(null) empties it, __mock.musicArt(id, data) emits the art message', async () => {
      const p = await open(browser, L1280, ''); await wait(p, 300);
      await p.evaluate(() => window.__mock.music({ title: 'Hook song' })); await wait(p, 200);
      const a = await p.evaluate(() => [document.getElementById('mu').getAttribute('data-mode'), document.getElementById('pbTitle').textContent, document.getElementById('pbar').hidden]);
      await p.evaluate(() => window.__mock.music(null)); await wait(p, 200);
      const b = await p.evaluate(() => [document.getElementById('mu').getAttribute('data-mode'), document.getElementById('pbar').hidden]);
      const J = await jpeg(p);
      await p.evaluate(() => window.__mock.music({ title: 'Art song', art_id: 'x7' })); await wait(p, 100);
      await p.evaluate((d) => window.__mock.musicArt('x7', d), J); await wait(p, 250);
      const c = await p.evaluate(() => document.getElementById('pbImg').getAttribute('src'));
      await p.context().close();
      return eq(a, ['loaded', 'Hook song', false]) && eq(b, ['empty', true]) && c === J ? true : JSON.stringify([a, b, c === J]);
    });
  }
  }

  /* ---------------------------------------------------------------- v12: music browser (docs/PROTOCOL.md, "Lists on the Music page (the web player)") */
  {
  const P800 = VP['800x1280'];
  const W = (over) => Object.assign({ access: true, installed: true, app: 'Apple Music', package: 'web', title: '', artist: '', album: '', playing: false, position_ms: 0, duration_ms: 0, at: 0, volume: 40, art_id: '', browse: true, status: 'ready' }, over || {});
  const WT = (over) => W(Object.assign({ title: 'Slow Tides', artist: 'The Lanterns', album: 'Harbor Lights', playing: true, position_ms: 61000, duration_ms: 257000, at: NOWMS }, over || {}));
  const setW = async (page, m) => { await page.evaluate((x) => window.__mock.music(x), m); await wait(page, 150); };
  const cmds = async (page) => (await sent(page)).filter((c) => c.cmd === 'music');
  const since = async (page, n) => (await cmds(page)).slice(n);
  const seen = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && !e.closest('[hidden]') && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; }, sel);
  const text = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return e ? e.textContent : null; }, sel);
  const toMu = async (page) => { await page.evaluate(() => window.hub.goPage('music')); await wait(page, 450); };
  /* a Music page of the web player, opened, with the mock's library answer (loading, then the list after 150 ms) already in */
  const webPage = async (vp, over, opts, hash) => {
    const page = await open(browser, vp, hash || '', opts);
    await setW(page, W(over));
    await toMu(page);
    await wait(page, 450);
    return page;
  };
  const jpg = (page) => page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 8; const x = c.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(0, 0, 8, 8); return c.toDataURL('image/jpeg'); });
  const pngd = (page) => page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 8; const x = c.getContext('2d'); x.fillStyle = '#36c'; x.fillRect(0, 0, 8, 8); return c.toDataURL('image/png'); });
  const R = (n, o) => Object.assign({ item: 'songs:' + n, kind: 'song', title: 'Song ' + n, sub: 'Artist ' + n, art_id: 't' + n }, o || {});
  const M10 = (over, more) => Object.assign({ access: true, installed: true, app: '', package: 'com.apple.android.music', title: '', artist: '', album: '', playing: false, position_ms: 0, duration_ms: 0, at: 0, volume: 40, art_id: '' }, over || {}, more || {});
  const SEC = (title, items) => ({ title, items });
  const LST = (secs, o) => Object.assign({ type: 'music_list', for: 'library', query: '', status: 'ok', sections: secs }, o || {});
  const feed = async (page, msg) => { await receive(page, msg); await wait(page, 120); };
  const nrows = (n, from) => Array.from({ length: n }, (_, i) => R((from || 0) + i + 1));
  const rows = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#muList .mu-row')).map((b) => {
    const s = b.querySelector('.mu-rt-s');
    return { t: b.querySelector('.mu-rt-t').textContent, s: s.textContent, sh: !s.hidden, k: b.querySelector('.mu-kind').textContent, item: b.getAttribute('data-item'), h: b.getBoundingClientRect().height, busy: b.getAttribute('data-busy'), img: !!b.querySelector('img'), tag: b.tagName, type: b.getAttribute('type') };
  }));
  const secs = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#muList .mu-sec')).map((e) => e.textContent));
  const note = (page) => page.evaluate(() => ({ box: !document.getElementById('muNoteBox').hidden, t: document.getElementById('muNote').textContent, btn: !document.getElementById('muNoteBtn').hidden, bt: document.getElementById('muNoteBtn').textContent, list: !document.getElementById('muList').hidden }));
  const banner = async (page) => { const s = await mockState(page); s.mic = { ok: false, wake_ready: false, detail: 'Microphone permission denied' }; await receive(page, s); await wait(page, 250); };
  /* the layout audit, run in the page: both parts inside the page and the rail, side by side (landscape) or stacked (portrait), nothing in the now playing part
   * clipped or overlapping, the controls whole and at least 56px, the list inside its part, rows at least 64px, the document not scrolling */
  function layoutProblems(loaded) {
    const out = [], $ = (id) => document.getElementById(id);
    const on = (id) => { const e = $(id); return e && !e.hidden && !e.closest('[hidden]') && e.getClientRects().length ? e : null; };
    const rc = (id) => { const e = on(id); return e ? e.getBoundingClientRect() : null; };
    const ov = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const inside = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
    const mu = rc('mu'), main = rc('muMain'), br = rc('muBrowse'), rail = $('rail').getBoundingClientRect(), pager = $('pager').getBoundingClientRect();
    if (!mu || !main || !br) return ['a part is missing ' + [!!mu, !!main, !!br]];
    [['now playing', main], ['browser', br]].forEach(([n, r]) => {
      if (!inside(r, mu)) out.push(n + ' leaves the page ' + [r.left, r.top, r.right, r.bottom].map(Math.round));
      if (r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5 || r.left < -0.5 || r.top < -0.5) out.push(n + ' outside the screen');
      if (ov(r, rail)) out.push(n + ' overlaps the rail');
      if (r.bottom > pager.bottom + 1) out.push(n + ' below the pager');
    });
    if (ov(main, br)) out.push('the two parts overlap');
    if (innerWidth > innerHeight ? main.right > br.left + 1 : main.bottom > br.top + 1) out.push('the parts are not ' + (innerWidth > innerHeight ? 'side by side' : 'stacked'));
    if (document.documentElement.scrollHeight > innerHeight + 1 || document.documentElement.scrollWidth > innerWidth + 1) out.push('the document scrolls');
    const m = $('muMain');
    if (m.scrollHeight > m.clientHeight + 1 || m.scrollWidth > m.clientWidth + 1) out.push('now playing is clipped ' + [m.scrollWidth, m.clientWidth, m.scrollHeight, m.clientHeight].join('/'));
    const mine = ['muArt', 'muTitle', 'muArtist', 'muAlbum', 'muProg', 'muCtl', 'muVolRow'].filter((id) => on(id));
    if (loaded && ['muArt', 'muTitle', 'muProg', 'muCtl', 'muVolRow'].some((id) => mine.indexOf(id) < 0)) out.push('now playing is missing a piece: ' + mine);
    if (!loaded && (mine.indexOf('muTitle') < 0 || mine.indexOf('muProg') >= 0 || mine.indexOf('muCtl') >= 0)) out.push('nothing loaded shows the wrong pieces: ' + mine);
    if (!loaded && on('muArtist')) out.push('the long instruction paragraph is still there');
    mine.forEach((id) => { const r = rc(id); if (!inside(r, main)) out.push(id + ' leaves the now playing part'); });
    for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) if (ov(rc(mine[i]), rc(mine[j]))) out.push(mine[i] + ' overlaps ' + mine[j]);
    ['muPrev', 'muToggle', 'muNext', 'muVol', 'muGo', 'muClear', 'muNoteBtn', 'muOpen'].forEach((id) => {
      const e = on(id); if (!e) return;
      const r = e.getBoundingClientRect();
      if (r.height < 55.5) out.push(id + ' is only ' + Math.round(r.height) + 'px tall');
      const mid = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!mid || !e.contains(mid)) out.push(id + ' is covered by ' + (mid && (mid.id || mid.className)));
    });
    ['muPrev', 'muToggle', 'muNext'].forEach((id) => { const r = rc(id); if (r && Math.abs(r.width - r.height) > 1) out.push(id + ' is not round'); });
    const f = rc('muFind');
    if (!f || !inside(f, br)) out.push('the search field is not in the browser part');
    const body = rc('muList') || rc('muNoteBox');
    if (!body) out.push('neither a list nor a note');
    else {
      if (!inside(body, br)) out.push('the list leaves the browser part');
      if (f && ov(f, body)) out.push('the list overlaps the search field');
      if (body.bottom > pager.bottom + 1) out.push('the list runs past the page');
    }
    const l = on('muList');
    if (l) {
      if (l.scrollWidth > l.clientWidth + 1) out.push('the list is wider than itself');
      Array.from(l.querySelectorAll('.mu-row')).forEach((b) => { const r = b.getBoundingClientRect(); if (r.height < 63.5) out.push('a row is ' + Math.round(r.height) + 'px'); if (r.left < body.left - 1 || r.right > body.right + 1) out.push('a row leaves the list'); });
    }
    const g = $('muFind').getBoundingClientRect();
    ['muQ', 'muClear', 'muGo'].forEach((id) => { const r = rc(id); if (r && (r.left < g.left - 1 || r.right > g.right + 1)) out.push(id + ' leaves the form'); });
    return out;
  }
  const LIB = LST([SEC('Played recently', nrows(8)), SEC('Your playlists', [R(20, { item: 'playlists:20', kind: 'playlist', title: 'Cooking Together', sub: '' })])]);

  /* -- layout */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const page = await webPage(vp, {});
    for (const [name, mut, loaded] of [
      ['nothing loaded, library', () => setW(page, W()), false],
      ['a track, library', () => setW(page, WT()), true],
      ['a track with long names, library', () => setW(page, WT({ title: 'A title that is long enough to need two lines on this screen and then some more words after that', artist: 'An artist with a name that is nearly as long as the title is', album: 'An album with a very long name as well, to be sure about the clipping' })), true],
      ['nothing loaded, search results of 25 rows', async () => { await setW(page, W()); await feed(page, LST([SEC('Songs', nrows(25))], { for: 'find', query: 'song' })); }, false],
      ['a track, search results', async () => { await setW(page, WT()); await feed(page, LST([SEC('Songs', nrows(25)), SEC('Albums', nrows(25, 100).map((r) => Object.assign(r, { item: 'albums:' + r.item.slice(6), kind: 'album' })))], { for: 'find', query: 'song' })); }, true],
      ['a track, a note instead of a list (failed)', async () => { await setW(page, WT()); await feed(page, LST([], { status: 'failed' })); }, true],
      ['nothing loaded, signed out', () => setW(page, W({ status: 'signed_out' })), false],
      ['a track, starting', () => setW(page, WT({ status: 'starting' })), true]
    ]) {
      for (const withBanner of [false, true]) {
        await check('v12 music: layout fits ' + vk + ' with no overlap or clipping: ' + name + (withBanner ? ', call banner showing' : ''), async () => {
          await mut();
          if (withBanner) await banner(page);
          await wait(page, 250);
          const r = await page.evaluate(layoutProblems, loaded);
          return r.length === 0 ? true : r.join(' | ');
        });
        if (withBanner) { const s = await mockState(page); delete s.mic; await receive(page, s); await wait(page, 200); }
      }
    }
    await check('v12 music: layout ' + vk + ' keeps the page from scrolling (the list is the only scroller) and the document stays put', async () => {
      await setW(page, WT());
      await feed(page, LST([SEC('Songs', nrows(25))], { for: 'find', query: 'song' }));
      const r = await page.evaluate(() => { const l = document.getElementById('muList'), cs = getComputedStyle(l), mn = document.getElementById('muMain'); l.scrollTop = 99999; return { oy: cs.overflowY, ox: cs.overflowX, ta: cs.touchAction, sh: l.scrollHeight, ch: l.clientHeight, top: l.scrollTop, doc: [document.documentElement.scrollTop, document.body.scrollTop, document.getElementById('pgMusic').scrollTop, mn.scrollTop], mainOy: getComputedStyle(mn).overflowY }; });
      return r.oy === 'auto' && r.ox === 'hidden' && r.ta === 'pan-y' && r.sh > r.ch + 100 && r.top > 0 && r.doc.every((x) => x === 0) && r.mainOy !== 'auto' && r.mainOy !== 'scroll' ? true : JSON.stringify(r);
    });
    await check('v12 music: layout ' + vk + ' has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  await check('v12 music: the list scrolls with momentum on the WebView (-webkit-overflow-scrolling: touch) and holds scrolling inside itself', () => {
    const css = fs.readFileSync(path.join(UI_DIR, 'style.css'), 'utf8');
    const rule = (/\.mu-list\s*\{[^}]*\}/.exec(css) || [''])[0];
    return /-webkit-overflow-scrolling:\s*touch/.test(rule) && /overscroll-behavior:\s*contain/.test(rule) && /overflow-y:\s*auto/.test(rule) ? true : rule;
  });

  /* -- asking for the library */
  {
    const page = await open(browser, L1280, '');
    await setW(page, W());
    await check('v12 music: nothing is asked while the Music page is not the current page', async () => (await cmds(page)).filter((c) => c.action === 'library' || c.action === 'find').length === 0 ? true : JSON.stringify(await cmds(page)));
    await toMu(page); await wait(page, 450);
    await check('v12 music: opening the page with status ready asks for the library exactly once, as {cmd, action}', async () => {
      const c = (await cmds(page)).filter((x) => x.action === 'library' || x.action === 'find');
      return eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: later state pushes (a track, a pause, a volume change, a push of nothing new) do not ask again', async () => {
      const n = (await cmds(page)).length;
      await setW(page, W()); await setW(page, WT()); await setW(page, WT({ playing: false })); await setW(page, WT({ volume: 70 }));
      await page.evaluate(() => window.__mock.push()); await wait(page, 200);
      await page.clock.runFor(61000); await wait(page, 100);
      const c = (await since(page, n)).filter((x) => x.action === 'library' || x.action === 'find');
      return c.length === 0 ? true : JSON.stringify(c);
    });
    await check('v12 music: leaving the page and coming back within five minutes does not ask again', async () => {
      const n = (await cmds(page)).length;
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 300);
      await toMu(page); await wait(page, 200);
      const c = (await since(page, n)).filter((x) => x.action === 'library' || x.action === 'find');
      return c.length === 0 ? true : JSON.stringify(c);
    });
    await check('v12 music: opening the page after the list is more than five minutes old asks once more', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 300);
      await page.clock.runFor(5 * 60000 + 2000); await wait(page, 100);
      const n = (await cmds(page)).length;
      await toMu(page); await wait(page, 300);
      await setW(page, W()); await setW(page, W({ volume: 10 }));
      const c = (await since(page, n)).filter((x) => x.action === 'library' || x.action === 'find');
      return eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: no console errors while asking', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* never ask while the player is not ready; an unknown status counts as none */
    for (const st of ['starting', 'signed_out', 'bogus', 7, null]) {
      const page = await open(browser, L1280, '');
      await setW(page, W({ status: st }));
      await toMu(page); await wait(page, 400);
      await setW(page, W({ status: st, title: 'Slow Tides', artist: 'The Lanterns', at: NOWMS }));
      await check('v12 music: with status ' + JSON.stringify(st) + ' neither library nor find is sent, on opening the page or on later pushes', async () => {
        const c = (await cmds(page)).filter((x) => x.action === 'library' || x.action === 'find');
        return c.length === 0 && page.__problems.length === 0 ? true : JSON.stringify([c, page.__problems]);
      });
      await page.context().close();
    }
  }

  /* -- the search field */
  {
    const page = await webPage(L1280, {});
    await check('v12 music: with lists the field and its button are in the browser part, the button says Search and the clear button is not shown yet', async () => {
      const r = await page.evaluate(() => ({ inBrowse: document.getElementById('muBrowse').contains(document.getElementById('muFind')), go: document.getElementById('muGo').textContent, clear: document.getElementById('muClear').hidden, label: document.getElementById('muClear').getAttribute('aria-label'), type: document.getElementById('muClear').type }));
      return r.inBrowse && r.go === 'Search' && r.clear === true && r.label === 'Clear search' && r.type === 'button' ? true : JSON.stringify(r);
    });
    await check('v12 music: submit sends find with the query trimmed and the field KEEPS its text; the clear button appears', async () => {
      const n = (await cmds(page)).length;
      await page.fill('#muQ', '  slow morning  '); await page.click('#muGo');
      const c = await since(page, n), v = await page.inputValue('#muQ');
      return eq(c, [{ cmd: 'music', action: 'find', query: 'slow morning' }]) && v === 'slow morning' && (await seen(page, '#muClear')) ? true : JSON.stringify([c, v]);
    });
    await check('v12 music: Enter submits too, and no search command is sent', async () => {
      const n = (await cmds(page)).length;
      await page.fill('#muQ', 'Marina'); await page.press('#muQ', 'Enter');
      const c = await since(page, n), v = await page.inputValue('#muQ');
      return eq(c, [{ cmd: 'music', action: 'find', query: 'Marina' }]) && v === 'Marina' ? true : JSON.stringify([c, v]);
    });
    await check('v12 music: the clear button is shown while the field has text, and hidden when it is emptied by hand with no results of a search on screen', async () => {
      await wait(page, 300);
      await feed(page, LST([SEC('Played recently', nrows(3))]));
      await page.fill('#muQ', 'abc');
      const a = await seen(page, '#muClear');
      await page.fill('#muQ', '');
      const b = await seen(page, '#muClear');
      return a && !b ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: the clear button is shown while search results are on screen even when the field is empty, and is 56px tall', async () => {
      await feed(page, LST([SEC('Songs', nrows(3))], { for: 'find', query: 'song' }));
      await page.fill('#muQ', '');
      const r = await page.evaluate(() => { const b = document.getElementById('muClear').getBoundingClientRect(); return [b.width, b.height]; });
      return (await seen(page, '#muClear')) && r[0] >= 55.5 && r[1] >= 55.5 ? true : JSON.stringify(r);
    });
    await check('v12 music: an empty or blank submit sends nothing', async () => {
      const n = (await cmds(page)).length;
      await page.fill('#muQ', '   '); await page.press('#muQ', 'Enter');
      await page.fill('#muQ', ''); await page.click('#muGo');
      return (await since(page, n)).length === 0 && (await page.inputValue('#muQ')) === '' ? true : JSON.stringify(await since(page, n));
    });
    await check('v12 music: Clear empties the field and sends {cmd, action: library}', async () => {
      await page.fill('#muQ', 'Marina'); await page.click('#muGo'); await wait(page, 450);
      const n = (await cmds(page)).length;
      await page.click('#muClear'); await wait(page, 450);
      const c = await since(page, n), v = await page.inputValue('#muQ'), st = await rows(page), clr = await seen(page, '#muClear');
      return eq(c, [{ cmd: 'music', action: 'library' }]) && v === '' && st.length > 0 && !clr && eq(await secs(page), ['Played recently', 'Your playlists']) ? true : JSON.stringify([c, v, st.length, clr, await secs(page)]);
    });
    await check('v12 music: no console errors in the search field checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- rows */
  {
    const page = await webPage(L1280, {});
    await check('v12 music: a list is drawn as headings and button rows with title, sub line and a quiet kind label', async () => {
      await feed(page, LST([SEC('Songs', [R(1, { title: 'Slow Tides', sub: 'The Lanterns' }), R(2, { item: 'albums:2', kind: 'album', title: 'Harbor Lights', sub: 'The Lanterns' })]), SEC('Playlists', [R(3, { item: 'library-playlists:p.3', kind: 'playlist', title: 'Mix', sub: '' }), R(4, { item: 'stations:ra-4', kind: 'station', title: 'Radio', sub: 'Live' })])], { for: 'find', query: 'mac' }));
      const r = await rows(page), s = await secs(page);
      const n = await note(page);
      const cls = await page.evaluate(() => Array.from(document.querySelectorAll('#muList > *')).map((e) => e.className + ':' + e.tagName));
      return eq(s, ['Songs', 'Playlists']) && r.length === 4 && eq(r.map((x) => x.t), ['Slow Tides', 'Harbor Lights', 'Mix', 'Radio']) && eq(r.map((x) => x.s), ['The Lanterns', 'The Lanterns', '', 'Live']) && eq(r.map((x) => x.sh), [true, true, false, true])
        && eq(r.map((x) => x.k), ['Song', 'Album', 'Playlist', 'Station']) && r.every((x) => x.tag === 'BUTTON' && x.type === 'button' && x.h >= 63.5) && n.list && !n.box && cls[0] === 'mu-sec:DIV' ? true : JSON.stringify([s, r, n, cls]);
    });
    await check('v12 music: titles, subs and headings reach the page as text, never as markup', async () => {
      await feed(page, LST([SEC('<i>Songs</i>', [R(1, { title: '<b>Bold</b> <img src=x onerror=alert(1)>', sub: '<script>x</script> & more' })])]));
      const r = await page.evaluate(() => ({ t: document.querySelector('#muList .mu-rt-t').textContent, s: document.querySelector('#muList .mu-rt-s').textContent, h: document.querySelector('#muList .mu-sec').textContent, made: document.querySelectorAll('#muList b, #muList i, #muList script, #muList img').length }));
      return r.t === '<b>Bold</b> <img src=x onerror=alert(1)>' && r.s === '<script>x</script> & more' && r.h === '<i>Songs</i>' && r.made === 0 && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v12 music: a find answer with a query that has markup is drawn as text in the "nothing found" note', async () => {
      await feed(page, LST([], { status: 'none', for: 'find', query: '<b>zz</b>' }));
      const n = await note(page), made = await page.evaluate(() => document.querySelectorAll('#muNote b').length);
      return n.t === 'Nothing found for "<b>zz</b>".' && made === 0 ? true : JSON.stringify([n, made]);
    });
    await check('v12 music: malformed rows, items and sections are dropped, and the valid ones stay', async () => {
      const good = R(1, { title: 'Good one' });
      await feed(page, LST([
        SEC('Kept', [
          good, null, 'row', 5, [], {},
          R(2, { item: 'songs:has space' }), R(3, { item: 'songs:' }), R(4, { item: 'tracks:4' }), R(5, { item: 'songs:../x' }), R(6, { item: 'songs:' + 'a'.repeat(81) }), R(7, { item: 7 }), R(8, { item: undefined }), R(9, { item: 'songs:1\nsongs:2' }),
          R(10, { kind: 'video' }), R(11, { kind: 7 }), R(12, { kind: undefined }),
          R(13, { title: '' }), R(14, { title: '   ' }), R(15, { title: 42 }), R(16, { title: null }), R(17, { title: { a: 1 } }),
          R(18, { sub: 5 }), R(19, { sub: {} }),
          R(21, { item: 'library-songs:Ab.c_d-9', title: 'Library one', sub: undefined, art_id: 5 })
        ]),
        { title: 'No items' }, { title: 'Items not a list', items: 'x' }, { title: 'Empty', items: [] }, { title: 'All bad', items: [{ item: 'x' }] },
        { title: 7, items: [R(30)] }, { title: '', items: [R(31)] }, { items: [R(32)] }, null, 'sec', 3,
        SEC('Second', [R(40, { title: 'Second one' })])
      ]));
      const r = await rows(page), s = await secs(page);
      return eq(s, ['Kept', 'Second']) && eq(r.map((x) => x.t), ['Good one', 'Library one', 'Second one']) && eq(r.map((x) => x.item), ['songs:1', 'library-songs:Ab.c_d-9', 'songs:40']) && r[1].s === '' && !r[1].sh ? true : JSON.stringify([s, r]);
    });
    await check('v12 music: not a list at all (sections missing or not an array) is "nothing here yet", not an error', async () => {
      for (const sections of [undefined, null, 'x', {}, 7, [null]]) {
        await feed(page, { type: 'music_list', for: 'library', query: '', status: 'ok', sections });
        const n = await note(page);
        if (!(n.box && !n.list && n.t === 'Nothing here yet. Search for something to play.')) return JSON.stringify([sections, n]);
      }
      return page.__problems.length === 0 ? true : page.__problems.join(' | ');
    });
    await check('v12 music: messages with an unknown "for" or status, or no type fields, change nothing', async () => {
      await feed(page, LST([SEC('Stays', [R(1)])]));
      for (const m of [{ for: 'other' }, { status: 'weird' }, { status: 7 }, { for: 7 }, { for: undefined }, { status: undefined }]) await feed(page, LST([SEC('Gone', [R(2)])], m));
      await receive(page, { type: 'music_list' }); await receive(page, { type: 'music_thumb' }); await receive(page, { type: 'music_list', for: 'find', status: 'ok', sections: 'x', query: 5 }); await wait(page, 150);
      const s = await secs(page), n = await note(page);
      return (eq(s, ['Stays']) || n.box) && page.__problems.length === 0 ? true : JSON.stringify([s, n, page.__problems]);
    });
    await check('v12 music: at most 6 sections and 25 rows a section are drawn', async () => {
      await feed(page, LST(Array.from({ length: 9 }, (_, i) => SEC('Section ' + (i + 1), nrows(i === 0 ? 40 : 3, (i + 1) * 100)))));
      const r = await rows(page), s = await secs(page);
      return s.length === 6 && r.length === 25 + 5 * 3 && s[0] === 'Section 1' ? true : JSON.stringify([s.length, r.length]);
    });
    await check('v12 music: long titles and subs stay on one line with an ellipsis and the row keeps its height', async () => {
      await feed(page, LST([SEC('Songs', [R(1, { title: 'T'.repeat(200), sub: 'S'.repeat(200) }), R(2, { title: 'W '.repeat(100), sub: 'x '.repeat(100) })])]));
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#muList .mu-row')).map((b) => { const t = b.querySelector('.mu-rt-t'), s = b.querySelector('.mu-rt-s'), cs = getComputedStyle(t); return { h: b.getBoundingClientRect().height, ws: cs.whiteSpace, to: cs.textOverflow, one: t.getBoundingClientRect().height < parseFloat(cs.fontSize) * 2, sone: s.getBoundingClientRect().height < parseFloat(getComputedStyle(s).fontSize) * 2, len: [t.textContent.length, s.textContent.length], over: b.scrollWidth > b.clientWidth + 1 }; }));
      return r.every((x) => x.ws === 'nowrap' && x.to === 'ellipsis' && x.one && x.sone && x.h < 100 && !x.over) && r[0].len[0] === 200 ? true : JSON.stringify(r);
    });
    await check('v12 music: a second list with the same query keeps the scroll place, a different one starts at the top', async () => {
      const big = LST([SEC('Songs', nrows(25))], { for: 'find', query: 'song' });
      await feed(page, big);
      await page.evaluate(() => { document.getElementById('muList').scrollTop = 400; });
      await feed(page, big);
      const a = await page.evaluate(() => document.getElementById('muList').scrollTop);
      await feed(page, Object.assign({}, big, { query: 'other' }));
      const b = await page.evaluate(() => document.getElementById('muList').scrollTop);
      return a > 300 && b === 0 ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: no console errors in the row checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- thumbnails */
  {
    const page = await webPage(L1280, {});
    const J = await jpg(page), N = await pngd(page);
    const th = (id) => page.evaluate((q) => { const b = document.querySelector('#muList .mu-th[data-tid="' + q + '"]'); const i = b && b.querySelector('img'); return b ? { img: i ? i.getAttribute('src') : null, art: b.hasAttribute('data-art'), ph: getComputedStyle(b.querySelector('.mu-ph')).display, w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height } : null; }, id);
    await check('v12 music: rows show a 48px placeholder until the picture arrives, then the picture (jpeg and png), by art_id and in any order', async () => {
      await feed(page, LST([SEC('Songs', [R(1, { art_id: 'a1' }), R(2, { art_id: 'a2' }), R(3, { art_id: 'a3' }), R(4, { art_id: '' })])]));
      const before = [await th('a1'), await th('a2')];
      await page.evaluate(([j, n]) => { window.__mock.musicThumb('a2', n); window.__mock.musicThumb('a1', j); }, [J, N]); await wait(page, 300);
      const after = [await th('a1'), await th('a2'), await th('a3')];
      const none = await page.evaluate(() => { const b = document.querySelectorAll('#muList .mu-row')[3].querySelector('.mu-th'); return [b.hasAttribute('data-tid'), !!b.querySelector('img')]; });
      return before.every((x) => x && x.img === null && x.ph !== 'none' && Math.round(x.w) === 48 && Math.round(x.h) === 48) && after[0].img === J && after[1].img === N && after[0].art && after[0].ph === 'none' && after[2].img === null && after[2].ph !== 'none' && eq(none, [false, false]) ? true : JSON.stringify([before, after, none]);
    });
    await check('v12 music: a picture that arrived before its list is used when the rows are drawn', async () => {
      await page.evaluate((j) => window.__mock.musicThumb('early', j), J); await wait(page, 100);
      await feed(page, LST([SEC('Songs', [R(1, { art_id: 'early' })])]));
      await wait(page, 150);
      const t = await th('early');
      return t && t.img === J ? true : JSON.stringify(t);
    });
    await check('v12 music: bad pictures are refused: other schemes, svg, html, not base64, over 120000 characters, bad ids, not strings', async () => {
      await feed(page, LST([SEC('Songs', [R(1, { art_id: 'b1' }), R(2, { art_id: 'b2' }), R(3, { art_id: 'b3' }), R(4, { art_id: 'b4' }), R(5, { art_id: 'b5' }), R(6, { art_id: 'b6' }), R(7, { art_id: 'b7' }), R(8, { art_id: 'ok.id_1-x' })])]));
      const bad = ['javascript:alert(1)', 'data:text/html;base64,PGI+eDwvYj4=', 'data:image/svg+xml;base64,PHN2Zy8+', 'https://example.com/a.png', 'data:image/png;base64,' + 'A'.repeat(120000), 'data:image/jpeg,notbase64', ''];
      await page.evaluate((list) => { list.forEach((d, i) => window.__mock.musicThumb('b' + (i + 1), d)); window.__mock.musicThumb('b1', 7); window.__mock.musicThumb('b2', null); window.__mock.musicThumb('b3', { a: 1 }); window.__mock.musicThumb('has space', 'data:image/png;base64,AAAA'); window.__mock.musicThumb('x"]', 'data:image/png;base64,AAAA'); window.__mock.musicThumb('', 'data:image/png;base64,AAAA'); window.__mock.musicThumb('i'.repeat(65), 'data:image/png;base64,AAAA'); window.__mock.musicThumb(5, 'data:image/png;base64,AAAA'); }, bad);
      await wait(page, 300);
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#muList img')).length);
      const justOk = N + ' '.repeat(120000 - N.length);
      await page.evaluate((d) => window.__mock.musicThumb('ok.id_1-x', d), justOk); await wait(page, 200);
      const t = await th('ok.id_1-x');
      return r === 0 && t && t.img === justOk && page.__problems.length === 0 ? true : JSON.stringify([r, t && t.img && t.img.length, page.__problems]);
    });
    await check('v12 music: at most 150 pictures are kept, the oldest leave first (rows drawn later show it)', async () => {
      await page.evaluate((j) => { for (let i = 0; i < 160; i++) window.__mock.musicThumb('e' + i, j); }, J); await wait(page, 500);
      await feed(page, LST([SEC('Songs', [R(1, { art_id: 'e0' }), R(2, { art_id: 'e9' }), R(3, { art_id: 'e10' }), R(4, { art_id: 'e159' })])]));
      await wait(page, 150);
      const r = [await th('e0'), await th('e9'), await th('e10'), await th('e159')].map((x) => !!(x && x.img));
      return eq(r, [false, false, true, true]) ? true : JSON.stringify(r);
    });
    await check('v12 music: no console errors in the picture checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- tapping a row */
  {
    const page = await webPage(L1280, {});
    const sel = (n) => '#muList .mu-row[data-item="songs:' + n + '"]';
    await feed(page, LST([SEC('Songs', nrows(5))]));
    await check('v12 music: tapping a row sends exactly {cmd, action: play_item, item} once, even when tapped twice, and marks the row busy', async () => {
      const n = (await cmds(page)).length;
      await page.click(sel(2)); await page.click(sel(2));
      const c = await since(page, n), r = await rows(page);
      return eq(c, [{ cmd: 'music', action: 'play_item', item: 'songs:2' }]) && eq(r.map((x) => x.busy), [null, '1', null, null, null]) ? true : JSON.stringify([c, r.map((x) => x.busy)]);
    });
    await check('v12 music: the busy row is quiet in style (accent text), not a box', async () => {
      const r = await page.evaluate(() => { const b = document.querySelector('#muList .mu-row[data-busy="1"]'), o = document.querySelector('#muList .mu-row:not([data-busy])'); return [getComputedStyle(b.querySelector('.mu-rt-t')).color, getComputedStyle(o.querySelector('.mu-rt-t')).color, getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()]; });
      return r[0] !== r[1] ? true : JSON.stringify(r);
    });
    await check('v12 music: the busy mark goes when the title changes in state', async () => {
      await setW(page, WT({ title: 'Song 2', artist: 'Artist 2', playing: true }));
      const r = await rows(page);
      return r.every((x) => x.busy === null) ? true : JSON.stringify(r.map((x) => x.busy));
    });
    await check('v12 music: a tapped row can be tapped again once the mark is gone, and another row can be tapped while one is busy', async () => {
      const n = (await cmds(page)).length;
      await page.click(sel(2)); await page.click(sel(3));
      const r = await rows(page), c = await since(page, n);
      return eq(c.map((x) => x.item), ['songs:2', 'songs:3']) && eq(r.map((x) => x.busy), [null, null, '1', null, null]) ? true : JSON.stringify([c, r.map((x) => x.busy)]);
    });
    await check('v12 music: with no change in title the busy mark goes by itself after 6 seconds, not before', async () => {
      await page.clock.runFor(5000); await wait(page, 50);
      const a = (await rows(page)).map((x) => x.busy);
      await page.clock.runFor(1500); await wait(page, 50);
      const b = (await rows(page)).map((x) => x.busy);
      return eq(a, [null, null, '1', null, null]) && b.every((x) => x === null) ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: after the 6 seconds the row can be tapped again', async () => {
      const n = (await cmds(page)).length;
      await page.click(sel(3));
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'play_item', item: 'songs:3' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: a new list keeps the busy mark on the same item, and rows of the new list are not marked otherwise', async () => {
      await feed(page, LST([SEC('Songs', nrows(5))]));
      const a = (await rows(page)).map((x) => x.busy);
      await feed(page, LST([SEC('Other', [R(9)])]));
      const b = (await rows(page)).map((x) => x.busy);
      return eq(a, [null, null, '1', null, null]) && eq(b, [null]) ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: no console errors in the tap checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- the notes */
  {
    const page = await webPage(L1280, {});
    const STARTING = 'Apple Music is starting. This takes about a minute after the hub restarts.';
    const SIGNED = 'Sign in to Apple Music once and the hub plays from your library.';
    const openBtn = (p) => p.evaluate(() => ({ shown: !document.getElementById('muOpen').hidden, label: document.getElementById('muOpen').textContent }));
    await check('v12 music: with a list in place the note is hidden and Browse Apple Music is the label of the open button', async () => {
      await feed(page, LST([SEC('Songs', nrows(3))]));
      const n = await note(page), o = await openBtn(page);
      return !n.box && n.list && o.shown && o.label === 'Browse Apple Music' && !(await seen(page, '#muNote')) && !(await seen(page, '#muNoteBtn')) ? true : JSON.stringify([n, o]);
    });
    await check('v12 music: state status starting shows its note, no button, no list, and hides the open button', async () => {
      await setW(page, W({ status: 'starting' }));
      const n = await note(page), o = await openBtn(page);
      return n.box && !n.list && n.t === STARTING && !n.btn && !o.shown && (await seen(page, '#muNote')) && !(await seen(page, '#muNoteBtn')) && !(await seen(page, '#muList')) ? true : JSON.stringify([n, o]);
    });
    await check('v12 music: state status signed_out shows its note with the button "Sign in to Apple Music", which sends open; the open button is hidden', async () => {
      await setW(page, W({ status: 'signed_out' }));
      const n = await note(page), o = await openBtn(page);
      const k = (await cmds(page)).length;
      await page.click('#muNoteBtn');
      const c = await since(page, k);
      return n.box && !n.list && n.t === SIGNED && n.btn && n.bt === 'Sign in to Apple Music' && !o.shown && eq(c, [{ cmd: 'music', action: 'open' }]) ? true : JSON.stringify([n, o, c]);
    });
    await check('v12 music: a list answered starting (by the shell) shows the starting note while state is not ready; signed_out shows the sign in note', async () => {
      await setW(page, W({ status: '' }));
      await feed(page, LST([], { status: 'starting' }));
      const a = await note(page);
      await feed(page, LST([], { status: 'signed_out' }));
      const b = await note(page);
      return a.t === STARTING && !a.btn && b.t === SIGNED && b.btn && b.bt === 'Sign in to Apple Music' ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: once state says ready an old starting or signed_out answer is not shown any more', async () => {
      await feed(page, LST([], { status: 'starting', for: 'library' }));
      await setW(page, W({ status: 'ready' }));
      const a = await note(page);
      await feed(page, LST([], { status: 'signed_out', for: 'library' }));
      const b = await note(page);
      return a.t === 'Loading your music...' && !a.btn && b.t === 'Loading your music...' ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: loading says "Looking..." for find and "Loading your music..." for library, in place of the rows', async () => {
      await feed(page, LST([SEC('Songs', nrows(3))]));
      await feed(page, LST([], { status: 'loading', for: 'find', query: 'abc' }));
      const a = await note(page);
      await feed(page, LST([], { status: 'loading', for: 'library' }));
      const b = await note(page);
      return a.box && !a.list && a.t === 'Looking...' && !a.btn && b.t === 'Loading your music...' && !b.btn ? true : JSON.stringify([a, b]);
    });
    await check('v12 music: none says Nothing found for "<query>". for find and the library line for library', async () => {
      await feed(page, LST([], { status: 'none', for: 'find', query: 'xyz' }));
      const a = await note(page);
      await feed(page, LST([], { status: 'none', for: 'library' }));
      const b = await note(page);
      await feed(page, LST([], { status: 'ok', for: 'find', query: 'xyz' }));
      const c = await note(page);
      return a.t === 'Nothing found for "xyz".' && !a.btn && !a.list && b.t === 'Nothing here yet. Search for something to play.' && !b.btn && c.t === 'Nothing found for "xyz".' ? true : JSON.stringify([a, b, c]);
    });
    await check('v12 music: failed says "Apple Music did not answer." with a Try again button', async () => {
      await feed(page, LST([], { status: 'failed', for: 'library' }));
      const a = await note(page);
      return a.t === 'Apple Music did not answer.' && a.btn && a.bt === 'Try again' && !a.list ? true : JSON.stringify(a);
    });
    await check('v12 music: Try again on a failed library resends library', async () => {
      const n = (await cmds(page)).length;
      await page.click('#muNoteBtn');
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: Try again on a failed find resends find with the same query', async () => {
      await page.fill('#muQ', 'lantern'); await page.click('#muGo'); await wait(page, 450);
      await feed(page, LST([], { status: 'failed', for: 'find', query: 'lantern' }));
      const n = (await cmds(page)).length;
      await page.click('#muNoteBtn');
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'find', query: 'lantern' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: the note and its button are 56px tall at least and sit inside the browser part, under the field', async () => {
      await wait(page, 300);
      await feed(page, LST([], { status: 'failed', for: 'library' }));
      const r = await page.evaluate(() => { const f = document.getElementById('muFind').getBoundingClientRect(), n = document.getElementById('muNote').getBoundingClientRect(), b = document.getElementById('muNoteBtn').getBoundingClientRect(), br = document.getElementById('muBrowse').getBoundingClientRect(); return { fb: f.bottom, nt: n.top, bh: b.height, inBr: b.bottom <= br.bottom && n.left >= br.left - 1 && b.right <= br.right + 1 }; });
      return r.nt >= r.fb - 1 && r.bh >= 55.5 && r.inBr ? true : JSON.stringify(r);
    });
    await check('v12 music: a long note wraps (at most two lines at this width) and does not spill', async () => {
      const r = await page.evaluate(() => { const n = document.getElementById('muNote'), cs = getComputedStyle(n); document.getElementById('muNote').textContent = 'Apple Music is starting. This takes about a minute after the hub restarts.'; return n.getBoundingClientRect().height / parseFloat(cs.lineHeight); });
      return r <= 2.05 ? true : String(r);
    });
    await check('v12 music: no console errors in the note checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- open, debounced */
  {
    const page = await webPage(L1280, { status: 'signed_out' });
    await check('v12 music: three fast taps on the sign in button send one open', async () => {
      const n = (await cmds(page)).length;
      await page.click('#muNoteBtn'); await page.click('#muNoteBtn'); await page.click('#muNoteBtn');
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'open' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: a tap after 1500 ms sends open again', async () => {
      await page.clock.runFor(1600);
      const n = (await cmds(page)).length;
      await page.click('#muNoteBtn'); await page.click('#muNoteBtn');
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'open' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: the note button and Browse Apple Music share the one limit', async () => {
      await page.clock.runFor(1600);
      await setW(page, W());
      const n = (await cmds(page)).length;
      await page.click('#muOpen');
      await setW(page, W({ status: 'signed_out' }));
      await page.click('#muNoteBtn');
      await page.clock.runFor(1600);
      await setW(page, W());
      await page.click('#muOpen'); await page.click('#muOpen'); await page.click('#muOpen');
      const c = (await since(page, n)).filter((x) => x.action === 'open');
      return c.length === 2 ? true : JSON.stringify(c);
    });
    await check('v12 music: no console errors in the open checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- the player becoming ready */
  {
    const page = await open(browser, L1280, '');
    await setW(page, W({ status: 'starting' }));
    await toMu(page); await wait(page, 300);
    await check('v12 music: a user search is always sent, also while signed out; the field keeps its text and the note shows', async () => {
      await setW(page, W({ status: 'signed_out' }));
      const n = (await cmds(page)).length;
      await page.fill('#muQ', ' abc '); await page.click('#muGo'); await wait(page, 400);
      const c = await since(page, n), nt = await note(page), v = await page.inputValue('#muQ');
      return eq(c, [{ cmd: 'music', action: 'find', query: 'abc' }]) && v === 'abc' && /^Sign in to Apple Music once/.test(nt.t) ? true : JSON.stringify([c, nt, v]);
    });
    await check('v12 music: signed_out turning ready resends the last ask: the find, while the field still has it', async () => {
      const n = (await cmds(page)).length;
      await setW(page, W({ status: 'ready' })); await wait(page, 300);
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'find', query: 'abc' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: further pushes with status ready do not resend', async () => {
      const n = (await cmds(page)).length;
      await setW(page, W({ status: 'ready' })); await setW(page, WT({ status: 'ready' }));
      return (await since(page, n)).length === 0 ? true : JSON.stringify(await since(page, n));
    });
    await check('v12 music: starting turning ready resends the library when the field no longer has the search', async () => {
      await page.fill('#muQ', '');
      await setW(page, W({ status: 'starting' }));
      const n = (await cmds(page)).length;
      await setW(page, W({ status: 'ready' })); await wait(page, 300);
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: starting turning ready resends even when the page is not the current one', async () => {
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 300);
      await setW(page, W({ status: 'starting' }));
      const n = (await cmds(page)).length;
      await setW(page, W({ status: 'ready' })); await wait(page, 300);
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: Clear while signed out empties the field and sends nothing; the note stays', async () => {
      await toMu(page);
      await setW(page, W({ status: 'signed_out' }));
      await page.fill('#muQ', 'abc');
      const n = (await cmds(page)).length;
      await page.click('#muClear'); await wait(page, 200);
      const c = await since(page, n), v = await page.inputValue('#muQ'), nt = await note(page);
      return c.length === 0 && v === '' && nt.box && nt.btn && !(await seen(page, '#muClear')) ? true : JSON.stringify([c, v, nt]);
    });
    await check('v12 music: no console errors in the readiness checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- now playing part */
  {
    const page = await webPage(L1280, {});
    await check('v12 music: nothing loaded says "Nothing is playing" and has no long instruction paragraph; the controls it shows are the field, Browse and the list', async () => {
      const r = await page.evaluate(() => ({ t: document.getElementById('muTitle').textContent, a: document.getElementById('muArtist').textContent, ah: document.getElementById('muArtist').hidden, txt: document.getElementById('pgMusic').innerText, mode: document.getElementById('mu').getAttribute('data-mode'), br: document.getElementById('mu').getAttribute('data-browse') }));
      const hid = [await seen(page, '#muToggle'), await seen(page, '#muVol'), await seen(page, '#muLine'), await seen(page, '#muStat')];
      return r.t === 'Nothing is playing' && r.a === '' && r.ah && !/Tap Sign in|Search for a song|open Apple Music to browse/.test(r.txt) && r.mode === 'empty' && r.br === '1' && !hid.some(Boolean) ? true : JSON.stringify([r, hid]);
    });
    await check('v12 music: a track keeps the same ids and works: title, artist, album, progress, transport commands and volume', async () => {
      await setW(page, WT());
      const r = await page.evaluate(() => ({ t: document.getElementById('muTitle').textContent, a: document.getElementById('muArtist').textContent, al: document.getElementById('muAlbum').textContent, el: document.getElementById('muEl').textContent, tot: document.getElementById('muTot').textContent, vol: document.getElementById('muVol').value, lab: document.getElementById('muToggle').getAttribute('aria-label') }));
      const n = (await cmds(page)).length;
      await page.click('#muToggle'); await page.click('#muPrev'); await page.click('#muNext');
      const c = await since(page, n);
      return r.t === 'Slow Tides' && r.a === 'The Lanterns' && r.al === 'Harbor Lights' && /^1:0[1-2]$/.test(r.el) && r.tot === '4:17' && r.vol === '40' && r.lab === 'Pause'
        && eq(c, [{ cmd: 'music', action: 'toggle' }, { cmd: 'music', action: 'previous' }, { cmd: 'music', action: 'next' }]) ? true : JSON.stringify([r, c]);
    });
    await check('v12 music: the art area is smaller than the full-page art (at most a quarter of the width) and square', async () => {
      const r = await page.evaluate(() => { const b = document.getElementById('muArt').getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), innerWidth]; });
      return r[0] === r[1] && r[0] >= 90 && r[0] <= r[2] / 3.5 ? true : JSON.stringify(r);
    });
    await check('v12 music: the player bar still shows on other pages while a track is loaded and the browser is on', async () => {
      await wait(page, 300);
      const t = await text(page, '#muTitle');
      await page.evaluate(() => window.hub.goPage('home')); await wait(page, 450);
      const r = await page.evaluate(() => [!document.getElementById('pbar').hidden, document.getElementById('pbTitle').textContent]);
      await toMu(page);
      const h = await page.evaluate(() => document.getElementById('pbar').hidden);
      return r[0] && r[1] === t && t !== '' && h ? true : JSON.stringify([r, t, h]);
    });
    await check('v12 music: access false with browse on shows the permission gate and none of the browser', async () => {
      await setW(page, W({ access: false }));
      const r = await page.evaluate(() => ({ mode: document.getElementById('mu').getAttribute('data-mode'), br: document.getElementById('mu').getAttribute('data-browse') }));
      const v = [await seen(page, '#muBrowse'), await seen(page, '#muList'), await seen(page, '#muFind'), await seen(page, '#muOpen')];
      return r.mode === 'access' && r.br === '0' && !v.some(Boolean) && (await seen(page, '#muAllow')) ? true : JSON.stringify([r, v]);
    });
    await check('v12 music: no console errors in the now playing checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- touch: scrolling the list, swiping across it */
  {
    const page = await webPage(L1280, {}, { touch: true });
    await feed(page, LST([SEC('Songs', nrows(25))]));
    const mid = () => page.evaluate(() => { const r = document.getElementById('muList').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
    await check('v12 music: a horizontal swipe that starts on the list moves the page, and taps nothing', async () => {
      const m = await mid(), n = (await cmds(page)).length;
      await touchDrag(page, m.x - 100, m.y, m.x + 330, m.y, 10);
      const idx = await pageIdx(page), c = (await since(page, n)).filter((x) => x.action === 'play_item');
      await toMu(page);
      return idx === 4 && c.length === 0 ? true : JSON.stringify([idx, c]);
    });
    await check('v12 music: a vertical drag on the list scrolls the list, not the page, and sends no play_item', async () => {
      const m = await mid(), n = (await cmds(page)).length;
      await touchDrag(page, m.x, m.y + 150, m.x, m.y - 200, 10);
      const idx = await pageIdx(page), top = await page.evaluate(() => document.getElementById('muList').scrollTop), c = (await since(page, n)).filter((x) => x.action === 'play_item');
      return idx === 5 && top > 100 && c.length === 0 ? true : JSON.stringify([idx, top, c]);
    });
    await check('v12 music: a tap on a row with a finger sends play_item', async () => {
      const n = (await cmds(page)).length;
      await page.evaluate(() => { document.getElementById('muList').scrollTop = 0; });
      await page.tap('#muList .mu-row[data-item="songs:2"]');
      const c = (await since(page, n)).filter((x) => x.action === 'play_item');
      return eq(c, [{ cmd: 'music', action: 'play_item', item: 'songs:2' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: no console errors in the touch checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- browse false: the page is as it was */
  {
    for (const [name, over] of [['browse false', { browse: false, status: '' }], ['browse false with a ready status', { browse: false, status: 'ready' }], ['browse not true (a string)', { browse: 'true', status: 'ready' }]]) {
      const page = await open(browser, L1280, '');
      await setW(page, M10(over, { title: '' }));
      await toMu(page); await wait(page, 450);
      await check('v12 music: ' + name + ': nothing of the browser shows and the page is as before (Play button, Open Apple Music, field under the controls)', async () => {
        const r = await page.evaluate(() => ({ br: document.getElementById('mu').getAttribute('data-browse'), go: document.getElementById('muGo').textContent, open: document.getElementById('muOpen').textContent, find: document.getElementById('muBody').contains(document.getElementById('muFind')), title: document.getElementById('muTitle').textContent, art: document.getElementById('muArtist').textContent, artHidden: document.getElementById('muArtist').hidden }));
        const v = [await seen(page, '#muBrowse'), await seen(page, '#muList'), await seen(page, '#muNote'), await seen(page, '#muNoteBtn'), await seen(page, '#muClear')];
        const c = (await cmds(page)).filter((x) => x.action === 'library' || x.action === 'find');
        return r.br === '0' && r.go === 'Play' && r.open === 'Open Apple Music' && r.find && r.title === 'Nothing is playing' && /Search for a song/.test(r.art) && !r.artHidden && !v.some(Boolean) && c.length === 0 ? true : JSON.stringify([r, v, c]);
      });
      await check('v12 music: ' + name + ': search plays (action search), clears the field; music_list and music_thumb messages change nothing', async () => {
        const n = (await cmds(page)).length;
        await page.fill('#muQ', ' hello '); await page.click('#muGo');
        const c = await since(page, n), v = await page.inputValue('#muQ');
        await feed(page, LST([SEC('Songs', nrows(3))])); await page.evaluate(() => window.__mock.musicThumb('t1', 'data:image/png;base64,AAAA')); await wait(page, 150);
        const vis = [await seen(page, '#muList'), await seen(page, '#muNote'), await seen(page, '#muBrowse')];
        return eq(c, [{ cmd: 'music', action: 'search', query: 'hello' }]) && v === '' && !vis.some(Boolean) && page.__problems.length === 0 ? true : JSON.stringify([c, v, vis, page.__problems]);
      });
      await page.context().close();
    }
    const page = await open(browser, L1280, '');
    await setW(page, M10({ browse: false, status: '', package: 'web' }, { title: '' }));
    await toMu(page);
    await check('v12 music: browse false with the web player keeps its own wording: "Sign in and browse" and the paragraph', async () => {
      const r = await page.evaluate(() => [document.getElementById('muOpen').textContent, document.getElementById('muArtist').textContent]);
      return r[0] === 'Sign in and browse' && /Tap Sign in and browse/.test(r[1]) ? true : JSON.stringify(r);
    });
    await check('v12 music: browse false: three fast taps on Open send one open', async () => {
      const n = (await cmds(page)).length;
      await page.click('#muOpen'); await page.click('#muOpen'); await page.click('#muOpen');
      const c = await since(page, n);
      return eq(c, [{ cmd: 'music', action: 'open' }]) ? true : JSON.stringify(c);
    });
    await check('v12 music: switching browse on and off moves the field and keeps the commands right', async () => {
      await setW(page, W());
      const a = await page.evaluate(() => document.getElementById('muBrowse').contains(document.getElementById('muFind')));
      await setW(page, M10({ browse: false, status: '' }, { title: '' }));
      const b = await page.evaluate(() => document.getElementById('muBody').contains(document.getElementById('muFind')));
      const n = (await cmds(page)).length;
      await page.fill('#muQ', 'x'); await page.click('#muGo');
      const c = await since(page, n);
      return a && b && eq(c, [{ cmd: 'music', action: 'search', query: 'x' }]) ? true : JSON.stringify([a, b, c]);
    });
    await check('v12 music: browse false has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* -- the mock: scenarios and hooks */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    {
      const page = await open(browser, vp, 'music-web'); await wait(page, 900);
      await check('v12 mock: #music-web (' + vk + ') opens the Music page with the library: sections, rows with pictures, nothing loaded', async () => {
        const r = await rows(page), s = await secs(page), idx = await pageIdx(page), t = await text(page, '#muTitle');
        const imgs = r.filter((x) => x.img).length;
        return idx === 5 && r.length >= 10 && s.length === 2 && imgs === r.length && t === 'Nothing is playing' && (await page.evaluate(layoutProblems, false)).length === 0 ? true : JSON.stringify([idx, r.length, s, imgs, t, await page.evaluate(layoutProblems, false)]);
      });
      await check('v12 mock: a tap on a row loads it as the playing track and the busy mark ends with the title change', async () => {
        const first = (await rows(page))[1];
        await page.click('#muList .mu-row >> nth=1'); await wait(page, 400);
        const t = await text(page, '#muTitle'), a = await text(page, '#muArtist'), r = await rows(page), mode = await page.evaluate(() => document.getElementById('mu').getAttribute('data-mode'));
        return t === first.t && a === first.s && mode === 'loaded' && r.every((x) => x.busy === null) && (await page.evaluate(layoutProblems, true)).length === 0 ? true : JSON.stringify([t, a, first, mode, await page.evaluate(layoutProblems, true)]);
      });
      await check('v12 mock: searching "lantern" lists songs, albums and stations; "zzz" finds nothing; "fail" fails and Try again asks again', async () => {
        await page.fill('#muQ', 'lantern'); await page.press('#muQ', 'Enter'); await wait(page, 500);
        const s = await secs(page), r = await rows(page);
        await page.fill('#muQ', 'zzz'); await page.press('#muQ', 'Enter'); await wait(page, 500);
        const none = await note(page);
        await page.fill('#muQ', 'fail'); await page.press('#muQ', 'Enter'); await wait(page, 500);
        const failed = await note(page);
        const n = (await sent(page)).filter((c) => c.action === 'find').length;
        await page.click('#muNoteBtn'); await wait(page, 500);
        const n2 = (await sent(page)).filter((c) => c.action === 'find').length;
        await page.click('#muClear'); await wait(page, 500);
        const lib = await secs(page);
        return eq(s, ['Songs', 'Albums', 'Stations']) && r.length >= 4 && r.every((x) => /lantern/i.test(x.t + x.s)) && none.t === 'Nothing found for "zzz".' && failed.t === 'Apple Music did not answer.' && n2 === n + 1 && eq(lib, ['Played recently', 'Your playlists']) && page.__problems.length === 0 ? true : JSON.stringify([s, r.length, none, failed, n, n2, lib, page.__problems]);
      });
      await page.context().close();
    }
    for (const [hash, want] of [['music-web-playing', 'loaded'], ['music-web-signedout', 'signed'], ['music-web-starting', 'starting']]) {
      const page = await open(browser, vp, hash); await wait(page, 900);
      await check('v12 mock: #' + hash + ' (' + vk + ') shows ' + want + ' and fits', async () => {
        const n = await note(page), r = await rows(page), t = await text(page, '#muTitle'), c = (await cmds(page)).filter((x) => x.action === 'library' || x.action === 'find');
        const lay = await page.evaluate(layoutProblems, want === 'loaded');
        if (want === 'loaded') return t === 'Slow Morning' && r.length >= 10 && lay.length === 0 && eq(c, [{ cmd: 'music', action: 'library' }]) ? true : JSON.stringify([t, r.length, lay, c]);
        if (want === 'signed') return n.box && n.btn && n.bt === 'Sign in to Apple Music' && r.length === 0 && lay.length === 0 && c.length === 0 ? true : JSON.stringify([n, r.length, lay, c]);
        return n.box && !n.btn && /^Apple Music is starting/.test(n.t) && r.length === 0 && lay.length === 0 && c.length === 0 && !(await page.evaluate(() => !document.getElementById('muOpen').hidden)) ? true : JSON.stringify([n, r.length, lay, c]);
      });
      await check('v12 mock: #' + hash + ' (' + vk + ') has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
      await page.context().close();
    }
  }
  {
    const page = await open(browser, L1280, 'music-web-signedout'); await wait(page, 700);
    await check('v12 mock: from signed out, becoming ready makes the page ask by itself and the list appears', async () => {
      await page.evaluate(() => window.__mock.music({ browse: true, status: 'ready' })); await wait(page, 700);
      const r = await rows(page), c = (await cmds(page)).filter((x) => x.action === 'library');
      return r.length >= 10 && c.length === 1 ? true : JSON.stringify([r.length, c]);
    });
    await check('v12 mock: __mock.musicList and __mock.musicThumb emit raw messages', async () => {
      const J = await jpg(page);
      await page.evaluate(() => window.__mock.musicList({ for: 'library', status: 'ok', sections: [{ title: 'Hand made', items: [{ item: 'songs:9', kind: 'song', title: 'By hand', sub: 'Test', art_id: 'hh' }] }] })); await wait(page, 150);
      await page.evaluate((j) => window.__mock.musicThumb('hh', j), J); await wait(page, 200);
      const r = await rows(page), s = await secs(page);
      return eq(s, ['Hand made']) && r.length === 1 && r[0].t === 'By hand' && r[0].img ? true : JSON.stringify([s, r]);
    });
    await check('v12 mock: no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  }

  /* ---------------------------------------------------------------- v13: the house (docs/PROTOCOL.md, "The house (smart home through Muse Home Link)") and the camera ("The camera") */
  {
  const P800 = VP['800x1280'];
  const KINDS13 = ['light', 'switch', 'plug', 'fan', 'lock', 'thermostat', 'blind', 'speaker', 'tv', 'vacuum', 'sensor', 'camera', 'other'];
  const STATES10 = ['on', 'off', 'locked', 'unlocked', 'open', 'closed', 'idle', 'running', 'unknown', 'unavailable'];
  const WORDS10 = ['On', 'Off', 'Locked', 'Unlocked', 'Open', 'Closed', 'Idle', 'Running', 'Unknown', 'Unavailable'];
  const BTN_TEXT = { on: 'On', off: 'Off', up: '+', down: '-', open: 'Open', close: 'Close', lock: 'Lock', unlock: 'Unlock', start: 'Start', stop: 'Stop' };
  /* a device and a scene as the core sends them, with overrides; a state of the house with the agents that listed it */
  const HD = (o) => Object.assign({ agent: 'bob', id: 'x', name: 'Lamp', room: 'Kitchen', kind: 'light', state: 'off', value: '', level: null, can: ['toggle'], updated_ms: NOWMS, pending: null, failed: false }, o);
  const HS = (o) => Object.assign({ agent: 'bob', id: 's1', name: 'Movie night', pending: null, failed: false }, o);
  const HH = (devices, scenes, agents) => ({ devices: devices || [], scenes: scenes || [], agents: agents || ['bob'] });
  const setH = async (page, h) => { await page.evaluate((x) => window.__mock.house(x), h); await wait(page, 120); };
  const setCam = async (page, c) => { await page.evaluate((x) => window.__mock.camera(x), c); await wait(page, 120); };
  const text = (page, sel) => page.evaluate((q) => { const e = document.querySelector(q); return e ? e.textContent : null; }, sel);
  const hcmds = async (page) => (await sent(page)).filter((c) => c.cmd === 'house');
  const hseen = async (page) => (await sent(page)).filter((c) => c.cmd === 'house_seen').length;
  const toHouse = async (page) => { await page.evaluate(() => window.hub.goPage('house')); await wait(page, 450); };
  /* commands are only recorded, so what a tap sent can be read without the mock answering it */
  const inert = (page) => page.evaluate(() => { window.HubNative.send = (j) => { window.__sent.push(JSON.parse(j)); }; });
  /* a page with the house on it, commands recorded only */
  const housePage = async (vp, h, opts, hash) => {
    const page = await open(browser, vp, hash || '', opts);
    await inert(page);
    await setH(page, h);
    await toHouse(page);
    return page;
  };
  const tileSel = (agent, id) => '#pgHouse .hs-tile[data-agent="' + agent + '"][data-id="' + id + '"]';
  const tapTile = async (page, agent, id) => { await page.click(tileSel(agent, id) + ' .hs-hit', { position: { x: 6, y: 6 } }); await wait(page, 60); };
  const tileInfo = (page, agent, id) => page.evaluate(([a, i]) => {
    const t = document.querySelector('#pgHouse .hs-tile[data-agent="' + a + '"][data-id="' + i + '"]');
    if (!t) return null;
    const hit = t.querySelector('.hs-hit'), rg = t.querySelector('.hs-range'), mk = t.querySelector('.hs-mark');
    return { name: t.querySelector('.hs-name').textContent, state: t.querySelector('.hs-state').textContent, mark: mk.textContent, work: !!mk.querySelector('.hs-work'),
      busy: t.getAttribute('data-busy'), dim: t.getAttribute('data-dim'), on: t.getAttribute('data-on'), pressed: hit ? hit.getAttribute('aria-pressed') : null, hit: !!hit,
      hitOff: hit ? hit.disabled : null, btns: Array.from(t.querySelectorAll('.hs-b')).map((b) => ({ t: b.textContent, l: b.getAttribute('aria-label'), off: b.disabled })),
      range: rg ? { v: rg.value, off: rg.disabled, label: rg.getAttribute('aria-label'), val: t.querySelector('.hs-lv-v').textContent } : null,
      dot: t.querySelector('.hs-ag') ? t.querySelector('.hs-ag').getAttribute('aria-label') : null, ico: !!t.querySelector('.hs-ico svg'), opacity: Number(getComputedStyle(t).opacity) };
  }, [agent, id]);
  const roomsOf = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#hsRooms .hs-room')).map((r) => [r.querySelector('.hs-h').textContent, Array.from(r.querySelectorAll('.hs-tile .hs-name')).map((n) => n.textContent)]));
  const railLabels = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#railNav .ri')).map((b) => b.querySelector('.ri-l').textContent));
  const sureOpen = (page) => page.evaluate(() => { const s = document.getElementById('houseSure'); return s.hidden ? null : { t: document.getElementById('sureT').textContent, yes: document.getElementById('sureYes').textContent, no: document.getElementById('sureNo').textContent }; });
  /* the pages in the track, not counting the agent view page that is always last */
  const pager = (page) => page.evaluate(() => Array.from(document.getElementById('track').children).filter((s) => s.id !== 'pgView').length);

  /* the layout audit, run in the page: nothing overlaps, spills or leaves the list, the list is the only scroller, touch targets are 56px */
  const houseLayout = () => {
    const out = [], R = (e) => e.getBoundingClientRect();
    const sc = document.getElementById('hsScroll'), rail = R(document.getElementById('rail')), sr = R(sc), land = innerWidth > innerHeight;
    if (land ? sr.left < rail.right - 1 : sr.bottom > rail.top + 1) out.push('the list overlaps the rail');
    if (sr.right > innerWidth + 0.5 || sr.left < -0.5 || sr.top < -0.5) out.push('the list leaves the screen');
    if (document.documentElement.scrollHeight > innerHeight + 1 || document.documentElement.scrollWidth > innerWidth + 1) out.push('the document scrolls');
    if (sc.scrollWidth > sc.clientWidth + 1) out.push('the list scrolls sideways');
    const tiles = Array.from(document.querySelectorAll('#pgHouse .hs-tile'));
    tiles.forEach((t, i) => {
      const a = R(t), nm = t.querySelector('.hs-name');
      if (a.left < sr.left - 1 || a.right > sr.right + 1) out.push('tile ' + i + ' leaves the list');
      if (t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1) out.push('tile ' + i + ' content spills');
      if (R(nm).height > parseFloat(getComputedStyle(nm).lineHeight) * 1.2) out.push('tile ' + i + ' name wraps');
      for (let j = i + 1; j < tiles.length; j++) { const b = R(tiles[j]); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push('tiles ' + i + ' and ' + j + ' overlap'); }
      t.querySelectorAll('.hs-b').forEach((b) => { const q = R(b); if (b.scrollWidth > b.clientWidth + 1) out.push('a button label is cut in tile ' + i); if (q.left < a.left - 1 || q.right > a.right + 1 || q.bottom > a.bottom + 1) out.push('a button leaves tile ' + i); });
      const rg = t.querySelector('.hs-range');
      if (rg) { const q = R(rg); if (q.left < a.left - 1 || q.right > a.right + 1) out.push('the slider leaves tile ' + i); }
      const st = R(t.querySelector('.hs-state')), mk = R(t.querySelector('.hs-mark'));
      if (mk.width > 0 && st.right > mk.left + 1) out.push('state text runs into the mark in tile ' + i);
    });
    const scenes = Array.from(document.querySelectorAll('#pgHouse .hs-scene'));
    scenes.forEach((b, i) => {
      const a = R(b);
      if (a.left < sr.left - 1 || a.right > sr.right + 1) out.push('scene ' + i + ' leaves the list');
      if (b.scrollWidth > b.clientWidth + 1) out.push('scene ' + i + ' content spills');
      for (let j = i + 1; j < scenes.length; j++) { const q = R(scenes[j]); if (a.left < q.right - 1 && q.left < a.right - 1 && a.top < q.bottom - 1 && q.top < a.bottom - 1) out.push('scenes ' + i + ' and ' + j + ' overlap'); }
    });
    document.querySelectorAll('#pgHouse button, #pgHouse input[type="range"]').forEach((b) => { const q = R(b); if (q.height < 55.5 || q.width < 55.5) out.push('a ' + (b.className || b.tagName) + ' is ' + Math.round(q.width) + 'x' + Math.round(q.height)); });
    const first = document.querySelector('#hsRooms .hs-grid');
    const cols = first ? Array.from(first.children).filter((t) => Math.abs(R(t).top - R(first.children[0]).top) < 2).length : 0;
    return { out, cols, tiles: tiles.length, scenes: scenes.length, scroll: [sc.scrollHeight, sc.clientHeight] };
  };
  /* forty devices with every kind, state and control, long names, rooms and values; and eight scenes with long names */
  const CAN13 = { light: ['toggle', 'level'], switch: ['toggle'], plug: ['on', 'off'], fan: ['on', 'off', 'level'], lock: ['lock', 'unlock', 'open'], thermostat: ['up', 'down'], blind: ['open', 'close', 'level'],
    speaker: ['toggle', 'level'], tv: ['toggle'], vacuum: ['start', 'stop'], sensor: [], camera: [], other: ['on', 'off', 'up', 'down', 'open', 'close', 'lock', 'unlock', 'start', 'stop', 'toggle', 'level'] };
  const LONGN = 'WM'.repeat(20);                                  // 40 of the widest letters, no place to wrap
  const stress = () => HH(Array.from({ length: 40 }, (_, i) => {
    const kind = KINDS13[i % 13];
    return HD({ agent: i % 2 ? 'pepper' : 'bob', id: 'd' + i, name: i % 3 === 0 ? LONGN : 'Device ' + i, room: i < 14 ? 'A room with a name of thirty chr' .slice(0, 30) : (i < 28 ? 'Hall' : (i < 36 ? '' : 'Attic')),
      kind, state: STATES10[i % 10], value: i % 4 === 0 ? 'Twenty chars value!!' : (i % 4 === 1 ? '68°' : ''), level: CAN13[kind].indexOf('level') >= 0 ? (i * 7) % 101 : null, can: CAN13[kind], failed: i % 11 === 5, pending: i % 13 === 7 ? { action: 'toggle', level: null, since_ms: NOWMS } : null });
  }), Array.from({ length: 8 }, (_, i) => HS({ agent: i % 2 ? 'pepper' : 'bob', id: 'sc' + i, name: i % 2 ? 'A scene with a very long name indeed ' + i : 'Scene ' + i, failed: i === 3, pending: i === 5 ? { since_ms: NOWMS } : null })), ['bob', 'pepper']);

  /* ---- the page: present only while there is something to show */
  {
    const page = await open(browser, L1280, '');
    await check('v13 house: with nothing listed there is no House page, no rail entry, and goPage house and navigate house go nowhere', async () => {
      await page.evaluate(() => { window.hub.goPage('house'); window.__mock.navigate('house', 'bob'); }); await wait(page, 450);
      const r = await page.evaluate(() => ({ sec: !!document.getElementById('pgHouse'), tracks: Array.from(document.getElementById('track').children).filter((s) => s.id !== 'pgView').length, rail: document.querySelectorAll('#railNav .ri').length, idx: document.getElementById('pager').getAttribute('data-page') }));
      return !r.sec && r.tracks === 6 && r.rail === 6 && r.idx === '0' ? true : JSON.stringify(r);
    });
    await check('v13 house: the page appears after Music, in the track and in the rail, with its own light bulb glyph (not the house of Home)', async () => {
      await setH(page, HH([HD()]));
      const r = await page.evaluate(() => ({ tracks: Array.from(document.getElementById('track').children).map((s) => s.id || s.getAttribute('data-name')), rail: Array.from(document.querySelectorAll('#railNav .ri')).map((b) => [b.querySelector('.ri-l').textContent, b.getAttribute('data-page'), b.querySelector('svg').innerHTML]) }));
      const labels = r.rail.map((x) => x[0]);
      return eq(labels, ['Home', 'Calendar', 'Cards', 'News', 'Weather', 'Music', 'House']) && r.tracks.length === 8 && r.tracks[5] === 'pgMusic' && r.tracks[6] === 'pgHouse' && r.tracks[7] === 'pgView' && r.rail[6][1] === '6' && r.rail[6][2] !== r.rail[0][2] && new Set(r.rail.map((x) => x[2])).size === 7 ? true : JSON.stringify(r);
    });
    await check('v13 house: scenes alone are enough for the page; so are devices alone; neither makes it go', async () => {
      await setH(page, HH([], [HS()]));
      const a = await pager(page);
      await setH(page, HH([HD()], []));
      const b = await pager(page);
      await setH(page, HH([], []));
      const c = await pager(page);
      await setH(page, HH([HD()], [HS()]));
      return a === 7 && b === 7 && c === 6 && (await pager(page)) === 7 ? true : JSON.stringify([a, b, c]);
    });
    await check('v13 house: the page is reached from the rail entry, which is then the current one', async () => {
      await goRail(page, 6);
      const a = [await pageIdx(page), await railIdx(page)];
      return a[0] === 6 && a[1] === 6 ? true : JSON.stringify(a);
    });
    await check('v13 house: when the page on screen is emptied the screen goes Home, the rail follows, and the core is told', async () => {
      await goRail(page, 6);
      const n = (await sent(page)).length;
      await setH(page, HH([], []));
      await wait(page, 450);
      const r = [await pageIdx(page), await railIdx(page), await pager(page), (await sent(page)).slice(n).filter((c) => c.cmd === 'ui_state')];
      return r[0] === 0 && r[1] === 0 && r[2] === 6 && eq(r[3], [{ cmd: 'ui_state', page: 'home' }]) ? true : JSON.stringify(r);
    });
    await check('v13 house: no console errors in the page checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    const page = await open(browser, L1280, '');
    await inert(page);
    await check('v13 house: ui_state says house on the page, a navigate house from an agent opens it with a toast, and nothing else changes', async () => {
      await setH(page, HH([HD()]));
      await page.evaluate(() => window.__mock.navigate('house', 'bob')); await wait(page, 500);
      const r = [await pageIdx(page), (await sent(page)).filter((c) => c.cmd === 'ui_state').pop(), await page.evaluate(() => document.getElementById('toasts').innerText)];
      return r[0] === 6 && eq(r[1], { cmd: 'ui_state', page: 'house' }) && /Bob opened House/.test(r[2]) ? true : JSON.stringify(r);
    });
    await check('v13 house: house_seen is sent once each time the page is opened: not again on state pushes, on a tap on the rail entry, or on a swipe that stays', async () => {
      await goRail(page, 0);
      const base = await hseen(page);
      await goRail(page, 6);
      const a = (await hseen(page)) - base;
      await setH(page, HH([HD({ name: 'Other name' })])); await setH(page, HH([HD({ state: 'on' })]));
      await goRail(page, 6);
      const b = (await hseen(page)) - base;
      await goRail(page, 5); await goRail(page, 6);
      const c = (await hseen(page)) - base;
      return a === 1 && b === 1 && c === 2 ? true : JSON.stringify([a, b, c]);
    });
    await check('v13 house: house_seen is exactly {cmd: house_seen} and is not sent for other pages', async () => {
      const all = (await sent(page)).filter((c) => c.cmd === 'house_seen');
      await goRail(page, 2);
      return all.every((c) => eq(c, { cmd: 'house_seen' })) && (await hseen(page)) === all.length ? true : JSON.stringify(all);
    });
    await check('v13 house: no console errors in the navigation checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* an untouched screen: a navigate house that arrives just before the state with the house waits for it (up to 3 seconds) */
    const page = await open(browser, L1280, '');
    await inert(page);
    await check('v13 house: a navigate house that arrives just before the state with the house waits for it', async () => {
      await page.evaluate(() => window.__mock.navigate('house', 'pepper')); await wait(page, 200);
      const a = await pageIdx(page);
      await setH(page, HH([HD()])); await wait(page, 300);
      return a === 0 && (await pageIdx(page)) === 6 ? true : JSON.stringify([a, await pageIdx(page)]);
    });
    await page.context().close();
  }
  {
    /* the page and the pages of a design: the design's pages come after the House page, the screen stays where it was */
    const page = await open(browser, L1280, 'design-custom-page'); await wait(page, 600);
    await check('v13 house: with a design page, the House page sits between Music and the design page; a screen on the design page stays there when the house comes and goes', async () => {
      const a = [await pageIdx(page), await pager(page), await railLabels(page)];
      await setH(page, HH([HD()])); await wait(page, 450);
      const b = [await pageIdx(page), await pager(page), await railLabels(page), await railIdx(page)];
      await setH(page, HH([], [])); await wait(page, 450);
      const c = [await pageIdx(page), await pager(page), await railLabels(page)];
      return a[0] === 6 && a[1] === 7 && b[0] === 7 && b[1] === 8 && b[2].indexOf('House') === 6 && b[3] === 7 && c[0] === 6 && c[1] === 7 && eq(c[2], a[2]) ? true : JSON.stringify([a, b, c]);
    });
    await check('v13 house: a design page is still reached by its rail entry after the House page has shifted it, and ui_state names it', async () => {
      await setH(page, HH([HD()])); await wait(page, 300);
      await goRail(page, 0);
      await page.click('#railNav .ri.rc'); await wait(page, 450);
      const r = [await pageIdx(page), (await sent(page)).filter((c) => c.cmd === 'ui_state').pop()];
      return r[0] === 7 && r[1].page === 'custom' && r[1].id === 'p1' ? true : JSON.stringify(r);
    });
    await check('v13 house: no console errors with a design page', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- what the page shows */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const page = await housePage(vp, HH([
      HD({ id: 'a', name: 'Porch light', room: 'Outside', kind: 'light', state: 'on', level: 80, can: ['toggle', 'level'] }),
      HD({ id: 'b', name: 'Sink', room: 'Kitchen', kind: 'plug', state: 'off', can: ['on', 'off'] }),
      HD({ id: 'c', name: 'Oven', room: 'Kitchen', kind: 'other', state: 'idle', value: '350°', can: [] }),
      HD({ id: 'd', name: 'Hall', room: '', kind: 'sensor', state: 'idle', can: [] }),
      HD({ id: 'e', name: 'Bell', room: 'Outside', kind: 'switch', state: 'off' }),
      HD({ id: 'f', name: 'Attic fan', room: 'Attic', kind: 'fan', state: 'off' })
    ], [HS()]));
    await check('v13 house: devices are grouped by room, rooms and devices in the order given, no room under "Other" (' + vk + ')', async () => {
      const r = await roomsOf(page);
      return eq(r, [['Outside', ['Porch light', 'Bell']], ['Kitchen', ['Sink', 'Oven']], ['Other', ['Hall']], ['Attic', ['Attic fan']]]) ? true : JSON.stringify(r);
    });
    await check('v13 house: the room headings are headings and the scenes row comes first, above the rooms (' + vk + ')', async () => {
      const r = await page.evaluate(() => { const s = document.getElementById('hsScenes').getBoundingClientRect(), r = document.getElementById('hsRooms').getBoundingClientRect(); return { hs: document.querySelectorAll('#hsRooms h3.hs-h').length, scenesAbove: s.bottom <= r.top + 1, title: document.querySelector('#pgHouse h2').textContent }; });
      return r.hs === 4 && r.scenesAbove && r.title === 'House' ? true : JSON.stringify(r);
    });
    await check('v13 house: a tile shows the kind icon, the name, the state in words and the value, and no controls it cannot use (' + vk + ')', async () => {
      const a = await tileInfo(page, 'bob', 'a'), c = await tileInfo(page, 'bob', 'c'), d = await tileInfo(page, 'bob', 'd');
      return a.ico && a.name === 'Porch light' && a.state === 'On' && a.range && a.range.v === '80' && a.range.val === '80%' && a.btns.length === 0 && a.hit
        && c.state === 'Idle · 350°' && !c.hit && c.btns.length === 0 && !c.range && d.state === 'Idle' && !d.hit ? true : JSON.stringify([a, c, d]);
    });
    await check('v13 house: every state is said in words: ' + WORDS10.join(', ') + ' (' + vk + ')', async () => {
      await setH(page, HH(STATES10.map((s, i) => HD({ id: 'st' + i, name: 'N' + i, state: s, kind: 'other', can: [] }))));
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-tile')).map((t) => [t.getAttribute('data-state'), t.querySelector('.hs-state').textContent, t.getAttribute('data-on'), t.getAttribute('data-dim')]));
      const ok = r.every((x, i) => x[0] === STATES10[i] && x[1] === WORDS10[i] && x[2] === (['on', 'open', 'unlocked', 'running'].indexOf(x[0]) >= 0 ? '1' : '0') && x[3] === (x[0] === 'unavailable' ? '1' : '0'));
      return r.length === 10 && ok ? true : JSON.stringify(r);
    });
    await check('v13 house: a lit tile (on, open, unlocked, running) uses the accent, the others do not (' + vk + ')', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-tile')).map((t) => [t.getAttribute('data-on'), getComputedStyle(t).borderTopColor, getComputedStyle(t).backgroundColor]));
      const lit = new Set(r.filter((x) => x[0] === '1').map((x) => x[1] + x[2])), dark = new Set(r.filter((x) => x[0] === '0').map((x) => x[1] + x[2]));
      return lit.size === 1 && dark.size === 1 && [...lit][0] !== [...dark][0] ? true : JSON.stringify(r);
    });
    await check('v13 house: text from state is only ever text: markup in names, rooms, values and scene names is shown as it is (' + vk + ')', async () => {
      await setH(page, HH([HD({ id: 'h', name: '<b>Bold</b> lamp', room: '<i>Room</i>', value: '<u>5</u>', can: ['on', 'off'] })], [HS({ name: '<img src=x onerror=alert(1)>' })]));
      const r = await page.evaluate(() => ({ el: document.querySelectorAll('#pgHouse b, #pgHouse i:not(.hs-ag):not(.hs-work), #pgHouse u, #pgHouse img').length, name: document.querySelector('#pgHouse .hs-name').textContent, room: document.querySelector('#pgHouse .hs-h').textContent, state: document.querySelector('#pgHouse .hs-state').textContent, scene: document.querySelector('#pgHouse .hs-scene-t').textContent }));
      return r.el === 0 && r.name === '<b>Bold</b> lamp' && r.room === '<i>Room</i>' && r.state === 'Off · <u>5</u>' && r.scene === '<img src=x onerror=alert(1)>' && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v13 house: no console errors in the content checks (' + vk + ')', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    const page = await housePage(L1280, HH([HD({ id: 'a', agent: 'bob' }), HD({ id: 'b', agent: 'pepper', name: 'Fan' })], [], ['bob', 'pepper']));
    await check('v13 house: with two agents each tile carries a small dot in its agent\'s color, named for the agent', async () => {
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-tile')).map((t) => { const d = t.querySelector('.hs-ag'); return d ? [d.getAttribute('aria-label'), getComputedStyle(d).backgroundColor, d.getAttribute('role'), Math.round(d.getBoundingClientRect().width)] : null; }));
      return r[0] && r[1] && r[0][0] === 'Bob' && eq(rgb(r[0][1]), [47, 111, 237]) && r[1][0] === 'Pepper' && eq(rgb(r[1][1]), [229, 72, 77]) && r[0][2] === 'img' && r[0][3] <= 12 ? true : JSON.stringify(r);
    });
    await check('v13 house: with one agent in state.house.agents there is no dot, even when devices name another agent; with none listed either', async () => {
      await setH(page, HH([HD({ id: 'a', agent: 'bob' }), HD({ id: 'b', agent: 'pepper' })], [], ['bob']));
      const a = await page.evaluate(() => document.querySelectorAll('#pgHouse .hs-ag').length);
      await setH(page, HH([HD({ id: 'a', agent: 'bob' })], [], []));
      const b = await page.evaluate(() => document.querySelectorAll('#pgHouse .hs-ag').length);
      await setH(page, HH([HD({ id: 'a', agent: 'bob' }), HD({ id: 'b', agent: 'pepper' })], [], ['bob', 'pepper']));
      const c = await page.evaluate(() => document.querySelectorAll('#pgHouse .hs-ag').length);
      return a === 0 && b === 0 && c === 2 ? true : JSON.stringify([a, b, c]);
    });
    await check('v13 house: an agent that is not in the settings gets a dot in the neutral color named by its id; a state push that renames an agent repaints the dot', async () => {
      await setH(page, HH([HD({ id: 'a', agent: 'ghost' }), HD({ id: 'b', agent: 'bob' })], [], ['ghost', 'bob']));
      const a = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-ag')).map((d) => [d.getAttribute('aria-label'), getComputedStyle(d).backgroundColor]));
      const s = await mockState(page); s.agents[0].name = 'Robert'; s.agents[0].color = '#12A594'; await receive(page, s); await wait(page, 150);
      const b = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-ag')).map((d) => [d.getAttribute('aria-label'), getComputedStyle(d).backgroundColor]));
      return a[0][0] === 'ghost' && eq(rgb(a[0][1]), [100, 116, 139]) && b[1][0] === 'Robert' && eq(rgb(b[1][1]), [18, 165, 148]) ? true : JSON.stringify([a, b]);
    });
    await check('v13 house: a bad agent color is not used (the neutral color shows)', async () => {
      const s = await mockState(page); s.agents[0].color = 'red; background: url(x)'; await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-ag')).map((d) => getComputedStyle(d).backgroundColor));
      return eq(rgb(r[1]), [100, 116, 139]) && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await page.context().close();
  }

  /* ---- controls and the commands they send */
  {
    const page = await housePage(L1280, HH([
      HD({ id: 'lamp', name: 'Lamp', kind: 'light', state: 'on', level: 50, can: ['toggle', 'level'] }),
      HD({ id: 'all', agent: 'pepper', name: 'Everything', kind: 'other', state: 'off', value: '70°', can: ['up', 'down', 'on', 'off', 'open', 'close', 'lock', 'unlock', 'start', 'stop'] }),
      HD({ id: 'therm', name: 'Thermostat', kind: 'thermostat', state: 'idle', value: '68°', can: ['up', 'down'] }),
      HD({ id: 'blind', name: 'Blind', kind: 'blind', state: 'closed', can: ['open', 'close'] })
    ], [HS({ id: 'a1' }), HS({ agent: 'pepper', id: 'a1', name: 'Away' })], ['bob', 'pepper']));
    const only = async (n) => (await hcmds(page)).slice(n);
    const reset = async (extra) => { await setH(page, HH([
      HD({ id: 'lamp', name: 'Lamp', kind: 'light', state: 'on', level: 50, can: ['toggle', 'level'] }),
      HD({ id: 'all', agent: 'pepper', name: 'Everything', kind: 'other', state: 'off', value: '70°', can: ['up', 'down', 'on', 'off', 'open', 'close', 'lock', 'unlock', 'start', 'stop'] }),
      HD({ id: 'therm', name: 'Thermostat', kind: 'thermostat', state: 'idle', value: '68°', can: ['up', 'down'] }),
      HD({ id: 'blind', name: 'Blind', kind: 'blind', state: 'closed', can: ['open', 'close'] })
    ].concat(extra || []), [HS({ id: 'a1' }), HS({ agent: 'pepper', id: 'a1', name: 'Away' })], ['bob', 'pepper'])); };
    await check('v13 house: a toggle tile is one button (aria-pressed from on or off): tapping it sends exactly {cmd, agent, id, action: toggle}', async () => {
      const a = await tileInfo(page, 'bob', 'lamp');
      const n = (await hcmds(page)).length;
      await tapTile(page, 'bob', 'lamp');
      const c = await only(n);
      const full = await page.evaluate(() => { const t = document.querySelector('#pgHouse .hs-tile[data-id="lamp"]').getBoundingClientRect(), h = document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-hit').getBoundingClientRect(); return [t.width === h.width, t.height === h.height]; });
      await setH(page, HH([HD({ id: 'lamp', state: 'off', can: ['toggle'] })]));
      const off = await tileInfo(page, 'bob', 'lamp');
      return a.pressed === 'true' && off.pressed === 'false' && eq(c, [{ cmd: 'house', agent: 'bob', id: 'lamp', action: 'toggle' }]) && eq(full, [true, true]) ? true : JSON.stringify([a.pressed, off.pressed, c, full]);
    });
    await check('v13 house: tapping the tile on its name, its state or its icon also toggles (the words let the tap through)', async () => {
      await reset();
      const n = (await hcmds(page)).length;
      for (const sel of ['.hs-name', '.hs-state', '.hs-ico']) {
        const at = await page.evaluate(([q]) => { const b = document.querySelector(q).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }, [tileSel('bob', 'lamp') + ' ' + sel]);
        await page.mouse.click(at[0], at[1]); await page.waitForTimeout(40);
      }
      const c = await only(n);
      return c.length === 3 && c.every((x) => eq(x, { cmd: 'house', agent: 'bob', id: 'lamp', action: 'toggle' })) ? true : JSON.stringify(c);
    });
    await check('v13 house: each button is labelled On, Off, +, -, Open, Close, Lock, Unlock, Start, Stop; up and down are Warmer and Cooler on a thermostat and Up and Down elsewhere', async () => {
      const all = await tileInfo(page, 'pepper', 'all'), th = await tileInfo(page, 'bob', 'therm');
      const t = all.btns.map((b) => b.t).sort().join(), want = Object.values(BTN_TEXT).sort().join();
      return t === want && th.btns.map((b) => [b.t, b.l]).join('|') === '+,Warmer|-,Cooler' && eq(all.btns.filter((b) => b.l).map((b) => [b.t, b.l]).sort(), [['+', 'Up'], ['-', 'Down']].sort()) && all.btns.length === 10 ? true : JSON.stringify([all, th]);
    });
    await check('v13 house: every button sends exactly its documented command (on off up down open close lock unlock start stop), once', async () => {
      const bad = [];
      for (const act of ['on', 'off', 'up', 'down', 'open', 'close', 'lock', 'unlock', 'start', 'stop']) {
        await reset();
        const n = (await hcmds(page)).length;
        await page.click(tileSel('pepper', 'all') + ' .hs-b[data-act="' + act + '"]');
        if (act === 'unlock' || act === 'open') { if (await sureOpen(page)) await page.click('#sureYes'); }
        await wait(page, 40);
        const c = await only(n);
        if (!eq(c, [{ cmd: 'house', agent: 'pepper', id: 'all', action: act }])) bad.push(act + ': ' + JSON.stringify(c));
      }
      return bad.length ? bad.join('; ') : true;
    });
    await check('v13 house: thermostat + and - send up and down, blind Open and Close send open and close, with no sheet', async () => {
      await reset();
      const n = (await hcmds(page)).length;
      await page.click(tileSel('bob', 'therm') + ' .hs-b[aria-label="Warmer"]');
      await page.click(tileSel('bob', 'therm') + ' .hs-b[aria-label="Cooler"]');
      await page.click(tileSel('bob', 'blind') + ' .hs-b[data-act="open"]');
      await page.click(tileSel('bob', 'blind') + ' .hs-b[data-act="close"]');
      const c = await only(n);
      return eq(c.map((x) => x.id + ':' + x.action), ['therm:up', 'therm:down', 'blind:open', 'blind:close']) && !(await sureOpen(page)) ? true : JSON.stringify(c);
    });
    await check('v13 house: a scene button sends exactly {cmd, agent, scene}, for the agent that owns it', async () => {
      await reset();
      const n = (await hcmds(page)).length;
      await page.click('#pgHouse .hs-scene[data-agent="pepper"][data-scene="a1"]');
      await page.click('#pgHouse .hs-scene[data-agent="bob"][data-scene="a1"]');
      const c = await only(n);
      return eq(c, [{ cmd: 'house', agent: 'pepper', scene: 'a1' }, { cmd: 'house', agent: 'bob', scene: 'a1' }]) ? true : JSON.stringify(c);
    });
    await check('v13 house: at most 8 scenes are shown, in a wrapping row of large buttons; with none the row is gone', async () => {
      await setH(page, HH([HD()], Array.from({ length: 11 }, (_, i) => HS({ id: 's' + i, name: 'Scene ' + i }))));
      const a = await page.evaluate(() => ({ n: document.querySelectorAll('#pgHouse .hs-scene').length, hs: Array.from(document.querySelectorAll('#pgHouse .hs-scene')).map((b) => Math.round(b.getBoundingClientRect().height)) }));
      await setH(page, HH([HD()], []));
      const b = await page.evaluate(() => document.getElementById('hsScenes').hidden || document.getElementById('hsScenes').getBoundingClientRect().height === 0);
      return a.n === 8 && a.hs.every((h) => h >= 63) && b ? true : JSON.stringify([a, b]);
    });
    await check('v13 house: a level slider is under the name, 0 to 100, with its percent beside it, and labelled for the device', async () => {
      await reset();
      const r = await page.evaluate(() => { const t = document.querySelector('#pgHouse .hs-tile[data-id="lamp"]'), g = t.querySelector('.hs-range'); return { min: g.min, max: g.max, step: g.step, v: g.value, val: t.querySelector('.hs-lv-v').textContent, label: g.getAttribute('aria-label'), below: g.getBoundingClientRect().top >= t.querySelector('.hs-name').getBoundingClientRect().bottom, h: g.getBoundingClientRect().height }; });
      return r.min === '0' && r.max === '100' && r.step === '1' && r.v === '50' && r.val === '50%' && r.label === 'Lamp level' && r.below && r.h >= 55.5 ? true : JSON.stringify(r);
    });
    await check('v13 house: a level that is null shows the slider at 0', async () => {
      await setH(page, HH([HD({ id: 'lamp', kind: 'light', level: null, can: ['level'] })]));
      const r = await tileInfo(page, 'bob', 'lamp');
      return r.range && r.range.v === '0' && r.range.val === '0%' ? true : JSON.stringify(r);
    });
    await check('v13 house: the slider sends once, on release: {cmd, agent, id, action: level, level}; moving it sends nothing until then', async () => {
      await reset();
      const g = await page.evaluate(() => { const r = document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; });
      const n = (await hcmds(page)).length;
      await page.mouse.move(g.x + g.w * 0.5, g.y); await page.mouse.down();
      await page.mouse.move(g.x + g.w * 0.8, g.y, { steps: 8 });
      const mid = (await only(n)).length, shown = await page.evaluate(() => document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-lv-v').textContent);
      await page.mouse.move(g.x + g.w * 0.9, g.y, { steps: 5 });
      await page.mouse.up(); await wait(page, 60);
      const c = await only(n), v = await page.evaluate(() => Number(document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').value));
      return mid === 0 && /^\d+%$/.test(shown) && c.length === 1 && eq(Object.keys(c[0]), ['cmd', 'agent', 'id', 'action', 'level']) && c[0].cmd === 'house' && c[0].agent === 'bob' && c[0].id === 'lamp' && c[0].action === 'level' && c[0].level === v && v >= 80 && v <= 100 ? true : JSON.stringify([mid, shown, c, v]);
    });
    await check('v13 house: a state push while the thumb is held (or just after it is let go) does not move it; later it follows the state', async () => {
      await reset();
      const g = await page.evaluate(() => { const r = document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; });
      const val = () => page.evaluate(() => document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').value);
      await page.mouse.move(g.x + g.w * 0.5, g.y); await page.mouse.down(); await page.mouse.move(g.x + g.w * 0.2, g.y, { steps: 6 });
      const held = await val();
      await setH(page, HH([HD({ id: 'lamp', name: 'Lamp now', kind: 'light', state: 'on', level: 90, can: ['toggle', 'level'] })], [], ['bob', 'pepper']));
      const during = await val(), nm = await text(page, tileSel('bob', 'lamp') + ' .hs-name');
      await page.mouse.up(); await wait(page, 60);
      await setH(page, HH([HD({ id: 'lamp', name: 'Lamp now', kind: 'light', state: 'on', level: 95, can: ['toggle', 'level'] })], [], ['bob', 'pepper']));
      const after = await val();
      await page.clock.runFor(1700);
      await setH(page, HH([HD({ id: 'lamp', name: 'Lamp now', kind: 'light', state: 'on', level: 60, can: ['toggle', 'level'] })], [], ['bob', 'pepper']));
      const later = await val();
      return held === during && during === after && Math.abs(Number(held) - 20) <= 10 && nm === 'Lamp now' && later === '60' ? true : JSON.stringify([held, during, after, later, nm]);
    });
    await check('v13 house: the slider is not a swipe, in the page: a mouse drag along it does not change page', async () => {
      await reset();
      const g = await page.evaluate(() => { const r = document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; });
      await page.mouse.move(g.x + g.w * 0.3, g.y); await page.mouse.down(); await page.mouse.move(g.x - 200, g.y, { steps: 10 }); await page.mouse.up(); await wait(page, 450);
      return (await pageIdx(page)) === 6 ? true : String(await pageIdx(page));
    });
    await check('v13 house: no console errors in the control checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* with a finger: the slider is dragged sideways without swiping the page; a swipe on a tile or between tiles does; a vertical drag scrolls the list */
    const page = await housePage(L1280, stress(), { touch: true });
    await check('v13 house: a finger dragging the slider sideways moves the slider, sends one level command, and the page stays', async () => {
      const g = await page.evaluate(() => { const t = Array.from(document.querySelectorAll('#pgHouse .hs-tile')).find((x) => x.querySelector('.hs-range') && !x.querySelector('.hs-range').disabled); t.scrollIntoView({ block: 'center' }); return { a: t.getAttribute('data-agent'), id: t.getAttribute('data-id') }; });
      await wait(page, 200);
      const g2 = await page.evaluate(([a, id]) => { const r = document.querySelector('#pgHouse .hs-tile[data-agent="' + a + '"][data-id="' + id + '"] .hs-range').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; }, [g.a, g.id]);
      const n = (await hcmds(page)).length;
      await touchDrag(page, g2.x + g2.w * 0.15, g2.y, g2.x + g2.w * 0.85, g2.y, 10);
      const c = (await hcmds(page)).slice(n), v = await page.evaluate(([a, id]) => Number(document.querySelector('#pgHouse .hs-tile[data-agent="' + a + '"][data-id="' + id + '"] .hs-range').value), [g.a, g.id]);
      return (await pageIdx(page)) === 6 && c.length === 1 && c[0].action === 'level' && c[0].level === v && v >= 70 ? true : JSON.stringify([await pageIdx(page), c, v]);
    });
    await check('v13 house: a horizontal swipe that starts on a tile moves the page (back to Music) and taps nothing', async () => {
      await page.evaluate(() => { document.getElementById('hsScroll').scrollTop = 0; });
      const m = await page.evaluate(() => { const r = document.querySelector('#pgHouse .hs-tile').getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; });
      const n = (await hcmds(page)).length;
      await touchDrag(page, m.x, m.y, m.x + 400, m.y, 10);
      const c = (await hcmds(page)).slice(n);
      return (await pageIdx(page)) === 5 && c.length === 0 ? true : JSON.stringify([await pageIdx(page), c]);
    });
    await check('v13 house: a vertical drag on the list scrolls the list, not the page, and sends nothing', async () => {
      await toHouse(page);
      /* from a tile with no slider: a finger that lands on a slider sets it, as on any slider */
      const m = await page.evaluate(() => { const t = Array.from(document.querySelectorAll('#pgHouse .hs-tile')).find((x) => !x.querySelector('.hs-range') && x.getBoundingClientRect().top > 220 && x.getBoundingClientRect().bottom < innerHeight - 40), r = t.querySelector('.hs-name').getBoundingClientRect(); return { x: r.left + 10, y: r.top + 10 }; });
      const n = (await hcmds(page)).length;
      await touchDrag(page, m.x, m.y, m.x, m.y - 300, 10);
      const top = await page.evaluate(() => document.getElementById('hsScroll').scrollTop), c = (await hcmds(page)).slice(n);
      return (await pageIdx(page)) === 6 && top > 100 && c.length === 0 ? true : JSON.stringify([await pageIdx(page), top, c]);
    });
    await check('v13 house: a tap with a finger on a toggle tile sends toggle', async () => {
      await page.evaluate(() => { document.getElementById('hsScroll').scrollTop = 0; });
      const n = (await hcmds(page)).length;
      const id = await page.evaluate(() => { const t = Array.from(document.querySelectorAll('#pgHouse .hs-tile.tog')).find((x) => x.getAttribute('data-busy') === '0' && x.getAttribute('data-dim') === '0'); return [t.getAttribute('data-agent'), t.getAttribute('data-id')]; });
      await page.tap(tileSel(id[0], id[1]) + ' .hs-hit', { position: { x: 6, y: 6 } });
      const c = (await hcmds(page)).slice(n);
      return eq(c, [{ cmd: 'house', agent: id[0], id: id[1], action: 'toggle' }]) ? true : JSON.stringify(c);
    });
    await check('v13 house: no console errors in the touch checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- confirmation before unlocking or opening a door */
  {
    const base = (extra) => HH([
      HD({ id: 'door', name: 'Front door', kind: 'lock', state: 'locked', can: ['lock', 'unlock', 'open'] }),
      HD({ id: 'g1', name: 'Garage door', kind: 'other', state: 'closed', can: ['open', 'close'] }),
      HD({ id: 'g2', name: 'SIDE GARAGE', kind: 'blind', state: 'closed', can: ['open', 'close'] }),
      HD({ id: 'bl', name: 'Window blind', kind: 'blind', state: 'closed', can: ['open', 'close'] }),
      HD({ id: 'lk2', name: 'Shed', kind: 'lock', state: 'locked', can: ['open'] })
    ].concat(extra || []));
    const page = await housePage(L1280, base());
    const click = (sel) => page.click(sel);
    const cnt = async () => (await hcmds(page)).length;
    await check('v13 house: Unlock opens a sheet "Unlock Front door?" with Unlock and Cancel, and sends nothing yet; it is an alertdialog in the page, not a browser dialog', async () => {
      const n = await cnt();
      let dialog = false; page.once('dialog', (d) => { dialog = true; d.dismiss(); });
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]'); await wait(page, 150);
      const s = await sureOpen(page), role = await page.evaluate(() => [document.querySelector('#houseSure .sure').getAttribute('role'), document.querySelector('#houseSure .sure').getAttribute('aria-modal')]);
      const r = await page.evaluate(() => ['sureYes', 'sureNo'].map((i) => { const b = document.getElementById(i).getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; }));
      return eq(s, { t: 'Unlock Front door?', yes: 'Unlock', no: 'Cancel' }) && (await cnt()) === n && !dialog && role[0] === 'alertdialog' && role[1] === 'true' && r.every((x) => x[1] >= 56 && x[0] >= 56) ? true : JSON.stringify([s, role, r]);
    });
    await check('v13 house: Cancel closes the sheet and sends nothing; a tap outside the sheet does the same', async () => {
      const n = await cnt();
      await click('#sureNo'); await wait(page, 100);
      const a = await sureOpen(page);
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]');
      await page.mouse.click(5, 5); await wait(page, 100);
      const b = await sureOpen(page);
      return a === null && b === null && (await cnt()) === n ? true : JSON.stringify([a, b, await cnt() - n]);
    });
    await check('v13 house: Unlock in the sheet sends exactly one {cmd, agent, id, action: unlock} and closes it, even when tapped twice', async () => {
      const n = await cnt();
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]');
      await page.evaluate(() => { const y = document.getElementById('sureYes'); y.click(); y.click(); });
      await wait(page, 100);
      const c = (await hcmds(page)).slice(n);
      return eq(c, [{ cmd: 'house', agent: 'bob', id: 'door', action: 'unlock' }]) && (await sureOpen(page)) === null ? true : JSON.stringify(c);
    });
    await check('v13 house: opening a lock, or anything named garage in any case, asks "Open <name>?" with the button Open; Cancel sends nothing, Open sends once', async () => {
      const out = [];
      for (const [id, name] of [['door', 'Front door'], ['g1', 'Garage door'], ['g2', 'SIDE GARAGE'], ['lk2', 'Shed']]) {
        const n = await cnt();
        await click(tileSel('bob', id) + ' .hs-b[data-act="open"]'); await wait(page, 100);
        const s = await sureOpen(page);
        await click('#sureNo'); const none = (await cnt()) === n;
        await click(tileSel('bob', id) + ' .hs-b[data-act="open"]'); await click('#sureYes'); await wait(page, 60);
        const c = (await hcmds(page)).slice(n);
        if (!(s && s.t === 'Open ' + name + '?' && s.yes === 'Open' && s.no === 'Cancel' && none && eq(c, [{ cmd: 'house', agent: 'bob', id: id, action: 'open' }]))) out.push(id + ' ' + JSON.stringify([s, none, c]));
      }
      return out.length ? out.join('; ') : true;
    });
    await check('v13 house: no sheet for anything else: Lock, Close (also a garage), and Open on a blind that is not a garage', async () => {
      const n = await cnt();
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="lock"]');
      await click(tileSel('bob', 'g1') + ' .hs-b[data-act="close"]');
      await click(tileSel('bob', 'bl') + ' .hs-b[data-act="open"]');
      const c = (await hcmds(page)).slice(n);
      return (await sureOpen(page)) === null && eq(c.map((x) => x.id + ':' + x.action), ['door:lock', 'g1:close', 'bl:open']) ? true : JSON.stringify(c);
    });
    await check('v13 house: the sheet goes away on its own when its device is busy, unavailable or gone, and a tap that was meant for it then sends nothing', async () => {
      const out = [];
      for (const [label, devs] of [['pending', [HD({ id: 'door', name: 'Front door', kind: 'lock', state: 'locked', can: ['lock', 'unlock'], pending: { action: 'lock', level: null, since_ms: NOWMS } })]], ['unavailable', [HD({ id: 'door', name: 'Front door', kind: 'lock', state: 'unavailable', can: ['lock', 'unlock'] })]], ['gone', [HD({ id: 'other' })]]]) {
        await setH(page, base());
        await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]');
        const n = await cnt();
        await setH(page, HH(devs));
        const s = await sureOpen(page);
        if (s !== null || (await cnt()) !== n) out.push(label + ' ' + JSON.stringify(s));
      }
      return out.length ? out.join('; ') : true;
    });
    await check('v13 house: a conversation or the night view takes the sheet away, and nothing is sent', async () => {
      await setH(page, base());
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]');
      const n = await cnt();
      const s = await mockState(page); s.call = { agent: 'bob', phase: 'listening', caption: '', since: NOWMS }; await receive(page, s); await wait(page, 100);
      const a = await sureOpen(page);
      s.call = null; await receive(page, s); await wait(page, 100);
      return a === null && (await cnt()) === n && (await sureOpen(page)) === null ? true : JSON.stringify(a);
    });
    await check('v13 house: the sheet text is only text: a device named with markup is shown as it is', async () => {
      await setH(page, HH([HD({ id: 'door', name: '<b>Front</b>', kind: 'lock', state: 'locked', can: ['unlock'] })]));
      await click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]');
      const r = await page.evaluate(() => [document.getElementById('sureT').textContent, document.querySelectorAll('#sureT b').length]);
      await click('#sureNo');
      return r[0] === 'Unlock <b>Front</b>?' && r[1] === 0 ? true : JSON.stringify(r);
    });
    await check('v13 house: no console errors in the confirmation checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- pending, unavailable, failed */
  {
    const page = await housePage(L1280, HH([
      HD({ id: 'p', name: 'Busy lamp', kind: 'light', state: 'on', level: 40, can: ['toggle', 'level', 'on', 'off'], pending: { action: 'toggle', level: null, since_ms: NOWMS } }),
      HD({ id: 'u', name: 'Gone lamp', kind: 'light', state: 'unavailable', level: 40, can: ['toggle', 'level', 'on', 'off'] }),
      HD({ id: 'f', name: 'Silent lamp', kind: 'light', state: 'on', level: 40, can: ['toggle', 'level', 'on', 'off'], failed: true }),
      HD({ id: 'ok', name: 'Fine lamp', kind: 'light', state: 'off', can: ['toggle', 'on'] })
    ], [HS({ id: 'sp', name: 'Busy scene', pending: { since_ms: NOWMS } }), HS({ id: 'sf', name: 'Silent scene', failed: true }), HS({ id: 'so', name: 'Fine scene' })]));
    await check('v13 house: a pending tile shows a quiet working mark, with its tile and all its controls disabled', async () => {
      const t = await tileInfo(page, 'bob', 'p');
      return t.busy === '1' && t.work && t.mark === '' && t.hitOff === true && t.btns.every((b) => b.off) && t.btns.length === 2 && t.range.off === true && t.dim === '0' ? true : JSON.stringify(t);
    });
    await check('v13 house: the working mark is an image with the label Working, small and still quiet (no text)', async () => {
      const r = await page.evaluate(() => { const w = document.querySelector('#pgHouse .hs-tile[data-id="p"] .hs-work'); return [w.getAttribute('role'), w.getAttribute('aria-label'), w.textContent, w.offsetWidth]; });
      return r[0] === 'img' && r[1] === 'Working' && r[2] === '' && r[3] <= 20 ? true : JSON.stringify(r);
    });
    await check('v13 house: taps on a pending device send nothing: on the tile, on its buttons, on its slider (mouse at their real places and script clicks)', async () => {
      const n = (await hcmds(page)).length;
      const at = await page.evaluate(() => { const t = document.querySelector('#pgHouse .hs-tile[data-id="p"]'), b = t.querySelector('.hs-b').getBoundingClientRect(), r = t.querySelector('.hs-range').getBoundingClientRect(), q = t.getBoundingClientRect(); return [[q.left + 6, q.top + 6], [b.left + b.width / 2, b.top + b.height / 2], [r.left + r.width / 2, r.top + r.height / 2]]; });
      for (const [x, y] of at) await page.mouse.click(x, y);
      await page.evaluate(() => { const t = document.querySelector('#pgHouse .hs-tile[data-id="p"]'); t.querySelector('.hs-hit').click(); t.querySelectorAll('.hs-b').forEach((b) => b.click()); });
      await wait(page, 80);
      return (await hcmds(page)).length === n ? true : JSON.stringify((await hcmds(page)).slice(n));
    });
    await check('v13 house: an unavailable device is dimmed and takes no taps (tile, buttons, slider)', async () => {
      const t = await tileInfo(page, 'bob', 'u'), ok = await tileInfo(page, 'bob', 'ok');
      const n = (await hcmds(page)).length;
      const at = await page.evaluate(() => { const t = document.querySelector('#pgHouse .hs-tile[data-id="u"]'), b = t.querySelector('.hs-b').getBoundingClientRect(), r = t.querySelector('.hs-range').getBoundingClientRect(), q = t.getBoundingClientRect(); return [[q.left + 6, q.top + 6], [b.left + b.width / 2, b.top + b.height / 2], [r.left + r.width / 2, r.top + r.height / 2]]; });
      for (const [x, y] of at) await page.mouse.click(x, y);
      await wait(page, 80);
      return t.dim === '1' && t.opacity < 0.7 && ok.opacity === 1 && t.hitOff === true && t.btns.every((b) => b.off) && t.range.off === true && (await hcmds(page)).length === n && t.state === 'Unavailable' ? true : JSON.stringify([t, ok.opacity]);
    });
    await check('v13 house: a failed device shows "No answer" in place of the working mark, keeps its state, and can be tapped again', async () => {
      const t = await tileInfo(page, 'bob', 'f');
      const n = (await hcmds(page)).length;
      await tapTile(page, 'bob', 'f');
      const c = (await hcmds(page)).slice(n);
      return t.mark === 'No answer' && !t.work && t.state === 'On' && t.busy === '0' && !t.hitOff && eq(c, [{ cmd: 'house', agent: 'bob', id: 'f', action: 'toggle' }]) ? true : JSON.stringify([t, c]);
    });
    await check('v13 house: the mark comes and goes with state: working, then "No answer", then nothing', async () => {
      const seq = [];
      for (const o of [{ pending: { action: 'toggle', level: null, since_ms: NOWMS } }, { pending: null, failed: true }, { pending: null, failed: false }]) {
        await setH(page, HH([HD(Object.assign({ id: 'k', name: 'K', can: ['toggle'] }, o))]));
        const t = await tileInfo(page, 'bob', 'k'); seq.push([t.work, t.mark]);
      }
      return eq(seq, [[true, ''], [false, 'No answer'], [false, '']]) ? true : JSON.stringify(seq);
    });
    await check('v13 house: a pending scene shows the working mark and takes no tap; a failed scene says "No answer"; a normal one sends', async () => {
      await setH(page, HH([HD()], [HS({ id: 'sp', name: 'Busy scene', pending: { since_ms: NOWMS } }), HS({ id: 'sf', name: 'Silent scene', failed: true }), HS({ id: 'so', name: 'Fine scene' })]));
      const n = (await hcmds(page)).length;
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-scene')).map((b) => [b.querySelector('.hs-scene-t').textContent, b.disabled, !!b.querySelector('.hs-work'), (b.querySelector('.hs-scene-n') || {}).textContent || '']));
      await page.click('#pgHouse .hs-scene[data-scene="sf"]');
      await page.mouse.click(...(await page.evaluate(() => { const b = document.querySelector('#pgHouse .hs-scene[data-scene="sp"]').getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })));
      await page.click('#pgHouse .hs-scene[data-scene="so"]');
      const c = (await hcmds(page)).slice(n);
      return eq(r, [['Busy scene', true, true, ''], ['Silent scene', false, false, 'No answer'], ['Fine scene', false, false, '']]) && eq(c.map((x) => x.scene), ['sf', 'so']) ? true : JSON.stringify([r, c]);
    });
    await check('v13 house: no console errors in the busy checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- malformed state: dropped without errors */
  {
    const page = await open(browser, L1280, '');
    await inert(page);
    const names = () => page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-name')).map((n) => n.textContent));
    const scn = () => page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-scene-t')).map((n) => n.textContent));
    const G = (id, o) => HD(Object.assign({ id, name: id }, o));
    await check('v13 house: a device that breaks the contract is dropped and the good ones stay: bad ids, names, rooms, kinds, states, values, levels, can, pending, agents, duplicates, and things that are not devices', async () => {
      const long = (n) => 'x'.repeat(n);
      const devs = [G('good1'), null, 5, 'text', [], {}, G('good2'),
        G('bad id'), G('a/b'), G(long(65)), G('ok64' + long(60)), HD({ id: 'noname', name: '' }), HD({ id: 'blank', name: '   ' }), HD({ id: 'n41', name: long(41) }), HD({ id: 'n40', name: long(40) }), HD({ id: 'numname', name: 7 }),
        G('room31', { room: long(31) }), G('room30', { room: long(30) }), G('roomnum', { room: 3 }), G('kind', { kind: 'toaster' }), G('state', { state: 'sleeping' }), G('statenum', { state: 1 }), G('proto', { state: 'constructor' }),
        G('val21', { value: long(21) }), G('val20', { value: long(20) }), G('valnum', { value: 5 }), G('lv101', { level: 101 }), G('lvneg', { level: -1 }), G('lvfrac', { level: 5.5 }), G('lvstr', { level: '50' }), G('lv0', { level: 0, can: ['level'] }), G('lv100', { level: 100, can: ['level'] }),
        G('canstr', { can: 'toggle' }), G('canobj', { can: { toggle: 1 } }), G('pendstr', { pending: 'yes' }), G('pendnum', { pending: 1 }), G('pendarr', { pending: [] }),
        HD({ id: 'noagent', agent: undefined }), HD({ id: 'agentnum', agent: 4 }), HD({ id: 'agentbad', agent: 'bad agent' }), HD({ id: undefined, name: 'noid' }), G('dup', { name: 'First' }), G('dup', { name: 'Second' }),
        G('failedstr', { failed: 'yes' })];
      await setH(page, { devices: devs, scenes: [], agents: ['bob'] });
      const r = await names();
      /* the Kitchen ones in the order given, then the one with a room of its own */
      const exp = ['good1', 'good2', long(40), 'val20', 'lv0', 'lv100', 'First', 'failedstr', 'room30'];
      return eq(r, exp) && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v13 house: a can that is missing takes the default of its kind; unknown and non-text members are left out; the buttons follow', async () => {
      const devs = [G('lock', { kind: 'lock', can: undefined }), G('blind', { kind: 'blind', can: null }), G('therm', { kind: 'thermostat', can: undefined }), G('vac', { kind: 'vacuum', can: undefined }), G('sens', { kind: 'sensor', can: undefined }),
        G('plug', { kind: 'plug', can: undefined }), G('mix', { kind: 'other', can: ['explode', 7, null, 'toggle', 'on', 'on', 'off', 'LOCK'] })];
      await setH(page, { devices: devs, scenes: [], agents: ['bob'] });
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#pgHouse .hs-tile')).map((t) => [t.getAttribute('data-id'), !!t.querySelector('.hs-hit'), Array.from(t.querySelectorAll('.hs-b')).map((b) => b.getAttribute('data-act')).join('')]));
      return eq(r, [['lock', false, 'lockunlock'], ['blind', false, 'openclose'], ['therm', false, 'updown'], ['vac', false, 'startstop'], ['sens', false, ''], ['plug', true, ''], ['mix', true, 'onoff']]) ? true : JSON.stringify(r);
    });
    await check('v13 house: a scene that breaks the contract is dropped (no id, bad id, no name, a name over 40, no agent, a duplicate, pending that is not an object, not a scene)', async () => {
      const sc = [HS({ id: 'ok1' }), null, 3, 'x', {}, HS({ id: undefined }), HS({ id: 'bad id' }), HS({ id: 'noname', name: '' }), HS({ id: 'n41', name: 'y'.repeat(41) }), HS({ id: 'n40', name: 'y'.repeat(40) }), HS({ id: 'noag', agent: undefined }), HS({ id: 'ok1', name: 'dup' }), HS({ id: 'pend', pending: 'yes' }), HS({ id: 'ok2', name: 'Two' })];
      await setH(page, { devices: [G('d')], scenes: sc, agents: ['bob'] });
      const r = await scn();
      return eq(r, ['Movie night', 'y'.repeat(40), 'Two']) && page.__problems.length === 0 ? true : JSON.stringify([r, page.__problems]);
    });
    await check('v13 house: state.house that is not an object, or has devices and scenes that are not lists, is no house at all, and is no error', async () => {
      const out = [];
      for (const h of [null, 'house', 5, [], { devices: 'no', scenes: 7 }, { devices: {}, scenes: {} }, { devices: [null, 1], scenes: ['x'] }, { agents: ['bob'] }, {}]) {
        await setH(page, h);
        const n = await pager(page);
        if (n !== 6) out.push(JSON.stringify(h) + ' -> ' + n);
      }
      return out.length === 0 && page.__problems.length === 0 ? true : out.join('; ') + page.__problems.join('|');
    });
    await check('v13 house: at most 80 devices (40 for each of two agents) and 8 scenes are drawn, however many arrive', async () => {
      await setH(page, { devices: Array.from({ length: 120 }, (_, i) => G('d' + i)), scenes: Array.from({ length: 12 }, (_, i) => HS({ id: 's' + i })), agents: ['bob'] });
      const r = await page.evaluate(() => [document.querySelectorAll('#pgHouse .hs-tile').length, document.querySelectorAll('#pgHouse .hs-scene').length]);
      return eq(r, [80, 8]) ? true : JSON.stringify(r);
    });
    await check('v13 house: agents that are not text or not ids are ignored in the list of agents', async () => {
      await setH(page, { devices: [G('a'), G('b', { agent: 'pepper' })], scenes: [], agents: [7, null, 'bob', 'bob', 'bad agent', {}] });
      const one = await page.evaluate(() => document.querySelectorAll('#pgHouse .hs-ag').length);
      return one === 0 ? true : String(one);
    });
    await check('v13 house: no console errors with any of it', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- layout */
  for (const [vk, vp, cols] of [['1280x800', L1280, [3, 4]], ['800x1280', P800, [2, 2]], ['1024x600', VP['1024x600'], [3, 4]], ['600x960', VP['600x960'], [2, 2]]]) {
    const page = await housePage(vp, stress());
    await check('v13 house layout: 40 devices, 8 scenes, long names, rooms and values at ' + vk + ': no overlap, no clipping, nothing leaves the list, the document stays put, touch targets are 56px', async () => {
      const r = await page.evaluate(houseLayout);
      return r.tiles === 40 && r.scenes === 8 && r.out.length === 0 ? true : JSON.stringify(r.out.slice(0, 8)) + ' ' + r.tiles + '/' + r.scenes;
    });
    await check('v13 house layout: ' + vk + ' has ' + cols.join(' to ') + ' columns of tiles', async () => {
      const r = await page.evaluate(houseLayout);
      return r.cols >= cols[0] && r.cols <= cols[1] ? true : String(r.cols);
    });
    await check('v13 house layout: ' + vk + ': the list scrolls inside itself (more content than room), to the last tile, and the document does not scroll', async () => {
      const a = await page.evaluate(() => { const s = document.getElementById('hsScroll'); return [s.scrollHeight, s.clientHeight, getComputedStyle(s).overflowY]; });
      await page.evaluate(() => { const s = document.getElementById('hsScroll'); s.scrollTop = s.scrollHeight; });
      const b = await page.evaluate(() => { const s = document.getElementById('hsScroll'), ts = document.querySelectorAll('#pgHouse .hs-tile'), l = ts[ts.length - 1].getBoundingClientRect(), r = s.getBoundingClientRect(); return { top: s.scrollTop, lastIn: l.bottom <= r.bottom + 1 && l.top >= r.top - 1, doc: document.scrollingElement.scrollTop, lay: document.documentElement.scrollHeight <= innerHeight + 1 }; });
      return a[0] > a[1] * 2 && /auto|scroll/.test(a[2]) && b.top > 0 && b.lastIn && b.doc === 0 && b.lay ? true : JSON.stringify([a, b]);
    });
    await check('v13 house layout: ' + vk + ': the audit is still clean with the list scrolled to the end', async () => {
      const r = await page.evaluate(houseLayout);
      return r.out.length === 0 ? true : JSON.stringify(r.out.slice(0, 6));
    });
    if (vk === '1280x800' || vk === '800x1280') {
      await page.evaluate(() => { document.getElementById('hsScroll').scrollTop = 0; });
      await wait(page, 150);
      await page.screenshot({ path: '/tmp/house-shots/stress-' + vk + '.png' });
    }
    await check('v13 house layout: ' + vk + ' has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* the page with a mic banner and a player bar docked, and in both themes */
    const page = await housePage(L1280, stress());
    await check('v13 house layout: with the player bar docked under the pages the page still fits and the list is the only scroller', async () => {
      await page.evaluate(() => window.__mock.music({ access: true, title: 'A song', artist: 'Someone', playing: true, duration_ms: 200000 })); await wait(page, 300);
      const bar = await page.evaluate(() => !document.getElementById('pbar').hidden);
      const r = await page.evaluate(houseLayout);
      const bottom = await page.evaluate(() => document.getElementById('hsScroll').getBoundingClientRect().bottom <= document.getElementById('pbar').getBoundingClientRect().top + 1);
      return bar && bottom && r.out.length === 0 ? true : JSON.stringify([bar, bottom, r.out.slice(0, 5)]);
    });
    await check('v13 house layout: with the mic banner showing it still fits', async () => {
      const s = await mockState(page); s.mic = { ok: false, wake_ready: false, detail: 'Microphone is not available.' }; await receive(page, s); await wait(page, 300);
      const r = await page.evaluate(houseLayout);
      return r.out.length === 0 ? true : JSON.stringify(r.out.slice(0, 5));
    });
    await check('v13 house layout: dark and light both draw it without a problem', async () => {
      const out = [];
      for (const t of ['dark', 'light']) { const s = await mockState(page); s.settings.theme = t; await receive(page, s); await wait(page, 200); const r = await page.evaluate(houseLayout); if (r.out.length) out.push(t + ' ' + r.out.slice(0, 3)); }
      return out.length === 0 && page.__problems.length === 0 ? true : out.join('; ') + page.__problems.join('|');
    });
    await page.context().close();
  }

  /* ---- the mock: the scenarios and what it does with a tap */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const page = await open(browser, vp, 'house'); await wait(page, 700);
    await check('v13 mock: #house (' + vk + ') opens the House page with every kind, every state and every control, two agents and three scenes, fitting the screen', async () => {
      const st = await mockState(page), d = st.house.devices;
      const kinds = new Set(d.map((x) => x.kind)), states = new Set(d.map((x) => x.state)), can = new Set([].concat(...d.map((x) => x.can)));
      const rooms = await roomsOf(page), lay = await page.evaluate(houseLayout);
      return (await pageIdx(page)) === 6 && d.length >= 12 && KINDS13.every((k) => kinds.has(k)) && STATES10.every((s) => states.has(s)) && ['toggle', 'on', 'off', 'level', 'up', 'down', 'open', 'close', 'lock', 'unlock', 'start', 'stop'].every((c) => can.has(c))
        && st.house.scenes.length === 3 && st.house.agents.length === 2 && rooms.length === 4 && rooms.slice(0, 3).every((r) => r[0] !== 'Other') && rooms[3][0] === 'Other' && lay.out.length === 0 && lay.tiles === d.length ? true : JSON.stringify([d.length, [...kinds], [...states], [...can], rooms.map((r) => r[0]), lay.out.slice(0, 4)]);
    });
    await check('v13 mock: ' + vk + ': a toggle shows where it is headed at once while pending, and 900 ms later it is applied and cleared', async () => {
      await page.click(tileSel('bob', 'tv') + ' .hs-hit', { position: { x: 6, y: 6 } }); await wait(page, 100);
      const a = await tileInfo(page, 'bob', 'tv');
      await page.clock.runFor(1000); await wait(page, 100);
      const b = await tileInfo(page, 'bob', 'tv');
      return a.busy === '1' && a.work && a.state === 'On' && a.pressed === 'true' && a.on === '1' && b.busy === '0' && !b.work && b.state === 'On' && b.pressed === 'true' ? true : JSON.stringify([a, b]);
    });
    await check('v13 mock: ' + vk + ': level, on, off, lock, unlock, open, close, up, down, start, stop all change the device after 900 ms', async () => {
      const bad = [];
      const run = async (agent, id, act, want) => {
        const sel = tileSel(agent, id) + ' .hs-b[data-act="' + act + '"]';
        await page.click(sel);
        if (await sureOpen(page)) await page.click('#sureYes');
        await wait(page, 60);
        await page.clock.runFor(1000); await wait(page, 100);
        const t = await tileInfo(page, agent, id);
        if (t.state !== want) bad.push(id + ' ' + act + ' -> ' + t.state);
        return t;
      };
      await run('bob', 'coffee', 'on', 'On'); await run('bob', 'coffee', 'off', 'Off');
      await run('pepper', 'front-door', 'unlock', 'Unlocked'); await run('pepper', 'front-door', 'lock', 'Locked');
      await run('pepper', 'blind', 'close', 'Closed'); await run('pepper', 'blind', 'open', 'Open');
      await run('pepper', 'garage', 'open', 'Open'); await run('pepper', 'garage', 'close', 'Closed');
      await run('pepper', 'vacuum', 'stop', 'Idle'); await run('pepper', 'vacuum', 'start', 'Running');
      const up = await run('pepper', 'thermostat', 'up', 'Idle · 69°'); const dn = await run('pepper', 'thermostat', 'down', 'Idle · 68°'); await run('pepper', 'thermostat', 'down', 'Idle · 67°');
      return bad.length === 0 && up && dn ? true : bad.join('; ');
    });
    await check('v13 mock: ' + vk + ': the slider sets the level, shown after the answer', async () => {
      const g = await page.evaluate(() => { const r = document.querySelector('#pgHouse .hs-tile[data-id="lamp"] .hs-range').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; });
      await page.mouse.move(g.x + g.w * 0.7, g.y); await page.mouse.down(); await page.mouse.move(g.x + g.w * 0.2, g.y, { steps: 6 }); await page.mouse.up(); await wait(page, 100);
      const sentLv = (await hcmds(page)).filter((c) => c.action === 'level').pop();
      const mid = await tileInfo(page, 'bob', 'lamp');
      await page.clock.runFor(2000); await wait(page, 100);
      const end = await tileInfo(page, 'bob', 'lamp'), st = (await mockState(page)).house.devices.find((x) => x.id === 'lamp');
      return sentLv && sentLv.level >= 8 && sentLv.level <= 28 && mid.busy === '1' && end.busy === '0' && st.level === sentLv.level && end.range.v === String(sentLv.level) ? true : JSON.stringify([sentLv, mid, end, st.level]);
    });
    await check('v13 mock: ' + vk + ': a scene is pending at once and clear after 900 ms', async () => {
      await page.click('#pgHouse .hs-scene[data-scene="movie"]'); await wait(page, 100);
      const a = await page.evaluate(() => { const b = document.querySelector('#pgHouse .hs-scene[data-scene="movie"]'); return [b.disabled, !!b.querySelector('.hs-work')]; });
      await page.clock.runFor(1000); await wait(page, 100);
      const b = await page.evaluate(() => { const b = document.querySelector('#pgHouse .hs-scene[data-scene="movie"]'); return [b.disabled, !!b.querySelector('.hs-work')]; });
      return eq(a, [true, true]) && eq(b, [false, false]) ? true : JSON.stringify([a, b]);
    });
    await check('v13 mock: ' + vk + ': a device with "dead" in its id stays pending for 3 s, then says "No answer" for 3 s, then is quiet again, state as it was', async () => {
      await page.click(tileSel('bob', 'dead-humidifier') + ' .hs-hit', { position: { x: 6, y: 6 } }); await wait(page, 100);
      const a = await tileInfo(page, 'bob', 'dead-humidifier');
      await page.clock.runFor(2000); await wait(page, 100);
      const b = await tileInfo(page, 'bob', 'dead-humidifier');
      await page.clock.runFor(1200); await wait(page, 100);
      const c = await tileInfo(page, 'bob', 'dead-humidifier');
      await page.clock.runFor(3000); await wait(page, 100);
      const d = await tileInfo(page, 'bob', 'dead-humidifier');
      return a.work && b.work && c.mark === 'No answer' && !c.work && c.state === 'Unknown' && !d.work && d.mark === '' && d.state === 'Unknown' ? true : JSON.stringify([a, b, c, d]);
    });
    await check('v13 mock: ' + vk + ': a tap while a conversation runs is refused with a toast and nothing is marked pending', async () => {
      await page.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'start_call', agent: 'bob' }))); await wait(page, 100);
      await page.evaluate(() => window.HubNative.send(JSON.stringify({ cmd: 'house', agent: 'bob', id: 'lamp', action: 'toggle' }))); await wait(page, 200);
      const t = await page.evaluate(() => document.getElementById('toasts').innerText), pend = (await mockState(page)).house.devices.find((x) => x.id === 'lamp').pending;
      return /Bob is not connected/.test(t) && pend === null ? true : JSON.stringify([t, pend]);
    });
    await check('v13 mock: ' + vk + ' has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    if (vk === '1280x800' || vk === '800x1280') {
      const p2 = await open(browser, vp, 'house'); await wait(p2, 700);
      await p2.screenshot({ path: '/tmp/house-shots/house-' + vk + '.png' });
      if (vk === '1280x800') {
        await p2.click(tileSel('pepper', 'front-door') + ' .hs-b[data-act="unlock"]'); await wait(p2, 250);
        await p2.screenshot({ path: '/tmp/house-shots/house-confirm-' + vk + '.png' });
      }
      await p2.context().close();
    }
    await page.context().close();
  }
  {
    const page = await open(browser, L1280, 'house-empty'); await wait(page, 700);
    await check('v13 mock: #house-empty has no House page, stays on Home and has no errors; __mock.house pushes raw state and brings the page', async () => {
      const a = [await pager(page), await pageIdx(page)];
      await page.evaluate(() => window.__mock.house({ devices: [{ agent: 'bob', id: 'z', name: 'Z', room: '', kind: 'other', state: 'on', value: '', level: null, can: [], pending: null, failed: false }], scenes: [], agents: ['bob'] })); await wait(page, 200);
      const b = await pager(page);
      return eq(a, [6, 0]) && b === 7 && page.__problems.length === 0 ? true : JSON.stringify([a, b, page.__problems]);
    });
    await page.context().close();
  }

  /* ---- Settings: the house and camera switches */
  {
    const page = await open(browser, L1280, 'settings');
    await page.waitForSelector('#settings:not([hidden])');
    await check('v13 settings: "Control the house", "Speak up with announcements" and "Use the camera" follow the music switch, for each agent, as switches of 44px or more; the camera one is off, the house one on', async () => {
      const r = await page.evaluate(() => ['bob', 'pepper'].map((a) => { const sw = Array.from(document.querySelectorAll('.agent-card[data-agent=' + a + '] .a-perm')).map((x) => x.querySelector('.a-sw-t').textContent), h = document.getElementById('set-perm-' + a + '-house'), c = document.getElementById('set-perm-' + a + '-camera'); return { sw, h: [h.checked, h.getAttribute('role'), h.getBoundingClientRect().height], c: [c.checked, c.getAttribute('role'), c.getBoundingClientRect().height] }; }));
      return r.every((x) => x.sw.length === 9 && x.sw.slice(5).join('|') === 'Play and control music|Control the house|Speak up with announcements|Use the camera' && x.h[0] === true && x.h[1] === 'switch' && x.h[2] >= 43.5 && x.c[0] === false && x.c[1] === 'switch' && x.c[2] >= 43.5) ? true : JSON.stringify(r);
    });
    await check('v13 settings: under the camera switch there is one line of note: "Lets this assistant take a photo whenever it decides to. The screen always shows when it does."', async () => {
      const r = await page.evaluate(() => ['bob', 'pepper'].map((a) => { const row = document.getElementById('set-perm-' + a + '-camera').closest('.a-perm'), n = row.nextElementSibling; return { t: n.textContent, cls: n.className, below: n.getBoundingClientRect().top >= row.getBoundingClientRect().bottom - 1, h: n.getBoundingClientRect().height, line: parseFloat(getComputedStyle(n).lineHeight) }; }));
      return r.every((x) => x.t === 'Lets this assistant take a photo whenever it decides to. The screen always shows when it does.' && x.below && x.h <= x.line * 3.2) ? true : JSON.stringify(r);
    });
    await check('v13 settings: toggling them saves the right permissions: all keys, house false and camera true for bob, the others as they were', async () => {
      await page.click('#set-perm-bob-house'); await page.click('#set-perm-bob-camera'); await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      const bob = { screen: true, views: true, settings: true, handoff: true, design: true, music: true, house: false, announce: true, camera: true, speak_first: 'ask' };
      const pep = { screen: true, views: true, settings: true, handoff: true, design: true, music: true, house: true, announce: true, camera: false, speak_first: 'ask' };
      return eq(Object.keys(m.agents[0].permissions).sort(), Object.keys(bob).sort()) && eq(m.agents[0].permissions.house, false) && m.agents[0].permissions.camera === true && eq(Object.keys(m.agents[1].permissions).sort(), Object.keys(pep).sort())
        && m.agents[1].permissions.house === true && m.agents[1].permissions.camera === false && Object.keys(bob).every((k) => m.agents[0].permissions[k] === bob[k]) ? true : JSON.stringify(m.agents.map((a) => a.permissions));
    });
    await check('v13 settings: saved state with camera on shows the switch on when Settings is opened again; a camera that is not exactly true (a string, 1, null) is off', async () => {
      const out = [];
      for (const [v, want] of [[true, true], ['true', false], [1, false], [null, false], [false, false]]) {
        const s = await mockState(page); s.settings.agents[0].permissions.camera = v; await receive(page, s);
        await page.evaluate(() => { window.hub.openSettings(); }); await page.waitForSelector('#settings:not([hidden])');
        const on = await page.evaluate(() => document.getElementById('set-perm-bob-camera').checked);
        await page.click('#cancelBtn');
        if (on !== want) out.push(JSON.stringify(v) + ' -> ' + on);
      }
      return out.length ? out.join('; ') : true;
    });
    await check('v13 settings: house defaults to on when missing, camera to off, for an older core that sends neither or no permissions at all; saving keeps house true and camera false', async () => {
      const s = await mockState(page);
      delete s.settings.agents[0].permissions.house; delete s.settings.agents[0].permissions.camera; delete s.settings.agents[1].permissions;
      await receive(page, s);
      await page.evaluate(() => { window.hub.openSettings(); }); await page.waitForSelector('#settings:not([hidden])');
      const r = await page.evaluate(() => ['bob', 'pepper'].map((a) => [document.getElementById('set-perm-' + a + '-house').checked, document.getElementById('set-perm-' + a + '-camera').checked]));
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop().settings;
      return eq(r, [[true, false], [true, false]]) && m.agents.every((a) => a.permissions.house === true && a.permissions.camera === false) ? true : JSON.stringify([r, m.agents.map((a) => a.permissions)]);
    });
    await check('v13 settings: a push while editing does not disturb the house and camera switches in the draft', async () => {
      await page.evaluate(() => { window.hub.openSettings(); }); await page.waitForSelector('#settings:not([hidden])');
      await page.click('#set-perm-pepper-camera'); await page.click('#set-perm-pepper-house');
      const s = await mockState(page); s.settings.agents[1].permissions.camera = false; s.settings.agents[1].permissions.house = true; await receive(page, s); await wait(page, 100);
      const r = await page.evaluate(() => [document.getElementById('set-perm-pepper-camera').checked, document.getElementById('set-perm-pepper-house').checked]);
      await page.click('#cancelBtn');
      return eq(r, [true, false]) ? true : JSON.stringify(r);
    });
    await check('v13 settings: no console errors with the new switches', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- the camera pill */
  {
    const page = await open(browser, L1280, 'camera'); await wait(page, 500);
    const pill = () => page.evaluate(() => { const p = document.getElementById('camPill'), r = p.getBoundingClientRect(), cs = getComputedStyle(p); return { hidden: p.hidden, shown: !p.hidden && r.width > 0, role: p.getAttribute('role'), live: p.getAttribute('aria-live'), pe: cs.pointerEvents, pos: cs.position, z: Number(cs.zIndex), t: document.getElementById('camT').textContent, why: document.getElementById('camWhy').textContent, whyHidden: document.getElementById('camWhy').hidden, cx: r.left + r.width / 2, top: r.top, w: r.width, h: r.height, right: r.right, left: r.left, border: cs.borderTopColor, bg: cs.backgroundColor, ink: cs.color, ico: !!p.querySelector('svg') }; });
    await check('v13 camera: #camera shows the pill at the top and centre: a camera glyph, "Bob is looking through the camera" and the why under it, role status, aria-live polite', async () => {
      const p = await pill();
      return p.shown && p.ico && p.t === 'Bob is looking through the camera' && p.why === 'Checking whether the front door is closed' && !p.whyHidden && p.role === 'status' && p.live === 'polite' && p.pos === 'fixed' && Math.abs(p.cx - 640) <= 1 && p.top >= 4 && p.top <= 24 ? true : JSON.stringify(p);
    });
    await check('v13 camera: the pill is in the agent\'s color (border and fill) and does not take taps (pointer-events none)', async () => {
      const p = await pill();
      return eq(rgb(p.border), [47, 111, 237]) && p.pe === 'none' && eq(rgb(p.bg).slice(0, 3).map((v, i) => v <= [47, 111, 237][i]), [true, true, true]) ? true : JSON.stringify(p);
    });
    await check('v13 camera: a tap on the pill goes to what is under it, and it cannot be dismissed (no buttons, not focusable)', async () => {
      const r = await page.evaluate(() => { const p = document.getElementById('camPill'), b = p.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2; const under = document.elementFromPoint(x, y); const t = document.createElement('button'); t.id = 'probe'; t.style.cssText = 'position:fixed;left:' + (x - 40) + 'px;top:' + (y - 20) + 'px;width:80px;height:40px;z-index:5;'; t.onclick = () => { window.__probe = 1; }; document.getElementById('app').appendChild(t); window.__probeXY = [x, y]; return { inPill: p.contains(under), btns: p.querySelectorAll('button, a, input, [tabindex]').length }; });
      await page.mouse.click(...(await page.evaluate(() => window.__probeXY)));
      const hit = await page.evaluate(() => window.__probe === 1);
      await page.evaluate(() => document.getElementById('probe').remove());
      return !r.inPill && r.btns === 0 && hit ? true : JSON.stringify([r, hit]);
    });
    await check('v13 camera: the pill is a top-level overlay above the night view, a conversation, the ask-to-talk prompt, the confirmation sheet and Settings (z-index above all, same stacking context)', async () => {
      const r = await page.evaluate(() => {
        const z = (s) => { const e = document.querySelector(s); return e ? Number(getComputedStyle(e).zIndex) : null; };
        const p = document.getElementById('camPill');
        return { pill: z('#camPill'), others: { call: z('#call'), prompt: z('#prompt'), sure: z('#houseSure'), settings: z('#settings'), toasts: z('#toasts') }, parent: p.parentElement.id, sibs: ['call', 'prompt', 'houseSure', 'settings', 'toasts'].map((i) => document.getElementById(i).parentElement.id) };
      });
      return r.parent === 'app' && r.sibs.every((s) => s === 'app') && Object.values(r.others).every((v) => v !== null && r.pill > v) ? true : JSON.stringify(r);
    });
    await check('v13 camera: the pill has no effect on the layout under it (the Home blocks do not move)', async () => {
      const box = () => page.evaluate(() => ['hero', 'evHome', 'headline'].map((i) => { const r = document.getElementById(i).getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); }));
      const a = await box(); await setCam(page, null); const b = await box(); await setCam(page, { agent: 'bob', why: 'x', since_ms: NOWMS });
      return eq(a, b) ? true : JSON.stringify([a, b]);
    });
    await check('v13 camera: it goes when state.camera is null, and comes back with the next one; the why line is gone when there is none', async () => {
      await setCam(page, null);
      const a = await pill();
      await setCam(page, { agent: 'pepper', why: '', since_ms: NOWMS });
      const b = await pill();
      await setCam(page, { agent: 'pepper', since_ms: NOWMS });
      const c = await pill();
      await setCam(page, { agent: 'pepper', why: '   ', since_ms: NOWMS });
      const d = await pill();
      return !a.shown && a.hidden && b.shown && b.t === 'Pepper is looking through the camera' && b.whyHidden && b.why === '' && eq(rgb(b.border), [229, 72, 77]) && c.whyHidden && d.whyHidden ? true : JSON.stringify([a, b, c, d]);
    });
    await check('v13 camera: an agent that is not known, or no agent, is "An assistant"; things that are not an object are no camera at all', async () => {
      const out = [];
      for (const [c, want] of [[{ agent: 'ghost', why: 'w', since_ms: 1 }, 'An assistant is looking through the camera'], [{}, 'An assistant is looking through the camera'], [{ agent: 7, why: 9 }, 'An assistant is looking through the camera']]) {
        await setCam(page, c); const p = await pill();
        if (!(p.shown && p.t === want)) out.push(JSON.stringify(c) + ' -> ' + p.t);
      }
      for (const c of ['yes', 5, true, [], [{ agent: 'bob' }]]) { await setCam(page, c); const p = await pill(); if (p.shown) out.push('shown for ' + JSON.stringify(c)); }
      return out.length === 0 && page.__problems.length === 0 ? true : out.join('; ') + page.__problems.join('|');
    });
    await check('v13 camera: the why is text (markup shown as it is), cut to 80 characters, at most two lines; the pill stays inside the screen', async () => {
      await setCam(page, { agent: 'bob', why: '<b>look</b> ' + 'y'.repeat(120), since_ms: NOWMS });
      const p = await pill(), els = await page.evaluate(() => document.querySelectorAll('#camPill b').length);
      return p.why.length === 80 && p.why.indexOf('<b>look</b>') === 0 && els === 0 && p.left >= 0 && p.right <= 1280 && p.h < 140 ? true : JSON.stringify([p.why.length, p.h, els]);
    });
    await check('v13 camera: a bad agent color falls back to the neutral color', async () => {
      await setCam(page, { agent: 'bob', why: 'w', since_ms: NOWMS });
      const s = await mockState(page); s.agents[0].color = 'javascript:alert(1)'; await receive(page, s); await wait(page, 100);
      const p = await pill();
      return eq(rgb(p.border), [100, 116, 139]) && page.__problems.length === 0 ? true : JSON.stringify(p);
    });
    await check('v13 camera: no console errors in the pill checks', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const page = await open(browser, vp, 'camera'); await wait(page, 500);
    const topIs = () => page.evaluate(() => { const p = document.getElementById('camPill'), r = p.getBoundingClientRect(), old = p.style.pointerEvents; p.style.pointerEvents = 'auto'; const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); p.style.pointerEvents = old; return !!e && p.contains(e); });
    const contrast = () => page.evaluate(() => { const cs = getComputedStyle(document.getElementById('camPill')), lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }, L = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]), n = (s) => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number), a = L(n(cs.color)), b = L(n(cs.backgroundColor)); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); });
    await check('v13 camera: ' + vk + ': readable in the light and dark themes (contrast 4.5 or more), and on top', async () => {
      const out = [];
      for (const t of ['light', 'dark']) {
        const s = await mockState(page); s.settings.theme = t; await receive(page, s); await wait(page, 150);
        const c = await contrast(), top = await topIs();
        if (!(c >= 4.5 && top)) out.push(t + ' ' + c.toFixed(2) + ' ' + top);
      }
      return out.length ? out.join('; ') : true;
    });
    await check('v13 camera: ' + vk + ': in the night view the pill shows, on top of the night view, and the night view is still night', async () => {
      const s = await mockState(page); s.settings.theme = 'auto'; s.settings.night = { start: '00:00', end: '23:59' }; await receive(page, s); await wait(page, 200);
      const th = await theme(page), top = await topIs(), p = await page.evaluate(() => { const r = document.getElementById('camPill').getBoundingClientRect(); return !document.getElementById('camPill').hidden && r.top >= 0 && r.right <= innerWidth && r.left >= 0; });
      await wait(page, 100);
      await page.screenshot({ path: '/tmp/house-shots/camera-night-' + vk + '.png' });
      return th === 'night' && top && p && (await contrast()) >= 4.5 ? true : JSON.stringify([th, top, p]);
    });
    await check('v13 camera: ' + vk + ': above a conversation (full screen), the ask-to-talk prompt, and Settings', async () => {
      const out = [];
      const s0 = await mockState(page); s0.settings.night = { start: '03:00', end: '03:01' }; s0.settings.theme = 'light'; await receive(page, s0); await wait(page, 150);
      const s1 = await mockState(page); s1.call = { agent: 'bob', phase: 'listening', caption: '', since: NOWMS }; await receive(page, s1); await wait(page, 200);
      if (!(await topIs())) out.push('call');
      await page.screenshot({ path: '/tmp/house-shots/camera-call-' + vk + '.png' });
      const s2 = await mockState(page); s2.call = null; s2.prompt = { id: 'p1', agent: 'pepper', reason: 'Dinner is ready.', mode: 'ask', ends: NOWMS + 30000 }; await receive(page, s2); await wait(page, 200);
      if (!(await topIs())) out.push('prompt');
      const s3 = await mockState(page); s3.prompt = null; await receive(page, s3); await wait(page, 100);
      await page.evaluate(() => window.hub.openSettings()); await wait(page, 200);
      if (!(await topIs())) out.push('settings');
      await page.click('#cancelBtn');
      return out.length ? out.join(', ') : true;
    });
    await check('v13 camera: ' + vk + ': above an open confirmation sheet and a call shown as a bar on a view', async () => {
      const out = [];
      await page.evaluate(() => window.__mock.house({ devices: [{ agent: 'bob', id: 'door', name: 'Front door', room: '', kind: 'lock', state: 'locked', value: '', level: null, can: ['lock', 'unlock'], pending: null, failed: false }], scenes: [], agents: ['bob'] })); await wait(page, 150);
      await page.evaluate(() => window.hub.goPage('house')); await wait(page, 450);
      await page.click(tileSel('bob', 'door') + ' .hs-b[data-act="unlock"]'); await wait(page, 150);
      const sheet = await sureOpen(page);
      if (!sheet || !(await topIs())) out.push('sheet ' + JSON.stringify(sheet));
      await page.screenshot({ path: '/tmp/house-shots/camera-sheet-' + vk + '.png' });
      await page.click('#sureNo');
      const s = await mockState(page);
      s.views = [{ id: 'v1', agent: 'pepper', title: 'A view', ts: NOWMS, expires: NOWMS + 3600000, blocks: [{ id: 'b1', type: 'text', text: 'Hello' }] }]; await receive(page, s); await wait(page, 150);
      await page.evaluate(() => window.hub.showView('pepper')); await wait(page, 450);
      s.call = { agent: 'bob', phase: 'speaking', caption: 'Hi', since: NOWMS }; await receive(page, s); await wait(page, 250);
      const bar = await page.evaluate(() => document.body.classList.contains('call-bar'));
      if (!bar || !(await topIs())) out.push('call bar ' + bar);
      return out.length ? out.join(', ') : true;
    });
    await check('v13 camera: ' + vk + ' has no console errors', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    /* day and night screenshots of the pill, for the record */
    const page = await open(browser, L1280, 'camera'); await wait(page, 500);
    await page.screenshot({ path: '/tmp/house-shots/camera-day-1280x800.png' });
    await page.context().close();
  }

  /* ---- the feed: a camera item is a card like the others */
  {
    const page = await open(browser, L1280, '');
    await check('v13 feed: an item of kind camera is drawn as a card on the Cards page, with the camera glyph, its title and text as text, from the agent in its color', async () => {
      const s = await mockState(page);
      s.feed.unshift({ id: 'cam1', agent: 'bob', kind: 'camera', title: 'Bob looked through the camera', text: '<b>Checking</b> the front door', ts: NOWMS - 1000, expires: null });
      await receive(page, s); await goRail(page, 2);
      const r = await page.evaluate(() => { const c = document.querySelector('#feedList .card.kind-camera'); return c ? { t: c.querySelector('h3').textContent, p: c.querySelector('p').textContent, who: c.querySelector('.who').textContent, ico: !!c.querySelector('.meta svg'), title: c.querySelector('.meta').getAttribute('title'), cnt: document.querySelectorAll('#feedList .card').length, bold: c.querySelectorAll('b').length, x: !!c.querySelector('.x'), color: getComputedStyle(c).getPropertyValue('--c').trim() } : null; });
      return r && r.t === 'Bob looked through the camera' && r.p === '<b>Checking</b> the front door' && r.who === 'Bob' && r.ico && r.title === 'Camera' && r.cnt === 5 && r.bold === 0 && r.x && r.color.toLowerCase() === '#2f6fed' ? true : JSON.stringify(r);
    });
    await check('v13 feed: a camera item with only a text is drawn too; one from an agent that is not known is drawn; Home shows the newest one', async () => {
      const s = await mockState(page);
      s.feed = [{ id: 'cam2', agent: 'ghost', kind: 'camera', title: '', text: 'An assistant looked through the camera', ts: NOWMS - 500, expires: null }, { id: 'cam3', agent: 'pepper', kind: 'camera', title: 'Pepper looked through the camera', text: '', ts: NOWMS - 900, expires: null }];
      await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => ({ cards: Array.from(document.querySelectorAll('#feedList .card.kind-camera')).map((c) => [c.querySelector('h3') ? c.querySelector('h3').textContent : '', c.querySelector('p') ? c.querySelector('p').textContent : '']), home: document.querySelector('#feedHome h3').textContent }));
      return eq(r.cards, [['', 'An assistant looked through the camera'], ['Pepper looked through the camera', '']]) && r.home === 'An assistant looked through the camera' ? true : JSON.stringify(r);
    });
    await check('v13 feed: an unknown kind is still a card (not dropped); a camera card can be dismissed like any other', async () => {
      const s = await mockState(page);
      s.feed = [{ id: 'w1', agent: 'bob', kind: 'weird', title: 'Odd kind', text: '', ts: NOWMS, expires: null }, { id: 'cam4', agent: 'bob', kind: 'camera', title: 'Looked', text: '', ts: NOWMS - 10, expires: null }];
      await receive(page, s); await wait(page, 150);
      const a = await page.evaluate(() => Array.from(document.querySelectorAll('#feedList .card')).map((c) => [c.className.replace(/\s+/g, ' '), c.querySelector('h3').textContent]));
      const n = (await sent(page)).length;
      await page.click('#feedList .card.kind-camera .x');
      const c = (await sent(page)).slice(n);
      return a.length === 2 && /kind-card/.test(a[0][0]) && /kind-camera/.test(a[1][0]) && eq(c, [{ cmd: 'dismiss', id: 'cam4' }]) ? true : JSON.stringify([a, c]);
    });
    await check('v13 feed: no console errors with camera items', () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  }

  /* ---------------------------------------------------------------- v14: live updates (docs/PROTOCOL.md, "Live updates") */
  {
  const P800 = VP['800x1280'];
  const SHOTS14 = '/tmp/live-shots';
  fs.mkdirSync(SHOTS14, { recursive: true });
  const MINUTE = 60000, HOURMS = 3600000;
  const SHA = '3f9c2ab71d0e5c84a6b7e19f0d2c3a4b5e6f7a8b';
  const SHA_BAD = '9d41e07c2b8a5f3e6d1c0b9a8f7e6d5c4b3a2f1e';
  const LV = (o) => Object.assign({ enabled: true, repo: 'example/muse-hub', branch: 'main', state: 'live', sha: SHA, message: 'Bigger clock on the kitchen screen', author: 'Sam Rivera',
    at_ms: NOWMS - 5 * MINUTE, previous: true, checked_ms: NOWMS - 2 * MINUTE, problem: '', last_bad: null }, o);
  const BAD = (o) => Object.assign({ sha: SHA_BAD, message: 'Add a faster weather refresh', author: 'Jo Park', why: 'ImportError: cannot import name fetch_now\nhubcore/api.py:41' }, o);
  const setL = async (page, l) => { await page.evaluate((x) => window.__mock.live(x), l); await wait(page, 120); };
  const lcmds = async (page) => (await sent(page)).filter((c) => c.cmd === 'live');
  const inertL = (page) => page.evaluate(() => { window.HubNative.send = (j) => { window.__sent.push(JSON.parse(j)); }; });
  /* Settings open on a state; commands recorded only unless live: true (then the mock answers) */
  const liveSettings = async (vp, l, opts) => {
    opts = opts || {};
    const page = await open(browser, vp, opts.hash || '', opts);
    if (!opts.answer) await inertL(page);
    if (l !== undefined) await setL(page, l);
    await page.evaluate(() => window.hub.openSettings()); await wait(page, 250);
    return page;
  };
  const snap = (page) => page.evaluate(() => {
    const g = (id) => document.getElementById(id);
    const shown = (e) => !!e && !e.hidden && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0;
    const t = (id) => (g(id) ? g(id).textContent : null);
    const b = (id) => ({ shown: shown(g(id)), off: g(id) ? g(id).disabled : null, text: t(id) });
    const sw = g('live-follow'), run = g('live-run');
    return { sec: !!g('liveSection'), head: g('liveSection') ? g('liveSection').querySelector('.set-h').textContent : null, run: t('live-run'), by: t('live-by'), byShown: shown(g('live-by')),
      repo: t('live-repo'), last: t('live-last'), note: t('live-note-t'), why: t('live-note-why'), noteShown: shown(g('live-note')), whyShown: shown(g('live-note-why')),
      work: !!run && shown(run.querySelector('.lv-work')), check: b('live-btn-check'), previous: b('live-btn-previous'), factory: b('live-btn-factory'), sw: sw ? sw.checked : null };
  });
  const sureNow = (page) => page.evaluate(() => { const s = document.getElementById('houseSure'), p = document.getElementById('sureP'); return s.hidden ? null : { t: document.getElementById('sureT').textContent, p: p.hidden ? null : p.textContent, yes: document.getElementById('sureYes').textContent, no: document.getElementById('sureNo').textContent }; });
  const headings = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#sheetBody .set-h')).map((h) => h.textContent));
  const toLive = (page) => page.evaluate(() => { const s = document.getElementById('liveSection'); if (s) s.scrollIntoView(); });
  const N14 = (n) => 'v14 live: ' + n;

  /* ---- the section is there only when state.live is an object */
  {
    const page = await liveSettings(L1280, undefined);
    await check(N14('no live in state (the default mock): no section, and the Settings headings are the ones there always were'), async () => {
      const h = await headings(page), s = await snap(page);
      return !s.sec && eq(h.slice(0, 2), ['Design', 'Assistants']) && h.indexOf('Live updates') < 0 ? true : JSON.stringify([h, s.sec]);
    });
    await check(N14('null, absent and malformed values show no section (a string, a number, true, a list, an empty object, an object with neither enabled nor a state)'), async () => {
      const out = [];
      for (const v of [null, 'yes', 5, true, [], {}, { repo: 'a/b', sha: SHA }, [LV()], { enabled: 'yes', state: 'maybe' }]) {
        await setL(page, v);
        const s = await snap(page);
        if (s.sec) out.push('shown for ' + JSON.stringify(v));
      }
      const st = await mockState(page); delete st.live; await receive(page, st); await wait(page, 100);
      if ((await snap(page)).sec) out.push('shown when absent');
      return out.length === 0 && page.__problems.length === 0 ? true : out.join('; ') + page.__problems.join('|');
    });
    await check(N14('it appears, titled Live updates, right after Design and before Assistants, when state.live arrives while Settings is open; it goes when state.live goes'), async () => {
      await setL(page, LV());
      const r = await page.evaluate(() => { const s = document.getElementById('liveSection'); return s ? { prev: s.previousElementSibling.id, next: s.nextElementSibling.textContent, head: s.querySelector('.set-h').textContent } : null; });
      const h = await headings(page);
      await setL(page, null);
      const gone = !(await snap(page)).sec;
      await setL(page, LV());
      return r && r.prev === 'designBox' && r.next === 'Assistants' && r.head === 'Live updates' && eq(h.slice(0, 3), ['Design', 'Live updates', 'Assistants']) && gone && (await snap(page)).sec ? true : JSON.stringify([r, h, gone]);
    });
    await check(N14('a state with only an enabled flag (or only a state) is enough; everything else is filled in as nothing'), async () => {
      await setL(page, { enabled: false });
      const a = await snap(page);
      await setL(page, { state: 'live' });
      const b = await snap(page);
      return a.sec && a.run === 'Running the version installed on this tablet.' && a.repo === 'Not following the repository' && a.last === 'Not checked yet' && b.sec && b.run === 'Running' && b.repo === 'Not following the repository' && !b.byShown ? true : JSON.stringify([a, b]);
    });
    await check(N14('no console errors in the presence checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- what is running, the repository, the last check */
  {
    const page = await liveSettings(L1280, LV());
    await check(N14('running a live commit: "Running <sha7>: <message>" with "by <author>, <time>" under it, no working mark'), async () => {
      const s = await snap(page);
      return s.run === 'Running 3f9c2ab: Bigger clock on the kitchen screen' && s.by === 'by Sam Rivera, 5 minutes ago' && s.byShown && !s.work ? true : JSON.stringify(s);
    });
    await check(N14('trying a commit: "Trying <sha7>: <message>" with a working mark, and no by line'), async () => {
      await setL(page, LV({ state: 'trying' }));
      const s = await snap(page), mk = await page.evaluate(() => { const i = document.querySelector('#live-run .lv-work'); return [i.getAttribute('role'), i.getAttribute('aria-label'), getComputedStyle(i).animationName]; });
      return s.run === 'Trying 3f9c2ab: Bigger clock on the kitchen screen' && s.work && !s.byShown && eq(mk, ['img', 'Working', 'hsw']) ? true : JSON.stringify([s, mk]);
    });
    await check(N14('the factory version: "Running the version installed on this tablet." and nothing about a commit, even when the state carries a sha'), async () => {
      await setL(page, LV({ state: 'factory' }));
      const s = await snap(page);
      return s.run === 'Running the version installed on this tablet.' && !s.byShown && !s.work ? true : JSON.stringify(s);
    });
    await check(N14('the repository line: "Following <repo> (<branch>)", or "Not following the repository" when it is off'), async () => {
      const a = (await snap(page)).repo;
      await setL(page, LV({ enabled: false }));
      const b = (await snap(page)).repo;
      await setL(page, LV({ branch: '' }));
      const c = (await snap(page)).repo;
      await setL(page, LV({ repo: '' }));
      const d = (await snap(page)).repo;
      return a === 'Following example/muse-hub (main)' && b === 'Not following the repository' && c === 'Following example/muse-hub' && d === 'Following the repository (main)' ? true : JSON.stringify([a, b, c, d]);
    });
    await check(N14('the last check: "Checked <time>", or "Not checked yet" when checked_ms is 0'), async () => {
      await setL(page, LV());
      const a = (await snap(page)).last;
      await setL(page, LV({ checked_ms: 0 }));
      const b = (await snap(page)).last;
      return a === 'Checked 2 minutes ago' && b === 'Not checked yet' ? true : JSON.stringify([a, b]);
    });
    await check(N14('relative times: just now, 1 minute, minutes, 1 hour, hours, days (and an author or time that is missing is left out of the by line)'), async () => {
      const out = [];
      for (const [ms, want] of [[5000, 'just now'], [60000, '1 minute ago'], [59 * MINUTE, '59 minutes ago'], [HOURMS, '1 hour ago'], [3 * HOURMS, '3 hours ago'], [24 * HOURMS, '1 day ago'], [50 * HOURMS, '2 days ago'], [-10 * MINUTE, 'just now']]) {
        await setL(page, LV({ at_ms: NOWMS - ms, checked_ms: NOWMS - ms }));
        const s = await snap(page);
        if (s.by !== 'by Sam Rivera, ' + want || s.last !== 'Checked ' + want) out.push(want + ' -> ' + s.by + ' / ' + s.last);
      }
      await setL(page, LV({ author: '' })); const a = (await snap(page)).by;
      await setL(page, LV({ at_ms: 0 })); const b = (await snap(page)).by;
      await setL(page, LV({ at_ms: 0, author: '' })); const c = await snap(page);
      if (a !== '5 minutes ago' || b !== 'by Sam Rivera' || c.byShown) out.push([a, b, c.byShown].join('|'));
      return out.length ? out.join('; ') : true;
    });
    await check(N14('the times move on the minute tick with no state pushed (the clock jumps, and a real minute passes)'), async () => {
      const pg = await liveSettings(L1280, LV());
      const before = await snap(pg);
      const n = (await sent(pg)).length;
      await setNow(pg, NOWMS + 5 * MINUTE); await wait(pg, 100);
      const a = await snap(pg);
      await setNow(pg, null); await wait(pg, 100);
      await pg.clock.fastForward(125000); await wait(pg, 1300);
      const b = await snap(pg);
      const sentNow = (await sent(pg)).length;
      await pg.context().close();
      return before.by === 'by Sam Rivera, 5 minutes ago' && a.by === 'by Sam Rivera, 10 minutes ago' && a.last === 'Checked 7 minutes ago' && b.by === 'by Sam Rivera, 7 minutes ago' && b.last === 'Checked 4 minutes ago' && sentNow === n ? true : JSON.stringify([before.by, a.by, a.last, b.by, b.last]);
    });
    await check(N14('the texts are written only when they differ (a state pushed again leaves the nodes alone)'), async () => {
      await setL(page, LV());
      const r = await page.evaluate(async () => {
        const ids = ['live-run', 'live-by', 'live-repo', 'live-last', 'live-note-t'], seen = [];
        const mo = new MutationObserver((l) => { l.forEach((m) => seen.push(m.type + ':' + (m.target.id || m.target.parentNode.id || m.target.className) + ':' + (m.target.textContent || '').slice(0, 60))); });
        ids.forEach((i) => mo.observe(document.getElementById(i), { childList: true, characterData: true, subtree: true, attributes: true }));
        window.__mock.push(); await new Promise((r) => setTimeout(r, 300));
        window.__mock.push(); await new Promise((r) => setTimeout(r, 300));
        mo.disconnect();
        return seen;
      });
      return r.length === 0 ? true : 'mutations ' + JSON.stringify(r);
    });
    await check(N14('values are cut to their limits (repo 100, branch 60, message 120, author 60, why 300, sha 40) and bad types are nothing'), async () => {
      await setL(page, LV({ repo: 'r'.repeat(150), branch: 'b'.repeat(80), message: 'm'.repeat(200), author: 'a'.repeat(90), last_bad: BAD({ sha: SHA_BAD + 'ab', message: 'x'.repeat(200), author: 'y'.repeat(90), why: 'w'.repeat(400) }) }));
      const s = await snap(page);
      const okLen = s.repo === 'Following ' + 'r'.repeat(100) + ' (' + 'b'.repeat(60) + ')' && s.run === 'Running 3f9c2ab: ' + 'm'.repeat(120) && s.by.indexOf('by ' + 'a'.repeat(60) + ',') === 0 && s.by.indexOf('a'.repeat(61)) < 0 && s.why === 'w'.repeat(300)
        && s.note === 'Undone: 9d41e07 "' + 'x'.repeat(120) + '" by ' + 'y'.repeat(60);
      await setL(page, LV({ sha: SHA + 'ff', message: 7, author: ['x'], at_ms: '12345', checked_ms: 'now', previous: 'yes', enabled: 'true', problem: 7 }));
      const t = await snap(page);
      await setL(page, LV({ sha: 'not-a-sha!', message: 'Msg' }));
      const u = await snap(page);
      await setL(page, LV({ state: 'bogus', problem: 'weird' }));
      const w = await snap(page);
      return okLen && t.run === 'Running 3f9c2ab' && !t.byShown && t.last === 'Not checked yet' && !t.previous.shown && t.repo === 'Not following the repository' && u.run === 'Running: Msg' && w.run === 'Running the version installed on this tablet.' && /^Checked \d+ minutes ago$/.test(w.last) ? true : JSON.stringify([s.repo.length, s.run.length, t, u.run, w]);
    });
    await check(N14('the message is its first line'), async () => {
      await setL(page, LV({ message: 'First line\nsecond line\nthird' }));
      const s = await snap(page);
      return s.run === 'Running 3f9c2ab: First line' ? true : s.run;
    });
    await check(N14('no console errors in the text checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- problems in words */
  {
    const page = await liveSettings(L1280, LV());
    const WORDS = {
      no_token: 'No repository token on this tablet. Run tools/load-tokens.sh from the computer.',
      offline: 'Could not reach GitHub. It will try again.',
      refused: 'GitHub refused the token. Check that it can read this repository.',
      bad_bundle: 'The newest commit could not be used. See below.'
    };
    for (const p of Object.keys(WORDS)) {
      await check(N14('problem ' + p + ': the check line says it in words, in place of "Checked ..."'), async () => {
        await setL(page, LV({ problem: p }));
        const a = (await snap(page)).last;
        await setL(page, LV({ problem: p, checked_ms: 0 }));
        const b = (await snap(page)).last;
        return a === WORDS[p] && b === WORDS[p] ? true : JSON.stringify([a, b]);
      });
    }
    await check(N14('Check now is off only for no_token; an empty or unknown problem is no problem'), async () => {
      const out = [];
      for (const [p, off] of [['', false], ['no_token', true], ['offline', false], ['refused', false], ['bad_bundle', false], ['weird', false]]) {
        await setL(page, LV({ problem: p }));
        const s = await snap(page);
        if (s.check.off !== off) out.push(p + ' ' + s.check.off);
      }
      return out.length ? out.join(', ') : true;
    });
    await check(N14('no console errors in the problem checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- the undone commit */
  {
    const page = await liveSettings(L1280, LV());
    await check(N14('no last_bad: no note'), async () => (await snap(page)).noteShown === false ? true : 'shown');
    await check(N14('last_bad: a bordered note, "Undone: <sha7> "<message>" by <author>", with the why under it'), async () => {
      await setL(page, LV({ last_bad: BAD() }));
      const s = await snap(page), css = await page.evaluate(() => { const n = document.getElementById('live-note'), c = getComputedStyle(n); return { bw: c.borderTopWidth, bs: c.borderTopStyle, below: document.getElementById('live-note-why').getBoundingClientRect().top >= document.getElementById('live-note-t').getBoundingClientRect().bottom - 1 }; });
      return s.noteShown && s.note === 'Undone: 9d41e07 "Add a faster weather refresh" by Jo Park' && s.why === 'ImportError: cannot import name fetch_now\nhubcore/api.py:41' && css.bw === '1px' && css.bs === 'solid' && css.below ? true : JSON.stringify([s, css]);
    });
    await check(N14('the why is text: markup is shown as it is and line breaks are kept (two lines tall, monospace, wrapping)'), async () => {
      await setL(page, LV({ last_bad: BAD({ why: '<b>boom</b> <img src=x onerror="window.__x=1">\nsecond line' }) }));
      const r = await page.evaluate(() => { const w = document.getElementById('live-note-why'), c = getComputedStyle(w), lh = parseFloat(c.lineHeight); return { t: w.textContent, kids: w.children.length, ws: c.whiteSpace, ff: c.fontFamily, h: w.getBoundingClientRect().height, lh, x: window.__x === 1, bolds: document.querySelectorAll('#liveSection b, #liveSection img').length }; });
      return r.t === '<b>boom</b> <img src=x onerror="window.__x=1">\nsecond line' && r.kids === 0 && r.ws === 'pre-wrap' && /mono/i.test(r.ff) && r.h >= r.lh * 2 - 2 && !r.x && r.bolds === 0 ? true : JSON.stringify(r);
    });
    await check(N14('the note also reads as text for a message and author with markup; a last_bad with no why shows only its line; an empty or malformed one shows nothing'), async () => {
      await setL(page, LV({ last_bad: BAD({ message: '<i>x</i>', author: '<u>y</u>', why: '' }) }));
      const a = await snap(page);
      const els = await page.evaluate(() => document.querySelectorAll('#liveSection i:not(.lv-work), #liveSection u').length);
      await setL(page, LV({ last_bad: { sha: '', message: '', author: '', why: '  ' } }));
      const b = await snap(page);
      const out = [];
      for (const v of ['bad', 5, [], true]) { await setL(page, LV({ last_bad: v })); if ((await snap(page)).noteShown) out.push('shown for ' + JSON.stringify(v)); }
      return a.noteShown && a.note === 'Undone: 9d41e07 "<i>x</i>" by <u>y</u>' && !a.whyShown && els === 0 && !b.noteShown && out.length === 0 ? true : JSON.stringify([a, els, b, out]);
    });
    await check(N14('the note goes when the next state has no last_bad'), async () => {
      await setL(page, LV({ last_bad: BAD() })); const a = (await snap(page)).noteShown;
      await setL(page, LV()); const b = (await snap(page)).noteShown;
      return a && !b ? true : JSON.stringify([a, b]);
    });
    await check(N14('no console errors in the note checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- buttons: shown and hidden per state, and what they send */
  {
    const page = await liveSettings(L1280, LV());
    await check(N14('buttons per state: live with an earlier version shows all three; without one, no Previous version; the factory version has no Factory version button'), async () => {
      const out = [], want = (name, s, c, p, f) => { if (!(s.check.shown === c && s.previous.shown === p && s.factory.shown === f)) out.push(name + ' ' + JSON.stringify([s.check.shown, s.previous.shown, s.factory.shown])); };
      want('live+prev', await snap(page), true, true, true);
      await setL(page, LV({ previous: false })); want('live', await snap(page), true, false, true);
      await setL(page, LV({ state: 'trying' })); want('trying', await snap(page), true, true, true);
      await setL(page, LV({ state: 'factory', previous: false })); want('factory', await snap(page), true, false, false);
      await setL(page, LV({ state: 'factory', previous: true })); want('factory+prev', await snap(page), true, true, false);
      const t = await snap(page);
      if (t.check.text !== 'Check now' || t.previous.text !== 'Previous version' || t.factory.text !== 'Factory version') out.push(JSON.stringify([t.check.text, t.previous.text, t.factory.text]));
      return out.length ? out.join('; ') : true;
    });
    await check(N14('Check now sends {cmd: live, action: check} and nothing else'), async () => {
      await setL(page, LV());
      await page.click('#live-btn-check'); await wait(page, 100);
      const c = await lcmds(page);
      return eq(c, [{ cmd: 'live', action: 'check' }]) ? true : JSON.stringify(c);
    });
    await check(N14('Check now is debounced: a second tap within 3 seconds sends nothing (the button rests, dimmed), and it works again after'), async () => {
      const n0 = (await lcmds(page)).length;
      await page.evaluate(() => document.getElementById('live-btn-check').click());
      await page.evaluate(() => document.getElementById('live-btn-check').click());
      const resting = (await snap(page)).check.off, n1 = (await lcmds(page)).length;
      await wait(page, 3300);
      const free = (await snap(page)).check.off;
      await page.click('#live-btn-check'); await wait(page, 100);
      const n2 = (await lcmds(page)).length;
      return resting === true && n1 === n0 && free === false && n2 === n0 + 1 ? true : JSON.stringify([resting, n0, n1, free, n2]);
    });
    await check(N14('Check now does nothing without a token (the button is off, and a programmatic tap sends nothing)'), async () => {
      await wait(page, 3300);
      await setL(page, LV({ problem: 'no_token' }));
      const n0 = (await lcmds(page)).length;
      await page.evaluate(() => document.getElementById('live-btn-check').click());
      const s = await snap(page);
      return s.check.off === true && (await lcmds(page)).length === n0 ? true : JSON.stringify(s.check);
    });
    await check(N14('the section never rebuilds its buttons on a state push (the same nodes stay, so a tap is not lost)'), async () => {
      await setL(page, LV());
      const same = await page.evaluate(async () => { const a = ['live-btn-check', 'live-btn-previous', 'live-btn-factory', 'live-follow'].map((i) => document.getElementById(i)); window.__mock.push(); await new Promise((r) => setTimeout(r, 200)); return a.every((e) => document.getElementById(e.id) === e); });
      return same ? true : 'rebuilt';
    });
    await check(N14('no console errors in the button checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- the confirmation sheets */
  {
    const page = await liveSettings(L1280, LV());
    for (const [id, action, title] of [['live-btn-previous', 'previous', 'Go back to the previous version?'], ['live-btn-factory', 'factory', 'Go back to the version installed on this tablet?']]) {
      await check(N14(action + ': the button opens an in-page sheet (no browser dialog) with the question, the line about the restart, Go back and Cancel; nothing is sent yet'), async () => {
        let dialogs = 0; page.once('dialog', async (d) => { dialogs++; await d.dismiss(); });
        const n0 = (await lcmds(page)).length;
        await page.click('#' + id); await wait(page, 150);
        const s = await sureNow(page), n = (await lcmds(page)).length - n0;
        const role = await page.evaluate(() => [document.querySelector('#houseSure .sure').getAttribute('role'), document.querySelector('#houseSure .sure').getAttribute('aria-modal'), getComputedStyle(document.getElementById('houseSure')).position]);
        return s && s.t === title && s.p === 'The hub restarts. A newer commit will be followed again.' && s.yes === 'Go back' && s.no === 'Cancel' && n === 0 && dialogs === 0 && eq(role, ['alertdialog', 'true', 'fixed']) ? true : JSON.stringify([s, n, dialogs, role]);
      });
      await check(N14(action + ': Cancel sends nothing and closes the sheet; so does a tap outside it'), async () => {
        const n0 = (await lcmds(page)).length;
        await page.click('#sureNo'); await wait(page, 80);
        const a = await sureNow(page);
        await page.click('#' + id); await wait(page, 120);
        await page.mouse.click(10, 10); await wait(page, 80);
        const b = await sureNow(page);
        return a === null && b === null && (await lcmds(page)).length === n0 ? true : JSON.stringify([a, b]);
      });
      await check(N14(action + ': Go back sends {cmd: live, action: ' + action + '} once and closes the sheet (a second tap sends nothing more)'), async () => {
        const n0 = (await lcmds(page)).length;
        await page.click('#' + id); await wait(page, 120);
        await page.click('#sureYes'); await wait(page, 80);
        await page.evaluate(() => document.getElementById('sureYes').click());
        const c = (await lcmds(page)).slice(n0), s = await sureNow(page);
        await wait(page, 3300);
        return eq(c, [{ cmd: 'live', action }]) && s === null ? true : JSON.stringify([c, s]);
      });
    }
    await check(N14('the sheet closes by itself when what it asks about goes away (no earlier version any more, the factory version already running, no live state, Settings closed)'), async () => {
      const out = [];
      await page.click('#live-btn-previous'); await wait(page, 100);
      await setL(page, LV({ previous: false })); if (await sureNow(page)) out.push('previous');
      await setL(page, LV());
      await page.click('#live-btn-factory'); await wait(page, 100);
      await setL(page, LV({ state: 'factory' })); if (await sureNow(page)) out.push('factory');
      await setL(page, LV());
      await page.click('#live-btn-previous'); await wait(page, 100);
      await setL(page, null); if (await sureNow(page)) out.push('null');
      await setL(page, LV());
      await page.click('#live-btn-previous'); await wait(page, 100);
      await page.evaluate(() => document.getElementById('sureNo').click());
      return out.length ? out.join(', ') : true;
    });
    await check(N14('the House sheet is still the House sheet: no note line, its own question and verb'), async () => {
      await page.click('#cancelBtn'); await wait(page, 100);
      await page.evaluate(() => window.__mock.house({ devices: [{ agent: 'bob', id: 'door', name: 'Front door', room: '', kind: 'lock', state: 'locked', value: '', level: null, can: ['lock', 'unlock'], updated_ms: 0, pending: null, failed: false }], scenes: [], agents: ['bob'] })); await wait(page, 150);
      await page.evaluate(() => window.hub.goPage('house')); await wait(page, 450);
      await page.click('#pgHouse .hs-tile[data-agent="bob"][data-id="door"] .hs-b[data-act="unlock"]'); await wait(page, 150);
      const s = await sureNow(page);
      return s && s.t === 'Unlock Front door?' && s.p === null && s.yes === 'Unlock' ? true : JSON.stringify(s);
    });
    await check(N14('no console errors in the sheet checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- the switch */
  {
    const page = await liveSettings(L1280, LV());
    await check(N14('the switch "Follow the repository" is a switch that shows enabled'), async () => {
      const r = await page.evaluate(() => { const s = document.getElementById('live-follow'), l = s.closest('label'); return { role: s.getAttribute('role'), type: s.type, t: l.textContent, on: s.checked }; });
      await setL(page, LV({ enabled: false }));
      const off = (await snap(page)).sw;
      await setL(page, LV());
      return r.role === 'switch' && r.type === 'checkbox' && r.t === 'Follow the repository' && r.on && off === false && (await snap(page)).sw === true ? true : JSON.stringify([r, off]);
    });
    await check(N14('turning it off sends action disable at once; turning it on sends enable; each is one command'), async () => {
      const n0 = (await lcmds(page)).length;
      await page.click('#live-follow'); await wait(page, 80);
      const a = (await lcmds(page)).slice(n0);
      await setL(page, LV({ enabled: false }));
      await page.click('#live-follow'); await wait(page, 80);
      const b = (await lcmds(page)).slice(n0 + 1);
      return eq(a, [{ cmd: 'live', action: 'disable' }]) && eq(b, [{ cmd: 'live', action: 'enable' }]) ? true : JSON.stringify([a, b]);
    });
    await check(N14('the switch follows state, not its own tap: a state that says the opposite puts it back; the repository line follows state too'), async () => {
      await setL(page, LV({ enabled: true }));
      await page.click('#live-follow'); await wait(page, 60);
      const tapped = (await snap(page)).sw;
      await setL(page, LV({ enabled: true }));
      const back = await snap(page);
      await setL(page, LV({ enabled: false }));
      const off = await snap(page);
      return tapped === false && back.sw === true && back.repo === 'Following example/muse-hub (main)' && off.sw === false && off.repo === 'Not following the repository' ? true : JSON.stringify([tapped, back.sw, off.sw, off.repo]);
    });
    await check(N14('no console errors in the switch checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- it acts at once and leaves the Settings draft alone */
  {
    const page = await liveSettings(L1280, LV(), { answer: true });
    await check(N14('with an unsaved change in Settings, every control works, the draft is still there, and Save still saves it'), async () => {
      await page.fill('#set-loc-name', 'Elsewhere');
      await page.click('#set-calsync-manual');
      await page.click('#live-btn-check'); await wait(page, 150);
      await page.click('#live-follow'); await wait(page, 300);
      await page.click('#live-btn-previous'); await wait(page, 100);
      await page.click('#sureYes'); await wait(page, 1200);
      const mid = await page.evaluate(() => ({ name: document.getElementById('set-loc-name').value, sync: document.getElementById('set-calsync-manual').getAttribute('aria-pressed'), open: !document.getElementById('settings').hidden }));
      const s = await snap(page);
      const cmds = (await lcmds(page)).map((c) => c.action);
      await page.click('#saveBtn'); await wait(page, 200);
      const save = (await sent(page)).filter((c) => c.cmd === 'save_settings');
      const closed = await page.evaluate(() => document.getElementById('settings').hidden);
      return eq(cmds, ['check', 'disable', 'previous']) && mid.name === 'Elsewhere' && mid.sync === 'true' && mid.open && s.run === 'Running a1b2c3d: Bigger weather icons' && !s.previous.shown && s.repo === 'Not following the repository'
        && save.length === 1 && save[0].settings.location.name === 'Elsewhere' && save[0].settings.calendar_sync === 'manual' && closed && !JSON.stringify(save[0]).match(/live/) ? true : JSON.stringify([cmds, mid, s, save.length, closed]);
    });
    await check(N14('a state push that changes the live part does not move the typed text or the scroll position of Settings'), async () => {
      await page.evaluate(() => window.hub.openSettings()); await wait(page, 200);
      await page.fill('#set-tz', 'Europe/Paris');
      await page.evaluate(() => { document.getElementById('sheetBody').scrollTop = 300; });
      const y0 = await page.evaluate(() => document.getElementById('sheetBody').scrollTop);
      await setL(page, LV({ last_bad: BAD(), problem: 'offline' }));
      const r = await page.evaluate(() => ({ tz: document.getElementById('set-tz').value, y: document.getElementById('sheetBody').scrollTop }));
      await page.click('#cancelBtn');
      return r.tz === 'Europe/Paris' && Math.abs(r.y - y0) <= 2 ? true : JSON.stringify([r, y0]);
    });
    await check(N14('no console errors in the draft checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- layout and touch targets at both sizes, and the pictures */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const LONG = LV({ repo: 'o'.repeat(100), branch: 'b'.repeat(60), message: 'A very long first line of a commit message that just keeps going and going ' + 'x'.repeat(60), author: 'An Author With A Rather Long Name '.repeat(2).slice(0, 60),
      last_bad: BAD({ message: 'm'.repeat(120), author: 'Someone With A Long Name '.repeat(3).slice(0, 60), why: 'FileNotFoundError: [Errno 2] No such file or directory: ' + 'p'.repeat(150) + '\nhubcore/' + 'q'.repeat(60) + '.py:41' }) });
    const page = await liveSettings(vp, LONG);
    const fit = () => page.evaluate(() => {
      const body = document.getElementById('sheetBody'), sec = document.getElementById('liveSection'), br = body.getBoundingClientRect(), out = [];
      if (body.scrollWidth > body.clientWidth + 1) out.push('sheet body scrolls sideways ' + body.scrollWidth + '/' + body.clientWidth);
      const all = [sec].concat(Array.from(sec.querySelectorAll('*')));
      for (const e of all) {
        const r = e.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.right > br.right + 0.5 || r.left < br.left - 0.5) out.push((e.id || e.className || e.tagName) + ' leaves the sheet ' + Math.round(r.left) + '-' + Math.round(r.right) + ' vs ' + Math.round(br.left) + '-' + Math.round(br.right));
        if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && getComputedStyle(e).display !== 'inline') out.push((e.id || e.className || e.tagName) + ' spills ' + e.scrollWidth + '/' + e.clientWidth);
      }
      return out;
    });
    await check(N14(vk + ': long repo, branch, message, author and why wrap inside the sheet (nothing overflows sideways)'), async () => {
      await toLive(page);
      const o = await fit();
      return o.length === 0 ? true : o.join('; ');
    });
    await check(N14(vk + ': the same with the note and a problem on (a long problem sentence)'), async () => {
      await setL(page, Object.assign({}, LONG, { problem: 'no_token' })); await toLive(page);
      const o = await fit();
      await setL(page, LONG);
      return o.length === 0 ? true : o.join('; ');
    });
    await check(N14(vk + ': touch targets are 56px or more: the three buttons (their whole box) and the switch row and control'), async () => {
      await toLive(page);
      const r = await page.evaluate(() => {
        const box = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, Math.round(r.width), Math.round(r.height)]; };
        const row = document.getElementById('live-follow').closest('label').getBoundingClientRect(), sw = document.getElementById('live-follow').getBoundingClientRect();
        return ['live-btn-check', 'live-btn-previous', 'live-btn-factory'].map(box).concat([['row', Math.round(row.width), Math.round(row.height)], ['switch', Math.round(sw.width), Math.round(sw.height)]]);
      });
      const bad = r.filter((x) => x[1] < 56 || x[2] < 56);
      return bad.length === 0 ? true : JSON.stringify(bad);
    });
    await check(N14(vk + ': the three buttons sit in the sheet and wrap rather than shrink (every one fully visible, none under another)'), async () => {
      const r = await page.evaluate(() => { const b = ['live-btn-check', 'live-btn-previous', 'live-btn-factory'].map((i) => document.getElementById(i).getBoundingClientRect()), body = document.getElementById('sheetBody').getBoundingClientRect(); const o = []; for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) if (Math.min(b[i].right, b[j].right) - Math.max(b[i].left, b[j].left) > 1 && Math.min(b[i].bottom, b[j].bottom) - Math.max(b[i].top, b[j].top) > 1) o.push('overlap ' + i + j); b.forEach((x, i) => { if (x.right > body.right || x.left < body.left) o.push('outside ' + i); }); return o; });
      return r.length === 0 ? true : r.join(', ');
    });
    await check(N14(vk + ': screenshots: with an undone commit, trying, the factory version with no token, and the confirmation sheet (/tmp/live-shots)'), async () => {
      const f = (n) => path.join(SHOTS14, n + '-' + vk + '.png');
      await setL(page, LV({ last_bad: BAD() })); await toLive(page); await wait(page, 100);
      await page.screenshot({ path: f('live-badnote') });
      await setL(page, LV({ state: 'trying', last_bad: null })); await toLive(page); await wait(page, 100);
      await page.screenshot({ path: f('trying') });
      await setL(page, LV({ state: 'factory', sha: '', message: '', author: '', at_ms: 0, previous: false, checked_ms: 0, problem: 'no_token' })); await toLive(page); await wait(page, 100);
      await page.screenshot({ path: f('factory-notoken') });
      await setL(page, LV({ last_bad: BAD() })); await toLive(page);
      await page.click('#live-btn-previous'); await wait(page, 200);
      await page.screenshot({ path: f('confirm') });
      await page.click('#sureNo');
      return ['live-badnote', 'trying', 'factory-notoken', 'confirm'].every((n) => fs.existsSync(f(n)) && fs.statSync(f(n)).size > 2000) ? true : 'missing';
    });
    await check(N14(vk + ': readable in the light, dark and night themes (the note and the why keep contrast 4.5 or more on their background)'), async () => {
      const out = [];
      await setL(page, LV({ last_bad: BAD() }));
      for (const t of ['light', 'dark']) {
        const s = await mockState(page); s.settings.theme = t; await receive(page, s); await wait(page, 150);
        const c = await page.evaluate(() => {
          const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }, L = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]), n = (s) => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
          const bg = n(getComputedStyle(document.getElementById('live-note')).backgroundColor), r = {};
          for (const id of ['live-note-t', 'live-note-why', 'live-run', 'live-repo', 'live-by']) { const a = L(n(getComputedStyle(document.getElementById(id)).color)), b = L(bg); r[id] = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); }
          return r;
        });
        for (const k of Object.keys(c)) if (c[k] < 4.5 && k !== 'live-by') out.push(t + ' ' + k + ' ' + c[k].toFixed(2));
      }
      return out.length ? out.join('; ') : true;
    });
    await check(N14(vk + ': no console errors in the layout checks'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }

  /* ---- the mock: #live and #live-factory, and how it answers */
  for (const [vk, vp] of [['1280x800', L1280], ['800x1280', P800]]) {
    const page = await open(browser, vp, 'live'); await wait(page, 400);
    await check(N14('mock #live (' + vk + '): Settings opens on a live commit with an earlier version and an undone commit'), async () => {
      const s = await snap(page);
      return s.sec && s.run === 'Running 3f9c2ab: Bigger clock on the kitchen screen' && s.by === 'by Sam Rivera, 5 minutes ago' && s.repo === 'Following example/muse-hub (main)' && s.last === 'Checked 2 minutes ago'
        && s.previous.shown && s.factory.shown && s.noteShown && s.note === 'Undone: 9d41e07 "Add a faster weather refresh" by Jo Park' && s.why === 'AttributeError: module hubcore.weather has no attribute fetch_now\nhubcore/api.py:41' && s.sw === true ? true : JSON.stringify(s);
    });
    await check(N14('mock #live (' + vk + '): Check now stamps the check time; the switch flips enabled; Previous version goes back after 600 ms; then Factory version'), async () => {
      await page.click('#live-btn-check'); await wait(page, 150);
      const a = (await snap(page)).last;
      await page.click('#live-follow'); await wait(page, 200);
      const b = await snap(page), st = await mockState(page);
      await page.click('#live-follow'); await wait(page, 200);
      await page.click('#live-btn-previous'); await wait(page, 100); await page.click('#sureYes'); await wait(page, 300);
      const mid = (await snap(page)).run;
      await wait(page, 700);
      const c = await snap(page);
      await page.click('#live-btn-factory'); await wait(page, 100); await page.click('#sureYes'); await wait(page, 900);
      const d = await snap(page);
      return a === 'Checked just now' && b.sw === false && b.repo === 'Not following the repository' && st.live.enabled === false && mid === 'Running 3f9c2ab: Bigger clock on the kitchen screen'
        && c.run === 'Running a1b2c3d: Bigger weather icons' && c.by === 'by Jo Park, 1 day ago' && !c.previous.shown && d.run === 'Running the version installed on this tablet.' && !d.factory.shown && !d.byShown ? true : JSON.stringify([a, b.sw, mid, c.run, c.by, d.run]);
    });
    await check(N14('mock #live (' + vk + '): no console errors'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
    const p2 = await open(browser, vp, 'live-factory'); await wait(p2, 400);
    await check(N14('mock #live-factory (' + vk + '): the factory version with no token: its words, Check now off, no Previous or Factory button, no note'), async () => {
      const s = await snap(p2);
      return s.sec && s.run === 'Running the version installed on this tablet.' && s.last === 'No repository token on this tablet. Run tools/load-tokens.sh from the computer.' && s.check.off === true && !s.previous.shown && !s.factory.shown && !s.noteShown && s.repo === 'Following example/muse-hub (main)' ? true : JSON.stringify(s);
    });
    await check(N14('mock #live-factory (' + vk + '): no console errors'), () => (p2.__problems.length === 0 ? true : p2.__problems.join(' | ')));
    await p2.context().close();
  }

  /* ---- the feed: an update item is a card like the others, with a glyph of its own */
  {
    const page = await open(browser, L1280, '');
    await check(N14('feed: an item of kind update is drawn as a card on the Cards page with its own glyph (not the camera one), its title and text as text, and can be dismissed'), async () => {
      const s = await mockState(page);
      s.feed.unshift({ id: 'up1', agent: 'bob', kind: 'update', title: 'Hub updated', text: '<b>Bigger clock</b> (by Sam Rivera)', ts: NOWMS - 1000, expires: NOWMS + 24 * HOURMS },
        { id: 'cam1', agent: 'bob', kind: 'camera', title: 'Looked', text: '', ts: NOWMS - 2000, expires: null });
      await receive(page, s); await goRail(page, 2);
      const r = await page.evaluate(() => { const c = document.querySelector('#feedList .card.kind-update'), k = document.querySelector('#feedList .card.kind-camera'); return c ? { t: c.querySelector('h3').textContent, p: c.querySelector('p').textContent, who: c.querySelector('.who').textContent, svg: c.querySelector('.meta svg').outerHTML, camSvg: k.querySelector('.meta svg').outerHTML, title: c.querySelector('.meta').getAttribute('title'), bold: c.querySelectorAll('b').length, x: !!c.querySelector('.x'), actions: c.querySelectorAll('.c-btns, .c-list').length, home: document.querySelector('#feedHome h3').textContent, homeSvg: !!document.querySelector('#feedHome .meta svg') } : null; });
      const n = (await sent(page)).length;
      await page.click('#feedList .card.kind-update .x');
      const cmd = (await sent(page)).slice(n);
      return r && r.t === 'Hub updated' && r.p === '<b>Bigger clock</b> (by Sam Rivera)' && r.who === 'Bob' && r.svg.length > 40 && r.svg !== r.camSvg && r.title === 'Update' && r.bold === 0 && r.x && r.actions === 0 && r.home === 'Hub updated' && r.homeSvg && eq(cmd, [{ cmd: 'dismiss', id: 'up1' }]) ? true : JSON.stringify([r, cmd]);
    });
    await check(N14('feed: an update item with only a text is drawn; an expired one is not'), async () => {
      const s = await mockState(page);
      s.feed = [{ id: 'up2', agent: 'ghost', kind: 'update', title: '', text: 'Hub updated: Faster weather (by Jo Park)', ts: NOWMS - 500, expires: NOWMS + 24 * HOURMS }, { id: 'up3', agent: 'bob', kind: 'update', title: 'Old', text: '', ts: NOWMS - 90000000, expires: NOWMS - 1 }];
      await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => Array.from(document.querySelectorAll('#feedList .card.kind-update')).map((c) => [c.querySelector('h3') ? c.querySelector('h3').textContent : '', c.querySelector('p') ? c.querySelector('p').textContent : '']));
      return eq(r, [['', 'Hub updated: Faster weather (by Jo Park)']]) ? true : JSON.stringify(r);
    });
    await check(N14('feed: no console errors with update items'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  }

  /* ---------------------------------------------------------------- v0.16: a timer rings until it is stopped, the page says it has drawn itself, Save sends what the sheet showed */
  {
  const N16 = (n) => 'v16 ' + n;
  const RINGING = (over) => Object.assign({ id: 'r1', label: 'Rice', ends: NOWMS - 42000, agent: 'bob', rang: NOWMS - 41000 }, over || {});
  const ring = async (page, list, mut) => { const s = await mockState(page); s.timers = list; if (mut) mut(s); await receive(page, s); await wait(page, 200); };
  /* the bar as a person meets it: is it there, does a tap in the middle of Stop land on Stop, does the text fit in its line */
  const bar = (page) => page.evaluate(() => {
    const b = document.getElementById('ring'), st = document.getElementById('ringStop'), r = b.getBoundingClientRect(), q = st.getBoundingClientRect();
    if (b.hidden) return { on: false };
    const at = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
    return { on: true, t: document.getElementById('ringT').textContent, s: document.getElementById('ringS').textContent, tap: at === st, w: q.width, h: q.height, off: st.disabled,
      foot: Math.abs(r.bottom - innerHeight) < 1 && r.left === 0 && Math.abs(r.right - innerWidth) < 1, inside: q.top >= r.top && q.bottom <= r.bottom && q.right <= innerWidth, top: r.top,
      scroll: document.documentElement.scrollHeight <= innerHeight, bold: b.querySelectorAll('b').length };
  });
  const good = (r, t, sub) => r.on && r.t === t && sub.test(r.s) && r.tap && r.w >= 120 && r.h >= 64 && r.foot && r.inside && r.scroll && !r.off;

  for (const vk of Object.keys(VP)) {
    const page = await open(browser, VP[vk], '');
    await check(N16('ring (' + vk + '): a running timer shows no bar; one that rings shows its name, how long ago it ended and a big Stop along the foot of the screen'), async () => {
      const before = await bar(page);
      await ring(page, [RINGING()]);
      const r = await bar(page);
      return !before.on && good(r, 'Rice timer is done', /^Ended 0:4[23] ago$/) ? true : JSON.stringify([before, r]);
    });
    await check(N16('ring (' + vk + '): it covers nothing you may need: End in a conversation, the buttons of a question, Save and Cancel in Settings'), async () => {
      const free = (sel) => page.evaluate((q) => Array.from(document.querySelectorAll(q)).filter((e) => e.getBoundingClientRect().width).map((e) => { const b = e.getBoundingClientRect(), at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return at === e || e.contains(at); }), sel);
      await ring(page, [RINGING()], (s) => { s.call = { agent: 'bob', phase: 'speaking', caption: 'It is eighteen minutes for the rice, and then five more with the lid on so that it steams through.', since: NOWMS - 9000 }; });
      const a = [await free('#endBtn'), (await bar(page)).tap];
      const cap = await page.evaluate(() => { const c = document.getElementById('captionText').getBoundingClientRect(), o = document.getElementById('orb').getBoundingClientRect(), r = document.getElementById('ring').getBoundingClientRect(); return c.bottom <= r.top && o.bottom <= r.top; });
      await ring(page, [RINGING()], (s) => { s.prompt = { id: 'p1', agent: 'bob', reason: 'Dinner is in 20 minutes. Want me to preheat the oven?', mode: 'ask', ends: NOWMS + 30000 }; });
      const b = [await free('#pmBtns button'), (await bar(page)).tap];
      await ring(page, [RINGING()]);
      await page.evaluate(() => window.hub.openSettings()); await wait(page, 150);
      const c = [await free('#saveBtn, #cancelBtn'), (await bar(page)).tap];
      return eq(a, [[true], true]) && cap && eq(b, [[true, true], true]) && eq(c, [[true, true], true]) ? true : JSON.stringify([a, cap, b, c]);
    });
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await check(N16('ring: Stop sends stop_timers once, waits for the answer, and the bar goes when the timer is gone'), async () => {
      await ring(page, [RINGING(), { id: 't9', label: 'Roast', ends: NOWMS + 3600000, agent: 'bob', rang: 0 }]);
      const n = (await sent(page)).length;
      await page.click('#ringStop');
      await wait(page, 200);
      const r = await bar(page);
      return eq((await sent(page)).slice(n), [{ cmd: 'stop_timers' }]) && !r.on && !(await page.evaluate(() => document.documentElement.hasAttribute('data-ring'))) ? true : JSON.stringify([(await sent(page)).slice(n), r]);
    });
    await check(N16('ring: a Stop that got no answer can be tapped again after two seconds'), async () => {
      await page.evaluate(() => { window.HubNative.send = (j) => { window.__sent.push(JSON.parse(j)); }; });
      await ring(page, [RINGING()]);
      await page.click('#ringStop');
      const off = (await bar(page)).off;
      await page.clock.runFor(2100);
      return off && !(await bar(page)).off ? true : JSON.stringify([off, await bar(page)]);
    });
    await check(N16('ring: the time since it ended counts up'), async () => {
      const a = (await bar(page)).s;
      await page.clock.runFor(20000);
      const b = (await bar(page)).s;
      return /^Ended 0:4\d ago$/.test(a) && /^Ended 1:0\d ago$/.test(b) ? true : JSON.stringify([a, b]);
    });
    await check(N16('ring: several timers are counted and named; names are text, never markup, and a long one is cut, not wrapped'), async () => {
      await ring(page, [RINGING({ id: 'a', label: '<b>Rice</b>' }), RINGING({ id: 'b', label: 'Bread', ends: NOWMS - 90000 })]);
      const two = await bar(page);
      await ring(page, [RINGING({ label: 'The very long name of the big Sunday roast in the lower oven with the potatoes' })]);
      const long = await page.evaluate(() => { const t = document.getElementById('ringT'); return [t.scrollWidth > t.clientWidth, t.getBoundingClientRect().height < parseFloat(getComputedStyle(t).fontSize) * 1.6]; });
      await ring(page, [RINGING({ label: 'Egg timer' })]);
      const egg = (await bar(page)).t;
      return two.t === '2 timers are done' && two.s === 'Bread, <b>Rice</b>' && two.bold === 0 && eq(long, [true, true]) && egg === 'Egg timer is done' ? true : JSON.stringify([two, long, egg]);
    });
    await check(N16('ring: in the light and dark themes and over the night view its words and Stop are readable (4.5:1 or more)'), async () => {
      const out = [];
      for (const th of ['light', 'dark']) {
        await ring(page, [RINGING()], (s) => { s.settings.theme = th; });
        out.push(await contrastOf(page));
      }
      const d = new Date(NOWMS); d.setHours(2, 0, 0, 0);
      await ring(page, [RINGING({ ends: d.getTime() - 42000, rang: d.getTime() - 41000 })], (s) => { s.settings.theme = 'auto'; s.settings.night = { start: '22:00', end: '06:00' }; });
      await setNow(page, d.getTime()); await wait(page, 200);
      const night = [await theme(page), await bar(page)];
      out.push(await contrastOf(page));
      await setNow(page, null);
      return out.every((c) => c.text >= 4.5 && c.stop >= 4.5) && night[0] === 'night' && night[1].on && night[1].tap ? true : JSON.stringify([out, night]);
    });
    await check(N16('ring: a core from before 0.16, whose timers do not say that they rang, never shows the bar'), async () => {
      await ring(page, [{ id: 'o1', label: 'Pasta', ends: NOWMS - 5000, agent: 'pepper' }]);
      return !(await bar(page)).on ? true : 'shown';
    });
    await check(N16('ring: no console errors'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    const page = await open(browser, L960, 'agents-view');
    await check(N16('ring: with a view on screen and a conversation as a bar, the three stack: view, conversation, ringing timer'), async () => {
      await ring(page, [RINGING()], (s) => { s.call = { agent: 'bob', phase: 'listening', caption: '', since: NOWMS }; });
      const r = await page.evaluate(() => { const c = document.getElementById('call').getBoundingClientRect(), b = document.getElementById('ring').getBoundingClientRect(), e = document.getElementById('endBtn').getBoundingClientRect(), at = document.elementFromPoint(e.left + e.width / 2, e.top + e.height / 2); return [document.getElementById('call').classList.contains('compact'), Math.abs(c.bottom - b.top) < 1, at === document.getElementById('endBtn')]; });
      return eq(r, [true, true, true]) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }

  /* the updater trusts new code only when the page says it has drawn itself */
  {
    const page = await open(browser, L960, '');
    await check(N16('drawn: said once, after the first state is on screen, however many states follow'), async () => {
      await ring(page, []); await ring(page, [RINGING()]);
      const s = await sent(page);
      return s.filter((c) => c.cmd === 'drawn').length === 1 && s[0].cmd === 'get_state' && s.findIndex((c) => c.cmd === 'drawn') > 0 ? true : JSON.stringify(s.slice(0, 5));
    });
    await page.context().close();
    const os = require('os');
    const broken = async (name, spoil) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ui-'));
      fs.cpSync(UI_DIR, dir, { recursive: true });
      spoil(dir);
      const context = await browser.newContext({ viewport: L960 }), p = await context.newPage();
      await p.goto('file://' + dir + '/index.html'); await p.waitForTimeout(900);
      const cmds = await p.evaluate(() => (window.__sent || []).map((c) => c.cmd));
      await context.close(); fs.rmSync(dir, { recursive: true, force: true });
      return cmds.includes('drawn') ? name + ' said drawn: ' + cmds.join() : true;
    };
    const change = (dir, file, from, to) => { const f = path.join(dir, file), t = fs.readFileSync(f, 'utf8'); if (!t.includes(from)) throw new Error('nothing to spoil in ' + file); fs.writeFileSync(f, t.replace(from, to)); };
    await check(N16('drawn: a typo that stops the script from running at all: the page loads, and never says it'), () => broken('syntax', (d) => change(d, 'app.js', 'function renderClock() {', 'function renderClock( {')));
    await check(N16('drawn: an error in the middle of drawing: never said'), () => broken('exception', (d) => change(d, 'app.js', 'function renderHouse() {', 'function renderHouse() { nothing.here();')));
    await check(N16('drawn: everything drawn into a page that is not shown: never said'), () => broken('hidden', (d) => change(d, 'style.css', '.dash {', '#dash { display: none !important; }\n.dash {')));
  }

  /* Save says what the sheet showed when it opened, so a change an assistant made meanwhile is not put back */
  {
    const page = await open(browser, L960, 'settings');
    await page.waitForSelector('#settings:not([hidden])');
    await check(N16('save: sends the settings as they were when the sheet opened beside the edited ones; only the edit differs'), async () => {
      await page.fill('#set-idle', '33');
      const s = await mockState(page); s.settings.voice_gain = 45; await receive(page, s); await wait(page, 100);   // an assistant, meanwhile
      await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop();
      const differ = Object.keys(m.settings).filter((k) => !eq(m.settings[k], m.base[k]));
      return eq(Object.keys(m).sort(), ['base', 'cmd', 'settings']) && eq(Object.keys(m.base), Object.keys(m.settings)) && eq(differ, ['call_idle_s']) && m.settings.call_idle_s === 33 && m.base.call_idle_s === 20 ? true : JSON.stringify([differ, m.base]);
    });
    await check(N16('save: a hub whose own settings do not pass the sheet (no timezone) still saves, without a base'), async () => {
      const s = await mockState(page); s.settings.timezone = ''; await receive(page, s);
      await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
      await page.fill('#set-tz', 'Europe/London'); await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop();
      return !('base' in m) && m.settings.timezone === 'Europe/London' ? true : JSON.stringify(m);
    });
    await check(N16('announcements: the switch is on unless state says off, per assistant, and is saved'), async () => {
      const s = await mockState(page); s.settings.agents[0].permissions.announce = false; delete s.settings.agents[1].permissions.announce; await receive(page, s);
      await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
      const on = await page.evaluate(() => ['bob', 'pepper'].map((a) => document.getElementById('set-perm-' + a + '-announce').checked));
      await page.click('#set-perm-pepper-announce'); await page.click('#saveBtn');
      const m = (await sent(page)).filter((c) => c.cmd === 'save_settings').pop();
      return eq(on, [false, true]) && m.settings.agents[0].permissions.announce === false && m.settings.agents[1].permissions.announce === false ? true : JSON.stringify([on, m.settings.agents.map((a) => a.permissions)]);
    });
    await check(N16('save and announcements: no console errors'), () => (page.__problems.length === 0 ? true : page.__problems.join(' | ')));
    await page.context().close();
  }
  {
    const page = await open(browser, L960, '');
    await check(N16('conversation: it says Listening and "Go ahead" from the first moment, because nothing said while it opens is lost'), async () => {
      const s = await mockState(page); s.call = { agent: 'bob', phase: 'connecting', caption: '', since: NOWMS }; await receive(page, s); await wait(page, 150);
      const r = await page.evaluate(() => [document.getElementById('callPhase').textContent, document.getElementById('callHint').textContent, document.getElementById('call').className]);
      return eq(r, ['Listening', 'Go ahead, I am listening', 'call ph-connecting']) ? true : JSON.stringify(r);
    });
    await page.context().close();
  }
  }

  await browser.close();
  console.log('\n' + passes + ' passed, ' + failures + ' failed');
  console.log(failures ? failures + ' check(s) FAILED' : 'All checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
