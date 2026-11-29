// Renders every theme with a Home layout from the real core's frameworks, on the
// UI's sample data (three variants of it), audits every widget at both tablet sizes and saves a screenshot of each. Run:
//   python tests/dump_states.py /tmp/hub-states.json && node tests/ui/gallery.js /tmp/hub-states.json [outdir]
// The audit is exported (audit, ink) so contract.test.js can run it on other data.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

/* Runs in the page. For the widgets of the Home grid: which text rows are cut, which sit outside the widget's content box,
 * which row elements (a card, an event, a timer, a tile) are only partly shown, whether the timer chip covers a widget, and
 * which widgets overflow or overlap. A line is fine when it is wholly visible or wholly hidden; a half line is not. */
function audit() {
  const out = { cells: 0, overlap: [], spill: [], cut: [], outside: [], rows: [], chip: [], trunc: [], pads: {} };
  const TOL = 1.5;
  const cells = Array.from(document.querySelectorAll('#dgHome > *')).filter(e => e.offsetParent !== null);
  out.cells = cells.length;
  const rect = e => e.getBoundingClientRect();
  const inter = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const label = (n, s) => (n.dataset.w || '?') + ': ' + String(s).replace(/\s+/g, ' ').trim().slice(0, 40);
  cells.forEach((n, i) => {
    const r = rect(n), cs = getComputedStyle(n), kind = n.dataset.w;
    /* (the clock and the date are bare text: their scroll size counts the font's empty ascent and descent, so what counts
     * for them is that their glyphs lie inside the cell, which the text rows below check) */
    if ((kind !== 'clock' && kind !== 'date') && (n.scrollHeight > n.clientHeight + 2 || n.scrollWidth > n.clientWidth + 2)) out.spill.push(kind);
    for (let j = i + 1; j < cells.length; j++) {
      const a = r, b = rect(cells[j]);
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.overlap.push(kind + '/' + cells[j].dataset.w);
    }
    const pl = parseFloat(cs.paddingLeft), pt = parseFloat(cs.paddingTop), pr = parseFloat(cs.paddingRight), pb = parseFloat(cs.paddingBottom);
    const cb = { left: r.left + n.clientLeft + pl, top: r.top + n.clientTop + pt, right: r.right - n.clientLeft - pr, bottom: r.bottom - n.clientTop - pb };
    if (n.classList.contains('box')) out.pads[kind + '@' + Math.round(r.left) + ',' + Math.round(r.top)] = Math.round(pl);
    /* the area that is actually painted for a box: its ancestors up to the widget clip it */
    const clipOf = (node, horizontal) => {
      let c = { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 };
      for (let a = node; a; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
          const b = rect(a), box = { left: b.left + a.clientLeft, top: b.top + a.clientTop, right: b.left + a.clientLeft + a.clientWidth, bottom: b.top + a.clientTop + a.clientHeight };
          if (!horizontal || s.textOverflow === 'ellipsis') { box.left = -1e9; box.right = 1e9; }
          c = inter(c, box);
        }
        if (a === n) break;
      }
      return c;
    };
    /* every text line */
    const walker = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let t;
    while ((t = walker.nextNode())) {
      if (!t.nodeValue.trim()) continue;
      const host = t.parentElement;
      if (host.closest('.u-probe, [hidden]') || getComputedStyle(host).visibility === 'hidden') continue;
      range.selectNodeContents(t);
      Array.from(range.getClientRects()).forEach(q => {
        if (q.width < 1 || q.height < 1) return;
        /* a text rect is the font's box, taller than a tight line; the glyphs sit in its middle */
        const g = { left: q.left, right: q.right, top: q.top + q.height * 0.18, bottom: q.bottom - q.height * 0.18 };
        /* a line that ends in an ellipsis is meant to be shorter than its text: only its own box counts across */
        let ell = null;
        for (let a = host; a && !ell; a = a.parentElement) { if (getComputedStyle(a).textOverflow === 'ellipsis') ell = a; if (a === n) break; }
        if (ell) { const eb = rect(ell); g.left = Math.max(g.left, eb.left); g.right = Math.min(g.right, eb.right); }
        const c = clipOf(host, !ell), v = inter(g, c);
        const fh = Math.max(0, v.bottom - v.top) / (g.bottom - g.top), fw = Math.max(0, v.right - v.left) / (g.right - g.left);
        if (fh * fw < 0.02) return;                                   // not shown at all
        if (fh < 0.97 || fw < 0.97) { out.cut.push(label(n, t.nodeValue) + ' (' + Math.round(fh * 100) + '% high, ' + Math.round(fw * 100) + '% wide)'); return; }
        /* a widget on the page itself (the clock, the date) is lined up by its ink, which starts inside the text box by the glyph's side bearing */
        const slack = n.classList.contains('box') ? 0 : q.height * 0.25;
        if (v.left < cb.left - TOL - slack || v.right > cb.right + TOL || g.top < cb.top - TOL || g.bottom > cb.bottom + TOL) out.outside.push(label(n, t.nodeValue));
      });
    }
    /* rows and the other boxes of a widget: shown whole or not at all (an event block in the week may run on past the edge of the
     * scrolled view, it is its words that must not be cut: the text rows above see to that) */
    n.querySelectorAll('.card, .e, .nw, .timer, .gl, .e-next, .fc, .ad, .wi, .x, .gl-x, .e-bar').forEach(e => {
      if (e.closest('[hidden]') || !e.getClientRects().length || getComputedStyle(e).display === 'none') return;
      const b = rect(e);
      if (b.width < 1 || b.height < 1) return;
      const v = inter(b, clipOf(e.parentElement || e, false));
      if (v.right - v.left < b.width - TOL || v.bottom - v.top < b.height - TOL) {
        if ((v.right - v.left) * (v.bottom - v.top) > 0.02 * b.width * b.height) out.rows.push(label(n, e.className + ' ' + e.textContent));
      } else if (!e.classList.contains('x') && !e.classList.contains('gl-x') && (b.left < r.left - TOL || b.right > r.right + TOL || b.top < r.top - TOL || b.bottom > r.bottom + TOL)) {
        out.rows.push(label(n, e.className + ' outside the widget'));
      }
    });
    /* single lines that end in an ellipsis */
    n.querySelectorAll('.wx-sum, .e-title, .tchip-l, .hl-title, .nw-h, .gl-t, .gl-v, .timer-l, .wx-hl').forEach(e => {
      if (e.closest('[hidden]') || !e.getClientRects().length) return;
      if (e.scrollWidth > e.clientWidth + 1) out.trunc.push(label(n, e.textContent));
    });
  });
  const chip = document.getElementById('tchip');
  if (chip && !chip.hidden) {
    const c = rect(chip);
    cells.forEach(n => { const b = rect(n); if (c.left < b.right && b.left < c.right && c.top < b.bottom && b.top < c.bottom) out.chip.push(n.dataset.w); });
    const pg = rect(document.getElementById('pager'));
    if (c.top < pg.top - 1 || c.right > pg.right + 1) out.chip.push('outside the pager');
  }
  return out;
}

/* Runs in the page, on the House page: no tile or scene overlaps another or leaves the list, no tile spills, a name stays on one line,
 * the list is the only scroller, and every button, slider and tile is at least 56px. */
function houseAudit() {
  const out = [], R = (e) => e.getBoundingClientRect();
  const sc = document.getElementById('hsScroll'), rail = R(document.getElementById('rail')), sr = R(sc), land = innerWidth > innerHeight;
  if (land ? sr.left < rail.right - 1 : sr.bottom > rail.top + 1) out.push('the list overlaps the rail');
  if (sr.right > innerWidth + 0.5 || sr.left < -0.5) out.push('the list leaves the screen');
  if (document.documentElement.scrollHeight > innerHeight + 1 || document.documentElement.scrollWidth > innerWidth + 1) out.push('the document scrolls');
  const boxes = Array.from(document.querySelectorAll('#pgHouse .hs-tile, #pgHouse .hs-scene'));
  boxes.forEach((t, i) => {
    const a = R(t);
    if (a.left < sr.left - 1 || a.right > sr.right + 1) out.push('a box leaves the list: ' + t.textContent.slice(0, 20));
    if (t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1) out.push('a box spills: ' + t.textContent.slice(0, 20));
    for (let j = i + 1; j < boxes.length; j++) { const b = R(boxes[j]); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push('two boxes overlap'); }
  });
  document.querySelectorAll('#pgHouse .hs-name').forEach((n) => { if (R(n).height > parseFloat(getComputedStyle(n).lineHeight) * 1.2) out.push('a name wraps: ' + n.textContent); });
  document.querySelectorAll('#pgHouse button, #pgHouse input[type="range"]').forEach((b) => { const q = R(b); if (q.height < 55.5 || q.width < 55.5) out.push('a control is ' + Math.round(q.width) + 'x' + Math.round(q.height)); if (b.scrollWidth > b.clientWidth + 1 && b.tagName === 'BUTTON') out.push('a label is cut: ' + b.textContent); });
  return out;
}

/* Runs in the page: the box of the ink (pixels unlike the corner pixel) inside r of a screenshot; used to see where a glyph really sits. */
async function ink(a) {
  const r = a.r;
  const img = new Image();
  img.src = 'data:image/png;base64,' + a.b64;
  await img.decode();
  const cv = document.createElement('canvas');
  cv.width = img.width; cv.height = img.height;
  const cx = cv.getContext('2d');
  cx.drawImage(img, 0, 0);
  const x0 = Math.round(r.x), y0 = Math.round(r.y), w = Math.round(r.w), h = Math.round(r.h);
  const d = cx.getImageData(x0, y0, w, h).data;
  const bg = [d[0], d[1], d[2]];
  let l = w, t = h, rr = -1, bb = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = (y * w + x) * 4;
    if (Math.abs(d[k] - bg[0]) + Math.abs(d[k + 1] - bg[1]) + Math.abs(d[k + 2] - bg[2]) > 90) { if (x < l) l = x; if (x > rr) rr = x; if (y < t) t = y; if (y > bb) bb = y; }
  }
  return rr < 0 ? null : { left: x0 + l, top: y0 + t, right: x0 + rr, bottom: y0 + bb };
}

/* The three sets of data every design is shown on: what the sample core shows right now, a full morning (agents' cards,
 * tiles, a long Today), and the same with long words everywhere. */
const VARIANTS = [
  { name: 'live', hash: '', mutate: null },
  { name: 'morning', hash: '#agents', now: [6, 30], mutate: null },
  { name: 'long', hash: '#agents', now: [7, 15], mutate: s => {
    s.calendar.events.forEach((e, i) => { if (i % 2 === 0) e.title += ' with the whole second grade class and their parents'; });
    s.feed.forEach(f => { f.title += ' for the whole family this weekend'; f.text += ' ' + f.text + ' ' + f.text; });
    s.news.items.forEach(n => { n.title += ', officials said on Sunday, while residents along the river trail waited'; });
    s.tiles.forEach(t => { t.title += ' downtown'; t.value += ' or more'; t.detail += ' and then some more words'; });
    if (s.weather) s.weather.summary = 'Partly cloudy with scattered evening showers';
  } },
  /* a track is loaded: the player bar docks under the pages, so every design is laid out in what is left */
  { name: 'player', hash: '#agents', now: [7, 15], bar: true, mutate: s => {
    s.music = { access: true, installed: true, app: 'Apple Music', package: 'com.apple.android.music', title: 'A song with a title that is long enough to be cut somewhere', artist: 'Some Artist', album: 'Some Album', playing: true, position_ms: 1000, duration_ms: 200000, at: Date.now(), volume: 40, art_id: '' };
  } }
];

/* Runs in the page, for the variant with a track: the bar is shown, sits under the pager and the rail, and touches no widget, the timer chip or the attribution line. */
function barAudit() {
  const out = [], bar = document.getElementById('pbar');
  if (bar.hidden || !bar.getClientRects().length) return ['the bar is not shown'];
  const b = bar.getBoundingClientRect(), p = document.getElementById('pager').getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect();
  const hit = (a, c) => Math.min(a.right, c.right) - Math.max(a.left, c.left) > 0.5 && Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top) > 0.5;
  if (b.top < p.bottom - 1) out.push('the bar overlaps the pager');
  if (hit(b, rail)) out.push('the bar overlaps the rail');
  if (b.bottom > innerHeight + 1 || b.right > innerWidth + 1) out.push('the bar leaves the screen');
  Array.from(document.querySelectorAll('#dgHome > *')).filter(e => e.offsetParent !== null).forEach(e => { if (hit(b, e.getBoundingClientRect())) out.push('the bar covers the ' + e.dataset.w + ' widget'); });
  ['tchip', 'attrib'].forEach(id => { const e = document.getElementById(id); if (e && !e.hidden && e.getClientRects().length && hit(b, e.getBoundingClientRect())) out.push('the bar covers ' + id); });
  bar.querySelectorAll('button').forEach(e => { const r = e.getBoundingClientRect(); if (r.height < 43.5 || r.width < 43.5) out.push('a bar button is under 44px'); });
  bar.querySelectorAll('.mu-b').forEach(e => { const r = e.getBoundingClientRect(); if (r.height < 55.5 || r.width < 55.5) out.push('a transport button is under 56px'); });
  const t = document.getElementById('pbTitle').getBoundingClientRect();
  if (t.right > b.right + 1 || t.bottom > b.bottom + 1 || t.top < b.top - 1) out.push('the title leaves the bar');
  return out;
}

/* Runs in the page, with Settings open on a live state: the Live updates section stays inside the sheet, nothing in it spills sideways, the
 * three buttons do not overlap, and every button and the switch are at least 56px. */
function liveAudit() {
  const out = [], R = (e) => e.getBoundingClientRect(), sec = document.getElementById('liveSection');
  if (!sec) return ['the section is not there'];
  const body = document.getElementById('sheetBody'), br = R(body);
  if (body.scrollWidth > body.clientWidth + 1) out.push('the sheet scrolls sideways');
  [sec].concat(Array.from(sec.querySelectorAll('*'))).forEach((e) => {
    const r = R(e);
    if (!r.width && !r.height) return;
    if (r.right > br.right + 0.5 || r.left < br.left - 0.5) out.push((e.id || e.className || e.tagName) + ' leaves the sheet');
    if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') out.push((e.id || e.className || e.tagName) + ' spills');
  });
  const btns = Array.from(sec.querySelectorAll('button')).filter((b) => !b.hidden && R(b).width > 0);
  btns.forEach((b, i) => {
    const a = R(b);
    if (a.height < 55.5 || a.width < 55.5) out.push('a button is ' + Math.round(a.width) + 'x' + Math.round(a.height));
    for (let j = i + 1; j < btns.length; j++) { const c = R(btns[j]); if (Math.min(a.right, c.right) - Math.max(a.left, c.left) > 1 && Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top) > 1) out.push('two buttons overlap'); }
  });
  const row = R(document.getElementById('live-follow').closest('label'));
  if (row.height < 55.5) out.push('the switch row is ' + Math.round(row.height) + 'px');
  return out;
}

async function openDesign(browser, url, size, variant, design, state) {
  const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url + variant.hash);
  await page.waitForTimeout(200);
  if (variant.now) await page.evaluate(h => { const d = new Date(); d.setHours(h[0], h[1], 0, 0); window.__setNow(d.getTime()); }, variant.now);
  await page.evaluate(d => window.__mock.design(d), design);
  await page.addStyleTag({ content: '#toasts{display:none!important}' });
  await page.waitForTimeout(400);
  if (variant.mutate || variant.now) {
    await page.evaluate(src => {
      const s = window.__mock.state();
      /* the mock's night hours follow the real clock; with the clock set to a morning hour they could cover it
       * (they did, every afternoon), and a design drawn in the night view shows no widgets at all */
      s.settings.night = { start: '00:00', end: '00:00' };
      if (src) (new Function('s', 'return (' + src + ')(s)'))(s);
      window.hub.receive(JSON.stringify(s));
    }, variant.mutate ? variant.mutate.toString() : '');
  }
  await page.waitForTimeout(500);
  return { page, errors };
}

async function main() {
  const dump = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const gallery = dump.gallery;
  const out = process.argv[3] || '/tmp/shots';
  fs.mkdirSync(out, { recursive: true });
  const url = 'file://' + path.resolve(__dirname, '../../app/src/main/assets/ui/index.html');
  const browser = await chromium.launch();
  let failed = 0;
  const check = (ok, name) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failed++; };
  const list = a => Array.from(new Set(a)).slice(0, 6).join(' | ');
  for (const size of [[1280, 800], [1024, 600]]) {
    for (const variant of VARIANTS) {
      for (const [name, design] of Object.entries(gallery)) {
        const { page, errors } = await openDesign(browser, url, size, variant, design);
        const a = await page.evaluate(audit);
        const tag = `${name} at ${size[0]}x${size[1]} (${variant.name})`;
        check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
        check(a.cells === design.home.length, `${tag}: all ${design.home.length} widgets drawn (${a.cells})`);
        check(a.overlap.length === 0, `${tag}: no widgets overlap ${list(a.overlap)}`);
        check(a.spill.length === 0, `${tag}: nothing overflows its cell ${list(a.spill)}`);
        check(a.cut.length === 0, `${tag}: no text row is cut ${list(a.cut)}`);
        check(a.rows.length === 0, `${tag}: every card, event, timer and tile is whole or gone ${list(a.rows)}`);
        check(a.outside.length === 0, `${tag}: every text row lies inside its widget's content box ${list(a.outside)}`);
        check(a.chip.length === 0, `${tag}: the timer chip covers no widget ${list(a.chip)}`);
        if (variant.bar) { const bp = await page.evaluate(barAudit); check(bp.length === 0, `${tag}: the player bar is shown under the pager and covers nothing ${list(bp)}`); }
        check(!a.trunc.some(s => /^weather: /.test(s)), `${tag}: the weather summary is not cut to an ellipsis ${list(a.trunc.filter(s => /^weather: /.test(s)))}`);
        /* where the glyphs of the clock and the date really are (pixels): inside their cells; in the focus layout the clock is vertically
         * centred in its cell, as large as the cell allows, and starts where the date line starts */
        {
          const box = await page.evaluate(() => {
            const r = n => { const e = document.querySelector('#dgHome > .w-' + n); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; };
            return { clock: r('clock'), date: r('date') };
          });
          const shot = (await page.screenshot()).toString('base64');
          const c = box.clock ? await page.evaluate(ink, { b64: shot, r: box.clock }).catch(() => null) : null;
          const dt = box.date ? await page.evaluate(ink, { b64: shot, r: box.date }).catch(() => null) : null;
          const inside = (k, b, r) => !!b && b.left >= r.x - 2 && b.right <= r.x + r.w + 2 && b.top >= r.y - 2 && b.bottom <= r.y + r.h + 2;
          check(!!c && inside('clock', c, box.clock), `${tag}: the clock's digits lie inside its cell (${JSON.stringify(c)})`);
          if (box.date) check(inside('date', dt, box.date), `${tag}: the date lies inside its cell (${JSON.stringify(dt)})`);
          if (design.layout === 'focus' && c && dt) {
            const mid = (c.top + c.bottom) / 2, want = box.clock.y + box.clock.h / 2;
            check(Math.abs(mid - want) <= Math.max(4, box.clock.h * 0.02), `${tag}: the clock is centred in its cell (ink ${mid.toFixed(0)}, cell ${want.toFixed(0)})`);
            check(Math.abs(c.left - dt.left) <= 3, `${tag}: the clock and the date start at the same edge (${c.left} and ${dt.left})`);
            /* the size is fixed for the widest the time gets (two digits for the hour, am or pm), so it does not jump at 10:00: that string
             * fills the cell across (or the cell's height limits it) */
            const f = await page.evaluate(() => {
              const n = document.querySelector('#dgHome > .w-clock'), h = n.querySelector('.wc-h'), m = n.querySelector('.wc-m'), a = n.querySelector('.ap'), keep = [h.textContent, m.textContent, a.textContent];
              h.textContent = '88'; m.textContent = '88'; a.textContent = 'PM';
              const w = n.querySelector('.wc-in').getBoundingClientRect().width, r = n.getBoundingClientRect(), fs = parseFloat(getComputedStyle(n.querySelector('.wc-t')).fontSize);
              h.textContent = keep[0]; m.textContent = keep[1]; a.textContent = keep[2];
              return { w: w, cw: r.width, ch: r.height, fs: fs };
            });
            check(f.w >= f.cw * 0.9 || f.fs >= f.ch * 0.88 * 0.9, `${tag}: the clock is as large as its cell allows (its widest time fills ${Math.round(f.w / f.cw * 100)}% of the width, type is ${Math.round(f.fs)}px in a ${Math.round(f.ch)}px cell)`);
          }
        }
        await page.screenshot({ path: path.join(out, variant.name === 'live' ? `gallery-${name}-${size[0]}.png` : `gallery-${name}-${size[0]}-${variant.name}.png`) });
        await page.close();
      }
    }
  }
  /* The Music page of the web player in its four states (from the real core's snapshots), at both tablet sizes: a screenshot of each, and
   * a check that the now playing part and the browser part fit the screen side by side (stacked in portrait) without overlap or clipping. */
  const LIST = { type: 'music_list', for: 'library', query: '', status: 'ok', sections: [
    { title: 'Played recently', items: ['Stick Season', 'Northern Attitude', 'Everywhere, Everything', 'Orange Juice', 'Paradise', 'Call Your Mom', 'Dial Drunk'].map((t, i) => ({ item: 'songs:10' + i, kind: 'song', title: t, sub: 'Noah Kahan', art_id: '' })) },
    { title: 'Your playlists', items: [{ item: 'library-playlists:p.kitchen', kind: 'playlist', title: 'Kitchen mix', sub: '', art_id: '' }] }] };
  for (const name of ['music_web_starting', 'music_web_signed_out', 'music_web_ready', 'music_web_playing']) {
    if (!dump[name]) { check(false, `${name}: snapshot present`); continue; }
    for (const size of [[1280, 800], [800, 1280]]) {
      const tag = `${name} at ${size[0]}x${size[1]}`;
      const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
      await page.goto(url);
      await page.evaluate(s => window.hub.receive(JSON.stringify(s)), dump[name]);
      await page.evaluate(() => window.hub.goPage('music'));
      await page.waitForTimeout(500);
      if (name === 'music_web_ready' || name === 'music_web_playing') { await page.evaluate(x => window.hub.receive(JSON.stringify(x)), LIST); await page.waitForTimeout(300); }
      const bad = await page.evaluate(() => {
        const r = id => document.getElementById(id).getBoundingClientRect(), main = r('muMain'), br = r('muBrowse'), out = [];
        const ov = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
        if (ov(main, br)) out.push('the parts overlap');
        [main, br].forEach(b => { if (b.left < -0.5 || b.top < -0.5 || b.right > innerWidth + 0.5 || b.bottom > innerHeight + 0.5) out.push('a part leaves the screen'); });
        const mm = document.getElementById('muMain');
        if (mm.scrollHeight > mm.clientHeight + 1 || mm.scrollWidth > mm.clientWidth + 1) out.push('now playing is clipped');
        if (document.documentElement.scrollHeight > innerHeight + 1) out.push('the document scrolls');
        return out;
      });
      check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
      check(bad.length === 0, `${tag}: the two parts fit the screen ${list(bad)}`);
      await page.screenshot({ path: path.join(out, `gallery-${name}-${size[0]}.png`) });
      await page.close();
    }
  }
  /* The House page and the camera pill, on made-up data like the mock's: a few devices of every kind and 40 with long names, at both tablet
   * sizes, audited and photographed; then the pill on Home in the day and in the night view. */
  {
    const dev = (agent, id, name, room, kind, state, o) => Object.assign({ agent, id, name, room, kind, state, value: '', level: null, can: [], updated_ms: Date.now(), pending: null, failed: false }, o || {});
    const KINDS = ['light', 'switch', 'plug', 'fan', 'lock', 'thermostat', 'blind', 'speaker', 'tv', 'vacuum', 'sensor', 'camera', 'other'];
    const STATES = ['on', 'off', 'locked', 'unlocked', 'open', 'closed', 'idle', 'running', 'unknown', 'unavailable'];
    const CAN = { light: ['toggle', 'level'], switch: ['toggle'], plug: ['on', 'off'], fan: ['on', 'off', 'level'], lock: ['lock', 'unlock'], thermostat: ['up', 'down'], blind: ['open', 'close'], speaker: ['toggle', 'level'], tv: ['toggle'], vacuum: ['start', 'stop'], sensor: [], camera: [], other: ['on', 'off', 'up', 'down', 'open', 'close', 'lock', 'unlock', 'start', 'stop', 'toggle', 'level'] };
    const HOUSES = {
      small: { devices: [
        dev('bob', 'lamp', 'Floor lamp', 'Living room', 'light', 'on', { level: 70, can: CAN.light }), dev('bob', 'tv', 'Television', 'Living room', 'tv', 'off', { can: CAN.tv }),
        dev('pepper', 'door', 'Front door', 'Living room', 'lock', 'locked', { can: CAN.lock }), dev('pepper', 'therm', 'Thermostat', 'Living room', 'thermostat', 'idle', { value: '68\u00B0', can: CAN.thermostat }),
        dev('bob', 'coffee', 'Coffee maker', 'Kitchen', 'plug', 'off', { can: CAN.plug }), dev('bob', 'fan', 'Ceiling fan', 'Kitchen', 'fan', 'on', { level: 40, can: CAN.fan }),
        dev('pepper', 'vac', 'Robot vacuum', 'Bedroom', 'vacuum', 'running', { can: CAN.vacuum }), dev('pepper', 'cam', 'Nursery camera', 'Bedroom', 'camera', 'unavailable'),
        dev('pepper', 'garage', 'Garage door', '', 'other', 'closed', { can: ['open', 'close'] })],
        scenes: ['Movie night', 'Good night', 'Away'].map((n, i) => ({ agent: i % 2 ? 'pepper' : 'bob', id: 's' + i, name: n, pending: null, failed: false })), agents: ['bob', 'pepper'] },
      forty: { devices: Array.from({ length: 40 }, (_, i) => { const k = KINDS[i % 13]; return dev(i % 2 ? 'pepper' : 'bob', 'd' + i, i % 3 === 0 ? 'WM'.repeat(20) : 'Device ' + i, i < 14 ? 'A room with a long name' : (i < 30 ? 'Hall' : ''), k, STATES[i % 10], { value: i % 4 === 0 ? 'Twenty chars value!!' : '', level: CAN[k].indexOf('level') >= 0 ? (i * 7) % 101 : null, can: CAN[k], failed: i % 11 === 5 }); }),
        scenes: Array.from({ length: 8 }, (_, i) => ({ agent: i % 2 ? 'pepper' : 'bob', id: 's' + i, name: i % 2 ? 'A scene with a very long name ' + i : 'Scene ' + i, pending: null, failed: i === 3 })), agents: ['bob', 'pepper'] }
    };
    for (const size of [[1280, 800], [800, 1280]]) {
      for (const [hn, h] of Object.entries(HOUSES)) {
        const tag = `house ${hn} at ${size[0]}x${size[1]}`;
        const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        await page.goto(url);
        await page.waitForTimeout(200);
        await page.evaluate(x => window.__mock.house(x), h);
        await page.evaluate(() => window.hub.goPage('house'));
        await page.waitForTimeout(500);
        const bad = await page.evaluate(houseAudit);
        check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
        check(bad.length === 0, `${tag}: no overlap, no clipping, touch targets are 56px ${list(bad)}`);
        await page.screenshot({ path: path.join(out, `gallery-${tag.replace(/ /g, '-')}.png`) });
        await page.close();
      }
      for (const [n, hash] of [['day', 'light'], ['night', 'night']]) {
        const tag = `camera pill ${n} at ${size[0]}x${size[1]}`;
        const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        await page.goto(url + '#' + hash);
        await page.waitForTimeout(200);
        await page.evaluate(() => window.__mock.camera({ agent: 'bob', why: 'Checking whether the front door is closed', since_ms: Date.now() }));
        await page.waitForTimeout(400);
        const r = await page.evaluate(() => { const p = document.getElementById('camPill'), b = p.getBoundingClientRect(); return { shown: !p.hidden, inside: b.left >= 0 && b.right <= innerWidth && b.top >= 0, theme: document.documentElement.getAttribute('data-theme') }; });
        check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
        check(r.shown && r.inside && (n !== 'night' || r.theme === 'night'), `${tag}: the pill is shown inside the screen (${JSON.stringify(r)})`);
        await page.screenshot({ path: path.join(out, `gallery-${tag.replace(/ /g, '-')}.png`) });
        await page.close();
      }
    }
  }
  /* The Live updates section of Settings, on made-up states: running a commit, trying one, the factory version with a problem, and an
   * undone commit with its why (and long values), at both tablet sizes, audited and photographed. */
  {
    const SHA = '3f9c2ab71d0e5c84a6b7e19f0d2c3a4b5e6f7a8b';
    const base = { enabled: true, repo: 'blake/muse-hub', branch: 'main', state: 'live', sha: SHA, message: 'Bigger clock on the kitchen screen', author: 'Sam Rivera', at_ms: Date.now() - 5 * 60000, previous: true, checked_ms: Date.now() - 2 * 60000, problem: '', last_bad: null };
    const bad = { sha: '9d41e07c2b8a5f3e6d1c0b9a8f7e6d5c4b3a2f1e', message: 'Add a faster weather refresh', author: 'Jo Park', why: 'AttributeError: module hubcore.weather has no attribute fetch_now\nhubcore/api.py:41' };
    const LIVES = {
      running: base,
      trying: Object.assign({}, base, { state: 'trying' }),
      'factory-no-token': Object.assign({}, base, { state: 'factory', sha: '', message: '', author: '', at_ms: 0, previous: false, checked_ms: 0, problem: 'no_token' }),
      'undone-commit': Object.assign({}, base, { last_bad: bad }),
      'long-values': Object.assign({}, base, { repo: 'o'.repeat(100), branch: 'b'.repeat(60), message: 'A very long first line of a commit message that just keeps going and going ' + 'x'.repeat(60), author: 'An Author With A Rather Long Name And More'.slice(0, 60), problem: 'refused',
        last_bad: Object.assign({}, bad, { message: 'm'.repeat(120), why: 'FileNotFoundError: No such file or directory: ' + 'p'.repeat(200) + '\nhubcore/' + 'q'.repeat(60) + '.py:41' }) })
    };
    for (const size of [[1280, 800], [800, 1280]]) {
      for (const [ln, l] of Object.entries(LIVES)) {
        const tag = `live updates ${ln} at ${size[0]}x${size[1]}`;
        const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        await page.goto(url);
        await page.waitForTimeout(200);
        await page.evaluate(x => window.__mock.live(x), l);
        await page.evaluate(() => window.hub.openSettings());
        await page.waitForTimeout(300);
        await page.evaluate(() => document.getElementById('liveSection').scrollIntoView());
        await page.waitForTimeout(150);
        const bad2 = await page.evaluate(liveAudit);
        check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
        check(bad2.length === 0, `${tag}: inside the sheet, nothing spills, touch targets are 56px ${list(bad2)}`);
        await page.screenshot({ path: path.join(out, `gallery-${tag.replace(/ /g, '-')}.png`) });
        await page.close();
      }
    }
  }
  await browser.close();
  console.log(failed ? `${failed} gallery checks FAILED` : 'All gallery checks passed');
  process.exit(failed ? 1 : 0);
}

module.exports = { audit, ink, barAudit, houseAudit, liveAudit };
if (require.main === module) main();
