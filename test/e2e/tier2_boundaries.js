'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT_DIR,
  VALID_SAMPLE_IDS,
  CANONICAL_VEHICLE_CATEGORIES,
  loadProjectModule,
  getFreePort,
  httpRequest,
  postJson,
  createMockOllamaServer,
  startTestServer,
  createTestPngDataUrl,
  findVehicleEntry,
  assertUnifiedAnalysisSchema,
  runCheckList
} = require('./helpers');

async function withOllamaEnvModule(ollamaUrl, fn) {
  const prev = process.env.OLLAMA_URL;
  const modPath = path.join(ROOT_DIR, 'lib', 'ollama-vision.js');
  if (!fs.existsSync(modPath)) {
    loadProjectModule('lib/ollama-vision.js');
  }
  const resolved = require.resolve(modPath);
  delete require.cache[resolved];
  if (ollamaUrl === undefined) {
    delete process.env.OLLAMA_URL;
  } else {
    process.env.OLLAMA_URL = ollamaUrl;
  }
  try {
    const mod = require(modPath);
    return await fn(mod);
  } finally {
    delete require.cache[resolved];
    if (prev === undefined) {
      delete process.env.OLLAMA_URL;
    } else {
      process.env.OLLAMA_URL = prev;
    }
  }
}

async function run(ctx) {
  const { baseUrl } = ctx;
  const checks = [
    // ================= F1 Boundaries (5) =================
    {
      id: 'T2-F1-01',
      feature: 'F1',
      description: 'calibrateDepth clamps submersionRatio <= 0.1 at lower bound (0.0 and -0.5)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rZero = dc.calibrateDepth('curb', 0.0);
        const rNeg = dc.calibrateDepth('curb', -0.5);
        const rMin = dc.calibrateDepth('curb', 0.1);
        assert.strictEqual(rZero.detectedAnchor.submersionRatio, 0.1);
        assert.strictEqual(rNeg.detectedAnchor.submersionRatio, 0.1);
        assert.strictEqual(rZero.depthCm, rMin.depthCm);
        assert.strictEqual(rNeg.depthCm, rMin.depthCm);
        assert.ok(rZero.depthCm > 0);
      }
    },
    {
      id: 'T2-F1-02',
      feature: 'F1',
      description: 'calibrateDepth clamps submersionRatio >= 1.5 at upper bound (2.5 and 10.0)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const r25 = dc.calibrateDepth('suv_hood', 2.5);
        const r10 = dc.calibrateDepth('suv_hood', 10.0);
        const rMax = dc.calibrateDepth('suv_hood', 1.5);
        assert.strictEqual(r25.detectedAnchor.submersionRatio, 1.5);
        assert.strictEqual(r10.detectedAnchor.submersionRatio, 1.5);
        assert.strictEqual(r25.depthCm, rMax.depthCm);
        assert.strictEqual(r10.depthCm, rMax.depthCm);
      }
    },
    {
      id: 'T2-F1-03',
      feature: 'F1',
      description: 'calibrateDepth is non-decreasing across submersionRatio [0.1..1.5]',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const ratios = [0.1, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5];
        const depths = ratios.map((r) => dc.calibrateDepth('car_wheel_half', r).depthCm);
        for (let i = 1; i < depths.length; i += 1) {
          assert.ok(depths[i] >= depths[i - 1], `Expected monotonic non-decreasing depth at ratio ${ratios[i]}`);
        }
        assert.ok(depths[0] < depths[depths.length - 1], 'Expected depth(0.1) < depth(1.5)');
      }
    },
    {
      id: 'T2-F1-04',
      feature: 'F1',
      description: 'calibrateDepth gracefully falls back on unknown anchor key',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const res = dc.calibrateDepth('unknown_anchor_xyz', 1.0);
        assert.ok(Number.isFinite(res.depthCm) && res.depthCm > 0);
        assert.ok(res.detectedAnchor && typeof res.detectedAnchor.key === 'string' && res.detectedAnchor.key.length > 0);
      }
    },
    {
      id: 'T2-F1-05',
      feature: 'F1',
      description: 'POST /api/analyze-image handles extreme/invalid submersionRatio safely without 500 or NaN',
      fn: async () => {
        const png = createTestPngDataUrl();
        const low = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'curb',
          submersionRatio: 0.1,
          forceHeuristic: true
        });
        const high = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'curb',
          submersionRatio: 1.5,
          forceHeuristic: true
        });
        const bad = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'curb',
          submersionRatio: 'invalid',
          forceHeuristic: true
        });
        assert.strictEqual(low.status, 200);
        assert.strictEqual(high.status, 200);
        assert.strictEqual(bad.status, 200);
        assertUnifiedAnalysisSchema(low.json);
        assertUnifiedAnalysisSchema(high.json);
        assertUnifiedAnalysisSchema(bad.json);
        assert.ok(low.json.depthCm < high.json.depthCm);
      }
    },

    // ================= F2 Boundaries (6) =================
    {
      id: 'T2-F2-01',
      feature: 'F2',
      description: 'calculateSeverity(0) and calculateSeverity(9.9) both return Minimal (tier 1)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.strictEqual(dc.calculateSeverity(0).level, 'Minimal');
        assert.strictEqual(dc.calculateSeverity(0).tier, 1);
        assert.strictEqual(dc.calculateSeverity(9.9).level, 'Minimal');
        assert.strictEqual(dc.calculateSeverity(9.9).tier, 1);
      }
    },
    {
      id: 'T2-F2-02',
      feature: 'F2',
      description: 'Severity boundary 9.9 -> Minimal (1) vs 10 -> Moderate (2)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.strictEqual(dc.calculateSeverity(9.9).level, 'Minimal');
        assert.strictEqual(dc.calculateSeverity(10).level, 'Moderate');
        assert.strictEqual(dc.calculateSeverity(10).tier, 2);
      }
    },
    {
      id: 'T2-F2-03',
      feature: 'F2',
      description: 'Severity boundary 29.9 -> Moderate (2) vs 30 -> Severe (3)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.strictEqual(dc.calculateSeverity(29.9).level, 'Moderate');
        assert.strictEqual(dc.calculateSeverity(30).level, 'Severe');
        assert.strictEqual(dc.calculateSeverity(30).tier, 3);
      }
    },
    {
      id: 'T2-F2-04',
      feature: 'F2',
      description: 'Severity boundary 59.9 -> Severe (3) vs 60 -> Critical (4)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.strictEqual(dc.calculateSeverity(59.9).level, 'Severe');
        assert.strictEqual(dc.calculateSeverity(60).level, 'Critical');
        assert.strictEqual(dc.calculateSeverity(60).tier, 4);
      }
    },
    {
      id: 'T2-F2-05',
      feature: 'F2',
      description: 'Negative (-5) and extreme (250) depths map to Minimal (1) and Critical (4)',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.strictEqual(dc.calculateSeverity(-5).level, 'Minimal');
        assert.strictEqual(dc.calculateSeverity(-5).tier, 1);
        assert.strictEqual(dc.calculateSeverity(250).level, 'Critical');
        assert.strictEqual(dc.calculateSeverity(250).tier, 4);
      }
    },
    {
      id: 'T2-F2-06',
      feature: 'F2',
      description: 'calibrateDepth embedded severity matches calculateSeverity(depthCm) across all tiers',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const pairs = [
          ['pedestrian_ankle', 1.0], // ~9 cm Minimal
          ['curb', 1.0], // ~15 cm Moderate
          ['pedestrian_knee', 1.0], // ~45 cm Severe
          ['car_hood_grille', 1.0] // ~75 cm Critical
        ];
        for (const [anchor, ratio] of pairs) {
          const cal = dc.calibrateDepth(anchor, ratio);
          const sev = dc.calculateSeverity(cal.depthCm);
          assert.strictEqual(cal.severity.level, sev.level);
          assert.strictEqual(cal.severity.tier, sev.tier);
        }
      }
    },

    // ================= F3 Boundaries (6) =================
    {
      id: 'T2-F3-01',
      feature: 'F3',
      description: 'two-wheelers threshold boundaries: 15 PASSABLE, 15.1 & 20 CAUTION, 20.1 IMPASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const check = (d, expStatus, expPass) => {
          const row = findVehicleEntry(dc.evaluateVehicleClearance(d), 'two-wheelers');
          assert.strictEqual(row.status, expStatus, `Depth ${d}cm status`);
          assert.strictEqual(row.passable, expPass, `Depth ${d}cm passable`);
        };
        check(15, 'PASSABLE', true);
        check(15.1, 'CAUTION', false);
        check(20, 'CAUTION', false);
        check(20.1, 'IMPASSABLE', false);
      }
    },
    {
      id: 'T2-F3-02',
      feature: 'F3',
      description: 'sedans threshold boundaries: 20 PASSABLE, 20.1 & 30 CAUTION, 30.1 IMPASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const check = (d, expStatus, expPass) => {
          const row = findVehicleEntry(dc.evaluateVehicleClearance(d), 'sedans');
          assert.strictEqual(row.status, expStatus, `Depth ${d}cm status`);
          assert.strictEqual(row.passable, expPass, `Depth ${d}cm passable`);
        };
        check(20, 'PASSABLE', true);
        check(20.1, 'CAUTION', false);
        check(30, 'CAUTION', false);
        check(30.1, 'IMPASSABLE', false);
      }
    },
    {
      id: 'T2-F3-03',
      feature: 'F3',
      description: 'SUVs threshold boundaries: 40 PASSABLE, 40.1 & 60 CAUTION, 60.1 IMPASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const check = (d, expStatus, expPass) => {
          const row = findVehicleEntry(dc.evaluateVehicleClearance(d), 'SUVs');
          assert.strictEqual(row.status, expStatus, `Depth ${d}cm status`);
          assert.strictEqual(row.passable, expPass, `Depth ${d}cm passable`);
        };
        check(40, 'PASSABLE', true);
        check(40.1, 'CAUTION', false);
        check(60, 'CAUTION', false);
        check(60.1, 'IMPASSABLE', false);
      }
    },
    {
      id: 'T2-F3-04',
      feature: 'F3',
      description: 'buses/trucks threshold boundaries: 50 PASSABLE, 50.1 & 80 CAUTION, 80.1 IMPASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const check = (d, expStatus, expPass) => {
          const row = findVehicleEntry(dc.evaluateVehicleClearance(d), 'buses/trucks');
          assert.strictEqual(row.status, expStatus, `Depth ${d}cm status`);
          assert.strictEqual(row.passable, expPass, `Depth ${d}cm passable`);
        };
        check(50, 'PASSABLE', true);
        check(50.1, 'CAUTION', false);
        check(80, 'CAUTION', false);
        check(80.1, 'IMPASSABLE', false);
      }
    },
    {
      id: 'T2-F3-05',
      feature: 'F3',
      description: 'buses/trucks includes BMTC low-floor bus restriction above 25-35 cm',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const b35 = findVehicleEntry(dc.evaluateVehicleClearance(35), 'buses/trucks');
        const b55 = findVehicleEntry(dc.evaluateVehicleClearance(55), 'buses/trucks');
        assert.match(b35.advisory, /bmtc|low-floor/i);
        assert.match(b55.advisory, /bmtc|low-floor/i);
      }
    },
    {
      id: 'T2-F3-06',
      feature: 'F3',
      description: 'Extreme depths (0 cm and 1000 cm) mark all PASSABLE and all IMPASSABLE respectively',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const zeroRows = dc.evaluateVehicleClearance(0);
        const deepRows = dc.evaluateVehicleClearance(1000);
        for (const cat of CANONICAL_VEHICLE_CATEGORIES) {
          assert.strictEqual(findVehicleEntry(zeroRows, cat).status, 'PASSABLE');
          assert.strictEqual(findVehicleEntry(deepRows, cat).status, 'IMPASSABLE');
        }
      }
    },

    // ================= F4 Boundaries (5) =================
    {
      id: 'T2-F4-01',
      feature: 'F4',
      description: 'deriveSecondaryHazards hydroplaning/pothole rule triggers at >= 5.0 cm',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const h49 = dc.deriveSecondaryHazards(4.9);
        const h50 = dc.deriveSecondaryHazards(5.0);
        assert.ok(!h49.some((h) => /pothole|hydroplan/i.test(h)), 'Should not trigger pothole/hydroplaning at 4.9 cm');
        assert.ok(h50.some((h) => /pothole|hydroplan/i.test(h)), 'Must trigger pothole/hydroplaning at 5.0 cm');
      }
    },
    {
      id: 'T2-F4-02',
      feature: 'F4',
      description: 'deriveSecondaryHazards manhole & Bellandur sewage triggers activate at >= 15.0 cm',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const ctxBellandur = { sampleId: 'bellandur', location: 'Bellandur' };
        const h149 = dc.deriveSecondaryHazards(14.9, [], ctxBellandur);
        const h150 = dc.deriveSecondaryHazards(15.0, [], ctxBellandur);
        assert.ok(!h149.some((h) => /manhole|rajakaluve/i.test(h)));
        assert.ok(h150.some((h) => /manhole|rajakaluve/i.test(h)));
        assert.ok(!h149.some((h) => /sewage|leptospirosis|biohazard/i.test(h)));
        assert.ok(h150.some((h) => /sewage|leptospirosis|biohazard/i.test(h)));
      }
    },
    {
      id: 'T2-F4-03',
      feature: 'F4',
      description: 'deriveSecondaryHazards stalled vehicle bottleneck triggers at >= 20.0 cm',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const h199 = dc.deriveSecondaryHazards(19.9);
        const h200 = dc.deriveSecondaryHazards(20.0);
        assert.ok(!h199.some((h) => /stall|bottleneck|hydrolock/i.test(h)));
        assert.ok(h200.some((h) => /stall|bottleneck|hydrolock/i.test(h)));
      }
    },
    {
      id: 'T2-F4-04',
      feature: 'F4',
      description: 'deriveSecondaryHazards BESCOM electrical hazard triggers at >= 30.0 cm',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const h299 = dc.deriveSecondaryHazards(29.9);
        const h300 = dc.deriveSecondaryHazards(30.0);
        assert.ok(!h299.some((h) => /bescom|electrical|electrocution/i.test(h)));
        assert.ok(h300.some((h) => /bescom|electrical|electrocution/i.test(h)));
      }
    },
    {
      id: 'T2-F4-05',
      feature: 'F4',
      description: 'deriveSecondaryHazards deduplicates entries and discards empty strings',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const out = dc.deriveSecondaryHazards(45, ['Fallen tree branch', 'Fallen tree branch', '   ', '']);
        const matches = out.filter((h) => h.toLowerCase() === 'fallen tree branch');
        assert.strictEqual(matches.length, 1);
        assert.ok(out.every((h) => typeof h === 'string' && h.trim().length > 0));
      }
    },

    // ================= F5 Boundaries (5) =================
    {
      id: 'T2-F5-01',
      feature: 'F5',
      description: 'analyzeImageWithOllama strips jpeg, png, webp, and svg+xml data-URL prefixes',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const raw = Buffer.from('test-payload-bytes').toString('base64');
            for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']) {
              mock.resetRequests();
              await ov.analyzeImageWithOllama(`data:${mime};base64,${raw}`);
              const req = mock.requests.find((r) => r.url.startsWith('/api/chat'));
              assert.ok(req, `Missing /api/chat for ${mime}`);
              assert.strictEqual(req.body.messages.find((m) => m.role === 'user').images[0], raw, `Failed stripping ${mime}`);
            }
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F5-02',
      feature: 'F5',
      description: 'analyzeImageWithOllama passes raw base64 unmodified when no data: prefix is present',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const raw = Buffer.from('raw-base64-image-bytes').toString('base64');
            await ov.analyzeImageWithOllama(raw);
            const req = mock.requests.find((r) => r.url.startsWith('/api/chat'));
            assert.strictEqual(req.body.messages.find((m) => m.role === 'user').images[0], raw);
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F5-03',
      feature: 'F5',
      description: 'analyzeFloodImage clamps out-of-range Ollama waterLineYPercent, submersionRatio, and bbox coordinates',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured', {
          customPayload: {
            anchor: 'car_bumper',
            submersionRatio: 5.0,
            depthCm: 50,
            waterLineYPercent: 150,
            visualObservations: 'Extreme out of range test',
            secondaryHazards: [],
            boundingBoxes: [
              {
                id: 'ref-oob',
                type: 'reference',
                label: 'Out of bounds box',
                xPercent: 120,
                yPercent: -25,
                widthPercent: 150,
                heightPercent: 140
              }
            ]
          }
        });
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const res = await ov.analyzeFloodImage({ imageBase64: createTestPngDataUrl() });
            assertUnifiedAnalysisSchema(res, { analysisSource: 'ollama-qwen3.5:4b', fallbackUsed: false });
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F5-04',
      feature: 'F5',
      description: 'analyzeFloodImage enriches empty Ollama boundingBoxes & secondaryHazards via calibration rules',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured', {
          customPayload: {
            anchor: 'pedestrian_knee',
            submersionRatio: 1.0,
            depthCm: 45,
            waterLineYPercent: 55,
            visualObservations: 'Water at knee level',
            secondaryHazards: [],
            boundingBoxes: []
          }
        });
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const res = await ov.analyzeFloodImage({ imageBase64: createTestPngDataUrl() });
            assertUnifiedAnalysisSchema(res, { analysisSource: 'ollama-qwen3.5:4b', fallbackUsed: false });
            assert.ok(res.overlayMarkers.boundingBoxes.length >= 1, 'Expected fallback reference bounding box');
            assert.ok(res.secondaryHazards.length >= 1, 'Expected rule-derived secondaryHazards');
            assert.ok(res.advisories.length >= 1, 'Expected generated advisories');
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F5-05',
      feature: 'F5',
      description: 'Empty content with thinking-only Ollama payload triggers deterministic fallback',
      fn: async () => {
        const mock = await createMockOllamaServer('empty-content');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const res = await ov.analyzeFloodImage({ imageBase64: createTestPngDataUrl() });
            assertUnifiedAnalysisSchema(res, {
              analysisSource: 'deterministic-heuristic',
              fallbackUsed: true
            });
          });
        } finally {
          await mock.stop();
        }
      }
    },

    // ================= F6 Boundaries (5) =================
    {
      id: 'T2-F6-01',
      feature: 'F6',
      description: 'Mock Ollama HTTP 404 on /api/chat falls back to HTTP 200 heuristic response',
      fn: async () => {
        const mock = await createMockOllamaServer('http-404');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, { analysisSource: 'deterministic-heuristic', fallbackUsed: true });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F6-02',
      feature: 'F6',
      description: 'Mock Ollama HTTP 503 HTML response falls back to HTTP 200 heuristic response',
      fn: async () => {
        const mock = await createMockOllamaServer('http-503-html');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, { analysisSource: 'deterministic-heuristic', fallbackUsed: true });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F6-03',
      feature: 'F6',
      description: 'Mock Ollama truncated malformed JSON falls back to HTTP 200 heuristic response',
      fn: async () => {
        const mock = await createMockOllamaServer('malformed-json');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, { analysisSource: 'deterministic-heuristic', fallbackUsed: true });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F6-04',
      feature: 'F6',
      description: 'Mock Ollama abrupt TCP socket hangup falls back to HTTP 200 heuristic response',
      fn: async () => {
        const mock = await createMockOllamaServer('socket-hangup');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, { analysisSource: 'deterministic-heuristic', fallbackUsed: true });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T2-F6-05',
      feature: 'F6',
      description: 'checkOllamaStatus on unreachable port & GET /api/health both report offline with heuristicFallbackReady=true',
      fn: async () => {
        const closedPort = await getFreePort();
        const deadUrl = `http://127.0.0.1:${closedPort}`;
        await withOllamaEnvModule(deadUrl, async (ov) => {
          const st = await ov.checkOllamaStatus();
          assert.strictEqual(st.online, false);
        });
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: deadUrl } });
        try {
          const health = await httpRequest(sub.baseUrl, '/api/health');
          assert.strictEqual(health.status, 200);
          assert.strictEqual(health.json.ollama.online, false);
          assert.strictEqual(health.json.heuristicFallbackReady, true);
        } finally {
          await sub.stop();
        }
      }
    },

    // ================= F7 Boundaries (5) =================
    {
      id: 'T2-F7-01',
      feature: 'F7',
      description: 'getSampleById returns null/undefined cleanly for empty, null, and unknown IDs',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        assert.ok(sd.getSampleById('') == null);
        assert.ok(sd.getSampleById(null) == null);
        assert.ok(sd.getSampleById('unknown-preset') == null);
      }
    },
    {
      id: 'T2-F7-02',
      feature: 'F7',
      description: 'getSampleById rejects path-traversal sample ID cleanly',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        assert.ok(sd.getSampleById('../package.json') == null);
      }
    },
    {
      id: 'T2-F7-03',
      feature: 'F7',
      description: 'loadSampleImageBase64 throws for unknown ID and decodes FF D8 FF for all 4 presets',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        assert.throws(() => sd.loadSampleImageBase64('unknown'));
        for (const id of VALID_SAMPLE_IDS) {
          const buf = Buffer.from(sd.loadSampleImageBase64(id), 'base64');
          assert.strictEqual(buf[0], 0xff);
          assert.strictEqual(buf[1], 0xd8);
          assert.strictEqual(buf[2], 0xff);
        }
      }
    },
    {
      id: 'T2-F7-04',
      feature: 'F7',
      description: 'All 4 presets keep defaultWaterLineYPercent in [5, 95] and defaultBoundingBoxes in [0, 100]',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        for (const s of sd.getAllSamples()) {
          assert.ok(s.defaultWaterLineYPercent >= 5 && s.defaultWaterLineYPercent <= 95, `${s.id} waterLine out of range`);
          for (const b of s.defaultBoundingBoxes) {
            for (const c of ['xPercent', 'yPercent', 'widthPercent', 'heightPercent']) {
              assert.ok(b[c] >= 0 && b[c] <= 100, `${s.id} box ${b.id}.${c}=${b[c]} out of [0,100]`);
            }
          }
        }
      }
    },
    {
      id: 'T2-F7-05',
      feature: 'F7',
      description: 'POST /api/analyze-image with nonexistent sampleId returns HTTP 400 JSON error',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', { sampleId: 'nonexistent-corridor' });
        assert.strictEqual(res.status, 400);
        assert.ok(res.json && typeof res.json === 'object');
      }
    },

    // ================= F8 Boundaries (5) =================
    {
      id: 'T2-F8-01',
      feature: 'F8',
      description: 'GET /api/nonexistent and GET /missing-page.html both return HTTP 404',
      fn: async () => {
        const r1 = await httpRequest(baseUrl, '/api/nonexistent');
        const r2 = await httpRequest(baseUrl, '/missing-page.html');
        assert.strictEqual(r1.status, 404);
        assert.strictEqual(r2.status, 404);
      }
    },
    {
      id: 'T2-F8-02',
      feature: 'F8',
      description: 'Path traversal requests (/../package.json and /%2e%2e/server.js) never return HTTP 200',
      fn: async () => {
        const r1 = await httpRequest(baseUrl, '/../package.json');
        const r2 = await httpRequest(baseUrl, '/%2e%2e/server.js');
        assert.ok([403, 404].includes(r1.status), `Expected 403/404 for /../package.json, got ${r1.status}`);
        assert.ok([403, 404].includes(r2.status), `Expected 403/404 for /%2e%2e/server.js, got ${r2.status}`);
      }
    },
    {
      id: 'T2-F8-03',
      feature: 'F8',
      description: 'Wrong HTTP methods (GET /api/analyze-image, POST /api/health) return non-200 and keep server healthy',
      fn: async () => {
        const r1 = await httpRequest(baseUrl, '/api/analyze-image', { method: 'GET' });
        const r2 = await httpRequest(baseUrl, '/api/health', { method: 'POST', body: {} });
        assert.notStrictEqual(r1.status, 200);
        assert.notStrictEqual(r2.status, 200);
        const ok = await httpRequest(baseUrl, '/api/health');
        assert.strictEqual(ok.status, 200);
      }
    },
    {
      id: 'T2-F8-04',
      feature: 'F8',
      description: 'Payloads exceeding 15 MB limit (15.5 MB) are rejected with 413 (or 4xx) and server remains healthy',
      fn: async () => {
        const bigStr = 'A'.repeat(Math.floor(15.5 * 1024 * 1024));
        const body = `{"image":"${bigStr}","forceHeuristic":true}`;
        const res = await postJson(baseUrl, '/api/analyze-image', body, 30000);
        assert.ok(res.status === 413 || (res.status >= 400 && res.status < 500), `Expected 413, got ${res.status}`);
        const health = await httpRequest(baseUrl, '/api/health');
        assert.strictEqual(health.status, 200);
      }
    },
    {
      id: 'T2-F8-05',
      feature: 'F8',
      description: 'Valid ~1 MB base64 image payload succeeds with HTTP 200 and Unified Schema',
      fn: async () => {
        const pad = Buffer.alloc(750 * 1024, 0x41).toString('base64');
        const res = await postJson(
          baseUrl,
          '/api/analyze-image',
          { image: `data:image/jpeg;base64,${pad}`, forceHeuristic: true },
          30000
        );
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, { sampleId: null, analysisSource: 'deterministic-heuristic' });
      }
    },

    // ================= F9 Boundaries (5) =================
    {
      id: 'T2-F9-01',
      feature: 'F9',
      description: 'POST /api/analyze-image with malformed JSON returns HTTP 400 JSON error',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', '{bad json');
        assert.strictEqual(res.status, 400);
        assert.ok(res.json && typeof res.json === 'object');
      }
    },
    {
      id: 'T2-F9-02',
      feature: 'F9',
      description: 'POST /api/analyze-image with empty object {} returns HTTP 400 JSON error',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {});
        assert.strictEqual(res.status, 400);
        assert.ok(res.json && typeof res.json === 'object');
      }
    },
    {
      id: 'T2-F9-03',
      feature: 'F9',
      description: 'POST /api/analyze-image with whitespace-only image returns HTTP 400 JSON error',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', { image: '   ' });
        assert.strictEqual(res.status, 400);
        assert.ok(res.json && typeof res.json === 'object');
      }
    },
    {
      id: 'T2-F9-04',
      feature: 'F9',
      description: 'POST /api/analyze-image with invalid sampleId and no image returns HTTP 400 JSON error',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', { sampleId: 'invalid-id' });
        assert.strictEqual(res.status, 400);
        assert.ok(res.json && typeof res.json === 'object');
      }
    },
    {
      id: 'T2-F9-05',
      feature: 'F9',
      description: 'POST /api/analyze-image safely clamps invalid anchorHint and extreme submersionRatio=99',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          image: createTestPngDataUrl(),
          anchorHint: 'bad_hint',
          submersionRatio: 99,
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, { sampleId: null, analysisSource: 'deterministic-heuristic' });
        assert.ok(res.json.detectedAnchor.submersionRatio <= 1.5);
      }
    },

    // ================= F10 Boundaries (5) =================
    {
      id: 'T2-F10-01',
      feature: 'F10',
      description: 'Frontend handles JPEG/PNG/WebP uploads via FileReader / data-URL',
      fn: async () => {
        const html = (await httpRequest(baseUrl, '/')).text;
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(html, /image\/jpeg/i);
        assert.match(html, /image\/png/i);
        assert.match(html, /image\/webp/i);
        assert.match(js, /FileReader|readAsDataURL/);
      }
    },
    {
      id: 'T2-F10-02',
      feature: 'F10',
      description: 'app.js includes explicit fetch error handling (!res.ok / try..catch) and alert UI',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(js, /try\s*\{[\s\S]*catch/);
        assert.match(js, /\.ok|status/);
      }
    },
    {
      id: 'T2-F10-03',
      feature: 'F10',
      description: 'index.html anchor override <select> has auto-detect default and populated options via app.js',
      fn: async () => {
        const html = (await httpRequest(baseUrl, '/')).text;
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(html, /<select[^>]+anchor[^>]*>[\s\S]*<option\s+value=""/i);
        assert.match(js, /referenceAnchors|anchorHint/);
      }
    },
    {
      id: 'T2-F10-04',
      feature: 'F10',
      description: 'style.css includes @media responsive breakpoints',
      fn: async () => {
        const css = (await httpRequest(baseUrl, '/style.css')).text;
        assert.match(css, /@media\s*\(/);
      }
    },
    {
      id: 'T2-F10-05',
      feature: 'F10',
      description: 'Every local <link href> and <script src> in index.html resolves with HTTP 200',
      fn: async () => {
        const html = (await httpRequest(baseUrl, '/')).text;
        const refs = [];
        for (const m of html.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)) refs.push(m[1]);
        for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) refs.push(m[1]);
        const localRefs = refs.filter((r) => !/^https?:\/\//i.test(r));
        assert.ok(localRefs.length >= 2, 'Expected local CSS & JS references in index.html');
        for (const ref of localRefs) {
          const assetRes = await httpRequest(baseUrl, ref);
          assert.strictEqual(assetRes.status, 200, `Asset ${ref} returned HTTP ${assetRes.status}`);
        }
      }
    },

    // ================= F11 Boundaries (5) =================
    {
      id: 'T2-F11-01',
      feature: 'F11',
      description: 'app.js guards against empty/missing overlayMarkers.boundingBoxes',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(js, /boundingBoxes/);
        assert.match(js, /Array\.isArray\(.*boundingBoxes|\|\|\s*\[\]/);
      }
    },
    {
      id: 'T2-F11-02',
      feature: 'F11',
      description: 'app.js converts 0..100 percentages to canvas pixel coordinates',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(js, /\/\s*100/);
        assert.match(js, /xPercent/);
        assert.match(js, /yPercent/);
        assert.match(js, /widthPercent/);
        assert.match(js, /heightPercent/);
      }
    },
    {
      id: 'T2-F11-03',
      feature: 'F11',
      description: 'app.js scales canvas dimensions using naturalWidth / naturalHeight aspect ratio',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(js, /naturalWidth/);
        assert.match(js, /naturalHeight/);
      }
    },
    {
      id: 'T2-F11-04',
      feature: 'F11',
      description: 'app.js differentiates reference, hazard, and vehicle layers with visibility toggles',
      fn: async () => {
        const html = (await httpRequest(baseUrl, '/')).text;
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        const hasLayerControl = (layer) => {
          const escaped = layer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return (
            new RegExp(`data-layer=["']${escaped}["']`, 'i').test(html) ||
            new RegExp(
              `(?:id|name|for|data-toggle|aria-controls)=["'][^"']*(?:layer|toggle|filter)[^"']*${escaped}[^"']*["']`,
              'i'
            ).test(html) ||
            new RegExp(
              `<(?:input|button|label)[^>]*(?:checkbox|switch|toggle|layer)[^>]*>[^<]{0,120}${escaped}`,
              'i'
            ).test(html) ||
            new RegExp(
              `<(?:input|button)[^>]*${escaped}[^>]*(?:checkbox|switch|toggle|layer)[^>]*>`,
              'i'
            ).test(html)
          );
        };
        assert.ok(hasLayerControl('reference'), 'Missing canvas layer toggle control for reference boxes');
        assert.ok(hasLayerControl('hazard'), 'Missing canvas layer toggle control for hazard boxes');
        assert.ok(hasLayerControl('vehicle'), 'Missing canvas layer toggle control for vehicle boxes');
        assert.match(js, /reference/);
        assert.match(js, /hazard/);
        assert.match(js, /vehicle/);
        assert.match(js, /(?:layer|visible|checked|toggle)/i);
      }
    },
    {
      id: 'T2-F11-05',
      feature: 'F11',
      description: 'app.js guards empty secondaryHazards & advisories arrays gracefully',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        assert.match(js, /secondaryHazards/);
        assert.match(js, /advisories/);
        assert.match(js, /\.length\s*(===|==|<=|<)\s*0|!\w+\.length|\|\|\s*\[\]/);
      }
    }
  ];

  return runCheckList('Tier 2 — Boundary & Corner Cases', checks, ctx);
}

module.exports = { run };
