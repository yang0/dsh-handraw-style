import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generate } from '../host.js';

const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngBytes = Buffer.from(pngBase64, 'base64');
const pngDataUrl = `data:image/png;base64,${pngBase64}`;
const emptyList = async () => [];
const defaultSettings = { baseUrl: 'https://api.siliconflow.cn/v1', key: 'test-key', model: 'Qwen/Qwen-Image' };

async function withMockFetch(handler, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

test('401 with SiliconFlow numeric code preserves message, code, and API Key guidance', async () => {
  for (const body of [
    { code: 30014, message: 'Token is invalid.' },
    { error: { code: 30014, message: 'Token is invalid.' } },
  ]) {
    await withMockFetch(
      async () => Response.json(body, { status: 401 }),
      async () => {
        await assert.rejects(
          generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
          error => error.status === 502
            && error.message.includes('HTTP 401')
            && error.message.includes('Token is invalid.')
            && error.message.includes('30014')
            && /检查 API Key 是否有效/.test(error.message),
        );
      },
    );
  }
});

test('402 with upstream message preserves balance and quota guidance', async () => {
  await withMockFetch(
    async () => Response.json({ error: { message: 'Insufficient balance' } }, { status: 402 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 402')
          && error.message.includes('Insufficient balance')
          && /账户余额或额度不足/.test(error.message),
      );
    },
  );
});

test('404 includes /v1 guidance without refs and adds images/edits guidance with refs', async () => {
  await withMockFetch(
    async () => Response.json({ message: 'Model not found' }, { status: 404 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 404')
          && error.message.includes('Model not found')
          && error.message.includes('/v1')
          && !error.message.includes('images/edits'),
      );
      await assert.rejects(
        generate({ prompt: 'a cat', refs: { upload: pngDataUrl } }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 404')
          && error.message.includes('Model not found')
          && error.message.includes('/v1')
          && error.message.includes('images/edits'),
      );
    },
  );
});

test('429 and 5xx responses always include actionable guidance alongside upstream message', async () => {
  await withMockFetch(
    async () => Response.json({ error: { message: 'Rate limit exceeded' } }, { status: 429 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 429')
          && error.message.includes('Rate limit exceeded')
          && /触发限流或配额耗尽/.test(error.message),
      );
    },
  );
  await withMockFetch(
    async () => Response.json({ error: { message: 'Backend down' } }, { status: 500 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 500')
          && error.message.includes('Backend down')
          && /上游服务暂时异常/.test(error.message),
      );
    },
  );
  await withMockFetch(
    async () => new Response('', { status: 503 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502
          && error.message.includes('HTTP 503')
          && /上游服务暂时异常/.test(error.message),
      );
    },
  );
});

test('content_policy_violation still maps to 422 safety error', async () => {
  await withMockFetch(
    async () => Response.json({ error: { code: 'content_policy_violation', message: 'Blocked' } }, { status: 400 }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'test' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 422 && /内容安全拦截/.test(error.message),
      );
    },
  );
});

test('decodes SiliconFlow images[] and OpenAI data[] object and string response shapes', async () => {
  const cases = [
    { name: 'images url data-uri', payload: { images: [{ url: pngDataUrl }] } },
    { name: 'images b64_json', payload: { images: [{ b64_json: pngBase64 }] } },
    { name: 'data url data-uri', payload: { data: [{ url: pngDataUrl }] } },
    { name: 'data b64_json', payload: { data: [{ b64_json: pngBase64 }] } },
    { name: 'empty data falls through to images', payload: { data: [], images: [{ url: pngDataUrl }] } },
    { name: 'images string data-uri', payload: { images: [pngDataUrl] } },
    { name: 'images string raw base64', payload: { images: [pngBase64] } },
  ];

  for (const tc of cases) {
    await withMockFetch(
      async () => Response.json(tc.payload),
      async () => {
        const res = await generate({ prompt: tc.name }, defaultSettings, emptyList, new AbortController().signal);
        assert.equal(res.headers.get('content-type'), 'image/png', tc.name);
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes, tc.name);
      },
    );
  }
});

test('remote HTTPS image URL keeps redirect:error SSRF guard and clear redirect error message', async () => {
  const seen = [];
  await withMockFetch(
    async (url, init) => {
      seen.push({ href: url.href || String(url), redirect: init?.redirect });
      if (seen.length === 1) {
        return Response.json({ images: ['https://cdn.siliconflow.cn/generated/out.png'] });
      }
      return new Response(pngBytes, { headers: { 'content-type': 'image/png' } });
    },
    async () => {
      const res = await generate({ prompt: 'a mountain' }, defaultSettings, emptyList, new AbortController().signal);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
      assert.equal(seen[1].href, 'https://cdn.siliconflow.cn/generated/out.png');
      assert.equal(seen[1].redirect, 'error');
    },
  );

  await withMockFetch(
    async (url) => {
      if ((url.href || String(url)).endsWith('/images/generations')) {
        return Response.json({ images: [{ url: 'https://cdn.siliconflow.cn/redirect.png' }] });
      }
      const err = new TypeError('fetch failed');
      err.cause = new Error('unexpected redirect');
      throw err;
    },
    async () => {
      await assert.rejects(
        generate({ prompt: 'a mountain' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502 && /下载生成图片失败/.test(error.message) && /重定向/.test(error.message),
      );
    },
  );

  await withMockFetch(
    async () => Response.json({ images: [{ url: 'http://other.example/out.png' }] }),
    async () => {
      await assert.rejects(
        generate({ prompt: 'a mountain' }, defaultSettings, emptyList, new AbortController().signal),
        error => error.status === 502 && /协议不受支持/.test(error.message),
      );
    },
  );
});

test('malformed or empty payloads still throw 502', async () => {
  for (const payload of [
    {},
    { data: [] },
    { images: [] },
    { images: ['   '] },
    { data: [{ b64_json: 'not!valid!base64' }] },
  ]) {
    await withMockFetch(
      async () => Response.json(payload),
      async () => {
        await assert.rejects(
          generate({ prompt: 'a cat' }, defaultSettings, emptyList, new AbortController().signal),
          error => error.status === 502,
        );
      },
    );
  }
});

test('preserves dall-e-2, dall-e-3 response_format and gpt-image options', async () => {
  const sentBodies = [];
  await withMockFetch(
    async (_, init) => {
      sentBodies.push(JSON.parse(init.body));
      return Response.json({ data: [{ b64_json: pngBase64 }] });
    },
    async () => {
      await generate({ prompt: 'a' }, { ...defaultSettings, model: 'dall-e-2' }, emptyList, new AbortController().signal);
      await generate({ prompt: 'b', size: '1024x1536', quality: 'high' }, { ...defaultSettings, model: 'dall-e-3' }, emptyList, new AbortController().signal);
      await generate({ prompt: 'c', size: '1536x1024', quality: 'medium' }, { ...defaultSettings, model: 'gpt-image-2.6' }, emptyList, new AbortController().signal);
    },
  );
  assert.equal(sentBodies[0].response_format, 'b64_json');
  assert.equal(sentBodies[0].size, '1024x1024');
  assert.equal(sentBodies[1].response_format, 'b64_json');
  assert.equal(sentBodies[1].size, '1024x1792');
  assert.equal(sentBodies[1].quality, 'hd');
  assert.equal(sentBodies[2].response_format, undefined);
  assert.equal(sentBodies[2].size, '1536x1024');
  assert.equal(sentBodies[2].quality, 'medium');
});
