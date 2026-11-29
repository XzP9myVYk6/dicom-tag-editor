import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { formatDcmDump, formatDicomJson } from '../src/dicom/dcmdump.js';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';

const ROOT = new URL('../', import.meta.url);

function createSwHarness({ cacheVersion = 'abc12345', fetchImpl } = {}) {
  const origin = 'https://dcm.tyty.uk';
  const cacheStores = new Map();
  const events = new Map();
  let claimed = false;

  function toUrl(input) {
    const raw = typeof input === 'string' ? input : input?.url;
    return new URL(raw, `${origin}/`).href;
  }

  function makeResponse(body, { status = 200, statusText = 'OK', type = 'basic' } = {}) {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText,
      type,
      body,
      clone() {
        return makeResponse(body, { status, statusText, type });
      },
      async text() {
        return body;
      },
    };
  }

  function matchInMap(map, request, options = {}) {
    const target = toUrl(request);
    if (map.has(target)) return map.get(target);
    if (options?.ignoreSearch) {
      const targetNoSearch = target.split('?')[0];
      for (const [key, res] of map.entries()) {
        if (key.split('?')[0] === targetNoSearch) return res;
      }
    }
    return undefined;
  }

  const caches = {
    async open(name) {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map());
      const map = cacheStores.get(name);
      return {
        async put(req, res) {
          map.set(toUrl(req), res);
        },
        async add(req) {
          const url = toUrl(req);
          const res = await fetchFn(req, { cache: 'no-cache' });
          map.set(url, res);
        },
        async match(req, opts) {
          return matchInMap(map, req, opts);
        },
      };
    },
    async match(req, opts) {
      for (const map of cacheStores.values()) {
        const hit = matchInMap(map, req, opts);
        if (hit) return hit;
      }
      return undefined;
    },
    async keys() {
      return Array.from(cacheStores.keys());
    },
    async delete(name) {
      return cacheStores.delete(name);
    },
  };

  const fetchCalls = [];
  const fetchFn = async (req, init) => {
    const url = toUrl(req);
    fetchCalls.push({ url, init });
    if (fetchImpl) return fetchImpl(url, init, makeResponse);
    throw new Error(`Network unavailable for ${url}`);
  };

  let swSource = readFileSync(new URL('sw.js', ROOT), 'utf8');
  if (cacheVersion !== 'dev') {
    swSource = swSource
      .replace("const CACHE_VERSION = 'dev';", `const CACHE_VERSION = '${cacheVersion}';`)
      .replace(/'(\.\/src\/[^']+\.(?:js|css))'/g, `'$1?v=${cacheVersion}'`);
  }

  class MockRequest {
    constructor(url, init = {}) {
      this.url = toUrl(url);
      this.method = init.method || 'GET';
      this.mode = init.mode || 'cors';
      this.cache = init.cache || 'default';
    }
  }

  class MockResponse {
    constructor(body, init = {}) {
      const res = makeResponse(body, {
        status: init.status ?? 200,
        statusText: init.statusText ?? 'OK',
        type: 'default',
      });
      Object.assign(this, res);
    }
  }

  runInNewContext(swSource, {
    self: {
      location: { origin },
      addEventListener: (name, listener) => events.set(name, listener),
      skipWaiting: () => Promise.resolve(),
      clients: { claim: async () => { claimed = true; } },
    },
    caches,
    fetch: fetchFn,
    Request: MockRequest,
    Response: MockResponse,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
  });

  async function dispatchFetch(url, { mode = 'cors', method = 'GET' } = {}) {
    let responsePromise = null;
    const waitPromises = [];
    const event = {
      request: new MockRequest(url, { mode, method }),
      respondWith(promise) {
        responsePromise = promise;
      },
      waitUntil(promise) {
        waitPromises.push(promise);
      },
    };
    events.get('fetch')(event);
    const response = responsePromise ? await responsePromise : undefined;
    await Promise.all(waitPromises);
    return response;
  }

  return {
    origin,
    events,
    cacheStores,
    fetchCalls,
    makeResponse,
    dispatchFetch,
    wasClaimed: () => claimed,
  };
}

test('formatDcmDump formats headers, tags, sequences, binary previews, multiline values, and edit statuses', async () => {
  assert.equal(formatDcmDump(null), '');

  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'sample_dump.dcm');
  const patientName = doc.datasetNodes.find((n) => n.tag === '00100010');
  patientName.value = 'DOE^JANE\nLINE2';
  patientName.status = 'modified';

  const addedNode = {
    tag: '0008103E',
    formattedTag: '(0008,103E)',
    vr: 'LO',
    keyword: 'SeriesDescription',
    value: 'ADDED SERIES',
    status: 'added',
    isSequence: false,
    isBinary: false,
    rawLength: 12,
  };
  const deletedNode = {
    tag: '00081090',
    formattedTag: '(0008,1090)',
    vr: 'LO',
    keyword: 'ManufacturerModelName',
    value: 'OLD MODEL',
    status: 'deleted',
    isSequence: false,
    isBinary: false,
    rawLength: 9,
  };
  const emptyBinaryNode = {
    tag: '00091001',
    formattedTag: '(0009,1001)',
    vr: 'OB',
    keyword: 'PrivateDataEmpty',
    value: '',
    status: 'unchanged',
    isSequence: false,
    isBinary: true,
    rawLength: 0,
    rawBytes: new Uint8Array(0),
  };
  const seqNode = {
    tag: '00081115',
    formattedTag: '(0008,1115)',
    vr: 'SQ',
    keyword: 'ReferencedSeriesSequence',
    status: 'unchanged',
    isSequence: true,
    undefinedLength: true,
    rawLength: 0xffffffff,
    items: [
      {
        children: [
          {
            tag: '0020000E',
            formattedTag: '(0020,000E)',
            vr: 'UI',
            keyword: 'SeriesInstanceUID',
            value: '1.2.840.10008.1.2.3',
            status: 'unchanged',
            isSequence: false,
            isBinary: false,
            rawLength: 20,
          },
        ],
      },
    ],
  };

  doc.datasetNodes.push(addedNode, deletedNode, emptyBinaryNode, seqNode);

  const dumpDefault = formatDcmDump(doc);
  assert.match(dumpDefault, /^# Dicom-File-Format\n# File: sample_dump\.dcm/m);
  assert.match(dumpDefault, /# Dicom-Meta-Information-Header/);
  assert.match(dumpDefault, /# Dicom-Data-Set/);
  assert.match(dumpDefault, /\(0002,0010\) UI \[1\.2\.840\.10008\.1\.2\.1\]/);
  assert.match(dumpDefault, /\(0010,0010\) PN \[DOE\^JANE\\nLINE2\].*PatientName \[MOD\]/);
  assert.match(dumpDefault, /\(0008,103e\) LO \[ADDED SERIES\].*SeriesDescription \[ADD\]/);
  assert.equal(dumpDefault.includes('OLD MODEL'), false);
  assert.match(dumpDefault, /\(0009,1001\) OB \(no value available\)/);
  assert.match(dumpDefault, /\(0008,1115\) SQ \(Sequence with undefined length #=1\).*u\/l, 1 ReferencedSeriesSequence/);
  assert.match(dumpDefault, /\(fffe,e000\) na \(Item #0 with 1 tag\(s\)\)/);
  assert.match(dumpDefault, /\(fffe,e00d\) na \(ItemDelimitationItem\)/);
  assert.match(dumpDefault, /\(fffe,e0dd\) na \(SequenceDelimitationItem\)/);
  assert.match(dumpDefault, /\(7fe0,0010\) OW [0-9a-f]{2}\\[0-9a-f]{2}.*\\\.\.\. \(\d+ bytes\)/);

  const dumpWithDeleted = formatDcmDump(doc, { includeDeleted: true });
  assert.match(dumpWithDeleted, /\(0008,1090\) LO \[OLD MODEL\].*ManufacturerModelName \[DEL\]/);
});

test('formatDicomJson btoa chunk fallback matches native base64 when Uint8Array.prototype.toBase64 is unavailable', () => {
  const payload = new Uint8Array(24 * 1024 * 2 + 17);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

  const bigEndianOw = new Uint8Array([0x12, 0x34, 0xab, 0xcd]);
  const doc = {
    littleEndian: false,
    datasetNodes: [
      {
        tag: '7FE00010',
        vr: 'OB',
        isBinary: true,
        isSequence: false,
        status: 'unchanged',
        rawBytes: payload,
      },
      {
        tag: '60003000',
        vr: 'OW',
        isBinary: true,
        isSequence: false,
        status: 'unchanged',
        rawBytes: bigEndianOw,
      },
    ],
  };

  const expectedObBase64 = Buffer.from(payload).toString('base64');
  const expectedOwBase64 = Buffer.from([0x34, 0x12, 0xcd, 0xab]).toString('base64');
  const nativeJson = formatDicomJson(doc);

  const hadOwn = Object.prototype.hasOwnProperty.call(Uint8Array.prototype, 'toBase64');
  const originalDesc = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  try {
    Object.defineProperty(Uint8Array.prototype, 'toBase64', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    assert.equal(typeof new Uint8Array(1).toBase64, 'undefined');

    const fallbackJson = formatDicomJson(doc);
    assert.equal(fallbackJson, nativeJson);

    const parsed = JSON.parse(fallbackJson);
    assert.equal(parsed['7FE00010'].InlineBinary, expectedObBase64);
    assert.equal(parsed['60003000'].InlineBinary, expectedOwBase64);
  } finally {
    if (hadOwn && originalDesc) {
      Object.defineProperty(Uint8Array.prototype, 'toBase64', originalDesc);
    } else {
      delete Uint8Array.prototype.toBase64;
    }
  }

  if (hadOwn && originalDesc) {
    assert.equal(Uint8Array.prototype.toBase64, originalDesc.value);
  }
});

test('service worker prioritizes exact versioned cache hits, rejects offline version mismatches, and avoids cross-version cache pollution', async () => {
  let online = true;
  const harness = createSwHarness({
    cacheVersion: 'abc12345',
    fetchImpl: async (url, _init, makeResponse) => {
      if (!online) throw new Error('offline');
      return makeResponse(`network:${url}`, { status: 200, type: 'basic' });
    },
  });

  // Precache abc12345 assets into dcm-editor-abc12345
  const cache = await harness.cacheStores.get('dcm-editor-abc12345') ?? new Map();
  harness.cacheStores.set('dcm-editor-abc12345', cache);
  const mainV1Url = `${harness.origin}/src/main.js?v=abc12345`;
  cache.set(mainV1Url, harness.makeResponse('cached:abc12345:main.js'));
  cache.set(`${harness.origin}/index.html`, harness.makeResponse('cached:abc12345:index.html'));
  cache.set(`${harness.origin}/`, harness.makeResponse('cached:abc12345:root'));

  // 1) Exact versioned asset hit serves cache directly without hitting network (prevents pre-deploy hash from fetching/caching new JS)
  const exactRes = await harness.dispatchFetch(mainV1Url);
  assert.equal(exactRes.status, 200);
  assert.equal(await exactRes.text(), 'cached:abc12345:main.js');
  assert.equal(harness.fetchCalls.length, 0);

  // 2) Online request for a different version does NOT pollute dcm-editor-abc12345 or overwrite ?v=abc12345
  const mainV2Url = `${harness.origin}/src/main.js?v=def67890`;
  const onlineMismatchRes = await harness.dispatchFetch(mainV2Url);
  assert.equal(onlineMismatchRes.status, 200);
  assert.equal(await onlineMismatchRes.text(), `network:${mainV2Url}`);
  assert.equal(cache.has(mainV2Url), false);
  assert.equal(await cache.get(mainV1Url).text(), 'cached:abc12345:main.js');

  // 3) Online navigation in production mode does not overwrite the version-matched precached shell
  const navOnline = await harness.dispatchFetch(`${harness.origin}/`, { mode: 'navigate' });
  assert.equal(navOnline.status, 200);
  assert.equal(await cache.get(`${harness.origin}/`).text(), 'cached:abc12345:root');

  // 4) Offline request with a mismatched ?v= query MUST NOT fall back via ignoreSearch to ?v=abc12345
  online = false;
  const offlineMismatchRes = await harness.dispatchFetch(`${harness.origin}/src/main.js?v=old00000`);
  assert.equal(offlineMismatchRes.status, 503);

  // 5) Offline navigation with non-version search query still falls back to cached shell
  const offlineNavRes = await harness.dispatchFetch(`${harness.origin}/?source=pwa`, { mode: 'navigate' });
  assert.equal(offlineNavRes.status, 200);
  assert.equal(await offlineNavRes.text(), 'cached:abc12345:root');

  // 6) Activate purges old dcm-editor-* caches while keeping current CACHE_NAME
  harness.cacheStores.set('dcm-editor-old00000', new Map());
  harness.cacheStores.set('other-app-cache', new Map());
  let activated;
  harness.events.get('activate')({ waitUntil: (p) => { activated = p; } });
  await activated;
  assert.equal(harness.cacheStores.has('dcm-editor-old00000'), false);
  assert.equal(harness.cacheStores.has('dcm-editor-abc12345'), true);
  assert.equal(harness.cacheStores.has('other-app-cache'), true);
  assert.equal(harness.wasClaimed(), true);
});

test('README, manifest.webmanifest, index.html JSON-LD, and deploy.yml stay consistent', () => {
  const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
  assert.match(readme, /node --test tests\/\*\.test\.mjs/);
  assert.equal(readme.includes('node --test tests/dicom-regressions.test.mjs'), false);
  assert.match(readme, /Tree \| Pixel \| SR \| Raw \| Compare/);
  assert.equal(readme.includes('Tree | SR | Raw | Compare'), false);
  assert.equal(readme.includes('Tree | Pixel | Raw | Compare'), false);
  assert.equal(readme.includes('`Tree` / `Raw` / `Compare`'), false);
  assert.match(readme, /ASCII.*Latin-1.*UTF-8/i);
  assert.match(readme, /ISO 2022 IR 149/);

  const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', ROOT), 'utf8'));
  assert.equal(Array.isArray(manifest.file_handlers), true);
  assert.deepEqual(manifest.file_handlers[0].accept['application/dicom'], ['.dcm', '.dicom']);
  assert.deepEqual(manifest.file_handlers[0].accept['application/gzip'], ['.dcm.gz']);

  const html = readFileSync(new URL('index.html', ROOT), 'utf8');
  const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch, 'index.html should contain JSON-LD script');
  const ldJson = JSON.parse(ldMatch[1]);
  const appNode = ldJson['@graph'].find((item) => item['@type'] === 'WebApplication');
  assert.ok(appNode, 'JSON-LD should contain WebApplication');
  assert.match(appNode.dateModified, /^\d{4}-\d{2}-\d{2}$/);

  const deployYml = readFileSync(new URL('.github/workflows/deploy.yml', ROOT), 'utf8');
  assert.match(deployYml, /node --test tests\/\*\.test\.mjs/);
  assert.match(deployYml, /dateModified/);
  assert.match(deployYml, /<lastmod>/);
  assert.match(deployYml, /CACHE_VERSION/);
});
