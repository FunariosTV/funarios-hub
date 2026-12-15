/* =====================================================================
   FUNarios Hub — Team Chat (Slack-style)
   ---------------------------------------------------------------------
   Channels (#general, #production…), private channels, direct messages,
   threads, @mentions, emoji reactions, edit/delete, unread badges,
   who's online, "is typing…", and message search.

   Everything goes straight to Supabase (tables chat_*; run chat.sql once).
   The database's own rules decide who sees what, and new messages arrive
   instantly through Supabase Realtime. Staff only: actor accounts and the
   old Google-Sheet mode never see Chat.

   Loaded by index.html with <script src="chat.js" defer>. It plugs into
   the hub by wrapping buildNav() and signOutLocal(); nothing else in
   index.html needs to change.
   ===================================================================== */
(function () {
  'use strict';

  ICONS.chat = '<path d="M21 12a8 8 0 0 1-8 8H4l2.5-3A8 8 0 1 1 21 12z"/><path d="M8.5 10h7M8.5 14h4"/>';
  ICONS.hash = '<path d="M5 9h14M4 15h14M10 3L8 21M16 3l-2 18"/>';
  ICONS.lock = '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>';
  ICONS.send = '<path d="M4 12l16-8-6 16-2.5-6.5z"/><path d="M11.5 13.5L20 4"/>';
  ICONS.smile = '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/>';
  ICONS.reply = '<path d="M21 12a8 8 0 0 1-8 8H4l2.5-3A8 8 0 1 1 21 12z"/>';
  ICONS.edit = '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>';
  ICONS.trash = '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>';
  ICONS.x = '<path d="M6 6l12 12M18 6L6 18"/>';
  ICONS.bell = '<path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>';

  const QUICK = ['👍', '❤️', '😂', '🎉', '👀', '✅', '🔥', '🙏'];
  const PAGE = 50;
  const COLORS = ['#d6a943', '#e5322d', '#2f7de1', '#2bb673', '#9b6dff', '#f2a93b', '#e0569b', '#20b2aa'];

  const CH = {
    on: false, failed: '', me: null, people: new Map(), byName: new Map(),
    list: [], cur: null, thread: null, msgs: new Map(), replies: new Map(), reacts: new Map(),
    drafts: {}, online: new Set(), typing: new Map(), rt: null, pres: null,
    lastTyping: 0, searchQ: '', searchHits: null, editing: null, mobileList: true
  };
  window.HubChat = CH;   // handy for debugging in the browser console
  window.hubChat = CH;   // lets the 🔔 Notifications panel show the Messages option

  const db = () => LIVE.client;
  const staffOk = () => LIVE.on && S.boot && !(typeof isActor === 'function' && isActor());
  function dberr(error) {
    if (!error) return;
    const m = String(error.message || error);
    if (/JWT|token/i.test(m)) throw new Error('SESSION_EXPIRED');
    throw new Error(m.replace(/^.*?:\s*(?=There is|Give the|Only staff|That )/, ''));
  }

  // ------------------------------------------------------------------
  //  Start / stop
  // ------------------------------------------------------------------
  async function chatStart() {
    if (CH.on || CH.starting || !staffOk()) return;
    CH.starting = true;
    try {
      const { data: s } = await db().auth.getSession();
      CH.me = s && s.session ? s.session.user.id : null;
      if (!CH.me) return;
      const j = await db().rpc('chat_join_defaults');
      if (j.error) { CH.failed = j.error.message; return; }      // chat.sql not run yet
      await Promise.all([loadPeople(), loadList()]);
      CH.on = true;
      subscribe();
      addNav();
      updateBadges();
      if (S.route && S.route.name === 'chat') renderRoute({ soft: true });
    } catch (e) { CH.failed = e.message; }
    finally { CH.starting = false; }
  }

  function chatStop() {
    try { if (CH.rt) db().removeChannel(CH.rt); } catch (e) {}
    try { if (CH.pres) db().removeChannel(CH.pres); } catch (e) {}
    Object.assign(CH, { on: false, failed: '', me: null, list: [], cur: null, thread: null, rt: null, pres: null, searchHits: null, searchQ: '', editing: null });
    CH.msgs.clear(); CH.replies.clear(); CH.reacts.clear(); CH.online.clear(); CH.typing.clear(); CH.people.clear(); CH.byName.clear();
    CH.drafts = {};
    document.title = document.title.replace(/^\(\d+\+?\)\s*/, '');
  }

  async function loadPeople() {
    const { data, error } = await db().rpc('chat_people');
    dberr(error);
    CH.people.clear(); CH.byName.clear();
    (data || []).forEach(p => { CH.people.set(p.id, p); CH.byName.set(String(p.username).toLowerCase(), p); });
  }

  async function loadList() {
    const { data, error } = await db().rpc('chat_overview');
    dberr(error);
    CH.list = data || [];
  }
  const refreshList = debounce(async () => {
    try { await loadList(); updateBadges(); if (onChat()) paintSide(); } catch (e) {}
  }, 300);

  // ------------------------------------------------------------------
  //  Realtime: messages, reactions, channels, presence, typing
  // ------------------------------------------------------------------
  function subscribe() {
    CH.rt = db().channel('hub-chat')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_messages' }, onMsg)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_reactions' }, onReact)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_channels' }, () => refreshList())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_members', filter: 'user_id=eq.' + CH.me }, () => refreshList())
      .subscribe();
    CH.pres = db().channel('hub-chat-presence', { config: { presence: { key: CH.me } } })
      .on('presence', { event: 'sync' }, () => {
        CH.online = new Set(Object.keys(CH.pres.presenceState()));
        if (onChat()) { paintSide(); paintHead(); }
      })
      .on('broadcast', { event: 'typing' }, ({ payload }) => {
        if (!payload || payload.uid === CH.me) return;
        const m = CH.typing.get(payload.ch) || new Map();
        clearTimeout(m.get(payload.uid));
        m.set(payload.uid, setTimeout(() => { m.delete(payload.uid); paintTyping(); }, 4000));
        CH.typing.set(payload.ch, m);
        paintTyping();
      })
      .subscribe(st => { if (st === 'SUBSCRIBED') CH.pres.track({ at: Date.now() }); });
  }

  function onMsg(p) {
    const row = p.new;
    if (!row || !row.id) return;
    const ch = chan(row.channel_id);
    if (!ch) { refreshList(); return; }    // a brand-new DM or a channel we were just added to
    if (p.eventType === 'INSERT') {
      if (row.parent_id) {
        const r = CH.replies.get(row.parent_id);
        if (r && !r.some(x => x.id === row.id)) r.push(row);
        CH.seen = CH.seen || new Set();
        const parent = !CH.seen.has(row.id) && ((CH.msgs.get(row.channel_id) || {}).list || []).find(x => x.id === row.parent_id);
        if (parent) { parent.reply_count = (parent.reply_count || 0) + 1; parent.last_reply_at = row.created_at; }   // the database's own count follows a moment later
        CH.seen.add(row.id);
      } else {
        const box = CH.msgs.get(row.channel_id);
        if (box && !box.list.some(x => x.id === row.id)) box.list.push(row);
        if (row.created_at > ch.last_message_at) ch.last_message_at = row.created_at;
      }
      const mine = row.user_id === CH.me;
      const looking = onChat() && CH.cur === row.channel_id && document.visibilityState === 'visible' && (!row.parent_id || CH.thread === row.parent_id);
      if (!mine && ch.is_member && !looking) {
        if (!row.parent_id) ch.unread++;
        if ((row.mentions || []).includes(CH.me)) { ch.mentions++; ch.last_unread_mention = row.id; }
        if ((ch.kind === 'dm' || (row.mentions || []).includes(CH.me)) && !ch.muted) ping(ch, row);
      }
      if (looking && !mine) markRead(ch.id);
      updateBadges();
    } else if (p.eventType === 'UPDATE') {
      const list = row.parent_id ? CH.replies.get(row.parent_id) : (CH.msgs.get(row.channel_id) || {}).list;
      if (list) { const i = list.findIndex(x => x.id === row.id); if (i >= 0) list[i] = row; }
    }
    if (onChat() && CH.cur === row.channel_id) { paintMsgs(); if (CH.thread) paintThread(); }
    if (onChat()) paintSide();
  }

  function onReact(p) {
    const row = p.eventType === 'DELETE' ? p.old : p.new;
    if (!row || !row.message_id) return;
    const list = CH.reacts.get(row.message_id);
    if (!list) return;     // we haven't loaded that message
    const same = x => x.user_id === row.user_id && x.emoji === row.emoji;
    if (p.eventType === 'DELETE') CH.reacts.set(row.message_id, list.filter(x => !same(x)));
    else if (!list.some(same)) list.push(row);
    if (onChat()) { paintMsgs(); if (CH.thread) paintThread(); }
  }

  function ping(ch, row) {
    if (onChat() && CH.cur === ch.id) return;
    const who = name(row.user_id);
    toast('💬 ' + who + (ch.kind === 'dm' ? '' : ' in #' + ch.name) + ': ' + String(row.body).slice(0, 80));
  }

  function sendTyping() {
    if (!CH.pres || !CH.cur || Date.now() - CH.lastTyping < 2500) return;
    CH.lastTyping = Date.now();
    CH.pres.send({ type: 'broadcast', event: 'typing', payload: { ch: CH.cur, uid: CH.me } });
  }

  // ------------------------------------------------------------------
  //  Data helpers
  // ------------------------------------------------------------------
  const chan = id => CH.list.find(c => c.id === id);
  const person = id => CH.people.get(id);
  function name(id) { const p = person(id); return p ? (p.full_name || p.username) : 'Former teammate'; }
  function chanTitle(c) {
    if (!c) return '';
    if (c.kind === 'dm') return c.dm_with === CH.me ? name(CH.me) + ' (you)' : name(c.dm_with);
    return c.name;
  }
  function color(id) { let h = 0; String(id || '').split('').forEach(ch => { h = (h * 31 + ch.charCodeAt(0)) >>> 0; }); return COLORS[h % COLORS.length]; }
  function av(id, size = 36) {
    return `<span class="ch-av" style="width:${size}px;height:${size}px;background:${color(id)}">${esc(initials(name(id)))}${CH.online.has(id) ? '<i class="ch-on"></i>' : ''}</span>`;
  }
  const onChat = () => S.route && S.route.name === 'chat';

  async function loadMsgs(chId, older) {
    let box = CH.msgs.get(chId);
    if (box && !older) return box;
    if (!box) { box = { list: [], more: true }; CH.msgs.set(chId, box); }
    let q = db().from('chat_messages').select('*').eq('channel_id', chId).is('parent_id', null).order('created_at', { ascending: false }).limit(PAGE);
    if (older && box.list.length) q = q.lt('created_at', box.list[0].created_at);
    const { data, error } = await q;
    dberr(error);
    const got = (data || []).reverse();
    box.list = got.concat(box.list.filter(x => !got.some(g => g.id === x.id)));
    box.more = got.length === PAGE;
    await loadReacts(got.map(m => m.id));
    return box;
  }

  async function loadReplies(parentId) {
    const { data, error } = await db().from('chat_messages').select('*').eq('parent_id', parentId).order('created_at', { ascending: true }).limit(500);
    dberr(error);
    CH.replies.set(parentId, data || []);
    await loadReacts((data || []).map(m => m.id));
  }

  async function loadReacts(ids) {
    if (!ids.length) return;
    ids.forEach(id => { if (!CH.reacts.has(id)) CH.reacts.set(id, []); });
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await db().from('chat_reactions').select('message_id,user_id,emoji').in('message_id', ids.slice(i, i + 100));
      dberr(error);
      const by = {};
      (data || []).forEach(r => { (by[r.message_id] = by[r.message_id] || []).push(r); });
      ids.slice(i, i + 100).forEach(id => CH.reacts.set(id, by[id] || []));
    }
  }

  const markRead = debounce(async chId => {
    const c = chan(chId);
    if (c) { c.unread = 0; c.mentions = 0; c.last_read_at = new Date().toISOString(); }
    updateBadges();
    if (onChat()) paintSide();
    try { await db().rpc('chat_mark_read', { p_channel: chId }); } catch (e) {}
  }, 400);

  function mentionIds(text) {
    const out = new Set();
    String(text).replace(/(^|[^\w])@([a-z0-9._-]+)/gi, (m, pre, u) => { const p = CH.byName.get(u.toLowerCase().replace(/[.]+$/, '')); if (p) out.add(p.id); return m; });
    return Array.from(out);
  }

  async function send(chId, text, parentId) {
    text = String(text || '').trim();
    if (!text) return;
    if (text.length > 8000) throw new Error('That message is too long (8,000 characters max).');
    const { data, error } = await db().from('chat_messages')
      .insert({ channel_id: chId, body: text, parent_id: parentId || null, mentions: mentionIds(text) })
      .select().single();
    dberr(error);
    onMsg({ eventType: 'INSERT', new: data });
    // Phone/desktop alerts for DMs, @mentions and thread replies (sent by the Hub backend).
    if (typeof api === 'function') api('chatNotify', { id: data.id }, { quiet: true }).catch(() => {});
    const c = chan(chId);
    if (c && !c.is_member) { c.is_member = true; refreshList(); }
  }

  async function toggleReact(msgId, emoji) {
    const list = CH.reacts.get(msgId) || [];
    const mine = list.find(r => r.user_id === CH.me && r.emoji === emoji);
    if (mine) {
      CH.reacts.set(msgId, list.filter(r => r !== mine));
      const { error } = await db().from('chat_reactions').delete().match({ message_id: msgId, user_id: CH.me, emoji });
      dberr(error);
    } else {
      list.push({ message_id: msgId, user_id: CH.me, emoji }); CH.reacts.set(msgId, list);
      const { error } = await db().from('chat_reactions').insert({ message_id: msgId, emoji });
      if (error && !/duplicate/i.test(error.message)) dberr(error);
    }
    paintMsgs(); if (CH.thread) paintThread();
  }

  // ------------------------------------------------------------------
  //  Text formatting: *bold* _italic_ ~strike~ `code` ```block``` links @mentions
  // ------------------------------------------------------------------
  function fmt(text) {
    const parts = String(text).split(/```/);
    return parts.map((seg, i) => {
      if (i % 2 === 1 && i < parts.length - 1) return `<pre class="ch-pre">${esc(seg.replace(/^\n/, ''))}</pre>`;
      return seg.split(/(`[^`\n]+`)/).map(s => {
        if (/^`[^`\n]+`$/.test(s)) return `<code class="ch-code">${esc(s.slice(1, -1))}</code>`;
        let h = esc(s);
        h = h.replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, m => {
          const trail = (m.match(/[).,!?;:]+$/) || [''])[0];
          const core = trail ? m.slice(0, -trail.length) : m;
          const u = safeUrl(core.replace(/&amp;/g, '&'));
          return u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${core.length > 70 ? core.slice(0, 67) + '…' : core}</a>${trail}` : m;
        });
        h = h.replace(/(^|[^\w])@([a-z0-9._-]+)/gi, (m, pre, u) => {
          const p = CH.byName.get(u.toLowerCase().replace(/[.]+$/, ''));
          return p ? `${pre}<span class="ch-at${p.id === CH.me ? ' me' : ''}">@${esc(p.full_name || p.username)}</span>` : m;
        });
        h = h.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<b>$2</b>')
          .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, '$1<i>$2</i>')
          .replace(/(^|[\s(])~([^~\n]+)~(?=$|[\s).,!?:;])/g, '$1<s>$2</s>');
        return h;
      }).join('');
    }).join('');
  }

  function clock(iso) { return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  function dayKey(iso) { const d = new Date(iso); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function dayLabel(iso) {
    const d = new Date(iso), t = new Date();
    const y = new Date(); y.setDate(t.getDate() - 1);
    if (dayKey(iso) === dayKey(t.toISOString())) return 'Today';
    if (dayKey(iso) === dayKey(y.toISOString())) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
  }
  function ago(iso) {
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (dayKey(iso) === dayKey(new Date().toISOString())) return 'today at ' + clock(iso);
    return dayLabel(iso).replace(/^(\w+day), /, '') + ' at ' + clock(iso);
  }

  // ------------------------------------------------------------------
  //  Nav + badges
  // ------------------------------------------------------------------
  function addNav() {
    if (!CH.on || !staffOk()) return;
    const nav = $('#nav');
    if (nav && !nav.querySelector('[data-route="chat"]')) {
      const first = nav.querySelector('.nav-group');
      const home = first && first.querySelector('[data-route="home"]');
      if (home) {
        home.insertAdjacentHTML('afterend', `<button class="nav-item" data-route="chat" data-href="#/chat">${icon('chat')}<span>Chat</span><span class="count hidden" data-count="chat"></span></button>`);
        nav.querySelector('[data-route="chat"]').onclick = () => go('#/chat');
      }
    }
    const bn = $('#bottomNav');
    if (bn && bn.innerHTML && !bn.querySelector('[data-route="chat"]')) {
      const routes = bn.querySelectorAll('button[data-route]');
      if (routes.length >= 4) routes[routes.length - 1].remove();
      const homeB = bn.querySelector('[data-route="home"]');
      if (homeB) {
        homeB.insertAdjacentHTML('afterend', `<button data-route="chat" data-href="#/chat" class="ch-bn">${icon('chat')}Chat<span class="ch-bn-n hidden"></span></button>`);
        bn.querySelector('[data-route="chat"]').onclick = () => go('#/chat');
      }
    }
    updateBadges();
    if (S.route) highlightNav();
  }

  function updateBadges() {
    // Like Slack: the red number counts DMs and @mentions; busy channels just turn bold.
    let n = 0;
    CH.list.forEach(c => { if (!c.is_member || c.muted) return; n += c.kind === 'dm' ? c.unread : c.mentions; });
    if (typeof setCount === 'function') setCount('chat', n);
    const b = document.querySelector('.ch-bn-n');
    if (b) { b.textContent = n > 99 ? '99+' : n; b.classList.toggle('hidden', !n); }
    const base = document.title.replace(/^\(\d+\+?\)\s*/, '');
    document.title = n ? `(${n > 99 ? '99+' : n}) ${base}` : base;
  }

  // ------------------------------------------------------------------
  //  The Chat page
  // ------------------------------------------------------------------
  VIEWS.chat = async function (arg, main) {
    if (!staffOk()) { main.innerHTML = `<div class="empty"><b>Chat is for staff accounts.</b></div>`; return; }
    if (!CH.on) {
      await chatStart();
      if (!CH.on) {
        main.innerHTML = `<div class="empty"><b>Chat isn't switched on yet.</b>${S.boot.isAdmin ? 'An admin needs to run <code>chat.sql</code> once in the Supabase SQL Editor.' : 'Ask your admin to turn it on.'}${CH.failed ? `<div class="tiny dim" style="margin-top:8px">${esc(CH.failed)}</div>` : ''}</div>`;
        return;
      }
    }
    if (arg && arg !== CH.cur) { CH.thread = null; CH.editing = null; }
    const wide = window.innerWidth > 820;
    if (!arg && wide) {
      const pick = chan(CH.cur) || CH.list.find(c => c.name === 'general' && c.is_member) || CH.list.find(c => c.is_member);
      if (pick) { history.replaceState(null, '', '#/chat/' + pick.id); arg = pick.id; }
    }
    if (arg && !chan(arg)) { await loadList(); if (!chan(arg)) { toast('That conversation isn\'t available.', 'err'); arg = ''; } }
    CH.cur = arg || null;
    CH.mobileList = !arg;
    main.innerHTML = `<div class="ch ${CH.cur ? 'ch-has' : 'ch-none'} ${CH.thread ? 'ch-thr' : ''}" id="chRoot">
      <aside class="ch-side" id="chSide"></aside>
      <section class="ch-main" id="chMain"></section>
      <section class="ch-thread" id="chThread"></section>
    </div>`;
    paintSide();
    if (CH.cur) {
      paintMainShell();
      const box = CH.msgs.get(CH.cur);
      if (!box) $('#chMsgs').innerHTML = `<div class="ch-loading">Loading…</div>`;
      await loadMsgs(CH.cur);
      paintMsgs(true);
      if (CH.thread) { await loadReplies(CH.thread); paintThread(); }
      const c = chan(CH.cur);
      if (c && c.is_member && (c.unread || c.mentions)) markRead(c.id);
      if (wide && !CH.thread) { const ta = $('#chInput'); if (ta) ta.focus(); }
    } else {
      $('#chMain').innerHTML = wide ? `<div class="empty"><b>Pick a conversation</b>Or start one with the + buttons.</div>` : '';
    }
  };

  // ---- left column ----
  function paintSide() {
    const el = $('#chSide');
    if (!el) return;
    const mineCh = CH.list.filter(c => c.kind === 'channel' && c.is_member && !c.archived).sort((a, b) => a.name.localeCompare(b.name));
    const dms = CH.list.filter(c => c.kind === 'dm').sort((a, b) => String(b.last_message_at).localeCompare(String(a.last_message_at)));
    const others = CH.list.filter(c => c.kind === 'channel' && !c.is_member && !c.archived).length;
    const row = c => {
      const dm = c.kind === 'dm';
      const unread = c.unread && !c.muted;
      const badge = dm ? c.unread : c.mentions;
      const ic = dm ? `<span class="ch-mini" style="background:${color(c.dm_with)}">${esc(initials(name(c.dm_with)))}${CH.online.has(c.dm_with) ? '<i class="ch-on"></i>' : ''}</span>` : icon(c.is_private ? 'lock' : 'hash');
      return `<button class="ch-item${c.id === CH.cur ? ' on' : ''}${unread ? ' unread' : ''}${c.muted ? ' muted' : ''}" data-ch="${c.id}">${ic}<span class="ch-iname">${esc(chanTitle(c))}</span>${badge && !c.muted ? `<span class="ch-n">${badge > 99 ? '99+' : badge}</span>` : ''}</button>`;
    };
    el.innerHTML = `<div class="ch-side-top"><h2 class="brand-font">Chat</h2></div>
      <div class="ch-search">${icon('search')}<input id="chQ" placeholder="Search messages" value="${esc(CH.searchQ)}"></div>
      <div class="ch-sec"><div class="ch-sec-h"><span>Channels</span><button class="ch-plus" id="chNewCh" title="New channel">${icon('plus')}</button></div>
        ${mineCh.map(row).join('')}
        <button class="ch-item ch-browse" id="chBrowse">${icon('search')}<span class="ch-iname">Browse channels${others ? ` (${others})` : ''}</span></button></div>
      <div class="ch-sec"><div class="ch-sec-h"><span>Direct messages</span><button class="ch-plus" id="chNewDm" title="New message">${icon('plus')}</button></div>
        ${dms.map(row).join('') || '<div class="ch-empty-s">No DMs yet.</div>'}</div>`;
    $$('#chSide [data-ch]').forEach(b => b.onclick = () => go('#/chat/' + b.dataset.ch));
    $('#chNewCh').onclick = newChannel;
    $('#chNewDm').onclick = newDm;
    $('#chBrowse').onclick = browse;
    const q = $('#chQ');
    q.onkeydown = e => { if (e.key === 'Enter') runSearch(q.value); if (e.key === 'Escape') { q.value = ''; runSearch(''); } };
  }

  // ---- middle column ----
  function paintMainShell() {
    const el = $('#chMain');
    const c = chan(CH.cur);
    if (!el || !c) return;
    el.innerHTML = `<header class="ch-head" id="chHead"></header>
      <div class="ch-msgs" id="chMsgs"></div>
      <div class="ch-typing" id="chTyping"></div>
      ${c.archived ? `<div class="ch-archived">This channel is archived. You can read it, but not post.</div>` :
        `${!c.is_member ? `<div class="ch-join">You're viewing <b>#${esc(c.name)}</b>. <button class="btn small" id="chJoin">Join channel</button></div>` : ''}
        ${composer('chInput', c.kind === 'dm' ? 'Message ' + chanTitle(c) : 'Message #' + c.name)}`}`;
    paintHead();
    const msgs = $('#chMsgs');
    msgs.addEventListener('scroll', debounce(async () => {
      const box = CH.msgs.get(CH.cur);
      if (msgs.scrollTop < 80 && box && box.more && !box.busy) {
        box.busy = true;
        const h = msgs.scrollHeight;
        try { await loadMsgs(CH.cur, true); paintMsgs(); msgs.scrollTop = msgs.scrollHeight - h; } catch (e) { fail(e); }
        box.busy = false;
      }
    }, 120));
    msgs.addEventListener('click', onMsgClick);
    if (!c.archived) wireComposer($('#chInput'), () => CH.cur, null);
    const j = $('#chJoin');
    if (j) j.onclick = async () => {
      j.disabled = true;
      const { error } = await db().from('chat_members').insert({ channel_id: c.id, user_id: CH.me });
      if (error) { j.disabled = false; return fail(new Error(error.message)); }
      c.is_member = true; c.unread = 0; refreshList(); paintMainShell(); paintMsgs(true); paintSide();
    };
  }

  function paintHead() {
    const el = $('#chHead');
    const c = chan(CH.cur);
    if (!el || !c) return;
    const dm = c.kind === 'dm';
    const sub = dm ? (CH.online.has(c.dm_with) ? '<span class="ch-dot"></span>Active now' : esc((person(c.dm_with) || {}).role || '')) : esc(c.topic || '');
    el.innerHTML = `<button class="btn ghost icon ch-back" id="chBack" aria-label="Back">${icon('chevL')}</button>
      <div class="ch-title"><b>${dm ? '' : icon(c.is_private ? 'lock' : 'hash', 'ic ch-hic')}${esc(chanTitle(c))}</b>${sub ? `<span>${sub}</span>` : ''}</div>
      <div class="spacer"></div>
      ${c.muted ? `<span class="pill" title="Muted">${icon('bell')}Muted</span>` : ''}
      <button class="btn ghost small" id="chInfo">${dm ? 'Details' : 'Members & settings'}</button>`;
    $('#chBack').onclick = () => go('#/chat');
    $('#chInfo').onclick = () => details(c);
  }

  function msgHtml(m, prev, inThread) {
    const grouped = prev && prev.user_id === m.user_id && !prev.deleted_at && !m.deleted_at && (new Date(m.created_at) - new Date(prev.created_at) < 5 * 60000) && dayKey(prev.created_at) === dayKey(m.created_at);
    const mine = m.user_id === CH.me;
    const canDel = mine || S.boot.isAdmin || String(S.boot.user.role).toLowerCase() === 'owner';
    const rx = CH.reacts.get(m.id) || [];
    const counts = {};
    rx.forEach(r => { (counts[r.emoji] = counts[r.emoji] || []).push(r.user_id); });
    const reacts = Object.keys(counts).map(e => `<button class="ch-rx${counts[e].includes(CH.me) ? ' mine' : ''}" data-rx="${esc(e)}" title="${esc(counts[e].map(name).join(', '))}">${esc(e)} <b>${counts[e].length}</b></button>`).join('');
    const editing = CH.editing === m.id;
    const mentioned = (m.mentions || []).includes(CH.me);
    const body = m.deleted_at ? `<div class="ch-body ch-del">This message was deleted.</div>` :
      editing ? `<div class="ch-editbox"><textarea class="in" id="chEdit">${esc(m.body)}</textarea><div class="ch-edit-act"><span class="tiny dim">Enter to save · Esc to cancel</span><button class="btn ghost small" data-a="cancelEdit">Cancel</button><button class="btn small" data-a="saveEdit">Save</button></div></div>` :
      `<div class="ch-body">${fmt(m.body)}${m.edited_at ? '<span class="ch-edited">(edited)</span>' : ''}</div>`;
    return `<div class="ch-msg${grouped ? ' grp' : ''}${mentioned ? ' ment' : ''}" data-id="${m.id}" id="m-${m.id}">
      <div class="ch-gut">${grouped ? `<span class="ch-t2">${clock(m.created_at)}</span>` : av(m.user_id)}</div>
      <div class="ch-cnt">
        ${grouped ? '' : `<div class="ch-meta"><b>${esc(name(m.user_id))}</b><span title="${esc(new Date(m.created_at).toLocaleString())}">${clock(m.created_at)}</span></div>`}
        ${body}
        ${reacts && !m.deleted_at ? `<div class="ch-rxs">${reacts}<button class="ch-rx add" data-a="react" title="Add reaction">${icon('smile')}</button></div>` : ''}
        ${!inThread && m.reply_count ? `<button class="ch-replies" data-a="thread"><span>${m.reply_count} ${m.reply_count === 1 ? 'reply' : 'replies'}</span><span class="dim">Last reply ${ago(m.last_reply_at)}</span></button>` : ''}
      </div>
      ${m.deleted_at || editing ? '' : `<div class="ch-tools">
        ${QUICK.slice(0, 3).map(e => `<button data-rx="${e}" title="React ${e}">${e}</button>`).join('')}
        <button data-a="react" title="More reactions">${icon('smile')}</button>
        ${inThread ? '' : `<button data-a="thread" title="Reply in thread">${icon('reply')}</button>`}
        ${mine ? `<button data-a="edit" title="Edit">${icon('edit')}</button>` : ''}
        ${canDel ? `<button data-a="del" title="Delete">${icon('trash')}</button>` : ''}
      </div>`}
    </div>`;
  }

  function listHtml(list, inThread, lastRead) {
    let out = '', prev = null, day = '', newLine = false;
    list.forEach(m => {
      const d = dayKey(m.created_at);
      if (d !== day) { out += `<div class="ch-day"><span>${esc(dayLabel(m.created_at))}</span></div>`; day = d; prev = null; }
      if (!newLine && lastRead && m.created_at > lastRead && m.user_id !== CH.me) { out += `<div class="ch-new"><span>New</span></div>`; newLine = true; prev = null; }
      out += msgHtml(m, prev, inThread);
      prev = m;
    });
    return out;
  }

  function paintMsgs(toBottom) {
    const el = $('#chMsgs');
    const c = chan(CH.cur);
    const box = CH.msgs.get(CH.cur);
    if (!el || !c || !box) return;
    const nearBottom = toBottom || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    const keep = el.scrollTop;
    if (!CH.readMark || CH.readMark.ch !== c.id) CH.readMark = { ch: c.id, at: c.unread ? c.last_read_at : null };
    const intro = box.more ? '<div class="ch-more">Scroll up for older messages</div>' :
      `<div class="ch-intro">${c.kind === 'dm' ? av(c.dm_with, 56) : `<span class="ch-intro-ic">${icon(c.is_private ? 'lock' : 'hash')}</span>`}
        <h3>${c.kind === 'dm' ? esc(chanTitle(c)) : '#' + esc(c.name)}</h3>
        <p class="muted small">${c.kind === 'dm' ? (c.dm_with === CH.me ? 'Your own space: notes, drafts, links to keep.' : `This is the start of your direct messages with ${esc(chanTitle(c))}.`) : `This is the start of #${esc(c.name)}.${c.topic ? ' ' + esc(c.topic) : ''}`}</p></div>`;
    el.innerHTML = intro + listHtml(box.list, false, CH.readMark.at);
    if (nearBottom) el.scrollTop = el.scrollHeight; else el.scrollTop = keep;
    if (CH.editing) { const t = $('#chEdit'); if (t) wireEdit(t); }
    paintTyping();
  }

  function paintTyping() {
    const el = $('#chTyping');
    if (!el) return;
    const m = CH.typing.get(CH.cur);
    const who = m ? Array.from(m.keys()).map(name) : [];
    el.textContent = !who.length ? '' : who.length === 1 ? who[0] + ' is typing…' : who.length === 2 ? who.join(' and ') + ' are typing…' : 'Several people are typing…';
  }

  // ---- right column: thread ----
  async function openThread(id) {
    CH.thread = id;
    $('#chRoot').classList.add('ch-thr');
    $('#chThread').innerHTML = `<div class="ch-loading">Loading…</div>`;
    try { await loadReplies(id); } catch (e) { fail(e); }
    paintThread();
    const ta = $('#chTInput'); if (ta && window.innerWidth > 820) ta.focus();
  }
  function closeThread() { CH.thread = null; const r = $('#chRoot'); if (r) r.classList.remove('ch-thr'); const t = $('#chThread'); if (t) t.innerHTML = ''; }

  function paintThread() {
    const el = $('#chThread');
    if (!el || !CH.thread) return;
    const box = CH.msgs.get(CH.cur);
    const parent = box && box.list.find(m => m.id === CH.thread);
    if (!parent) { closeThread(); return; }
    const reps = CH.replies.get(CH.thread) || [];
    const c = chan(CH.cur);
    const inner = () => `${msgHtml(parent, null, true)}<div class="ch-tcount"><span>${reps.length} ${reps.length === 1 ? 'reply' : 'replies'}</span></div>${listHtml(reps, true)}`;
    const have = $('#chTMsgs');
    if (have && have.dataset.p === CH.thread) {   // keep the reply box (and whatever is being typed) as it is
      const near2 = have.scrollHeight - have.scrollTop - have.clientHeight < 120;
      have.innerHTML = inner();
      if (near2) have.scrollTop = have.scrollHeight;
      if (CH.editing) { const t = have.querySelector('#chEdit'); if (t) wireEdit(t); }
      return;
    }
    const draft = $('#chTInput') ? $('#chTInput').value : (CH.drafts['t:' + CH.thread] || '');
    const list = el.querySelector('.ch-msgs');
    const near = !list || list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    el.innerHTML = `<header class="ch-head"><div class="ch-title"><b>Thread</b><span>${c.kind === 'dm' ? esc(chanTitle(c)) : '#' + esc(c.name)}</span></div><div class="spacer"></div><button class="btn ghost icon" id="chTClose" aria-label="Close">${icon('x')}</button></header>
      <div class="ch-msgs" id="chTMsgs" data-p="${CH.thread}">${inner()}</div>
      ${c.archived ? '' : composer('chTInput', 'Reply…')}`;
    const tm = $('#chTMsgs');
    if (near) tm.scrollTop = tm.scrollHeight;
    tm.addEventListener('click', onMsgClick);
    $('#chTClose').onclick = closeThread;
    const ta = $('#chTInput');
    if (ta) { ta.value = draft; wireComposer(ta, () => CH.cur, () => CH.thread); }
    if (CH.editing) { const t = el.querySelector('#chEdit'); if (t) wireEdit(t); }
  }

  // ---- composer ----
  function composer(id, ph) {
    return `<div class="ch-comp"><div class="ch-ac hidden" data-ac="${id}"></div>
      <textarea id="${id}" rows="1" placeholder="${esc(ph)}" maxlength="8000"></textarea>
      <div class="ch-comp-bar"><span class="tiny dim ch-hint">*bold* _italic_ \`code\` · @ to mention · Shift+Enter for a new line</span><button class="btn small" data-send="${id}" title="Send">${icon('send')}</button></div></div>`;
  }

  function wireComposer(ta, chFn, parentFn) {
    const key = () => parentFn ? 't:' + parentFn() : chFn();
    if (!parentFn) ta.value = CH.drafts[key()] || '';
    const ac = ta.parentElement.querySelector('.ch-ac');
    const btn = ta.parentElement.querySelector('[data-send]');
    let acList = [], acI = 0;
    const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 220) + 'px'; };
    const closeAc = () => { ac.classList.add('hidden'); acList = []; };
    const showAc = () => {
      const before = ta.value.slice(0, ta.selectionStart);
      const m = before.match(/(^|\s)@([a-z0-9._-]*)$/i);
      if (!m) return closeAc();
      const q = m[2].toLowerCase();
      acList = Array.from(CH.people.values()).filter(p => p.id !== CH.me && (p.username.toLowerCase().startsWith(q) || String(p.full_name).toLowerCase().split(/\s+/).some(w => w.startsWith(q)))).slice(0, 6);
      if (!acList.length) return closeAc();
      acI = Math.min(acI, acList.length - 1);
      ac.innerHTML = acList.map((p, i) => `<button type="button" class="${i === acI ? 'on' : ''}" data-i="${i}">${av(p.id, 22)}<b>${esc(p.full_name)}</b><span class="dim">@${esc(p.username)}</span></button>`).join('');
      ac.classList.remove('hidden');
      $$('button', ac).forEach(b => b.onmousedown = e => { e.preventDefault(); pick(+b.dataset.i); });
    };
    const pick = i => {
      const p = acList[i]; if (!p) return;
      const pos = ta.selectionStart;
      const before = ta.value.slice(0, pos).replace(/@([a-z0-9._-]*)$/i, '@' + p.username + ' ');
      ta.value = before + ta.value.slice(pos);
      ta.selectionStart = ta.selectionEnd = before.length;
      closeAc(); ta.focus(); grow();
    };
    const submit = async () => {
      const text = ta.value;
      if (!text.trim()) return;
      ta.value = ''; delete CH.drafts[key()]; grow(); closeAc();
      try { await send(chFn(), text, parentFn ? parentFn() : null); }
      catch (e) { ta.value = text; grow(); fail(e); }
      const el = parentFn ? $('#chTMsgs') : $('#chMsgs');
      if (el) el.scrollTop = el.scrollHeight;
    };
    ta.addEventListener('input', () => { CH.drafts[key()] = ta.value; grow(); showAc(); sendTyping(); });
    ta.addEventListener('keydown', e => {
      if (acList.length && !ac.classList.contains('hidden')) {
        if (e.key === 'ArrowDown') { e.preventDefault(); acI = (acI + 1) % acList.length; showAc(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); acI = (acI - 1 + acList.length) % acList.length; showAc(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(acI); return; }
        if (e.key === 'Escape') { e.stopPropagation(); closeAc(); return; }
      }
      const phone = window.matchMedia('(pointer:coarse)').matches;
      if (e.key === 'Enter' && !e.shiftKey && !phone && !e.isComposing) { e.preventDefault(); submit(); }
      if (e.key === 'ArrowUp' && !ta.value && !parentFn) {   // ↑ edits your last message, like Slack
        const box = CH.msgs.get(chFn());
        const last = box && box.list.slice().reverse().find(m => m.user_id === CH.me && !m.deleted_at);
        if (last) { e.preventDefault(); CH.editing = last.id; paintMsgs(); }
      }
    });
    ta.addEventListener('blur', () => setTimeout(closeAc, 150));
    btn.onclick = submit;
    grow();
  }

  function wireEdit(t) {
    t.focus(); t.selectionStart = t.selectionEnd = t.value.length;
    t.style.height = Math.min(t.scrollHeight + 4, 260) + 'px';
    t.onkeydown = e => {
      if (e.key === 'Escape') { e.stopPropagation(); CH.editing = null; paintMsgs(); paintThread(); }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit(t); }
    };
  }
  async function saveEdit(t) {
    if (!t || !CH.editing) return;
    const id = CH.editing, text = t.value.trim();
    if (!text) return;
    const { data, error } = await db().from('chat_messages').update({ body: text, mentions: mentionIds(text) }).eq('id', id).select().single();
    if (error) return fail(new Error(error.message));
    CH.editing = null;
    onMsg({ eventType: 'UPDATE', new: data });
    paintMsgs(); paintThread();
  }

  // ---- clicks on messages ----
  function findMsg(id) {
    for (const box of CH.msgs.values()) { const m = box.list.find(x => x.id === id); if (m) return m; }
    for (const list of CH.replies.values()) { const m = list.find(x => x.id === id); if (m) return m; }
    return null;
  }
  async function onMsgClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    const row = b.closest('.ch-msg');
    const id = row && row.dataset.id;
    if (!id) return;
    const m = findMsg(id);
    try {
      if (b.dataset.rx) return await toggleReact(id, b.dataset.rx);
      switch (b.dataset.a) {
        case 'react': return pickEmoji(b, id);
        case 'thread': return openThread(id);
        case 'edit': CH.editing = id; paintMsgs(); paintThread(); return;
        case 'cancelEdit': CH.editing = null; paintMsgs(); paintThread(); return;
        case 'saveEdit': return saveEdit(row.querySelector('textarea'));
        case 'del': {
          if (!(await confirmBox(m && m.user_id === CH.me ? 'Delete this message? This can\'t be undone.' : `Delete ${esc(name(m && m.user_id))}'s message? This can't be undone.`, { ok: 'Delete', danger: true, title: 'Delete message' }))) return;
          const { data, error } = await db().from('chat_messages').update({ deleted_at: new Date().toISOString() }).eq('id', id).select().single();
          if (error) throw new Error(error.message);
          onMsg({ eventType: 'UPDATE', new: data });
          return;
        }
      }
    } catch (x) { fail(x); }
  }

  function pickEmoji(anchor, msgId) {
    const old = $('.ch-emoji'); if (old) old.remove();
    const more = ['👍', '👎', '❤️', '😂', '😮', '😢', '🎉', '👀', '✅', '❌', '🔥', '🙏', '💯', '🎬', '📸', '⭐', '🙌', '👏', '🤔', '😅', '😍', '🤝', '⏰', '🚀'];
    const pop = document.createElement('div');
    pop.className = 'ch-emoji';
    pop.innerHTML = more.map(e => `<button data-e="${e}">${e}</button>`).join('');
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 8, r.top - pop.offsetHeight - 6)) + 'px';
    pop.style.left = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, r.right - pop.offsetWidth)) + 'px';
    const close = ev => { if (!pop.contains(ev.target)) { pop.remove(); document.removeEventListener('mousedown', close, true); } };
    setTimeout(() => document.addEventListener('mousedown', close, true), 0);
    pop.onclick = ev => { const b = ev.target.closest('[data-e]'); if (!b) return; pop.remove(); document.removeEventListener('mousedown', close, true); toggleReact(msgId, b.dataset.e).catch(fail); };
  }

  // ------------------------------------------------------------------
  //  Search
  // ------------------------------------------------------------------
  async function runSearch(q) {
    CH.searchQ = q = String(q || '').trim();
    if (!q) { CH.searchHits = null; renderRoute({ soft: true }); return; }
    const el = $('#chMain');
    $('#chRoot').classList.add('ch-has'); $('#chRoot').classList.remove('ch-none');
    el.innerHTML = `<div class="ch-loading">Searching…</div>`;
    const like = '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';
    const { data, error } = await db().from('chat_messages').select('*').ilike('body', like).is('deleted_at', null).order('created_at', { ascending: false }).limit(60);
    if (error) { el.innerHTML = `<div class="empty"><b>Search failed</b>${esc(error.message)}</div>`; return; }
    const hits = data || [];
    el.innerHTML = `<header class="ch-head"><button class="btn ghost icon ch-back" id="chSBack">${icon('chevL')}</button><div class="ch-title"><b>Results for "${esc(q)}"</b><span>${hits.length >= 60 ? 'Latest 60 matches' : hits.length + ' match' + (hits.length === 1 ? '' : 'es')}</span></div><div class="spacer"></div><button class="btn ghost small" id="chSClear">Clear</button></header>
      <div class="ch-msgs ch-results">${hits.map(m => { const c = chan(m.channel_id); return `<button class="ch-hit" data-ch="${m.channel_id}" data-id="${m.id}" data-p="${m.parent_id || ''}">
        <div class="ch-hit-where">${c ? (c.kind === 'dm' ? esc(chanTitle(c)) : '#' + esc(c.name)) : ''}${m.parent_id ? ' · in a thread' : ''} · ${esc(dayLabel(m.created_at))} ${clock(m.created_at)}</div>
        <div class="ch-hit-m">${av(m.user_id, 28)}<div><b>${esc(name(m.user_id))}</b><div class="ch-body">${fmt(m.body)}</div></div></div></button>`; }).join('') || '<div class="empty"><b>Nothing found.</b></div>'}</div>`;
    const clear = () => { const i = $('#chQ'); if (i) i.value = ''; runSearch(''); };
    $('#chSClear').onclick = clear; $('#chSBack').onclick = clear;
    $$('.ch-hit', el).forEach(b => b.onclick = () => jumpTo(b.dataset.ch, b.dataset.p || b.dataset.id, b.dataset.p ? b.dataset.id : ''));
  }

  async function jumpTo(chId, msgId, replyId) {
    CH.searchQ = ''; CH.searchHits = null;
    CH.thread = null;
    history.pushState(null, '', '#/chat/' + chId);
    await renderRoute();
    for (let i = 0; i < 20; i++) {
      const box = CH.msgs.get(chId);
      if (!box || box.list.some(m => m.id === msgId) || !box.more) break;
      await loadMsgs(chId, true);
    }
    paintMsgs();
    const el = document.getElementById('m-' + msgId);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('ch-flash'); setTimeout(() => el.classList.remove('ch-flash'), 2200); }
    if (replyId) { await openThread(msgId); const r = document.getElementById('m-' + replyId); if (r) { r.scrollIntoView({ block: 'center' }); r.classList.add('ch-flash'); } }
  }

  // ------------------------------------------------------------------
  //  New channel / DM / browse / details
  // ------------------------------------------------------------------
  function peoplePicker(exclude = []) {
    const list = Array.from(CH.people.values()).filter(p => !exclude.includes(p.id));
    return `<div class="ch-pp"><input class="in" placeholder="Search people…" data-pp-q>
      <div class="ch-pp-list">${list.map(p => `<label class="ch-pp-row" data-n="${esc((p.full_name + ' ' + p.username + ' ' + p.role).toLowerCase())}"><input type="checkbox" value="${p.id}">${av(p.id, 26)}<b>${esc(p.full_name)}</b><span class="dim small">${esc(p.role)}</span></label>`).join('') || '<div class="dim small">No one else to add.</div>'}</div></div>`;
  }
  function wirePicker(root) {
    const q = root.querySelector('[data-pp-q]');
    if (q) q.oninput = () => $$('.ch-pp-row', root).forEach(r => r.classList.toggle('hidden', !r.dataset.n.includes(q.value.toLowerCase())));
    return () => $$('.ch-pp-row input:checked', root).map(i => i.value);
  }

  function newChannel() {
    const el = modal({ title: 'Create a channel', body: `
      <div class="field"><label class="lbl req">Name</label><input class="in" id="ncName" placeholder="e.g. shoot-day, edits, socials" maxlength="40"><div class="hint">Lowercase, no spaces. Spaces become dashes.</div></div>
      <div class="field"><label class="lbl">What it's for (optional)</label><input class="in" id="ncTopic" maxlength="250"></div>
      <div class="field"><label style="display:flex;gap:8px;align-items:center;cursor:pointer"><input type="checkbox" id="ncPriv"> <span><b>Private</b> <span class="muted small">Only people you add can see it.</span></span></label></div>
      <div class="field"><label class="lbl">Add people (optional)</label>${peoplePicker([CH.me])}</div>
      <div class="err" id="ncErr"></div>`,
      footer: `<button class="btn ghost" data-a="no">Cancel</button><button class="btn" data-a="ok">Create</button>` });
    const picked = wirePicker(el);
    el.querySelector('[data-a=no]').onclick = closeTop;
    el.querySelector('[data-a=ok]').onclick = async e => {
      const b = e.currentTarget; b.disabled = true;
      const { data, error } = await db().rpc('chat_create_channel', { p_name: $('#ncName').value, p_topic: $('#ncTopic').value.trim(), p_private: $('#ncPriv').checked, p_members: picked() });
      if (error) { b.disabled = false; $('#ncErr').textContent = error.message; return; }
      closeTop(); await loadList(); go('#/chat/' + data);
    };
  }

  function newDm() {
    const list = Array.from(CH.people.values()).sort((a, b) => (a.id === CH.me) - (b.id === CH.me));
    const el = modal({ title: 'New message', cls: 'small', body: `<input class="in" id="ndQ" placeholder="Find a teammate…" style="margin-bottom:10px">
      <div class="ch-pp-list">${list.map(p => `<button class="ch-pp-row ch-pp-btn" data-u="${p.id}" data-n="${esc((p.full_name + ' ' + p.username + ' ' + p.role).toLowerCase())}">${av(p.id, 30)}<b>${esc(p.full_name)}${p.id === CH.me ? ' (you)' : ''}</b><span class="dim small">${esc(p.role)}</span></button>`).join('')}</div>` });
    const q = el.querySelector('#ndQ');
    q.oninput = () => $$('.ch-pp-btn', el).forEach(r => r.classList.toggle('hidden', !r.dataset.n.includes(q.value.toLowerCase())));
    setTimeout(() => q.focus(), 50);
    $$('.ch-pp-btn', el).forEach(b => b.onclick = async () => {
      b.disabled = true;
      const { data, error } = await db().rpc('chat_open_dm', { p_other: b.dataset.u });
      if (error) { b.disabled = false; return fail(new Error(error.message)); }
      closeTop(); await loadList(); go('#/chat/' + data);
    });
  }

  function browse() {
    const all = CH.list.filter(c => c.kind === 'channel').sort((a, b) => (a.archived - b.archived) || a.name.localeCompare(b.name));
    const el = modal({ title: 'Browse channels', body: `<div class="ch-browse-list">${all.map(c => `<div class="ch-brow">
      <div>${icon(c.is_private ? 'lock' : 'hash')}<b>${esc(c.name)}</b>${c.archived ? ' <span class="pill">Archived</span>' : ''}${c.is_member ? ' <span class="pill green">Joined</span>' : ''}<div class="small muted">${esc(c.topic || '')}</div></div>
      <button class="btn ${c.is_member ? 'ghost' : ''} small" data-ch="${c.id}">${c.is_member ? 'Open' : 'View'}</button></div>`).join('')}</div>`,
      footer: `<button class="btn" data-a="new">${icon('plus')}Create a channel</button>` });
    $$('[data-ch]', el).forEach(b => b.onclick = () => { closeTop(); go('#/chat/' + b.dataset.ch); });
    el.querySelector('[data-a=new]').onclick = () => { closeTop(); newChannel(); };
  }

  async function details(c) {
    const { data, error } = await db().from('chat_members').select('user_id').eq('channel_id', c.id);
    if (error) return fail(new Error(error.message));
    const ids = (data || []).map(r => r.user_id).sort((a, b) => name(a).localeCompare(name(b)));
    const admin = S.boot.isAdmin || String(S.boot.user.role).toLowerCase() === 'owner';
    const owner = c.created_by === CH.me || admin;
    const dm = c.kind === 'dm';
    const el = drawer({ title: dm ? esc(chanTitle(c)) : '#' + esc(c.name), body: `
      ${dm ? '' : `<div class="field"><label class="lbl">Topic</label>${owner ? `<div style="display:flex;gap:8px"><input class="in" id="cdTopic" value="${esc(c.topic)}" maxlength="250"><button class="btn small" id="cdTopicSave">Save</button></div>` : `<div>${esc(c.topic) || '<span class="dim">—</span>'}</div>`}</div>`}
      ${c.is_member ? `<div class="field"><label style="display:flex;gap:8px;align-items:center;cursor:pointer"><input type="checkbox" id="cdMute" ${c.muted ? 'checked' : ''}> <span><b>Mute</b> <span class="muted small">No badge or pop-up for this conversation.</span></span></label></div>` : ''}
      ${dm ? '' : `<div class="field"><label class="lbl">${ids.length} member${ids.length === 1 ? '' : 's'}${c.is_private ? ' · private' : ''}</label>
        <div class="ch-mem">${ids.map(u => `<div class="ch-mem-row">${av(u, 28)}<b>${esc(name(u))}</b><span class="dim small">${esc((person(u) || {}).role || '')}</span>${admin && u !== CH.me ? `<button class="btn ghost tiny" data-rm="${u}">Remove</button>` : ''}</div>`).join('')}</div></div>
        ${c.is_member && !c.archived ? `<div class="field"><label class="lbl">Add people</label>${peoplePicker(ids)}<button class="btn small" id="cdAdd" style="margin-top:8px">${icon('plus')}Add</button></div>` : ''}
        <div class="chips" style="margin-top:18px">
          ${c.is_member && !c.is_default ? `<button class="btn ghost small" id="cdLeave">Leave channel</button>` : ''}
          ${owner ? `<button class="btn ghost small" id="cdRename">Rename</button><button class="btn danger small" id="cdArch">${c.archived ? 'Un-archive' : 'Archive'}</button>` : ''}
        </div>`}` });
    const picked = wirePicker(el);
    const upd = async (patch) => { const { error } = await db().from('chat_channels').update(patch).eq('id', c.id); if (error) throw new Error(error.message); await loadList(); };
    const on = (id, fn) => { const b = el.querySelector('#' + id); if (b) b.onclick = async () => { try { await fn(); } catch (e) { fail(e); } }; };
    on('cdTopicSave', async () => { await upd({ topic: $('#cdTopic').value.trim() }); toast('Topic saved', 'ok'); paintHead(); });
    const mute = el.querySelector('#cdMute');
    if (mute) mute.onchange = async () => {
      const { error } = await db().from('chat_members').update({ muted: mute.checked }).match({ channel_id: c.id, user_id: CH.me });
      if (error) return fail(new Error(error.message));
      c.muted = mute.checked; updateBadges(); paintSide(); paintHead();
    };
    on('cdAdd', async () => {
      const add = picked(); if (!add.length) return;
      const { error } = await db().from('chat_members').insert(add.map(u => ({ channel_id: c.id, user_id: u })));
      if (error) throw new Error(error.message);
      toast('Added ' + add.length, 'ok'); closeTop(); details(c);
    });
    on('cdLeave', async () => {
      if (!(await confirmBox(`Leave #${esc(c.name)}?${c.is_private ? ' It\'s private, so someone will have to add you back.' : ''}`, { ok: 'Leave' }))) return;
      const { error } = await db().from('chat_members').delete().match({ channel_id: c.id, user_id: CH.me });
      if (error) throw new Error(error.message);
      closeTop(); await loadList(); CH.msgs.delete(c.id); go('#/chat');
    });
    on('cdRename', async () => {
      const v = await promptBox('Rename channel', { label: 'New name', value: c.name, ok: 'Rename' });
      if (v == null || !v.trim()) return;
      await upd({ name: v.trim() }); closeTop(); renderRoute({ soft: true });
    });
    on('cdArch', async () => {
      if (!c.archived && !(await confirmBox(`Archive #${esc(c.name)}? People can still read it, but no one can post.`, { ok: 'Archive', danger: true }))) return;
      await upd({ archived: !c.archived }); closeTop(); renderRoute({ soft: true });
    });
    $$('[data-rm]', el).forEach(b => b.onclick = async () => {
      if (!(await confirmBox(`Remove ${esc(name(b.dataset.rm))} from #${esc(c.name)}?`, { ok: 'Remove', danger: true }))) return;
      const { error } = await db().from('chat_members').delete().match({ channel_id: c.id, user_id: b.dataset.rm });
      if (error) return fail(new Error(error.message));
      closeTop(); details(c);
    });
  }

  // ------------------------------------------------------------------
  //  Hook into the hub
  // ------------------------------------------------------------------
  const origBuildNav = window.buildNav;
  window.buildNav = function () {
    const r = origBuildNav.apply(this, arguments);
    if (CH.on) addNav(); else chatStart();
    return r;
  };
  const origSignOut = window.signOutLocal;
  window.signOutLocal = function () { chatStop(); return origSignOut.apply(this, arguments); };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && CH.on && onChat() && CH.cur) {
      const c = chan(CH.cur); if (c && (c.unread || c.mentions)) markRead(c.id);
      refreshList();
    }
  });
  window.addEventListener('resize', debounce(() => { if (CH.on && onChat()) paintSide(); }, 200));

  // The hub may already be signed in by the time this file loads.
  if (S.boot) chatStart();

  // ------------------------------------------------------------------
  //  Styles (kept here so index.html only needs the one <script> line)
  // ------------------------------------------------------------------
  const css = `
main:has(> #view > .ch){padding-bottom:0}
.ch{display:grid;grid-template-columns:250px minmax(0,1fr);height:calc(100vh - 52px);height:calc(100dvh - 52px);background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
.ch.ch-thr{grid-template-columns:250px minmax(0,1fr) minmax(300px,380px)}
.ch-thread{display:none;border-left:1px solid var(--line);min-width:0;flex-direction:column;background:var(--bg2)}
.ch.ch-thr .ch-thread{display:flex}
.ch-side{background:var(--bg2);border-right:1px solid var(--line);overflow-y:auto;padding:12px 8px}
.ch-side-top{display:flex;align-items:center;padding:2px 8px 10px}
.ch-side-top h2{margin:0;font-size:20px}
.ch-search{position:relative;margin:0 4px 12px}
.ch-search input{width:100%;padding:8px 10px 8px 32px;background:var(--panel);border:1px solid var(--line);border-radius:8px;color:var(--text);outline:none;font-size:13px}
.ch-search input:focus{border-color:var(--gold,var(--blue))}
.ch-search svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:15px;height:15px;color:var(--dim)}
.ch-sec{margin-bottom:14px}
.ch-sec-h{display:flex;align-items:center;justify-content:space-between;padding:4px 8px;font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:1px;font-weight:700}
.ch-plus{background:none;border:0;color:var(--muted);cursor:pointer;padding:2px;border-radius:5px;display:grid}
.ch-plus:hover{background:var(--panel2);color:var(--text)} .ch-plus svg{width:16px;height:16px}
.ch-item{display:flex;align-items:center;gap:8px;width:100%;background:none;border:0;color:var(--muted);padding:6px 8px;border-radius:7px;cursor:pointer;font-size:14px;text-align:left}
.ch-item svg{width:15px;height:15px;flex:none;opacity:.8}
.ch-item:hover{background:var(--panel);color:var(--text)}
.ch-item.on{background:var(--gold-soft,var(--panel2));color:var(--text)}
.ch-item.unread{color:var(--text);font-weight:800}
.ch-item.muted{opacity:.55}
.ch-iname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ch-n{background:var(--red);color:#fff;font-size:11px;font-weight:800;border-radius:99px;padding:1px 7px}
.ch-browse{font-size:13px}
.ch-empty-s{font-size:12px;color:var(--dim);padding:4px 10px}
.ch-mini{width:20px;height:20px;border-radius:5px;display:grid;place-items:center;font-size:9px;font-weight:800;color:#111;flex:none;position:relative}
.ch-av{border-radius:8px;display:grid;place-items:center;font-size:13px;font-weight:800;color:#111;flex:none;position:relative}
.ch-on{position:absolute;right:-3px;bottom:-3px;width:10px;height:10px;border-radius:50%;background:#22c55e;border:2px solid var(--bg2)}
.ch-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-right:5px}
.ch-main{display:flex;flex-direction:column;min-width:0;min-height:0}
.ch-head{display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--line);min-height:56px}
.ch-head .spacer{flex:1}
.ch-title{min-width:0;display:flex;flex-direction:column}
.ch-title b{font-size:16px;display:flex;align-items:center;gap:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ch-title span{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ch-hic{width:16px;height:16px;color:var(--muted)}
.ch-back{display:none}
.ch-msgs{flex:1;overflow-y:auto;padding:8px 0 10px;min-height:0}
.ch-loading{padding:30px;text-align:center;color:var(--dim)}
.ch-intro{padding:28px 20px 10px}
.ch-intro h3{margin:10px 0 4px;font-size:20px}
.ch-intro-ic{display:inline-grid;place-items:center;width:52px;height:52px;border-radius:12px;background:var(--panel3)}
.ch-intro-ic svg{width:26px;height:26px}
.ch-more{text-align:center;font-size:12px;color:var(--dim);padding:10px}
.ch-day{display:flex;align-items:center;gap:10px;margin:14px 16px 6px;font-size:12px;font-weight:700;color:var(--muted)}
.ch-day::before,.ch-day::after{content:"";flex:1;height:1px;background:var(--line)}
.ch-day span{border:1px solid var(--line);border-radius:99px;padding:2px 10px;background:var(--panel)}
.ch-new{display:flex;align-items:center;gap:8px;margin:6px 16px;color:var(--red2);font-size:11px;font-weight:800;text-transform:uppercase}
.ch-new::before{content:"";flex:1;height:1px;background:var(--red)}
.ch-msg{display:flex;gap:10px;padding:6px 16px 4px;position:relative}
.ch-msg.grp{padding-top:1px}
.ch-msg:hover{background:var(--panel2)}
.ch-msg.ment{background:rgba(214,169,67,.08);box-shadow:inset 3px 0 0 var(--gold,var(--amber))}
.ch-msg.ch-flash{animation:chFlash 2s}
@keyframes chFlash{0%,40%{background:var(--gold-soft,rgba(242,169,59,.2))}}
.ch-gut{width:36px;flex:none;display:flex;justify-content:center}
.ch-t2{font-size:10.5px;color:var(--dim);visibility:hidden;padding-top:4px;white-space:nowrap}
.ch-msg:hover .ch-t2{visibility:visible}
.ch-cnt{min-width:0;flex:1}
.ch-meta{display:flex;gap:8px;align-items:baseline}
.ch-meta b{font-size:14.5px}
.ch-meta span{font-size:12px;color:var(--dim)}
.ch-body{font-size:14.5px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere}
.ch-del{color:var(--dim);font-style:italic}
.ch-edited{font-size:11px;color:var(--dim);margin-left:5px}
.ch-at{background:rgba(47,125,225,.16);color:var(--blue2);border-radius:4px;padding:0 3px;font-weight:600}
.ch-at.me{background:rgba(242,169,59,.22);color:var(--gold2,var(--amber))}
.ch-code{background:var(--panel3);border:1px solid var(--line);border-radius:4px;padding:0 4px;font-family:ui-monospace,Menlo,monospace;font-size:13px;color:#ff8f8a}
.ch-pre{background:var(--bg2);border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin:4px 0;font-family:ui-monospace,Menlo,monospace;font-size:13px;white-space:pre-wrap;overflow-x:auto}
.ch-rxs{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.ch-rx{background:var(--panel2);border:1px solid var(--line);border-radius:99px;padding:1px 8px;font-size:13px;cursor:pointer;color:var(--text);display:inline-flex;align-items:center;gap:4px}
.ch-rx b{font-size:12px;color:var(--muted)}
.ch-rx.mine{border-color:var(--gold,var(--blue));background:var(--gold-soft,rgba(47,125,225,.15))}
.ch-rx.add svg{width:14px;height:14px;color:var(--muted)}
.ch-replies{display:flex;gap:10px;align-items:center;margin-top:4px;background:none;border:1px solid transparent;border-radius:6px;padding:3px 6px 3px 0;cursor:pointer;font-size:13px;color:var(--gold2,var(--blue2))}
.ch-replies span:first-child{font-weight:700}
.ch-replies:hover{border-color:var(--line);background:var(--panel);padding-left:6px}
.ch-tools{position:absolute;right:14px;top:-14px;display:none;background:var(--panel);border:1px solid var(--line2);border-radius:8px;box-shadow:var(--shadow);padding:2px}
.ch-msg:hover .ch-tools{display:flex}
.ch-tools button{background:none;border:0;color:var(--muted);cursor:pointer;padding:4px 6px;border-radius:6px;font-size:15px;line-height:1;display:grid;place-items:center}
.ch-tools button:hover{background:var(--panel3);color:var(--text)}
.ch-tools svg{width:16px;height:16px}
.ch-editbox textarea{min-height:60px}
.ch-edit-act{display:flex;gap:8px;align-items:center;justify-content:flex-end;margin-top:6px}
.ch-edit-act span{margin-right:auto}
.ch-typing{height:18px;font-size:12px;color:var(--muted);padding:0 18px;font-style:italic}
.ch-join,.ch-archived{margin:0 16px 8px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);font-size:14px;display:flex;align-items:center;gap:10px;justify-content:space-between}
.ch-comp{margin:0 16px 14px;border:1px solid var(--line2);border-radius:10px;background:var(--bg2);position:relative}
.ch-comp:focus-within{border-color:var(--gold,var(--blue))}
.ch-comp textarea{display:block;width:100%;border:0;background:none;color:var(--text);resize:none;outline:none;padding:10px 12px 4px;font-size:14.5px;line-height:1.45;max-height:220px}
.ch-comp-bar{display:flex;align-items:center;gap:8px;padding:4px 6px 6px 12px}
.ch-hint{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.ch-comp-bar .btn{padding:6px 10px}
.ch-ac{position:absolute;left:8px;bottom:calc(100% + 4px);background:var(--panel);border:1px solid var(--line2);border-radius:8px;box-shadow:var(--shadow);min-width:260px;padding:4px;z-index:5}
.ch-ac button{display:flex;align-items:center;gap:8px;width:100%;background:none;border:0;color:var(--text);padding:6px 8px;border-radius:6px;cursor:pointer;text-align:left;font-size:14px}
.ch-ac button.on,.ch-ac button:hover{background:var(--panel3)}
.ch-ac .ch-av{border-radius:5px;font-size:9px}
.ch-tcount{display:flex;align-items:center;gap:8px;margin:6px 16px;font-size:12px;color:var(--muted)}
.ch-tcount::after{content:"";flex:1;height:1px;background:var(--line)}
.ch-emoji{position:fixed;z-index:80;background:var(--panel);border:1px solid var(--line2);border-radius:10px;box-shadow:var(--shadow);padding:6px;display:grid;grid-template-columns:repeat(8,34px);gap:2px}
.ch-emoji button{background:none;border:0;font-size:20px;cursor:pointer;border-radius:6px;padding:3px}
.ch-emoji button:hover{background:var(--panel3)}
.ch-results{padding:8px 12px}
.ch-hit{display:block;width:100%;text-align:left;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin-bottom:8px;cursor:pointer;color:var(--text)}
.ch-hit:hover{border-color:var(--line2)}
.ch-hit-where{font-size:12px;color:var(--muted);margin-bottom:6px}
.ch-hit-m{display:flex;gap:10px}
.ch-hit-m .ch-av{border-radius:6px;font-size:10px}
.ch-pp-list{max-height:280px;overflow-y:auto;border:1px solid var(--line);border-radius:8px;margin-top:8px}
.ch-pp-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid var(--line);cursor:pointer;width:100%;background:none;border-left:0;border-right:0;border-top:0;color:var(--text);text-align:left;font-size:14px}
.ch-pp-row:last-child{border-bottom:0}
.ch-pp-row:hover{background:var(--panel2)}
.ch-pp-row .ch-av{border-radius:6px;font-size:10px}
.ch-pp-row .dim{margin-left:auto}
.ch-brow{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
.ch-brow svg{width:15px;height:15px;vertical-align:-2px;margin-right:4px;color:var(--muted)}
.ch-mem{border:1px solid var(--line);border-radius:8px}
.ch-mem-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid var(--line)}
.ch-mem-row:last-child{border-bottom:0}
.ch-mem-row .ch-av{border-radius:6px;font-size:10px}
.ch-mem-row .dim{margin-left:auto}
.ch-bn{position:relative}
.ch-bn-n{position:absolute;top:0;left:calc(50% + 6px);background:var(--red);color:#fff;font-size:10px;border-radius:99px;padding:0 5px;line-height:15px}
@media (max-width:1100px){ .ch.ch-thr{grid-template-columns:220px minmax(0,1fr)} .ch.ch-thr .ch-thread{position:absolute;right:0;top:0;bottom:0;width:min(420px,100%);z-index:20;box-shadow:var(--shadow)} .ch{position:relative} }
@media (max-width:820px){
  main:has(> #view > .ch){padding:0 0 0}
  main:has(> #view > .ch) .mobile-top{margin:0}
  .ch{grid-template-columns:1fr!important;border:0;border-radius:0;height:calc(100dvh - 52px - env(safe-area-inset-top) - 62px - env(safe-area-inset-bottom))}
  .ch.ch-has .ch-side{display:none}
  .ch.ch-none .ch-main{display:none}
  .ch-side{border-right:0}
  .ch-back{display:inline-flex}
  .ch-head{padding:8px 10px}
  .ch-head .btn.small{padding:6px 8px;font-size:12px}
  .ch.ch-thr .ch-thread{position:fixed;inset:0;z-index:45;width:auto}
  .ch.ch-thr .ch-thread .ch-head{padding-top:calc(8px + env(safe-area-inset-top))}
  .ch-msg{padding-left:10px;padding-right:10px}
  .ch-tools{right:8px}
  .ch-hint{visibility:hidden}
  .ch-comp{margin:0 8px 8px}
  .ch-item{padding:10px 8px;font-size:15px}
}
@media (hover:none){ .ch-msg:hover .ch-tools{display:none} .ch-msg.tap .ch-tools{display:flex} .ch-msg:hover{background:none} }
:root[data-theme="light"] .ch-av,:root[data-theme="light"] .ch-mini{color:#fff}
:root[data-theme="light"] .ch-code{color:#c0201a}
`;
  const st = document.createElement('style');
  st.id = 'chat-css';
  st.textContent = css;
  document.head.appendChild(st);

  // Touch screens: tap a message to show its tools (no hover on phones).
  document.addEventListener('click', e => {
    if (!window.matchMedia('(hover:none)').matches) return;
    const m = e.target.closest('.ch-msg');
    if (e.target.closest('button,a,textarea')) return;
    $$('.ch-msg.tap').forEach(x => { if (x !== m) x.classList.remove('tap'); });
    if (m) m.classList.toggle('tap');
  });
})();
