import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { formatDcmDump, formatDicomJson } from '../src/dicom/dcmdump.js';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { runDicomQaCheck } from '../src/dicom/qaChecker.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { extractSrDocument, formatSrMarkdown, isSrDocument } from '../src/dicom/srParser.js';
import { buildPages, renderPage, PAGES } from '../scripts/build-pages.mjs';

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

test('GLOSSARY.md defines core domain terms without implementation file leaks and is linked from README.md', () => {
  const glossary = readFileSync(new URL('GLOSSARY.md', ROOT), 'utf8');
  assert.ok(glossary.trim().length > 0, 'GLOSSARY.md should not be empty');
  assert.match(glossary, /^## Language$/m);
  assert.match(glossary, /^_Avoid_:/m);

  const requiredTerms = [
    'DICOM Document',
    'Document Session',
    'Workspace',
    'File Meta',
    'Dataset',
    'Tag Node',
    'Sequence (SQ)',
    'Transfer Syntax',
    'Save Baseline',
    'De-identification',
    'PHI Profile',
    'Structured Report (SR)',
    'Pixel Viewport',
    'Window/Level',
    'Overlay Plane',
    'Read-Only Tag',
  ];
  for (const term of requiredTerms) {
    assert.ok(
      glossary.includes(`**${term}**:`),
      `GLOSSARY.md should define **${term}**:`
    );
  }

  assert.equal(/\b[\w/-]+\.(?:js|mjs|css|html)\b/i.test(glossary), false, 'GLOSSARY.md must not reference implementation filenames');

  const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
  assert.match(readme, /\[GLOSSARY\.md\]\(\.\/GLOSSARY\.md\)/);
});

test('isSrDocument detects SR documents by ContentSequence, Modality, or SR SOP Class UID and ignores deleted sequences', () => {
  assert.equal(isSrDocument(null), false);
  assert.equal(isSrDocument({ datasetNodes: [] }), false);

  assert.equal(
    isSrDocument({
      datasetNodes: [
        { tag: '00080060', value: 'CT', status: 'unchanged', isSequence: false, isBinary: false },
        { tag: '00080016', value: '1.2.840.10008.5.1.4.1.1.2', status: 'unchanged', isSequence: false, isBinary: false },
      ],
    }),
    false
  );

  assert.equal(
    isSrDocument({
      datasetNodes: [
        { tag: '0040A730', isSequence: true, status: 'deleted', items: [] },
      ],
    }),
    false
  );

  assert.equal(
    isSrDocument({
      datasetNodes: [
        { tag: '0040A730', isSequence: true, status: 'unchanged', items: [] },
      ],
    }),
    true
  );

  assert.equal(
    isSrDocument({
      datasetNodes: [
        { tag: '00080060', value: 'sr', status: 'unchanged', isSequence: false, isBinary: false },
      ],
    }),
    true
  );

  assert.equal(
    isSrDocument({
      datasetNodes: [
        { tag: '00080016', value: '1.2.840.10008.5.1.4.1.1.88.22', status: 'unchanged', isSequence: false, isBinary: false },
      ],
    }),
    true
  );
});

test('extractSrDocument and formatSrMarkdown parse nested SR content trees and render Markdown', () => {
  assert.equal(extractSrDocument(null), null);
  assert.equal(formatSrMarkdown(null), '');

  const node = (tag, value, extra = {}) => ({
    id: extra.id || `id_${tag}_${Math.random().toString(36).slice(2, 6)}`,
    tag,
    value,
    status: extra.status || 'unchanged',
    isBinary: false,
    isSequence: false,
    ...extra,
  });
  const seq = (tag, items, extra = {}) => ({
    id: extra.id || `seq_${tag}`,
    tag,
    status: extra.status || 'unchanged',
    isBinary: false,
    isSequence: true,
    items,
  });
  const codeSeq = (tag, codeValue, scheme, meaning) =>
    seq(tag, [{
      id: `item_${tag}_${codeValue}`,
      children: [
        node('00080100', codeValue),
        node('00080102', scheme),
        node('00080104', meaning),
      ],
    }]);

  const doc = {
    datasetNodes: [
      node('00080016', '1.2.840.10008.5.1.4.1.1.88.22'),
      node('00080023', '20260415'),
      node('00080033', '093045'),
      node('00100010', 'DOE^JANE'),
      node('00100020', 'P-1001'),
      node('0040A491', 'COMPLETE'),
      node('0040A493', 'VERIFIED'),
      codeSeq('0040A043', '18748-4', 'LN', 'Diagnostic Imaging Report'),
      seq('0040A730', [
        {
          id: 'item_findings',
          children: [
            node('0040A040', 'CONTAINER'),
            node('0040A010', 'CONTAINS'),
            node('0040A050', 'SEPARATE'),
            codeSeq('0040A043', '121070', 'DCM', 'Findings'),
            seq('0040A730', [
              {
                id: 'item_text',
                children: [
                  node('0040A040', 'TEXT'),
                  node('0040A010', 'CONTAINS'),
                  codeSeq('0040A043', '121071', 'DCM', 'Finding'),
                  node('0040A160', 'No acute cardiopulmonary abnormality.', { id: 'text_val_node' }),
                ],
              },
              {
                id: 'item_code',
                children: [
                  node('0040A040', 'CODE'),
                  node('0040A010', 'CONTAINS'),
                  codeSeq('0040A043', '111001', 'DCM', 'Algorithm'),
                  codeSeq('0040A168', 'M-00100', 'SRT', 'Normal'),
                ],
              },
              {
                id: 'item_num',
                children: [
                  node('0040A040', 'NUM'),
                  node('0040A010', 'CONTAINS'),
                  codeSeq('0040A043', '410668003', 'SCT', 'Length'),
                  seq('0040A300', [{
                    id: 'meas_1',
                    children: [
                      node('0040A30A', '12.5', { id: 'num_val_node' }),
                      codeSeq('004008EA', 'mm', 'UCUM', 'millimeter'),
                    ],
                  }]),
                ],
              },
              {
                id: 'item_num_qual',
                children: [
                  node('0040A040', 'NUM'),
                  node('0040A010', 'CONTAINS'),
                  codeSeq('0040A043', '410668004', 'SCT', 'Width'),
                  codeSeq('0040A301', '114006', 'DCM', 'Measurement failure'),
                ],
              },
              {
                id: 'item_pname',
                children: [
                  node('0040A040', 'PNAME'),
                  node('0040A010', 'HAS OBS CONTEXT'),
                  codeSeq('0040A043', '121008', 'DCM', 'Person Observer Name'),
                  node('0040A123', 'SMITH^JOHN'),
                ],
              },
              {
                id: 'item_date',
                children: [
                  node('0040A040', 'DATE'),
                  codeSeq('0040A043', '111526', 'DCM', 'DateTime Started'),
                  node('0040A121', '20260414'),
                ],
              },
              {
                id: 'item_time',
                children: [
                  node('0040A040', 'TIME'),
                  codeSeq('0040A043', '111527', 'DCM', 'Time Started'),
                  node('0040A122', '081530'),
                ],
              },
              {
                id: 'item_uidref',
                children: [
                  node('0040A040', 'UIDREF'),
                  codeSeq('0040A043', '112002', 'DCM', 'Series Instance UID'),
                  node('0040A124', '1.2.840.10008.5.1.4.1.1.2'),
                ],
              },
              {
                id: 'item_image',
                children: [
                  node('0040A040', 'IMAGE'),
                  node('0040A010', 'INFERRED FROM'),
                  seq('00081199', [
                    {
                      id: 'ref_1',
                      children: [
                        node('00081150', '1.2.840.10008.5.1.4.1.1.2'),
                        node('00081155', '1.2.3.4.5'),
                        node('00081160', '3'),
                      ],
                    },
                    {
                      id: 'ref_2',
                      children: [
                        node('00081150', '1.2.840.10008.5.1.4.1.1.2'),
                        node('00081155', '1.2.3.4.6'),
                      ],
                    },
                  ]),
                ],
              },
              {
                id: 'item_scoord',
                children: [
                  node('0040A040', 'SCOORD'),
                  node('00700023', 'POLYLINE'),
                  node('00700022', '10\\20\\30\\40\\50\\60'),
                ],
              },
            ]),
          ],
        },
      ]),
    ],
  };

  const sr = extractSrDocument(doc);
  assert.equal(sr.title, 'Diagnostic Imaging Report');
  assert.equal(sr.titleCode, 'Diagnostic Imaging Report (18748-4, LN)');
  assert.equal(sr.completionFlag, 'COMPLETE');
  assert.equal(sr.verificationFlag, 'VERIFIED');
  assert.equal(sr.contentDate, '2026-04-15');
  assert.equal(sr.contentTime, '09:30:45');
  assert.equal(sr.patientName, 'DOE^JANE');
  assert.equal(sr.patientId, 'P-1001');
  assert.equal(sr.totalCount, 11);

  const root = sr.items[0];
  assert.equal(root.valueType, 'CONTAINER');
  assert.equal(root.valueDetail, 'SEPARATE');
  assert.equal(root.children.length, 10);

  const [textItem, codeItem, numItem, numQualItem, pnameItem, dateItem, timeItem, uidItem, imgItem, scoordItem] = root.children;
  assert.equal(textItem.valueText, 'No acute cardiopulmonary abnormality.');
  assert.equal(textItem.jumpNodeId, 'text_val_node');
  assert.equal(codeItem.valueText, 'Normal');
  assert.equal(codeItem.valueDetail, 'M-00100, SRT');
  assert.equal(numItem.valueText, '12.5 mm');
  assert.equal(numItem.valueDetail, 'millimeter');
  assert.equal(numItem.jumpNodeId, 'num_val_node');
  assert.equal(numQualItem.valueText, 'Measurement failure (114006, DCM)');
  assert.equal(pnameItem.valueText, 'SMITH^JOHN');
  assert.equal(dateItem.valueText, '2026-04-14');
  assert.equal(timeItem.valueText, '08:15:30');
  assert.equal(uidItem.valueText, '1.2.840.10008.5.1.4.1.1.2');
  assert.match(uidItem.valueDetail, /CT Image Storage/i);
  assert.equal(imgItem.valueText, '1.2.3.4.5');
  assert.match(imgItem.valueDetail, /CT Image Storage.*Frame 3.*\+1 more/);
  assert.equal(scoordItem.valueText, 'POLYLINE');
  assert.equal(scoordItem.valueDetail, '3 pt(s) [10.0, 20.0, 30.0, 40.0, …]');

  const md = formatSrMarkdown(sr, 'report.dcm');
  assert.match(md, /^# Diagnostic Imaging Report/m);
  assert.match(md, /^- \*\*File:\*\* report\.dcm$/m);
  assert.match(md, /^- \*\*Status:\*\* COMPLETE \/ VERIFIED$/m);
  assert.match(md, /^- \*\*Content Date\/Time:\*\* 2026-04-15 09:30:45$/m);
  assert.match(md, /^- \*\*Patient:\*\* DOE\^JANE \(P-1001\)$/m);
  assert.match(md, /^- \*\*\[CONTAINER\]\*\* CONTAINS Findings: SEPARATE$/m);
  assert.match(md, /^  - \*\*\[TEXT\]\*\* CONTAINS Finding: No acute cardiopulmonary abnormality\.$/m);
  assert.match(md, /^  - \*\*\[NUM\]\*\* CONTAINS Length: 12\.5 mm \(millimeter\)$/m);
  assert.match(md, /^  - \*\*\[SCOORD\]\*\* SCOORD: POLYLINE \(3 pt\(s\) \[10\.0, 20\.0, 30\.0, 40\.0, …\]\)$/m);
});

function collectSourceFiles(dirUrl, ext = '.js') {
  const files = [];
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const childUrl = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dirUrl);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(childUrl, ext));
    } else if (entry.name.endsWith(ext)) {
      files.push(childUrl);
    }
  }
  return files;
}

test('architectural guards prevent reintroduction of removed leak/duplication patterns and reverse IO->UI imports', () => {
  const srcFiles = collectSourceFiles(new URL('src/', ROOT), '.js');
  assert.ok(srcFiles.length > 0, 'Expected JS source files under src/');

  for (const fileUrl of srcFiles) {
    const relPath = fileUrl.pathname.slice(ROOT.pathname.length);
    const source = readFileSync(fileUrl, 'utf8');

    assert.equal(
      source.includes('readOnlyContextDoc'),
      false,
      `${relPath} must not reintroduce global readOnlyContextDoc`
    );
    assert.equal(
      source.includes('lastAnonymizeDateSkips'),
      false,
      `${relPath} must not reintroduce side-channel field lastAnonymizeDateSkips`
    );
    assert.equal(
      source.includes('lastAnonymizeUnsafePhiTags'),
      false,
      `${relPath} must not reintroduce side-channel field lastAnonymizeUnsafePhiTags`
    );
  }

  const rawViewSource = readFileSync(new URL('src/ui/rawView.js', ROOT), 'utf8');
  assert.equal(
    rawViewSource.includes('findSerializedLandmarks'),
    false,
    'src/ui/rawView.js must not reintroduce duplicate findSerializedLandmarks parser'
  );

  const ioFiles = collectSourceFiles(new URL('src/io/', ROOT), '.js');
  assert.ok(ioFiles.length > 0, 'Expected JS source files under src/io/');
  for (const fileUrl of ioFiles) {
    const relPath = fileUrl.pathname.slice(ROOT.pathname.length);
    const source = readFileSync(fileUrl, 'utf8');
    assert.equal(
      source.includes('../ui/'),
      false,
      `${relPath} must not import or reference ../ui/`
    );
  }
});

test('runDicomQaCheck handles clean sample, missing required tags, raw/DICOMDIR/SR rules, and PHI sequences', async () => {
  assert.deepEqual(runDicomQaCheck(null), {
    errors: [],
    warnings: [],
    infos: [],
    phiCount: 0,
    checkedRules: 0,
  });

  // 1) Clean generated sample: 0 errors, 0 warnings, PHI advisory present
  const sampleDoc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'sample_qa.dcm');
  const cleanQa = runDicomQaCheck(sampleDoc);
  assert.equal(cleanQa.errors.length, 0);
  assert.equal(cleanQa.warnings.length, 0);
  assert.ok(cleanQa.phiCount > 0, 'Generated sample should contain PHI tags');
  assert.ok(
    cleanQa.infos.some((i) => i.code === 'qaPhiPresent' && i.params?.count === cleanQa.phiCount),
    'Clean sample should report qaPhiPresent with matching phiCount'
  );
  assert.ok(cleanQa.checkedRules >= 4);

  // 2) Missing required File Meta tag and core dataset tag
  const implUid = sampleDoc.metaNodes.find((n) => n.tag === '00020012');
  implUid.status = 'deleted';
  const modality = sampleDoc.datasetNodes.find((n) => n.tag === '00080060');
  modality.status = 'deleted';
  const studyUid = sampleDoc.datasetNodes.find((n) => n.tag === '0020000D');
  studyUid.value = '   ';

  const missingQa = runDicomQaCheck(sampleDoc);
  assert.ok(
    missingQa.errors.some((e) => e.code === 'qaMissingTag' && e.tag === '(0002,0012)'),
    'Missing File Meta ImplementationClassUID should produce an error'
  );
  assert.ok(
    missingQa.warnings.some((w) => w.code === 'qaMissingTag' && w.tag === '(0008,0060)'),
    'Deleted Modality should produce a warning'
  );
  assert.ok(
    missingQa.warnings.some((w) => w.code === 'qaMissingTag' && w.tag === '(0020,000D)'),
    'Blank StudyInstanceUID should produce a warning'
  );

  // 3) PHI sequence detection (active vs deleted) and raw/SR edge cases
  const phiSeqDoc = {
    hasPart10Header: false,
    metaNodes: [],
    datasetNodes: [
      { id: 'n_sopc', tag: '00080016', value: '1.2.840.10008.5.1.4.1.1.88.11', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_sopi', tag: '00080018', value: '1.2.3.4', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_study', tag: '0020000D', value: '1.2.3.5', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_series', tag: '0020000E', value: '1.2.3.6', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_mod', tag: '00080060', value: 'SR', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_comp', tag: '0040A491', value: 'DRAFT', status: 'unchanged', isBinary: false, isSequence: false },
      { id: 'n_verif', tag: '0040A493', value: 'PENDING', status: 'unchanged', isBinary: false, isSequence: false },
      // Active PHI sequence (ReferringPhysicianIdentificationSequence)
      {
        id: 'seq_phi_active',
        tag: '00080096',
        vr: 'SQ',
        status: 'unchanged',
        isBinary: false,
        isSequence: true,
        items: [
          {
            children: [
              { id: 'n_nested_phi', tag: '00100010', value: 'DOE^JOHN', status: 'unchanged', isBinary: false, isSequence: false },
            ],
          },
        ],
      },
      // Deleted PHI sequence (must be excluded along with its children)
      {
        id: 'seq_phi_deleted',
        tag: '00101002',
        vr: 'SQ',
        status: 'deleted',
        isBinary: false,
        isSequence: true,
        items: [
          {
            children: [
              { id: 'n_deleted_child_phi', tag: '00100020', value: 'P-999', status: 'unchanged', isBinary: false, isSequence: false },
            ],
          },
        ],
      },
    ],
  };

  const srPhiQa = runDicomQaCheck(phiSeqDoc);
  assert.equal(srPhiQa.errors.length, 0);
  // 3 instance/study/series UIDs + 1 active PHI sequence (0008,0096) + 1 active nested PatientName = 5
  assert.equal(srPhiQa.phiCount, 5, 'Should count active UIDs, active PHI sequence, and nested PHI tag while excluding deleted PHI sequence');
  assert.ok(srPhiQa.infos.some((i) => i.code === 'qaRawNoPart10'));
  assert.ok(srPhiQa.infos.some((i) => i.code === 'qaPhiPresent' && i.params?.count === 5));
  assert.ok(srPhiQa.warnings.some((w) => w.code === 'qaMissingTag' && w.tag === '(0040,A730)'));
  assert.ok(srPhiQa.warnings.some((w) => w.code === 'qaSrFlagInvalid' && w.tag === '(0040,A491)'));
  assert.ok(srPhiQa.warnings.some((w) => w.code === 'qaSrFlagInvalid' && w.tag === '(0040,A493)'));

  // Deleting the active PHI sequence must drop phiCount by 2 (the sequence + its nested child)
  phiSeqDoc.datasetNodes.find((n) => n.id === 'seq_phi_active').status = 'deleted';
  const afterDeleteQa = runDicomQaCheck(phiSeqDoc);
  assert.equal(afterDeleteQa.phiCount, 3);
});

test('localized static pages (index.html and ko/index.html) stay fresh, idempotent, and SEO-consistent with sitemap and CI', () => {
  const generated = buildPages(ROOT);
  const enHtml = readFileSync(new URL('index.html', ROOT), 'utf8');
  const koHtml = readFileSync(new URL('ko/index.html', ROOT), 'utf8');

  // Committed files match generator output and re-rendering is idempotent
  assert.equal(enHtml, generated['index.html'], 'index.html is stale; run `node scripts/build-pages.mjs`');
  assert.equal(koHtml, generated['ko/index.html'], 'ko/index.html is stale; run `node scripts/build-pages.mjs`');
  assert.equal(renderPage(enHtml, 'en'), enHtml, 'renderPage(en) must be idempotent');
  assert.equal(renderPage(enHtml, 'ko'), koHtml, 'renderPage(ko) must be reproducible from English index.html');
  assert.equal(renderPage(koHtml, 'en'), enHtml, 'renderPage(en) must be reproducible from ko/index.html');

  // Root (English) static SEO invariants
  assert.match(enHtml, /<html lang="en"(?:\s|>)/);
  assert.match(enHtml, /<link rel="canonical" href="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(enHtml, /<link rel="alternate" hreflang="en" href="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(enHtml, /<link rel="alternate" hreflang="ko" href="https:\/\/dcm\.tyty\.uk\/ko\/" \/>/);
  assert.match(enHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(enHtml, /<meta property="og:locale" content="en_US" \/>/);
  assert.match(enHtml, /<meta property="og:url" content="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(enHtml, /<h1><span class="welcome-kicker"[^>]*>Free Online DICOM Tag Editor<\/span>/);
  assert.match(enHtml, /<link rel="manifest" href="\.\/manifest\.webmanifest" \/>/);
  assert.match(enHtml, /<link rel="stylesheet" href="\.\/src\/styles\.css" \/>/);
  assert.match(enHtml, /<script type="module" src="\.\/src\/main\.js"><\/script>/);
  assert.match(enHtml, /<a class="lang-alt-link" id="lang-alt-link" href="\.\/ko\/" hreflang="ko" lang="ko">한국어<\/a>/);

  // No leaked Korean UI copy in static English page (only decorative PN mock and the ko switcher link)
  const enWithoutAllowedHangul = enHtml
    .replaceAll('BRAIN^PHANTOM=뇌^팬텀', '')
    .replaceAll('>한국어</a>', '></a>');
  assert.equal(/[가-힣]/.test(enWithoutAllowedHangul), false, 'index.html should not contain untranslated Hangul');

  // Korean (/ko/) static SEO invariants
  assert.match(koHtml, /<html lang="ko"(?:\s|>)/);
  assert.match(koHtml, /<link rel="canonical" href="https:\/\/dcm\.tyty\.uk\/ko\/" \/>/);
  assert.match(koHtml, /<link rel="alternate" hreflang="en" href="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(koHtml, /<link rel="alternate" hreflang="ko" href="https:\/\/dcm\.tyty\.uk\/ko\/" \/>/);
  assert.match(koHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/dcm\.tyty\.uk\/" \/>/);
  assert.match(koHtml, /<meta property="og:locale" content="ko_KR" \/>/);
  assert.match(koHtml, /<meta property="og:url" content="https:\/\/dcm\.tyty\.uk\/ko\/" \/>/);
  assert.match(koHtml, /<h1><span class="welcome-kicker"[^>]*>무료 온라인 DICOM 태그 편집기/);
  assert.match(koHtml, /<link rel="manifest" href="\.\.\/manifest\.webmanifest" \/>/);
  assert.match(koHtml, /<link rel="stylesheet" href="\.\.\/src\/styles\.css" \/>/);
  assert.match(koHtml, /<script type="module" src="\.\.\/src\/main\.js"><\/script>/);
  assert.match(koHtml, /<a class="lang-alt-link" id="lang-alt-link" href="\.\.\/" hreflang="en" lang="en">English<\/a>/);

  // JSON-LD stays valid and localized per page
  const parseLd = (html) => JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const enLd = parseLd(enHtml);
  const koLd = parseLd(koHtml);
  const enApp = enLd['@graph'].find((n) => n['@type'] === 'WebApplication');
  const koApp = koLd['@graph'].find((n) => n['@type'] === 'WebApplication');
  assert.equal(enApp.url, PAGES.en.url);
  assert.equal(enApp.inLanguage, 'en');
  assert.equal(koApp.url, PAGES.ko.url);
  assert.equal(koApp.inLanguage, 'ko');
  assert.equal(enApp.dateModified, koApp.dateModified);

  const enFaq = enLd['@graph'].find((n) => n['@type'] === 'FAQPage');
  const koFaq = koLd['@graph'].find((n) => n['@type'] === 'FAQPage');
  assert.equal(enFaq.mainEntity.length, 5);
  assert.equal(koFaq.mainEntity.length, 5);
  assert.equal(/[가-힣]/.test(JSON.stringify(enFaq)), false);
  assert.equal(/[가-힣]/.test(JSON.stringify(koFaq)), true);

  // sitemap.xml covers both URLs with bidirectional xhtml:link alternates and matching lastmod
  const sitemap = readFileSync(new URL('sitemap.xml', ROOT), 'utf8');
  assert.match(sitemap, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.match(sitemap, /<loc>https:\/\/dcm\.tyty\.uk\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/dcm\.tyty\.uk\/ko\/<\/loc>/);
  assert.equal((sitemap.match(/hreflang="ko"/g) || []).length, 2);
  assert.equal((sitemap.match(/hreflang="en"/g) || []).length, 2);
  assert.equal((sitemap.match(/hreflang="x-default"/g) || []).length, 2);
  const lastmods = Array.from(sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g), (m) => m[1]);
  assert.equal(lastmods.length, 2);
  for (const lm of lastmods) assert.equal(lm, enApp.dateModified);

  // deploy.yml verifies generated pages, copies ko/, and cache-busts both index.html and ko/index.html
  const deployYml = readFileSync(new URL('.github/workflows/deploy.yml', ROOT), 'utf8');
  assert.match(deployYml, /node scripts\/build-pages\.mjs --check/);
  assert.match(deployYml, /cp -r src icons ko _site\//);
  assert.match(deployYml, /_site\/ko\/index\.html/);
});

test('service worker precaches /ko/ shell and falls back to cached Korean shell when offline', async () => {
  const harness = createSwHarness({
    cacheVersion: 'abc12345',
    fetchImpl: async (url, _init, makeResponse) => makeResponse(`fresh:${url}`, { status: 200, type: 'basic' }),
  });

  let installed;
  harness.events.get('install')({ waitUntil: (p) => { installed = p; } });
  await installed;

  const cache = harness.cacheStores.get('dcm-editor-abc12345');
  assert.ok(cache.has(`${harness.origin}/ko/`), 'SW must precache ./ko/');
  assert.ok(cache.has(`${harness.origin}/ko/index.html`), 'SW must precache ./ko/index.html');

  // Offline navigation under /ko/ should resolve to the cached Korean shell
  const offlineHarness = createSwHarness({ cacheVersion: 'abc12345' });
  const offlineCache = new Map();
  offlineHarness.cacheStores.set('dcm-editor-abc12345', offlineCache);
  offlineCache.set(`${offlineHarness.origin}/index.html`, offlineHarness.makeResponse('en-shell'));
  offlineCache.set(`${offlineHarness.origin}/ko/index.html`, offlineHarness.makeResponse('ko-shell'));

  const koRes = await offlineHarness.dispatchFetch(`${offlineHarness.origin}/ko/?utm_source=test`, { mode: 'navigate' });
  assert.equal(koRes.status, 200);
  assert.equal(await koRes.text(), 'ko-shell');

  const enRes = await offlineHarness.dispatchFetch(`${offlineHarness.origin}/?utm_source=test`, { mode: 'navigate' });
  assert.equal(enRes.status, 200);
  assert.equal(await enRes.text(), 'en-shell');
});

test('i18n initial language honours <html lang="ko"> for crawlers/first-time /ko/ visitors while respecting saved preference', () => {
  const source = readFileSync(new URL('src/i18n.js', ROOT), 'utf8').replace(/^export /gm, '');
  const evalLang = ({ saved = null, htmlLang = 'en', navLang = 'en-US' }) =>
    runInNewContext(`${source}\ngetLang()`, {
      localStorage: { getItem: () => saved, setItem() {} },
      document: { documentElement: { getAttribute: (name) => (name === 'lang' ? htmlLang : null), lang: htmlLang } },
      navigator: { language: navLang },
    });

  // Crawler / English browser on / → English
  assert.equal(evalLang({ htmlLang: 'en', navLang: 'en-US' }), 'en');
  // Crawler / English browser on /ko/ → Korean
  assert.equal(evalLang({ htmlLang: 'ko', navLang: 'en-US' }), 'ko');
  // First-time Korean browser on / → Korean
  assert.equal(evalLang({ htmlLang: 'en', navLang: 'ko-KR' }), 'ko');
  // Explicit saved preference always wins
  assert.equal(evalLang({ saved: 'en', htmlLang: 'ko', navLang: 'ko-KR' }), 'en');
  assert.equal(evalLang({ saved: 'ko', htmlLang: 'en', navLang: 'en-US' }), 'ko');
});
