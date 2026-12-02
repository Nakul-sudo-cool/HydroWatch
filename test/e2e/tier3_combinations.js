'use strict';

const assert = require('node:assert/strict');
const {
  VALID_SAMPLE_IDS,
  getFreePort,
  httpRequest,
  postJson,
  createMockOllamaServer,
  probeLiveOllama,
  startTestServer,
  createTestPngDataUrl,
  createTestJpegDataUrl,
  findVehicleEntry,
  assertUnifiedAnalysisSchema,
  runCheckList
} = require('./helpers');

async function run(ctx) {
  const { baseUrl } = ctx;
  const checks = [
    {
      id: 'T3-C01',
      feature: 'F6xF7xF1xF2',
      description: 'forceHeuristic:true across all 4 presets bypasses mock Ollama and preserves monotonic progression',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          mock.resetRequests();
          const depths = [];
          for (const sampleId of VALID_SAMPLE_IDS) {
            const res = await postJson(sub.baseUrl, '/api/analyze-image', { sampleId, forceHeuristic: true });
            assert.strictEqual(res.status, 200);
            assertUnifiedAnalysisSchema(res.json, {
              sampleId,
              analysisSource: 'deterministic-heuristic',
              fallbackUsed: true
            });
            depths.push(res.json.depthCm);
          }
          assert.strictEqual(
            mock.requests.filter((r) => r.url.startsWith('/api/chat')).length,
            0,
            'Expected 0 /api/chat calls when forceHeuristic:true'
          );
          for (let i = 1; i < depths.length; i += 1) {
            assert.ok(depths[i] > depths[i - 1], `Expected monotonic depth across presets: ${depths.join(' < ')}`);
          }
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T3-C02',
      feature: 'F6xF9xF5xF1',
      description: 'Unreachable OLLAMA_URL with uploaded PNG data-URL falls back to HTTP 200 Unified Schema',
      fn: async () => {
        const deadPort = await getFreePort();
        const sub = await startTestServer({
          mode: 'subprocess',
          env: { OLLAMA_URL: `http://127.0.0.1:${deadPort}` }
        });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, {
            sampleId: null,
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true
          });
        } finally {
          await sub.stop();
        }
      }
    },
    {
      id: 'T3-C03',
      feature: 'F6xF5xF1xF3',
      description: 'HTTP 500 Ollama failure with uploaded JPEG and anchorHint=car_tire_full triggers calibrated fallback',
      fn: async () => {
        const mock = await createMockOllamaServer('http-500');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', {
            image: createTestJpegDataUrl(),
            anchorHint: 'car_tire_full',
            submersionRatio: 1.0
          });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, {
            sampleId: null,
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true,
            severityLevel: 'Critical',
            minDepthCm: 60,
            maxDepthCm: 66
          });
          assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'two-wheelers').status, 'IMPASSABLE');
          assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'sedans').status, 'IMPASSABLE');
          assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'IMPASSABLE');
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T3-C04',
      feature: 'F7xF9xF3xF4xF11',
      description: 'hebbal-underpass end-to-end sample fetch + Severe passability + BMTC/BESCOM/manhole + overlayMarkers',
      fn: async () => {
        const samplesRes = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(samplesRes.status, 200);
        const hebbal = samplesRes.json.samples.find((s) => s.id === 'hebbal-underpass');
        assert.ok(hebbal);

        const imgRes = await httpRequest(baseUrl, hebbal.imageUrl);
        assert.strictEqual(imgRes.status, 200);
        assert.strictEqual(imgRes.buffer[0], 0xff);
        assert.strictEqual(imgRes.buffer[1], 0xd8);

        const analyzeRes = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'hebbal-underpass',
          forceHeuristic: true
        });
        assert.strictEqual(analyzeRes.status, 200);
        assertUnifiedAnalysisSchema(analyzeRes.json, {
          sampleId: 'hebbal-underpass',
          severityLevel: 'Severe'
        });

        const bus = findVehicleEntry(analyzeRes.json.vehicleClearance, 'buses/trucks');
        assert.match(bus.advisory, /bmtc|low-floor/i);
        assert.ok(analyzeRes.json.secondaryHazards.some((h) => /bescom|electrical/i.test(h)));
        assert.ok(analyzeRes.json.secondaryHazards.some((h) => /manhole|drain|rajakaluve/i.test(h)));
      }
    },
    {
      id: 'T3-C05',
      feature: 'F5xF7xF1xF2xF3xF9',
      description: 'Live Ollama qwen3.5:4b structured vision analysis on silk-board (or verified offline fallback)',
      fn: async () => {
        const probe = ctx.ollamaProbe || (await probeLiveOllama('http://127.0.0.1:11434'));
        if (probe.isSandboxBlocked) {
          throw new Error(probe.reason);
        }

        const sub = await startTestServer({
          mode: 'subprocess',
          env: { OLLAMA_URL: 'http://127.0.0.1:11434' }
        });
        try {
          const res = await postJson(
            sub.baseUrl,
            '/api/analyze-image',
            { sampleId: 'silk-board', forceHeuristic: false },
            120000
          );
          assert.strictEqual(res.status, 200);

          if (probe.reachable && probe.hasQwen35Vision) {
            assertUnifiedAnalysisSchema(res.json, {
              sampleId: 'silk-board',
              analysisSource: 'ollama-qwen3.5:4b',
              fallbackUsed: false
            });
            assert.ok(res.json.visualObservations.trim().length > 0);
          } else {
            assertUnifiedAnalysisSchema(res.json, {
              sampleId: 'silk-board',
              analysisSource: 'deterministic-heuristic',
              fallbackUsed: true
            });
            return {
              skipped: true,
              reason: `Live Ollama qwen3.5:4b unavailable (${probe.reason}); automatic fallback verified`
            };
          }
        } finally {
          await sub.stop();
        }
      }
    },
    {
      id: 'T3-C06',
      feature: 'F1xF2xF3xF9',
      description: 'anchorHint + submersionRatio override escalates same uploaded image from Minimal to Critical',
      fn: async () => {
        const png = createTestPngDataUrl();
        const shallow = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'pedestrian_ankle',
          submersionRatio: 0.8,
          forceHeuristic: true
        });
        const deep = await postJson(baseUrl, '/api/analyze-image', {
          image: png,
          anchorHint: 'car_hood',
          submersionRatio: 1.0,
          forceHeuristic: true
        });
        assert.strictEqual(shallow.status, 200);
        assert.strictEqual(deep.status, 200);
        assertUnifiedAnalysisSchema(shallow.json, { severityLevel: 'Minimal' });
        assertUnifiedAnalysisSchema(deep.json, { severityLevel: 'Critical' });
        assert.strictEqual(findVehicleEntry(shallow.json.vehicleClearance, 'two-wheelers').status, 'PASSABLE');
        assert.strictEqual(findVehicleEntry(deep.json.vehicleClearance, 'two-wheelers').status, 'IMPASSABLE');
      }
    },
    {
      id: 'T3-C07',
      feature: 'F5xF1xF2xF3xF4',
      description: 'Mock Ollama structured JSON enriches visual hazards & boxes with Severe calibration rules',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured', {
          customPayload: {
            anchor: 'car_bumper',
            submersionRatio: 1.0,
            depthCm: 50,
            waterLineYPercent: 58,
            visualObservations: 'Submerged sedan bumper with snapped overhead wire visible.',
            secondaryHazards: ['Snapped overhead cable near pole'],
            boundingBoxes: [
              {
                id: 'ref-bumper',
                type: 'reference',
                label: 'Sedan Bumper',
                xPercent: 20,
                yPercent: 45,
                widthPercent: 30,
                heightPercent: 22
              }
            ]
          }
        });
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestJpegDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, {
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false,
            severityLevel: 'Severe'
          });
          assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'sedans').status, 'IMPASSABLE');
          assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'CAUTION');
          assert.ok(res.json.secondaryHazards.some((h) => /snapped overhead cable/i.test(h)));
          assert.ok(res.json.secondaryHazards.some((h) => /bescom|electrical/i.test(h)));
          assert.ok(res.json.secondaryHazards.some((h) => /manhole|drain/i.test(h)));
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T3-C08',
      feature: 'F5xF9',
      description: 'webp and svg+xml data URLs are stripped cleanly before reaching mock Ollama images array',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const raw = Buffer.from('synthetic-image-payload').toString('base64');
          for (const mime of ['image/webp', 'image/svg+xml']) {
            mock.resetRequests();
            const res = await postJson(sub.baseUrl, '/api/analyze-image', {
              image: `data:${mime};base64,${raw}`
            });
            assert.strictEqual(res.status, 200);
            assertUnifiedAnalysisSchema(res.json, { analysisSource: 'ollama-qwen3.5:4b', fallbackUsed: false });
            const chatReq = mock.requests.find((r) => r.url.startsWith('/api/chat'));
            assert.ok(chatReq);
            assert.strictEqual(chatReq.body.messages.find((m) => m.role === 'user').images[0], raw);
          }
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T3-C09',
      feature: 'F8xF9xF5xF6',
      description: 'Health/models introspection reflects live-to-offline Ollama transition while /api/analyze-image stays 200',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const h1 = await httpRequest(sub.baseUrl, '/api/health');
          const m1 = await httpRequest(sub.baseUrl, '/api/models');
          assert.strictEqual(h1.status, 200);
          assert.strictEqual(h1.json.ollama.online, true);
          assert.strictEqual(m1.json.ollamaOnline, true);

          await mock.stop();

          const h2 = await httpRequest(sub.baseUrl, '/api/health');
          const m2 = await httpRequest(sub.baseUrl, '/api/models');
          assert.strictEqual(h2.status, 200);
          assert.strictEqual(h2.json.ollama.online, false);
          assert.strictEqual(h2.json.heuristicFallbackReady, true);
          assert.strictEqual(m2.json.ollamaOnline, false);

          const analyze = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestPngDataUrl() });
          assert.strictEqual(analyze.status, 200);
          assertUnifiedAnalysisSchema(analyze.json, {
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true
          });
        } finally {
          await sub.stop();
          await mock.stop().catch(() => {});
        }
      }
    },
    {
      id: 'T3-C10',
      feature: 'F7xF4xF3',
      description: 'bellandur vs hebbal-underpass exhibit distinct corridor hazard & clearance profiles',
      fn: async () => {
        const bell = await postJson(baseUrl, '/api/analyze-image', { sampleId: 'bellandur', forceHeuristic: true });
        const hebb = await postJson(baseUrl, '/api/analyze-image', { sampleId: 'hebbal-underpass', forceHeuristic: true });
        assert.strictEqual(bell.status, 200);
        assert.strictEqual(hebb.status, 200);
        assertUnifiedAnalysisSchema(bell.json, { sampleId: 'bellandur', severityLevel: 'Critical' });
        assertUnifiedAnalysisSchema(hebb.json, { sampleId: 'hebbal-underpass', severityLevel: 'Severe' });

        assert.ok(bell.json.secondaryHazards.some((h) => /sewage|leptospirosis|biohazard|ugd/i.test(h)));
        assert.strictEqual(findVehicleEntry(bell.json.vehicleClearance, 'SUVs').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(hebb.json.vehicleClearance, 'SUVs').status, 'CAUTION');
        assert.match(findVehicleEntry(hebb.json.vehicleClearance, 'buses/trucks').advisory, /bmtc|low-floor/i);
      }
    },
    {
      id: 'T3-C11',
      feature: 'F10xF11xF9',
      description: 'Static frontend app.js references exact REST routes and Unified Schema response fields',
      fn: async () => {
        const js = (await httpRequest(baseUrl, '/app.js')).text;
        for (const token of [
          '/api/health',
          '/api/samples',
          '/api/analyze-image',
          'depthCm',
          'depthInches',
          'severity',
          'vehicleClearance',
          'overlayMarkers',
          'waterLineYPercent',
          'boundingBoxes'
        ]) {
          assert.ok(js.includes(token), `app.js missing contract binding "${token}"`);
        }
      }
    },
    {
      id: 'T3-C12',
      feature: 'F7xF1xF6xF9',
      description: 'sampleId paired with explicit anchorHint/submersionRatio overrides depth while preserving sampleId',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'koramangala',
          anchorHint: 'pedestrian_waist',
          submersionRatio: 1.0,
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: 'koramangala',
          analysisSource: 'deterministic-heuristic',
          severityLevel: 'Critical',
          minDepthCm: 85,
          maxDepthCm: 105
        });
        assert.strictEqual(res.json.detectedAnchor.key, 'pedestrian_waist');
      }
    }
  ];

  return runCheckList('Tier 3 — Cross-Feature Combinations', checks, ctx);
}

module.exports = { run };
