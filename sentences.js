// Turns captions (YouTube json3, or WebVTT) into sentences: [{ start, end, rawEnd, text }], times in ms.
// Pure logic, no DOM. Tested by `node test_sentences.js`.
const PhraseLoop = (() => {
  // Calibration knobs. YouTube only gives word *starts*, so word ends are estimated.
  const LEAD_MS = 60; // start a little early so the first sound isn't clipped
  const TAIL_MS = 150; // let the last word ring out
  // Stop this long before the next sentence: YouTube stamps words a little late, so its
  // first sound leaks in otherwise. Tuned from manual fixes: with 0 the usual fix was -200;
  // with 200, 41 of 148 sentences were lengthened (mostly by 50) and none shortened.
  const BEFORE_NEXT_MS = 150;
  const PAUSE_MS = 600; // silence that ends a sentence when there is no punctuation
  const MAX_WORDS = 25; // longer sentences are split at their best pause or comma
  const MIN_GUESSED_MS = 1000; // shorter sentences need real word times, or they get clipped
  const MATCH_WINDOW_MS = 2500; // how far human captions may drift from the speech

  const ABBREV = /^(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|[a-z]|([a-z]\.)+[a-z])\.$/i;
  const CONJUNCTION = /^(and|but|so|because|or|which|when|if|that|then)$/i;

  const wordMs = (text) => 180 + 45 * text.length;
  const norm = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const endsSentence = (text) => /[.?!…]["'”’)\]]*$/.test(text) && !ABBREV.test(text);
  // "[Music]", "(Laughter)", "♪" and ">>" are not speech.
  const clean = (text) => text.replace(/\[[^\]]*\]|\([^)]*\)|♪|>>/g, ' ').replace(/\s+/g, ' ').trim();

  function autoWords(json) {
    const words = [];
    for (const e of json?.events ?? []) {
      if (!e.segs || e.aAppend) continue;
      for (const s of e.segs) {
        for (const text of clean(s.utf8 ?? '').split(' ')) {
          if (text) words.push({ text, t: e.tStartMs + (s.tOffsetMs ?? 0) });
        }
      }
    }
    return words.sort((a, b) => a.t - b.t);
  }

  // WebVTT in the same shape as YouTube's json3.
  function parseVtt(vtt) {
    const ms = (time) => Math.round(time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000);
    const events = [];
    for (const block of vtt.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
      const m = block.match(/([\d:.]+) --> ([\d:.]+).*\n([^]*)/);
      if (!m) continue;
      const text = m[3]
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/^[A-Z][A-Z .'-]+: /gm, ''); // "WOMAN: " is not speech
      const start = ms(m[1]);
      if (text.trim()) events.push({ tStartMs: start, dDurationMs: ms(m[2]) - start, segs: [{ utf8: text }] });
    }
    return { events };
  }

  // Human captions only have line times, so spread each line's words across it by length.
  function humanWords(json) {
    const lines = (json?.events ?? []).filter((e) => e.segs);
    // Clean the joined text: "(Laughter and\napplause)" can span lines.
    const chars = lines.flatMap((e, cue) => {
      const line = e.segs.map((s) => s.utf8 ?? '').join('').replace(/\s/g, ' ') + ' ';
      return [...line].map((c, i) => ({ c, t: e.tStartMs + ((e.dDurationMs ?? 0) * i) / line.length, cue }));
    });
    const text = chars
      .map((x) => x.c[0])
      .join('')
      .replace(/\[[^\]]{0,80}\]|\([^)]{0,80}\)|♪|>>/g, (m) => ' '.repeat(m.length));
    return [...text.matchAll(/\S+/g)]
      .map((m) => ({ text: m[0], t: chars[m.index].t, cue: chars[m.index].cue }))
      .filter((w) => norm(w.text) || endsSentence(w.text));
  }

  // Longest common subsequence between the two word lists, limited to nearby times.
  // Returns, for each human word, the index of its auto word or -1.
  function align(human, auto) {
    const byWord = new Map();
    auto.forEach((w, i) => {
      const key = norm(w.text);
      if (!byWord.has(key)) byWord.set(key, []);
      byWord.get(key).push(i);
    });
    const tails = []; // tails[k] = chain of length k+1 that ends earliest
    human.forEach((w, h) => {
      const near = (byWord.get(norm(w.text)) ?? []).filter((i) => Math.abs(auto[i].t - w.t) <= MATCH_WINDOW_MS);
      for (const a of near.reverse()) {
        let lo = 0;
        let hi = tails.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (tails[mid].a < a) lo = mid + 1;
          else hi = mid;
        }
        tails[lo] = { a, h, prev: tails[lo - 1] };
      }
    });
    const match = new Array(human.length).fill(-1);
    for (let n = tails.at(-1); n; n = n.prev) match[n.h] = n.a;
    return match;
  }

  // Human text with speech-accurate times where the two tracks agree.
  function mergeWords(human, auto) {
    const match = align(human, auto);
    const hits = match.filter((i) => i >= 0).length;
    if (hits < human.length / 2) return { words: human, aligned: false };
    const words = human.map((w, i) => ({ text: w.text, t: match[i] >= 0 ? auto[match[i]].t : null }));
    let prev = -1;
    for (let i = 0; i <= words.length; i++) {
      if (i < words.length && words[i].t === null) continue;
      // Fill the unmatched words between two matched ones evenly.
      const from = prev >= 0 ? words[prev].t : null;
      const to = i < words.length ? words[i].t : null;
      for (let j = prev + 1; j < i; j++) {
        if (from !== null && to !== null) words[j].t = from + ((to - from) * (j - prev)) / (i - prev);
        else if (to !== null) words[j].t = Math.min(human[j].t, to);
        else words[j].t = Math.max(human[j].t, from);
      }
      prev = i;
    }
    return { words, aligned: true };
  }

  const gapAfter = (words, i) => words[i + 1].t - words[i].t - wordMs(words[i].text);

  function splitLong(words) {
    if (words.length <= MAX_WORDS) return [words];
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 3; i < words.length - 4; i++) {
      const score =
        gapAfter(words, i) +
        (/[,;:—–-]$/.test(words[i].text) ? 400 : 0) +
        (CONJUNCTION.test(words[i + 1].text) ? 150 : 0);
      if (score > bestScore) [best, bestScore] = [i + 1, score];
    }
    return [...splitLong(words.slice(0, best)), ...splitLong(words.slice(best))];
  }

  const isPunctuated = (words) => words.filter((w) => endsSentence(w.text)).length >= words.length / 60;

  // Uses AI output only to decide punctuation and sentence breaks: the words are matched
  // back to the captions, so invented or dropped words can't shift the timing.
  // Returns one string per word, with a trailing "\n" where a sentence ends, or null if
  // the text doesn't match. Unless `final`, the last sentence is left out because the
  // chunk may have cut it off; the result is then shorter than `words`.
  function punctuate(words, aiText, final) {
    const tokens = [];
    for (const line of aiText.split('\n')) {
      for (const text of line.split(/\s+/)) {
        if (norm(text)) tokens.push({ text, t: 0, ends: endsSentence(text) });
      }
      if (tokens.length) tokens.at(-1).ends = true;
    }
    const match = align(tokens, words.map((w) => ({ text: w.text, t: 0 })));
    if (match.filter((i) => i >= 0).length < words.length * 0.8) return null;
    const out = words.map((w) => w.text);
    match.forEach((i, k) => {
      if (i >= 0) out[i] = tokens[k].text;
    });
    let nextMatch = words.length;
    for (let k = tokens.length - 1; k >= 0; k--) {
      // An ending on a word the AI changed goes just before the next word it kept.
      const at = match[k] >= 0 ? match[k] : nextMatch - 1;
      if (tokens[k].ends && at >= 0 && !out[at].endsWith('\n')) out[at] += '\n';
      if (match[k] >= 0) nextMatch = match[k];
    }
    if (final) return out;
    const lastEnd = out.findLastIndex((s, i) => i < out.length - 1 && s.endsWith('\n'));
    return lastEnd < 0 ? out : out.slice(0, lastEnd + 1);
  }

  // Inside one human caption the times are guesses, too rough to cut out "Wow." alone: keep
  // it with its neighbour. Words timed by auto captions have no `cue`, so they are unaffected.
  function joinShort(groups) {
    const isShort = (g, next) => (next?.[0].t ?? Infinity) - g[0].t < MIN_GUESSED_MS;
    const out = [];
    groups.forEach((g, i) => {
      const prev = out.at(-1);
      const cue = prev?.at(-1).cue;
      if (cue !== undefined && cue === g[0].cue && (isShort(prev, g) || isShort(g, groups[i + 1]))) prev.push(...g);
      else out.push([...g]);
    });
    return out;
  }

  // `ai` has punctuate() output per word, or null where the AI hasn't been yet.
  function group(words, ai) {
    const punctuated = isPunctuated(words);
    const groups = [];
    let cur = [];
    words.forEach((w, i) => {
      cur.push(ai?.[i] ? { ...w, text: ai[i].trimEnd() } : w);
      if (i === words.length - 1) return;
      const gap = gapAfter(words, i);
      let cut;
      if (ai && !ai[i] !== !ai[i + 1]) cut = true; // edge of the part the AI has done
      else if (ai?.[i]) cut = ai[i].endsWith('\n');
      else if (punctuated) cut = endsSentence(w.text);
      // Without punctuation, ignore short hesitations right after a sentence starts.
      else cut = gap > 1500 || (gap > PAUSE_MS && cur.length >= 4);
      if (cut) {
        groups.push(cur);
        cur = [];
      }
    });
    if (cur.length) groups.push(cur);
    return joinShort(groups).flatMap(splitLong);
  }

  function toSentences(words, ai) {
    const groups = group(words, ai);
    return groups.map((g, i) => {
      const last = g.at(-1);
      const next = groups[i + 1]?.[0].t ?? Infinity;
      const start = Math.max(0, g[0].t - LEAD_MS);
      const wordEnd = last.t + wordMs(last.text) + TAIL_MS;
      const endAt = (limit) => Math.round(Math.max(Math.min(limit, wordEnd), start + 300));
      // rawEnd ignores BEFORE_NEXT_MS: manual changes saved by old versions are relative to it.
      return { start: Math.round(start), end: endAt(next - BEFORE_NEXT_MS), rawEnd: endAt(next), text: g.map((w) => w.text).join(' ') };
    });
  }

  // Either track may be null.
  function build(humanJson, autoJson) {
    const human = humanWords(humanJson);
    const auto = autoWords(autoJson);
    let words = human;
    let source = 'human captions, approximate timing';
    if (auto.length) {
      const merged = human.length ? mergeWords(human, auto) : null;
      if (merged?.aligned) [words, source] = [merged.words, 'human captions + word timing'];
      else [words, source] = [auto, 'auto captions'];
    }
    return { words, source, sentences: toSentences(words), needsPunctuation: words.length > 0 && !isPunctuated(words) };
  }

  return { build, parseVtt, toSentences, punctuate };
})();

if (typeof module !== 'undefined') module.exports = PhraseLoop;
