/**
 * test/unit_m1.js
 * Standalone M1 Unit & Integration Test Suite (R2, R4, R3)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const calibration = require('../lib/depth-calibration');
const sampleData = require('../lib/sample-data');
const vision = require('../lib/ollama-vision');

let passed = 0;
let failed = 0;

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

function assertUnifiedSchema(result, expectedFallbackUsed) {
  assert.equal(result.ok, true);
  assert.equal(typeof result.analysisSource, 'string');
  assert.equal(result.fallbackUsed, expectedFallbackUsed);
  assert.equal(typeof result.depthCm, 'number');
  assert.ok(result.depthCm > 0, 'depthCm must be > 0');
  assert.equal(result.depthInches, Number((result.depthCm / 2.54).toFixed(1)));

  assert.ok(result.severity && typeof result.severity === 'object');
  assert.ok(['Minimal', 'Moderate', 'Severe', 'Critical'].includes(result.severity.level));
  assert.ok([1, 2, 3, 4].includes(result.severity.tier));

  assert.ok(result.detectedAnchor && typeof result.detectedAnchor.key === 'string');
  assert.ok(Array.isArray(result.referenceObjects) && result.referenceObjects.length > 0);
  assert.ok(Array.isArray(result.vehicleClearance) && result.vehicleClearance.length === 4);
  assert.ok(Array.isArray(result.secondaryHazards) && result.secondaryHazards.length > 0);
  assert.ok(Array.isArray(result.advisories) && result.advisories.length >= 3);

  assert.ok(result.overlayMarkers && typeof result.overlayMarkers === 'object');
  assert.ok(
    result.overlayMarkers.waterLineYPercent >= 0 && result.overlayMarkers.waterLineYPercent <= 100
  );
  assert.ok(
    Array.isArray(result.overlayMarkers.boundingBoxes) &&
      result.overlayMarkers.boundingBoxes.length > 0
  );
  assert.equal(typeof result.visualObservations, 'string');
  assert.ok(result.visualObservations.length > 0);
  assert.ok(!Number.isNaN(Date.parse(result.timestamp)), 'timestamp must be valid ISO date');
}

async function main() {
  console.log('=== HydroWatch M1 Verification Suite (R2 / R4 / R3) ===');

  // --- Suite 1: R2 Depth Calibration & Passability ---
  await runTest('R2: REFERENCE_ANCHORS & ANCHOR_ALIASES preserve legacy + grounded keys', () => {
    const requiredKeys = [
      'curb_sidewalk',
      'pedestrian_ankle',
      'car_wheel_rim',
      'pedestrian_shin',
      'car_wheel_half',
      'car_door_sill',
      'suv_axle_hub',
      'pedestrian_knee',
      'car_bumper',
      'suv_door_sill',
      'pedestrian_thigh',
      'car_tire_full',
      'suv_bumper',
      'car_hood_grille',
      'suv_tire_top',
      'pedestrian_waist',
      'suv_hood'
    ];
    for (const k of requiredKeys) {
      assert.ok(calibration.REFERENCE_ANCHORS[k], `Missing anchor key: ${k}`);
      assert.ok(calibration.REFERENCE_ANCHORS[k].typicalHeightCm > 0);
    }

    assert.equal(calibration.resolveAnchorKey('curb'), 'curb_sidewalk');
    assert.equal(calibration.resolveAnchorKey('sedan_axle_hub'), 'car_wheel_half');
    assert.equal(calibration.resolveAnchorKey('sedan_door_sill'), 'car_door_sill');
    assert.equal(calibration.resolveAnchorKey('sedan_bumper'), 'car_bumper');
    assert.equal(calibration.resolveAnchorKey('sedan_tire_top'), 'car_tire_full');
    assert.equal(calibration.resolveAnchorKey('car_hood'), 'car_hood_grille');
    assert.equal(calibration.resolveAnchorKey('unknown_anchor_xyz'), 'car_wheel_half');
  });

  await runTest('R2: calibrateDepth is deterministic, monotonic, and clamps submersionRatio', () => {
    const r1 = calibration.calibrateDepth('car_wheel_half', 0.8);
    const r2 = calibration.calibrateDepth('car_wheel_half', 0.8);
    assert.equal(r1.depthCm, r2.depthCm);
    assert.equal(r1.depthInches, r2.depthInches);
    assert.deepEqual(r1.severity, r2.severity);
    assert.deepEqual(r1.vehicleClearance, r2.vehicleClearance);
    assert.equal(r1.depthInches, Number((r1.depthCm / 2.54).toFixed(1)));

    // Monotonicity across anchor heights
    const orderedAnchors = [
      'pedestrian_ankle',
      'curb_sidewalk',
      'pedestrian_shin',
      'car_wheel_half',
      'car_door_sill',
      'pedestrian_knee',
      'car_bumper',
      'car_tire_full',
      'car_hood_grille',
      'pedestrian_waist',
      'suv_hood'
    ];
    let prevDepth = 0;
    for (const key of orderedAnchors) {
      const res = calibration.calibrateDepth(key, 1.0);
      assert.ok(
        res.depthCm > prevDepth,
        `Expected ${key} (${res.depthCm} cm) > previous (${prevDepth} cm)`
      );
      prevDepth = res.depthCm;
    }

    // Monotonicity across ratios for curb_sidewalk & car_tire_full
    const curbLow = calibration.calibrateDepth('curb_sidewalk', 0.2);
    const curbMid = calibration.calibrateDepth('curb_sidewalk', 0.5);
    const curbHigh = calibration.calibrateDepth('curb_sidewalk', 1.0);
    assert.ok(curbLow.depthCm < curbMid.depthCm && curbMid.depthCm < curbHigh.depthCm);

    // Clamping to [0.1, 1.5]
    const clampedMin = calibration.calibrateDepth('car_tire_full', -5);
    const exactMin = calibration.calibrateDepth('car_tire_full', 0.1);
    assert.equal(clampedMin.detectedAnchor.submersionRatio, 0.1);
    assert.equal(clampedMin.depthCm, exactMin.depthCm);

    const clampedMax = calibration.calibrateDepth('car_tire_full', 10);
    const exactMax = calibration.calibrateDepth('car_tire_full', 1.5);
    assert.equal(clampedMax.detectedAnchor.submersionRatio, 1.5);
    assert.equal(clampedMax.depthCm, exactMax.depthCm);

    const nanRatio = calibration.calibrateDepth('car_tire_full', Number.NaN);
    assert.equal(nanRatio.detectedAnchor.submersionRatio, 1.0);
  });

  await runTest('R2: calculateSeverity boundaries (<10, 10-29, 30-59, >=60) and guards', () => {
    assert.equal(calibration.calculateSeverity(0).level, 'Minimal');
    assert.equal(calibration.calculateSeverity(9).level, 'Minimal');
    assert.equal(calibration.calculateSeverity(9.9).level, 'Minimal');
    assert.equal(calibration.calculateSeverity(10).level, 'Moderate');
    assert.equal(calibration.calculateSeverity(29).level, 'Moderate');
    assert.equal(calibration.calculateSeverity(30).level, 'Severe');
    assert.equal(calibration.calculateSeverity(59).level, 'Severe');
    assert.equal(calibration.calculateSeverity(60).level, 'Critical');
    assert.equal(calibration.calculateSeverity(95).level, 'Critical');

    // Guard NaN and negative
    assert.equal(calibration.calculateSeverity(-12).level, 'Minimal');
    assert.equal(calibration.calculateSeverity(Number.NaN).level, 'Minimal');
  });

  await runTest('R2: evaluateVehicleClearance thresholds, ordering, and BMTC low-floor caveat', () => {
    const ids = ['two-wheelers', 'sedans', 'SUVs', 'buses/trucks'];

    const c10 = calibration.evaluateVehicleClearance(10);
    assert.deepEqual(
      c10.map((v) => v.id),
      ids
    );
    assert.deepEqual(
      c10.map((v) => v.status),
      ['PASSABLE', 'PASSABLE', 'PASSABLE', 'PASSABLE']
    );
    assert.ok(c10.every((v) => v.passable === true));

    const c18 = calibration.evaluateVehicleClearance(18);
    assert.deepEqual(
      c18.map((v) => v.status),
      ['CAUTION', 'PASSABLE', 'PASSABLE', 'PASSABLE']
    );

    const c25 = calibration.evaluateVehicleClearance(25);
    assert.deepEqual(
      c25.map((v) => v.status),
      ['IMPASSABLE', 'CAUTION', 'PASSABLE', 'PASSABLE']
    );

    const c35 = calibration.evaluateVehicleClearance(35);
    assert.deepEqual(
      c35.map((v) => v.status),
      ['IMPASSABLE', 'IMPASSABLE', 'PASSABLE', 'PASSABLE']
    );
    assert.match(c35[3].advisory, /BMTC low-floor/i);

    const c50 = calibration.evaluateVehicleClearance(50);
    assert.deepEqual(
      c50.map((v) => v.status),
      ['IMPASSABLE', 'IMPASSABLE', 'CAUTION', 'PASSABLE']
    );

    const c70 = calibration.evaluateVehicleClearance(70);
    assert.deepEqual(
      c70.map((v) => v.status),
      ['IMPASSABLE', 'IMPASSABLE', 'IMPASSABLE', 'CAUTION']
    );

    const c90 = calibration.evaluateVehicleClearance(90);
    assert.deepEqual(
      c90.map((v) => v.status),
      ['IMPASSABLE', 'IMPASSABLE', 'IMPASSABLE', 'IMPASSABLE']
    );
    assert.ok(c90.every((v) => v.passable === false));
  });

  await runTest('R2: deriveSecondaryHazards & generateAdvisories Bengaluru domain rules', () => {
    const hazards35 = calibration.deriveSecondaryHazards(35, ['Custom floating debris'], {
      sampleId: 'bellandur'
    });
    assert.ok(hazards35.some((h) => /BESCOM/i.test(h)));
    assert.ok(hazards35.some((h) => /manholes|rajakaluves/i.test(h)));
    assert.ok(hazards35.some((h) => /leptospirosis|biohazard/i.test(h)));
    assert.ok(hazards35.includes('Custom floating debris'));

    const clearance35 = calibration.evaluateVehicleClearance(35);
    const sev35 = calibration.calculateSeverity(35);
    const advisories = calibration.generateAdvisories(35, sev35, hazards35, clearance35);
    assert.ok(advisories.length >= 4);
    assert.ok(advisories.some((a) => a.audience === 'Commuters'));
    assert.ok(advisories.some((a) => a.audience === 'Pedestrians'));
    assert.ok(advisories.some((a) => /BMTC/i.test(a.audience) && /Volvo/i.test(a.text)));
    assert.ok(advisories.some((a) => /BBMP|BESCOM/i.test(a.audience)));
  });

  await runTest('R2 regression: generateAdvisories handles null/missing severity and blank numeric inputs', () => {
    const clearance35 = calibration.evaluateVehicleClearance(35);
    const advNull = calibration.generateAdvisories(35, null, [], clearance35);
    assert.equal(advNull.length, 4);
    assert.match(advNull[0].text, /Severe/);

    const advEmptyObj = calibration.generateAdvisories(35, {}, [], clearance35);
    assert.equal(advEmptyObj.length, 4);
    assert.match(advEmptyObj[0].text, /Severe/);

    const nullRatioCal = calibration.calibrateDepth('car_wheel_half', null);
    assert.equal(nullRatioCal.detectedAnchor.submersionRatio, 1.0);
    assert.equal(nullRatioCal.depthCm, 31);

    const emptyRatioCal = calibration.calibrateDepth('car_wheel_half', '   ');
    assert.equal(emptyRatioCal.detectedAnchor.submersionRatio, 1.0);
    assert.equal(emptyRatioCal.depthCm, 31);

    const expectedDefaultWaterLine = Math.round(Math.max(25, Math.min(88, 86 - 35 * 0.55)));
    const markersNull = calibration.buildOverlayMarkers(35, 13.8, nullRatioCal.detectedAnchor, {
      waterLineYPercent: null,
      boundingBoxes: [
        { type: 'reference', label: 'Edge Box', xPercent: 85, yPercent: 250, widthPercent: 30, heightPercent: 500 },
        { type: 'hazard', label: 'Corner Box', xPercent: 98, yPercent: 99, widthPercent: 20, heightPercent: 15 }
      ]
    });
    assert.equal(markersNull.waterLineYPercent, expectedDefaultWaterLine);

    const markersEmpty = calibration.buildOverlayMarkers(35, 13.8, nullRatioCal.detectedAnchor, {
      waterLineYPercent: ''
    });
    assert.equal(markersEmpty.waterLineYPercent, expectedDefaultWaterLine);

    for (const box of markersNull.boundingBoxes) {
      assert.ok(box.xPercent >= 0 && box.xPercent <= 100);
      assert.ok(box.yPercent >= 0 && box.yPercent <= 100);
      assert.ok(box.widthPercent >= 4);
      assert.ok(box.heightPercent >= 4);
      assert.ok(
        box.xPercent + box.widthPercent <= 100,
        `xPercent (${box.xPercent}) + widthPercent (${box.widthPercent}) must be <= 100`
      );
      assert.ok(
        box.yPercent + box.heightPercent <= 100,
        `yPercent (${box.yPercent}) + heightPercent (${box.heightPercent}) must be <= 100`
      );
    }
  });

  // --- Suite 2: R4 Sample Presets & Bundled JPEGs ---
  await runTest('R4: 4 Bengaluru presets, local JPEGs, base64 loader, and 4 severity tiers', () => {
    const samples = sampleData.getAllSamples();
    assert.equal(samples.length, 4);
    assert.deepEqual(
      samples.map((s) => s.id),
      ['koramangala', 'silk-board', 'hebbal-underpass', 'bellandur']
    );

    assert.equal(sampleData.getSampleById('unknown-ward'), null);
    assert.throws(() => sampleData.loadSampleImageBase64('unknown-ward'));

    const observedSeverities = new Set();
    for (const s of samples) {
      assert.ok(s.name && s.location && s.ward);
      assert.ok(typeof s.coordinates.lat === 'number' && typeof s.coordinates.lng === 'number');
      assert.equal(s.imageUrl, `/samples/${s.id}.jpg`);
      assert.equal(s.localImagePath, `public/samples/${s.id}.jpg`);
      assert.ok(s.defaultWaterLineYPercent >= 0 && s.defaultWaterLineYPercent <= 100);
      assert.ok(Array.isArray(s.defaultBoundingBoxes) && s.defaultBoundingBoxes.length > 0);
      assert.ok(Array.isArray(s.defaultHazards) && s.defaultHazards.length > 0);
      assert.ok(s.attribution && s.attribution.license);

      const diskPath = path.join(__dirname, '..', s.localImagePath);
      assert.ok(fs.existsSync(diskPath), `Missing image file: ${diskPath}`);
      const fileBuf = fs.readFileSync(diskPath);
      assert.ok(fileBuf.length > 10240, `Image too small (${fileBuf.length} bytes): ${diskPath}`);
      assert.equal(fileBuf[0], 0xff);
      assert.equal(fileBuf[1], 0xd8);
      assert.equal(fileBuf[2], 0xff);

      const b64 = sampleData.loadSampleImageBase64(s.id);
      const decoded = Buffer.from(b64, 'base64');
      assert.equal(decoded[0], 0xff);
      assert.equal(decoded[1], 0xd8);
      assert.equal(decoded[2], 0xff);

      const cal = calibration.calibrateDepth(
        s.defaultAnchor,
        s.defaultSubmersionRatio,
        s.defaultHazards,
        { sampleId: s.id, location: s.location }
      );
      assert.equal(
        cal.severity.level,
        s.expectedSeverity,
        `${s.id} expected ${s.expectedSeverity}, got ${cal.severity.level} (${cal.depthCm} cm)`
      );
      observedSeverities.add(cal.severity.level);
    }

    assert.equal(observedSeverities.size, 4, 'All 4 severity tiers must be represented');
  });

  // --- Suite 3: R3 Ollama Vision & Heuristic Fallback ---
  await runTest('R3: stripBase64Header handles standard and complex MIME data URLs', () => {
    assert.equal(vision.stripBase64Header('data:image/jpeg;base64,ABC123=='), 'ABC123==');
    assert.equal(vision.stripBase64Header('data:image/svg+xml;base64,XYZ789=='), 'XYZ789==');
    assert.equal(vision.stripBase64Header('  RAWBASE64==  '), 'RAWBASE64==');
  });

  await runTest('R3: forceHeuristic returns complete Unified Analysis Response Schema', async () => {
    const sample = sampleData.getSampleById('hebbal-underpass');
    const b64 = sampleData.loadSampleImageBase64('hebbal-underpass');
    const result = await vision.analyzeFloodImage({
      imageBase64: `data:image/jpeg;base64,${b64}`,
      sampleMeta: sample,
      forceHeuristic: true
    });

    assertUnifiedSchema(result, true);
    assert.equal(result.analysisSource, 'deterministic-heuristic');
    assert.equal(result.sampleId, 'hebbal-underpass');
    assert.equal(result.severity.level, 'Severe');
    assert.ok(result.depthCm >= 30 && result.depthCm < 60);
  });

  await runTest('R3: deterministic image-buffer heuristic works without sampleMeta or anchorHint', async () => {
    const b64 = sampleData.loadSampleImageBase64('koramangala');
    const r1 = await vision.analyzeFloodImage({ imageBase64: b64, forceHeuristic: true });
    const r2 = await vision.analyzeFloodImage({ imageBase64: b64, forceHeuristic: true });
    assertUnifiedSchema(r1, true);
    assert.equal(r1.depthCm, r2.depthCm);
    assert.equal(r1.detectedAnchor.key, r2.detectedAnchor.key);
  });

  await runTest('R3: unreachable ollamaUrl falls back seamlessly to deterministic-heuristic', async () => {
    const sample = sampleData.getSampleById('silk-board');
    const b64 = sampleData.loadSampleImageBase64('silk-board');
    const result = await vision.analyzeFloodImage({
      imageBase64: b64,
      sampleMeta: sample,
      ollamaUrl: 'http://127.0.0.1:59999',
      timeoutMs: 1500
    });

    assertUnifiedSchema(result, true);
    assert.equal(result.analysisSource, 'deterministic-heuristic');
    assert.equal(result.sampleId, 'silk-board');
    assert.equal(result.severity.level, 'Moderate');
    assert.ok(typeof result.fallbackReason === 'string' && result.fallbackReason.length > 0);
  });

  await runTest('R3 regression: mock Ollama returning "null", "[]", or primitive triggers deterministic fallback', async () => {
    const sample = sampleData.getSampleById('silk-board');
    const b64 = sampleData.loadSampleImageBase64('silk-board');

    for (const payloadContent of ['null', '[]', '42']) {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: { content: payloadContent } }));
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const result = await vision.analyzeFloodImage({
          imageBase64: b64,
          sampleMeta: sample,
          ollamaUrl: `http://127.0.0.1:${port}`,
          timeoutMs: 2000
        });

        assertUnifiedSchema(result, true);
        assert.equal(result.analysisSource, 'deterministic-heuristic');
        assert.equal(result.model, 'deterministic-heuristic');
        assert.ok(
          typeof result.fallbackReason === 'string' && result.fallbackReason.length > 0,
          `Expected non-empty fallbackReason for content=${payloadContent}`
        );
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });

  await runTest('R3: VISION_RESPONSE_SCHEMA & multi-anchor/vehicle consensus calibration', async () => {
    const props = vision.VISION_RESPONSE_SCHEMA.properties;
    assert.ok(props.visibleSubmergedParts, 'Schema must include visibleSubmergedParts');
    assert.ok(props.waterLineDescription, 'Schema must include waterLineDescription');
    assert.ok(props.secondaryAnchors, 'Schema must include secondaryAnchors');
    assert.ok(props.detectedVehicles, 'Schema must include detectedVehicles');

    const vehicles = vision.normalizeDetectedVehicles([
      { vehicleType: 'two-wheeler', submersionStage: 'axle_hub', estimatedSubmersionPercent: 48.6, isStalled: true },
      { vehicleType: 'invalid_type', submersionStage: 'unknown_stage', estimatedSubmersionPercent: 150, isStalled: 0 }
    ]);
    assert.equal(vehicles.length, 2);
    assert.equal(vehicles[0].vehicleType, 'two-wheeler');
    assert.equal(vehicles[0].estimatedSubmersionPercent, 49);
    assert.equal(vehicles[0].isStalled, true);
    assert.equal(vehicles[1].vehicleType, 'sedan');
    assert.equal(vehicles[1].submersionStage, 'tire_bottom');
    assert.equal(vehicles[1].estimatedSubmersionPercent, 100);

    // Primary anchor curb_sidewalk (15 cm * 1.0 = 15 cm) pulled upward by secondary car_wheel_half (31 cm) and door_sill (38 cm)
    const consensusRatio = vision.computeConsensusRatio({
      anchorKey: 'curb_sidewalk',
      baseRatio: 1.0,
      secondaryAnchors: [{ anchor: 'car_wheel_half', submersionRatio: 1.0, confidence: 0.9 }],
      detectedVehicles: [vehicles[0]]
    });
    assert.ok(consensusRatio > 1.0, `Expected consensusRatio > 1.0, got ${consensusRatio}`);
  });

  await runTest('R3: engineMode=gemini falls back cleanly when API key is missing and strips additionalProperties', async () => {
    const gemini = require('../lib/gemini-vision');
    assert.equal(gemini.detectMimeType('/9j/abc'), 'image/jpeg');
    assert.equal(gemini.detectMimeType('iVBORabc'), 'image/png');
    const cleaned = gemini.buildGeminiResponseSchema(vision.VISION_RESPONSE_SCHEMA);
    assert.equal('additionalProperties' in cleaned, false);

    const b64 = sampleData.loadSampleImageBase64('koramangala');
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const res = await vision.analyzeFloodImage({
        imageBase64: b64,
        sampleMeta: sampleData.getSampleById('koramangala'),
        engineMode: 'gemini'
      });
      assertUnifiedSchema(res, true);
      assert.equal(res.analysisSource, 'deterministic-heuristic');
      assert.match(res.fallbackReason, /Gemini API key/i);
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    }
  });

  await runTest('R3: checkOllamaStatus & live qwen3.5:4b structured JSON vision', async () => {
    const status = await vision.checkOllamaStatus(2500);
    assert.equal(typeof status.online, 'boolean');
    assert.ok(Array.isArray(status.models));

    if (status.online && status.qwenVisionAvailable) {
      const sample = sampleData.getSampleById('silk-board');
      const b64 = sampleData.loadSampleImageBase64('silk-board');
      const liveResult = await vision.analyzeFloodImage({
        imageBase64: b64,
        sampleMeta: sample,
        timeoutMs: 90000
      });
      assertUnifiedSchema(liveResult, false);
      assert.equal(liveResult.analysisSource, `ollama-${vision.DEFAULT_MODEL}`);
      assert.equal(liveResult.fallbackReason, null);
      console.log(
        `  -> Live Ollama output: depth=${liveResult.depthCm}cm (${liveResult.severity.level}), anchor=${liveResult.detectedAnchor.key}`
      );
    } else {
      console.log(
        `  -> Ollama offline or qwen3.5:4b absent (${status.reason || 'unavailable'}); live check skipped cleanly.`
      );
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
