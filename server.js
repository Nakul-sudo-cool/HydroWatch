'use strict';

/**
 * server.js
 * HydroWatch Image Flood & Depth Analyzer HTTP Server (R1)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { REFERENCE_ANCHORS } = require('./lib/depth-calibration');
const {
  DEFAULT_MODEL,
  checkOllamaStatus,
  analyzeFloodImage
} = require('./lib/ollama-vision');
const {
  getAllSamples,
  getSampleById,
  loadSampleImageBase64
} = require('./lib/sample-data');

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const MAX_PAYLOAD_BYTES = 15 * 1024 * 1024; // 15 MB limit

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

function sendJson(res, statusCode, data) {
  const jsonStr = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(jsonStr),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(jsonStr);
}

/**
 * Safe static file server preventing directory traversal
 */
function serveStaticFile(req, res, pathname, rawPath = pathname) {
  // Reject raw traversal patterns before URL normalization / decoding
  if (
    rawPath.includes('..') ||
    rawPath.includes('%2e') ||
    rawPath.includes('%2E') ||
    pathname.includes('..') ||
    pathname.includes('%2e') ||
    pathname.includes('%2E')
  ) {
    sendJson(res, 403, { error: 'Forbidden: Invalid path' });
    return;
  }

  const reqPath = pathname === '/' ? '/index.html' : pathname;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    sendJson(res, 400, { error: 'Bad Request: Malformed URL encoding' });
    return;
  }

  // Reject null bytes before path.normalize / fs.stat
  if (decodedPath.includes('\0') || reqPath.includes('\0')) {
    sendJson(res, 400, { error: 'Bad Request: Null byte in path' });
    return;
  }

  // Reject traversal and colon characters (blocks Windows NTFS Alternate Data Streams such as ::$DATA)
  if (
    decodedPath.includes('..') ||
    decodedPath.includes(':') ||
    reqPath.includes(':') ||
    rawPath.includes(':')
  ) {
    sendJson(res, 403, { error: 'Forbidden: Invalid path' });
    return;
  }

  const normalized = path.normalize(decodedPath).replace(/^(\.\.[\/\\])+/, '');
  const relativeSubPath = normalized.replace(/^[\/\\]+/, '');
  const filePath = path.join(PUBLIC_DIR, relativeSubPath);

  // Strict containment check against PUBLIC_DIR
  const rel = path.relative(PUBLIC_DIR, filePath);
  if (
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    !(filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + path.sep))
  ) {
    sendJson(res, 403, { error: 'Forbidden: Path traversal detected' });
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      sendJson(res, 404, { error: `File not found: ${pathname}` });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Failed to stream static asset' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
}

/**
 * Parse incoming JSON body with 15 MB payload guard
 */
function readJsonBody(req, res) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    let settled = false;

    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (tooLarge || settled) return;
      size += chunk.length;
      if (size > MAX_PAYLOAD_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (res && !res.headersSent) {
          sendJson(res, 413, { error: 'Payload Too Large: exceeds 15 MB limit' });
        }
        // Drain remaining incoming bytes instead of req.destroy() to avoid ECONNRESET
        req.resume();
        const err = new Error('Payload Too Large: exceeds 15 MB limit');
        err.statusCode = 413;
        err.handled = true;
        settleReject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge || settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      chunks.length = 0;
      if (!raw) {
        settleResolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settleResolve(parsed);
      } catch (e) {
        const err = new Error(`Malformed JSON payload: ${e.message}`);
        err.statusCode = 400;
        settleReject(err);
      }
    });

    req.on('error', (err) => {
      if (!tooLarge) {
        chunks.length = 0;
        settleReject(err);
      }
    });

    req.on('close', () => {
      if (!settled && !tooLarge && !req.complete) {
        chunks.length = 0;
        const err = new Error('Request aborted before body completed');
        err.statusCode = 400;
        settleReject(err);
      }
    });
  });
}

const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 300000;

function parsePositiveFinite(val) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'object') {
    return null;
  }
  if (typeof val === 'string' && val.trim() === '') {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function clampTimeoutMs(val) {
  const n = parsePositiveFinite(val);
  if (n === null) return undefined;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

/**
 * Create HTTP Server instance
 */
function createServer(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const getOllamaUrl = () => opts.ollamaUrl || process.env.OLLAMA_URL;

  const server = http.createServer(async (req, res) => {
    // Enable CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400'
      });
      res.end();
      return;
    }

    const rawPath = typeof req.url === 'string' ? req.url.split('?')[0] : '/';
    let parsedUrl;
    try {
      if (typeof req.headers.host === 'string' && req.headers.host.trim() !== '') {
        new URL(`http://${req.headers.host.trim()}`);
      }
      parsedUrl = new URL(req.url, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'Bad Request: Invalid URL' });
      return;
    }

    const pathname = parsedUrl.pathname;

    // --- API Routes ---
    if (pathname.startsWith('/api/')) {
      // GET /api/health
      if (pathname === '/api/health') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed: Use GET for /api/health' });
          return;
        }

        const addr = server.address();
        const boundPort = addr && typeof addr === 'object' ? addr.port : 3000;
        const ollamaStatus = await checkOllamaStatus(1500, {
          ollamaUrl: getOllamaUrl()
        });

        sendJson(res, 200, {
          status: 'ok',
          service: 'hydrowatch-analyzer',
          port: boundPort,
          ollama: ollamaStatus,
          heuristicFallbackReady: true,
          timestamp: new Date().toISOString()
        });
        return;
      }

      // GET /api/models
      if (pathname === '/api/models') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed: Use GET for /api/models' });
          return;
        }

        const ollamaStatus = await checkOllamaStatus(1500, {
          ollamaUrl: getOllamaUrl()
        });

        sendJson(res, 200, {
          defaultVisionModel: DEFAULT_MODEL,
          ollamaOnline: Boolean(ollamaStatus.online),
          activeVisionModel: ollamaStatus.activeVisionModel || null,
          qwenVisionAvailable: Boolean(ollamaStatus.qwenVisionAvailable),
          installedModels: ollamaStatus.models || [],
          geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
          availableEngines: ['heuristic', 'qwen', 'gemini'],
          fallbackEngine: 'deterministic-reference-calibration-v1',
          referenceAnchors: REFERENCE_ANCHORS
        });
        return;
      }

      // GET /api/samples
      if (pathname === '/api/samples') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed: Use GET for /api/samples' });
          return;
        }

        const samples = getAllSamples();
        sendJson(res, 200, {
          count: samples.length,
          samples
        });
        return;
      }

      // POST /api/analyze-image
      if (pathname === '/api/analyze-image') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed: Use POST for /api/analyze-image' });
          return;
        }

        let body;
        try {
          body = await readJsonBody(req, res);
        } catch (err) {
          if (!res.headersSent && !err.handled) {
            sendJson(res, err.statusCode || 400, { error: err.message });
          }
          return;
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { error: 'Invalid JSON request body: expected an object' });
          return;
        }

        if (body.image !== undefined && typeof body.image !== 'string') {
          sendJson(res, 400, { error: 'Invalid image field: expected base64 string or data URL' });
          return;
        }

        const hasSampleId = typeof body.sampleId === 'string' && body.sampleId.trim().length > 0;
        const strippedImage =
          typeof body.image === 'string'
            ? body.image.replace(/^data:image\/[^;]+;base64,/i, '').trim()
            : '';
        const hasImage = strippedImage.length > 0;

        if (body.image !== undefined && !hasSampleId && !hasImage) {
          sendJson(res, 400, {
            error: 'Invalid or empty base64 image payload'
          });
          return;
        }

        if (!hasSampleId && !hasImage) {
          sendJson(res, 400, { error: 'Must provide either image (data URL or base64) or sampleId' });
          return;
        }

        let imageBase64 = null;
        let sampleMeta = null;

        if (hasSampleId) {
          sampleMeta = getSampleById(body.sampleId);
          if (!sampleMeta) {
            sendJson(res, 400, { error: `Unknown sampleId: "${body.sampleId}"` });
            return;
          }
          if (hasImage) {
            imageBase64 = body.image;
          } else {
            try {
              imageBase64 = loadSampleImageBase64(body.sampleId);
            } catch (err) {
              sendJson(res, 500, { error: `Failed to load sample image: ${err.message}` });
              return;
            }
          }
        } else {
          imageBase64 = body.image;
        }

        const anchorHint =
          typeof body.anchorHint === 'string' && body.anchorHint.trim()
            ? body.anchorHint.trim()
            : undefined;

        const parsedRatio = parsePositiveFinite(body.submersionRatio);
        const parsedRatioHint = parsePositiveFinite(body.submersionRatioHint);

        const model =
          typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const engineMode =
          typeof body.engineMode === 'string' && body.engineMode.trim()
            ? body.engineMode.trim().toLowerCase()
            : undefined;
        const geminiApiKey =
          typeof body.geminiApiKey === 'string' && body.geminiApiKey.trim()
            ? body.geminiApiKey.trim()
            : undefined;
        const geminiModel =
          typeof body.geminiModel === 'string' && body.geminiModel.trim()
            ? body.geminiModel.trim()
            : undefined;
        const forceHeuristic = body.forceHeuristic === true || body.forceHeuristic === 'true';
        const timeoutMs = clampTimeoutMs(body.timeoutMs);

        try {
          const result = await analyzeFloodImage({
            imageBase64,
            sampleMeta,
            anchorHint,
            submersionRatio: parsedRatio !== null ? parsedRatio : undefined,
            submersionRatioHint:
              parsedRatioHint !== null
                ? parsedRatioHint
                : parsedRatio !== null
                ? parsedRatio
                : undefined,
            model,
            engineMode,
            geminiApiKey,
            geminiModel,
            forceHeuristic,
            timeoutMs,
            ollamaUrl: getOllamaUrl()
          });

          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { error: `Flood analysis failed: ${err.message}` });
        }
        return;
      }

      // Unrecognized /api route
      sendJson(res, 404, { error: `API endpoint not found: ${pathname}` });
      return;
    }

    // --- Static File Routes ---
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    serveStaticFile(req, res, pathname, rawPath);
  });

  return server;
}

/**
 * Start HTTP server on specified port (or ephemeral 0)
 */
async function startServer(port = 3000, options = {}) {
  const isBlank =
    port === undefined ||
    port === null ||
    typeof port === 'boolean' ||
    typeof port === 'object' ||
    (typeof port !== 'number' && typeof port !== 'string') ||
    String(port).trim() === '';
  const parsedPort = isBlank ? Number.NaN : Number(port);
  const targetPort =
    !isBlank && Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
      ? parsedPort
      : 3000;
  const server = createServer(options);

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      reject(err);
    };
    server.once('error', onError);
    server.listen(targetPort, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = addr && typeof addr === 'object' ? addr.port : targetPort;
  const url = `http://127.0.0.1:${boundPort}`;

  return {
    server,
    port: boundPort,
    url
  };
}

// Auto-run if invoked directly via CLI
if (require.main === module) {
  const cliPort = Number(process.env.PORT) || 3000;
  startServer(cliPort)
    .then(({ url }) => {
      console.log(`HydroWatch Flood Analyzer running at: ${url}`);
      console.log(`Emergency Command Center: ${url}/`);
      console.log(`API Endpoints: ${url}/api/health | ${url}/api/samples | ${url}/api/models`);
    })
    .catch((err) => {
      console.error(`Failed to start HydroWatch server: ${err.message}`);
      process.exit(1);
    });
}

module.exports = {
  createServer,
  startServer,
  PUBLIC_DIR,
  MIME_TYPES
};
