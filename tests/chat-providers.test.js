const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

function worker(config, status = 200) {
  const calls = [];
  const context = vm.createContext({
    YTS: require('../extension/lib/parsers.js'),
    importScripts() {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, onConnect: { addListener() {} } },
      storage: { sync: { get: async () => config } },
    },
    setTimeout, clearTimeout, AbortController,
    async fetch(url, opts) {
      calls.push({ url, ...opts });
      const events = [
        { choices: [{ delta: { content: '字幕' } }] },
        { choices: [{ delta: { content: ' summary' } }] },
        { choices: [], usage: { prompt_tokens: 13, completion_tokens: 2 } },
      ];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') +
        'data: [DONE]\n\n', { status });
    },
  });
  vm.runInContext(readFileSync(join(__dirname, '../extension/background.js'), 'utf8'), context);
  return { summarize: context.summarize, calls };
}

test('switching accounts keeps keys, models, image settings and streamed usage separate', async () => {
  const config = {
    activeProvider: 'deftrouter', includeImages: true,
    providers: { openai: { apiKey: randomUUID() }, deftrouter: { apiKey: randomUUID() } },
  };
  const { calls, summarize } = worker(config);
  const deltas = [];
  const input = { title: 'Test', transcript: ' 字幕 🌲 olá '.repeat(250),
    images: [{ base64: 'test', label: 'thumbnail' }] };
  const result = await summarize(input, text => deltas.push(text));
  assert.deepEqual(deltas, ['字幕', ' summary']);
  assert.equal(result.summary, deltas.join(''));
  assert.equal(result.provider, 'deftrouter');
  assert.equal(result.model, 'gpt-6.3-astra');
  assert.equal(result.usage.input_tokens, 13);
  assert.equal(result.usage.output_tokens, 2);
  assert.equal(calls[0].url, 'https://api.deftrouter.com/v1/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + config.providers.deftrouter.apiKey);
  assert.equal(calls[0].redirect, 'error');
  const body = JSON.parse(calls[0].body);
  assert.equal(body.stream, true);
  assert.equal(body.stream_options.include_usage, true);
  assert.ok(body.messages[1].content.endsWith(input.transcript));
  assert.ok(!body.messages[1].content.includes('thumbnail'));

  config.activeProvider = 'openai';
  const next = await summarize(input);
  assert.equal(next.provider, 'openai');
  assert.equal(next.model, 'gpt-4o-mini');
  assert.equal(calls[1].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + config.providers.openai.apiKey);
  assert.equal(JSON.parse(calls[1].body).messages[1].content[1].type, 'image_url');
});

test('no borrowed credentials, fallback or silent retries', async () => {
  const config = { activeProvider: 'deftrouter', providers: { openai: { apiKey: randomUUID() } } };
  const { calls, summarize } = worker(config, 429);
  const input = { transcript: '字幕 🌿 '.repeat(90000) + ' final line ' };
  await assert.rejects(summarize(input), /Deftrouter API key not set/);
  assert.equal(calls.length, 0);
  config.providers.deftrouter = { apiKey: randomUUID(), model: 'selected-model' };
  await assert.rejects(summarize(input), /Deftrouter HTTP 429/);
  assert.equal(calls.length, 1);
  const sent = JSON.parse(calls[0].body);
  assert.equal(sent.model, 'selected-model');
  assert.ok(sent.messages[1].content.endsWith(input.transcript));
});
