'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

const VALID_SAMPLE_IDS = ['koramangala', 'silk-board', 'hebbal-underpass', 'bellandur'];
const CANONICAL_VEHICLE_CATEGORIES = ['two-wheelers', 'sedans', 'SUVs', 'buses/trucks'];
const LEGACY_VEHICLE_CATEGORIES = ['2-Wheeler', 'Sedan', 'SUV', 'Heavy'];

class MissingImplementationError extends Error {
  constructor(relPath, detail) {
    super(`Missing implementation file "${relPath}": ${detail}`);
    this.name = 'MissingImplementationError';
    this.relPath = relPath;
  }
}

function getRootDir() {
  return ROOT_DIR;
}

function loadProjectModule(relPath) {
  const absPath = path.resolve(ROOT_DIR, relPath);
  if (!fs.existsSync(absPath)) {
    throw new MissingImplementationError(relPath, `File not found at ${absPath}`);
  }
  return require(absPath);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function isEaccesError(err) {
  if (!err) return false;
  const code = err.code || (err.cause && err.cause.code);
  if (code === 'EACCES') return true;
  return /EACCES/i.test(String(err.message || err)) || /EACCES/i.test(String(err.cause || ''));
}

async function httpRequest(baseUrl, reqPath = '/', options = {}) {
  if (!baseUrl && !(reqPath.startsWith('http://') || reqPath.startsWith('https://'))) {
    throw new MissingImplementationError('server.js', `Cannot request "${reqPath}": test server is not running`);
  }
  const url = reqPath.startsWith('http://') || reqPath.startsWith('https://')
    ? reqPath
    : `${baseUrl.replace(/\/+$/, '')}${reqPath.startsWith('/') ? '' : '/'}${reqPath}`;
  const timeoutMs = options.timeoutMs ?? 15000;
  const headers = { ...(options.headers || {}) };

  let body = options.body;
  if (body !== undefined && body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) {
    body = JSON.stringify(body);
    if (!headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs)
  });

  const arrayBuffer = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const text = buffer.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    buffer,
    text,
    json
  };
}

async function postJson(baseUrl, reqPath, body, timeoutMs = 15000) {
  return httpRequest(baseUrl, reqPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    timeoutMs
  });
}

function buildMinimalMockResponseBody(modelName, overrides = {}) {
  const payload = {
    anchor: 'car_wheel_half',
    submersionRatio: 0.9,
    depthCm: 28,
    waterLineYPercent: 60,
    visualObservations: 'Mock structured vision: water reaches near passenger sedan axle hub.',
    secondaryHazards: ['Submerged roadwork edge near carriageway'],
    boundingBoxes: [
      {
        id: 'ref-1',
        type: 'reference',
        label: 'Sedan Wheel Hub (~28 cm)',
        xPercent: 25,
        yPercent: 52,
        widthPercent: 20,
        heightPercent: 24
      }
    ],
    ...overrides
  };

  return {
    model: modelName || 'qwen3.5:4b',
    created_at: new Date().toISOString(),
    done: true,
    message: {
      role: 'assistant',
      content: JSON.stringify(payload)
    }
  };
}

async function createMockOllamaServer(initialMode = 'ok-structured', options = {}) {
  let mode = initialMode;
  let customPayload = options.customPayload || null;
  let customHandler = options.customHandler || null;
  let hangMs = options.hangMs || 3000;
  const requests = [];
  const activeTimers = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsedBody = null;
      }

      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody,
        body: parsedBody,
        timestamp: Date.now()
      });

      if (req.method === 'GET' && req.url.startsWith('/api/tags')) {
        if (mode === 'tags-500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Mock tags 500' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'qwen3.5:4b',
                model: 'qwen3.5:4b',
                size: 3300000000,
                details: { parameter_size: '4.2B', family: 'qwen35' }
              }
            ]
          })
        );
        return;
      }

      if (req.method === 'POST' && req.url.startsWith('/api/chat')) {
        if (mode === 'custom' && typeof customHandler === 'function') {
          customHandler(req, res, parsedBody);
          return;
        }
        if (mode === 'http-500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Simulated Ollama HTTP 500 failure' }));
          return;
        }
        if (mode === 'http-404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'model not found' }));
          return;
        }
        if (mode === 'http-503-html') {
          res.writeHead(503, { 'Content-Type': 'text/html' });
          res.end('<!DOCTYPE html><html><body>503 Service Unavailable</body></html>');
          return;
        }
        if (mode === 'malformed-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"model":"qwen3.5:4b","message":{"role":"assistant","content":"{bad json');
          return;
        }
        if (mode === 'empty-content') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model: (parsedBody && parsedBody.model) || 'qwen3.5:4b',
              done: true,
              message: {
                role: 'assistant',
                content: '',
                thinking: 'Internal reasoning tokens leaked without content'
              }
            })
          );
          return;
        }
        if (mode === 'socket-hangup') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"model":"qwen3.5:4b",');
          setTimeout(() => {
            if (!res.destroyed) res.destroy();
          }, 15);
          return;
        }
        if (mode === 'timeout-hang') {
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(buildMinimalMockResponseBody(parsedBody && parsedBody.model)));
            }
          }, hangMs);
          activeTimers.add(timer);
          res.on('close', () => {
            clearTimeout(timer);
            activeTimers.delete(timer);
          });
          return;
        }

        // Default: 'ok-structured'
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            buildMinimalMockResponseBody(
              (parsedBody && parsedBody.model) || 'qwen3.5:4b',
              customPayload || {}
            )
          )
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unhandled mock route: ${req.method} ${req.url}` }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port || 0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    requests,
    setMode(nextMode, nextOpts = {}) {
      mode = nextMode;
      if (nextOpts.customPayload !== undefined) customPayload = nextOpts.customPayload;
      if (nextOpts.customHandler !== undefined) customHandler = nextOpts.customHandler;
      if (nextOpts.hangMs !== undefined) hangMs = nextOpts.hangMs;
    },
    setCustomPayload(payload) {
      customPayload = payload;
    },
    resetRequests() {
      requests.length = 0;
    },
    async stop() {
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
      server.unref();
    }
  };
}

async function probeLiveOllama(baseUrl = 'http://127.0.0.1:11434') {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${cleanUrl}/api/tags`, {
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) {
      return {
        reachable: false,
        isSandboxBlocked: false,
        hasQwen35Vision: false,
        models: [],
        reason: `HTTP ${res.status} from ${cleanUrl}/api/tags`
      };
    }
    const data = await res.json();
    const models = Array.isArray(data && data.models)
      ? data.models.map((m) => m.name || m.model).filter(Boolean)
      : [];
    const hasQwen35Vision = models.some((name) => String(name).toLowerCase().startsWith('qwen3.5:4b'));
    return {
      reachable: true,
      isSandboxBlocked: false,
      hasQwen35Vision,
      models,
      reason: hasQwen35Vision
        ? 'Ollama reachable with qwen3.5:4b'
        : `Ollama reachable but qwen3.5:4b missing (models: ${models.join(', ') || 'none'})`
    };
  } catch (err) {
    if (isEaccesError(err)) {
      return {
        reachable: false,
        isSandboxBlocked: true,
        hasQwen35Vision: false,
        models: [],
        reason: `Loopback EACCES blocked by sandbox on ${cleanUrl}/api/tags; run with BypassSandbox: true`
      };
    }
    return {
      reachable: false,
      isSandboxBlocked: false,
      hasQwen35Vision: false,
      models: [],
      reason: err && err.message ? err.message : String(err)
    };
  }
}

async function waitForHealth(baseUrl, timeoutMs = 8000, childState = null) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (childState && childState.exited) {
      throw new Error(
        `Subprocess server exited early (code=${childState.exitCode}, signal=${childState.signal}): ${childState.stderr || childState.stdout}`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(1000)
      });
      if (res.ok) return true;
      lastError = new Error(`Health check HTTP ${res.status}`);
    } catch (err) {
      if (isEaccesError(err)) {
        throw new Error(`Loopback EACCES blocked by sandbox while polling ${baseUrl}/api/health; run with BypassSandbox: true`);
      }
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Timed out waiting for server at ${baseUrl}/api/health (${timeoutMs}ms): ${lastError ? lastError.message : 'unknown'}`
  );
}

async function startTestServer(options = {}) {
  const wantsIsolated = Boolean(options.forceIsolated || options.mode === 'subprocess' || options.env);
  const externalUrl = options.url || (!wantsIsolated ? process.env.HYDROWATCH_URL : '');
  if (externalUrl) {
    const clean = externalUrl.replace(/\/+$/, '');
    return {
      baseUrl: clean,
      port: Number(new URL(clean).port) || (clean.startsWith('https') ? 443 : 80),
      external: true,
      mode: 'external',
      async stop() {}
    };
  }

  const serverPath = path.join(ROOT_DIR, 'server.js');
  if (!fs.existsSync(serverPath)) {
    throw new MissingImplementationError('server.js', `File not found at ${serverPath}`);
  }

  const useSubprocess = options.mode === 'subprocess' || Boolean(options.env);

  if (!useSubprocess) {
    const mod = loadProjectModule('server.js');
    if (typeof mod.createServer !== 'function' && typeof mod.startServer !== 'function') {
      throw new Error('server.js must export createServer and/or startServer');
    }

    let srv;
    if (typeof mod.createServer === 'function') {
      const maybeServer = mod.createServer();
      if (maybeServer && typeof maybeServer.listen === 'function') {
        srv = maybeServer;
        await new Promise((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(0, '127.0.0.1', resolve);
        });
      }
    }

    if (!srv) {
      const freePort = await getFreePort();
      const started = await mod.startServer(freePort);
      srv = started && started.server ? started.server : started;
    }

    const addr = srv.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    assert.ok(port > 0, `Expected ephemeral port > 0, got ${port}`);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, options.startupTimeoutMs || 6000);

    return {
      baseUrl,
      port,
      external: false,
      mode: 'in-process',
      server: srv,
      async stop() {
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
        await new Promise((resolve) => srv.close(() => resolve()));
        if (typeof srv.unref === 'function') srv.unref();
      }
    };
  }

  const port = await getFreePort();
  const childState = { stdout: '', stderr: '', exited: false, exitCode: null, signal: null };
  const child = spawn(process.execPath, [serverPath], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      ...(options.env || {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (d) => {
    childState.stdout += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    childState.stderr += d.toString('utf8');
  });
  child.on('exit', (code, signal) => {
    childState.exited = true;
    childState.exitCode = code;
    childState.signal = signal;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, options.startupTimeoutMs || 8000, childState);
  } catch (err) {
    if (!childState.exited) {
      child.kill('SIGKILL');
    }
    throw err;
  }

  return {
    baseUrl,
    port,
    external: false,
    mode: 'subprocess',
    child,
    childState,
    async stop() {
      if (childState.exited) return;
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          if (!childState.exited) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          resolve();
        }, 1500);

        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });

        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      });
    }
  };
}

// CRC32 table for valid synthetic PNG construction
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createTestPngBuffer(width = 16, height = 16) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = y > height / 2 ? 32 : 120;
      raw[px + 1] = y > height / 2 ? 96 : 160;
      raw[px + 2] = y > height / 2 ? 150 : 200;
    }
  }

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
}

function createTestPngDataUrl(width = 16, height = 16) {
  return `data:image/png;base64,${createTestPngBuffer(width, height).toString('base64')}`;
}

// Valid minimal 1x1 JPEG (SOI + APP0 JFIF + DQT + SOF0 + DHT + SOS + ECS + EOI)
const MINIMAL_1X1_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function createTestJpegBuffer() {
  return Buffer.from(MINIMAL_1X1_JPEG_BASE64, 'base64');
}

function createTestJpegDataUrl() {
  return `data:image/jpeg;base64,${MINIMAL_1X1_JPEG_BASE64}`;
}

function expectedSeverityForDepth(depthCm) {
  if (depthCm < 10) return { level: 'Minimal', tier: 1 };
  if (depthCm < 30) return { level: 'Moderate', tier: 2 };
  if (depthCm < 60) return { level: 'Severe', tier: 3 };
  return { level: 'Critical', tier: 4 };
}

function findVehicleEntry(clearanceList, targetCategory) {
  assert.ok(Array.isArray(clearanceList), 'vehicleClearance must be an array');
  for (const row of clearanceList) {
    if (row && LEGACY_VEHICLE_CATEGORIES.includes(row.category)) {
      assert.fail(
        `Legacy vehicle category "${row.category}" found; PROJECT.md §1/§4 requires canonical categories ${JSON.stringify(CANONICAL_VEHICLE_CATEGORIES)}`
      );
    }
  }
  const found = clearanceList.find(
    (row) => row && (row.id === targetCategory || row.category === targetCategory)
  );
  assert.ok(
    found,
    `Missing vehicleClearance entry for "${targetCategory}" (got: ${clearanceList.map((r) => r && (r.id || r.category)).join(', ')})`
  );
  return found;
}

function assertNormalizedBbox(bbox, labelPrefix) {
  assert.ok(bbox && typeof bbox === 'object' && !Array.isArray(bbox), `${labelPrefix} missing`);
  for (const coord of ['xPercent', 'yPercent', 'widthPercent', 'heightPercent']) {
    assert.ok(
      typeof bbox[coord] === 'number' &&
        Number.isFinite(bbox[coord]) &&
        bbox[coord] >= 0 &&
        bbox[coord] <= 100,
      `${labelPrefix}.${coord} must be in [0, 100], got ${bbox[coord]}`
    );
  }
  assert.ok(bbox.widthPercent > 0, `${labelPrefix}.widthPercent must be > 0, got ${bbox.widthPercent}`);
  assert.ok(bbox.heightPercent > 0, `${labelPrefix}.heightPercent must be > 0, got ${bbox.heightPercent}`);
  assert.ok(
    bbox.xPercent + bbox.widthPercent <= 100 + 1e-6,
    `${labelPrefix} xPercent (${bbox.xPercent}) + widthPercent (${bbox.widthPercent}) must be <= 100`
  );
  assert.ok(
    bbox.yPercent + bbox.heightPercent <= 100 + 1e-6,
    `${labelPrefix} yPercent (${bbox.yPercent}) + heightPercent (${bbox.heightPercent}) must be <= 100`
  );
}

function assertUnifiedAnalysisSchema(body, expected = {}) {
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), 'Response body must be a JSON object');
  assert.strictEqual(body.ok, true, `Expected body.ok === true, got ${body.ok}`);

  assert.ok(
    ['ollama-qwen3.5:4b', 'deterministic-heuristic'].includes(body.analysisSource),
    `Invalid analysisSource "${body.analysisSource}"`
  );
  if (expected.analysisSource !== undefined) {
    assert.strictEqual(
      body.analysisSource,
      expected.analysisSource,
      `Expected analysisSource="${expected.analysisSource}", got "${body.analysisSource}"`
    );
  }

  assert.strictEqual(typeof body.fallbackUsed, 'boolean', 'fallbackUsed must be boolean');
  if (expected.fallbackUsed !== undefined) {
    assert.strictEqual(
      body.fallbackUsed,
      expected.fallbackUsed,
      `Expected fallbackUsed=${expected.fallbackUsed}, got ${body.fallbackUsed}`
    );
  }

  if (body.analysisSource === 'deterministic-heuristic') {
    assert.strictEqual(body.fallbackUsed, true, 'deterministic-heuristic must set fallbackUsed === true');
    assert.ok(
      typeof body.fallbackReason === 'string' && body.fallbackReason.trim().length > 0,
      'deterministic-heuristic must provide non-empty string fallbackReason'
    );
  } else {
    assert.strictEqual(body.fallbackUsed, false, 'ollama-qwen3.5:4b must set fallbackUsed === false');
    assert.ok(
      body.fallbackReason === null || body.fallbackReason === undefined,
      `Expected null fallbackReason when Ollama succeeded, got ${JSON.stringify(body.fallbackReason)}`
    );
  }

  assert.ok(typeof body.model === 'string' && body.model.trim().length > 0, 'model must be a non-empty string');
  assert.ok(
    body.sampleId === null || VALID_SAMPLE_IDS.includes(body.sampleId),
    `sampleId must be null or one of ${VALID_SAMPLE_IDS.join(', ')}, got ${JSON.stringify(body.sampleId)}`
  );
  if (expected.sampleId !== undefined) {
    assert.strictEqual(
      body.sampleId,
      expected.sampleId,
      `Expected sampleId=${JSON.stringify(expected.sampleId)}, got ${JSON.stringify(body.sampleId)}`
    );
  }

  assert.ok(
    typeof body.depthCm === 'number' && Number.isFinite(body.depthCm) && body.depthCm >= 0,
    `depthCm must be finite >= 0, got ${body.depthCm}`
  );
  if (expected.minDepthCm !== undefined) {
    assert.ok(body.depthCm >= expected.minDepthCm, `Expected depthCm >= ${expected.minDepthCm}, got ${body.depthCm}`);
  }
  if (expected.maxDepthCm !== undefined) {
    assert.ok(body.depthCm <= expected.maxDepthCm, `Expected depthCm <= ${expected.maxDepthCm}, got ${body.depthCm}`);
  }

  const expectedInches = Number((body.depthCm / 2.54).toFixed(1));
  assert.ok(
    typeof body.depthInches === 'number' &&
      Number.isFinite(body.depthInches) &&
      Math.abs(body.depthInches - expectedInches) <= 0.1,
    `depthInches (${body.depthInches}) does not match depthCm (${body.depthCm}) -> expected ~${expectedInches}`
  );

  // Severity contract (<10 Minimal, 10..30 Moderate, 30..60 Severe, >=60 Critical)
  assert.ok(body.severity && typeof body.severity === 'object', 'severity object missing');
  const expSev = expectedSeverityForDepth(body.depthCm);
  assert.strictEqual(
    body.severity.level,
    expSev.level,
    `Severity level mismatch at depthCm=${body.depthCm}: expected "${expSev.level}", got "${body.severity.level}" (note: legacy bounds <=15/<=35/<=70 violate PROJECT.md)`
  );
  assert.strictEqual(
    body.severity.tier,
    expSev.tier,
    `Severity tier mismatch at depthCm=${body.depthCm}: expected ${expSev.tier}, got ${body.severity.tier}`
  );
  for (const field of ['color', 'bgBadge', 'description', 'statusText']) {
    assert.ok(
      typeof body.severity[field] === 'string' && body.severity[field].trim().length > 0,
      `severity.${field} must be a non-empty string`
    );
  }
  if (expected.severityLevel !== undefined) {
    assert.strictEqual(body.severity.level, expected.severityLevel);
  }

  // detectedAnchor
  assert.ok(body.detectedAnchor && typeof body.detectedAnchor === 'object', 'detectedAnchor object missing');
  assert.ok(
    typeof body.detectedAnchor.key === 'string' && body.detectedAnchor.key.length > 0,
    'detectedAnchor.key must be non-empty string'
  );
  assert.ok(
    typeof body.detectedAnchor.name === 'string' && body.detectedAnchor.name.length > 0,
    'detectedAnchor.name must be non-empty string'
  );
  assert.ok(
    typeof body.detectedAnchor.typicalBaselineCm === 'number' && body.detectedAnchor.typicalBaselineCm > 0,
    `detectedAnchor.typicalBaselineCm must be > 0, got ${body.detectedAnchor.typicalBaselineCm}`
  );
  assert.ok(
    typeof body.detectedAnchor.submersionRatio === 'number' &&
      body.detectedAnchor.submersionRatio >= 0.1 &&
      body.detectedAnchor.submersionRatio <= 1.5,
    `detectedAnchor.submersionRatio must be in [0.1, 1.5], got ${body.detectedAnchor.submersionRatio}`
  );

  // referenceObjects
  assert.ok(
    Array.isArray(body.referenceObjects) && body.referenceObjects.length >= 1,
    'referenceObjects must be a non-empty array'
  );
  for (const refObj of body.referenceObjects) {
    assert.ok(refObj && typeof refObj === 'object', 'referenceObjects item must be object');
    assert.ok(typeof refObj.key === 'string' && refObj.key.length > 0, 'referenceObject.key missing');
    assert.ok(typeof refObj.name === 'string' && refObj.name.length > 0, 'referenceObject.name missing');
    assert.ok(
      typeof refObj.estimatedDepthCm === 'number' &&
        Number.isFinite(refObj.estimatedDepthCm) &&
        refObj.estimatedDepthCm >= 0,
      `referenceObject.estimatedDepthCm must be finite >= 0, got ${refObj.estimatedDepthCm}`
    );
    assert.ok(
      typeof refObj.submersionRatio === 'number' &&
        Number.isFinite(refObj.submersionRatio) &&
        refObj.submersionRatio >= 0.1 &&
        refObj.submersionRatio <= 1.5,
      `referenceObject.submersionRatio must be in [0.1, 1.5], got ${refObj.submersionRatio}`
    );
    assert.ok(
      typeof refObj.confidence === 'number' && refObj.confidence >= 0 && refObj.confidence <= 1,
      `referenceObject.confidence must be in [0,1], got ${refObj.confidence}`
    );
    assertNormalizedBbox(refObj.bbox, 'referenceObject.bbox');
  }

  // vehicleClearance
  assert.ok(
    Array.isArray(body.vehicleClearance) && body.vehicleClearance.length === 4,
    `vehicleClearance must have length 4, got ${Array.isArray(body.vehicleClearance) ? body.vehicleClearance.length : typeof body.vehicleClearance}`
  );
  for (const cat of CANONICAL_VEHICLE_CATEGORIES) {
    const entry = findVehicleEntry(body.vehicleClearance, cat);
    assert.strictEqual(entry.id, cat, `vehicleClearance entry id must equal "${cat}"`);
    assert.strictEqual(entry.category, cat, `vehicleClearance entry category must equal "${cat}"`);
    assert.ok(typeof entry.vehicle === 'string' && entry.vehicle.length > 0, 'vehicle label missing');
    assert.ok(
      typeof entry.intakeLimitCm === 'number' && Number.isFinite(entry.intakeLimitCm),
      `intakeLimitCm must be numeric for ${cat}`
    );
    assert.ok(
      typeof entry.cautionLimitCm === 'number' && Number.isFinite(entry.cautionLimitCm),
      `cautionLimitCm must be numeric for ${cat}`
    );
    assert.ok(
      ['PASSABLE', 'CAUTION', 'IMPASSABLE'].includes(entry.status),
      `Invalid status "${entry.status}" for ${cat}`
    );
    assert.strictEqual(typeof entry.passable, 'boolean', `passable must be boolean for ${cat}`);
    assert.strictEqual(
      entry.passable,
      entry.status === 'PASSABLE',
      `passable (${entry.passable}) must equal (status === 'PASSABLE') for ${cat}`
    );
    assert.ok(typeof entry.statusColor === 'string' && entry.statusColor.length > 0, `statusColor missing for ${cat}`);
    assert.ok(typeof entry.advisory === 'string' && entry.advisory.length > 0, `advisory missing for ${cat}`);
  }

  // secondaryHazards
  assert.ok(Array.isArray(body.secondaryHazards), 'secondaryHazards must be an array');
  for (const h of body.secondaryHazards) {
    assert.ok(typeof h === 'string' && h.trim().length > 0, `secondaryHazards entry must be non-empty string, got ${JSON.stringify(h)}`);
  }

  // advisories
  assert.ok(Array.isArray(body.advisories) && body.advisories.length >= 1, 'advisories must be a non-empty array');
  for (const adv of body.advisories) {
    assert.ok(adv && typeof adv === 'object', 'advisory must be object');
    assert.ok(typeof adv.audience === 'string' && adv.audience.trim().length > 0, 'advisory.audience missing');
    assert.ok(typeof adv.priority === 'string' && adv.priority.trim().length > 0, 'advisory.priority missing');
    assert.ok(typeof adv.text === 'string' && adv.text.trim().length > 0, 'advisory.text missing');
  }

  // overlayMarkers
  assert.ok(body.overlayMarkers && typeof body.overlayMarkers === 'object', 'overlayMarkers object missing');
  assert.ok(
    typeof body.overlayMarkers.waterLineYPercent === 'number' &&
      Number.isFinite(body.overlayMarkers.waterLineYPercent) &&
      body.overlayMarkers.waterLineYPercent >= 0 &&
      body.overlayMarkers.waterLineYPercent <= 100,
    `waterLineYPercent must be in [0, 100], got ${body.overlayMarkers.waterLineYPercent}`
  );
  assert.ok(
    typeof body.overlayMarkers.waterLineLabel === 'string' && body.overlayMarkers.waterLineLabel.trim().length > 0,
    'waterLineLabel must be non-empty string'
  );
  assert.ok(Array.isArray(body.overlayMarkers.boundingBoxes), 'overlayMarkers.boundingBoxes must be an array');
  for (const box of body.overlayMarkers.boundingBoxes) {
    assert.ok(box && typeof box === 'object', 'boundingBox must be object');
    assert.ok(typeof box.id === 'string' && box.id.length > 0, 'boundingBox.id missing');
    assert.ok(
      ['reference', 'hazard', 'vehicle'].includes(box.type),
      `boundingBox.type must be reference|hazard|vehicle, got ${box.type}`
    );
    assert.ok(typeof box.label === 'string' && box.label.length > 0, 'boundingBox.label missing');
    assertNormalizedBbox(box, 'boundingBox');
    assert.ok(typeof box.color === 'string' && box.color.length > 0, 'boundingBox.color missing');
  }

  assert.ok(
    typeof body.visualObservations === 'string' && body.visualObservations.trim().length > 0,
    'visualObservations must be a non-empty string'
  );
  assert.ok(
    typeof body.timestamp === 'string' && !Number.isNaN(Date.parse(body.timestamp)),
    `timestamp must be valid ISO-8601 string, got ${JSON.stringify(body.timestamp)}`
  );
}

async function runCheckList(tierName, checks, ctx = {}) {
  const results = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const chk of checks) {
    const start = Date.now();
    try {
      const outcome = await chk.fn(ctx);
      const durationMs = Date.now() - start;
      if (outcome && outcome.skipped === true) {
        skipped += 1;
        results.push({
          id: chk.id,
          feature: chk.feature,
          description: chk.description,
          status: 'SKIP',
          durationMs,
          reason: outcome.reason || 'Skipped'
        });
      } else {
        passed += 1;
        results.push({
          id: chk.id,
          feature: chk.feature,
          description: chk.description,
          status: 'PASS',
          durationMs
        });
      }
    } catch (err) {
      const durationMs = Date.now() - start;
      failed += 1;
      results.push({
        id: chk.id,
        feature: chk.feature,
        description: chk.description,
        status: 'FAIL',
        durationMs,
        error: err && err.message ? err.message : String(err),
        stack: err && err.stack ? err.stack : ''
      });
    }
  }

  return {
    name: tierName,
    passed,
    failed,
    skipped,
    results
  };
}

module.exports = {
  ROOT_DIR,
  VALID_SAMPLE_IDS,
  CANONICAL_VEHICLE_CATEGORIES,
  LEGACY_VEHICLE_CATEGORIES,
  MissingImplementationError,
  getRootDir,
  loadProjectModule,
  getFreePort,
  isEaccesError,
  httpRequest,
  postJson,
  createMockOllamaServer,
  probeLiveOllama,
  startTestServer,
  createTestPngBuffer,
  createTestPngDataUrl,
  createTestJpegBuffer,
  createTestJpegDataUrl,
  expectedSeverityForDepth,
  findVehicleEntry,
  assertUnifiedAnalysisSchema,
  runCheckList
};
