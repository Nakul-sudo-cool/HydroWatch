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
  createTestJpegDataUrl,
  findVehicleEntry,
  assertUnifiedAnalysisSchema,
  runCheckList
} = require('./helpers');

function resolveAnchorInMap(anchors, candidates) {
  for (const key of candidates) {
    if (anchors && Object.prototype.hasOwnProperty.call(anchors, key)) {
      return { key, entry: anchors[key] };
    }
  }
  return null;
}

function getBaselineHeight(anchorEntry) {
  return anchorEntry.typicalHeightCm ?? anchorEntry.typicalBaselineCm ?? anchorEntry.baselineCm;
}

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
    // ================= F1: Grounded Reference-Object Calibration (6) =================
    {
      id: 'T1-F1-01',
      feature: 'F1',
      description: 'REFERENCE_ANCHORS & /api/models expose curb, pedestrian, sedan, and SUV anchors',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        assert.ok(dc.REFERENCE_ANCHORS && typeof dc.REFERENCE_ANCHORS === 'object', 'REFERENCE_ANCHORS missing');

        const modelsRes = await httpRequest(baseUrl, '/api/models');
        assert.strictEqual(modelsRes.status, 200);
        assert.ok(modelsRes.json && modelsRes.json.referenceAnchors, '/api/models missing referenceAnchors');

        const requiredGroups = [
          ['curb', 'curb_sidewalk'],
          ['pedestrian_ankle'],
          ['pedestrian_shin', 'pedestrian_knee'],
          ['pedestrian_waist'],
          ['car_wheel_rim', 'sedan_rim_bottom'],
          ['car_wheel_half', 'sedan_axle_hub'],
          ['car_door_sill', 'sedan_door_sill'],
          ['car_bumper', 'sedan_bumper'],
          ['car_tire_full', 'sedan_tire_top'],
          ['car_hood', 'sedan_hood', 'car_hood_grille'],
          ['suv_axle_hub'],
          ['suv_bumper'],
          ['suv_hood']
        ];

        for (const group of requiredGroups) {
          const found = resolveAnchorInMap(dc.REFERENCE_ANCHORS, group);
          assert.ok(found, `REFERENCE_ANCHORS missing anchor group [${group.join(' | ')}]`);
          const h = getBaselineHeight(found.entry);
          assert.ok(typeof h === 'number' && Number.isFinite(h) && h > 0, `Invalid height for ${found.key}: ${h}`);
        }
      }
    },
    {
      id: 'T1-F1-02',
      feature: 'F1',
      description: 'calibrateDepth increases strictly monotonically across ordered anchors',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const ordered = [
          'pedestrian_ankle',
          'curb',
          'pedestrian_shin',
          'car_wheel_half',
          'pedestrian_knee',
          'car_tire_full',
          'car_hood',
          'pedestrian_waist',
          'suv_hood'
        ];
        const depths = ordered.map((a) => dc.calibrateDepth(a, 1.0).depthCm);
        for (let i = 1; i < depths.length; i += 1) {
          assert.ok(
            depths[i] > depths[i - 1],
            `Expected strictly increasing depth for ${ordered[i - 1]} (${depths[i - 1]}) < ${ordered[i]} (${depths[i]})`
          );
        }
      }
    },
    {
      id: 'T1-F1-03',
      feature: 'F1',
      description: 'calibrateDepth converts depthCm to depthInches accurately across anchors',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        for (const key of ['curb', 'car_wheel_half', 'pedestrian_knee', 'suv_hood']) {
          const res = dc.calibrateDepth(key, 1.0);
          const expectedIn = Number((res.depthCm / 2.54).toFixed(1));
          assert.strictEqual(res.depthInches, expectedIn, `Anchor ${key}: expected ${expectedIn} in, got ${res.depthInches}`);
        }
      }
    },
    {
      id: 'T1-F1-04',
      feature: 'F1',
      description: 'calibrateDepth returns full contract object shape',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const res = dc.calibrateDepth('car_wheel_half', 1.0);
        for (const k of [
          'depthCm',
          'depthInches',
          'severity',
          'detectedAnchor',
          'vehicleClearance',
          'secondaryHazards',
          'advisories',
          'overlayMarkers'
        ]) {
          assert.ok(res[k] !== undefined, `calibrateDepth missing field "${k}"`);
        }
      }
    },
    {
      id: 'T1-F1-05',
      feature: 'F1',
      description: 'calibrateDepth is deterministic across repeated calls',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const a = dc.calibrateDepth('car_wheel_half', 0.8);
        const b = dc.calibrateDepth('car_wheel_half', 0.8);
        assert.strictEqual(a.depthCm, b.depthCm);
        assert.strictEqual(a.depthInches, b.depthInches);
        assert.strictEqual(a.severity.level, b.severity.level);
        assert.deepStrictEqual(
          a.vehicleClearance.map((v) => ({ id: v.id || v.category, status: v.status, passable: v.passable })),
          b.vehicleClearance.map((v) => ({ id: v.id || v.category, status: v.status, passable: v.passable }))
        );
      }
    },
    {
      id: 'T1-F1-06',
      feature: 'F1',
      description: 'POST /api/analyze-image honors anchorHint pedestrian_knee with forceHeuristic',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          image: createTestPngDataUrl(),
          anchorHint: 'pedestrian_knee',
          submersionRatio: 1.0,
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, {
          sampleId: null,
          analysisSource: 'deterministic-heuristic',
          fallbackUsed: true,
          minDepthCm: 40,
          maxDepthCm: 50
        });
        assert.strictEqual(res.json.detectedAnchor.key, 'pedestrian_knee');
      }
    },

    // ================= F2: 4-Tier Flood Severity Classification (5) =================
    {
      id: 'T1-F2-01',
      feature: 'F2',
      description: 'calculateSeverity(5) returns Minimal tier 1 with metadata',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const sev = dc.calculateSeverity(5);
        assert.strictEqual(sev.level, 'Minimal');
        assert.strictEqual(sev.tier, 1);
        for (const f of ['color', 'bgBadge', 'description', 'statusText']) {
          assert.ok(typeof sev[f] === 'string' && sev[f].length > 0, `severity.${f} missing`);
        }
      }
    },
    {
      id: 'T1-F2-02',
      feature: 'F2',
      description: 'calculateSeverity(20) returns Moderate tier 2',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const sev = dc.calculateSeverity(20);
        assert.strictEqual(sev.level, 'Moderate');
        assert.strictEqual(sev.tier, 2);
        for (const f of ['color', 'bgBadge', 'description', 'statusText']) {
          assert.ok(typeof sev[f] === 'string' && sev[f].length > 0);
        }
      }
    },
    {
      id: 'T1-F2-03',
      feature: 'F2',
      description: 'calculateSeverity(45) returns Severe tier 3',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const sev = dc.calculateSeverity(45);
        assert.strictEqual(sev.level, 'Severe');
        assert.strictEqual(sev.tier, 3);
        for (const f of ['color', 'bgBadge', 'description', 'statusText']) {
          assert.ok(typeof sev[f] === 'string' && sev[f].length > 0);
        }
      }
    },
    {
      id: 'T1-F2-04',
      feature: 'F2',
      description: 'calculateSeverity(75) returns Critical tier 4',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const sev = dc.calculateSeverity(75);
        assert.strictEqual(sev.level, 'Critical');
        assert.strictEqual(sev.tier, 4);
        for (const f of ['color', 'bgBadge', 'description', 'statusText']) {
          assert.ok(typeof sev[f] === 'string' && sev[f].length > 0);
        }
      }
    },
    {
      id: 'T1-F2-05',
      feature: 'F2',
      description: 'POST /api/analyze-image severity.tier matches depthCm across all 4 sample presets',
      fn: async () => {
        for (const sampleId of VALID_SAMPLE_IDS) {
          const res = await postJson(baseUrl, '/api/analyze-image', { sampleId, forceHeuristic: true });
          assert.strictEqual(res.status, 200, `Failed for ${sampleId}`);
          assertUnifiedAnalysisSchema(res.json, { sampleId, analysisSource: 'deterministic-heuristic' });
        }
      }
    },

    // ================= F3: Vehicle Passability Engine (6) =================
    {
      id: 'T1-F3-01',
      feature: 'F3',
      description: 'evaluateVehicleClearance(24) returns 4 canonical vehicle categories with contract fields',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rows = dc.evaluateVehicleClearance(24);
        assert.strictEqual(rows.length, 4);
        for (const cat of CANONICAL_VEHICLE_CATEGORIES) {
          const r = findVehicleEntry(rows, cat);
          assert.strictEqual(r.id, cat);
          assert.strictEqual(r.category, cat);
          assert.strictEqual(typeof r.intakeLimitCm, 'number');
          assert.strictEqual(typeof r.cautionLimitCm, 'number');
          assert.strictEqual(typeof r.passable, 'boolean');
          assert.ok(typeof r.statusColor === 'string' && r.statusColor.length > 0);
          assert.ok(typeof r.advisory === 'string' && r.advisory.length > 0);
        }
      }
    },
    {
      id: 'T1-F3-02',
      feature: 'F3',
      description: 'evaluateVehicleClearance(8) marks all 4 categories PASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rows = dc.evaluateVehicleClearance(8);
        for (const cat of CANONICAL_VEHICLE_CATEGORIES) {
          const r = findVehicleEntry(rows, cat);
          assert.strictEqual(r.status, 'PASSABLE');
          assert.strictEqual(r.passable, true);
        }
      }
    },
    {
      id: 'T1-F3-03',
      feature: 'F3',
      description: 'evaluateVehicleClearance(24) blocks two-wheelers, cautions sedans, passes SUVs/buses',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rows = dc.evaluateVehicleClearance(24);
        assert.strictEqual(findVehicleEntry(rows, 'two-wheelers').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(rows, 'two-wheelers').passable, false);
        assert.strictEqual(findVehicleEntry(rows, 'sedans').status, 'CAUTION');
        assert.strictEqual(findVehicleEntry(rows, 'sedans').passable, false);
        assert.strictEqual(findVehicleEntry(rows, 'SUVs').status, 'PASSABLE');
        assert.strictEqual(findVehicleEntry(rows, 'SUVs').passable, true);
        assert.strictEqual(findVehicleEntry(rows, 'buses/trucks').status, 'PASSABLE');
        assert.strictEqual(findVehicleEntry(rows, 'buses/trucks').passable, true);
      }
    },
    {
      id: 'T1-F3-04',
      feature: 'F3',
      description: 'evaluateVehicleClearance(45) cautions SUVs and notes BMTC low-floor bus restriction',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rows = dc.evaluateVehicleClearance(45);
        assert.strictEqual(findVehicleEntry(rows, 'two-wheelers').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(rows, 'sedans').status, 'IMPASSABLE');
        assert.strictEqual(findVehicleEntry(rows, 'SUVs').status, 'CAUTION');
        const bus = findVehicleEntry(rows, 'buses/trucks');
        assert.strictEqual(bus.status, 'PASSABLE');
        assert.match(bus.advisory, /bmtc|low-floor/i);
      }
    },
    {
      id: 'T1-F3-05',
      feature: 'F3',
      description: 'evaluateVehicleClearance(85) marks all 4 categories IMPASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const rows = dc.evaluateVehicleClearance(85);
        for (const cat of CANONICAL_VEHICLE_CATEGORIES) {
          const r = findVehicleEntry(rows, cat);
          assert.strictEqual(r.status, 'IMPASSABLE');
          assert.strictEqual(r.passable, false);
        }
      }
    },
    {
      id: 'T1-F3-06',
      feature: 'F3',
      description: 'Vehicle wading thresholds are monotonic across categories and passable matches PASSABLE',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        for (const d of [5, 18, 25, 45, 55, 70, 90]) {
          const rows = dc.evaluateVehicleClearance(d);
          const limits = CANONICAL_VEHICLE_CATEGORIES.map((c) => findVehicleEntry(rows, c));
          assert.ok(
            limits[0].intakeLimitCm < limits[1].intakeLimitCm &&
              limits[1].intakeLimitCm < limits[2].intakeLimitCm &&
              limits[2].intakeLimitCm < limits[3].intakeLimitCm,
            'intakeLimitCm must increase across vehicle categories'
          );
          assert.ok(
            limits[0].cautionLimitCm < limits[1].cautionLimitCm &&
              limits[1].cautionLimitCm < limits[2].cautionLimitCm &&
              limits[2].cautionLimitCm < limits[3].cautionLimitCm,
            'cautionLimitCm must increase across vehicle categories'
          );
          for (const row of limits) {
            assert.strictEqual(row.passable, row.status === 'PASSABLE');
          }
        }
      }
    },

    // ================= F4: Secondary Hazards & Advisories (5) =================
    {
      id: 'T1-F4-01',
      feature: 'F4',
      description: 'deriveSecondaryHazards(8) includes pothole/hydroplaning/traction warning',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const hazards = dc.deriveSecondaryHazards(8);
        assert.ok(Array.isArray(hazards) && hazards.length > 0);
        assert.ok(hazards.some((h) => /pothole|hydroplan|traction/i.test(h)));
      }
    },
    {
      id: 'T1-F4-02',
      feature: 'F4',
      description: 'deriveSecondaryHazards(22) includes manhole/drain and stalled-vehicle hazards',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const hazards = dc.deriveSecondaryHazards(22);
        assert.ok(hazards.some((h) => /manhole|drain|rajakaluve/i.test(h)));
        assert.ok(hazards.some((h) => /stall|bottleneck|hydrolock/i.test(h)));
      }
    },
    {
      id: 'T1-F4-03',
      feature: 'F4',
      description: 'deriveSecondaryHazards(35) includes BESCOM electrical hazard',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const hazards = dc.deriveSecondaryHazards(35);
        assert.ok(hazards.some((h) => /bescom|electrical|wire|transformer|electrocution/i.test(h)));
      }
    },
    {
      id: 'T1-F4-04',
      feature: 'F4',
      description: 'deriveSecondaryHazards(25) flags sewage/leptospirosis biohazard for Bellandur & Koramangala',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const bHazards = dc.deriveSecondaryHazards(25, [], { sampleId: 'bellandur', location: 'Bellandur', corridor: 'bellandur' });
        const kHazards = dc.deriveSecondaryHazards(25, [], { sampleId: 'koramangala', location: 'Koramangala', corridor: 'koramangala' });
        assert.ok(bHazards.some((h) => /sewage|leptospirosis|biohazard|ugd|pathogen/i.test(h)));
        assert.ok(kHazards.some((h) => /sewage|leptospirosis|biohazard|ugd|pathogen/i.test(h)));
      }
    },
    {
      id: 'T1-F4-05',
      feature: 'F4',
      description: 'generateAdvisories produces structured audience/priority/text cards',
      fn: async () => {
        const dc = loadProjectModule('lib/depth-calibration.js');
        const sev = dc.calculateSeverity(45);
        const hazards = dc.deriveSecondaryHazards(45);
        const clearance = dc.evaluateVehicleClearance(45);
        const advisories = dc.generateAdvisories(45, sev, hazards, clearance);
        assert.ok(Array.isArray(advisories) && advisories.length >= 1);
        for (const adv of advisories) {
          assert.ok(typeof adv.audience === 'string' && adv.audience.length > 0);
          assert.ok(typeof adv.priority === 'string' && adv.priority.length > 0);
          assert.ok(typeof adv.text === 'string' && adv.text.length > 0);
        }
      }
    },

    // ================= F5: Ollama qwen3.5:4b Structured Vision (5) =================
    {
      id: 'T1-F5-01',
      feature: 'F5',
      description: 'lib/ollama-vision.js exports required constants and functions',
      fn: async () => {
        const ov = loadProjectModule('lib/ollama-vision.js');
        assert.ok(typeof ov.OLLAMA_BASE_URL === 'string' && ov.OLLAMA_BASE_URL.length > 0, 'OLLAMA_BASE_URL missing');
        assert.strictEqual(ov.DEFAULT_MODEL, 'qwen3.5:4b');
        assert.strictEqual(typeof ov.checkOllamaStatus, 'function');
        assert.strictEqual(typeof ov.analyzeImageWithOllama, 'function');
        assert.strictEqual(typeof ov.analyzeFloodImage, 'function');
      }
    },
    {
      id: 'T1-F5-02',
      feature: 'F5',
      description: 'checkOllamaStatus reports online=true and qwenVisionAvailable=true against mock /api/tags',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const st = await ov.checkOllamaStatus();
            assert.strictEqual(st.online, true);
            assert.strictEqual(st.activeVisionModel, 'qwen3.5:4b');
            assert.strictEqual(st.qwenVisionAvailable, true);
            assert.ok(Array.isArray(st.models) && st.models.length >= 1);
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F5-03',
      feature: 'F5',
      description: 'analyzeImageWithOllama sends model=qwen3.5:4b, think:false, JSON schema format, system+user messages, stripped base64',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            await ov.analyzeImageWithOllama(createTestJpegDataUrl());
            const chatReq = mock.requests.find((r) => r.url.startsWith('/api/chat'));
            assert.ok(chatReq, 'Expected POST /api/chat request');
            assert.strictEqual(chatReq.body.model, 'qwen3.5:4b');
            assert.strictEqual(chatReq.body.think, false, 'Must pass think: false for qwen3.5:4b');
            assert.strictEqual(chatReq.body.stream, false);
            assert.ok(chatReq.body.format && typeof chatReq.body.format === 'object', 'format must be JSON Schema object');
            assert.ok(Array.isArray(chatReq.body.messages) && chatReq.body.messages.length >= 2);
            const sysMsg = chatReq.body.messages.find((m) => m.role === 'system');
            const usrMsg = chatReq.body.messages.find((m) => m.role === 'user');
            assert.ok(sysMsg && usrMsg, 'messages must include system and user roles');
            assert.ok(Array.isArray(usrMsg.images) && usrMsg.images.length === 1);
            assert.ok(!usrMsg.images[0].startsWith('data:image'), 'data URL prefix must be stripped from images[0]');
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F5-04',
      feature: 'F5',
      description: 'analyzeFloodImage returns Unified Schema with ollama-qwen3.5:4b when mock Ollama succeeds',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const result = await ov.analyzeFloodImage({ imageBase64: createTestJpegDataUrl() });
            assertUnifiedAnalysisSchema(result, {
              analysisSource: 'ollama-qwen3.5:4b',
              fallbackUsed: false
            });
            assert.strictEqual(result.model, 'qwen3.5:4b');
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F5-05',
      feature: 'F5',
      description: 'POST /api/analyze-image uses mock Ollama when OLLAMA_URL is configured',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          const res = await postJson(sub.baseUrl, '/api/analyze-image', { image: createTestJpegDataUrl() });
          assert.strictEqual(res.status, 200);
          assertUnifiedAnalysisSchema(res.json, {
            sampleId: null,
            analysisSource: 'ollama-qwen3.5:4b',
            fallbackUsed: false
          });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },

    // ================= F6: Seamless Heuristic Fallback (5) =================
    {
      id: 'T1-F6-01',
      feature: 'F6',
      description: 'forceHeuristic:true bypasses active mock Ollama completely',
      fn: async () => {
        const mock = await createMockOllamaServer('ok-structured');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
        try {
          mock.resetRequests();
          const res = await postJson(sub.baseUrl, '/api/analyze-image', {
            sampleId: 'silk-board',
            forceHeuristic: true
          });
          assert.strictEqual(res.status, 200);
          const chatCalls = mock.requests.filter((r) => r.url.startsWith('/api/chat'));
          assert.strictEqual(chatCalls.length, 0, 'Expected 0 /api/chat calls when forceHeuristic: true');
          assertUnifiedAnalysisSchema(res.json, {
            sampleId: 'silk-board',
            analysisSource: 'deterministic-heuristic',
            fallbackUsed: true
          });
        } finally {
          await sub.stop();
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F6-02',
      feature: 'F6',
      description: 'Unreachable closed OLLAMA_URL triggers automatic deterministic fallback with HTTP 200',
      fn: async () => {
        const closedPort = await getFreePort();
        const sub = await startTestServer({
          mode: 'subprocess',
          env: { OLLAMA_URL: `http://127.0.0.1:${closedPort}` }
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
      id: 'T1-F6-03',
      feature: 'F6',
      description: 'Mock Ollama HTTP 500 triggers seamless fallback with HTTP 200',
      fn: async () => {
        const mock = await createMockOllamaServer('http-500');
        const sub = await startTestServer({ mode: 'subprocess', env: { OLLAMA_URL: mock.url } });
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
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F6-04',
      feature: 'F6',
      description: 'analyzeFloodImage times out slow Ollama rapidly via timeoutMs and falls back',
      fn: async () => {
        const mock = await createMockOllamaServer('timeout-hang', { hangMs: 2500 });
        try {
          await withOllamaEnvModule(mock.url, async (ov) => {
            const t0 = Date.now();
            const result = await ov.analyzeFloodImage({
              imageBase64: createTestPngDataUrl(),
              timeoutMs: 150
            });
            const elapsed = Date.now() - t0;
            assert.ok(elapsed < 1500, `Expected timeout fallback < 1500ms, took ${elapsed}ms`);
            assertUnifiedAnalysisSchema(result, {
              analysisSource: 'deterministic-heuristic',
              fallbackUsed: true
            });
          });
        } finally {
          await mock.stop();
        }
      }
    },
    {
      id: 'T1-F6-05',
      feature: 'F6',
      description: 'Heuristic fallback is deterministic across repeated calls for the same image',
      fn: async () => {
        const png = createTestPngDataUrl();
        const a = await postJson(baseUrl, '/api/analyze-image', { image: png, forceHeuristic: true });
        const b = await postJson(baseUrl, '/api/analyze-image', { image: png, forceHeuristic: true });
        assert.strictEqual(a.status, 200);
        assert.strictEqual(b.status, 200);
        assert.strictEqual(a.json.depthCm, b.json.depthCm);
        assert.strictEqual(a.json.severity.level, b.json.severity.level);
        assert.deepStrictEqual(a.json.vehicleClearance, b.json.vehicleClearance);
        assert.deepStrictEqual(a.json.overlayMarkers, b.json.overlayMarkers);
      }
    },

    // ================= F7: Bengaluru Presets & Bundled Assets (6) =================
    {
      id: 'T1-F7-01',
      feature: 'F7',
      description: 'getAllSamples() / SAMPLES returns all 4 Bengaluru presets',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        const list = sd.getAllSamples();
        assert.ok(Array.isArray(list) && list.length === 4);
        assert.ok(Array.isArray(sd.SAMPLES) && sd.SAMPLES.length === 4);
        const ids = list.map((s) => s.id);
        for (const expectedId of VALID_SAMPLE_IDS) {
          assert.ok(ids.includes(expectedId), `Missing sample preset "${expectedId}"`);
        }
      }
    },
    {
      id: 'T1-F7-02',
      feature: 'F7',
      description: 'Each preset metadata includes all required contract fields',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        const reqFields = [
          'id',
          'name',
          'location',
          'ward',
          'coordinates',
          'imageUrl',
          'localImagePath',
          'expectedSeverity',
          'defaultAnchor',
          'defaultSubmersionRatio',
          'defaultWaterLineYPercent',
          'defaultBoundingBoxes',
          'defaultHazards',
          'summary',
          'attribution'
        ];
        for (const s of sd.getAllSamples()) {
          for (const f of reqFields) {
            assert.ok(s[f] !== undefined && s[f] !== null, `Sample ${s.id} missing "${f}"`);
          }
        }
      }
    },
    {
      id: 'T1-F7-03',
      feature: 'F7',
      description: 'All 4 bundled sample JPEGs exist on disk (>10 KB, JPEG SOI magic FF D8 FF)',
      fn: async () => {
        for (const id of VALID_SAMPLE_IDS) {
          const p = path.join(ROOT_DIR, 'public', 'samples', `${id}.jpg`);
          assert.ok(fs.existsSync(p), `Missing sample JPEG: ${p}`);
          const buf = fs.readFileSync(p);
          assert.ok(buf.length > 10000, `Expected ${id}.jpg > 10000 bytes, got ${buf.length}`);
          assert.strictEqual(buf[0], 0xff);
          assert.strictEqual(buf[1], 0xd8);
          assert.strictEqual(buf[2], 0xff);
        }
      }
    },
    {
      id: 'T1-F7-04',
      feature: 'F7',
      description: 'getSampleById and loadSampleImageBase64 succeed for all 4 presets',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        for (const id of VALID_SAMPLE_IDS) {
          const meta = sd.getSampleById(id);
          assert.ok(meta && meta.id === id);
          const b64 = sd.loadSampleImageBase64(id);
          assert.ok(typeof b64 === 'string' && b64.length > 1000);
          const buf = Buffer.from(b64, 'base64');
          assert.strictEqual(buf[0], 0xff);
          assert.strictEqual(buf[1], 0xd8);
          assert.strictEqual(buf[2], 0xff);
        }
      }
    },
    {
      id: 'T1-F7-05',
      feature: 'F7',
      description: '4 presets span monotonic depth progression across severity tiers',
      fn: async () => {
        const sd = loadProjectModule('lib/sample-data.js');
        const dc = loadProjectModule('lib/depth-calibration.js');
        const depths = VALID_SAMPLE_IDS.map((id) => {
          const s = sd.getSampleById(id);
          return dc.calibrateDepth(s.defaultAnchor, s.defaultSubmersionRatio, s.defaultHazards, { sampleId: id }).depthCm;
        });
        for (let i = 1; i < depths.length; i += 1) {
          assert.ok(
            depths[i] > depths[i - 1],
            `Expected ${VALID_SAMPLE_IDS[i - 1]} (${depths[i - 1]} cm) < ${VALID_SAMPLE_IDS[i]} (${depths[i]} cm)`
          );
        }
      }
    },
    {
      id: 'T1-F7-06',
      feature: 'F7',
      description: 'GET /samples/*.jpg serves all 4 bundled JPEGs with HTTP 200 image/jpeg',
      fn: async () => {
        for (const id of VALID_SAMPLE_IDS) {
          const res = await httpRequest(baseUrl, `/samples/${id}.jpg`);
          assert.strictEqual(res.status, 200, `GET /samples/${id}.jpg returned ${res.status}`);
          assert.match(res.headers.get('content-type') || '', /image\/jpe?g/i);
          assert.strictEqual(res.buffer[0], 0xff);
          assert.strictEqual(res.buffer[1], 0xd8);
          assert.strictEqual(res.buffer[2], 0xff);
        }
      }
    },

    // ================= F8: HTTP Server & Static Serving (5) =================
    {
      id: 'T1-F8-01',
      feature: 'F8',
      description: 'package.json defines start/test scripts and server.js exports createServer & startServer',
      fn: async () => {
        const pkgPath = path.join(ROOT_DIR, 'package.json');
        assert.ok(fs.existsSync(pkgPath), 'package.json missing');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        assert.ok(pkg.scripts && pkg.scripts.start, 'package.json missing scripts.start');
        assert.ok(pkg.scripts && pkg.scripts.test, 'package.json missing scripts.test');
        const srvMod = loadProjectModule('server.js');
        assert.strictEqual(typeof srvMod.createServer, 'function');
        assert.strictEqual(typeof srvMod.startServer, 'function');
      }
    },
    {
      id: 'T1-F8-02',
      feature: 'F8',
      description: 'startServer(0) binds an ephemeral port cleanly and closes with no dangling handles',
      fn: async () => {
        const srvMod = loadProjectModule('server.js');
        const started = await srvMod.startServer(0);
        const srv = started && started.server ? started.server : started;
        try {
          const addr = srv.address();
          const port = addr && typeof addr === 'object' ? addr.port : 0;
          assert.ok(port > 0 && port !== 3000, `Expected startServer(0) to bind ephemeral port != 3000, got ${port}`);
        } finally {
          if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
          await new Promise((resolve) => srv.close(() => resolve()));
        }
      }
    },
    {
      id: 'T1-F8-03',
      feature: 'F8',
      description: 'GET / serves public/index.html with HTTP 200 and text/html',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/');
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /text\/html/i);
        const diskHtml = fs.readFileSync(path.join(ROOT_DIR, 'public', 'index.html'), 'utf8');
        assert.strictEqual(res.text, diskHtml);
      }
    },
    {
      id: 'T1-F8-04',
      feature: 'F8',
      description: 'GET /style.css and GET /app.js return HTTP 200 with CSS and JS MIME types',
      fn: async () => {
        const cssRes = await httpRequest(baseUrl, '/style.css');
        assert.strictEqual(cssRes.status, 200);
        assert.match(cssRes.headers.get('content-type') || '', /text\/css/i);

        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(jsRes.status, 200);
        assert.match(jsRes.headers.get('content-type') || '', /javascript/i);
      }
    },
    {
      id: 'T1-F8-05',
      feature: 'F8',
      description: 'GET unknown static path returns HTTP 404',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/nonexistent-file-check.xyz');
        assert.strictEqual(res.status, 404);
      }
    },

    // ================= F9: REST API Endpoints (6) =================
    {
      id: 'T1-F9-01',
      feature: 'F9',
      description: 'GET /api/health returns valid health JSON contract',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/api/health');
        assert.strictEqual(res.status, 200);
        const j = res.json;
        assert.ok(j && j.status === 'ok');
        assert.strictEqual(j.service, 'hydrowatch-analyzer');
        assert.strictEqual(typeof j.port, 'number');
        assert.ok(j.ollama && typeof j.ollama.online === 'boolean');
        assert.ok(Array.isArray(j.ollama.models));
        assert.strictEqual(j.heuristicFallbackReady, true);
        assert.ok(!Number.isNaN(Date.parse(j.timestamp)));
      }
    },
    {
      id: 'T1-F9-02',
      feature: 'F9',
      description: 'GET /api/models returns model capability and anchor dictionary contract',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/api/models');
        assert.strictEqual(res.status, 200);
        const j = res.json;
        assert.strictEqual(j.defaultVisionModel, 'qwen3.5:4b');
        assert.strictEqual(typeof j.ollamaOnline, 'boolean');
        assert.ok(Array.isArray(j.installedModels));
        assert.ok(typeof j.fallbackEngine === 'string' && j.fallbackEngine.length > 0);
        assert.ok(j.referenceAnchors && typeof j.referenceAnchors === 'object');
      }
    },
    {
      id: 'T1-F9-03',
      feature: 'F9',
      description: 'GET /api/samples returns count=4 and 4 presets',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/api/samples');
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.json.count, 4);
        assert.ok(Array.isArray(res.json.samples) && res.json.samples.length === 4);
      }
    },
    {
      id: 'T1-F9-04',
      feature: 'F9',
      description: 'POST /api/analyze-image with sampleId returns Unified Schema with sampleId set',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'silk-board',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, { sampleId: 'silk-board' });
      }
    },
    {
      id: 'T1-F9-05',
      feature: 'F9',
      description: 'POST /api/analyze-image with uploaded PNG data URL sets sampleId=null and passes Unified Schema',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          image: createTestPngDataUrl(),
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, { sampleId: null });
      }
    },
    {
      id: 'T1-F9-06',
      feature: 'F9',
      description: 'POST /api/analyze-image returns normalized [0..100] overlayMarkers for hebbal-underpass',
      fn: async () => {
        const res = await postJson(baseUrl, '/api/analyze-image', {
          sampleId: 'hebbal-underpass',
          forceHeuristic: true
        });
        assert.strictEqual(res.status, 200);
        assertUnifiedAnalysisSchema(res.json, { sampleId: 'hebbal-underpass' });
        assert.ok(res.json.overlayMarkers.boundingBoxes.length >= 1);
      }
    },

    // ================= F10: Command Center UI & Upload (5) =================
    {
      id: 'T1-F10-01',
      feature: 'F10',
      description: 'index.html declares DOCTYPE, links style.css & app.js, and HydroWatch Bengaluru title',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/');
        assert.strictEqual(res.status, 200);
        assert.match(res.text, /<!DOCTYPE html>/i);
        assert.match(res.text, /style\.css/);
        assert.match(res.text, /app\.js/);
        assert.match(res.text, /HydroWatch/i);
        assert.match(res.text, /Bengaluru/i);
      }
    },
    {
      id: 'T1-F10-02',
      feature: 'F10',
      description: 'index.html provides drag-drop upload zone, file input, anchor select, and heuristic toggle',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/');
        assert.strictEqual(res.status, 200);
        assert.match(res.text, /dropzone/i);
        assert.match(res.text, /<input[^>]+type=["']file["']/i);
        assert.match(res.text, /<select[^>]+anchor/i);
        assert.match(res.text, /heuristic/i);
      }
    },
    {
      id: 'T1-F10-03',
      feature: 'F10',
      description: 'index.html + app.js wire 1-click presets via /api/samples and /api/analyze-image',
      fn: async () => {
        const htmlRes = await httpRequest(baseUrl, '/');
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(htmlRes.status, 200);
        assert.strictEqual(jsRes.status, 200);
        assert.match(htmlRes.text, /preset/i);
        assert.match(jsRes.text, /\/api\/samples/);
        assert.match(jsRes.text, /\/api\/analyze-image/);
        assert.match(jsRes.text, /sampleId/);
      }
    },
    {
      id: 'T1-F10-04',
      feature: 'F10',
      description: 'index.html + app.js poll /api/health and render live vs fallback status',
      fn: async () => {
        const htmlRes = await httpRequest(baseUrl, '/');
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(htmlRes.status, 200);
        assert.strictEqual(jsRes.status, 200);
        assert.match(jsRes.text, /\/api\/health/);
        assert.match(jsRes.text, /ollama|heuristic/i);
      }
    },
    {
      id: 'T1-F10-05',
      feature: 'F10',
      description: 'style.css is non-empty (>500 B) with dark-ops CSS variables and grid/flex layout',
      fn: async () => {
        const cssRes = await httpRequest(baseUrl, '/style.css');
        assert.strictEqual(cssRes.status, 200);
        assert.ok(cssRes.text.length > 500, 'style.css unexpectedly small');
        assert.match(cssRes.text, /:root/);
        assert.match(cssRes.text, /display:\s*(grid|flex)/i);
      }
    },

    // ================= F11: Interactive Canvas Overlay & Telemetry (5) =================
    {
      id: 'T1-F11-01',
      feature: 'F11',
      description: 'index.html contains interactive <canvas> element',
      fn: async () => {
        const res = await httpRequest(baseUrl, '/');
        assert.strictEqual(res.status, 200);
        assert.match(res.text, /<canvas\b/i);
      }
    },
    {
      id: 'T1-F11-02',
      feature: 'F11',
      description: 'app.js uses 2D canvas context to draw image, flood water mask, and waterLineYPercent/Label',
      fn: async () => {
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(jsRes.status, 200);
        assert.match(jsRes.text, /getContext\(['"]2d['"]\)/);
        assert.match(jsRes.text, /drawImage/);
        assert.match(jsRes.text, /waterLineYPercent/);
        assert.match(jsRes.text, /waterLineLabel/);
      }
    },
    {
      id: 'T1-F11-03',
      feature: 'F11',
      description: 'app.js renders boundingBoxes (reference/hazard/vehicle) with pointer interaction & layer toggles',
      fn: async () => {
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(jsRes.status, 200);
        assert.match(jsRes.text, /boundingBoxes/);
        assert.match(jsRes.text, /(?:mouse|pointer)move/);
        assert.match(jsRes.text, /click/);
        assert.match(jsRes.text, /reference/);
        assert.match(jsRes.text, /hazard/);
        assert.match(jsRes.text, /vehicle/);
      }
    },
    {
      id: 'T1-F11-04',
      feature: 'F11',
      description: 'index.html + app.js bind depthCm, depthInches, and 4-tier severity indicators',
      fn: async () => {
        const htmlRes = await httpRequest(baseUrl, '/');
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(htmlRes.status, 200);
        assert.strictEqual(jsRes.status, 200);
        assert.match(htmlRes.text, /Minimal/);
        assert.match(htmlRes.text, /Moderate/);
        assert.match(htmlRes.text, /Severe/);
        assert.match(htmlRes.text, /Critical/);
        assert.match(jsRes.text, /depthCm/);
        assert.match(jsRes.text, /depthInches/);
        assert.match(jsRes.text, /severity/);
      }
    },
    {
      id: 'T1-F11-05',
      feature: 'F11',
      description: 'index.html + app.js bind vehicleClearance, secondaryHazards, referenceObjects, and advisories',
      fn: async () => {
        const jsRes = await httpRequest(baseUrl, '/app.js');
        assert.strictEqual(jsRes.status, 200);
        assert.match(jsRes.text, /vehicleClearance/);
        assert.match(jsRes.text, /secondaryHazards/);
        assert.match(jsRes.text, /referenceObjects/);
        assert.match(jsRes.text, /advisories/);
      }
    }
  ];

  return runCheckList('Tier 1 — Feature Coverage', checks, ctx);
}

module.exports = { run };
