'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT_DIR,
  httpRequest,
  postJson,
  createMockOllamaServer,
  startTestServer,
  createTestJpegDataUrl,
  findVehicleEntry,
  assertUnifiedAnalysisSchema,
  runCheckList
} = require('./helpers');

async function run(ctx) {
  const { baseUrl } = ctx;
  const checks = [
    {
      id: 'T4-S01',
      feature: 'Scenario-Koramangala',
      description: 'Koramangala (4th Block / IRR) Monsoon Pooling: shallow depth, SUV/bus passable, pothole/hydroplaning hazards, canvas markers',
      fn: async () => {
        const samplesRes = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(samplesRes.status, 200);
        const kor = samplesRes.json.samples.find((s) => s.id === 'koramangala');
        assert.ok(kor, 'koramangala preset missing');

        const imgRes = await httpRequest(baseUrl, kor.imageUrl);
        assert.strictEqual(imgRes.status, 200);
        assert.match(imgRes.headers.get('content-type') || '', /image\/jpe?g/i);

        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'koramangala',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: 'koramangala',
          analysisSource: 'deterministic-heuristic',
          fallbackUsed: true,
          minDepthCm: 4,
          maxDepthCm: 15
        });
        assert.ok(['Minimal', 'Moderate'].includes(res.json.severity.level));
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'PASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'buses/trucks').status, 'PASSABLE');
        assert.ok(res.json.secondaryHazards.some((h) => /pothole|hydroplan|traction/i.test(h)));
        assert.ok(res.json.overlayMarkers.boundingBoxes.length >= 1);
      }
    },
    {
      id: 'T4-S02',
      feature: 'Scenario-SilkBoard',
      description: 'Silk Board Junction (ORR) Arterial Waterlogging: Moderate depth, 2W impassable, sedans restricted, manhole & stalled hazards',
      fn: async () => {
        const samplesRes = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(samplesRes.status, 200);
        const silk = samplesRes.json.samples.find((s) => s.id === 'silk-board');
        assert.ok(silk, 'silk-board preset missing');

        const imgRes = await httpRequest(baseUrl, silk.imageUrl);
        assert.strictEqual(imgRes.status, 200);

        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'silk-board',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: 'silk-board',
          severityLevel: 'Moderate',
          minDepthCm: 15,
          maxDepthCm: 29
        });
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'two-wheelers').status, 'IMPASSABLE');
        const sedan = findVehicleEntry(res.json.vehicleClearance, 'sedans');
        assert.ok(['CAUTION', 'IMPASSABLE'].includes(sedan.status));
        assert.strictEqual(sedan.passable, false);
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'PASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'buses/trucks').status, 'PASSABLE');
        assert.ok(res.json.secondaryHazards.some((h) => /manhole|drain|rajakaluve/i.test(h)));
        assert.ok(res.json.secondaryHazards.some((h) => /stall|bottleneck|hydrolock/i.test(h)));
      }
    },
    {
      id: 'T4-S03',
      feature: 'Scenario-HebbalUnderpass',
      description: 'Hebbal Flyover Underpass Bowl Flooding: Severe depth, 2W/sedans impassable, SUVs caution, BMTC low-floor & BESCOM warnings',
      fn: async () => {
        const samplesRes = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(samplesRes.status, 200);
        const hebbal = samplesRes.json.samples.find((s) => s.id === 'hebbal-underpass');
        assert.ok(hebbal, 'hebbal-underpass preset missing');

        const imgRes = await httpRequest(baseUrl, hebbal.imageUrl);
        assert.strictEqual(imgRes.status, 200);

        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'hebbal-underpass',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: 'hebbal-underpass',
          severityLevel: 'Severe',
          minDepthCm: 30,
          maxDepthCm: 59
        });
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'two-wheelers').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'sedans').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'CAUTION');
        assert.match(findVehicleEntry(res.json.vehicleClearance, 'buses/trucks').advisory, /bmtc|low-floor/i);
        assert.ok(res.json.secondaryHazards.some((h) => /bescom|electrical/i.test(h)));
        assert.ok(res.json.secondaryHazards.some((h) => /manhole|drain|rajakaluve/i.test(h)));
        assert.ok(res.json.advisories.some((a) => /HIGH|CRITICAL/i.test(a.priority)));
      }
    },
    {
      id: 'T4-S04',
      feature: 'Scenario-Bellandur',
      description: 'Bellandur Lake / Ecospace ORR Deep Inundation: Critical depth, SUVs impassable, sewage biohazard & full 4-corridor depth ordering',
      fn: async () => {
        const samplesRes = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(samplesRes.status, 200);
        const bellandur = samplesRes.json.samples.find((s) => s.id === 'bellandur');
        assert.ok(bellandur, 'bellandur preset missing');

        const imgRes = await httpRequest(baseUrl, bellandur.imageUrl);
        assert.strictEqual(imgRes.status, 200);

        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'bellandur',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: 'bellandur',
          severityLevel: 'Critical',
          minDepthCm: 60
        });
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'two-wheelers').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'sedans').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(res.json.vehicleClearance, 'SUVs').status, 'IMPASSABLE');
        assert.ok(res.json.secondaryHazards.some((h) => /sewage|leptospirosis|biohazard|ugd/i.test(h)));
        assert.ok(res.json.secondaryHazards.some((h) => /bescom|electrical/i.test(h)));
        assert.ok(res.json.secondaryHazards.some((h) => /manhole|drain|rajakaluve/i.test(h)));

        // Verify monotonic depth across all 4 corridors
        const orderedIds = ['koramangala', 'silk-board', 'hebbal-underpass', 'bellandur'];
        const depths = [];
        for (const id of orderedIds) {
          const r = await postJson(baseUrl, '/api/analyze-image', { sampleId: id, forceHeuristic: true });
          assert.strictEqual(r.status, 200);
          depths.push(r.json.depthCm);
        }
        for (let i = 1; i < depths.length; i += 1) {
          assert.ok(
            depths[i] > depths[i - 1],
            `Expected ${orderedIds[i - 1]} (${depths[i - 1]} cm) < ${orderedIds[i]} (${depths[i]} cm)`
          );
        }
      }
    },
    {
      id: 'T4-S05',
      feature: 'Scenario-CitizenUpload',
      description: 'Citizen photo upload + anchor calibration override shifts depth, severity, passability, and waterLineLabel',
      fn: async () => {
        const sampleJpgPath = path.join(ROOT_DIR, 'public', 'samples', 'silk-board.jpg');
        const jpegDataUrl = fs.existsSync(sampleJpgPath)
          ? `data:image/jpeg;base64,${fs.readFileSync(sampleJpgPath).toString('base64')}`
          : createTestJpegDataUrl();

        const first = await postJson(baseUrl, '/api/analyze-image', {
          image: jpegDataUrl,
          anchorHint: 'car_wheel_half',
          submersionRatio: 1.0,
          forceHeuristic: true
        });
        assert.strictEqual(first.status, 200);
        assertUnifiedAnalysisSchema(first.json, {
          sampleId: null,
          severityLevel: 'Severe',
          minDepthCm: 28,
          maxDepthCm: 35
        });

        const second = await postJson(baseUrl, '/api/analyze-image', {
          image: jpegDataUrl,
          anchorHint: 'car_hood',
          submersionRatio: 0.9,
          forceHeuristic: true
        });
        assert.strictEqual(second.status, 200);
        assertUnifiedAnalysisSchema(second.json, {
          sampleId: null,
          severityLevel: 'Critical',
          minDepthCm: 60
        });

        assert.ok(['car_hood', 'car_hood_grille'].includes(second.json.detectedAnchor.key));
        assert.ok(second.json.depthCm > first.json.depthCm);
        assert.strictEqual(findVehicleEntry(second.json.vehicleClearance, 'SUVs').status, 'IMPASSABLE');
        assert.ok(second.json.overlayMarkers.waterLineLabel.includes(String(second.json.depthCm)));
      }
    },
    {
      id: 'T4-S06',
      feature: 'Scenario-OutageRecovery',
      description: 'Emergency Command Center resilience across mock Ollama online -> outage fallback -> live recovery',
      fn: async () => {
        let mock = await createMockOllamaServer('ok-structured');
        const mockPort = mock.port;
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        let recoveredMock = null;
        try {
          // Verify static Command Center assets load cleanly
          const htmlRes = await httpRequest(sub.baseUrl, '/');
          const cssRes = await httpRequest(sub.baseUrl, '/style.css');
          const jsRes = await httpRequest(sub.baseUrl, '/app.js');
          assert.strictEqual(htmlRes.status, 200);
          assert.strictEqual(cssRes.status, 200);
          assert.strictEqual(jsRes.status, 200);

          // Phase 1: Mock Ollama online
          const h1 = await httpRequest(sub.baseUrl, '/api/health');
          assert.strictEqual(h1.status, 200);
          assert.strictEqual(h1.json.ollama.online, true);

          const a1 = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestJpegDataUrl() });
          assert.strictEqual(a1.status, 200);
          assertUnifiedAnalysisSchema(a1.json, {
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false
          });

          // Phase 2: Outage
          await mock.stop();
          mock = null;

          const h2 = await httpRequest(sub.baseUrl, '/api/health');
          assert.strictEqual(h2.status, 200);
          assert.strictEqual(h2.json.ollama.online, false);
          assert.strictEqual(h2.json.heuristicFallbackReady, true);

          const a2 = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestJpegDataUrl() });
          assert.strictEqual(a2.status, 200);
          assertUnifiedAnalysisSchema(a2.json, {
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true
          });

          // Phase 3: Recovery on same port (retry on EADDRINUSE for Windows TIME_WAIT)
          for (let attempt = 0; attempt <= 5; attempt += 1) {
            try {
              recoveredMock = await createMockOllamaServer('ok-structured', { port: mockPort });
              break;
            } catch (err) {
              if (err && err.code === 'EADDRINUSE' && attempt < 5) {
                await new Promise((r) => setTimeout(r, 100));
                continue;
              }
              throw err;
            }
          }

          const h3 = await httpRequest(sub.baseUrl, '/api/health');
          assert.strictEqual(h3.status, 200);
          assert.strictEqual(h3.json.ollama.online, true);

          const a3 = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestJpegDataUrl() });
          assert.strictEqual(a3.status, 200);
          assertUnifiedAnalysisSchema(a3.json, {
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false
          });
        } finally {
          await sub.stop();
          if (mock) await mock.stop().catch(() => {});
          if (recoveredMock) await recoveredMock.stop().catch(() => {});
        }
      }
    }
  ];

  return runCheckList('Tier 4 — Real-World Bengaluru Scenarios', checks, ctx);
}

module.exports = { run };
