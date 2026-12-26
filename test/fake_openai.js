'use strict';

// A stand-in for the OpenAI API (transcriptions, streamed chat with tool calls,
// speech over /v1/audio/speech and over the Realtime WebSocket), so the real
// provider code can be tested without a key or network.

const http = require('http');
const { WebSocketServer } = require('ws');

/** The sentence inside a Realtime TTS request ({"text": "..."} or plain text). */
function realtimeText(response) {
  const part = response?.input?.[0]?.content?.[0];
  const raw = part?.text ?? '';
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.text === 'string') return j.text;
  } catch {}
  return raw;
}

/**
 * Realtime API behaviour, per connection. Options (all optional):
 *   transcript(text)       what the voice "said" (default: the text itself)
 *   chunks                 audio deltas per sentence (default 3)
 *   delayMs                pause between events (default 5)
 *   hang                   never answer response.create (timeout tests)
 *   closeMidway            drop the socket after the first audio delta
 *   failResponse(text)     return {code, message} to end the response as failed
 *   rejectSession(session) return {code, message, param} to refuse session.update
 *   strayEvents            before each response, replay events of some other
 *                          response (a late one from an earlier sentence)
 */
function attachRealtime(server, { apiKey, calls, speech, realtime = {} }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/v1/realtime') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      const body = JSON.stringify({ error: { message: 'Incorrect API key provided' } });
      socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      calls.realtime.connections.push({ model: url.searchParams.get('model'), at: Date.now() });
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      serve(ws, url.searchParams.get('model'));
    });
  });

  let ids = 0;
  function serve(ws, model) {
    const delay = realtime.delayMs ?? 5;
    const send = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));
    const active = new Map(); // response id -> { timers, metadata }
    let session = { id: `sess_${++ids}`, model };
    send({ type: 'session.created', session });

    ws.on('message', (data) => {
      const event = JSON.parse(String(data));
      calls.realtime.events.push(event);
      if (event.type === 'session.update') {
        calls.realtime.sessions.push(event.session);
        const refusal = realtime.rejectSession && realtime.rejectSession(event.session);
        if (refusal) return send({ type: 'error', error: { type: 'invalid_request_error', event_id: event.event_id, ...refusal } });
        session = { ...session, ...event.session };
        return send({ type: 'session.updated', session });
      }
      if (event.type === 'response.create') {
        calls.realtime.responses.push(event.response);
        if (realtime.hang) return;
        const id = `resp_${++ids}`;
        const r = event.response || {};
        const text = realtimeText(r);
        const audio = typeof speech === 'function' ? speech({ input: text, voice: session.audio?.output?.voice, model, realtime: true }) : speech;
        const entry = { timers: [], metadata: r.metadata };
        active.set(id, entry);
        const at = (ms, fn) => entry.timers.push(setTimeout(fn, ms));
        const base = { id, object: 'realtime.response', metadata: r.metadata ?? null };
        if (realtime.strayEvents) {
          const ghost = { id: `resp_ghost_${ids}`, object: 'realtime.response', metadata: { tts_job: 'tts_from_before' } };
          send({ type: 'response.created', response: { ...ghost, status: 'in_progress' } });
          send({ type: 'response.output_audio.delta', response_id: ghost.id, delta: Buffer.from('GHOSTAUDIO').toString('base64') });
          send({ type: 'response.done', response: { ...ghost, status: 'completed' } });
        }
        send({ type: 'response.created', response: { ...base, status: 'in_progress' } });
        const failure = realtime.failResponse && realtime.failResponse(text);
        const parts = realtime.chunks ?? 3;
        const size = Math.max(2, Math.ceil(audio.length / parts / 2) * 2);
        let t = delay;
        for (let i = 0, n = 0; i < audio.length; i += size, n++) {
          const piece = audio.subarray(i, i + size);
          const first = n === 0;
          at(t, () => {
            send({ type: 'response.output_audio.delta', response_id: id, item_id: `item_${id}`, output_index: 0, content_index: 0, delta: piece.toString('base64') });
            if (first && realtime.closeMidway) ws.terminate();
          });
          t += delay;
        }
        at(t, () => {
          send({ type: 'response.output_audio.done', response_id: id, item_id: `item_${id}`, output_index: 0, content_index: 0 });
          const said = realtime.transcript ? realtime.transcript(text) : text;
          send({ type: 'response.output_audio_transcript.done', response_id: id, item_id: `item_${id}`, output_index: 0, content_index: 0, transcript: said });
        });
        at(t + delay, () => {
          active.delete(id);
          if (failure) {
            return send({ type: 'response.done', response: { ...base, status: 'failed', status_details: { type: 'failed', error: { type: 'server_error', ...failure } } } });
          }
          send({ type: 'response.done', response: { ...base, status: 'completed', usage: { output_tokens: 42 } } });
        });
        return;
      }
      if (event.type === 'response.cancel') {
        calls.realtime.cancels.push(event);
        const entry = active.get(event.response_id);
        if (!entry) {
          return send({ type: 'error', error: { type: 'invalid_request_error', code: 'response_cancel_not_active', message: 'Cancellation failed: no active response found', event_id: event.event_id } });
        }
        entry.timers.forEach(clearTimeout);
        active.delete(event.response_id);
        return send({ type: 'response.done', response: { id: event.response_id, object: 'realtime.response', status: 'cancelled', status_details: { type: 'cancelled', reason: 'client_cancelled' }, metadata: entry.metadata ?? null } });
      }
    });
    ws.on('close', () => {
      for (const entry of active.values()) entry.timers.forEach(clearTimeout);
    });
  }

  return {
    open: () => sockets.size,
    close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
    },
  };
}

function sse(res, chunks, delay = 5) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let i = 0;
  const next = () => {
    if (res.destroyed) return;
    if (i < chunks.length) {
      res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`);
      setTimeout(next, delay);
    } else {
      res.end('data: [DONE]\n\n');
    }
  };
  next();
}

function textChunks(text) {
  const out = [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }];
  for (const piece of text.match(/.{1,3}/gsu)) out.push({ choices: [{ index: 0, delta: { content: piece } }] });
  out.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  return out;
}

function toolChunks(name, args) {
  const json = JSON.stringify(args);
  const out = [{ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: '' } }] } }] }];
  for (let i = 0; i < json.length; i += 7) {
    out.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(i, i + 7) } }] } }] });
  }
  out.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  return out;
}

/** Default script: orders a pearl milk tea when asked, then confirms. */
function defaultChat(body) {
  const msgs = body.messages;
  const last = msgs[msgs.length - 1];
  if (last.role === 'tool') {
    const r = JSON.parse(last.content);
    return textChunks(r.ok ? `好的，加了${r.label}。还要别的吗？` : `抱歉，${r.error}。`);
  }
  if (/pearl|珍珠/i.test(last.content)) return toolChunks('add_to_cart', { item_id: 'pearl-milk-tea', qty: 1, options: { ice: 'less' } });
  return textChunks('不好意思，请再说一遍。');
}

async function startFakeOpenAI({ apiKey = 'sk-test', transcripts = ['one pearl milk tea please'], speech = Buffer.from('FAKEAUDIO'), chat = defaultChat, latency = 0, realtime = {} } = {}) {
  const calls = { transcriptions: [], chat: [], speech: [], realtime: { connections: [], sessions: [], responses: [], cancels: [], events: [] } };
  let asrIndex = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
    }
    if (latency) await new Promise((r) => setTimeout(r, latency));
    if (req.url === '/v1/audio/transcriptions') {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: raw }).formData();
      const file = form.get('file');
      calls.transcriptions.push({ model: form.get('model'), prompt: form.get('prompt'), filename: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
      const bytes = calls.transcriptions[calls.transcriptions.length - 1].bytes;
      const text =
        typeof transcripts === 'function'
          ? transcripts(calls.transcriptions.length, bytes)
          : transcripts[Math.min(asrIndex++, transcripts.length - 1)];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text }));
    }
    if (req.url === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      calls.chat.push(body);
      return sse(res, chat(body));
    }
    if (req.url === '/v1/audio/speech') {
      const body = JSON.parse(raw);
      calls.speech.push(body);
      const audio = typeof speech === 'function' ? speech(body) : speech;
      if (body.response_format !== 'pcm') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': audio.length });
        return res.end(audio);
      }
      // pcm is streamed with chunked transfer encoding, a piece at a time
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      const parts = 3;
      const size = Math.ceil(audio.length / parts) | 1; // odd sizes: pieces split samples
      for (let i = 0; i < audio.length; i += size) {
        res.write(audio.subarray(i, i + size));
        await new Promise((r) => setTimeout(r, 10));
      }
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  const rt = attachRealtime(server, { apiKey, calls, speech, realtime });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey,
    calls,
    /** Realtime sockets currently open. */
    openRealtimeSockets: rt.open,
    close: () => {
      rt.close();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

module.exports = { startFakeOpenAI, textChunks, toolChunks, defaultChat, realtimeText };
