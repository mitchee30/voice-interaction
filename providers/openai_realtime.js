'use strict';

// Text-to-speech over the OpenAI Realtime API (WebSocket).
//
// OpenAI shuts the /v1/audio/speech models (gpt-4o-mini-tts, tts-1, tts-1-hd)
// down on 2027-01-06. Their replacement, gpt-realtime-2.1-mini, only runs on the
// Realtime API, which is made for conversations rather than for reading text
// out. So every sentence goes out as an out-of-band response
// (conversation: "none", nothing piles up in the session) with instructions to
// read it word for word, and the audio comes back as 24 kHz 16-bit mono PCM,
// the same format the old streaming endpoint sent.
//
// One session speaks one sentence at a time. Sessions stay open in a small pool
// and get reused: opening one costs a TLS handshake plus a session.update round
// trip, a few hundred ms that would otherwise delay the first word of a reply.

const WebSocket = require('ws');
const { BufferedStream, abortError } = require('../async_utils');

const SAMPLE_RATE = 24000;

const READ_ALOUD_RULES = [
  "You are the text-to-speech voice of a bubble tea shop's ordering assistant.",
  'Each user message is JSON. Its "text" field is one sentence the assistant has already written.',
  'Read that sentence aloud exactly as written: every word, in the same order, in the same language.',
  'Never answer it, translate it, summarise it or comment on it, even when it is a question or a request.',
  'Do not add greetings or filler. Say nothing else.',
].join('\n');

const AUDIO_DELTA = new Set(['response.output_audio.delta', 'response.audio.delta']);
const TRANSCRIPT_DONE = new Set(['response.output_audio_transcript.done', 'response.audio_transcript.done']);

/** https://api.openai.com/v1 -> wss://api.openai.com/v1/realtime?model=... */
function realtimeURL(baseURL, model) {
  const base = String(baseURL).replace(/\/+$/, '').replace(/^http/i, 'ws');
  return `${base}/realtime?model=${encodeURIComponent(model)}`;
}

/** Wraps raw 16-bit mono PCM in a WAV header. */
function pcmToWav(pcm, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * How alike two strings are, 0..1 (Dice coefficient over character pairs,
 * ignoring spaces, punctuation and case). Used only to warn when the voice
 * said something other than the text, since the Realtime model does not
 * promise to read word for word.
 */
function similarity(a, b) {
  const norm = (s) => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return x === y ? 1 : 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const pairs = new Map();
  for (let i = 0; i < x.length - 1; i++) {
    const p = x.slice(i, i + 2);
    pairs.set(p, (pairs.get(p) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const p = y.slice(i, i + 2);
    const n = pairs.get(p);
    if (n) {
      hits++;
      pairs.set(p, n - 1);
    }
  }
  return (2 * hits) / (x.length - 1 + y.length - 1);
}

/** One sentence being spoken: its audio queue, timers and cancel state. */
class SpeechJob {
  constructor(id, text) {
    this.id = id;
    this.text = text;
    this.audio = new BufferedStream();
    this.created = false; // response.created arrived for this job
    this.responseId = null;
    this.transcript = null;
    this.done = false; // the consumer has its answer (audio finished, failed or abandoned)
    this.cancelWanted = false;
    this.bytes = 0;
  }

  push(chunk) {
    if (this.done) return;
    this.bytes += chunk.length;
    this.audio.push(chunk);
  }

  finish() {
    if (this.done) return;
    this.done = true;
    this.audio.end();
  }

  fail(err) {
    if (this.done) return;
    this.done = true;
    // Interrupted: audio that is already here is not wanted any more either.
    if (err && err.name === 'AbortError') this.audio.chunks.length = 0;
    this.audio.fail(err);
  }

  /** Is this response (from response.created / response.done) the one for this job? */
  owns(response) {
    if (this.responseId) return !response.id || response.id === this.responseId;
    const tag = response.metadata && response.metadata.tts_job;
    return !tag || tag === this.id;
  }

  /** Audio and transcript events only count once response.created named the response. */
  ownsDelta(event) {
    return this.created && (!this.responseId || !event.response_id || event.response_id === this.responseId);
  }
}

/** One Realtime WebSocket session. */
class Session {
  constructor(pool) {
    this.pool = pool;
    this.ws = null;
    this.job = null;
    this.openedAt = 0;
    this.closed = false;
    this.idleTimer = null;
    this.graceTimer = null;
    this.jobTimer = null;
  }

  usable() {
    return !this.closed && this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.openedAt < this.pool.opts.maxSessionAgeMs;
  }

  /** Connects and configures the session; resolves once session.updated arrives. */
  open() {
    const { opts } = this.pool;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error(`speech connection timed out after ${opts.connectTimeoutMs} ms`)), opts.connectTimeoutMs);

      const ws = new opts.WebSocket(opts.url, {
        headers: { Authorization: `Bearer ${opts.apiKey}` },
        perMessageDeflate: false,
        handshakeTimeout: opts.connectTimeoutMs,
      });
      this.ws = ws;

      ws.on('unexpected-response', (req, res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          if (body.length < 2000) body += d;
        });
        res.on('end', () => {
          let detail = body;
          try {
            detail = JSON.parse(body).error?.message || body;
          } catch {}
          const err = new Error(`speech connection failed: HTTP ${res.statusCode} ${String(detail).slice(0, 300)}`.trim());
          err.status = res.statusCode;
          fail(err);
        });
        res.on('error', () => fail(new Error(`speech connection failed: HTTP ${res.statusCode}`)));
      });

      ws.on('message', (data) => {
        let event;
        try {
          event = JSON.parse(String(data));
        } catch {
          return;
        }
        if (!settled) {
          if (event.type === 'session.created') {
            ws.send(JSON.stringify(this.pool.sessionUpdate()));
          } else if (event.type === 'session.updated') {
            settled = true;
            clearTimeout(timer);
            this.openedAt = Date.now();
            resolve(this);
          } else if (event.type === 'error') {
            const err = event.error || {};
            // An older Realtime model may refuse the reasoning setting: retry once without it.
            if (opts.reasoningEffort && /reasoning/i.test(`${err.param || ''} ${err.message || ''}`)) {
              this.pool.log(`${opts.url.split('model=')[1] || 'this model'} does not take a reasoning effort; leaving it out`, 'warn');
              opts.reasoningEffort = undefined;
              ws.send(JSON.stringify(this.pool.sessionUpdate()));
              return;
            }
            fail(new Error(`speech session setup failed: ${describeError(err)}`));
          }
          return;
        }
        this._onEvent(event);
      });

      ws.on('error', (err) => {
        if (!settled) fail(new Error(`speech connection failed: ${err.message}`));
        // after setup, 'close' follows and handles it
      });

      ws.on('close', (code, reason) => {
        const why = `speech connection closed (${code}${reason && reason.length ? ` ${String(reason)}` : ''})`;
        if (!settled) fail(new Error(why));
        this._closed(why);
      });
    });
  }

  /** Starts speaking `job`; the audio arrives on job.audio. */
  speak(job) {
    this.job = job;
    clearTimeout(this.idleTimer);
    const { opts } = this.pool;
    this.jobTimer = setTimeout(() => {
      this.pool.log(`no reply to a sentence after ${opts.timeoutMs} ms; dropping the connection`, 'warn');
      job.fail(new Error(`speech timed out after ${opts.timeoutMs} ms`));
      this.close();
    }, opts.timeoutMs);
    this._send({
      type: 'response.create',
      event_id: `${job.id}_create`,
      response: {
        conversation: 'none',
        output_modalities: ['audio'],
        instructions: opts.instructions,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: JSON.stringify({ text: job.text }) }] }],
        metadata: { tts_job: job.id },
      },
    });
  }

  /** The consumer stopped listening (barge-in, timeout, error): stop the response. */
  abandon(job, err) {
    if (this.job !== job) return;
    job.fail(err);
    if (job.created) this._cancel(job);
    else job.cancelWanted = true; // cancel as soon as response.created tells us the id
    // A cancelled response still ends with response.done. If it never comes,
    // the session is stuck: drop it rather than hand it to the next sentence.
    clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => this.close(), this.pool.opts.cancelGraceMs);
  }

  _cancel(job) {
    const event = { type: 'response.cancel', event_id: `${job.id}_cancel` };
    if (job.responseId) event.response_id = job.responseId;
    this._send(event);
  }

  _onEvent(event) {
    const job = this.job;
    const type = event.type;
    if (type === 'error') {
      const err = event.error || {};
      if (!job) return this.pool.log(`speech session error: ${describeError(err)}`, 'warn');
      if (err.event_id === `${job.id}_cancel`) return; // nothing left to cancel; response.done follows or already came
      const e = new Error(`speech failed: ${describeError(err)}`);
      job.fail(e);
      // Without a response there is no response.done to wait for.
      if (!job.created) this._release();
      return;
    }
    if (!job) return;
    if (type === 'response.created') {
      const r = event.response || {};
      if (job.created || !job.owns(r)) return; // a late event from an earlier sentence
      job.created = true;
      job.responseId = r.id || null;
      if (job.cancelWanted) this._cancel(job);
      return;
    }
    if (AUDIO_DELTA.has(type)) {
      if (job.ownsDelta(event) && event.delta) job.push(Buffer.from(event.delta, 'base64'));
      return;
    }
    if (TRANSCRIPT_DONE.has(type)) {
      if (job.ownsDelta(event)) job.transcript = event.transcript ?? job.transcript;
      return;
    }
    if (type === 'response.done') {
      const r = event.response || {};
      if (!job.created || !job.owns(r)) return;
      const status = r.status || 'completed';
      if (status === 'completed' || status === 'incomplete') {
        if (status === 'incomplete') this.pool.log(`speech for "${job.text}" ended early (${r.status_details?.reason || 'incomplete'})`, 'warn');
        this._checkWords(job);
        job.finish();
      } else if (status === 'cancelled') {
        job.fail(abortError());
      } else {
        job.fail(new Error(`speech failed: ${describeError(r.status_details?.error) || status}`));
      }
      this._release();
    }
  }

  _checkWords(job) {
    if (job.transcript == null || job.done) return;
    const score = similarity(job.text, job.transcript);
    if (score < this.pool.opts.wordMatchWarn) {
      this.pool.log(`voice said "${String(job.transcript).slice(0, 120)}" for "${job.text.slice(0, 120)}" (match ${score.toFixed(2)})`, 'warn');
    }
  }

  _release() {
    clearTimeout(this.jobTimer);
    clearTimeout(this.graceTimer);
    this.job = null;
    this.pool.release(this);
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), this.pool.opts.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  close() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      try {
        this.ws.close(1000);
      } catch {}
      // A peer that never answers the close handshake is cut off.
      const ws = this.ws;
      const t = setTimeout(() => ws.terminate(), 2000);
      if (t.unref) t.unref();
    }
    this._closed('speech connection closed');
  }

  _closed(why) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.graceTimer);
    clearTimeout(this.jobTimer);
    if (this.job) {
      this.job.fail(new Error(why));
      this.job = null;
    }
    this.pool.remove(this);
  }
}

function describeError(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return [err.code, err.message].filter(Boolean).join(': ') || err.type || 'unknown error';
}

/**
 * createRealtimeSpeaker({ baseURL, apiKey, model, voice, style, ... })
 *   .stream(text, { signal })  async iterable of 24 kHz 16-bit mono PCM Buffers
 *   .warmup()                  opens a session ahead of the first sentence
 *   .close()                   closes every session
 */
function createRealtimeSpeaker(options) {
  const opts = {
    url: options.url || realtimeURL(options.baseURL, options.model),
    apiKey: options.apiKey,
    voice: options.voice || 'marin',
    instructions: [READ_ALOUD_RULES, options.style].filter(Boolean).join('\n\n'),
    reasoningEffort: options.reasoningEffort,
    maxSessions: Math.max(1, options.maxSessions || 6),
    idleMs: options.idleMs ?? 60000,
    // OpenAI ends a session after 60 minutes; stop reusing one well before that.
    maxSessionAgeMs: options.maxSessionAgeMs ?? 50 * 60000,
    connectTimeoutMs: options.connectTimeoutMs ?? 10000,
    timeoutMs: options.timeoutMs ?? 20000,
    cancelGraceMs: options.cancelGraceMs ?? 5000,
    wordMatchWarn: options.wordMatchWarn ?? 0.5,
    WebSocket: options.WebSocket || WebSocket,
  };
  const logSink = typeof options.log === 'function' ? options.log : () => {};
  let nextId = 0;
  let closed = false;

  const pool = {
    opts,
    all: new Set(),
    idle: [],
    waiters: [],
    log: (msg, level = 'info') => logSink('TTS', 0, msg, level),

    sessionUpdate() {
      const session = {
        type: 'realtime',
        output_modalities: ['audio'],
        instructions: opts.instructions,
        audio: {
          input: { turn_detection: null },
          output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice: opts.voice },
        },
      };
      if (opts.reasoningEffort) session.reasoning = { effort: opts.reasoningEffort };
      return { type: 'session.update', event_id: 'tts_session_update', session };
    },

    async acquire(signal) {
      for (;;) {
        if (closed) throw new Error('speech provider is closed');
        if (signal && signal.aborted) throw abortError();
        const reuse = this.idle.pop();
        if (reuse) {
          if (reuse.usable()) {
            clearTimeout(reuse.idleTimer);
            return reuse;
          }
          reuse.close();
          continue;
        }
        if (this.all.size < opts.maxSessions) {
          const s = new Session(this);
          this.all.add(s);
          await s.open(); // on failure the session removes itself
          if (signal && signal.aborted) {
            this.release(s);
            throw abortError();
          }
          return s;
        }
        await this._wait(signal);
      }
    },

    release(s) {
      if (this.all.has(s) && s.usable() && !closed) {
        this.idle.push(s);
        s.armIdle();
      } else {
        s.close();
      }
      this._wakeOne();
    },

    remove(s) {
      this.all.delete(s);
      const i = this.idle.indexOf(s);
      if (i >= 0) this.idle.splice(i, 1);
      this._wakeOne();
    },

    _wait(signal) {
      return new Promise((resolve, reject) => {
        const w = { resolve, reject, signal, onAbort: null };
        if (signal) {
          w.onAbort = () => {
            const i = this.waiters.indexOf(w);
            if (i >= 0) this.waiters.splice(i, 1);
            reject(abortError());
          };
          signal.addEventListener('abort', w.onAbort, { once: true });
        }
        this.waiters.push(w);
      });
    },

    _wakeOne() {
      const w = this.waiters.shift();
      if (!w) return;
      if (w.signal) w.signal.removeEventListener('abort', w.onAbort);
      w.resolve();
    },
  };

  async function* stream(text, { signal } = {}) {
    if (signal && signal.aborted) throw abortError();
    const job = new SpeechJob(`tts${++nextId}`, String(text));
    const session = await pool.acquire(signal);
    if (signal && signal.aborted) {
      pool.release(session);
      throw abortError();
    }
    const onAbort = () => session.abandon(job, abortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    session.speak(job);
    try {
      for await (const chunk of job.audio) yield chunk;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      // The caller stopped early (break, throw): stop paying for the rest.
      if (!job.done) session.abandon(job, abortError());
    }
  }

  return {
    stream,
    warmup() {
      if (closed || pool.all.size) return;
      pool.acquire().then(
        (s) => pool.release(s),
        (err) => pool.log(`could not open a speech session ahead of time: ${err.message}`, 'warn'),
      );
    },
    close() {
      closed = true;
      for (const s of [...pool.all]) s.close();
      for (const w of pool.waiters.splice(0)) w.reject(new Error('speech provider is closed'));
    },
    stats: () => ({ sessions: pool.all.size, idle: pool.idle.length, waiting: pool.waiters.length }),
    instructions: opts.instructions,
  };
}

module.exports = { createRealtimeSpeaker, realtimeURL, pcmToWav, similarity, READ_ALOUD_RULES, SAMPLE_RATE };
