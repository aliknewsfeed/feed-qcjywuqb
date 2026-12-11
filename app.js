/* הפיד שלי - client app. No dependencies. Reads data/feed.json, keeps "read" state on this device. */
(() => {
  'use strict';

  // ---------- settings ----------
  const params = new URLSearchParams(location.search);
  const LOCK_MIN = params.has('nolock') ? 0 : (parseFloat(params.get('lock')) || 15); // minutes of scrolling per update
  const KEEP_READ_DAYS = 14;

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
  let readMap = store.get('read', {});      // id -> {at, item}
  let tab = 'feed';
  let filter = 'all';
  let spent = 0;                              // seconds spent scrolling this edition
  let locked = false;

  // prune old read items
  const cutoff = Date.now() - KEEP_READ_DAYS * 864e5;
  for (const id of Object.keys(readMap)) if (readMap[id].at < cutoff) delete readMap[id];

  const cat = (id) => (feed.categories && feed.categories[id]) || { he: id, emoji: '•' };
  const unreadItems = () => feed.items.filter((i) => !readMap[i.id]);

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
    const names = item.type === 'podcast' ? (item.show || '') : (item.sources || []).map((s) => s.name).join(' · ');
    return h('div', { class: 'card-head' },
      h('div', { class: 'avatar' }, h('span', {}, c.emoji)),
      h('div', { class: 'who' }, h('b', {}, names), h('small', {}, rel(item.time))),
      h('span', { class: 'tag' }, c.he));
  }

  function doneButton(item, card) {
    return h('button', { class: 'done', type: 'button', onclick: () => markRead(item, card) },
      h('span', { class: 'tick' }, '✓'), 'נקרא');
  }

  function articleCard(item) {
    const card = h('article', { class: 'card', 'data-id': item.id, 'data-cat': item.category });
    card.append(head(item));
    const m = carousel(item.images, item.headline);
    if (m) card.append(m);
    card.append(h('div', { class: 'body' }, h('h2', {}, item.headline), (item.paragraphs || []).map((p) => h('p', {}, p))));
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

  const buildCard = (item) => (item.type === 'podcast' ? podcastCard(item) : articleCard(item));

  // ---------- read state ----------
  function markRead(item, card) {
    readMap[item.id] = { at: Date.now(), item };
    store.set('read', readMap);
    card.classList.add('leaving');
    setTimeout(() => { card.remove(); renderChips(); renderEnd(); renderReadCount(); }, 330);
  }
  function unread(id) {
    delete readMap[id];
    store.set('read', readMap);
    renderAll();
  }
  function forget(id) {
    delete readMap[id];
    store.set('read', readMap);
    renderReadView(); renderReadCount();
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
    wrap.replaceChildren(chip('all', '✨', 'הכל', total), ...order.filter((c) => (feed.items || []).some((i) => i.category === c))
      .map((c) => chip(c, cat(c).emoji, cat(c).he, counts[c] || 0)));
  }

  function applyFilter() {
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

  function renderFeed() {
    const wrap = $('#feed');
    wrap.replaceChildren();
    const ageH = (Date.now() - new Date(feed.edition.generated).getTime()) / 36e5;
    if (ageH > 10) wrap.append(h('div', { class: 'notice' }, '⚠️ העדכון האחרון היה ' + rel(feed.edition.generated) + '. ייתכן שהעדכון הבא התעכב.'));
    unreadItems().forEach((i) => wrap.append(buildCard(i)));
    applyFilter();
  }

  function renderReadCount() {
    const n = Object.keys(readMap).length;
    $('#read-count').textContent = n ? n : '';
  }

  function renderReadView() {
    const wrap = $('#read-view');
    const entries = Object.values(readMap).sort((a, b) => b.at - a.at);
    wrap.replaceChildren();
    if (!entries.length) {
      wrap.append(h('div', { class: 'end' }, h('div', { class: 'big' }, '📭'), h('b', {}, 'עדיין לא סימנת כלום כנקרא'), 'כתבות שתסמן ב־✓ יישמרו כאן ל־' + KEEP_READ_DAYS + ' ימים.'));
      return;
    }
    entries.forEach(({ at, item }) => {
      const c = cat(item.category);
      const thumb = (item.images || [])[0];
      wrap.append(h('details', { class: 'read-item' },
        h('summary', {},
          thumb ? h('img', { src: thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith(h('div', { class: 'ph' }, c.emoji)) }) : h('div', { class: 'ph' }, c.emoji),
          h('div', {}, h('div', { class: 'ttl' }, item.headline), h('div', { class: 'sub' }, c.he + ' · נקרא ' + rel(new Date(at).toISOString())))),
        h('div', { class: 'more' },
          (item.paragraphs || []).map((p) => h('p', {}, p)),
          h('div', { class: 'row' },
            (item.sources || []).map((s) => h('a', { class: 'ghost', href: safeUrl(s.url), target: '_blank', rel: 'noopener noreferrer' }, s.name + ' ↗')),
            h('button', { class: 'ghost', type: 'button', onclick: () => unread(item.id) }, '↩ החזר לפיד'),
            h('button', { class: 'ghost', type: 'button', onclick: () => forget(item.id) }, '🗑 הסר')))));
    });
  }

  function renderAll() { renderFeed(); renderChips(); renderReadView(); renderReadCount(); renderEdition(); }

  function renderEdition() {
    const e = feed.edition;
    $('#edition').replaceChildren(h('b', {}, e.label), e.next ? ' · הבא ' + e.next : '');
  }

  // ---------- tabs ----------
  function setTab(t) {
    tab = t;
    $('#feed').hidden = t !== 'feed';
    $('#read-view').hidden = t !== 'read';
    $('#chips').hidden = t !== 'read' ? false : true;
    document.body.classList.toggle('show-read', t === 'read');
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    if (t === 'read') renderReadView();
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
    startTimer();
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  boot();
})();
