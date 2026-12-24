// Run: node test_sentences.js
const assert = require('node:assert');
const { build, parseVtt, toSentences, punctuate } = require('./sentences.js');

// Each word is [text, startMs]; every word becomes one auto-caption segment.
const auto = (words) => ({
  events: [{ tStartMs: 0, segs: words.map(([utf8, tOffsetMs]) => ({ utf8, tOffsetMs })) }, { tStartMs: 5, aAppend: 1, segs: [{ utf8: '\n' }] }],
});
const human = (lines) => ({ events: lines.map(([tStartMs, dDurationMs, utf8]) => ({ tStartMs, dDurationMs, segs: [{ utf8 }] })) });
const texts = (r) => r.sentences.map((s) => s.text);

// Human punctuation decides sentences (also mid-line); auto captions decide times.
let r = build(
  human([[0, 2000, '(Applause) Hello Mr. Smith. How'], [2000, 1500, 'are you? Fine.']]),
  auto([['hello', 500], [' mister', 800], [' smith', 1100], [' how', 2000], [' are', 2200], [' you', 2400], [' fine', 3500]]),
);
assert.deepStrictEqual(texts(r), ['Hello Mr. Smith.', 'How are you?', 'Fine.']);
assert.deepStrictEqual(r.sentences.map((s) => s.start), [440, 1940, 3440]);
assert.strictEqual(r.sentences[0].end, 1700); // "Smith." has faded before the next sentence
assert.deepStrictEqual([r.sentences[1].end, r.sentences[1].rawEnd], [2910, 2910]);
// Back to back: stop 150 ms before the next sentence.
const tight = build(null, auto([['Go', 0], [' now.', 400], [' Yes.', 700], [' Sir.', 1600]])).sentences[0];
assert.deepStrictEqual([tight.end, tight.rawEnd], [550, 700]);

// No punctuation: split on a pause, drop sound tags.
r = build(null, auto([['[Music]', 0], ['so', 1000], [' this', 1200], [' is', 1400], [' one', 1600], [' and', 3200], [' two', 3400]]));
assert.deepStrictEqual(texts(r), ['so this is one', 'and two']);

// No auto captions: fall back to line times.
r = build(human([[1000, 1000, 'One two.'], [5000, 1000, 'Three.']]), null);
assert.deepStrictEqual(r.sentences.map((s) => s.start), [940, 4940]);

// WebVTT: speaker labels, tags and empty cues are dropped. A reply too short to time by
// guessing stays with its neighbour in the same cue, but not across cues.
r = build(
  parseVtt('WEBVTT\r\n\r\n00:00:00.000 --> 00:00:02.000\r\n\r\n\r\n01:00:02.000 --> 01:00:04.320\r\nMAN: The R&amp;B <i>fat</i>\r\nis bad.\r\n\r\n01:00:05.000 --> 01:00:07.000\r\nWow.\r\nNo, it is not wow at all.\r\n\r\n01:00:07.000 --> 01:00:07.500\r\nYes.\r\n'),
  null,
);
assert.deepStrictEqual(texts(r), ['The R&B fat is bad.', 'Wow. No, it is not wow at all.', 'Yes.']);
assert.strictEqual(r.sentences[0].start, 3602000 - 60);

// Human captions that don't match the speech are ignored.
r = build(human([[0, 1000, 'Totally different words here.']]), auto([['the', 0], [' real', 200], [' speech', 400]]));
assert.deepStrictEqual(texts(r), ['the real speech']);

// Long run-ons are split, and no word is lost.
const many = Array.from({ length: 90 }, (_, i) => [`w${i}`, i * 300]);
r = build(null, auto(many));
assert.ok(r.sentences.every((s) => s.text.split(' ').length <= 25 && s.end > s.start));
assert.strictEqual(texts(r).join(' '), many.map((w) => w[0]).join(' '));

// AI punctuation: words the AI changed ("Ronin") keep the caption's word and timing,
// and the unfinished last sentence is left for the next chunk.
const plain = 'he killed her dad while he was roning oh yeah understandable yeah and she has got'.split(' ');
const words = plain.map((text, i) => ({ text, t: i * 250 }));
const reply = 'He killed her dad while he was Ronin.\nOh yeah, understandable.\n\nYeah.\nAnd she has got';
let ai = punctuate(words, reply, false);
assert.strictEqual(ai.length, 12);
while (ai.length < words.length) ai.push(null);
const s = toSentences(words, ai);
assert.deepStrictEqual(s.map((x) => x.text), ['He killed her dad while he was roning', 'Oh yeah, understandable.', 'Yeah.', 'and she has got']);
assert.strictEqual(s[1].start, 8 * 250 - 60);
assert.strictEqual(punctuate(words, reply, true).length, words.length);
assert.strictEqual(punctuate(words, 'Sorry, I cannot help with that.', true), null);

// Only captions without punctuation go to the AI.
assert.strictEqual(build(null, auto(many)).needsPunctuation, true);
assert.strictEqual(build(null, auto([['Hi.', 0], [' Bye.', 500]])).needsPunctuation, false);

assert.deepStrictEqual(build(null, null).sentences, []);
console.log('ok');
