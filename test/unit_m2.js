/**
 * test/unit_m2.js
 * Standalone M2 Unit & API Integration Test Suite (R1 / server.js)
 */

'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const { createServer, startServer, PUBLIC_DIR, MIME_TYPES } = require('../server');
const { checkOllamaStatus, DEFAULT_MODEL } = require('../lib/ollama-vision');
const { loadSampleImageBase64 } = require('../lib/sample-data');

let passed = 0;
let failed = 0;

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}\n  -> ${err && err.stack ? err.stack : err}`);
  }
}

async function rawHttpRequest(baseUrl, reqPath, options = {}) {
  const url = new URL(baseUrl);
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  let bodyBuf = null;

  if (options.rawBody !== undefined) {
    bodyBuf = Buffer.isBuffer(options.rawBody) ? options.rawBody : Buffer.from(String(options.rawBody));
  } else if (options.json !== undefined) {
    bodyBuf = Buffer.from(JSON.stringify(options.json), 'utf8');
    if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
  }

  if (bodyBuf && !headers['Content-Length']) {
    headers['Content-Length'] = bodyBuf.length;
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: reqPath,
        method,
        headers,
        timeout: options.timeoutMs || 15000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text,
            json
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout for ${method} ${reqPath}`));
    });
    req.on('error', reject);

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

async function createMockOllama(initialMode = 'ok-structured') {
  let mode = initialMode;
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      requests.push({ method: req.method, url: req.url, body });

      if (req.url === '/api/tags' && req.method === 'GET') {
        if (mode === 'http-500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Mock Ollama tags error' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: DEFAULT_MODEL }, { name: 'custom-qwen-test' }] }));
        return;
      }

      if (req.url === '/api/chat' && req.method === 'POST') {
        if (mode === 'http-500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Mock Ollama chat 500' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                anchor: 'car_bumper',
                submersionRatio: 1.0,
                depthCm: 50,
                waterLineYPercent: 55,
                visualObservations: 'Mock Ollama vision observed submerged sedan bumper.',
                secondaryHazards: ['Mock floating debris'],
                boundingBoxes: [
                  {
                    label: 'Sedan Bumper',
                    type: 'reference',
                    xPercent: 25,
                    yPercent: 45,
                    widthPercent: 30,
                    heightPercent: 20
                  }
                ]
              })
            }
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setMode: (next) => {
      mode = next;
    },
    resetRequests: () => {
      requests.length = 0;
    },
    stop: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      })
  };
}

async function closeServer(srv) {
  if (!srv) return;
  await new Promise((resolve) => {
    if (typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    srv.close(() => resolve());
  });
}

async function main() {
  console.log('=== HydroWatch M2 Verification Suite (server.js & package.json) ===');

  await runTest('R1: exports, startServer(0) ephemeral binding, listener cleanup & /api/health port', async () => {
    assert.equal(typeof createServer, 'function');
    assert.equal(typeof startServer, 'function');
    assert.equal(typeof PUBLIC_DIR, 'string');
    assert.ok(MIME_TYPES['.html'] && MIME_TYPES['.js'] && MIME_TYPES['.jpg']);

    const started = await startServer(0, { ollamaUrl: 'http://127.0.0.1:59998' });
    try {
      assert.ok(Number.isInteger(started.port) && started.port > 0);
      assert.equal(started.url, `http://127.0.0.1:${started.port}`);
      assert.equal(started.server.listenerCount('error'), 0, 'Startup error listener must be removed after listen');

      const health = await rawHttpRequest(started.url, '/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.status, 'ok');
      assert.equal(health.json.service, 'hydrowatch-analyzer');
      assert.equal(health.json.port, started.port);
      assert.equal(health.json.heuristicFallbackReady, true);
      assert.equal(health.json.ollama.online, false);
      assert.equal(health.json.ollama.url, 'http://127.0.0.1:59998');
    } finally {
      await closeServer(started.server);
    }
  });

  await runTest('R1: startServer port coercion defaults blank/null/false/invalid inputs to 3000 (never 0)', async () => {
    for (const invalidPort of [null, '', false, undefined, -1, 70000, 'abc']) {
      let bound = null;
      try {
        bound = await startServer(invalidPort, { ollamaUrl: 'http://127.0.0.1:59998' });
        assert.equal(
          bound.port,
          3000,
          `Expected port=${String(invalidPort)} to default to 3000, got ${bound.port}`
        );
      } catch (err) {
        // If port 3000 is already occupied in this environment, EADDRINUSE proves 3000 (not 0) was targeted.
        assert.equal(err.code, 'EADDRINUSE', `Unexpected error for port=${String(invalidPort)}: ${err.message}`);
      } finally {
        if (bound) {
          await closeServer(bound.server);
        }
      }
    }
  });

  await runTest('R1: static file serving, MIME types, HEAD fast-path, 404, 403 traversal, 400 malformed/null, 405, 204 OPTIONS', async () => {
    const started = await startServer(0, { ollamaUrl: 'http://127.0.0.1:59998' });
    try {
      const rootRes = await rawHttpRequest(started.url, '/');
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers['content-type'], /^text\/html/);
      assert.match(rootRes.text, /HydroWatch/i);

      const cssRes = await rawHttpRequest(started.url, '/style.css');
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers['content-type'], /^text\/css/);

      const jsRes = await rawHttpRequest(started.url, '/app.js');
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers['content-type'], /^application\/javascript/);

      const jpgRes = await rawHttpRequest(started.url, '/samples/silk-board.jpg');
      assert.equal(jpgRes.status, 200);
      assert.equal(jpgRes.headers['content-type'], 'image/jpeg');
      assert.equal(jpgRes.buffer[0], 0xff);
      assert.equal(jpgRes.buffer[1], 0xd8);
      assert.equal(jpgRes.buffer[2], 0xff);

      const headCss = await rawHttpRequest(started.url, '/style.css', { method: 'HEAD' });
      assert.equal(headCss.status, 200);
      assert.match(headCss.headers['content-type'], /^text\/css/);
      assert.ok(Number(headCss.headers['content-length']) > 0);
      assert.equal(headCss.buffer.length, 0);

      const missingRes = await rawHttpRequest(started.url, '/missing-asset.html');
      assert.equal(missingRes.status, 404);

      const unknownApiRes = await rawHttpRequest(started.url, '/api/unknown-route');
      assert.equal(unknownApiRes.status, 404);

      const encodedTraversal = await rawHttpRequest(started.url, '/%2e%2e/server.js');
      assert.equal(encodedTraversal.status, 403);

      const dotTraversal = await rawHttpRequest(started.url, '/../package.json');
      assert.equal(dotTraversal.status, 403);

      const badEncoding = await rawHttpRequest(started.url, '/%FF');
      assert.equal(badEncoding.status, 400);
      assert.ok(badEncoding.json && badEncoding.json.error);

      const badEncodingZZ = await rawHttpRequest(started.url, '/%ZZ');
      assert.equal(badEncodingZZ.status, 400);

      const nullByte = await rawHttpRequest(started.url, '/index.html%00.jpg');
      assert.equal(nullByte.status, 400);
      assert.ok(nullByte.json && nullByte.json.error);

      const wrongHealth = await rawHttpRequest(started.url, '/api/health', { method: 'POST', json: {} });
      assert.equal(wrongHealth.status, 405);

      const wrongAnalyze = await rawHttpRequest(started.url, '/api/analyze-image', { method: 'GET' });
      assert.equal(wrongAnalyze.status, 405);

      const wrongStatic = await rawHttpRequest(started.url, '/style.css', { method: 'POST', json: {} });
      assert.equal(wrongStatic.status, 405);

      const preflight = await rawHttpRequest(started.url, '/api/analyze-image', { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], '*');
      assert.match(preflight.headers['access-control-allow-methods'], /POST/);
    } finally {
      await closeServer(started.server);
    }
  });

  await runTest('R1: GET /api/models and GET /api/samples contracts + mock Ollama online/offline transitions', async () => {
    const mock = await createMockOllama('ok-structured');
    const started = await startServer(0, { ollamaUrl: mock.url });
    try {
      const modelsOnline = await rawHttpRequest(started.url, '/api/models');
      assert.equal(modelsOnline.status, 200);
      assert.equal(modelsOnline.json.defaultVisionModel, 'qwen3.5:4b');
      assert.equal(modelsOnline.json.ollamaOnline, true);
      assert.equal(modelsOnline.json.qwenVisionAvailable, true);
      assert.equal(modelsOnline.json.fallbackEngine, 'deterministic-reference-calibration-v1');
      assert.ok(modelsOnline.json.installedModels.includes('qwen3.5:4b'));
      assert.ok(modelsOnline.json.referenceAnchors && modelsOnline.json.referenceAnchors.curb_sidewalk);

      const samplesRes = await rawHttpRequest(started.url, '/api/samples');
      assert.equal(samplesRes.status, 200);
      assert.equal(samplesRes.json.count, 4);
      assert.deepEqual(
        samplesRes.json.samples.map((s) => s.id),
        ['koramangala', 'silk-board', 'hebbal-underpass', 'bellandur']
      );

      await mock.stop();

      const healthOffline = await rawHttpRequest(started.url, '/api/health');
      assert.equal(healthOffline.status, 200);
      assert.equal(healthOffline.json.ollama.online, false);

      const modelsOffline = await rawHttpRequest(started.url, '/api/models');
      assert.equal(modelsOffline.status, 200);
      assert.equal(modelsOffline.json.ollamaOnline, false);
      assert.equal(modelsOffline.json.fallbackEngine, 'deterministic-reference-calibration-v1');
    } finally {
      await closeServer(started.server);
      await mock.stop().catch(() => {});
    }
  });

  await runTest('R1: POST /api/analyze-image validation, 413 payload limit without ECONNRESET, and abort resilience', async () => {
    const started = await startServer(0, { ollamaUrl: 'http://127.0.0.1:59998' });
    try {
      const emptyObj = await rawHttpRequest(started.url, '/api/analyze-image', { method: 'POST', json: {} });
      assert.equal(emptyObj.status, 400);

      const blankImg = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { image: '   ' }
      });
      assert.equal(blankImg.status, 400);

      const emptyDataUrl = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { image: 'data:image/png;base64,' }
      });
      assert.equal(emptyDataUrl.status, 400);

      const nonStringImage = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { image: 12345 }
      });
      assert.equal(nonStringImage.status, 400);

      const unknownSample = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { sampleId: 'unknown' }
      });
      assert.equal(unknownSample.status, 400);

      const unknownSampleWithImage = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { sampleId: 'unknown', image: TINY_PNG_DATA_URL }
      });
      assert.equal(unknownSampleWithImage.status, 400);

      const badJson = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        rawBody: '{malformed json'
      });
      assert.equal(badJson.status, 400);

      for (const nonObjBody of ['null', '[]', '123']) {
        const res = await rawHttpRequest(started.url, '/api/analyze-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          rawBody: nonObjBody
        });
        assert.equal(res.status, 400, `Expected 400 for body=${nonObjBody}`);
      }

      // > 15 MB payload must return 413 JSON cleanly (no ECONNRESET) and keep server healthy
      const oversized = `{"image":"${'A'.repeat(15.2 * 1024 * 1024)}","forceHeuristic":true}`;
      const tooLargeRes = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        rawBody: oversized,
        timeoutMs: 30000
      });
      assert.equal(tooLargeRes.status, 413);
      assert.ok(tooLargeRes.json && /15 MB|Payload Too Large/i.test(tooLargeRes.json.error));

      // Premature client disconnect mid-body should not hang or crash server
      await new Promise((resolve) => {
        const u = new URL(started.url);
        const sock = net.createConnection({ host: u.hostname, port: Number(u.port) }, () => {
          sock.write(
            'POST /api/analyze-image HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{"image":"abc'
          );
          setTimeout(() => {
            sock.destroy();
            resolve();
          }, 30);
        });
        sock.on('error', () => resolve());
      });

      const healthAfter = await rawHttpRequest(started.url, '/api/health');
      assert.equal(healthAfter.status, 200);
      assert.equal(healthAfter.json.status, 'ok');
    } finally {
      await closeServer(started.server);
    }
  });

  await runTest('R1: POST /api/analyze-image forwards submersionRatioHint, precedence, model, anchorHint, forceHeuristic, timeoutMs, sampleId', async () => {
    const mock = await createMockOllama('ok-structured');
    const started = await startServer(0, { ollamaUrl: mock.url });
    try {
      // 1) submersionRatioHint only
      const hintOnly = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: {
          image: TINY_PNG_DATA_URL,
          anchorHint: 'curb',
          submersionRatioHint: 0.5,
          forceHeuristic: true
        }
      });
      assert.equal(hintOnly.status, 200);
      assert.equal(hintOnly.json.detectedAnchor.submersionRatio, 0.5);
      assert.equal(hintOnly.json.depthCm, 8);
      assert.equal(hintOnly.json.sampleId, null);

      // 2) submersionRatio: null + submersionRatioHint: 0.5 -> hint still honored
      const nullShadow = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: {
          image: TINY_PNG_DATA_URL,
          anchorHint: 'curb',
          submersionRatio: null,
          submersionRatioHint: 0.5,
          forceHeuristic: true
        }
      });
      assert.equal(nullShadow.status, 200);
      assert.equal(nullShadow.json.detectedAnchor.submersionRatio, 0.5);
      assert.equal(nullShadow.json.depthCm, 8);

      // 3) submersionRatio takes precedence over submersionRatioHint when both are non-null
      const ratioPrecedence = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: {
          image: TINY_PNG_DATA_URL,
          anchorHint: 'curb',
          submersionRatio: 0.8,
          submersionRatioHint: 0.5,
          forceHeuristic: true
        }
      });
      assert.equal(ratioPrecedence.status, 200);
      assert.equal(ratioPrecedence.json.detectedAnchor.submersionRatio, 0.8);
      assert.equal(ratioPrecedence.json.depthCm, 12);

      // 4) sampleId preserved + blank anchorHint does NOT override sample defaultAnchor
      const sampleRes = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: {
          sampleId: 'silk-board',
          anchorHint: '   ',
          forceHeuristic: true
        }
      });
      assert.equal(sampleRes.status, 200);
      assert.equal(sampleRes.json.sampleId, 'silk-board');
      assert.equal(sampleRes.json.detectedAnchor.key, 'car_wheel_half');

      // 5) model forwarding + forceHeuristic: 'false' + invalid timeoutMs sanitized + blank anchorHint doesn't override Ollama
      mock.resetRequests();
      const ollamaCustom = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: {
          image: TINY_PNG_DATA_URL,
          model: 'custom-qwen-test',
          anchorHint: '   ',
          forceHeuristic: 'false',
          timeoutMs: -5
        }
      });
      assert.equal(ollamaCustom.status, 200);
      assert.equal(ollamaCustom.json.fallbackUsed, false);
      assert.equal(ollamaCustom.json.model, 'custom-qwen-test');
      assert.equal(ollamaCustom.json.analysisSource, 'ollama-custom-qwen-test');
      assert.equal(ollamaCustom.json.detectedAnchor.key, 'car_bumper');
      const chatCall = mock.requests.find((r) => r.url === '/api/chat');
      assert.ok(chatCall, 'Expected /api/chat call when forceHeuristic is "false"');
      assert.equal(chatCall.body.model, 'custom-qwen-test');

      // 6) Mock Ollama HTTP 500 -> seamless fallback
      mock.setMode('http-500');
      const fallbackOn500 = await rawHttpRequest(started.url, '/api/analyze-image', {
        method: 'POST',
        json: { sampleId: 'hebbal-underpass' }
      });
      assert.equal(fallbackOn500.status, 200);
      assert.equal(fallbackOn500.json.fallbackUsed, true);
      assert.equal(fallbackOn500.json.analysisSource, 'deterministic-heuristic');
      assert.equal(fallbackOn500.json.sampleId, 'hebbal-underpass');
      assert.equal(fallbackOn500.json.severity.level, 'Severe');
    } finally {
      await closeServer(started.server);
      await mock.stop();
    }
  });

  await runTest('R1: live Ollama 127.0.0.1:11434 end-to-end check via server.js (skips cleanly if offline)', async () => {
    const status = await checkOllamaStatus(2000, { ollamaUrl: 'http://127.0.0.1:11434' });
    if (status.online && status.qwenVisionAvailable) {
      const started = await startServer(0, { ollamaUrl: 'http://127.0.0.1:11434' });
      try {
        const b64 = loadSampleImageBase64('silk-board');
        const res = await rawHttpRequest(started.url, '/api/analyze-image', {
          method: 'POST',
          json: {
            image: `data:image/jpeg;base64,${b64}`,
            forceHeuristic: false,
            timeoutMs: 90000
          },
          timeoutMs: 95000
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.fallbackUsed, false);
        assert.equal(res.json.analysisSource, `ollama-${DEFAULT_MODEL}`);
        console.log(`  -> Live Ollama via server.js: depth=${res.json.depthCm}cm (${res.json.severity.level})`);
      } finally {
        await closeServer(started.server);
      }
    } else {
      console.log(`  -> Live Ollama offline (${status.reason || 'unavailable'}); skipped cleanly.`);
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Unhandled M2 test runner error:', err);
  process.exit(1);
});
