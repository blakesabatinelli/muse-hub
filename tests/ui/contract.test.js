// Contract test: snapshots produced by the real Python core must render in
// the real UI with no script errors. Run:
//   python tests/dump_states.py /tmp/hub-states.json && node tests/ui/contract.test.js /tmp/hub-states.json
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

(async () => {
  const states = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const page_url = 'file://' + path.resolve(__dirname, '../../app/src/main/assets/ui/index.html');
  const browser = await chromium.launch();
  let failed = 0;
  const check = (ok, name) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failed++; };

  for (const [name, state] of Object.entries(states)) {
    if (name === 'messages' || name === 'gallery') continue;   // not states: messages are replayed below, the gallery is rendered in gallery.js
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    // A native bridge exists, as on the tablet, so the mock data is never loaded.
    await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
    await page.goto(page_url);
    await page.evaluate(s => window.hub.receive(JSON.stringify(s)), state);
    await page.waitForTimeout(300);
    const text = await page.evaluate(() => document.body.innerText);
    check(errors.length === 0, `${name}: no script errors ${errors.join(' | ')}`);
    check(await page.evaluate(() => window.__sent.some(m => m.cmd === 'get_state')), `${name}: UI asked the core for state`);
    check(await page.evaluate(() => window.__sent.filter(m => m.cmd === 'drawn').length === 1), `${name}: the page said it has drawn itself`);
    check(await page.evaluate(() => typeof window.__mock === 'undefined'), `${name}: mock data not loaded`);
    const names = state.agents.map(a => a.name);
    check(names.length === 2 && names.every(n => text.includes(n)), `${name}: both agents shown by name (${names.join(', ')})`);
    if (name === 'first_run') check(names[0] === 'Assistant' && names[1] === 'Second assistant' && !/\ba1\b|\ba2\b/.test(text) && state.settings.location.lat === null && state.weather === null,
      'first_run: default names, the slot ids never shown, no location and no weather');
    if (name === 'fresh') check(/set up/i.test(text), 'fresh: unpaired agents invite setup');
    if (name === 'pairing') check(text.includes(state.pairing.ble_name), 'pairing: Bluetooth name shown');
    if (name === 'call') check(/listening/i.test(text) && /end/i.test(text), 'call: overlay shows phase and End');
    if (name === 'ringing') {
      check(text.includes('Rice timer is done') && !text.includes('Pasta timer is done'), 'ringing: the timer that ended is on the bar, the running one is not');
      await page.click('#ringStop');
      check(await page.evaluate(() => window.__sent.some(m => m.cmd === 'stop_timers')), 'ringing: Stop sends stop_timers');
    }
    if (name === 'busy') {
      const pepper = state.agents.find(a => a.name === 'Pepper');
      check(pepper.calendar.status === 'ok' && pepper.calendar.count === 2, 'busy: core reports Pepper supplied 2 events');
      check(state.calendar.calendars.some(c => c.source === 'agent' && c.name === "Pepper's calendar"), 'busy: legend has the agent calendar');
    }
    if (name === 'busy') check(text.includes('Dinner plan') && text.includes('Pasta') && text.includes('Football'),
                               'busy: card, timer and calendar event shown');
    await page.screenshot({ path: path.resolve(__dirname, `shots/contract-${name}.png`) });
    await page.close();
  }
  /* Agent content: views, tiles, cards, a handoff and the prompt, from the real snapshots, plus the navigate message the core emits. */
  for (const name of ['agents_content', 'prompt']) {
    if (!states[name]) { check(false, `${name}: snapshot present`); continue; }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
    await page.goto(page_url);
    await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states[name]);
    await page.waitForTimeout(300);
    const state = states[name];
    if (name === 'agents_content') {
      const home = await page.evaluate(() => ({
        tiles: Array.from(document.querySelectorAll('#glance .gl.tile')).map(t => t.innerText.replace(/\s+/g, ' ').trim()),
        views: Array.from(document.querySelectorAll('#glance .gl.view')).map(v => v.textContent),
        rail: Array.from(document.querySelectorAll('#railNav .rv')).map(b => b.textContent.trim())
      }));
      check(home.tiles.length === state.tiles.length && home.tiles.some(t => /trash/i.test(t) && t.includes('Tonight')) && home.tiles.some(t => /game/i.test(t) && t.includes('7:00 pm') && t.includes('Ridgeview at home')), `${name}: Home shows both tiles ${JSON.stringify(home.tiles)}`);
      check(home.views.some(v => v.includes('Weeknight tacos')) && home.rail.some(v => v.includes('Weeknight tacos')), `${name}: Home row and rail entry for the view`);
      const cards = await page.evaluate(() => ({
        btns: Array.from(document.querySelectorAll('#feedList .c-btns .btn')).map(b => b.textContent),
        checks: Array.from(document.querySelectorAll('#feedList .c-list .c-row')).map(b => b.textContent),
        handoff: Array.from(document.querySelectorAll('#feedList .kind-handoff')).map(c => c.innerText.replace(/\s+/g, ' ').trim())
      }));
      check(cards.btns.join('|') === 'Yes|Not tonight', `${name}: card buttons Yes and Not tonight`);
      check(cards.checks.length === 2 && cards.checks[0].includes('Limes'), `${name}: card checklist rows`);
      check(cards.handoff.length === 1 && cards.handoff[0].includes('From Bob') && cards.handoff[0].includes('Pickup plan'), `${name}: handoff card from Bob`);
      // The core emits navigate before the state that carries the new view; here it arrives after, which must work as well.
      for (const m of states.messages || []) await page.evaluate(x => window.hub.receive(JSON.stringify(x)), m);
      await page.waitForTimeout(500);
      const v = await page.evaluate(() => ({
        pg: document.getElementById('pager').getAttribute('data-page'), title: document.getElementById('vTitle').textContent, from: document.getElementById('vFrom').textContent,
        blocks: document.querySelectorAll('#vBlocks > .vb').length, text: document.getElementById('vBlocks').innerText
      }));
      check(v.pg === '7' && v.title === 'Weeknight tacos' && v.from === 'from Pepper', `${name}: navigate opens the view`);
      check(v.blocks === state.views[0].blocks.length && v.text.includes('Tacos for four') && /step 1 of 2/i.test(v.text) && v.text.includes('Ground beef') && v.text.includes('Sam'), `${name}: every block of the view is drawn ${v.blocks} ${JSON.stringify(v.text.slice(0,300))}`);
      check(await page.evaluate(id => window.__sent.some(m => m.cmd === 'ui_state' && m.page === 'view' && m.agent === id), state.agents.find(a => a.name === 'Pepper').id), `${name}: ui_state reports the view`);
    } else {
      const p = await page.evaluate(() => ({ hidden: document.getElementById('prompt').hidden, t: document.getElementById('pmTitle').textContent, r: document.getElementById('pmReason').textContent, b: Array.from(document.querySelectorAll('#pmBtns button')).map(x => x.textContent) }));
      check(!p.hidden && p.t === 'Bob has a question' && p.r === state.prompt.reason && p.b.join('|') === 'Talk|Not now', `${name}: prompt shown with Talk and Not now`);
      await page.click('#pmBtns button:first-child');
      check(await page.evaluate(id => window.__sent.some(m => m.cmd === 'prompt_answer' && m.id === id && m.accept === true), state.prompt.id), `${name}: Talk sends prompt_answer`);
    }
    check(errors.length === 0, `${name}: no script errors ${errors.join(' | ')}`);
    await page.screenshot({ path: path.resolve(__dirname, `shots/contract-${name}.png`) });
    await page.close();
  }

  /* Music, from the real snapshots: a track loaded (and its art, which arrives in its own message), the permission gate and the missing app. */
  for (const name of ['music_playing', 'music_needs_access', 'music_not_installed']) if (!states[name]) check(false, `${name}: snapshot present`);
  if (states.music_playing && states.music_needs_access && states.music_not_installed) {
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const open = async (state) => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
      await page.goto(page_url);
      await page.evaluate(s => window.hub.receive(JSON.stringify(s)), state);
      await page.waitForTimeout(400);
      return { page, errors };
    };
    const shown = (page, sel) => page.evaluate(q => { const e = document.querySelector(q); return !!e && !e.hidden && e.getBoundingClientRect().width > 1; }, sel);
    const tx = (page, sel) => page.evaluate(q => document.querySelector(q).textContent.trim(), sel);
    const src = (page, sel) => page.evaluate(q => { const i = document.querySelector(q); return i ? i.getAttribute('src') : null; }, sel);

    {
      const m = states.music_playing.music;
      const { page, errors } = await open(states.music_playing);
      const bar = await page.evaluate(() => ({ shown: !document.getElementById('pbar').hidden, text: document.getElementById('pbar').innerText.replace(/\s+/g, ' ') }));
      check(bar.shown && bar.text.includes(m.title) && bar.text.includes(m.artist), 'music_playing: the player bar shows the title and the artist on Home');
      await page.evaluate(() => window.hub.goPage('music'));
      await page.waitForTimeout(500);
      const r = await page.evaluate(() => ({
        mode: document.getElementById('mu').getAttribute('data-mode'), title: document.getElementById('muTitle').textContent, artist: document.getElementById('muArtist').textContent,
        album: document.getElementById('muAlbum').textContent, stat: document.getElementById('muStat').textContent, el: document.getElementById('muEl').textContent, tot: document.getElementById('muTot').textContent,
        playing: document.getElementById('muToggle').getAttribute('data-playing'), vol: document.getElementById('muVol').value, bar: document.getElementById('pbar').hidden,
        ui: window.__sent.filter(x => x.cmd === 'ui_state').pop() }));
      check(r.mode === 'loaded' && r.title === m.title && r.artist === m.artist && r.album === m.album && r.stat === 'Playing on ' + m.app, 'music_playing: the Music page shows the track, its artist, album and app');
      check(/^\d+:\d\d$/.test(r.el) && r.tot === '4:17' && r.playing === '1' && r.vol === '40', 'music_playing: elapsed and total time, the pause button state and the volume come from the snapshot');
      check(r.bar && r.ui && r.ui.page === 'music', 'music_playing: the bar is gone on the Music page and ui_state says music');
      check(!(await shown(page, '#muImg')) && (await shown(page, '#muArt .mu-ph')), 'music_playing: before the art arrives the quiet placeholder shows and no image exists');
      await page.evaluate(x => window.hub.receive(JSON.stringify(x)), { type: 'music_art', id: m.art_id, data: PNG });
      await page.waitForTimeout(300);
      const art = await page.evaluate(() => { const i = document.getElementById('muImg'); return i ? { src: i.getAttribute('src'), w: i.naturalWidth, vis: i.getBoundingClientRect().width } : null; });
      check(m.art_id === 'a1b2' && art && art.src === PNG && art.w === 1 && art.vis > 100, 'music_playing: art for id a1b2 arrives in its own message and the image appears');
      await page.evaluate(() => window.hub.goPage('home'));
      await page.waitForTimeout(500);
      check((await src(page, '#pbImg')) === PNG && (await shown(page, '#pbar')), 'music_playing: the bar thumbnail shows the same art on Home');
      await page.screenshot({ path: path.resolve(__dirname, 'shots/contract-music_playing.png') });
      check(errors.length === 0, `music_playing: no script errors ${errors.join(' | ')}`);
      await page.close();
    }
    for (const [name, title, sub, action] of [['music_needs_access', 'Music needs your permission', 'permission', true], ['music_not_installed', 'Apple Music is not on this tablet yet', 'Install it', false]]) {
      const { page, errors } = await open(states[name]);
      const hidden = await page.evaluate(() => document.getElementById('pbar').hidden);
      await page.evaluate(() => window.hub.goPage('music'));
      await page.waitForTimeout(500);
      const r = await page.evaluate(() => ({ mode: document.getElementById('mu').getAttribute('data-mode'), t: document.getElementById('muGateT').textContent, s: document.getElementById('muGateS').textContent }));
      check(hidden, `${name}: no player bar on Home`);
      check(r.mode === (action ? 'access' : 'missing') && r.t === title && r.s.includes(sub), `${name}: the Music page shows the gate "${title}"`);
      check((await shown(page, '#muGate')) && !(await shown(page, '#muMain')) && (await shown(page, '#muAllow')) === action, `${name}: the player and the controls are not drawn${action ? ', the Allow button is' : ' and there is no Allow button'}`);
      if (action) {
        await page.click('#muAllow');
        check(await page.evaluate(() => window.__sent.some(m => m.cmd === 'music' && m.action === 'access')), `${name}: Allow sends the access command`);
      }
      await page.screenshot({ path: path.resolve(__dirname, `shots/contract-${name}.png`) });
      check(errors.length === 0, `${name}: no script errors ${errors.join(' | ')}`);
      await page.close();
    }
  }

  /* The web player's Music page, from the real snapshots (state.music.browse and status): the notes for starting and signed out, the library asked once
   * when ready, and the lists drawn from a music_list in the shape of the protocol, beside a track that is playing. */
  const WEB = ['music_web_starting', 'music_web_signed_out', 'music_web_ready', 'music_web_playing'];
  for (const name of WEB) if (!states[name]) check(false, `${name}: snapshot present`);
  if (WEB.every(n => states[n])) {
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const LIST = { type: 'music_list', for: 'library', query: '', status: 'ok', sections: [
      { title: 'Played recently', items: [
        { item: 'songs:1440650711', kind: 'song', title: 'Stick Season', sub: 'Noah Kahan', art_id: 't1a2b3c' },
        { item: 'albums:1440650428', kind: 'album', title: 'Stick Season (We\'ll All Be Here Forever)', sub: 'Noah Kahan', art_id: '' }] },
      { title: 'Playlists', items: [{ item: 'library-playlists:p.abc123', kind: 'playlist', title: 'Kitchen mix', sub: '', art_id: 't9' }] }] };
    const openWeb = async (name, size) => {
      const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
      await page.goto(page_url);
      await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states[name]);
      await page.waitForTimeout(300);
      const before = await page.evaluate(() => window.__sent.filter(m => m.cmd === 'music').length);
      await page.evaluate(() => window.hub.goPage('music'));
      await page.waitForTimeout(500);
      return { page, errors, before };
    };
    const musicSent = page => page.evaluate(() => window.__sent.filter(m => m.cmd === 'music'));
    const view = page => page.evaluate(() => {
      const q = id => document.getElementById(id), vis = id => { const e = q(id); return !!e && !e.closest('[hidden]') && e.getBoundingClientRect().width > 1; };
      return { browse: q('mu').getAttribute('data-browse'), mode: q('mu').getAttribute('data-mode'), note: q('muNote').textContent, noteShown: vis('muNote'), btn: vis('muNoteBtn') ? q('muNoteBtn').textContent : null,
        open: vis('muOpen') ? q('muOpen').textContent : null, go: q('muGo').textContent, list: vis('muList'), rows: Array.from(document.querySelectorAll('#muList .mu-row')).map(b => b.querySelector('.mu-rt-t').textContent),
        title: q('muTitle').textContent, artist: q('muArtist').textContent, field: vis('muFind') };
    });
    const STARTING = 'Apple Music is starting. This takes about a minute after the hub restarts.';
    const SIGNED = 'Sign in to Apple Music once and the hub plays from your library.';

    for (const size of [[1280, 800], [800, 1280]]) {
      const tag = size[0] + 'x' + size[1];
      {
        const { page, errors } = await openWeb('music_web_starting', size);
        const v = await view(page), c = await musicSent(page);
        check(v.browse === '1' && v.noteShown && v.note === STARTING && v.btn === null && !v.list && v.open === null && v.field && v.go === 'Search', `music_web_starting ${tag}: the note says Apple Music is starting, with no button, no list and no open button`);
        check(!c.some(m => m.action === 'library' || m.action === 'find'), `music_web_starting ${tag}: nothing is asked while it starts`);
        await page.screenshot({ path: path.resolve(__dirname, `shots/contract-music_web_starting-${tag}.png`) });
        check(errors.length === 0, `music_web_starting ${tag}: no script errors ${errors.join(' | ')}`);
        await page.close();
      }
      {
        const { page, errors } = await openWeb('music_web_signed_out', size);
        const v = await view(page), c0 = (await musicSent(page)).filter(m => m.action === 'library' || m.action === 'find');
        check(v.noteShown && v.note === SIGNED && v.btn === 'Sign in to Apple Music' && !v.list && v.open === null, `music_web_signed_out ${tag}: the note asks for a sign in and has the Sign in to Apple Music button`);
        check(c0.length === 0, `music_web_signed_out ${tag}: nothing is asked while signed out`);
        await page.click('#muNoteBtn'); await page.click('#muNoteBtn'); await page.click('#muNoteBtn');
        const c = (await musicSent(page)).filter(m => m.action === 'open');
        check(c.length === 1, `music_web_signed_out ${tag}: three fast taps on the button send one open`);
        await page.fill('#muQ', 'stick season'); await page.click('#muGo');
        const f = (await musicSent(page)).filter(m => m.action === 'find');
        check(f.length === 1 && f[0].query === 'stick season' && (await page.inputValue('#muQ')) === 'stick season', `music_web_signed_out ${tag}: a search is sent even then and the field keeps its text`);
        await page.screenshot({ path: path.resolve(__dirname, `shots/contract-music_web_signed_out-${tag}.png`) });
        check(errors.length === 0, `music_web_signed_out ${tag}: no script errors ${errors.join(' | ')}`);
        await page.close();
      }
      {
        const { page, errors } = await openWeb('music_web_ready', size);
        const v0 = await view(page), c = (await musicSent(page)).filter(m => m.action === 'library' || m.action === 'find');
        check(c.length === 1 && c[0].action === 'library' && Object.keys(c[0]).join() === 'cmd,action', `music_web_ready ${tag}: opening the page asks for the library once`);
        check(v0.noteShown && v0.note === 'Loading your music...' && !v0.list && v0.open === 'Browse Apple Music' && v0.title === 'Nothing is playing' && v0.artist === '', `music_web_ready ${tag}: before the answer the note says it is loading; nothing is playing and there is no long paragraph`);
        await page.evaluate(x => window.hub.receive(JSON.stringify(x)), LIST);
        await page.evaluate(x => window.hub.receive(JSON.stringify(x)), { type: 'music_thumb', id: 't1a2b3c', data: PNG });
        await page.waitForTimeout(300);
        const v = await view(page);
        check(v.list && !v.noteShown && v.rows.length === 3 && v.rows[0] === 'Stick Season' && v.rows[2] === 'Kitchen mix', `music_web_ready ${tag}: the library list is drawn from a music_list in the protocol's shape`);
        check(await page.evaluate(p => { const i = document.querySelector('#muList .mu-th[data-tid="t1a2b3c"] img'); return !!i && i.getAttribute('src') === p; }, PNG), `music_web_ready ${tag}: the row picture arrives in its own music_thumb`);
        await page.click('#muList .mu-row[data-item="albums:1440650428"]');
        const p = (await musicSent(page)).filter(m => m.action === 'play_item');
        check(p.length === 1 && p[0].item === 'albums:1440650428' && Object.keys(p[0]).join() === 'cmd,action,item', `music_web_ready ${tag}: tapping a row sends play_item with its item`);
        await page.fill('#muQ', 'noah'); await page.click('#muGo');
        await page.evaluate(x => window.hub.receive(JSON.stringify(x)), { type: 'music_list', for: 'find', query: 'noah', status: 'none', sections: [] });
        await page.waitForTimeout(200);
        const n = await view(page);
        check(n.note === 'Nothing found for "noah".' && n.btn === null, `music_web_ready ${tag}: a find with no result says nothing was found for the query`);
        await page.evaluate(x => window.hub.receive(JSON.stringify(x)), { type: 'music_list', for: 'find', query: 'noah', status: 'failed', sections: [] });
        await page.waitForTimeout(200);
        const fl = await view(page);
        await page.click('#muNoteBtn');
        const again = (await musicSent(page)).filter(m => m.action === 'find');
        check(fl.note === 'Apple Music did not answer.' && fl.btn === 'Try again' && again.length === 2 && again[1].query === 'noah', `music_web_ready ${tag}: a failed answer offers Try again, which asks for the same search`);
        await page.screenshot({ path: path.resolve(__dirname, `shots/contract-music_web_ready-${tag}.png`) });
        check(errors.length === 0, `music_web_ready ${tag}: no script errors ${errors.join(' | ')}`);
        await page.close();
      }
      {
        const m = states.music_web_playing.music;
        const { page, errors } = await openWeb('music_web_playing', size);
        await page.evaluate(x => window.hub.receive(JSON.stringify(x)), LIST);
        await page.waitForTimeout(300);
        const v = await view(page);
        check(v.browse === '1' && v.title === m.title && v.artist === m.artist && v.list && v.rows.length === 3, `music_web_playing ${tag}: the track is on the page beside the list`);
        const lay = await page.evaluate(() => {
          const r = id => document.getElementById(id).getBoundingClientRect(), main = r('muMain'), br = r('muBrowse'), out = [];
          const ov = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          if (ov(main, br)) out.push('the parts overlap');
          if (innerWidth > innerHeight ? main.right > br.left + 1 : main.bottom > br.top + 1) out.push('wrong arrangement');
          ['muArt', 'muTitle', 'muProg', 'muCtl', 'muVolRow', 'muFind', 'muList'].forEach(id => { const b = r(id); if (b.left < -0.5 || b.top < -0.5 || b.right > innerWidth + 0.5 || b.bottom > innerHeight + 0.5) out.push(id + ' outside the screen'); });
          const mm = document.getElementById('muMain');
          if (mm.scrollHeight > mm.clientHeight + 1) out.push('now playing is clipped');
          if (document.documentElement.scrollHeight > innerHeight + 1) out.push('the document scrolls');
          document.querySelectorAll('#muList .mu-row').forEach(b => { if (b.getBoundingClientRect().height < 63.5) out.push('a row is under 64px'); });
          return out;
        });
        check(lay.length === 0, `music_web_playing ${tag}: now playing and the list fit with no overlap or clipping ${lay.join(' | ')}`);
        const c = (await musicSent(page)).filter(x => x.action === 'library');
        check(c.length === 1, `music_web_playing ${tag}: the library is asked for once`);
        await page.click('#muToggle');
        check((await musicSent(page)).some(x => x.action === 'toggle'), `music_web_playing ${tag}: the transport still works`);
        await page.screenshot({ path: path.resolve(__dirname, `shots/contract-music_web_playing-${tag}.png`) });
        check(errors.length === 0, `music_web_playing ${tag}: no script errors ${errors.join(' | ')}`);
        await page.close();
      }
    }
  }

  /* The house design, from the real snapshots: a designed Home and page, a look on the stock Home, then back to stock. */
  for (const name of ['designed', 'designed_look_only', 'busy']) if (!states[name]) check(false, `${name}: snapshot present`);
  if (states.designed && states.designed_look_only && states.busy) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
    await page.goto(page_url);
    const put = async (s) => { await page.evaluate(x => window.hub.receive(JSON.stringify(x)), s); await page.waitForTimeout(400); };
    const dsn = states.designed.design, lo = states.designed_look_only.design;
    await put(states.designed);
    const d = await page.evaluate(() => {
      const dash = document.getElementById('dash');
      return { kinds: Array.from(document.querySelectorAll('#dgHome > .w')).map(n => n.getAttribute('data-w')), page: dash.style.getPropertyValue('--page'), ink: dash.style.getPropertyValue('--ink'), accent: dash.style.getPropertyValue('--accent'),
        font: dash.style.getPropertyValue('--font'), theme: dash.getAttribute('data-theme'), backdrop: dash.getAttribute('data-backdrop'), root: document.documentElement.getAttribute('style'), stockHome: getComputedStyle(document.getElementById('hm')).display,
        rail: Array.from(document.querySelectorAll('#railNav .rc .ri-l')).map(x => x.textContent), attrib: document.getElementById('attrib').textContent, r2: dash.style.getPropertyValue('--r2'), s3: dash.style.getPropertyValue('--s3'), chip: document.getElementById('tchip').hidden ? '' : document.getElementById('tchip').textContent,
        spill: Array.from(document.querySelectorAll('#dgHome > .w')).filter(n => n.scrollWidth - n.clientWidth > 1 || n.scrollHeight - n.clientHeight > 1).map(n => n.getAttribute('data-w')) };
    });
    check(d.kinds.join() === 'clock,weather,today,cards,note,tiles,headline', 'designed: the grid draws all 7 Home widgets in reading order ' + d.kinds);
    check(d.page === dsn.look.vars['--page'] && d.ink === dsn.look.vars['--ink'] && d.accent === dsn.look.vars['--accent'] && d.font === dsn.look.vars['--font'] && d.theme === 'dark' && d.backdrop === 'gradient' && !d.root, 'designed: the look vars sit on the wrapper, base dark, gradient backdrop, nothing on the root');
    check(d.stockHome === 'none' && d.rail.join() === 'Game day' && d.attrib === 'Rainy evening, by Pepper' && d.r2 === '28px' && d.s3 === '12px', 'designed: stock Home hidden, rail entry, attribution, round corners and regular spacing (rainy is density regular)');
    check(d.spill.length === 0, 'designed: no widget spills its cell ' + d.spill);
    check(states.designed.timers.length === 1 && d.chip.includes(states.designed.timers[0].label), 'designed: the running timer shows as a chip on a Home with no timers widget');
    const txt = await page.evaluate(() => document.getElementById('dgHome').innerText);
    check(/Rain until nine/.test(txt) && /Soup weather\./.test(txt) && /Weather is on its way/.test(txt) && /From Bob/.test(txt), 'designed: the note, the quiet weather state (the core had no weather yet) and live cards draw inside the grid');
    const pid = dsn.pages[0].id;
    await page.evaluate(id => window.hub.goPage('custom:' + id), pid);
    await page.waitForTimeout(500);
    const c = await page.evaluate(() => ({ kinds: Array.from(document.querySelectorAll('.pg-custom .w')).map(n => n.getAttribute('data-w')), idx: document.getElementById('pager').getAttribute('data-page'),
      text: document.querySelector('.pg-custom').innerText.replace(/\s+/g, ' '), spill: Array.from(document.querySelectorAll('.pg-custom .w')).filter(n => n.scrollWidth - n.clientWidth > 1 || n.scrollHeight - n.clientHeight > 1).length,
      ui: window.__sent.filter(m => m.cmd === 'ui_state').pop() }));
    check(c.kinds.join() === 'block,block,note,news,today' && c.idx === '7' && c.ui.page === 'custom' && c.ui.id === pid, 'designed: the custom page draws its 5 widgets (figures, countdown, note, news, today) and ui_state says custom with its id');
    check(/kickoff/i.test(c.text) && /Ridgeview/i.test(c.text) && /8-1/.test(c.text) && /Fairfield/i.test(c.text) && /Friday night/.test(c.text) && /Leave by 6:15/.test(c.text) && /today|coming up/i.test(c.text) && c.spill === 0, 'designed: the page shows the figures, the countdown, the note, the quiet news state and Today');
    await page.screenshot({ path: path.resolve(__dirname, 'shots/contract-designed-page.png') });
    await page.evaluate(() => window.hub.goPage('home'));
    await page.screenshot({ path: path.resolve(__dirname, 'shots/contract-designed.png') });
    check(errors.length === 0, 'designed: no script errors ' + errors.join(' | '));

    await put(states.designed_look_only);
    const o = await page.evaluate(() => {
      const dash = document.getElementById('dash');
      return { grid: document.querySelectorAll('.w').length, hidden: document.getElementById('dgHome').hidden, page: dash.style.getPropertyValue('--page'), k: dash.style.getPropertyValue('--k'), theme: dash.getAttribute('data-theme'), r2: dash.style.getPropertyValue('--r2'),
        stockHome: getComputedStyle(document.getElementById('hm')).display, rail: document.querySelectorAll('#railNav .rc').length, attrib: document.getElementById('attrib').textContent, pages: document.querySelectorAll('#track > .page').length,
        pager: document.getElementById('pager').getAttribute('data-page') };
    });
    check(o.grid === 0 && o.hidden && o.page === lo.look.vars['--page'] && o.k === String(lo.look.scale) && o.k === '1' && o.theme === 'light' && o.r2 === '4px', 'designed_look_only: the look applies (sunday_paper: light, scale 1, sharp corners) and no grid is drawn');
    check(o.stockHome !== 'none' && o.rail === 0 && o.pages === 8 && o.pager === '0' && o.attrib === 'Sunday paper, by Bob', 'designed_look_only: stock Home, no custom page, back on Home, attribution shown');
    await page.screenshot({ path: path.resolve(__dirname, 'shots/contract-designed_look_only.png') });
    check(errors.length === 0, 'designed_look_only: no script errors ' + errors.join(' | '));

    await put(states.busy);
    const b = await page.evaluate(() => {
      const dash = document.getElementById('dash');
      return { attrs: dash.getAttributeNames().sort().join(), root: document.documentElement.getAttribute('style'), grid: document.querySelectorAll('.w').length, stockHome: getComputedStyle(document.getElementById('hm')).display, attrib: document.getElementById('attrib').hidden, chip: document.getElementById('tchip').hidden,
        text: document.body.innerText };
    });
    check(b.attrs === 'class,id' && !b.root && b.grid === 0 && b.stockHome !== 'none' && b.attrib && b.chip, 'busy after a design: the dashboard is stock again, with nothing left of the look');
    check(b.text.includes('Dinner plan') && b.text.includes('Pasta') && b.text.includes('Football'), 'busy after a design: the stock Home shows card, timer and event again');
    check(errors.length === 0, 'busy after a design: no script errors ' + errors.join(' | '));
    await page.close();
  }

  /* Every design of the gallery, at both tablet sizes, on the real `busy` snapshot's data: sparse (no weather, no news, two events,
   * two tiles, one timer), so the empty states of the widgets are drawn too. The same audit as gallery.js: nothing cut, nothing
   * covered by the timer chip, nothing overflowing. */
  if (states.gallery && states.busy) {
    const { audit } = require('./gallery.js');
    for (const size of [[1280, 800], [1024, 600]]) {
      for (const [name, design] of Object.entries(states.gallery)) {
        const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
        await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
        await page.goto(page_url);
        await page.evaluate(s => window.hub.receive(JSON.stringify(s)), Object.assign({}, states.busy, { design }));
        await page.waitForTimeout(500);
        const a = await page.evaluate(audit);
        const txt = await page.evaluate(() => document.getElementById('dgHome').innerText);
        const tag = `${name} on busy data at ${size[0]}x${size[1]}`;
        check(errors.length === 0, `${tag}: no script errors ${errors.join(' | ')}`);
        check(a.cells === design.home.length, `${tag}: all ${design.home.length} widgets drawn (${a.cells})`);
        check(!a.overlap.length && !a.spill.length && !a.cut.length && !a.rows.length && !a.outside.length && !a.chip.length,
          `${tag}: nothing overlaps, spills, is cut or is covered by the chip ${JSON.stringify([a.overlap, a.spill, a.cut, a.rows, a.outside, a.chip])}`);
        if (design.home.some(w => w.widget === 'weather')) check(/Weather is on its way/.test(txt), `${tag}: the weather widget shows its quiet state`);
        if (design.home.some(w => w.widget === 'news' || w.widget === 'headline')) check(/No headlines yet|Headlines will appear|Headlines appear/.test(txt), `${tag}: news and the headline show their quiet state`);
        await page.close();
      }
    }
  }

  /* the house and the camera, drawn from the real core's snapshots */
  for (const name of ['house', 'camera_looking']) if (!states[name]) check(false, `${name}: snapshot present`);
  if (states.house && states.camera_looking) {
    for (const size of [[1280, 800], [800, 1280]]) {
      const tag = size.join('x');
      const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
      await page.goto(page_url);
      await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states.house);
      await page.waitForTimeout(300);
      await page.evaluate(() => window.hub.goPage('house'));
      await page.waitForTimeout(500);
      const want = states.house.house;
      const r = await page.evaluate(() => ({
        page: !!document.querySelector('#pgHouse'),
        tiles: Array.from(document.querySelectorAll('#pgHouse .hs-tile')).map(t => [t.getAttribute('data-agent'), t.getAttribute('data-id'), t.querySelector('.hs-name').textContent]),
        scenes: Array.from(document.querySelectorAll('#pgHouse .hs-scene')).map(b => b.getAttribute('data-scene')),
        busy: document.querySelectorAll('#pgHouse .hs-tile[data-busy="1"]').length,
        noAnswer: /No answer/.test(document.querySelector('#pgHouse').textContent),
        rooms: Array.from(document.querySelectorAll('#pgHouse .hs-h')).map(h => h.textContent),
        seen: window.__sent.filter(m => m.cmd === 'house_seen').length,
        pill: !!document.querySelector('#camPill') && !document.querySelector('#camPill').hidden
      }));
      check(r.page && r.tiles.length === want.devices.length && r.tiles.every((t, i) => t[0] === want.devices[i].agent && t[1] === want.devices[i].id && t[2] === want.devices[i].name),
        `house ${tag}: every device the core lists is a tile, in the core's order (${r.tiles.length}/${want.devices.length})`);
      check(JSON.stringify(r.scenes) === JSON.stringify(want.scenes.map(x => x.id)), `house ${tag}: the scenes are buttons in order`);
      check(r.busy === want.devices.filter(d => d.pending).length && r.noAnswer === want.devices.some(d => d.failed), `house ${tag}: pending and failed devices are marked`);
      check(r.rooms.length >= 3 && r.seen === 1 && !r.pill, `house ${tag}: rooms are headed, the page says it was opened once, and there is no camera pill`);
      await page.screenshot({ path: path.resolve(__dirname, `shots/contract-house-${tag}.png`) });
      await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states.camera_looking);
      await page.waitForTimeout(300);
      const c = await page.evaluate(() => { const p = document.querySelector('#camPill'); return { shown: !!p && !p.hidden, t: document.querySelector('#camT').textContent, why: document.querySelector('#camWhy').textContent }; });
      const cam = states.camera_looking.camera;
      check(c.shown && /is looking through the camera$/.test(c.t) && c.why === cam.why, `camera_looking ${tag}: the pill names the agent and shows the reason`);
      await page.screenshot({ path: path.resolve(__dirname, `shots/contract-camera-${tag}.png`) });
      check(errors.length === 0, `house and camera ${tag}: no script errors ${errors.join(' | ')}`);
      await page.close();
    }
  }

  /* live updates, drawn from the real core's snapshots */
  for (const name of ['live_running', 'live_undone']) if (!states[name]) check(false, `${name}: snapshot present`);
  if (states.live_running && states.live_undone) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.addInitScript(() => { window.__sent = []; window.HubNative = { send: s => window.__sent.push(JSON.parse(s)) }; });
    await page.goto(page_url);
    const read = () => page.evaluate(() => { const t = id => { const n = document.getElementById(id); return n && !n.hidden ? n.textContent : null; };
      return { sec: !!document.getElementById('liveSection'), run: t('live-run'), by: t('live-by'), repo: t('live-repo'), note: t('live-note') === null ? null : t('live-note-t'), why: t('live-note-why'),
        prev: !!document.getElementById('live-btn-previous') && !document.getElementById('live-btn-previous').hidden, fac: !!document.getElementById('live-btn-factory') && !document.getElementById('live-btn-factory').hidden }; });
    await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states.agents_content || states.live_running);
    await page.waitForTimeout(300);
    await page.click('#gearBtn'); await page.waitForSelector('#settings:not([hidden])');
    await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states.live_running);
    await page.waitForTimeout(300);
    const a = await read(), L = states.live_running.live;
    check(a.sec && a.run === `Running ${L.sha.slice(0, 7)}: ${L.message}` && a.by.startsWith(`by ${L.author}, `) && a.repo === `Following ${L.repo} (${L.branch})` && a.prev && a.fac && a.note === null,
      `live_running: Settings says what runs, by whom, and offers both ways back ${JSON.stringify(a)}`);
    await page.evaluate(s => window.hub.receive(JSON.stringify(s)), states.live_undone);
    await page.waitForTimeout(300);
    const b = await read(), U = states.live_undone.live;
    check(b.run === 'Running the version installed on this tablet.' && b.note === `Undone: ${U.last_bad.sha.slice(0, 7)} "${U.last_bad.message}" by ${U.last_bad.author}` && b.why === U.last_bad.why && !b.prev && !b.fac,
      `live_undone: the factory version runs and the undone commit is shown with its reason ${JSON.stringify(b)}`);
    const before = states.agents_content ? await page.evaluate(s => { window.hub.receive(JSON.stringify(s)); return !document.getElementById('liveSection'); }, states.agents_content) : true;
    check(before, 'a core without live updates (live: null) shows no Live updates section');
    check(errors.length === 0, `live updates: no script errors ${errors.join(' | ')}`);
    await page.close();
  }

  await browser.close();
  console.log(failed ? `${failed} check(s) failed` : 'All contract checks passed');
  process.exit(failed ? 1 : 0);
})();
