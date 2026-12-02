'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT_DIR,
  MissingImplementationError,
  getFreePort,
  httpRequest,
  postJson,
  createMockOllamaServer,
  probeLiveOllama,
  startTestServer,
  createTestPngDataUrl,
  createTestJpegBuffer,
  assertUnifiedAnalysisSchema
} = require('./e2e/helpers');

const TIER_MODULES = {
  1: './e2e/tier1_features',
  2: './e2e/tier2_boundaries',
  3: './e2e/tier3_combinations',
  4: './e2e/tier4_scenarios',
  5: './e2e/tier5_adversarial'
};

const REQUIRED_PROJECT_FILES = [
  'package.json',
  'server.js',
  'lib/depth-calibration.js',
  'lib/ollama-vision.js',
  'lib/sample-data.js',
  'public/index.html',
  'public/style.css',
  'public/app.js'
];

function parseCliArgs(argv) {
  const opts = {
    tiers: [1, 2, 3, 4, 5],
    selfTest: false,
    url: '',
    verbose: false
  };

  for (const arg of argv) {
    if (arg === '--self-test') {
      opts.selfTest = true;
    } else if (arg === '--verbose' || arg === '-v') {
      opts.verbose = true;
    } else if (arg.startsWith('--tier=')) {
      const raw = arg.slice('--tier='.length).trim();
      const parsed = raw
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => [1, 2, 3, 4, 5].includes(n));
      if (parsed.length === 0) {
        throw new Error(`Invalid --tier argument "${raw}". Expected comma-separated numbers from 1..5.`);
      }
      opts.tiers = [...new Set(parsed)];
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length).trim();
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/verify_analyzer.js [--tier=1,2,3,4,5] [--url=http://...] [--self-test] [--verbose]');
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function buildValidSchemaFixture() {
  return {
    ok: true,
    analysisSource: 'ollama-qwen3.5:4b',
    fallbackUsed: false,
    fallbackReason: null,
    model: 'qwen3.5:4b',
    sampleId: 'silk-board',
    depthCm: 24,
    depthInches: 9.4,
    severity: {
      level: 'Moderate',
      tier: 2,
      color: '#f59e0b',
      bgBadge: 'rgba(245, 158, 11, 0.15)',
      description: 'Moderate waterlogging',
      statusText: 'Moderate Flood'
    },
    detectedAnchor: {
      key: 'car_wheel_half',
      name: 'Car Wheel Hub',
      typicalBaselineCm: 31,
      submersionRatio: 0.77
    },
    referenceObjects: [
      {
        key: 'car_wheel_half',
        name: 'Car Wheel Hub',
        estimatedDepthCm: 24,
        submersionRatio: 0.77,
        confidence: 0.9,
        bbox: { xPercent: 10, yPercent: 45, widthPercent: 20, heightPercent: 25 }
      }
    ],
    vehicleClearance: [
      {
        id: 'two-wheelers',
        category: 'two-wheelers',
        vehicle: 'Two-Wheelers',
        intakeLimitCm: 15,
        cautionLimitCm: 20,
        status: 'IMPASSABLE',
        passable: false,
        statusColor: '#ef4444',
        advisory: 'Impassable'
      },
      {
        id: 'sedans',
        category: 'sedans',
        vehicle: 'Sedans',
        intakeLimitCm: 20,
        cautionLimitCm: 30,
        status: 'CAUTION',
        passable: false,
        statusColor: '#f59e0b',
        advisory: 'Caution'
      },
      {
        id: 'SUVs',
        category: 'SUVs',
        vehicle: 'SUVs',
        intakeLimitCm: 40,
        cautionLimitCm: 60,
        status: 'PASSABLE',
        passable: true,
        statusColor: '#10b981',
        advisory: 'Passable'
      },
      {
        id: 'buses/trucks',
        category: 'buses/trucks',
        vehicle: 'Buses & Heavy Trucks',
        intakeLimitCm: 50,
        cautionLimitCm: 80,
        status: 'PASSABLE',
        passable: true,
        statusColor: '#10b981',
        advisory: 'Passable'
      }
    ],
    secondaryHazards: ['Open storm drain'],
    advisories: [{ audience: 'Commuters', priority: 'HIGH', text: 'Avoid silk board service lane' }],
    overlayMarkers: {
      waterLineYPercent: 64,
      waterLineLabel: 'Est. Water Surface (~24 cm / 9.4 in)',
      boundingBoxes: [
        {
          id: 'ref-1',
          type: 'reference',
          label: 'Wheel Hub',
          xPercent: 10,
          yPercent: 45,
          widthPercent: 20,
          heightPercent: 25,
          color: '#38bdf8'
        }
      ]
    },
    visualObservations: 'Wheel hub partially submerged.',
    timestamp: new Date().toISOString()
  };
}

async function runSelfTest() {
  console.log('Running HydroWatch E2E harness --self-test...');
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      results.push({ name, ok: false, error: err.message });
      console.error(`  [FAIL] ${name}: ${err.message}`);
    }
  };

  await check('getFreePort returns valid ephemeral port', async () => {
    const p = await getFreePort();
    assert.ok(Number.isInteger(p) && p > 0 && p <= 65535);
  });

  await check('createTestPngDataUrl & createTestJpegBuffer produce valid binary signatures', async () => {
    const pngUrl = createTestPngDataUrl(12, 12);
    assert.ok(pngUrl.startsWith('data:image/png;base64,'));
    const pngBuf = Buffer.from(pngUrl.split(',')[1], 'base64');
    assert.deepStrictEqual([...pngBuf.subarray(0, 4)], [137, 80, 78, 71]);

    const jpgBuf = createTestJpegBuffer();
    assert.deepStrictEqual([...jpgBuf.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });

  await check('createMockOllamaServer supports all modes and request tracking', async () => {
    const mock = await createMockOllamaServer('ok-structured', { hangMs: 200 });
    try {
      const tags = await httpRequest(mock.url, '/api/tags');
      assert.strictEqual(tags.status, 200);
      assert.strictEqual(tags.json.models[0].name, 'qwen3.5:4b');

      const chatOk = await postJson(mock.url, '/api/chat', { model: 'qwen3.5:4b', think: false });
      assert.strictEqual(chatOk.status, 200);
      assert.ok(JSON.parse(chatOk.json.message.content).anchor);
      assert.ok(mock.requests.length >= 2);

      mock.setMode('http-500');
      assert.strictEqual((await postJson(mock.url, '/api/chat', {})).status, 500);

      mock.setMode('http-404');
      assert.strictEqual((await postJson(mock.url, '/api/chat', {})).status, 404);

      mock.setMode('http-503-html');
      const r503 = await postJson(mock.url, '/api/chat', {});
      assert.strictEqual(r503.status, 503);
      assert.match(r503.text, /503/);

      mock.setMode('malformed-json');
      const rBad = await postJson(mock.url, '/api/chat', {});
      assert.strictEqual(rBad.status, 200);
      assert.strictEqual(rBad.json, null);

      mock.setMode('empty-content');
      const rEmpty = await postJson(mock.url, '/api/chat', {});
      assert.strictEqual(rEmpty.status, 200);
      assert.strictEqual(rEmpty.json.message.content, '');

      mock.setMode('socket-hangup');
      await assert.rejects(() => postJson(mock.url, '/api/chat', {}));

      mock.setMode('timeout-hang', { hangMs: 500 });
      await assert.rejects(() => postJson(mock.url, '/api/chat', {}, 80));

      mock.setMode('custom', {
        customHandler: (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ custom: true }));
        }
      });
      const rCust = await postJson(mock.url, '/api/chat', {});
      assert.strictEqual(rCust.json.custom, true);
    } finally {
      await mock.stop();
    }
  });

  await check('assertUnifiedAnalysisSchema accepts valid fixture and rejects legacy categories/bounds', async () => {
    const valid = buildValidSchemaFixture();
    assertUnifiedAnalysisSchema(valid);

    const legacyCat = buildValidSchemaFixture();
    legacyCat.vehicleClearance[0] = { ...legacyCat.vehicleClearance[0], id: '2-Wheeler', category: '2-Wheeler' };
    assert.throws(() => assertUnifiedAnalysisSchema(legacyCat), /Legacy vehicle category/);

    const legacySev = buildValidSchemaFixture();
    legacySev.depthCm = 12;
    legacySev.depthInches = 4.7;
    legacySev.severity.level = 'Minimal';
    legacySev.severity.tier = 1;
    assert.throws(() => assertUnifiedAnalysisSchema(legacySev), /Severity level mismatch/);
  });

  await check('startTestServer isolates subprocess/env overrides from HYDROWATCH_URL', async () => {
    const prevHydroWatchUrl = process.env.HYDROWATCH_URL;
    process.env.HYDROWATCH_URL = 'http://127.0.0.1:9';
    try {
      const ext = await startTestServer({});
      assert.strictEqual(ext.mode, 'external');
      assert.strictEqual(ext.external, true);
      assert.strictEqual(ext.baseUrl, 'http://127.0.0.1:9');
      await ext.stop();

      const serverExists = fs.existsSync(path.join(ROOT_DIR, 'server.js'));
      for (const isolatedOpts of [
        { mode: 'subprocess', env: { OLLAMA_URL: 'http://127.0.0.1:19999' } },
        { mode: 'subprocess' },
        { env: { OLLAMA_URL: 'http://127.0.0.1:19999' } },
        { forceIsolated: true }
      ]) {
        if (!serverExists) {
          await assert.rejects(
            () => startTestServer(isolatedOpts),
            (err) => err instanceof MissingImplementationError && err.relPath === 'server.js'
          );
        } else {
          const srv = await startTestServer(isolatedOpts);
          try {
            assert.notStrictEqual(srv.mode, 'external');
            assert.strictEqual(srv.external, false);
            assert.notStrictEqual(srv.baseUrl, 'http://127.0.0.1:9');
          } finally {
            await srv.stop();
          }
        }
      }
    } finally {
      if (prevHydroWatchUrl === undefined) {
        delete process.env.HYDROWATCH_URL;
      } else {
        process.env.HYDROWATCH_URL = prevHydroWatchUrl;
      }
    }
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n--self-test summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  return failed.length === 0 ? 0 : 1;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.selfTest) {
    const code = await runSelfTest();
    process.exit(code);
  }

  console.log(`HydroWatch E2E Verification Suite (tiers: ${opts.tiers.join(',')})`);
  const missingFiles = REQUIRED_PROJECT_FILES.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
  if (missingFiles.length > 0 && !opts.url) {
    console.log(`Note: missing implementation files on disk: ${missingFiles.join(', ')}`);
  }

  const ollamaProbe = await probeLiveOllama('http://127.0.0.1:11434');
  console.log(`Ollama probe (127.0.0.1:11434): ${ollamaProbe.reason}`);

  let server = null;
  let startupError = null;
  const tierResults = [];

  try {
    try {
      server = await startTestServer({ url: opts.url || undefined });
      console.log(`Test server target: ${server.baseUrl} (mode: ${server.mode})`);
    } catch (err) {
      startupError = err;
      console.error(`Test server startup failed: ${err.message}`);
    }

    const ctx = {
      baseUrl: server ? server.baseUrl : null,
      ollamaProbe,
      verbose: opts.verbose
    };

    for (const tierNum of opts.tiers) {
      const mod = require(TIER_MODULES[tierNum]);
      const res = await mod.run(ctx);
      tierResults.push(res);
    }
  } finally {
    if (server) {
      await server.stop();
    }
  }

  console.log('\n==================== E2E SUMMARY ====================');
  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;

  for (const tr of tierResults) {
    totalPassed += tr.passed;
    totalFailed += tr.failed;
    totalSkipped += tr.skipped;
    console.log(`${tr.name}: PASS=${tr.passed} FAIL=${tr.failed} SKIP=${tr.skipped}`);
    if (opts.verbose) {
      for (const r of tr.results) {
        console.log(`  [${r.status}] ${r.id} (${r.feature}) ${r.description} (${r.durationMs}ms)`);
      }
    }
  }

  if (totalFailed > 0) {
    console.log('\n-------------------- FAILURES -----------------------');
    for (const tr of tierResults) {
      for (const r of tr.results) {
        if (r.status === 'FAIL') {
          console.log(`[FAIL] ${r.id} (${r.feature}): ${r.description}`);
          console.log(`       Reason: ${r.error}`);
        }
      }
    }
  }

  if (totalSkipped > 0) {
    console.log('\n-------------------- SKIPPED ------------------------');
    for (const tr of tierResults) {
      for (const r of tr.results) {
        if (r.status === 'SKIP') {
          console.log(`[SKIP] ${r.id}: ${r.reason}`);
        }
      }
    }
  }

  console.log(`\nTOTAL: PASS=${totalPassed} FAIL=${totalFailed} SKIP=${totalSkipped}`);
  const ok = !startupError && totalFailed === 0 && totalPassed > 0;
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`Fatal test runner error: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
