/* הפיד שלי - client app. No dependencies. Reads data/feed.json, keeps "read" state on this device. */
(() => {
  'use strict';

  // ---------- settings ----------
  const params = new URLSearchParams(location.search);
  const LOCK_MIN = params.has('nolock') ? 0 : (parseFloat(params.get('lock')) || 15); // minutes of scrolling per update
  const KEEP_READ_DAYS = 14;
  const KEEP_LESS_DAYS = 30;
  const KEEP_SAVED_DAYS = 90;
  // "Like / dislike / save / share" votes are also sent here (headline + category only), so the editor on the Mac
  // can choose better stories for the NEXT updates. The feed you see is never re-ordered by them. Empty = stay on the phone.
  const FEEDBACK_URL = 'https://ntfy.sh/votes-g7rtf0k8ex3vwpvsq7krzd';

  // ---------- tiny helpers ----------
  const $ = (s) => document.querySelector(s);
  const store = {
    get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } },
  };
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '#');
  function rel(iso) {
    if (!iso) return '';
    const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (m < 2) return 'ממש עכשיו';
    if (m < 60) return 'לפני ' + m + ' דק׳';
    const hrs = Math.round(m / 60);
    if (hrs < 24) return hrs === 1 ? 'לפני שעה' : 'לפני ' + hrs + ' שעות';
    const d = Math.round(hrs / 24);
    return d === 1 ? 'אתמול' : 'לפני ' + d + ' ימים';
  }

  // ---------- state ----------
  let feed = null;
  let readMap = store.get('read', {});      // id -> {at, item}   (✓ more interesting)
  let savedMap = store.get('saved', {});    // id -> {at, item}   (⭐ read later)
  let lessMap = store.get('less', {});      // id -> {at, item}   (✗ less interesting)
  let prefs = store.get('prefs', { cat: {}, src: {}, topic: {} });  // {key: {up, down}}
  let outbox = store.get('outbox', []);     // events waiting to be sent to FEEDBACK_URL
  let tab = 'feed';
  let filter = 'all';
  let spent = 0;                              // seconds spent scrolling this edition
  let locked = false;

  // prune old read items
  const cutoff = Date.now() - KEEP_READ_DAYS * 864e5;
  for (const id of Object.keys(readMap)) if (readMap[id].at < cutoff) delete readMap[id];
  const cutoffLess = Date.now() - KEEP_LESS_DAYS * 864e5;
  for (const id of Object.keys(lessMap)) if (lessMap[id].at < cutoffLess) delete lessMap[id];
  const cutoffSaved = Date.now() - KEEP_SAVED_DAYS * 864e5;
  for (const id of Object.keys(savedMap)) if (savedMap[id].at < cutoffSaved) delete savedMap[id];

  const cat = (id) => (feed.categories && feed.categories[id]) || (id === 'link' ? { he: 'קישור שהוספת', emoji: '🔗' } : { he: id, emoji: '•' });
  const unreadItems = () => feed.items.filter((i) => !readMap[i.id] && !lessMap[i.id] && !savedMap[i.id]);
  const TOPIC_HE = { retina: 'רשתית', cataract: 'קטרקט' };
  const keysOf = (item) => [
    ['cat', item.category],
    ...(item.sources || []).filter((s) => s.name !== 'DOI').map((s) => ['src', item.category + '|' + s.name]),
    ...(item.topic ? [['topic', item.topic]] : []),
  ];

  // ---------- learning from ✓ (more interesting) and ✗ (less interesting) ----------
  // kind: 'up' (✓ read), 'save' (⭐), 'share' (⤴) all count as interest; 'down' (✕) counts against.
  function learn(item, kind, extra) {
    const up = kind !== 'down';
    keysOf(item).forEach(([k, key]) => {
      const rec = (prefs[k][key] = prefs[k][key] || { up: 0, down: 0 });
      rec[up ? 'up' : 'down'] += 1;
    });
    store.set('prefs', prefs);
    if (FEEDBACK_URL) {
      outbox.push(Object.assign({ t: new Date().toISOString(), a: kind, id: item.id, c: item.category, s: (item.sources || []).map((x) => x.name), h: item.headline }, extra || {}));
      store.set('outbox', outbox.slice(-200));
      flushOutbox();
    }
  }
  function unlearn(item, up) {
    keysOf(item).forEach(([k, key]) => {
      const rec = prefs[k][key];
      if (rec) rec[up ? 'up' : 'down'] = Math.max(0, rec[up ? 'up' : 'down'] - 1);
    });
    store.set('prefs', prefs);
  }
  let flushing = false;
  async function flushOutbox() {
    if (!FEEDBACK_URL || flushing || !outbox.length) return;
    flushing = true;
    try {
      while (outbox.length) {
        const chunk = outbox.slice(0, 8);          // small posts: the service accepts ~4 KB per message
        const r = await fetch(FEEDBACK_URL, { method: 'POST', body: chunk.map((e) => JSON.stringify(e)).join('\n'), keepalive: true });
        if (!r.ok) break;
        outbox = outbox.slice(chunk.length); store.set('outbox', outbox);
      }
    } catch (e) { /* offline: try again next time */ }
    flushing = false;
  }
  // score in [-1, 1]; stays near 0 until there are a few votes, so one tap never reshuffles everything
  const score = (kind, key) => {
    const r = (prefs[kind] || {})[key];
    return r ? (r.up - r.down) / (r.up + r.down + 3) : 0;
  };
  function tasteSummary() {
    const rows = (kind, label) => Object.entries(prefs[kind] || {}).map(([k, r]) => ({ k, label: label(k), n: r.up + r.down, s: score(kind, k) })).filter((x) => x.n >= 2);
    const all = [...rows('cat', (k) => cat(k).he), ...rows('topic', (k) => TOPIC_HE[k] || k)];
    const likes = all.filter((x) => x.s > 0.15).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.label);
    const dislikes = all.filter((x) => x.s < -0.15).sort((a, b) => a.s - b.s).slice(0, 3).map((x) => x.label);
    return { likes, dislikes };
  }

  // ---------- media carousel ----------
  function carousel(images, alt) {
    const urls = (images || []).filter((u) => /^https?:\/\//i.test(u));
    if (!urls.length) return null;
    const track = h('div', { class: 'track' });
    const count = h('div', { class: 'count' });
    const dots = h('div', { class: 'dots' });
    const box = h('div', { class: 'media' }, track, count, dots);

    function refresh() {
      const slides = track.children.length;
      if (!slides) { box.remove(); return; }
      const w = track.clientWidth || 1;
      const idx = Math.min(slides - 1, Math.max(0, Math.round(Math.abs(track.scrollLeft) / w)));
      count.textContent = (idx + 1) + '/' + slides;
      count.hidden = dots.hidden = slides < 2;
      dots.replaceChildren(...Array.from({ length: slides }, (_, i) => h('i', { class: i === idx ? 'on' : '' })));
      prev.hidden = next.hidden = slides < 2;
    }
    const go = (dir) => track.scrollBy({ left: dir * track.clientWidth, behavior: 'smooth' });
    // RTL: the "next" picture is to the left (negative scroll direction)
    const next = h('button', { class: 'navbtn next', type: 'button', 'aria-label': 'הבאה', onclick: () => go(-1) }, '‹');
    const prev = h('button', { class: 'navbtn prev', type: 'button', 'aria-label': 'הקודמת', onclick: () => go(1) }, '›');
    box.append(next, prev);

    urls.forEach((src) => {
      const img = h('img', { src, alt: alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
      const slide = h('div', { class: 'slide' }, img);
      img.addEventListener('error', () => { slide.remove(); refresh(); });
      track.append(slide);
    });
    track.addEventListener('scroll', () => requestAnimationFrame(refresh), { passive: true });
    requestAnimationFrame(refresh);
    return box;
  }

  // ---------- cards ----------
  function head(item) {
    const c = cat(item.category);
    const names = item.type === 'podcast' ? (item.show || '')
      : item.type === 'video' ? (item.channel || '')
      : (item.sources || []).filter((s) => s.name !== 'DOI').map((s) => s.name).join(' · ');
    return h('div', { class: 'card-head' },
      h('div', { class: 'avatar' }, h('span', {}, c.emoji)),
      h('div', { class: 'who' }, h('b', {}, names), h('small', {}, rel(item.time))),
      item.topic ? h('span', { class: 'tag alt' }, TOPIC_HE[item.topic] || item.topic) : null,
      h('span', { class: 'tag' }, c.he));
  }

  function toast(msg) {
    const t = h('div', { class: 'toast', role: 'status' }, msg);
    document.body.append(t);
    setTimeout(() => t.classList.add('out'), 1800);
    setTimeout(() => t.remove(), 2300);
  }
  async function share(item) {
    const link = ((item.sources || [])[0] || {}).url || (item.type === 'video' ? 'https://www.youtube.com/watch?v=' + item.videoId : location.href);
    const text = item.headline + '\n\n' + ((item.paragraphs || [])[0] || '');
    try {
      if (navigator.share) await navigator.share({ title: item.headline, text, url: link });
      else { await navigator.clipboard.writeText(text + '\n' + link); toast('הועתק, אפשר להדביק'); }
      learn(item, 'share');
    } catch (e) { /* share sheet cancelled */ }
  }
  function doneButton(item, card) {
    return h('span', { class: 'votes' },
      h('button', { class: 'ico-btn', type: 'button', 'aria-label': 'שתף', title: 'שתף', onclick: () => share(item) }, '⤴'),
      h('button', { class: 'ico-btn', type: 'button', 'aria-label': 'שמור לאחר כך', title: 'שמור לאחר כך', onclick: () => markSaved(item, card) }, '⭐'),
      h('button', { class: 'less', type: 'button', 'aria-label': 'פחות מעניין', title: 'פחות מעניין אותי', onclick: () => markLess(item, card) }, '✕'),
      h('button', { class: 'done', type: 'button', onclick: () => markRead(item, card) },
        h('span', { class: 'tick' }, '✓'), 'נקרא'));
  }

  function articleCard(item) {
    const card = h('article', { class: 'card', 'data-id': item.id, 'data-cat': item.category });
    card.append(head(item));
    const m = carousel(item.images, item.headline);
    if (m) card.append(m);
    card.append(h('div', { class: 'body' }, h('h2', {}, item.headline), (item.paragraphs || []).map((p) => h('p', {}, p)),
      item.since ? h('div', { class: 'note since' }, h('b', {}, '🔁 מאז העדכון הקודם: '), item.since) : null,
      item.gap ? h('div', { class: 'note gap' }, h('b', {}, '🔀 סיקור שונה: '), item.gap) : null));
    card.append(h('div', { class: 'actions' },
      (item.sources || []).map((s) => h('a', { class: 'src', href: safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, s.name, ' ↗')),
      doneButton(item, card)));
    return card;
  }

  function podcastCard(item) {
    const card = h('article', { class: 'card', 'data-id': item.id, 'data-cat': item.category });
    card.append(head(item));
    const cover = (item.images || [])[0];
    card.append(h('div', { class: 'pod' },
      cover ? h('img', { src: cover, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => e.target.remove() }) : null,
      h('div', { class: 't' },
        h('h2', {}, item.headline),
        h('div', { class: 'meta' }, [item.duration, item.show].filter(Boolean).join(' · ')),
        h('p', {}, (item.paragraphs || [])[0] || ''))));
    card.append(h('div', { class: 'actions' },
      h('a', { class: 'play', href: safeUrl(item.audio || (item.sources && item.sources[0] && item.sources[0].url)), target: '_blank', rel: 'noopener noreferrer' }, '▶ האזנה'),
      doneButton(item, card)));
    return card;
  }

  function studyCard(item) {
    const card = h('article', { class: 'card study', 'data-id': item.id, 'data-cat': item.category });
    card.append(head(item));
    card.append(h('div', { class: 'body' }, h('h2', {}, item.headline),
      item.meta ? h('div', { class: 'meta-line' }, item.meta) : null,
      (item.paragraphs || []).map((p) => h('p', {}, p))));
    card.append(h('div', { class: 'actions' },
      (item.sources || []).map((s) => h('a', { class: 'src', href: safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, s.name === 'DOI' ? 'DOI' : 'PubMed', ' ↗')),
      doneButton(item, card)));
    return card;
  }

  function videoCard(item) {
    const card = h('article', { class: 'card video', 'data-id': item.id, 'data-cat': item.category });
    card.append(head(item));
    const thumb = (item.images || [])[0];
    const stage = h('div', { class: 'stage' },
      thumb ? h('img', { src: thumb, alt: item.headline, loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
      h('button', { class: 'playbtn', type: 'button', 'aria-label': 'נגן', onclick: () => {
        stage.replaceChildren(h('iframe', { src: 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(item.videoId) + '?autoplay=1&playsinline=1&rel=0',
          allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin', title: item.headline }));
      } }, '▶'));
    card.append(stage);
    card.append(h('div', { class: 'body' }, h('h2', {}, item.headline), (item.paragraphs || []).map((p) => h('p', {}, p))));
    card.append(h('div', { class: 'actions' },
      (item.sources || []).map((s) => h('a', { class: 'src', href: safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, 'YouTube ↗')),
      doneButton(item, card)));
    return card;
  }

  const buildCard = (item) => (item.type === 'podcast' ? podcastCard(item) : item.type === 'video' ? videoCard(item)
    : item.type === 'study' ? studyCard(item) : articleCard(item));

  // ---------- read state ----------
  const dropCard = (card) => {
    card.classList.add('leaving');
    setTimeout(() => { card.remove(); renderChips(); renderEnd(); renderReadCount(); }, 330);
  };
  function markRead(item, card) {
    readMap[item.id] = { at: Date.now(), item };
    store.set('read', readMap);
    learn(item, 'up');
    dropCard(card);
  }
  function markLess(item, card) {
    lessMap[item.id] = { at: Date.now(), item };
    store.set('less', lessMap);
    learn(item, 'down');
    dropCard(card);
  }
  function markSaved(item, card) {
    savedMap[item.id] = { at: Date.now(), item };
    store.set('saved', savedMap);
    learn(item, 'save');
    toast('נשמר בלשונית ⭐ שמורים');
    dropCard(card);
  }
  function saveState() { store.set('read', readMap); store.set('less', lessMap); store.set('saved', savedMap); }
  function unread(id) {                       // put an item back into the feed
    const e = readMap[id] || lessMap[id] || savedMap[id];
    if (e) unlearn(e.item, !lessMap[id]);
    delete readMap[id]; delete lessMap[id]; delete savedMap[id];
    saveState();
    renderAll();
  }
  function forget(id) {
    delete readMap[id]; delete lessMap[id]; delete savedMap[id];
    saveState();
    renderReadView(); renderLessView(); renderSavedView(); renderReadCount();
  }
  function savedToRead(id) {
    const e = savedMap[id];
    if (!e) return;
    delete savedMap[id];
    readMap[id] = { at: Date.now(), item: e.item };
    saveState();
    renderSavedView(); renderReadView(); renderReadCount();
  }

  // ---------- rendering ----------
  function renderChips() {
    const wrap = $('#chips');
    const counts = {};
    unreadItems().forEach((i) => { counts[i.category] = (counts[i.category] || 0) + 1; });
    const total = unreadItems().length;
    const order = Object.keys(feed.categories || {});
    const chip = (id, emoji, label, n) => h('button', {
      class: 'chip' + (filter === id ? ' on' : '') + (n ? '' : ' empty'), type: 'button',
      onclick: () => { filter = id; applyFilter(); renderChips(); window.scrollTo({ top: 0, behavior: 'smooth' }); },
    }, h('div', { class: 'ring' }, h('span', {}, emoji), n ? h('div', { class: 'n' }, n) : null), h('span', { class: 'lbl' }, label));
    const hz = h('button', { class: 'chip', type: 'button', onclick: () => setTab('hazinor') },
      h('div', { class: 'ring' }, h('span', {}, '📡')), h('span', { class: 'lbl' }, 'הצינור'));
    wrap.replaceChildren(chip('all', '✨', 'הכל', total), ...order.filter((c) => (feed.items || []).some((i) => i.category === c))
      .map((c) => chip(c, cat(c).emoji, cat(c).he, counts[c] || 0)), hz);
  }

  function applyFilter() {
    document.querySelectorAll('#feed .brief').forEach((b) => { b.hidden = filter !== 'all'; });
    document.querySelectorAll('#feed .card').forEach((c) => { c.hidden = filter !== 'all' && c.dataset.cat !== filter; });
    renderEnd();
  }

  function renderEnd() {
    const wrap = $('#feed');
    wrap.querySelector('.end')?.remove();
    const visible = [...wrap.querySelectorAll('.card')].filter((c) => !c.hidden && !c.classList.contains('leaving'));
    if (visible.length) {
      if (!locked) wrap.append(h('div', { class: 'end' }, h('div', { class: 'big' }, '🏁'), h('b', {}, 'זה כל מה שיש בעדכון הזה'),
        feed.edition.next ? 'העדכון הבא ב־' + feed.edition.next : ''));
      return;
    }
    const allDone = unreadItems().length === 0;
    wrap.append(h('div', { class: 'end' }, h('div', { class: 'big' }, allDone ? '🎉' : '🌿'),
      h('b', {}, allDone ? 'קראת הכל!' : 'אין עוד כתבות בנושא הזה'),
      allDone && feed.edition.next ? 'העדכון הבא ב־' + feed.edition.next : ''));
  }

  // ---------- a link you liked elsewhere: teaches the system your taste ----------
  function hashId(str) {
    let x = 5381;
    for (let i = 0; i < str.length; i++) x = ((x << 5) + x + str.charCodeAt(i)) | 0;
    return 'u' + (x >>> 0).toString(16);
  }
  function addLink(raw, note) {
    let u;
    try { u = new URL((raw || '').trim()); } catch (e) { toast('הקישור לא תקין'); return false; }
    if (!/^https?:$/.test(u.protocol)) { toast('הקישור לא תקין'); return false; }
    const host = u.hostname.replace(/^www\./, '');
    const id = hashId(u.origin + u.pathname + u.search);
    let path = u.pathname;
    try { path = decodeURIComponent(u.pathname); } catch (e) { /* keep raw */ }
    path = path.replace(/[-_/]+/g, ' ').trim();
    const item = { id, type: 'link', category: 'link', headline: host + (path ? ' · ' + path.slice(0, 70) : ''),
      paragraphs: note ? [note] : [], images: [], sources: [{ name: host, url: u.href }], time: new Date().toISOString() };
    savedMap[id] = { at: Date.now(), item };
    store.set('saved', savedMap);
    learn(item, 'link', { url: u.href, note: note || '' });
    renderSavedView(); renderReadCount();
    toast('נוסף. אלמד מזה מה להציע לך בהמשך');
    return true;
  }
  function openAddPanel(prefill) {
    const panel = $('#addlink');
    panel.hidden = false;
    if (prefill) $('#al-url').value = prefill;
    $('#al-url').focus();
  }
  function wireAddPanel() {
    $('#addbtn').addEventListener('click', () => { $('#addlink').hidden ? openAddPanel() : ($('#addlink').hidden = true); });
    $('#al-cancel').addEventListener('click', () => { $('#addlink').hidden = true; });
    $('#al-ok').addEventListener('click', () => {
      if (addLink($('#al-url').value, $('#al-note').value.trim())) { $('#al-url').value = ''; $('#al-note').value = ''; $('#addlink').hidden = true; }
    });
    const pre = params.get('add');           // e.g. from a bookmark or an iOS shortcut: ?add=<link>
    if (pre) openAddPanel(pre);
  }

  // ---------- הצינור: the public Facebook page, shown with Facebook's own page plugin ----------
  function renderHazinor() {
    const wrap = $('#hazinor-view');
    if (wrap.dataset.ready) return;
    wrap.dataset.ready = '1';
    const w = Math.max(250, Math.min(500, document.documentElement.clientWidth - 24));
    const src = 'https://www.facebook.com/plugins/page.php?href=' + encodeURIComponent('https://www.facebook.com/hazinor/') +
      '&tabs=timeline&width=' + w + '&height=1400&small_header=true&hide_cover=true&show_facepile=false';
    wrap.append(
      h('div', { class: 'taste' }, h('b', {}, '📡 הצינור'), 'הפוסטים האחרונים מהעמוד הציבורי בפייסבוק. התוכן נטען ישירות מפייסבוק (עם המעקב שלה), ורק כשהלשונית הזו פתוחה. ',
        h('a', { href: 'https://www.facebook.com/hazinor/', target: '_blank', rel: 'noopener noreferrer' }, 'פתח בפייסבוק ↗')),
      h('div', { class: 'fbwrap' }, h('iframe', { src, width: w, height: 1400, title: 'הצינור', loading: 'lazy', referrerpolicy: 'strict-origin-when-cross-origin',
        allow: 'encrypted-media', scrolling: 'no', style: 'border:0;overflow:hidden;max-width:100%' })));
  }

  // ---------- morning brief ----------
  function jumpTo(id) {
    const c = document.querySelector('#feed .card[data-id="' + id + '"]');
    if (!c) { toast('כבר טיפלת בכתבה הזו'); return; }
    if (c.hidden) { filter = 'all'; applyFilter(); renderChips(); }
    c.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function speak(b) {
    if (!('speechSynthesis' in window)) { toast('ההקראה לא נתמכת בדפדפן הזה'); return; }
    if (speechSynthesis.speaking) { speechSynthesis.cancel(); return; }
    const u = new SpeechSynthesisUtterance([b.title].concat(b.items.map((i) => i.text)).join('. '));
    u.lang = 'he-IL'; u.rate = 0.95;
    speechSynthesis.speak(u);
  }
  function briefCard(b) {
    return h('section', { class: 'brief' },
      h('div', { class: 'brief-head' },
        h('div', {}, h('b', {}, '☀️ ' + (b.title || 'תקציר')), h('small', {}, 'כדקה אחת · הקש על שורה כדי לקפוץ לכתבה')),
        h('button', { class: 'ghost', type: 'button', onclick: () => speak(b) }, '🔊 הקרא')),
      h('ol', { class: 'brief-list' }, b.items.map((it) =>
        h('li', {}, it.id ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); jumpTo(it.id); } }, it.text) : it.text))));
  }

  function renderFeed() {
    const wrap = $('#feed');
    wrap.replaceChildren();
    const ageH = (Date.now() - new Date(feed.edition.generated).getTime()) / 36e5;
    if (ageH > 10) wrap.append(h('div', { class: 'notice' }, '⚠️ העדכון האחרון היה ' + rel(feed.edition.generated) + '. ייתכן שהעדכון הבא התעכב.'));
    if (feed.brief && (feed.brief.items || []).length) wrap.append(briefCard(feed.brief));
    unreadItems().forEach((it) => wrap.append(buildCard(it)));
    applyFilter();
  }

  function renderReadCount() {
    const n = Object.keys(readMap).length;
    $('#read-count').textContent = n ? n : '';
    const m = Object.keys(lessMap).length;
    $('#less-count').textContent = m ? m : '';
    const sv = Object.keys(savedMap).length;
    $('#saved-count').textContent = sv ? sv : '';
  }

  function renderReadView() { renderList($('#read-view'), readMap, 'נקרא',
    h('div', { class: 'end' }, h('div', { class: 'big' }, '📭'), h('b', {}, 'עדיין לא סימנת כלום כנקרא'), 'כתבות שתסמן ב־✓ יישמרו כאן ל־' + KEEP_READ_DAYS + ' ימים.')); }

  function renderLessView() {
    const wrap = $('#less-view');
    const { likes, dislikes } = tasteSummary();
    renderList(wrap, lessMap, 'סומן כפחות מעניין',
      h('div', { class: 'end' }, h('div', { class: 'big' }, '🌿'), h('b', {}, 'עדיין לא סימנת כלום כפחות מעניין'),
        'כתבות שתסמן ב־✕ יעברו לכאן, ואני אלמד מהן להציע לך פחות מהסוג הזה בעדכונים הבאים.'));
    wrap.prepend(h('div', { class: 'taste' },
      h('b', {}, 'מה למדתי עליך'),
      likes.length || dislikes.length
        ? [likes.length ? h('div', {}, '👍 מעניין אותך יותר: ' + likes.join(', ')) : null,
           dislikes.length ? h('div', {}, '👎 פחות מעניין אותך: ' + dislikes.join(', ')) : null]
        : h('div', {}, 'עוד אין מספיק סימונים. ✓, ⭐ ושיתוף נחשבים עניין, ✕ נחשב פחות עניין. מכאן אבחר מה להציע לך בעדכונים הבאים.')));
  }

  function renderSavedView() {
    renderList($('#saved-view'), savedMap, 'נשמר',
      h('div', { class: 'end' }, h('div', { class: 'big' }, '⭐'), h('b', {}, 'אין עדיין כלום שמור'), 'לחץ על ⭐ בכרטיס כדי לשמור אותו לקריאה בשקט, עד ' + KEEP_SAVED_DAYS + ' ימים.'),
      (item) => [h('button', { class: 'ghost', type: 'button', onclick: () => savedToRead(item.id) }, '✓ קראתי')]);
  }

  function renderList(wrap, map, whenLabel, emptyEl, extra) {
    const entries = Object.values(map).sort((a, b) => b.at - a.at);
    wrap.replaceChildren();
    if (!entries.length) {
      wrap.append(emptyEl);
      return;
    }
    entries.forEach(({ at, item }) => {
      const c = cat(item.category);
      const thumb = (item.images || [])[0];
      wrap.append(h('details', { class: 'read-item' },
        h('summary', {},
          thumb ? h('img', { src: thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith(h('div', { class: 'ph' }, c.emoji)) }) : h('div', { class: 'ph' }, c.emoji),
          h('div', {}, h('div', { class: 'ttl' }, item.headline), h('div', { class: 'sub' }, c.he + ' · ' + whenLabel + ' ' + rel(new Date(at).toISOString())))),
        h('div', { class: 'more' },
          (item.paragraphs || []).map((p) => h('p', {}, p)),
          h('div', { class: 'row' },
            extra ? extra(item) : null,
            (item.sources || []).map((s) => h('a', { class: 'ghost', href: safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, s.name + ' ↗')),
            h('button', { class: 'ghost', type: 'button', onclick: () => unread(item.id) }, '↩ החזר לפיד'),
            h('button', { class: 'ghost', type: 'button', onclick: () => forget(item.id) }, '🗑 הסר')))));
    });
  }

  function renderAll() { renderFeed(); renderChips(); renderReadView(); renderLessView(); renderSavedView(); renderReadCount(); renderEdition(); }

  function renderEdition() {
    const e = feed.edition;
    $('#edition').replaceChildren(h('b', {}, e.label), e.next ? ' · הבא ' + e.next : '');
  }

  // ---------- tabs ----------
  function setTab(t) {
    tab = t;
    $('#feed').hidden = t !== 'feed';
    $('#read-view').hidden = t !== 'read';
    $('#less-view').hidden = t !== 'less';
    $('#saved-view').hidden = t !== 'saved';
    $('#hazinor-view').hidden = t !== 'hazinor';
    $('#chips').hidden = t !== 'feed';
    document.body.classList.toggle('show-read', t !== 'feed');
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    if (t === 'read') renderReadView();
    if (t === 'less') renderLessView();
    if (t === 'saved') renderSavedView();
    if (t === 'hazinor') renderHazinor();
    window.scrollTo({ top: 0 });
  }
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  // ---------- 15-minute lock ----------
  function updateBar() {
    $('#timebar').hidden = !LOCK_MIN;
    if (LOCK_MIN) $('#timebar-fill').style.width = Math.min(100, (spent / (LOCK_MIN * 60)) * 100) + '%';
  }
  function lock() {
    if (locked) return;
    locked = true;
    document.body.classList.add('locked');
    const left = unreadItems().length;
    $('#lock-msg').textContent = (left ? 'נשארו ' + left + ' כתבות שלא סימנת כנקראו. ' : '') +
      (feed.edition.next ? 'העדכון הבא יגיע ב־' + feed.edition.next + '.' : 'נתראה בעדכון הבא.');
    $('#lock').hidden = false;
    $('#feed').querySelector('.end')?.remove();
  }
  function startTimer() {
    spent = store.get('spent:' + feed.edition.id, 0);
    updateBar();
    if (LOCK_MIN && spent >= LOCK_MIN * 60) lock();
    let ticks = 0;
    setInterval(() => {
      if (!LOCK_MIN || locked || document.hidden || tab !== 'feed') return;
      spent += 1; ticks += 1;
      if (ticks % 5 === 0) store.set('spent:' + feed.edition.id, spent);
      updateBar();
      if (spent >= LOCK_MIN * 60) { store.set('spent:' + feed.edition.id, spent); lock(); }
    }, 1000);
    document.addEventListener('visibilitychange', () => store.set('spent:' + feed.edition.id, spent));
  }

  // ---------- boot ----------
  async function boot() {
    try {
      const r = await fetch('data/feed.json?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error(r.status);
      feed = await r.json();
    } catch (e) {
      $('#feed').append(h('div', { class: 'end' }, h('div', { class: 'big' }, '📡'), h('b', {}, 'לא הצלחתי לטעון את העדכון'), 'בדוק חיבור ונסה שוב.'));
      return;
    }
    renderAll();
    wireAddPanel();
    startTimer();
    flushOutbox();
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  boot();
})();
