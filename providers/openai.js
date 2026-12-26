'use strict';

// OpenAI provider: speech-to-text, chat with tools (streamed), text-to-speech.
// Uses plain fetch, so any OpenAI-compatible endpoint works for chat via baseURL.
// Text-to-speech goes over the Realtime API (see openai_realtime.js) when the
// TTS model is a gpt-realtime-* model, the default; any other model name uses
// the older /v1/audio/speech endpoint.

const config = require('../config_data');
const { createRealtimeSpeaker, pcmToWav, SAMPLE_RATE } = require('./openai_realtime');

const MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', opus: 'audio/ogg', flac: 'audio/flac' };

function clean(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) if (v !== undefined && v !== '') out[k] = v;
  return out;
}

function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

async function failure(res, what) {
  let detail = '';
  try {
    const body = await res.text();
    try {
      detail = JSON.parse(body).error?.message || body;
    } catch {
      detail = body;
    }
  } catch {}
  const err = new Error(`${what} failed: HTTP ${res.status} ${String(detail).slice(0, 300)}`);
  err.status = res.status;
  return err;
}

/** Parses a text/event-stream response body into JSON payloads. */
async function* sseJson(body) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      if (data === '[DONE]') return;
      try {
        yield JSON.parse(data);
      } catch {
        // ignore keep-alive or malformed lines
      }
    }
  }
}

/** gpt-realtime-2.1-mini and friends only run on the Realtime API. */
function isRealtimeModel(model) {
  return /realtime/i.test(String(model || ''));
}

function createOpenAIProvider(options = {}) {
  const { fetch: fetchOption, log: logOption, WebSocket: wsOption, ...rest } = options;
  const cfg = { ...config.openai, apiKey: config.openai.apiKey || process.env.OPENAI_API_KEY, ...clean(rest) };
  if (!cfg.apiKey) throw new Error('OpenAI provider needs OPENAI_API_KEY');
  const fetchImpl = fetchOption || globalThis.fetch;
  const log = typeof logOption === 'function' ? logOption : () => {};
  const base = cfg.baseURL.replace(/\/+$/, '');
  const auth = { Authorization: `Bearer ${cfg.apiKey}` };

  const realtime = isRealtimeModel(cfg.ttsModel)
    ? createRealtimeSpeaker({
        baseURL: base,
        apiKey: cfg.apiKey,
        model: cfg.ttsModel,
        voice: cfg.ttsVoice,
        style: cfg.ttsInstructions,
        reasoningEffort: cfg.ttsReasoningEffort,
        maxSessions: cfg.ttsMaxSessions,
        idleMs: cfg.ttsIdleMs,
        timeoutMs: cfg.timeoutMs,
        WebSocket: wsOption,
        log,
      })
    : null;
  // The Realtime API only sends raw PCM, so whole-file mode becomes WAV there.
  const fileFormat = cfg.ttsFormat === 'pcm' ? 'wav' : cfg.ttsFormat;
  if (realtime && cfg.ttsFormat !== 'pcm' && cfg.ttsFormat !== 'wav') {
    log('TTS', 0, `${cfg.ttsModel} only makes raw audio, so OPENAI_TTS_FORMAT=${cfg.ttsFormat} is sent as wav`, 'warn');
  }

  async function transcribe(wav, { prompt, signal } = {}) {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', cfg.asrModel);
    if (prompt) form.append('prompt', prompt);
    const res = await fetchImpl(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: auth,
      body: form,
      signal: withTimeout(signal, cfg.timeoutMs),
    });
    if (!res.ok) throw await failure(res, 'transcription');
    const body = await res.text();
    try {
      const j = JSON.parse(body);
      return typeof j.text === 'string' ? j.text : '';
    } catch {
      return body;
    }
  }

  /**
   * Streams one model response. Yields {type:'text', text} as tokens arrive and,
   * at the end, {type:'tool_calls', calls:[{id, name, arguments}]} if the model called tools.
   */
  async function* chat({ messages, tools, signal }) {
    const body = {
      model: cfg.chatModel,
      messages,
      stream: true,
      max_completion_tokens: cfg.maxReplyTokens,
    };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (cfg.reasoningEffort) body.reasoning_effort = cfg.reasoningEffort;
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: withTimeout(signal, cfg.timeoutMs),
    });
    if (!res.ok) throw await failure(res, 'chat');
    const calls = [];
    for await (const chunk of sseJson(res.body)) {
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) yield { type: 'text', text: delta.content };
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] = calls[i] || { id: '', name: '', arguments: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
      }
    }
    const done = calls.filter(Boolean);
    if (done.length) yield { type: 'tool_calls', calls: done };
  }

  function speechRequest(input, format, signal) {
    const body = { model: cfg.ttsModel, voice: cfg.ttsVoice, input, response_format: format };
    if (cfg.ttsInstructions && /^gpt-/.test(cfg.ttsModel)) body.instructions = cfg.ttsInstructions;
    return fetchImpl(`${base}/audio/speech`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: withTimeout(signal, cfg.timeoutMs),
    });
  }

  /** Whole audio file for one sentence (mp3, wav, ...). */
  async function synthesize(input, { signal } = {}) {
    if (realtime) {
      const chunks = [];
      for await (const chunk of realtime.stream(input, { signal })) chunks.push(chunk);
      return { audio: pcmToWav(Buffer.concat(chunks), SAMPLE_RATE), mime: MIME.wav };
    }
    const res = await speechRequest(input, fileFormat, signal);
    if (!res.ok) throw await failure(res, 'speech');
    return { audio: Buffer.from(await res.arrayBuffer()), mime: MIME[fileFormat] || 'application/octet-stream' };
  }

  /** Raw 24 kHz 16-bit mono PCM, yielded while OpenAI is still generating it. */
  async function* synthesizeStream(input, { signal } = {}) {
    if (realtime) {
      yield* realtime.stream(input, { signal });
      return;
    }
    const res = await speechRequest(input, 'pcm', signal);
    if (!res.ok) throw await failure(res, 'speech');
    for await (const chunk of res.body) yield Buffer.from(chunk);
  }

  const streaming = cfg.ttsFormat === 'pcm';
  return {
    name: 'openai',
    capabilities: { asr: true, tts: true, ttsStream: streaming, ttsSampleRate: realtime ? SAMPLE_RATE : cfg.ttsSampleRate || SAMPLE_RATE },
    config: {
      chatModel: cfg.chatModel,
      asrModel: cfg.asrModel,
      ttsModel: cfg.ttsModel,
      ttsVoice: cfg.ttsVoice,
      ttsFormat: realtime && !streaming ? 'wav' : cfg.ttsFormat,
      ttsApi: realtime ? 'realtime' : 'speech',
    },
    transcribe,
    chat,
    synthesize,
    synthesizeStream,
    /** Opens a speech session before the first sentence so it starts sooner. */
    warmup() {
      if (realtime) realtime.warmup();
    },
    /** Closes open speech sessions (server shutdown, tests). */
    close() {
      if (realtime) realtime.close();
    },
  };
}

module.exports = { createOpenAIProvider, sseJson, isRealtimeModel };
