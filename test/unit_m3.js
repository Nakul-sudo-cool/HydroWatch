/**
 * test/unit_m3.js
 * Standalone zero-dependency Node verification suite for M3 Frontend
 * Run: node test/unit_m3.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT_DIR, 'public', 'index.html');
const CSS_PATH = path.join(ROOT_DIR, 'public', 'style.css');
const APP_PATH = path.join(ROOT_DIR, 'public', 'app.js');

const app = require(APP_PATH);

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function createMockCtx() {
  const calls = [];
  const gradient = {
    stops: [],
    addColorStop(offset, color) {
      this.stops.push({ offset, color });
    }
  };

  return {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    shadowColor: '',
    shadowBlur: 0,
    globalAlpha: 1,
    font: '',
    textBaseline: '',
    save() { calls.push({ op: 'save' }); },
    restore() { calls.push({ op: 'restore' }); },
    clearRect(x, y, w, h) { calls.push({ op: 'clearRect', x, y, w, h }); },
    drawImage(img, x, y, w, h) { calls.push({ op: 'drawImage', img, x, y, w, h }); },
    createLinearGradient(x0, y0, x1, y1) {
      calls.push({ op: 'createLinearGradient', x0, y0, x1, y1 });
      return gradient;
    },
    beginPath() { calls.push({ op: 'beginPath' }); },
    closePath() { calls.push({ op: 'closePath' }); },
    moveTo(x, y) { calls.push({ op: 'moveTo', x, y }); },
    lineTo(x, y) { calls.push({ op: 'lineTo', x, y }); },
    quadraticCurveTo(cx, cy, x, y) { calls.push({ op: 'quadraticCurveTo', cx, cy, x, y }); },
    roundRect(x, y, w, h, r) { calls.push({ op: 'roundRect', x, y, w, h, r }); },
    clip() { calls.push({ op: 'clip' }); },
    fill() { calls.push({ op: 'fill', fillStyle: this.fillStyle }); },
    stroke() { calls.push({ op: 'stroke', strokeStyle: this.strokeStyle, lineWidth: this.lineWidth }); },
    setLineDash(seg) { calls.push({ op: 'setLineDash', seg }); },
    fillRect(x, y, w, h) { calls.push({ op: 'fillRect', x, y, w, h, fillStyle: this.fillStyle }); },
    strokeRect(x, y, w, h) { calls.push({ op: 'strokeRect', x, y, w, h, strokeStyle: this.strokeStyle }); },
    fillText(text, x, y) { calls.push({ op: 'fillText', text, x, y }); },
    measureText(text) { return { width: String(text).length * 7 }; }
  };
}

async function main() {
  // 1. HTML / CSS / JS Contract Audit
  await runTest('HTML/CSS/JS wiring, zero external CDNs, and DOM ID parity', () => {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const js = fs.readFileSync(APP_PATH, 'utf8');

    assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'), 'Missing /style.css link');
    assert.ok(html.includes('<script src="/app.js" defer></script>'), 'Missing deferred /app.js script');
    assert.ok(!/https?:\/\//i.test(html), 'External URL found in index.html');
    assert.ok(!/https?:\/\//i.test(css), 'External URL found in style.css');

    // Landmarks & accessibility
    assert.ok(html.includes('class="skip-link"'), 'Missing skip link');
    assert.ok(html.includes('<header') && html.includes('role="banner"'), 'Missing banner header');
    assert.ok(html.includes('<main id="main-workspace"'), 'Missing main landmark');
    assert.ok(html.includes('<aside class="telemetry-deck"'), 'Missing aside landmark');
    assert.ok(html.includes('role="alert"'), 'Missing alert role');
    assert.ok(html.includes('aria-live="polite"'), 'Missing polite aria-live');

    // Responsive CSS & reduced motion
    assert.ok(css.includes('@media (max-width: 1119px)'), 'Missing tablet media query');
    assert.ok(css.includes('@media (max-width: 767px)'), 'Missing mobile media query');
    assert.ok(css.includes('prefers-reduced-motion: reduce'), 'Missing reduced-motion media query');

    // Every document.getElementById('...') in app.js must exist in index.html
    const idMatches = [...js.matchAll(/document\.getElementById\(['"]([^'"]+)['"]\)/g)];
    assert.ok(idMatches.length >= 30, 'Expected at least 30 DOM ID lookups in app.js');
    for (const match of idMatches) {
      const id = match[1];
      assert.ok(
        html.includes(`id="${id}"`),
        `app.js references getElementById('${id}') which is missing in public/index.html`
      );
    }
  });

  // 2. Health, Models, and Samples Normalizers
  await runTest('normalizeHealthResponse handles live Ollama, fallback, and minimal shapes', () => {
    const online = app.normalizeHealthResponse({
      status: 'ok',
      port: 3000,
      ollama: { online: true, activeVisionModel: 'qwen3.5:4b', models: ['qwen3.5:4b'] },
      heuristicFallbackReady: true
    });
    assert.equal(online.ollama.online, true);
    assert.equal(online.ollama.activeVisionModel, 'qwen3.5:4b');

    const fallback = app.normalizeHealthResponse({
      ollama: { online: false, reason: 'ECONNREFUSED' }
    });
    assert.equal(fallback.ollama.online, false);
    assert.equal(fallback.heuristicFallbackReady, true);
    assert.equal(fallback.ollama.reason, 'ECONNREFUSED');
  });

  await runTest('normalizeModelsResponse supports object-map and array referenceAnchors', () => {
    const fromObj = app.normalizeModelsResponse({
      defaultVisionModel: 'qwen3.5:4b',
      ollamaOnline: false,
      installedModels: [{ name: 'qwen3.5:4b' }],
      referenceAnchors: {
        curb_sidewalk: { name: 'Standard Sidewalk Curb', typicalHeightCm: 15 },
        pedestrian_knee: { name: 'Pedestrian Knee Level', typicalBaselineCm: 45 }
      }
    });
    assert.equal(fromObj.installedModels[0], 'qwen3.5:4b');
    assert.equal(fromObj.referenceAnchors.length, 2);
    assert.equal(fromObj.referenceAnchors[0].typicalHeightCm, 15);
    assert.equal(fromObj.referenceAnchors[1].typicalHeightCm, 45);

    const fromArr = app.normalizeModelsResponse({
      referenceAnchors: [
        { key: 'suv_hood', name: 'SUV Hood', heightCm: 100 }
      ]
    });
    assert.equal(fromArr.referenceAnchors.length, 1);
    assert.equal(fromArr.referenceAnchors[0].key, 'suv_hood');
    assert.equal(fromArr.referenceAnchors[0].typicalHeightCm, 100);
  });

  await runTest('normalizeSamplesResponse handles wrapped and bare sample arrays', () => {
    const wrapped = app.normalizeSamplesResponse({
      count: 2,
      samples: [
        { id: 'silk-board', name: 'Silk Board', expectedSeverity: 'Moderate', imageUrl: '/samples/silk-board.jpg' },
        { id: 'bellandur', name: 'Bellandur', expectedSeverity: 'Critical' }
      ]
    });
    assert.equal(wrapped.length, 2);
    assert.equal(wrapped[1].imageUrl, '/samples/bellandur.jpg');
  });

  // 3. Analysis Normalizer (PROJECT.md + Legacy lib/depth-calibration.js + Edge Cases)
  await runTest('normalizeAnalysisResponse parses full PROJECT.md schema cleanly', () => {
    const norm = app.normalizeAnalysisResponse({
      ok: true,
      analysisSource: 'ollama-qwen3.5:4b',
      fallbackUsed: false,
      model: 'qwen3.5:4b',
      sampleId: 'silk-board',
      depthCm: 24,
      depthInches: 9.4,
      severity: { level: 'Moderate', tier: 2, statusText: 'Moderate Flood', description: 'Silk Board stagnation' },
      detectedAnchor: { key: 'car_wheel_half', name: 'Car Wheel Hub', typicalBaselineCm: 31, submersionRatio: 0.77 },
      referenceObjects: [
        { key: 'car_wheel_half', name: 'Car Wheel Hub', estimatedDepthCm: 24, submersionRatio: 0.77, confidence: 0.88 }
      ],
      vehicleClearance: [
        { id: 'buses/trucks', vehicle: 'Buses', intakeLimitCm: 50, cautionLimitCm: 80, status: 'PASSABLE', passable: true, advisory: 'OK' },
        { id: 'two-wheelers', vehicle: 'Two-Wheelers', intakeLimitCm: 15, cautionLimitCm: 20, status: 'IMPASSABLE', passable: false, advisory: 'No' }
      ],
      secondaryHazards: ['Hidden potholes', 'Submerged drain grates'],
      advisories: [{ audience: 'Commuters', priority: 'HIGH', text: 'Avoid Silk Board service lane' }],
      overlayMarkers: {
        waterLineYPercent: 64,
        waterLineLabel: 'Est. Water Surface (~24 cm / 9.4 in)',
        boundingBoxes: [
          { id: 'ref-1', type: 'reference', label: 'Wheel Hub', xPercent: 30, yPercent: 50, widthPercent: 20, heightPercent: 30 }
        ]
      },
      visualObservations: 'Water covers lower half of sedan wheels.'
    });

    assert.equal(norm.depthCm, 24);
    assert.equal(norm.depthInches, 9.4);
    assert.equal(norm.severity.tier, 2);
    assert.equal(norm.vehicleClearance[0].id, 'two-wheelers');
    assert.equal(norm.vehicleClearance[1].id, 'buses/trucks');
    assert.equal(norm.overlayMarkers.waterLineYPercent, 64);
    assert.equal(norm.overlayMarkers.boundingBoxes[0].color, '#38bdf8');
  });

  await runTest('normalizeAnalysisResponse handles live lib/depth-calibration.js, legacy shape & edge cases', () => {
    const depthCalPath = path.join(ROOT_DIR, 'lib', 'depth-calibration.js');
    if (fs.existsSync(depthCalPath)) {
      const depthCal = require(depthCalPath);
      const liveCal = depthCal.calibrateDepth('pedestrian_knee', 1.0);
      const normLive = app.normalizeAnalysisResponse(liveCal);
      assert.equal(normLive.depthCm, liveCal.depthCm);
      assert.equal(normLive.vehicleClearance.length, 4);
      assert.equal(normLive.vehicleClearance[0].id, 'two-wheelers');
      assert.ok(normLive.advisories.length >= 1);
      assert.ok(normLive.referenceObjects.length >= 1);
      assert.equal(normLive.overlayMarkers.waterLineYPercent, liveCal.overlayMarkers.waterLineYPercent);
    }

    const legacySample = {
      depthCm: 48,
      depthInches: 18.9,
      detectedAnchor: { key: 'pedestrian_knee', name: 'Pedestrian Knee Level', typicalBaselineCm: 48, submersionRatio: 1 },
      severity: { level: 'Severe', tier: 3, description: 'Waist-deep', statusText: 'Severe Flood' },
      vehicleClearance: [
        { vehicle: 'Two-Wheeler', category: '2-Wheeler', intakeLimitCm: 18, status: 'IMPASSABLE', advisory: 'Do not enter' },
        { vehicle: 'Heavy', category: 'Heavy', intakeLimitCm: 70, status: 'PASSABLE', advisory: 'Passable' }
      ],
      secondaryHazards: ['Open drain risk']
    };

    const norm = app.normalizeAnalysisResponse(legacySample);
    assert.equal(norm.depthCm, legacySample.depthCm);
    assert.equal(norm.vehicleClearance[0].id, 'two-wheelers');
    assert.equal(norm.vehicleClearance[0].passable, false);
    assert.ok(norm.advisories.length >= 1, 'Should synthesize advisory if omitted');
    assert.ok(norm.referenceObjects.length >= 1, 'Should promote detectedAnchor into referenceObjects');
    assert.equal(norm.overlayMarkers.waterLineYPercent, null);

    // Edge cases: out-of-bounds waterLineYPercent, NaN, object hazards, out-of-range boxes
    const clamped = app.normalizeAnalysisResponse({
      depthCm: 10,
      secondaryHazards: [{ label: 'BESCOM wire' }],
      overlayMarkers: {
        waterLineYPercent: 145,
        boundingBoxes: [{ type: 'hazard', xPercent: -10, yPercent: 99, widthPercent: 200, heightPercent: 50 }]
      }
    });
    assert.equal(clamped.overlayMarkers.waterLineYPercent, 100);
    assert.deepEqual(clamped.secondaryHazards, ['BESCOM wire']);
    assert.equal(clamped.overlayMarkers.boundingBoxes[0].xPercent, 0);
    assert.equal(clamped.overlayMarkers.boundingBoxes[0].yPercent, 98);
    assert.equal(clamped.overlayMarkers.boundingBoxes[0].heightPercent, 2);

    const nanWater = app.normalizeAnalysisResponse({
      depthCm: 12,
      overlayMarkers: { waterLineYPercent: 'not-a-number', boundingBoxes: [] }
    });
    assert.equal(nanWater.overlayMarkers.waterLineYPercent, null);
  });

  // 4. File Validation
  await runTest('validateImageFile accepts valid photos and rejects SVG/non-images/oversized files', () => {
    assert.equal(app.validateImageFile({ name: 'flood.jpg', type: 'image/jpeg', size: 1024 }).valid, true);
    assert.equal(app.validateImageFile({ name: 'flood.png', type: '', size: 2048 }).valid, true);
    assert.equal(app.validateImageFile({ name: 'vector.svg', type: 'image/svg+xml', size: 512 }).valid, false);
    assert.equal(app.validateImageFile({ name: 'notes.txt', type: 'text/plain', size: 100 }).valid, false);
    assert.equal(app.validateImageFile({ name: 'huge.jpg', type: 'image/jpeg', size: 30 * 1024 * 1024 }).valid, false);
  });

  // 5. Mock-fetch API Client Tests
  await runTest('API client handles 200, 400, 413, 500, network failure, abort, and oversized payload guard', async () => {
    const okFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        depthCm: 35,
        severity: { level: 'Severe', tier: 3 },
        vehicleClearance: [],
        overlayMarkers: { waterLineYPercent: 58, boundingBoxes: [] }
      })
    });
    const okRes = await app.analyzeImage({ sampleId: 'silk-board' }, { fetchImpl: okFetch });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data.depthCm, 35);

    const badReqRes = await app.analyzeImage({}, { fetchImpl: okFetch });
    assert.equal(badReqRes.ok, false);
    assert.equal(badReqRes.status, 400);

    let fetchCalledForOversize = false;
    const hugeBase64 = 'A'.repeat(15 * 1024 * 1024);
    const oversizeRes = await app.analyzeImage(
      { image: `data:image/jpeg;base64,${hugeBase64}` },
      {
        fetchImpl: async () => {
          fetchCalledForOversize = true;
          return okFetch();
        }
      }
    );
    assert.equal(oversizeRes.ok, false);
    assert.equal(oversizeRes.status, 413);
    assert.equal(fetchCalledForOversize, false, 'Oversized payload must be blocked before calling fetch');

    const err413 = await app.analyzeImage(
      { sampleId: 'koramangala' },
      {
        fetchImpl: async () => ({
          ok: false,
          status: 413,
          text: async () => JSON.stringify({ error: 'Payload too large' })
        })
      }
    );
    assert.equal(err413.ok, false);
    assert.equal(err413.status, 413);
    assert.equal(err413.error, 'Payload too large');

    const err500 = await app.analyzeImage(
      { sampleId: 'bellandur' },
      {
        fetchImpl: async () => ({
          ok: false,
          status: 500,
          text: async () => JSON.stringify({ message: 'Internal failure' })
        })
      }
    );
    assert.equal(err500.ok, false);
    assert.equal(err500.status, 500);
    assert.equal(err500.error, 'Internal failure');

    const netErr = await app.fetchHealth({
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.status, 0);
    assert.ok(netErr.error.includes('ECONNREFUSED'));

    const ac = new AbortController();
    const abortedPromise = app.analyzeImage(
      { sampleId: 'hebbal-underpass' },
      {
        signal: ac.signal,
        fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          });
        })
      }
    );
    ac.abort();
    const abortedRes = await abortedPromise;
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.aborted, true);
  });

  // 6. Canvas Overlay & Hit-Testing Tests
  await runTest('fitCanvasDimensions & clientPointToPercent compute accurate geometry', () => {
    const fit = app.fitCanvasDimensions(1600, 900, 800, 500);
    assert.equal(fit.displayW, 800);
    assert.equal(fit.displayH, 450);

    const fitTall = app.fitCanvasDimensions(800, 1600, 800, 400);
    assert.equal(fitTall.displayH, 400);
    assert.equal(fitTall.displayW, 200);

    const pt = app.clientPointToPercent({ left: 100, top: 50, width: 500, height: 250 }, 350, 175);
    assert.equal(pt.xPercent, 50);
    assert.equal(pt.yPercent, 50);
  });

  await runTest('renderCanvasOverlay draws water mask, dashed line, edge-clamped pill, and respects layer toggles', () => {
    const canvas = { width: 1000, height: 500 };
    const ctx = createMockCtx();
    const img = { naturalWidth: 1000, naturalHeight: 500 };

    const analysis = app.normalizeAnalysisResponse({
      depthCm: 48,
      depthInches: 18.9,
      overlayMarkers: {
        waterLineYPercent: 60,
        waterLineLabel: 'Est. Water Surface (~48 cm / 18.9 in)',
        boundingBoxes: [
          { id: 'ref-1', type: 'reference', label: 'Car Wheel', xPercent: 20, yPercent: 50, widthPercent: 20, heightPercent: 25 },
          { id: 'haz-1', type: 'hazard', label: 'Open Drain', xPercent: 60, yPercent: 70, widthPercent: 15, heightPercent: 15 }
        ]
      }
    });

    const out1 = app.renderCanvasOverlay(canvas, ctx, img, analysis, {
      displayW: 1000,
      displayH: 500,
      layers: { water: true, reference: true, hazard: true, vehicle: true }
    });

    assert.ok(ctx.calls.some((c) => c.op === 'drawImage' && c.w === 1000 && c.h === 500));
    assert.ok(ctx.calls.some((c) => c.op === 'fillRect' && c.y === 300 && c.h === 200), 'Water mask should cover y=300..500');
    assert.ok(ctx.calls.some((c) => c.op === 'setLineDash' && c.seg[0] === 10), 'Water line should be dashed');
    assert.ok(ctx.calls.some((c) => c.op === 'fillText' && c.text.includes('48 cm')), 'Depth pill should render');
    assert.equal(out1.renderedBoxes.length, 2);

    // Toggle hazard layer off -> only reference box renders
    const ctx2 = createMockCtx();
    const out2 = app.renderCanvasOverlay(canvas, ctx2, img, analysis, {
      displayW: 1000,
      displayH: 500,
      layers: { water: false, reference: true, hazard: false, vehicle: true }
    });
    assert.equal(out2.renderedBoxes.length, 1);
    assert.equal(out2.renderedBoxes[0].box.id, 'ref-1');
    assert.equal(out2.waterPillRect, null, 'Water pill should not render when water layer is off');

    // Edge case: waterLineYPercent = 0 flips pill below line; 100 skips water mask fill
    const ctxTop = createMockCtx();
    const analysisTop = app.normalizeAnalysisResponse({
      depthCm: 95,
      overlayMarkers: { waterLineYPercent: 0, boundingBoxes: [] }
    });
    const outTop = app.renderCanvasOverlay(canvas, ctxTop, img, analysisTop, {
      displayW: 1000,
      displayH: 500,
      layers: { water: true, reference: true, hazard: true, vehicle: true }
    });
    assert.ok(outTop.waterPillRect && outTop.waterPillRect.y >= 8, 'Pill at 0% should flip below top line');

    const ctxBottom = createMockCtx();
    const analysisBottom = app.normalizeAnalysisResponse({
      depthCm: 5,
      overlayMarkers: { waterLineYPercent: 100, boundingBoxes: [] }
    });
    app.renderCanvasOverlay(canvas, ctxBottom, img, analysisBottom, {
      displayW: 1000,
      displayH: 500,
      layers: { water: true, reference: true, hazard: true, vehicle: true }
    });
    assert.equal(
      ctxBottom.calls.some((c) => c.op === 'fillRect' && c.w === 1000),
      false,
      'Submerged water mask should be skipped at 100%'
    );
  });

  await runTest('hitTestBoundingBox prioritizes smallest nested box and respects layer visibility', () => {
    const boxes = [
      { id: 'veh-1', type: 'vehicle', xPercent: 10, yPercent: 20, widthPercent: 50, heightPercent: 50 },
      { id: 'ref-1', type: 'reference', xPercent: 20, yPercent: 40, widthPercent: 15, heightPercent: 15 },
      { id: 'haz-1', type: 'hazard', xPercent: 70, yPercent: 70, widthPercent: 10, heightPercent: 10 }
    ];

    const hitNested = app.hitTestBoundingBox(25, 45, boxes, { vehicle: true, reference: true, hazard: true });
    assert.equal(hitNested.id, 'ref-1', 'Smaller nested reference box must win over enclosing vehicle box');

    const hitOuter = app.hitTestBoundingBox(12, 22, boxes, { vehicle: true, reference: true, hazard: true });
    assert.equal(hitOuter.id, 'veh-1');

    const hitHidden = app.hitTestBoundingBox(75, 75, boxes, { vehicle: true, reference: true, hazard: false });
    assert.equal(hitHidden, null, 'Hidden hazard layer should not hit');

    const hitMiss = app.hitTestBoundingBox(2, 2, boxes, { vehicle: true, reference: true, hazard: true });
    assert.equal(hitMiss, null);
  });

  // 7. Regression Tests: Strict Coercion, Boundary Rounding, Invalid 200 JSON, Extreme Canvas, Models & DOM
  await runTest('toFiniteNumber & normalizeAnalysisResponse reject null, empty strings, and booleans', () => {
    assert.equal(app.toFiniteNumber(null), null);
    assert.equal(app.toFiniteNumber(undefined), null);
    assert.equal(app.toFiniteNumber(''), null);
    assert.equal(app.toFiniteNumber('   '), null);
    assert.equal(app.toFiniteNumber(true), null);
    assert.equal(app.toFiniteNumber(false), null);
    assert.equal(app.toFiniteNumber(NaN), null);
    assert.equal(app.toFiniteNumber(Infinity), null);
    assert.equal(app.toFiniteNumber(0), 0);
    assert.equal(app.toFiniteNumber('42.5'), 42.5);

    const nullInches = app.normalizeAnalysisResponse({ depthCm: 50, depthInches: null });
    assert.equal(nullInches.depthInches, 19.7);

    const nullTier = app.normalizeAnalysisResponse({
      depthCm: 250,
      severity: { level: 'Critical', tier: null }
    });
    assert.equal(nullTier.severity.tier, 4);
    assert.equal(nullTier.severity.level, 'Critical');
    assert.equal(nullTier.severity.color, '#b91c1c');

    const floatTier = app.normalizeAnalysisResponse({
      depthCm: 35,
      severity: { tier: 2.5 }
    });
    assert.equal(floatTier.severity.tier, 3);
    assert.equal(floatTier.severity.level, 'Severe');
    assert.equal(floatTier.severity.color, '#ef4444');

    const nullVehicles = app.normalizeAnalysisResponse({
      depthCm: 24,
      vehicleClearance: [{ id: 'sedans', intakeLimitCm: null, cautionLimitCm: '' }]
    });
    assert.equal(nullVehicles.vehicleClearance[0].intakeLimitCm, 20);
    assert.equal(nullVehicles.vehicleClearance[0].cautionLimitCm, 30);

    const boolWaterAndBox = app.normalizeAnalysisResponse({
      depthCm: 20,
      detectedAnchor: { key: 'curb', name: 'Curb', typicalBaselineCm: '', submersionRatio: null },
      referenceObjects: [{ key: 'curb', name: 'Curb', estimatedDepthCm: false, submersionRatio: '', confidence: null }],
      overlayMarkers: {
        waterLineYPercent: true,
        boundingBoxes: [{ id: 'b1', xPercent: null, yPercent: false, widthPercent: null, heightPercent: '', confidence: null }]
      }
    });
    assert.equal(boolWaterAndBox.detectedAnchor.typicalBaselineCm, null);
    assert.equal(boolWaterAndBox.detectedAnchor.submersionRatio, 1.0);
    assert.equal(boolWaterAndBox.referenceObjects[0].estimatedDepthCm, 20);
    assert.equal(boolWaterAndBox.referenceObjects[0].submersionRatio, null);
    assert.equal(boolWaterAndBox.referenceObjects[0].confidence, null);
    assert.equal(boolWaterAndBox.overlayMarkers.waterLineYPercent, null);
    assert.equal(boolWaterAndBox.overlayMarkers.boundingBoxes[0].xPercent, 10);
    assert.equal(boolWaterAndBox.overlayMarkers.boundingBoxes[0].yPercent, 10);
    assert.equal(boolWaterAndBox.overlayMarkers.boundingBoxes[0].widthPercent, 15);
    assert.equal(boolWaterAndBox.overlayMarkers.boundingBoxes[0].heightPercent, 15);
    assert.equal(boolWaterAndBox.overlayMarkers.boundingBoxes[0].confidence, null);

    const modelsNullHeight = app.normalizeModelsResponse({
      installedModels: [{ model: 'moondream:latest' }, { name: 'qwen3.5:4b' }],
      referenceAnchors: {
        no_height: { name: 'Mystery Anchor' },
        bool_height: { name: 'Bool Anchor', typicalHeightCm: true }
      }
    });
    assert.deepEqual(modelsNullHeight.installedModels, ['moondream:latest', 'qwen3.5:4b']);
    assert.equal(modelsNullHeight.referenceAnchors[0].typicalHeightCm, null);
    assert.equal(modelsNullHeight.referenceAnchors[1].typicalHeightCm, null);
  });

  await runTest('boundary rounding consistency (9.99 / 29.99 / 59.99) and empty vehicleClearance synthesis', () => {
    const b1 = app.normalizeAnalysisResponse({ depthCm: 9.99 });
    assert.equal(b1.depthCm, 10);
    assert.equal(b1.severity.level, 'Minimal');
    assert.equal(b1.severity.tier, 1);

    const b2 = app.normalizeAnalysisResponse({ depthCm: 29.99 });
    assert.equal(b2.depthCm, 30);
    assert.equal(b2.severity.level, 'Moderate');
    assert.equal(b2.severity.tier, 2);

    const b3 = app.normalizeAnalysisResponse({ depthCm: 59.99 });
    assert.equal(b3.depthCm, 60);
    assert.equal(b3.severity.level, 'Severe');
    assert.equal(b3.severity.tier, 3);

    const synth = app.normalizeAnalysisResponse({ depthCm: 24, vehicleClearance: [] });
    assert.equal(synth.vehicleClearance.length, 4);
    assert.deepEqual(
      synth.vehicleClearance.map((v) => [v.id, v.intakeLimitCm, v.cautionLimitCm, v.status]),
      [
        ['two-wheelers', 15, 20, 'IMPASSABLE'],
        ['sedans', 20, 30, 'CAUTION'],
        ['SUVs', 40, 60, 'PASSABLE'],
        ['buses/trucks', 50, 80, 'PASSABLE']
      ]
    );
  });

  await runTest('API client rejects invalid/empty JSON on HTTP 200 and ok:false payloads', async () => {
    const html200 = await app.analyzeImage(
      { sampleId: 'silk-board' },
      { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>502 Proxy Error</html>' }) }
    );
    assert.equal(html200.ok, false);
    assert.equal(html200.status, 200);
    assert.equal(html200.error, 'Invalid JSON response from server.');

    const empty200 = await app.analyzeImage(
      { sampleId: 'silk-board' },
      { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '   ' }) }
    );
    assert.equal(empty200.ok, false);
    assert.equal(empty200.error, 'Invalid JSON response from server.');

    const okFalse200 = await app.analyzeImage(
      { sampleId: 'silk-board' },
      {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: false, error: 'Vision model failure' })
        })
      }
    );
    assert.equal(okFalse200.ok, false);
    assert.equal(okFalse200.error, 'Vision model failure');

    const badHealth = await app.fetchHealth({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' })
    });
    assert.equal(badHealth.ok, false);
  });

  await runTest('renderCanvasOverlay & drawRoundedRectPath handle extreme aspect ratios under strict roundRect mock', () => {
    function createStrictCtx() {
      const base = createMockCtx();
      base.roundRect = function (x, y, w, h, r) {
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
          throw new RangeError(`Invalid roundRect dimensions w=${w}, h=${h}`);
        }
        if (!Number.isFinite(r) || r < 0) {
          throw new RangeError(`Radii value ${r} is negative or invalid.`);
        }
        base.calls.push({ op: 'roundRect', x, y, w, h, r });
      };
      return base;
    }

    const strictCtx = createStrictCtx();
    assert.equal(app.drawRoundedRectPath(strictCtx, 0, 0, -3, 20, 5), false);
    assert.equal(app.drawRoundedRectPath(strictCtx, 0, 0, 10, 0, 5), false);
    assert.equal(app.drawRoundedRectPath(strictCtx, 0, 0, 10, 10, -2), true);

    const cases = [
      [100, 4000],
      [10, 4000],
      [4000, 100]
    ];

    const sampleAnalysis = app.normalizeAnalysisResponse({
      depthCm: 42,
      overlayMarkers: {
        waterLineYPercent: 0,
        boundingBoxes: [
          { id: 'ref-1', type: 'reference', label: 'Car Wheel', xPercent: 10, yPercent: 20, widthPercent: 40, heightPercent: 30 }
        ]
      }
    });

    for (const [w, h] of cases) {
      const dims = app.fitCanvasDimensions(w, h, 800, 520);
      assert.ok(dims.displayW >= 1 && dims.displayH >= 1, `Invalid dims for ${w}x${h}`);
      const ctx = createStrictCtx();
      const canvas = { width: dims.displayW, height: dims.displayH };
      const out = app.renderCanvasOverlay(canvas, ctx, { naturalWidth: w, naturalHeight: h }, sampleAnalysis, {
        displayW: dims.displayW,
        displayH: dims.displayH,
        layers: { water: true, reference: true, hazard: true, vehicle: true }
      });
      if (out.waterPillRect) {
        assert.ok(out.waterPillRect.y >= 0 && out.waterPillRect.w > 0 && out.waterPillRect.h > 0);
      }
      assert.equal(out.renderedBoxes.length, 1);
    }
  });

  await runTest('DOM controller: safe box ID matching, multi-anchor linking, keydown toggle, tooltip offset, and stale analysis reset', async () => {
    function createMockElement(tagName, id) {
      const listeners = {};
      const classes = new Set();
      const el = {
        tagName: String(tagName || 'div').toUpperCase(),
        id: id || '',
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
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, force) {
            if (force === undefined) {
              if (classes.has(c)) { classes.delete(c); return false; }
              classes.add(c); return true;
            }
            if (force) classes.add(c); else classes.delete(c);
            return Boolean(force);
          },
          contains(c) { return classes.has(c); }
        },
        querySelector(sel) {
          if (sel === '.status-label') {
            return el.children.find((c) => c.className === 'status-label') || null;
          }
          if (sel.includes('"')) {
            throw new Error(`Invalid selector: ${sel}`);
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

    const html = fs.readFileSync(HTML_PATH, 'utf8');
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

    const stage = idMap.get('canvas-stage');
    stage._rect = { left: 50, top: 20, width: 800, height: 500 };
    const canvas = idMap.get('flood-canvas');
    canvas._rect = { left: 200, top: 20, width: 300, height: 500 };
    const mockCtx = createMockCtx();
    mockCtx.setTransform = () => {};
    canvas.getContext = () => mockCtx;

    let imageOnLoadQueue = [];
    class MockImage {
      set src(_v) {
        this.naturalWidth = 300;
        this.naturalHeight = 500;
        imageOnLoadQueue.push(() => { if (this.onload) this.onload(); });
      }
    }

    let analyzeCall = 0;
    const mockFetch = async (url, init) => {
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
          text: async () => JSON.stringify({
            samples: [
              { id: 'koramangala', name: 'Koramangala', expectedSeverity: 'Minimal', imageUrl: '/samples/koramangala.jpg' },
              { id: 'bellandur', name: 'Bellandur', expectedSeverity: 'Critical', imageUrl: '/samples/bellandur.jpg' }
            ]
          })
        };
      }
      if (url === '/api/analyze-image') {
        analyzeCall += 1;
        const body = JSON.parse(init.body);
        if (body.sampleId === 'bellandur') {
          return { ok: false, status: 500, text: async () => JSON.stringify({ error: 'Bellandur failure' }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            depthCm: 45,
            referenceObjects: [
              { id: 'bad"quote]id', key: 'curb', name: 'Curb', estimatedDepthCm: 15 },
              { id: 'second-ref', key: 'wheel', name: 'Wheel', estimatedDepthCm: 45 }
            ],
            overlayMarkers: {
              waterLineYPercent: 55,
              boundingBoxes: [
                { id: 'bad"quote]id', type: 'reference', label: 'Curb', xPercent: 10, yPercent: 10, widthPercent: 30, heightPercent: 30 },
                { id: 'box-2', type: 'reference', label: 'Wheel', xPercent: 50, yPercent: 50, widthPercent: 30, heightPercent: 30 }
              ]
            }
          })
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const docListeners = {};
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      AbortController,
      Image: MockImage,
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
        addEventListener: (type, fn) => {
          if (!docListeners[type]) docListeners[type] = [];
          docListeners[type].push(fn);
        }
      }
    };

    vm.runInNewContext(fs.readFileSync(APP_PATH, 'utf8'), sandbox);
    await new Promise((r) => setTimeout(r, 20));

    const presetCards = idMap.get('preset-grid').children;
    assert.equal(presetCards.length, 2);

    // Select Preset A (Koramangala)
    presetCards[0].click();
    while (imageOnLoadQueue.length) imageOnLoadQueue.shift()();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(idMap.get('depth-cm-value').textContent, '45');
    const refRows = idMap.get('reference-objects-list').children;
    assert.equal(refRows.length, 2);
    assert.equal(refRows[0].dataset.boxId, 'bad"quote]id');
    assert.equal(refRows[1].dataset.boxId, 'box-2', 'Second referenceObject should link to second reference box');

    // Hover on portrait canvas (canvasRect.left=200, stageRect.left=50 => +150px offset)
    canvas.dispatchEvent({ type: 'pointermove', clientX: 250, clientY: 120 });
    const tooltip = idMap.get('canvas-tooltip');
    assert.equal(tooltip.hidden, false);
    assert.equal(tooltip.style.left, '214px', 'Tooltip left should include +150px centering offset');

    // Click box with quote/bracket ID -> must not crash querySelector
    canvas.dispatchEvent({ type: 'click', clientX: 250, clientY: 120 });
    assert.equal(refRows[0].classList.contains('is-selected'), true);

    // Keyboard Enter / Space on second reference card toggles selection
    refRows[1].dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(refRows[1].classList.contains('is-selected'), true);
    refRows[1].dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(refRows[1].classList.contains('is-selected'), false);

    // Switch to Preset B (Bellandur, which fails 500) -> Preset A telemetry must be cleared
    presetCards[1].click();
    while (imageOnLoadQueue.length) imageOnLoadQueue.shift()();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(idMap.get('depth-cm-value').textContent, '--');
    assert.equal(idMap.get('global-alert').hidden, false);
    assert.ok(analyzeCall >= 2);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main();
