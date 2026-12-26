'use strict';

// Text-to-speech over the Realtime API, against the fake OpenAI server.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeOpenAI } = require('./fake_openai');
const { createOpenAIProvider } = require('..');
const { createRealtimeSpeaker, pcmToWav, realtimeURL, similarity, READ_ALOUD_RULES } = require('../providers/openai_realtime');

// 0.25 s of 24 kHz 16-bit "audio"
const PCM = Buffer.alloc(12000);
for (let i = 0; i < PCM.length; i += 2) PCM.writeInt16LE(Math.round(Math.sin(i / 15) * 9000), i);

/** Audio that encodes the sentence, so crossed wires between sentences show up. */
const audioFor = ({ input }) => {
  const b = Buffer.from(`<${input}>`, 'utf8');
  return b.length % 2 ? Buffer.concat([b, Buffer.from(' ')]) : b;
};

/** The sentence back out of audioFor() audio. */
const said = (buf) => String(buf).trimEnd();

async function collect(iterable) {
  const out = [];
  for await (const c of iterable) out.push(c);
  return Buffer.concat(out);
}

async function waitUntil(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup(t, fakeOpts = {}, speakerOpts = {}) {
  const api = await startFakeOpenAI({ speech: PCM, ...fakeOpts });
  const logs = [];
  const speaker = createRealtimeSpeaker({
    baseURL: api.baseURL,
    apiKey: api.apiKey,
    model: 'gpt-realtime-2.1-mini',
    voice: 'marin',
    style: 'Speak warmly.',
    reasoningEffort: 'minimal',
    log: (stage, turn, msg, level) => logs.push({ stage, msg, level }),
    ...speakerOpts,
  });
  t.after(async () => {
    speaker.close();
    await api.close();
  });
  return { api, speaker, logs };
}

test('realtime TTS: streams the PCM and sets the session up for reading aloud', async (t) => {
  const { api, speaker } = await setup(t);
  const audio = await collect(speaker.stream('好的，加了珍珠奶茶（少冰）。'));
  assert.ok(audio.equals(PCM), 'audio comes through byte for byte');

  const rt = api.calls.realtime;
  assert.equal(rt.connections.length, 1);
  assert.equal(rt.connections[0].model, 'gpt-realtime-2.1-mini');

  const session = rt.sessions[0];
  assert.equal(session.type, 'realtime');
  assert.deepEqual(session.output_modalities, ['audio']);
  assert.equal(session.audio.input.turn_detection, null, 'the session never listens');
  assert.deepEqual(session.audio.output.format, { type: 'audio/pcm', rate: 24000 });
  assert.equal(session.audio.output.voice, 'marin');
  assert.deepEqual(session.reasoning, { effort: 'minimal' });
  assert.ok(session.instructions.startsWith(READ_ALOUD_RULES));
  assert.match(session.instructions, /Speak warmly\.$/);

  const r = rt.responses[0];
  assert.equal(r.conversation, 'none', 'out of band: nothing piles up in the session');
  assert.deepEqual(r.output_modalities, ['audio']);
  assert.equal(r.instructions, session.instructions);
  assert.equal(r.input.length, 1);
  assert.equal(r.input[0].role, 'user');
  assert.deepEqual(JSON.parse(r.input[0].content[0].text), { text: '好的，加了珍珠奶茶（少冰）。' });
  assert.ok(r.metadata.tts_job);
});

test('realtime TTS: back-to-back sentences reuse one session', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor });
  for (const s of ['one', 'two', 'three']) {
    assert.equal(said(await collect(speaker.stream(s))), `<${s}>`);
  }
  assert.equal(api.calls.realtime.connections.length, 1);
  assert.equal(api.calls.realtime.responses.length, 3);
  assert.deepEqual(speaker.stats(), { sessions: 1, idle: 1, waiting: 0 });
});

test('realtime TTS: late events from another response are ignored', async (t) => {
  const { speaker } = await setup(t, { speech: audioFor, realtime: { strayEvents: true } });
  assert.equal(said(await collect(speaker.stream('mine'))), '<mine>');
  assert.equal(said(await collect(speaker.stream('also mine'))), '<also mine>');
});

test('realtime TTS: sentences in parallel get their own session and their own audio', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor });
  const texts = ['first one', 'second', 'the third sentence'];
  const got = await Promise.all(texts.map((s) => collect(speaker.stream(s))));
  assert.deepEqual(got.map(said), texts.map((s) => `<${s}>`));
  assert.equal(api.calls.realtime.connections.length, 3);
});

test('realtime TTS: never opens more than maxSessions, the rest wait their turn', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor }, { maxSessions: 2 });
  const texts = ['a1', 'b2', 'c3', 'd4', 'e5'];
  const got = await Promise.all(texts.map((s) => collect(speaker.stream(s))));
  assert.deepEqual(got.map(said), texts.map((s) => `<${s}>`));
  assert.equal(api.calls.realtime.connections.length, 2);
});

test('realtime TTS: stopping mid-sentence cancels the response and keeps the session', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor, realtime: { chunks: 6, delayMs: 15 } });
  const ctrl = new AbortController();
  const chunks = [];
  await assert.rejects(
    (async () => {
      for await (const c of speaker.stream('this sentence gets interrupted', { signal: ctrl.signal })) {
        chunks.push(c);
        ctrl.abort();
      }
    })(),
    { name: 'AbortError' },
  );
  assert.equal(chunks.length, 1, 'nothing arrives after the abort');
  await waitUntil(() => api.calls.realtime.cancels.length === 1);
  const createdId = api.calls.realtime.events.find((e) => e.type === 'response.cancel').response_id;
  assert.match(createdId, /^resp_/);
  // the session finishes the cancelled response and goes back to the pool
  await waitUntil(() => speaker.stats().idle === 1);
  assert.equal(said(await collect(speaker.stream('next'))), '<next>');
  assert.equal(api.calls.realtime.connections.length, 1);
});

test('realtime TTS: an abort before the response starts still cancels it', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor, realtime: { delayMs: 30 } });
  const ctrl = new AbortController();
  const run = collect(speaker.stream('cancel me early', { signal: ctrl.signal }));
  await waitUntil(() => api.calls.realtime.responses.length === 1);
  ctrl.abort();
  await assert.rejects(run, { name: 'AbortError' });
  await waitUntil(() => api.calls.realtime.cancels.length === 1);
  await waitUntil(() => speaker.stats().idle === 1);
  assert.equal(said(await collect(speaker.stream('after'))), '<after>');
  assert.equal(api.calls.realtime.connections.length, 1);
});

test('realtime TTS: a caller that stops reading early (break) cancels too', async (t) => {
  const { api, speaker } = await setup(t, { speech: audioFor, realtime: { chunks: 5, delayMs: 15 } });
  for await (const c of speaker.stream('just the start please')) {
    assert.ok(c.length);
    break;
  }
  await waitUntil(() => api.calls.realtime.cancels.length === 1);
  await waitUntil(() => speaker.stats().idle === 1);
});

test('realtime TTS: an aborted signal fails fast without touching the network', async (t) => {
  const { api, speaker } = await setup(t);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(collect(speaker.stream('x', { signal: ctrl.signal })), { name: 'AbortError' });
  assert.equal(api.calls.realtime.connections.length, 0);
});

test('realtime TTS: a failed response becomes an error and the session is reused', async (t) => {
  const { api, speaker } = await setup(t, {
    speech: audioFor,
    realtime: { failResponse: (text) => (text === 'bad' ? { code: 'rate_limit_exceeded', message: 'Rate limit reached' } : null) },
  });
  await assert.rejects(collect(speaker.stream('bad')), /speech failed: rate_limit_exceeded: Rate limit reached/);
  assert.equal(said(await collect(speaker.stream('good'))), '<good>');
  assert.equal(api.calls.realtime.connections.length, 1);
});

test('realtime TTS: a dropped connection fails the sentence, the next one reconnects', async (t) => {
  const opts = { closeMidway: true };
  const { api, speaker } = await setup(t, { speech: audioFor, realtime: opts });
  await assert.rejects(collect(speaker.stream('dropped')), /speech connection closed/);
  opts.closeMidway = false;
  assert.equal(said(await collect(speaker.stream('fine'))), '<fine>');
  assert.equal(api.calls.realtime.connections.length, 2);
});

test('realtime TTS: no answer within timeoutMs drops the session', async (t) => {
  const opts = { hang: true };
  const { api, speaker } = await setup(t, { speech: audioFor, realtime: opts }, { timeoutMs: 150 });
  const started = Date.now();
  await assert.rejects(collect(speaker.stream('silence')), /speech timed out after 150 ms/);
  assert.ok(Date.now() - started < 1500);
  await waitUntil(() => api.openRealtimeSockets() === 0);
  opts.hang = false;
  assert.equal(said(await collect(speaker.stream('back'))), '<back>');
  assert.equal(api.calls.realtime.connections.length, 2);
});

test('realtime TTS: a wrong key gives a clear error', async (t) => {
  const { speaker } = await setup(t, {}, { apiKey: 'sk-wrong' });
  await assert.rejects(collect(speaker.stream('hi')), /speech connection failed: HTTP 401 Incorrect API key provided/);
});

test('realtime TTS: a model that refuses reasoning settings gets a session without them', async (t) => {
  const { api, speaker, logs } = await setup(t, {
    realtime: {
      rejectSession: (s) => (s.reasoning ? { code: 'unknown_parameter', message: "Unknown parameter: 'session.reasoning'.", param: 'session.reasoning' } : null),
    },
  });
  assert.ok((await collect(speaker.stream('hello'))).equals(PCM));
  const sessions = api.calls.realtime.sessions;
  assert.equal(sessions.length, 2);
  assert.ok(sessions[0].reasoning);
  assert.equal(sessions[1].reasoning, undefined);
  assert.ok(logs.some((l) => l.level === 'warn' && /does not take a reasoning effort/.test(l.msg)));
  // later sessions skip it straight away
  await Promise.all(['a', 'b'].map((s) => collect(speaker.stream(s))));
  assert.ok(sessions.slice(2).every((s) => s.reasoning === undefined));
});

test('realtime TTS: any other session refusal is reported', async (t) => {
  const { speaker } = await setup(t, { realtime: { rejectSession: () => ({ code: 'invalid_value', message: "Invalid value: 'nova'." }) } });
  await assert.rejects(collect(speaker.stream('hi')), /speech session setup failed: invalid_value: Invalid value: 'nova'\./);
});

test('realtime TTS: warns when the voice said something else', async (t) => {
  const { speaker, logs } = await setup(t, { realtime: { transcript: (text) => (text.includes('奶茶') ? '当然可以！请问您想喝点什么呢？' : text) } });
  await collect(speaker.stream('好的，加了一杯珍珠奶茶。'));
  await collect(speaker.stream('还要别的吗？'));
  const warns = logs.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0].msg, /voice said "当然可以/);
});

test('realtime TTS: unused sessions close after idleMs', async (t) => {
  const { api, speaker } = await setup(t, {}, { idleMs: 60 });
  await collect(speaker.stream('hi'));
  assert.equal(api.openRealtimeSockets(), 1);
  await waitUntil(() => api.openRealtimeSockets() === 0);
  assert.equal(speaker.stats().sessions, 0);
});

test('realtime TTS: warmup opens a session that the first sentence then uses', async (t) => {
  const { api, speaker } = await setup(t);
  speaker.warmup();
  speaker.warmup(); // a second call while one is opening does nothing
  await waitUntil(() => speaker.stats().idle === 1);
  await collect(speaker.stream('first words'));
  assert.equal(api.calls.realtime.connections.length, 1);
});

test('realtime TTS: close() ends sessions and turns away new sentences', async (t) => {
  const { api, speaker } = await setup(t);
  await collect(speaker.stream('hi'));
  speaker.close();
  await waitUntil(() => api.openRealtimeSockets() === 0);
  await assert.rejects(collect(speaker.stream('again')), /speech provider is closed/);
});

test('realtime TTS through the provider: file mode returns WAV, streaming returns PCM', async (t) => {
  const api = await startFakeOpenAI({ speech: PCM });
  t.after(() => api.close());
  const wavProvider = createOpenAIProvider({ apiKey: api.apiKey, baseURL: api.baseURL, ttsFormat: 'wav' });
  t.after(() => wavProvider.close());
  assert.equal(wavProvider.capabilities.ttsStream, false);
  assert.equal(wavProvider.config.ttsApi, 'realtime');
  const file = await wavProvider.synthesize('hello');
  assert.equal(file.mime, 'audio/wav');
  assert.ok(file.audio.equals(pcmToWav(PCM)));

  const logs = [];
  const mp3Provider = createOpenAIProvider({ apiKey: api.apiKey, baseURL: api.baseURL, ttsFormat: 'mp3', log: (s, n, msg, lvl) => logs.push({ msg, lvl }) });
  t.after(() => mp3Provider.close());
  assert.equal(mp3Provider.config.ttsFormat, 'wav');
  assert.ok(logs.some((l) => l.lvl === 'warn' && /OPENAI_TTS_FORMAT=mp3 is sent as wav/.test(l.msg)));
  assert.equal((await mp3Provider.synthesize('hi')).mime, 'audio/wav');

  const pcmProvider = createOpenAIProvider({ apiKey: api.apiKey, baseURL: api.baseURL });
  t.after(() => pcmProvider.close());
  assert.equal(pcmProvider.capabilities.ttsStream, true);
  assert.ok((await collect(pcmProvider.synthesizeStream('hi'))).equals(PCM));
});

test('helpers: WAV header, Realtime URL, word match', () => {
  const wav = pcmToWav(Buffer.alloc(480), 24000);
  assert.equal(wav.length, 44 + 480);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + 480);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 480);

  assert.equal(realtimeURL('https://api.openai.com/v1/', 'gpt-realtime-2.1-mini'), 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.equal(realtimeURL('http://127.0.0.1:9/v1', 'a b'), 'ws://127.0.0.1:9/v1/realtime?model=a%20b');

  assert.equal(similarity('还要别的吗？', '还要别的吗'), 1, 'punctuation does not count');
  assert.equal(similarity('Anything ELSE?', 'anything else'), 1);
  assert.ok(similarity('好的，加了珍珠奶茶（少冰）。', '好的，加了珍珠奶茶少冰。还要吗') > 0.7);
  assert.ok(similarity('好的，加了一杯珍珠奶茶。', '当然可以！请问您想喝点什么呢？') < 0.2);
});
