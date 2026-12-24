// Runs in the page's own context because it needs the YouTube player's API.
(() => {
  const NUDGE_MS = 50;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // What differs between sites. captions() returns [human, auto] in YouTube's json3 shape,
  // or nothing after setting a status. mount() puts the panel on the page.
  const youtube = {
    name: 'YouTube',
    player: () => document.getElementById('movie_player'),
    videoId: () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null),
    adShowing: () => !!$player()?.classList.contains('ad-showing'),
    captions: youtubeCaptions,
    mount(panel) {
      const below = document.querySelector('ytd-watch-flexy #below');
      if (below && panel.parentElement !== below) below.prepend(panel);
    },
  };
  let iviewSeconds = Infinity; // length of the episode itself
  const iview = {
    name: 'iview',
    player: () => document.querySelector('[data-component="MediaPlayerContainer"]'),
    videoId: () => location.pathname.match(/^\/video\/([^/]+)/)?.[1] ?? null,
    // Promos and the rating card play in the same <video>, and only their length gives them
    // away. Also true (so nothing plays) while there is no video yet.
    adShowing: () => !($video()?.duration > iviewSeconds * 0.9),
    captions: iviewCaptions,
    focus: () => document.querySelector('[data-component="PlayerOverlay"]')?.focus(), // its own shortcuts (K, F, arrows) only work in there
    mount(panel) {
      const page = $player()?.parentElement;
      // Must stay last: iview adds a new player after it when the episode changes.
      if (page && page.lastElementChild !== panel) page.append(panel);
    },
  };
  const site = location.hostname === 'iview.abc.net.au' ? iview : youtube;
  const $player = site.player;
  const $video = () => $player()?.querySelector('video');
  const adShowing = site.adShowing;
  const urlVideoId = site.videoId;

  // Saved data can be damaged or storage full; neither may stop the extension.
  function read(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch (e) {
      console.warn('[phrase-loop] ignoring damaged data in', key, e);
      return null;
    }
  }
  function save(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      console.warn('[phrase-loop] could not save', key, e);
      return false;
    }
  }

  let videoId = null;
  let sentences = [];
  // Saved per video: original start ms -> { start, end, rawEnd }, or [startDelta, endDelta]
  // from versions before 0.3.2.
  let edits = {};
  let cur = 0;
  let looping = false;
  let stopAt = null; // when not looping, S plays one sentence and pauses here (ms)
  let seekTarget = null; // seconds; tells our own seeks apart from the user's
  let status = '';
  // hideNext: every sentence starts with its text hidden. shown: used when hideNext is off.
  const settings = {
    hideNext: true,
    hideYouTube: true,
    shown: true,
    ...read('phrase-loop-settings'),
  };
  let revealed = null; // start ms of the one sentence revealed while hideNext is on
  let loadCount = 0; // lets work from an earlier load notice it is outdated
  let saveFailed = false;
  // False for a moment after moving to another video, until load() has run.
  const onThisVideo = () => videoId !== null && urlVideoId() === videoId;

  // ── Captions ──────────────────────────────────────────────────────────────
  // A direct request works in some sessions, but returns an empty body if sent too early
  // in the page load. Other sessions always need a token ("pot") made by the player: then
  // we make the player request a caption and reuse that URL's parameters.
  const tokenUrls = new Map(); // video id -> URL
  new PerformanceObserver((list) => {
    for (const { name } of list.getEntries()) {
      if (!name.includes('/api/timedtext')) continue;
      const url = new URL(name);
      if (url.searchParams.has('pot')) tokenUrls.set(url.searchParams.get('v'), url);
    }
  }).observe({ type: 'resource', buffered: true });

  async function until(check, outdated, timeoutMs) {
    for (const t0 = Date.now(); Date.now() - t0 < timeoutMs; await sleep(200)) {
      if (outdated()) return null;
      const value = check();
      if (value) return value;
    }
    return null;
  }

  function requestCaptions(track) {
    const p = $player();
    p.loadModule('captions');
    p.setOption('captions', 'track', {}); // re-selecting the same track sends no request
    p.setOption('captions', 'track', { languageCode: track.languageCode, kind: track.kind ?? '', vssId: track.vssId });
  }

  async function fetchTrack(track, tokenUrl) {
    if (!track) return null;
    const url = new URL(track.baseUrl, location.origin);
    for (const [k, v] of tokenUrl?.searchParams ?? []) {
      // Don't let the other track's identity leak into this one.
      if (!url.searchParams.has(k) && !['kind', 'name', 'lang', 'tlang'].includes(k)) url.searchParams.set(k, v);
    }
    url.searchParams.set('fmt', 'json3');
    const text = await fetch(url).then((r) => (r.ok ? r.text() : ''), () => '');
    return text ? JSON.parse(text) : null;
  }

  // Null while the player has no caption list for this video.
  function englishTracks(id) {
    const response = $player()?.getPlayerResponse?.();
    const all = response?.videoDetails?.videoId === id && response.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!all) return null;
    const tracks = all.filter((t) => /^en\b/.test(t.languageCode));
    return { human: tracks.find((t) => t.kind !== 'asr'), auto: tracks.find((t) => t.kind === 'asr') };
  }

  async function fetchCaptions(id, { human, auto }, outdated) {
    let asked = false;
    let turnOffAfter = false;
    let got = [null, null];
    for (let tries = 0; tries < 30 && !outdated(); ) {
      // The player can restart while the page loads. It then has no caption list for a
      // few seconds and later a fresh one, so keep the last list we saw.
      const now = englishTracks(id);
      if (now?.human || now?.auto) ({ human, auto } = now);
      const tokenUrl = tokenUrls.get(id);
      got = await Promise.all([fetchTrack(human, tokenUrl), fetchTrack(auto, tokenUrl)]);
      if (outdated() || ((got[0] || !human) && (got[1] || !auto))) break;
      if (adShowing()) {
        setStatus('Waiting for the ad to finish…'); // no caption requests during ads
      } else {
        setStatus('Loading captions…');
        // Not at once: it makes the captions flicker, and a direct request usually works
        // within a try or two. When it doesn't, more waiting doesn't help.
        if (++tries >= 4 && !asked && englishTracks(id)) {
          asked = true;
          turnOffAfter = !$player().isSubtitlesOn?.();
          requestCaptions(human ?? auto);
        }
      }
      await sleep(1000);
    }
    // Leave captions as we found them, even if the user has moved on. Unloading the captions
    // module is not enough: YouTube remembers "on" and applies it to the next video.
    if (turnOffAfter && $player()?.isSubtitlesOn?.()) $player().toggleSubtitles();
    return got;
  }

  async function youtubeCaptions(id, outdated) {
    const response = await until(() => {
      const r = $player()?.getPlayerResponse?.();
      return r?.videoDetails?.videoId === id && r;
    }, outdated, 30000);
    if (outdated()) return;
    if (!response) {
      const reason = $player()?.getPlayerResponse?.()?.playabilityStatus?.reason;
      return setStatus(reason ? `YouTube says: ${reason}` : 'The YouTube player did not load.', true);
    }
    // The caption list can arrive after the rest of the response.
    const tracks = await until(() => englishTracks(id), outdated, 10000);
    if (outdated()) return;
    if (!tracks?.human && !tracks?.auto) return setStatus('No English captions on this video.', true);
    return fetchCaptions(id, tracks, outdated);
  }

  async function iviewCaptions(id, outdated) {
    iviewSeconds = Infinity;
    const get = async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${r.status} from ${url}`);
      return r;
    };
    const video = await get(`https://api.iview.abc.net.au/v3/video/${id}`).then((r) => r.json());
    if (outdated()) return;
    const url = video._embedded?.playlist?.find((p) => p.captions?.['src-vtt'])?.captions['src-vtt'];
    if (!url) return setStatus('No captions on this video.', true);
    const vtt = await get(url).then((r) => r.text());
    if (outdated()) return;
    iviewSeconds = video.duration;
    return [PhraseLoop.parseVtt(vtt), null];
  }

  async function load() {
    const id = urlVideoId();
    if (id === videoId) return;
    videoId = id;
    const run = ++loadCount;
    const outdated = () => run !== loadCount;
    sentences = [];
    saveFailed = false;
    cur = 0;
    looping = false;
    stopAt = seekTarget = revealed = null;
    if (!id) return render();
    setStatus('Loading captions…');
    try {
      const tracks = await site.captions(id, outdated);
      if (outdated() || !tracks) return;
      const [humanJson, autoJson] = tracks;
      if (!humanJson && !autoJson) return setStatus(`${site.name} did not send captions.`, true);
      const built = PhraseLoop.build(humanJson, autoJson);
      if (!built.sentences.length) return setStatus('The captions came back empty.', true);
      edits = read(`phrase-loop:${id}`) ?? {};
      sentences = built.sentences;
      cur = indexAt(($video()?.currentTime ?? 0) * 1000);
      setStatus(built.source);
      if (built.needsPunctuation) await addPunctuation(id, built.words, outdated);
    } catch (e) {
      console.error('[phrase-loop]', e);
      if (outdated()) return;
      if (sentences.length) setStatus('auto captions, split at pauses (the on-device AI failed)', true);
      else setStatus('Could not load captions. Details are in the console.', true);
    }
  }

  // ── On-device AI ──────────────────────────────────────────────────────────
  // Auto captions often have no punctuation. Chrome's built-in model adds it, a chunk at a
  // time from the current position, and the result is saved per video.
  const AI_OPTIONS = {
    expectedInputs: [{ type: 'text', languages: ['en'] }],
    expectedOutputs: [{ type: 'text', languages: ['en'] }],
    initialPrompts: [
      {
        role: 'system',
        content:
          'You restore punctuation in speech transcripts. Copy every word of the transcript exactly, in order. Add punctuation and put each sentence on its own line. When the speaker changes, start a new line. Short replies such as "Yes sir, I do." or "Oh yeah?" are their own sentences. Never add, remove, correct or explain words.',
      },
      {
        role: 'user',
        content:
          'so are you coming tonight yeah I think so what time does it start eight okay great well I will see you there then',
      },
      {
        role: 'assistant',
        content:
          'So are you coming tonight?\nYeah, I think so.\nWhat time does it start?\nEight.\nOkay, great.\nWell, I will see you there then.',
      },
    ],
  };

  async function addPunctuation(id, words, outdated) {
    const key = `phrase-loop-ai:${id}`;
    const saved = read(key);
    const ai = saved?.length === words.length ? saved : new Array(words.length).fill(null);
    const show = () => {
      setSentences(PhraseLoop.toSentences(words, ai));
      const done = ai.filter(Boolean).length / ai.length;
      setStatus(done === 1 ? 'auto captions + on-device AI' : `on-device AI is splitting sentences, ${Math.floor(done * 100)}%`);
    };
    show();
    if (!ai.includes(null)) return;
    if (typeof LanguageModel === 'undefined' || (await LanguageModel.availability(AI_OPTIONS)) !== 'available') {
      if (!outdated()) setStatus('auto captions, split at pauses (on-device AI is not available)');
      return;
    }
    const session = await LanguageModel.create(AI_OPTIONS);
    try {
      for (let size = 50; !outdated() && ai.includes(null); size = 100) {
        // Next unfinished part from where the user is; earlier parts come last.
        const here = words.findIndex((w) => w.t >= sentences[cur].start);
        let from = ai.indexOf(null, Math.max(0, here));
        if (from < 0) from = ai.indexOf(null);
        let to = from;
        while (to < words.length && to < from + size && !ai[to]) to++;
        const chunk = words.slice(from, to);
        const chat = await session.clone(); // a fresh context for every chunk
        let text;
        try {
          text = await chat.prompt(chunk.map((w) => w.text).join(' '));
        } finally {
          chat.destroy();
        }
        if (outdated()) return;
        const final = to === words.length || !!ai[to];
        // If the model went off script, keep this chunk's pause-based sentences.
        const result =
          PhraseLoop.punctuate(chunk, text, final) ??
          PhraseLoop.toSentences(chunk).flatMap((s) => (s.text + '\n').split(' '));
        result.forEach((s, i) => (ai[from + i] = s));
        // ponytail: never evicted, about 10 KB per video; move to IndexedDB if it fills up
        save(key, ai);
        show();
      }
    } finally {
      session.destroy();
    }
  }

  // Swap in better sentences without losing the one being practised.
  function setSentences(next) {
    const start = sentences[cur]?.start;
    sentences = next;
    const now = ($video()?.currentTime ?? 0) * 1000;
    const same = next.findIndex((s) => s.start === start);
    cur = same >= 0 ? same : indexAt(now);
    if (stopAt === null) return;
    // Playing once: stop at the new end, or finish the new sentence we are already in.
    if (now >= bounds(cur).end) cur = indexAt(now);
    stopAt = bounds(cur).end;
  }

  function retry() {
    videoId = null;
    load();
  }

  // ── Playback ──────────────────────────────────────────────────────────────
  function bounds(i) {
    const s = sentences[i];
    const e = edits[s.start];
    if (Array.isArray(e)) return { start: s.start + e[0], end: s.rawEnd + e[1] };
    const start = Number.isFinite(e?.start) ? e.start : s.start;
    // If the AI has since given this sentence a different end, only the start still applies.
    const end = e?.rawEnd === s.rawEnd && Number.isFinite(e.end) ? e.end : s.end;
    return end - start >= 200 ? { start, end } : { start: s.start, end: s.end };
  }

  function indexAt(ms) {
    let i = 0;
    while (i + 1 < sentences.length && bounds(i + 1).start <= ms) i++;
    return i;
  }

  function seek(ms) {
    seekTarget = ms / 1000;
    $video().currentTime = seekTarget;
  }

  function play(i, fromMs) {
    if (!sentences[i] || !onThisVideo() || adShowing()) return;
    cur = i;
    const { start, end } = bounds(i);
    stopAt = looping ? null : end;
    seek(fromMs ?? start);
    $video().play().catch(() => {});
    render();
  }

  function toggleLoop() {
    looping = !looping;
    stopAt = null;
    if (looping) play(cur);
    else render();
  }

  const captionVisible = () => (settings.hideNext ? revealed === sentences[cur]?.start : settings.shown);

  function toggleCaption() {
    if (settings.hideNext) revealed = captionVisible() ? null : sentences[cur].start;
    else changeSetting('shown', !settings.shown);
    render();
  }

  function changeSetting(name, value) {
    settings[name] = value;
    if (!save('phrase-loop-settings', settings)) saveFailed = true;
    render();
  }

  function nudge(which, delta) {
    if (!onThisVideo()) return;
    const s = sentences[cur];
    const b = bounds(cur);
    b[which] += delta;
    if (b.start < 0 || b.end - b.start < 200) return;
    if (b.start === s.start && b.end === s.end) delete edits[s.start];
    else edits[s.start] = { ...b, rawEnd: s.rawEnd };
    saveFailed = !save(`phrase-loop:${videoId}`, edits);
    // Play the edge that changed, so it can be judged by ear.
    play(cur, which === 'start' ? b.start : Math.max(b.start, b.end - 1000));
  }

  setInterval(() => {
    if (!sentences.length || !onThisVideo()) return;
    const v = $video();
    if (!v || adShowing()) return;
    const ms = v.currentTime * 1000;
    const { start, end: sentenceEnd } = bounds(cur);
    const progress = Math.min(1, Math.max(0, (ms - start) / (sentenceEnd - start)));
    ui.progress.style.transform = `scaleX(${progress})`;
    if (v.paused || v.seeking) return;
    // Stop short of the video's end, or the site autoplays the next one.
    const videoEnd = v.duration * 1000;
    const latest = Math.max(videoEnd - 150, (start + videoEnd) / 2);
    if (looping) {
      if (ms >= Math.min(sentenceEnd, latest)) seek(start);
    } else if (stopAt !== null) {
      if (ms >= Math.min(stopAt, latest)) {
        stopAt = null;
        v.pause();
      }
    } else {
      const i = indexAt(ms);
      if (i !== cur) {
        cur = i;
        render();
      }
    }
  }, 10);

  // The user dragged the progress bar or pressed an arrow key: follow them.
  document.addEventListener(
    'seeking',
    (e) => {
      if (!sentences.length || !onThisVideo() || e.target !== $video() || adShowing()) return;
      if (seekTarget !== null && Math.abs(e.target.currentTime - seekTarget) < 0.05) return;
      seekTarget = stopAt = null;
      cur = indexAt(e.target.currentTime * 1000);
      render();
    },
    true,
  );

  // ── Controls ──────────────────────────────────────────────────────────────
  const actions = {
    KeyA: () => play(Math.max(0, cur - 1)),
    KeyS: () => {
      looping = false;
      play(cur);
    },
    KeyD: () => play(Math.min(sentences.length - 1, cur + 1)),
    KeyQ: toggleLoop,
    KeyW: toggleCaption,
    KeyZ: (shift) => nudge(shift ? 'end' : 'start', -NUDGE_MS),
    KeyX: (shift) => nudge(shift ? 'end' : 'start', NUDGE_MS),
  };

  window.addEventListener(
    'keydown',
    (e) => {
      const action = actions[e.code];
      if (!action || !sentences.length || !onThisVideo() || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const el = e.composedPath()[0];
      if (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat || e.code === 'KeyZ' || e.code === 'KeyX') action(e.shiftKey);
    },
    true,
  );

  // ── Panel ─────────────────────────────────────────────────────────────────
  // Built without innerHTML: YouTube's Trusted Types policy blocks it.
  function h(tag, props = {}, ...children) {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
  }
  // After a mouse click, give focus back so Space and the shortcuts still reach the video.
  const releaseFocus = (e) => {
    if (e.detail > 0) {
      e.currentTarget.blur(); // braces matter: returning false cancels the click
      site.focus?.();
    }
  };
  const button = (title, onclick, ...children) =>
    h(
      'button',
      {
        type: 'button',
        title,
        onclick: (e) => {
          onclick();
          releaseFocus(e);
        },
      },
      ...children,
    );

  const ICONS = {
    prev: 'M18 6v12l-9-6zM6 6v12',
    replay: 'M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5',
    next: 'M6 6v12l9-6zM18 6v12',
    loop: 'M17 3l3.5 3.5L17 10M20 6.5H7a4 4 0 0 0-4 4v.5M7 21l-3.5-3.5L7 14M4 17.5h13a4 4 0 0 0 4-4V13',
    caption: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM7 15h6M16 15h1',
    minus: 'M6 12h12',
    plus: 'M6 12h12M12 6v12',
    chevron: 'M6 9l6 6 6-6',
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  const span = (className, textContent) => h('span', { className, textContent });
  const action = (name, label, key, title, onclick) => button(title, onclick, icon(name), label, h('kbd', { textContent: key }));

  function trimmer(which, label, keys) {
    const step = (name, sign, words, key) => {
      const b = button(`${label} ${NUDGE_MS} ms ${words} (${key})`, () => nudge(which, sign * NUDGE_MS), icon(name));
      b.ariaLabel = `${label} ${NUDGE_MS} milliseconds ${words}`;
      return b;
    };
    return h('span', { className: 'pl-trim' }, label, step('minus', -1, 'earlier', keys[0]), step('plus', 1, 'later', keys[1]));
  }

  function checkbox(name, label) {
    const input = h('input', {
      type: 'checkbox',
      checked: settings[name],
      onclick: releaseFocus,
      onchange: () => changeSetting(name, input.checked),
    });
    return h('label', {}, input, label);
  }

  let ui = null;
  let listed = null; // the sentences array the list was built from

  function createUi() {
    const captionText = h('span');
    // Let the words be selected (for a dictionary) without the click pausing the video.
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) {
      captionText.addEventListener(type, (e) => e.stopPropagation());
    }
    const caption = h('div', { id: 'phrase-loop-caption' }, h('p', {}, captionText));

    const progress = h('div', { className: 'pl-progress' });
    const loop = action('loop', 'Loop', 'Q', 'Loop this sentence', toggleLoop);
    const show = action('caption', 'Caption', 'W', 'Show or hide the caption', toggleCaption);
    const position = span('pl-position', '');
    const list = h('div', { className: 'pl-list', id: 'phrase-loop-list', hidden: true });
    const listToggle = button('Show or hide the sentence list', () => {
      list.hidden = !list.hidden;
      listToggle.ariaExpanded = String(!list.hidden);
      scrollToCurrent();
    }, icon('chevron'), 'Sentences');
    listToggle.ariaExpanded = 'false';
    listToggle.setAttribute('aria-controls', list.id);

    const ready = h(
      'div',
      {},
      h('div', { className: 'pl-track' }, progress),
      h(
        'div',
        { className: 'pl-main' },
        action('prev', 'Previous', 'A', 'Previous sentence', () => actions.KeyA()),
        action('replay', 'Replay', 'S', 'Play this sentence once', () => actions.KeyS()),
        action('next', 'Next', 'D', 'Next sentence', () => actions.KeyD()),
        h('span', { className: 'pl-gap' }),
        loop,
        show,
      ),
      h(
        'div',
        { className: 'pl-details' },
        position,
        trimmer('start', 'Start', ['Z', 'X']),
        trimmer('end', 'End', ['Shift+Z', 'Shift+X']),
      ),
      h(
        'div',
        { className: 'pl-footer' },
        listToggle,
        checkbox('hideNext', 'Start each sentence hidden'),
        checkbox('hideYouTube', `Hide ${site.name} captions`),
      ),
      list,
    );
    const info = h('span', { role: 'status' });
    const retryButton = button('Load captions again', retry, 'Retry');
    const root = h('section', { id: 'phrase-loop', ariaLabel: 'Phrase Loop' }, ready, h('div', { className: 'pl-status' }, info, retryButton));
    return { root, caption, captionText, progress, loop, show, position, list, ready, info, retryButton };
  }

  function listRow(s, i) {
    return button('', () => play(i), span('pl-time', clock(s.start)), span('pl-words', s.text));
  }

  function scrollToCurrent() {
    const row = ui.list.children[cur];
    // Not scrollIntoView: that would scroll the whole page away from the video.
    if (!ui.list.hidden && row) ui.list.scrollTop = row.offsetTop - ui.list.clientHeight / 2;
  }

  const clock = (ms) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, '0')}`;

  let canRetry = false;
  function setStatus(message, retryable = false) {
    status = message;
    canRetry = retryable;
    render();
  }

  function render() {
    ui ??= createUi();
    const ready = sentences.length > 0;
    ui.root.hidden = !videoId;
    ui.ready.hidden = !ready;
    ui.info.textContent = saveFailed ? 'Browser storage is full. This change will be lost when you reload.' : status;
    ui.retryButton.hidden = !canRetry;
    // Without our caption, leave the site's alone.
    document.documentElement.classList.toggle('phrase-loop-hides-captions', ready && settings.hideYouTube);
    if (!ready) {
      ui.caption.hidden = true;
      return;
    }
    if (listed !== sentences) {
      listed = sentences;
      ui.list.replaceChildren(...sentences.map(listRow));
    }
    const { start, end } = bounds(cur);
    if (revealed !== sentences[cur].start) revealed = null; // hidden again when we come back
    const visible = captionVisible();
    ui.caption.hidden = !visible;
    ui.captionText.textContent = sentences[cur].text;
    ui.show.ariaPressed = String(visible);
    ui.loop.ariaPressed = String(looping);
    ui.position.textContent = `${cur + 1} of ${sentences.length}, ${clock(start)} to ${clock(end)}${start !== sentences[cur].start || end !== sentences[cur].end ? ' (adjusted)' : ''}`;
    ui.list.classList.toggle('pl-masked', settings.hideNext || !visible);
    ui.list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    ui.list.children[cur].setAttribute('aria-current', 'true');
    ui.list.children[cur].classList.toggle('pl-open', visible);
    ui.list.querySelector('.pl-open:not([aria-current])')?.classList.remove('pl-open');
    scrollToCurrent();
  }

  // The site builds the page late and may rebuild it, so keep the panel attached
  // and notice video changes here too.
  setInterval(() => {
    if (urlVideoId() !== videoId) load();
    if (ui) site.mount(ui.root);
    const player = $player(); // inside the player, so it also shows in fullscreen
    if (ui && player && ui.caption.parentElement !== player) player.append(ui.caption);
  }, 500);
})();
