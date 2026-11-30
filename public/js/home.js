/**
 * Homepage demo timer. One clock drives every live surface on the page: the
 * hero console, the six view previews, the OBS overlay sample and the mobile
 * sticky bar. No account, no server: the agenda lives in this browser
 * (localStorage `agendaclock_draft`), and /meeting/ offers to import it after
 * sign-in (see public/js/create_meeting.js).
 *
 * Unlike saved meetings (wall-clock start time, MeetingTimeEngine), this is a
 * play/pause stopwatch model, so it does not reuse the engine.
 */
(function () {
  'use strict';

  var DRAFT_KEY = 'agendaclock_draft';
  var MAX_TOPICS = 20;
  var MEETING_TITLE = 'Team sync';

  var DEFAULT = [
    { t: 'Welcome', p: 'Host', m: 2 },
    { t: 'Project update', p: 'Project lead', m: 5 },
    { t: 'Decisions', p: 'Everyone', m: 3 }
  ];

  var PRESETS = {
    standup: { name: 'Daily standup', topics: [
      { t: 'Check-in', p: 'Everyone', m: 2 },
      { t: 'Updates and blockers', p: 'Team', m: 7 },
      { t: 'One decision', p: 'Team lead', m: 4 },
      { t: 'Action items and owners', p: 'Team lead', m: 2 }
    ] },
    sprint: { name: 'Sprint planning', topics: [
      { t: 'Sprint goal', p: 'Product owner', m: 10 },
      { t: 'Backlog walkthrough', p: 'Team', m: 25 },
      { t: 'Capacity check', p: 'Scrum master', m: 10 },
      { t: 'Commitment and owners', p: 'Team', m: 15 }
    ] },
    lesson: { name: 'Class lesson', topics: [
      { t: 'Warm-up', p: 'Class', m: 5 },
      { t: 'New material', p: 'Teacher', m: 20 },
      { t: 'Practice', p: 'Students', m: 15 },
      { t: 'Recap', p: 'Teacher', m: 5 }
    ] },
    stream: { name: 'Streamed event', topics: [
      { t: 'Intro', p: 'Host', m: 5 },
      { t: 'Keynote', p: 'Speaker', m: 20 },
      { t: 'Demo', p: 'Presenter', m: 15 },
      { t: 'Questions', p: 'Everyone', m: 10 }
    ] }
  };

  var STATE_LABEL = { ready: 'Ready', run: 'Now', pause: 'Paused', done: 'Done' };
  var X_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>';

  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function p2(n) { n = Math.floor(n); return (n < 10 ? '0' : '') + n; }
  function clone(list) { return list.map(function (x) { return { t: x.t, p: x.p, m: x.m }; }); }
  function clampMin(v) {
    var n = parseInt(v, 10);
    return isFinite(n) ? Math.min(480, Math.max(1, n)) : 1;
  }
  function cut(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  // Hero clock: zero-padded so the digit count never changes ("02:00"); hours past 99 min
  function clock(sec) {
    var m = Math.floor(sec / 60);
    return m >= 100 ? Math.floor(m / 60) + ':' + p2(m % 60) + ':' + p2(sec % 60) : p2(m) + ':' + p2(sec % 60);
  }
  // Same formats the real views use (MeetingTimeEngine.formatMMSS / formatCountdown)
  function mmss(sec) { return Math.floor(sec / 60) + ':' + p2(sec % 60); }
  function missionClock(sec, sign) {
    return sign + p2(sec / 3600) + ':' + p2((sec % 3600) / 60) + ':' + p2(sec % 60);
  }
  function pct(x) { return (x * 100).toFixed(2) + '%'; }
  function track(name, params) {
    if (typeof window.gtag === 'function') window.gtag('event', name, params || {});
  }
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- draft persistence ----------
  function loadDraft() {
    try {
      var raw = JSON.parse(localStorage.getItem(DRAFT_KEY));
      if (!raw || !Array.isArray(raw.topics) || !raw.topics.length) return null;
      return raw.topics.slice(0, MAX_TOPICS).map(function (x) {
        return { t: String(x.t || '').slice(0, 80), p: String(x.p || '').slice(0, 40), m: clampMin(x.m) };
      });
    } catch (e) { return null; }
  }
  function saveDraft() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        v: 1,
        at: Date.now(),
        topics: topics.map(function (x) { return { t: x.t, p: x.p, m: clampMin(x.m) }; })
      }));
    } catch (e) { /* private mode: the timer still works, it just is not remembered */ }
  }

  // ---------- state ----------
  var topics = loadDraft() || clone(DEFAULT);
  var version = 0;        // bumps whenever the agenda changes
  var elapsed = 0;        // ms into the meeting while paused
  var anchor = 0;         // Date.now() - elapsed while playing (survives background tabs)
  var playing = false;
  var started = false;
  var ticker = null;
  var wake = null;
  var view = 'liftoff';
  var editing = false;
  var undoTopics = null;
  var lastKey = '';
  var lastStruct = '';
  var lastIndex = -1;
  var baseTitle = document.title;

  var el = {
    timer: $('timer'), state: $('cState'), count: $('cCount'), total: $('cTotal'),
    topic: $('cTopic'), person: $('cPerson'), clock: $('cClock'), strip: $('cStrip'),
    list: $('cList'), editor: $('cEditor'), rows: $('eRows'), add: $('eAdd'), eTotal: $('eTotal'),
    edit: $('cEdit'), play: $('cPlay'), note: $('cNote'), live: $('cLive'),
    stage: $('stage'), cap: $('vCap'), gPlay: $('gPlay'), gRead: $('gRead'),
    obs: $('obsStage'), obsCap: $('obsCap'),
    bar: $('bar'), barPlay: $('barPlay'), barTopic: $('barTopic'), barClock: $('barClock')
  };
  if (!el.timer) return;

  // Snapshot of "where are we": every surface renders from this
  function derive() {
    var t = playing ? Date.now() - anchor : elapsed;
    var total = 0;
    var segs = topics.map(function (x, k) {
      var min = clampMin(x.m);
      var start = total;
      total += min * 60000;
      return { topic: (x.t || '').trim() || 'Topic ' + (k + 1), person: (x.p || '').trim(), min: min, start: start, end: total };
    });
    if (t < 0) t = 0;
    var done = t >= total;
    if (done) t = total;
    var i = segs.length - 1;
    if (!done) {
      for (var k = 0; k < segs.length; k++) { if (t < segs[k].end) { i = k; break; } }
    }
    var cur = segs[i];
    return {
      t: t, total: total, segs: segs, i: i, cur: cur, done: done,
      left: cur.end - t,
      p: total ? t / total : 0,
      cp: done ? 1 : (t - cur.start) / (cur.end - cur.start),
      idle: !started
    };
  }
  function statusOf(d, k) { return d.done || k < d.i ? 'done' : k === d.i ? 'now' : 'next'; }
  function isLow(d) {
    return !d.done && !d.idle && d.left <= Math.min(60000, (d.cur.end - d.cur.start) * 0.2);
  }

  // ---------- transport ----------
  function wakeLock(on) {
    try {
      if (on && navigator.wakeLock && !wake) {
        navigator.wakeLock.request('screen').then(function (lock) {
          if (!playing) { lock.release(); return; }
          wake = lock;
          lock.addEventListener('release', function () { wake = null; });
        }).catch(function () {});
      } else if (!on && wake) {
        wake.release();
        wake = null;
      }
    } catch (e) { /* unsupported: the screen may sleep, nothing else changes */ }
  }
  function play() {
    if (playing) return;
    if (derive().done) elapsed = 0;
    anchor = Date.now() - elapsed;
    playing = true;
    if (!started) track('demo_start');
    started = true;
    ticker = setInterval(render, 200);
    wakeLock(true);
    render();
  }
  function pause() {
    if (!playing) return;
    elapsed = Math.max(0, Date.now() - anchor);
    playing = false;
    clearInterval(ticker);
    wakeLock(false);
    render();
  }
  function seek(ms) {
    elapsed = ms;
    if (playing) anchor = Date.now() - elapsed;
    started = true;
    render();
  }
  function reset() {
    if (playing) { playing = false; clearInterval(ticker); wakeLock(false); }
    elapsed = 0;
    started = false;
    lastIndex = -1;
    render();
  }
  function next() {
    var d = derive();
    if (d.done) return;
    if (d.i >= d.segs.length - 1) {
      if (playing) { playing = false; clearInterval(ticker); wakeLock(false); }
      elapsed = d.total;
      started = true;
      render();
    } else {
      seek(d.segs[d.i + 1].start);
    }
  }

  // ---------- the six view previews (replicas of public/js/views/*) ----------
  var VIEWS = {
    liftoff: function (d, sec) {
      var nodes = d.segs.map(function (s, k) {
        return '<span class="lo-node is-' + statusOf(d, k) + '" style="left:' + pct(s.start / d.total) + '">' +
          '<i>' + esc(cut(s.topic, 22)) + '</i><b>' + esc(cut(s.person, 14)) + '</b></span>';
      }).join('');
      var clockText, clockCls = '', status, statusCls = '';
      if (d.done) {
        clockText = 'Mission complete'; clockCls = ' is-done';
        status = 'All objectives achieved · T+' + mmss(Math.floor(d.total / 1000)); statusCls = ' is-done';
      } else if (d.idle) {
        clockText = missionClock(0, 'T-');
        status = 'Ready for liftoff · ' + d.segs.length + ' milestones';
      } else {
        clockText = missionClock(Math.floor(d.t / 1000), 'T+');
        status = 'Now: ' + esc(d.cur.person ? d.cur.person + ' — ' : '') + esc(d.cur.topic) + ' · ' + mmss(sec) + ' left';
        statusCls = ' is-live';
      }
      return '<div class="v v-liftoff">' +
        '<div class="lo-title">' + MEETING_TITLE + '</div>' +
        '<div class="lo-clock' + clockCls + '">' + clockText + '</div>' +
        '<div class="lo-status' + statusCls + '">' + status + '</div>' +
        '<div class="lo-line"><span class="lo-trail"></span>' + nodes +
        '<span class="lo-end"></span><span class="lo-rocket">🚀</span></div></div>';
    },

    overlay: function (d, sec) {
      var segs = d.segs.map(function (s, k) {
        var c = statusOf(d, k);
        return '<div class="ov-seg is-' + c + '" style="flex:' + s.min + ' 1 0">' +
          '<em>' + s.min + 'min</em>' +
          '<div class="ov-box">' + (c === 'done' ? '✓' : c === 'now' ? '▶' : '○') + (c === 'now' ? '<u></u>' : '') + '</div>' +
          '<p>' + esc((s.person ? s.person + ': ' : '') + s.topic) + '</p></div>';
      }).join('');
      return '<div class="v v-overlay"><div class="ov-top"><span>' + MEETING_TITLE + '</span>' +
        '<em>' + (d.done ? 'Complete' : mmss(sec) + ' left') + '</em></div>' +
        '<div class="ov-track">' + segs + '</div></div>';
    },

    rail: function (d, sec) {
      return '<div class="v v-rail"><ol>' + d.segs.map(function (s, k) {
        var c = statusOf(d, k);
        var meta = c === 'done' ? 'Done' : c === 'now' && !d.idle ? mmss(sec) + ' left' : s.min + ' min';
        return '<li class="is-' + c + '"><time>' + mmss(s.start / 1000) + '</time><span class="rl-dot"></span><div>' +
          (s.person ? '<small>' + esc(s.person) + '</small>' : '') +
          '<strong>' + esc(s.topic) + '</strong><em>' + meta + '</em>' +
          (c === 'now' ? '<span class="pbar"><u></u></span>' : '') + '</div></li>';
      }).join('') + '</ol></div>';
    },

    table: function (d, sec) {
      var rows = d.segs.map(function (s, k) {
        var c = statusOf(d, k);
        return '<tr class="is-' + c + '"><td>' + esc(s.topic) + (c === 'now' ? '<span class="pbar"><u></u></span>' : '') + '</td>' +
          '<td class="tb-who">' + esc(s.person) + '</td>' +
          '<td><em>' + s.min + ' min</em></td>' +
          '<td class="tb-left"><em>' + (c === 'done' ? '0:00' : c === 'now' ? mmss(sec) : s.min + ':00') + '</em></td>' +
          '<td class="tb-st"><em>' + (c === 'done' ? 'DONE' : c === 'now' ? (d.idle ? 'READY' : 'LIVE') : 'NEXT') + '</em></td></tr>';
      }).join('');
      return '<div class="v v-table"><div class="tb-head"><strong>' + MEETING_TITLE + '</strong>' +
        '<em>' + missionClock(Math.floor(d.t / 1000), d.idle ? 'T-' : 'T+') + '</em></div>' +
        '<table><thead><tr><th>Topic</th><th class="tb-who">Who</th><th>Time</th><th>Left</th><th>Status</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>';
    },

    focus: function (d, sec) {
      if (d.done) {
        return '<div class="v v-focus"><div class="fo-k is-done">Meeting complete</div>' +
          '<div class="fo-topic">' + MEETING_TITLE + '</div><div class="fo-clock">🎉</div>' +
          '<div class="fo-next">All ' + d.segs.length + ' topics covered in ' + Math.round(d.total / 60000) + ' minutes.</div></div>';
      }
      var nx = d.segs[d.i + 1];
      return '<div class="v v-focus"><div class="fo-k' + (d.idle ? '' : ' is-live') + '">' + (d.idle ? 'Ready' : 'Now') + '</div>' +
        '<div class="fo-person">' + esc(d.cur.person) + '</div>' +
        '<div class="fo-topic">' + esc(d.cur.topic) + '</div>' +
        '<div class="fo-clock' + (isLow(d) ? ' is-low' : '') + '">' + mmss(sec) + '</div>' +
        '<span class="pbar"><u></u></span>' +
        '<div class="fo-next">' + (nx ? 'Up next: <strong>' + esc((nx.person ? nx.person + ' — ' : '') + nx.topic) + '</strong>' : 'Last topic') + '</div></div>';
    },

    ring: function (d, sec) {
      var C = 2 * Math.PI * 80;
      var colors = { done: '#404040', now: 'rgba(255,102,0,.3)', next: '#0099CC' };
      var arc = function (start, len, color) {
        return '<circle cx="100" cy="100" r="80" fill="none" stroke="' + color + '" stroke-width="14" ' +
          'stroke-dasharray="' + len.toFixed(2) + ' ' + C.toFixed(2) + '" stroke-dashoffset="' + (-start).toFixed(2) + '" transform="rotate(-90 100 100)"/>';
      };
      var arcs = d.segs.map(function (s, k) {
        var c = statusOf(d, k);
        var a0 = (s.start / d.total) * C + 1.5;
        var len = Math.max(1, ((s.end - s.start) / d.total) * C - 3);
        return arc(a0, len, colors[c]) + (c === 'now' ? arc(a0, Math.max(0.01, len * d.cp), '#FF6600') : '');
      }).join('');
      return '<div class="v v-ring"><svg viewBox="0 0 200 200" aria-hidden="true">' + arcs +
        '<line class="rg-hand" x1="100" y1="9" x2="100" y2="31" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/></svg>' +
        '<div class="rg-c"><div class="rg-k">' + (d.done ? 'Complete' : (d.idle ? 'Ready' : 'Now') + ' ' + (d.i + 1) + ' of ' + d.segs.length) + '</div>' +
        '<div class="rg-topic">' + esc(d.done ? MEETING_TITLE : cut(d.cur.topic, 28)) + '</div>' +
        '<div class="rg-clock">' + mmss(sec) + '</div>' +
        '<div class="rg-sub">' + mmss(Math.floor((d.total - d.t) / 1000)) + ' left in meeting</div></div></div>';
    }
  };

  // ---------- rendering ----------
  function buildStructure(d) {
    el.strip.innerHTML = d.segs.map(function (s, k) {
      return '<i class="seg is-' + statusOf(d, k) + '" style="flex-grow:' + s.min + '"></i>';
    }).join('');

    // Rebuilding the list drops focus: put it back on the same row
    var active = document.activeElement;
    var focused = active && el.list.contains(active) ? active.getAttribute('data-jump') : null;
    el.list.innerHTML = d.segs.map(function (s, k) {
      var c = statusOf(d, k);
      return '<li class="is-' + c + '"><button type="button" data-jump="' + k + '"' +
        (c === 'now' ? ' aria-current="true"' : '') + '>' +
        '<span class="r-mark"></span><span class="r-text"><b>' + esc(s.topic) + '</b>' +
        (s.person ? '<span>' + esc(s.person) + '</span>' : '') + '</span>' +
        '<span class="r-min"' + (c === 'now' ? ' id="rNow"' : '') + '>' + s.min + ' min</span></button></li>';
    }).join('');
    if (focused !== null) {
      var again = el.list.querySelector('[data-jump="' + focused + '"]');
      if (again) again.focus();
    }
  }

  function render() {
    var d = derive();
    if (playing && d.done) {
      playing = false;
      elapsed = d.total;
      clearInterval(ticker);
      wakeLock(false);
    }
    var sec = Math.ceil(d.left / 1000);
    var state = d.done ? 'done' : playing ? 'run' : started ? 'pause' : 'ready';

    // Continuous progress goes through CSS variables every tick...
    var surfaces = [el.timer, el.stage, el.obs];
    for (var s = 0; s < surfaces.length; s++) {
      surfaces[s].style.setProperty('--p', d.p.toFixed(5));
      surfaces[s].style.setProperty('--cp', d.cp.toFixed(5));
    }

    // ...everything else only when the visible second or the state changes
    var key = [version, d.i, sec, state, view, el.obs.className].join('|');
    if (key === lastKey) return;
    lastKey = key;

    var n = d.segs.length;
    var totalMin = Math.round(d.total / 60000);
    var clockText = clock(sec);

    el.timer.setAttribute('data-state', state);
    el.state.textContent = STATE_LABEL[state];
    el.count.textContent = d.done ? n + (n === 1 ? ' topic' : ' topics') : 'Topic ' + (d.i + 1) + ' of ' + n;
    el.total.textContent = d.idle ? totalMin + ' min' : clock(Math.ceil((d.total - d.t) / 1000)) + ' left';
    el.topic.textContent = d.done ? 'Meeting complete' : d.cur.topic;
    el.person.textContent = d.done
      ? (n === 1 ? '1 topic' : 'All ' + n + ' topics') + ' covered in ' + totalMin + ' min'
      : d.cur.person;
    el.clock.textContent = clockText;
    el.clock.className = 'c-clock' + (clockText.length > 5 ? ' is-long' : '') + (isLow(d) ? ' is-low' : '');

    var playLabel = state === 'run' ? 'Pause' : state === 'done' ? 'Play again' : 'Play';
    el.play.setAttribute('aria-label', playLabel);
    el.barPlay.setAttribute('aria-label', playLabel);
    el.gPlay.textContent = playLabel;

    var struct = [version, d.i, d.done, d.idle].join('|');
    if (struct !== lastStruct) {
      lastStruct = struct;
      buildStructure(d);
    }
    var rowNow = $('rNow');
    if (rowNow) rowNow.textContent = d.done ? 'Done' : d.idle ? d.cur.min + ' min' : clock(sec);

    // Announce topic changes (not every second) to screen readers
    if (started && d.i !== lastIndex && !d.done) {
      if (lastIndex !== -1) el.live.textContent = 'Now: ' + d.cur.topic + ', ' + d.cur.min + (d.cur.min === 1 ? ' minute' : ' minutes');
      lastIndex = d.i;
    } else if (d.done && lastIndex !== -2) {
      el.live.textContent = 'Meeting complete';
      lastIndex = -2;
    }

    el.stage.innerHTML = VIEWS[view](d, sec);
    el.obs.innerHTML = VIEWS.overlay(d, sec);
    el.gRead.textContent = d.done ? 'Meeting complete' : d.cur.topic + ', ' + mmss(sec) + ' left';

    el.bar.setAttribute('data-state', state);
    el.barTopic.textContent = d.done ? 'Meeting complete' : d.cur.topic;
    el.barClock.textContent = clockText;

    document.title = started && !d.done ? clockText + ' ' + d.cur.topic + ' | AgendaClock' : baseTitle;
  }

  // ---------- builder ----------
  function updateEditorMeta() {
    var total = topics.reduce(function (sum, x) { return sum + clampMin(x.m); }, 0);
    el.eTotal.textContent = topics.length + (topics.length === 1 ? ' topic, ' : ' topics, ') + total + ' min';
    el.add.disabled = topics.length >= MAX_TOPICS;
  }
  function buildEditor() {
    el.rows.innerHTML = topics.map(function (x, k) {
      var n = k + 1;
      return '<li class="e-row" data-i="' + k + '">' +
        '<input class="e-topic" data-f="t" value="' + esc(x.t) + '" maxlength="80" placeholder="Topic ' + n + '" aria-label="Topic ' + n + '" autocomplete="off">' +
        '<input class="e-person" data-f="p" value="' + esc(x.p) + '" maxlength="40" placeholder="Who (optional)" aria-label="Person for topic ' + n + '" autocomplete="off">' +
        '<label class="e-min"><input data-f="m" type="number" inputmode="numeric" min="1" max="480" value="' + clampMin(x.m) + '" aria-label="Minutes for topic ' + n + '"><span>min</span></label>' +
        '<button type="button" class="e-del" data-del="' + k + '" aria-label="Remove topic ' + n + '"' + (topics.length < 2 ? ' disabled' : '') + '>' + X_ICON + '</button></li>';
    }).join('');
    updateEditorMeta();
  }
  function agendaChanged() {
    version++;
    saveDraft();
    updateEditorMeta();
    render();
  }
  function setEditing(on) {
    if (editing === on) return;
    editing = on;
    if (on) { buildEditor(); track('builder_open'); }
    el.editor.hidden = !on;
    el.list.hidden = on;
    el.edit.setAttribute('aria-expanded', on ? 'true' : 'false');
    el.edit.textContent = on ? 'Done' : 'Edit agenda';
  }
  function showNote(text, withUndo) {
    el.note.textContent = text;
    if (withUndo) {
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('data-act', 'undo');
      b.textContent = 'Undo';
      el.note.appendChild(document.createTextNode(' '));
      el.note.appendChild(b);
    }
    el.note.hidden = !text;
  }
  function toTimer() {
    el.timer.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }
  function loadPreset(key) {
    var preset = PRESETS[key];
    if (!preset) return;
    undoTopics = clone(topics);
    topics = clone(preset.topics);
    reset();
    if (editing) buildEditor();
    agendaChanged();
    var total = topics.reduce(function (sum, x) { return sum + x.m; }, 0);
    showNote('Loaded ' + preset.name + ', ' + total + ' min. Press play to start.', true);
    toTimer();
    track('template_load', { template: key });
  }

  el.rows.addEventListener('input', function (e) {
    var row = e.target.closest('.e-row');
    var field = e.target.getAttribute('data-f');
    if (!row || !field) return;
    topics[+row.getAttribute('data-i')][field] = e.target.value;
    agendaChanged();
  });
  // Minutes are clamped for the timer while typing; tidy the field once the user leaves it
  el.rows.addEventListener('change', function (e) {
    if (e.target.getAttribute('data-f') !== 'm') return;
    var row = e.target.closest('.e-row');
    var m = clampMin(e.target.value);
    topics[+row.getAttribute('data-i')].m = m;
    e.target.value = m;
    agendaChanged();
  });

  // ---------- events ----------
  var ACTIONS = {
    toggle: function () { if (playing) pause(); else play(); },
    next: next,
    reset: reset,
    edit: function () { setEditing(!editing); },
    add: function () {
      if (topics.length >= MAX_TOPICS) return;
      topics.push({ t: '', p: '', m: 5 });
      buildEditor();
      agendaChanged();
      var inputs = el.rows.querySelectorAll('.e-topic');
      inputs[inputs.length - 1].focus();
    },
    undo: function () {
      if (!undoTopics) return;
      topics = undoTopics;
      undoTopics = null;
      reset();
      if (editing) buildEditor();
      agendaChanged();
      showNote('', false);
    },
    try: function (btn) {
      track('try_click', { location: btn.getAttribute('data-src') || '' });
      play();
      setEditing(true);
      toTimer();
    }
  };

  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-act],[data-jump],[data-del],[data-preset],[data-view],[data-obs],[data-signin]');
    if (!t) return;
    if (t.hasAttribute('data-act')) {
      var fn = ACTIONS[t.getAttribute('data-act')];
      if (fn) fn(t);
    } else if (t.hasAttribute('data-jump')) {
      var d = derive();
      var seg = d.segs[+t.getAttribute('data-jump')];
      if (seg) seek(seg.start);
    } else if (t.hasAttribute('data-del')) {
      if (topics.length < 2) return;
      var idx = +t.getAttribute('data-del');
      topics.splice(idx, 1);
      buildEditor();
      agendaChanged();
      var dels = el.rows.querySelectorAll('.e-del');
      (dels[Math.min(idx, dels.length - 1)] || el.add).focus();
    } else if (t.hasAttribute('data-preset')) {
      loadPreset(t.getAttribute('data-preset'));
    } else if (t.hasAttribute('data-view')) {
      selectView(t, false);
    } else if (t.hasAttribute('data-obs')) {
      var transparent = t.getAttribute('data-obs') === 'transparent';
      var buttons = t.parentNode.querySelectorAll('[data-obs]');
      for (var i = 0; i < buttons.length; i++) buttons[i].setAttribute('aria-pressed', buttons[i] === t ? 'true' : 'false');
      el.obs.className = 'stage obs-stage' + (transparent ? ' is-transparent' : '');
      el.obsCap.textContent = transparent
        ? 'Transparent: your camera shows through wherever you see the checkerboard.'
        : 'Chroma blue: a Chroma Key filter in OBS removes this color.';
      render();
    } else if (t.hasAttribute('data-signin')) {
      track('signin_click', { location: t.getAttribute('data-signin') });
    }
  });

  // View tabs (roving tabindex + arrow keys, per the ARIA tabs pattern)
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.tab'));
  function selectView(tab, focus) {
    view = tab.getAttribute('data-view');
    tabs.forEach(function (x) {
      var on = x === tab;
      x.setAttribute('aria-selected', on ? 'true' : 'false');
      x.tabIndex = on ? 0 : -1;
    });
    el.stage.setAttribute('aria-labelledby', tab.id);
    el.cap.textContent = tab.querySelector('span').textContent;
    if (focus) tab.focus();
    render();
    track('view_switch', { view: view });
  }
  document.querySelector('.tabs').addEventListener('keydown', function (e) {
    var i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    var to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? i + 1
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? i - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    selectView(tabs[(to + tabs.length) % tabs.length], true);
  });

  // Sticky bar: only once the hero (and its calls to action) has scrolled away
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      el.bar.classList.toggle('on', !entries[0].isIntersecting);
    }).observe($('hero'));
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (playing) wakeLock(true);
    render();
  });

  render();
})();
