'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const {
  ROOT_DIR,
  loadProjectModule,
  httpRequest,
  postJson,
  createMockOllamaServer,
  startTestServer,
  createTestPngDataUrl,
  createTestJpegDataUrl,
  assertUnifiedAnalysisSchema,
  runCheckList
} = require('./helpers');

async function closeServerCleanly(srv) {
  if (!srv) return;
  if (typeof srv.closeAllConnections === 'function') {
    srv.closeAllConnections();
  }
  await new Promise((resolve) => srv.close(() => resolve()));
  if (typeof srv.unref === 'function') {
    srv.unref();
  }
}

function rawTcpRequest(baseUrl, rawPayload, timeoutMs = 5000) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const sock = net.createConnection({ host: u.hostname, port: Number(u.port) }, () => {
      sock.write(rawPayload);
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Raw TCP request timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    sock.on('data', (chunk) => chunks.push(chunk));
    sock.on('end', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(text);
      resolve({
        status: match ? Number(match[1]) : 0,
        raw: text
      });
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function sendChunkedOverLimit(baseUrl) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: '/api/analyze-image',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked'
        },
        timeout: 20000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );

    req.on('timeout', () => {
      if (!settled) {
        settled = true;
        req.destroy(new Error('Chunked 413 request timed out'));
        reject(new Error('Chunked 413 request timed out'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.write('{"image":"');
    const oneMbChunk = 'A'.repeat(1024 * 1024);
    for (let i = 0; i < 16; i += 1) {
      req.write(oneMbChunk);
    }
    req.end('"}');
  });
}

function createMockElement(tagName, id) {
  const listeners = {};
  const classes = new Set();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: id || '',
    className: '',
    dataset: {},
    style: {},
    children: [],
    hidden: false,
    disabled: false,
    checked: true,
    value: '',
    tabIndex: -1,
    clientWidth: 800,
    clientHeight: 500,
    _textContent: '',
    _rect: { left: 0, top: 0, width: 800, height: 500 },
    get textContent() {
      return this._textContent;
    },
    set textContent(val) {
      this._textContent = String(val);
      this.children = [];
    },
    setAttribute(k, v) {
      if (k.startsWith('data-')) {
        const prop = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[prop] = String(v);
      }
      this[k] = v;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatchEvent(evt) {
      const eventObj = Object.assign({ preventDefault() {}, target: this }, evt);
      const fns = listeners[evt.type] || [];
      for (const fn of fns) fn(eventObj);
    },
    click() {
      this.dispatchEvent({ type: 'click' });
    },
    scrollIntoView() {},
    getBoundingClientRect() {
      return this._rect;
    },
    classList: {
      add(c) {
        classes.add(c);
      },
      remove(c) {
        classes.delete(c);
      },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) {
            classes.delete(c);
            return false;
          }
          classes.add(c);
          return true;
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return Boolean(force);
      },
      contains(c) {
        return classes.has(c);
      }
    },
    querySelector(sel) {
      if (sel === '.status-label') {
        return el.children.find((c) => c.className === 'status-label') || null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.reference-item[data-box-id]') {
        return el.children.filter((c) => c.className === 'reference-item' && c.dataset.boxId !== undefined);
      }
      if (sel === '.preset-card') {
        return el.children.filter((c) => c.className === 'preset-card');
      }
      if (sel === '.tier-seg') {
        return el._tierSegs || [];
      }
      return [];
    }
  };
  return el;
}

function createMockDomEnv() {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'public', 'index.html'), 'utf8');
  const idMap = new Map();

  for (const m of html.matchAll(/id="([^"]+)"/g)) {
    const id = m[1];
    if (!idMap.has(id)) idMap.set(id, createMockElement('div', id));
  }

  const statusPill = idMap.get('engine-status-pill');
  const statusLabel = createMockElement('span', '');
  statusLabel.className = 'status-label';
  statusPill.appendChild(statusLabel);

  const sevCard = idMap.get('severity-card');
  sevCard._tierSegs = [1, 2, 3, 4].map((t) => {
    const seg = createMockElement('div', '');
    seg.dataset.tier = String(t);
    return seg;
  });

  const canvas = idMap.get('flood-canvas');
  const mockCtx = {
    save() {},
    restore() {},
    clearRect() {},
    drawImage() {},
    createLinearGradient() {
      return { addColorStop() {} };
    },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    roundRect() {},
    clip() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    fillRect() {},
    strokeRect() {},
    fillText() {},
    measureText(text) {
      return { width: String(text).length * 7 };
    },
    setTransform() {}
  };
  canvas.getContext = () => mockCtx;

  return { idMap, mockCtx };
}

async function run(ctx) {
  const { baseUrl } = ctx;
  const checks = [
    {
      id: 'T5-A01',
      feature: 'F8-PortCoercion',
      description: 'startServer(true) and startServer([0]) default to port 3000 (never 1 or 0), while startServer(0) binds ephemeral port',
      fn: async () => {
        const srvMod = loadProjectModule('server.js');
        for (const weirdPort of [true, [0], [3005], {}]) {
          let bound = null;
          try {
            bound = await srvMod.startServer(weirdPort, { ollamaUrl: 'http://127.0.0.1:59998' });
            assert.strictEqual(
              bound.port,
              3000,
              `Expected startServer(${JSON.stringify(weirdPort)}) to bind 3000, got ${bound.port}`
            );
          } catch (err) {
            assert.strictEqual(
              err.code,
              'EADDRINUSE',
              `Expected port 3000 or EADDRINUSE for ${JSON.stringify(weirdPort)}, got ${err.message}`
            );
          } finally {
            if (bound && bound.server) {
              await closeServerCleanly(bound.server);
            }
          }
        }

        const eph = await srvMod.startServer(0, { ollamaUrl: 'http://127.0.0.1:59998' });
        try {
          assert.ok(Number.isInteger(eph.port) && eph.port > 0 && eph.port !== 1);
        } finally {
          await closeServerCleanly(eph.server);
        }
      }
    },
    {
      id: 'T5-A02',
      feature: 'F8-PathHardening',
      description: 'Static server rejects Windows NTFS ADS colons (::$DATA, :Zone.Identifier), //evil.com/.., and malformed Host headers',
      fn: async () => {
        for (const adsPath of [
          '/samples/bellandur.jpg::$DATA',
          '/index.html::$DATA',
          '/index.html:Zone.Identifier',
          '/index.html%3A%3A%24DATA'
        ]) {
          const res = await httpRequest(baseUrl, adsPath);
          assert.strictEqual(res.status, 403, `Expected 403 for NTFS ADS path ${adsPath}, got ${res.status}`);
          assert.ok(!res.text.includes('<!DOCTYPE html>'), `ADS path ${adsPath} leaked HTML`);
        }

        const protoRel = await rawTcpRequest(
          baseUrl,
          'GET //evil.com/../package.json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
        );
        assert.ok(
          [400, 403, 404].includes(protoRel.status),
          `Expected 400/403/404 for //evil.com/../package.json, got ${protoRel.status}`
        );
        assert.ok(!protoRel.raw.includes('"hydrowatch"'), 'Protocol-relative traversal leaked package.json');

        const badHost = await rawTcpRequest(
          baseUrl,
          'GET / HTTP/1.1\r\nHost: [invalid:::host]\r\nConnection: close\r\n\r\n'
        );
        assert.ok(
          [400, 403, 404].includes(badHost.status),
          `Expected 400/403/404 for malformed Host header, got ${badHost.status}`
        );
        assert.ok(!badHost.raw.includes('<!DOCTYPE html>'), 'Malformed Host served index.html');
      }
    },
    {
      id: 'T5-A03',
      feature: 'F1xF9-RatioPrecedence',
      description: 'Invalid/null/boolean/non-positive submersionRatio never shadows valid submersionRatioHint across server & lib',
      fn: async () => {
        const vision = loadProjectModule('lib/ollama-vision.js');
        const png = createTestPngDataUrl();

        for (const badRatio of [null, 'abc', true, false, 0, -1, {}]) {
          const apiRes = await postJson(baseUrl, '/api/analyze-image', {
            image: png,
            anchorHint: 'curb',
            submersionRatio: badRatio,
            submersionRatioHint: 0.5,
            forceHeuristic: true
          });
          assert.strictEqual(apiRes.status, 200);
          assertUnifiedAnalysisSchema(apiRes.json, {
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true
          });
          assert.strictEqual(
            apiRes.json.depthCm,
            8,
            `API: badRatio=${JSON.stringify(badRatio)} shadowed submersionRatioHint=0.5 (depth=${apiRes.json.depthCm})`
          );
          assert.strictEqual(apiRes.json.detectedAnchor.submersionRatio, 0.5);

          const libRes = await vision.analyzeFloodImage({
            imageBase64: png,
            anchorHint: 'curb',
            submersionRatio: badRatio,
            submersionRatioHint: 0.5,
            forceHeuristic: true
          });
          assert.strictEqual(
            libRes.depthCm,
            8,
            `Lib: badRatio=${JSON.stringify(badRatio)} shadowed submersionRatioHint=0.5 (depth=${libRes.depthCm})`
          );
          assert.strictEqual(libRes.detectedAnchor.submersionRatio, 0.5);
        }

        const validOverride = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'curb',
          submersionRatio: 0.8,
          submersionRatioHint: 0.5,
          forceHeuristic: true
        });
        assert.strictEqual(validOverride.status, 200);
        assert.strictEqual(validOverride.json.depthCm, 12);
        assert.strictEqual(validOverride.json.detectedAnchor.submersionRatio, 0.8);
      }
    },
    {
      id: 'T5-A04',
      feature: 'F5xF9-TimeoutModelBounds',
      description: 'Extreme timeoutMs (1e12) is clamped cleanly without AbortSignal RangeError and blank model falls back to qwen3.5:4b',
      fn: async () => {
        const vision = loadProjectModule('lib/ollama-vision.js');
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const jpeg = createTestJpegDataUrl();
          mock.resetRequests();

          const apiRes = await postJson(sub.baseUrl, '/api/analyze-image', {
            image: jpeg,
            timeoutMs: 1e12,
            forceHeuristic: false
          });
          assert.strictEqual(apiRes.status, 200);
          assertUnifiedAnalysisSchema(apiRes.json, {
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false
          });
          assert.ok(
            mock.requests.some((r) => r.url.startsWith('/api/chat')),
            'Expected /api/chat to be called when timeoutMs is 1e12'
          );

          const statusRes = await vision.checkOllamaStatus(1e12, { ollamaUrl: mock.url });
          assert.strictEqual(statusRes.online, true);

          for (const blankModel of ['', '   ', null]) {
            const directRes = await vision.analyzeFloodImage({
              imageBase64: jpeg,
              model: blankModel,
              timeoutMs: 1e12,
              ollamaUrl: mock.url
            });
            assertUnifiedAnalysisSchema(directRes, {
              analysisSource: 'ollama-qwen3.5:4b',
              fallbackUsed: false
            });
            assert.strictEqual(directRes.model, 'qwen3.5:4b');
            assert.notStrictEqual(directRes.analysisSource, 'ollama-');
          }
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T5-A05',
      feature: 'F8xF9-Chunked413AndBurst',
      description: 'Transfer-Encoding: chunked >15 MB returns HTTP 413 cleanly and 20 concurrent mixed requests all succeed',
      fn: async () => {
        const chunkedRes = await sendChunkedOverLimit(baseUrl);
        assert.strictEqual(chunkedRes.status, 413, `Expected 413 for chunked >15 MB, got ${chunkedRes.status}`);
        assert.ok(chunkedRes.json && /15 MB|Payload Too Large/i.test(chunkedRes.json.error));

        const burst = [];
        for (let i = 0; i < 20; i += 1) {
          const mod = i % 4;
          if (mod === 0) {
            burst.push(httpRequest(baseUrl, '/api/health'));
          } else if (mod === 1) {
            burst.push(httpRequest(baseUrl, '/api/samples'));
          } else if (mod === 2) {
            burst.push(httpRequest(baseUrl, '/index.html'));
          } else {
            burst.push(
              postJson(baseUrl, '/api/analyze-image', {
                sampleId: 'silk-board',
                forceHeuristic: true
              })
            );
          }
        }

        const results = await Promise.all(burst);
        assert.strictEqual(results.length, 20);
        for (let i = 0; i < results.length; i += 1) {
          assert.strictEqual(results[i].status, 200, `Concurrent burst request #${i} failed with ${results[i].status}`);
        }

        const healthAfter = await httpRequest(baseUrl, '/api/health');
        assert.strictEqual(healthAfter.status, 200);
        assert.strictEqual(healthAfter.json.status, 'ok');
      }
    },
    {
      id: 'T5-A06',
      feature: 'F5xF6xF1-SchemaPoisoning',
      description: 'Ollama returning null/[]/42 falls back to 200 heuristic; __proto__ & object hazards/boxes never pollute or emit [object Object]',
      fn: async () => {
        const mock = await createMockOllamaServer('custom');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          for (const rawContent of ['null', '[]', '42']) {
            mock.setMode('custom', {
              customHandler: (_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: { role: 'assistant', content: rawContent } }));
              }
            });
            const fbRes = await postJson(sub.baseUrl, '/api/analyze-image', { sampleId: 'silk-board' });
            assert.strictEqual(fbRes.status, 200);
            assertUnifiedAnalysisSchema(fbRes.json, {
              sampleId: 'silk-board',
              analysisSource: 'deterministic-heuristic',
              fallbackUsed: true
            });
          }

          mock.setMode('custom', {
            customHandler: (_req, res) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      anchor: '__proto__',
                      submersionRatio: 0.9,
                      depthCm: 28,
                      waterLineYPercent: 55,
                      visualObservations: 'Poison test observation',
                      secondaryHazards: [{ evil: true }, 42, null, 'Submerged road divider'],
                      boundingBoxes: [
                        {
                          id: { x: 1 },
                          type: 'reference',
                          label: { y: 2 },
                          xPercent: 20,
                          yPercent: 30,
                          widthPercent: 25,
                          heightPercent: 25
                        }
                      ]
                    })
                  }
                })
              );
            }
          });

          const poisonRes = await postJson(sub.baseUrl, '/api/analyze-image', {
            image: createTestJpegDataUrl()
          });
          assert.strictEqual(poisonRes.status, 200);
          assert.strictEqual(({}).evil, undefined, 'Object.prototype must not be polluted');
          assertUnifiedAnalysisSchema(poisonRes.json, {
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false
          });
          assert.ok(
            !JSON.stringify(poisonRes.json).includes('[object Object]'),
            'Response must never contain "[object Object]"'
          );
          assert.ok(poisonRes.json.secondaryHazards.includes('Submerged road divider'));
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T5-A07',
      feature: 'F1xF11-BooleanAndBboxBounds',
      description: 'depth-calibration rejects boolean/object ratios & waterlines; assertUnifiedAnalysisSchema rejects out-of-bounds boxes',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const calBool = dc.calibrateDepth('suv_hood', false);
        assert.strictEqual(calBool.detectedAnchor.submersionRatio, 1.0);
        assert.strictEqual(calBool.depthCm, 100);

        const calObj = dc.calibrateDepth('suv_hood', {});
        assert.strictEqual(calObj.detectedAnchor.submersionRatio, 1.0);
        assert.strictEqual(calObj.depthCm, 100);

        const markers = dc.buildOverlayMarkers(10, 3.9, calBool.detectedAnchor, {
          waterLineYPercent: false
        });
        const expectedWaterY = Math.round(Math.max(25, Math.min(88, 86 - 10 * 0.55)));
        assert.strictEqual(markers.waterLineYPercent, expectedWaterY);

        const sampleData = loadProjectModule('lib/sample-data.js');
        const sample = sampleData.getSampleById('silk-board');
        const vision = loadProjectModule('lib/ollama-vision.js');
        const valid = await vision.analyzeFloodImage({ sampleMeta: sample, forceHeuristic: true });
        assertUnifiedAnalysisSchema(valid);

        const badOverlaySum = structuredClone(valid);
        badOverlaySum.overlayMarkers.boundingBoxes[0].xPercent = 90;
        badOverlaySum.overlayMarkers.boundingBoxes[0].widthPercent = 20;
        assert.throws(() => assertUnifiedAnalysisSchema(badOverlaySum), /<= 100/);

        const zeroWidthBox = structuredClone(valid);
        zeroWidthBox.overlayMarkers.boundingBoxes[0].widthPercent = 0;
        assert.throws(() => assertUnifiedAnalysisSchema(zeroWidthBox), /widthPercent must be > 0/);

        const badRefBox = structuredClone(valid);
        badRefBox.referenceObjects[0].bbox = { xPercent: 95, yPercent: 95, widthPercent: 20, heightPercent: 10 };
        assert.throws(() => assertUnifiedAnalysisSchema(badRefBox), /referenceObject\.bbox.*<= 100/);

        const badRefDepth = structuredClone(valid);
        badRefDepth.referenceObjects[0].estimatedDepthCm = -5;
        assert.throws(() => assertUnifiedAnalysisSchema(badRefDepth), /estimatedDepthCm/);

        const badRefRatio = structuredClone(valid);
        badRefRatio.referenceObjects[0].submersionRatio = -0.5;
        assert.throws(() => assertUnifiedAnalysisSchema(badRefRatio), /submersionRatio/);
      }
    },
    {
      id: 'T5-A08',
      feature: 'F10xF11-FrontendNormalization',
      description: 'app.js rejects bare [] analyze responses, clamps negative subfields, and prevents [object Object] metadata',
      fn: async () => {
        const app = loadProjectModule('public/app.js');
        const sampleData = loadProjectModule('lib/sample-data.js');

        const bareArrayRes = await app.analyzeImage(
          { sampleId: 'silk-board' },
          {
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              text: async () => '[]'
            })
          }
        );
        assert.strictEqual(bareArrayRes.ok, false, 'Bare [] JSON response must be rejected');

        const normSamples = app.normalizeSamplesResponse({ samples: sampleData.getAllSamples() });
        assert.strictEqual(normSamples.length, 4);
        for (const s of normSamples) {
          assert.ok(
            !JSON.stringify(s).includes('[object Object]'),
            `Sample ${s.id} emitted "[object Object]" in attribution or metadata`
          );
          assert.ok(typeof s.attribution === 'string' && s.attribution.length > 0);
        }

        const normModels = app.normalizeModelsResponse({
          referenceAnchors: {
            neg_anchor: { name: 'Negative Anchor', typicalHeightCm: -15 }
          }
        });
        assert.ok(
          normModels.referenceAnchors[0].typicalHeightCm === null ||
            normModels.referenceAnchors[0].typicalHeightCm >= 0
        );

        const normAnalysis = app.normalizeAnalysisResponse({
          analysisSource: { src: 1 },
          fallbackReason: { code: 500 },
          model: { name: 'qwen3.5:4b' },
          sampleId: { id: 'silk-board' },
          depthCm: 24,
          detectedAnchor: {
            key: { k: 1 },
            name: { n: 1 },
            typicalBaselineCm: -15,
            submersionRatio: -0.5
          },
          referenceObjects: [
            {
              key: 'curb',
              name: { label: 'obj' },
              estimatedDepthCm: -20,
              submersionRatio: -0.8,
              confidence: 0.9
            }
          ],
          vehicleClearance: [
            { id: 'sedans', intakeLimitCm: -10, cautionLimitCm: -5, status: 'CAUTION', advisory: { a: 1 } }
          ],
          advisories: [{ audience: { a: 1 }, priority: { p: 1 }, text: { t: 1 } }],
          overlayMarkers: {
            waterLineYPercent: 60,
            waterLineLabel: { lbl: 1 },
            boundingBoxes: [{ id: { id: 1 }, type: 'reference', label: { lbl: 2 }, xPercent: 10, yPercent: 20, widthPercent: 20, heightPercent: 20 }]
          },
          visualObservations: { obs: 'object' }
        });

        assert.ok(!JSON.stringify(normAnalysis).includes('[object Object]'), 'Normalized analysis emitted [object Object]');
        assert.strictEqual(normAnalysis.fallbackReason, null);
        assert.strictEqual(typeof normAnalysis.model, 'string');
        assert.strictEqual(typeof normAnalysis.analysisSource, 'string');
        assert.strictEqual(normAnalysis.sampleId, null);
        assert.ok(
          normAnalysis.detectedAnchor.typicalBaselineCm === null ||
            normAnalysis.detectedAnchor.typicalBaselineCm > 0
        );
        assert.ok(normAnalysis.detectedAnchor.submersionRatio >= 0.1);
        assert.ok(normAnalysis.referenceObjects[0].estimatedDepthCm >= 0);
        assert.ok(normAnalysis.referenceObjects[0].submersionRatio >= 0.1);
        assert.ok(normAnalysis.vehicleClearance[0].intakeLimitCm > 0);
        assert.ok(normAnalysis.vehicleClearance[0].cautionLimitCm >= 0);
      }
    },
    {
      id: 'T5-A09',
      feature: 'F10xF11-ClearRaceAndZeroCanvas',
      description: 'clearWorkspace and preset switch cancel in-flight Image.onload and FileReader.onload; zero-dimension canvas and NaN hitTest behave safely',
      fn: async () => {
        const app = loadProjectModule('public/app.js');
        const { idMap, mockCtx } = createMockDomEnv();

        const imageLoadCallbacks = [];
        class DeferredMockImage {
          set src(_val) {
            this.naturalWidth = 640;
            this.naturalHeight = 480;
            imageLoadCallbacks.push(() => {
              if (this.onload) this.onload();
            });
          }
        }

        const fileReaderCallbacks = [];
        class DeferredMockFileReader {
          readAsDataURL(_file) {
            this.result = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA==';
            fileReaderCallbacks.push({
              onload: () => {
                if (this.onload) this.onload();
              },
              onerror: () => {
                if (this.onerror) this.onerror();
              }
            });
          }
        }

        let analyzeFetchCount = 0;
        const mockFetch = async (url) => {
          if (url === '/api/health') {
            return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', ollama: { online: false }, heuristicFallbackReady: true }) };
          }
          if (url === '/api/models') {
            return { ok: true, status: 200, text: async () => JSON.stringify({ defaultVisionModel: 'qwen3.5:4b', installedModels: [] }) };
          }
          if (url === '/api/samples') {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  samples: [{ id: 'koramangala', name: 'Koramangala', expectedSeverity: 'Minimal', imageUrl: '/samples/koramangala.jpg' }]
                })
            };
          }
          if (url === '/api/analyze-image') {
            analyzeFetchCount += 1;
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ ok: true, depthCm: 8, severity: { level: 'Minimal', tier: 1 } })
            };
          }
          throw new Error(`Unexpected URL: ${url}`);
        };

        const sandbox = {
          console,
          setTimeout,
          clearTimeout,
          setInterval: () => 1,
          clearInterval: () => {},
          AbortController,
          Image: DeferredMockImage,
          FileReader: DeferredMockFileReader,
          fetch: mockFetch,
          window: {
            innerHeight: 900,
            devicePixelRatio: 1,
            matchMedia: () => ({ matches: true })
          },
          document: {
            readyState: 'complete',
            hidden: false,
            getElementById: (id) => idMap.get(id) || null,
            createElement: (tag) => createMockElement(tag, ''),
            addEventListener: () => {}
          }
        };

        vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public', 'app.js'), 'utf8'), sandbox);
        await new Promise((r) => setTimeout(r, 25));

        const presetCards = idMap.get('preset-grid').children;
        assert.strictEqual(presetCards.length, 1);

        presetCards[0].click();
        assert.strictEqual(imageLoadCallbacks.length, 1, 'Expected pending Image.onload callback');

        // Clear workspace BEFORE Image.onload fires
        idMap.get('clear-btn').click();
        imageLoadCallbacks.shift()();
        await new Promise((r) => setTimeout(r, 25));

        assert.strictEqual(idMap.get('flood-canvas').classList.contains('is-ready'), false);
        assert.strictEqual(idMap.get('canvas-empty-state').hidden, false);
        assert.strictEqual(idMap.get('reanalyze-btn').disabled, true);
        assert.strictEqual(idMap.get('clear-btn').hidden, true);
        assert.strictEqual(idMap.get('active-source-caption').textContent, 'No flood photo loaded');

        // FileReader race 1: drop -> clear-btn -> FileReader.onload
        presetCards[0].click();
        imageLoadCallbacks.shift()();
        await new Promise((r) => setTimeout(r, 25));
        const beforeDropAnalyzeCalls = analyzeFetchCount;

        idMap.get('dropzone').dispatchEvent({
          type: 'drop',
          dataTransfer: { files: [{ name: 'flood.jpg', type: 'image/jpeg', size: 1024 }] }
        });
        assert.strictEqual(fileReaderCallbacks.length, 1, 'Expected pending FileReader callback');

        idMap.get('clear-btn').click();
        fileReaderCallbacks.shift().onload();
        await new Promise((r) => setTimeout(r, 25));

        assert.strictEqual(idMap.get('flood-canvas').classList.contains('is-ready'), false);
        assert.strictEqual(idMap.get('canvas-empty-state').hidden, false);
        assert.strictEqual(idMap.get('reanalyze-btn').disabled, true);
        assert.strictEqual(idMap.get('clear-btn').hidden, true);
        assert.strictEqual(idMap.get('active-source-caption').textContent, 'No flood photo loaded');
        assert.strictEqual(analyzeFetchCount, beforeDropAnalyzeCalls, 'Stale FileReader.onload must not trigger /api/analyze-image');

        // FileReader race 2: drop -> preset switch -> FileReader.onload
        idMap.get('dropzone').dispatchEvent({
          type: 'drop',
          dataTransfer: { files: [{ name: 'stale-upload.jpg', type: 'image/jpeg', size: 1024 }] }
        });
        assert.strictEqual(fileReaderCallbacks.length, 1, 'Expected pending FileReader callback for preset race');

        presetCards[0].click();
        imageLoadCallbacks.shift()();
        await new Promise((r) => setTimeout(r, 25));
        const afterPresetAnalyzeCalls = analyzeFetchCount;

        fileReaderCallbacks.shift().onload();
        await new Promise((r) => setTimeout(r, 25));

        assert.ok(
          idMap.get('active-source-caption').textContent.startsWith('Preset: '),
          'Stale FileReader.onload must not overwrite active preset caption'
        );
        assert.strictEqual(analyzeFetchCount, afterPresetAnalyzeCalls, 'Stale FileReader.onload after preset must not trigger /api/analyze-image');

        // FileReader race 3: drop -> clear-btn -> FileReader.onerror does not show stale alert
        idMap.get('dropzone').dispatchEvent({
          type: 'drop',
          dataTransfer: { files: [{ name: 'err-upload.jpg', type: 'image/jpeg', size: 1024 }] }
        });
        assert.strictEqual(fileReaderCallbacks.length, 1, 'Expected pending FileReader callback for error race');
        idMap.get('clear-btn').click();
        fileReaderCallbacks.shift().onerror();
        await new Promise((r) => setTimeout(r, 25));
        assert.strictEqual(idMap.get('global-alert').hidden, true, 'Stale FileReader.onerror after clear must not show alert');

        // Zero-dimension canvas & NaN hit-test guards
        const dims = app.fitCanvasDimensions(0, 0, 0, 0);
        assert.ok(dims.displayW >= 1 && dims.displayH >= 1);

        const out = app.renderCanvasOverlay(
          { width: 0, height: 0 },
          mockCtx,
          { naturalWidth: 0, naturalHeight: 0 },
          app.normalizeAnalysisResponse({ depthCm: 20, overlayMarkers: { waterLineYPercent: 50, boundingBoxes: [] } }),
          { displayW: 0, displayH: 0 }
        );
        assert.ok(Array.isArray(out.renderedBoxes));

        const nanHit = app.hitTestBoundingBox(Number.NaN, 50, [
          { id: 'b1', type: 'reference', xPercent: 0, yPercent: 0, widthPercent: 100, heightPercent: 100 }
        ]);
        assert.strictEqual(nanHit, null);
      }
    }
  ];

  return runCheckList('Tier 5 — White-Box Adversarial Hardening', checks, ctx);
}

module.exports = { run };
