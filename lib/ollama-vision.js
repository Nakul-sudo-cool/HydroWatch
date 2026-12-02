/**
 * ollama-vision.js
 * Integration with local Ollama vision model (qwen3.5:4b) with structured JSON schema
 * and seamless deterministic heuristic fallback (R3)
 */

const crypto = require('node:crypto');
const {
  REFERENCE_ANCHORS,
  resolveAnchorKey,
  calibrateDepth
} = require('./depth-calibration');
const {
  DEFAULT_GEMINI_MODEL,
  analyzeImageWithGemini
} = require('./gemini-vision');

const OLLAMA_BASE_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'qwen3.5:4b';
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

function clampTimeoutMs(val, defaultMs) {
  const n = parsePositiveFinite(val);
  if (n === null) return defaultMs;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

const VEHICLE_SUBMERSION_DEPTH_CM = {
  dry: 4,
  tire_bottom: 14,
  axle_hub: 31,
  door_sill: 38,
  bumper_grille: 50,
  hood_or_above: 75
};

const VISION_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'anchor',
    'submersionRatio',
    'depthCm',
    'waterLineYPercent',
    'visualObservations',
    'secondaryHazards',
    'boundingBoxes'
  ],
  properties: {
    visibleSubmergedParts: {
      type: 'array',
      items: { type: 'string' }
    },
    waterLineDescription: { type: 'string' },
    anchor: {
      type: 'string',
      enum: Object.keys(REFERENCE_ANCHORS)
    },
    submersionRatio: { type: 'number' },
    depthCm: { type: 'number' },
    secondaryAnchors: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['anchor', 'submersionRatio', 'confidence'],
        properties: {
          anchor: { type: 'string', enum: Object.keys(REFERENCE_ANCHORS) },
          submersionRatio: { type: 'number' },
          confidence: { type: 'number' }
        }
      }
    },
    detectedVehicles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['vehicleType', 'submersionStage', 'estimatedSubmersionPercent', 'isStalled'],
        properties: {
          vehicleType: {
            type: 'string',
            enum: ['two-wheeler', 'auto-rickshaw', 'sedan', 'suv', 'bus_truck']
          },
          submersionStage: {
            type: 'string',
            enum: ['dry', 'tire_bottom', 'axle_hub', 'door_sill', 'bumper_grille', 'hood_or_above']
          },
          estimatedSubmersionPercent: { type: 'number' },
          isStalled: { type: 'boolean' }
        }
      }
    },
    waterLineYPercent: { type: 'number' },
    visualObservations: { type: 'string' },
    secondaryHazards: {
      type: 'array',
      items: { type: 'string' }
    },
    boundingBoxes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'type', 'xPercent', 'yPercent', 'widthPercent', 'heightPercent'],
        properties: {
          label: { type: 'string' },
          type: { type: 'string', enum: ['reference', 'hazard', 'vehicle'] },
          xPercent: { type: 'number' },
          yPercent: { type: 'number' },
          widthPercent: { type: 'number' },
          heightPercent: { type: 'number' }
        }
      }
    }
  }
};

function resolveOllamaBaseUrl(options = {}) {
  const raw = options.ollamaUrl || process.env.OLLAMA_URL || OLLAMA_BASE_URL;
  return String(raw).replace(/\/+$/, '');
}

function stripBase64Header(base64Image) {
  return String(base64Image || '')
    .replace(/^data:image\/[^;]+;base64,/i, '')
    .trim();
}

/**
 * Check if Ollama service is reachable and which vision models are available.
 */
async function checkOllamaStatus(timeoutMs = 2500, options = {}) {
  let effectiveTimeout = 2500;
  let effectiveOptions = options;
  if (typeof timeoutMs === 'object' && timeoutMs !== null) {
    effectiveOptions = timeoutMs;
    effectiveTimeout = clampTimeoutMs(effectiveOptions.timeoutMs, 2500);
  } else {
    effectiveTimeout = clampTimeoutMs(timeoutMs, 2500);
  }

  const baseUrl = resolveOllamaBaseUrl(effectiveOptions);

  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(effectiveTimeout)
    });

    if (!res.ok) {
      const msg = `Ollama status HTTP ${res.status}`;
      return {
        online: false,
        url: baseUrl,
        activeVisionModel: null,
        qwenVisionAvailable: false,
        models: [],
        error: msg,
        reason: msg
      };
    }

    const parsed = await res.json();
    const models = Array.isArray(parsed.models) ? parsed.models : [];
    const modelNames = models.map((m) => m.name || m.model).filter(Boolean);
    const qwenModel = modelNames.find((name) => name.includes('qwen3.5')) || null;
    const firstVisionModel =
      modelNames.find((name) => /qwen3\.5|vision|llava|minicpm|moondream/i.test(name)) || null;

    return {
      online: true,
      url: baseUrl,
      activeVisionModel: qwenModel || firstVisionModel || null,
      qwenVisionAvailable: Boolean(qwenModel),
      models: modelNames
    };
  } catch (err) {
    const msg = err && err.message ? err.message : 'Ollama service offline or unreachable';
    return {
      online: false,
      url: baseUrl,
      activeVisionModel: null,
      qwenVisionAvailable: false,
      models: [],
      error: msg,
      reason: msg
    };
  }
}

function buildSystemPrompt() {
  const anchorGuide = Object.entries(REFERENCE_ANCHORS)
    .map(([key, info]) => `- ${key} (~${info.typicalHeightCm} cm): ${info.description}`)
    .join('\n');

  return `You are an expert urban flood resilience and hydrological depth calibration engineer for Bengaluru (BBMP/BESCOM ops).
Analyze the provided flood photo and estimate water depth using visible physical reference objects.

Valid reference anchor keys and typical heights:
${anchorGuide}

Visual Landmark Calibration Rules (use these before estimating depth):
- Tire bottom / lower rim lip touching water -> car_wheel_rim (~14 cm), submersionStage: "tire_bottom"
- Water reaches wheel center bolt / axle hub -> car_wheel_half (~31 cm), submersionStage: "axle_hub"
- Wheel submerged up to door bottom seam / rocker panel -> car_door_sill (~38 cm), submersionStage: "door_sill"
- Water reaches front bumper / lower grille -> car_bumper (~50 cm), submersionStage: "bumper_grille"
- Headlights, hood, or engine bay submerged -> car_hood (~75 cm+), submersionStage: "hood_or_above"

Severity thresholds (for context):
- Minimal: < 10 cm
- Moderate: 10 to < 30 cm
- Severe: 30 to < 60 cm
- Critical: >= 60 cm

Instructions:
1. First list "visibleSubmergedParts" (concrete parts touched by water, e.g., "sedan_wheel_hub", "scooter_exhaust", "curb_edge") and "waterLineDescription".
2. Pick the single best matching primary "anchor" key from the list above, plus any additional visible "secondaryAnchors" (with submersionRatio and confidence 0-1).
3. Estimate "submersionRatio" (typically 0.2 to 1.3 relative to that anchor's typical height) and "depthCm".
4. Populate "detectedVehicles" for visible vehicles with vehicleType, submersionStage, estimatedSubmersionPercent (0-100), and isStalled.
5. Estimate "waterLineYPercent" (0 = top of image, 100 = bottom of image).
6. List concrete "secondaryHazards" (e.g., open manholes, hidden potholes, stalled vehicles, exposed BESCOM electrical wires, sewage runoff).
7. Provide normalized 0-100 percentage "boundingBoxes" with type in ['reference', 'hazard', 'vehicle'].
8. Provide concise factual "visualObservations".`;
}

/**
 * Call local Ollama /api/chat with qwen3.5:4b, think: false, and strict JSON Schema format.
 */
async function analyzeImageWithOllama(base64Image, options = {}) {
  const cleanBase64 = stripBase64Header(base64Image);
  if (!cleanBase64) {
    throw new Error('Cannot analyze empty image payload');
  }

  const model =
    typeof options.model === 'string' && options.model.trim()
      ? options.model.trim()
      : DEFAULT_MODEL;
  const timeoutMs = clampTimeoutMs(options.timeoutMs, 60000);
  const baseUrl = resolveOllamaBaseUrl(options);

  const payload = {
    model,
    think: false,
    stream: false,
    keep_alive: '10m',
    format: VISION_RESPONSE_SCHEMA,
    messages: [
      { role: 'system', content: buildSystemPrompt() },
      {
        role: 'user',
        content:
          'Analyze this urban flood photo. Identify the primary reference anchor, submersion ratio, depth in cm, water line Y%, hazards, and bounding boxes.',
        images: [cleanBase64]
      }
    ],
    options: {
      temperature: 0.1
    }
  };

  let res;
  try {
    res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new Error(`Ollama connection error: ${err.message}`);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const resp = await res.json();
  const content = resp && resp.message && typeof resp.message.content === 'string'
    ? resp.message.content.trim()
    : '';

  if (!content) {
    throw new Error('Ollama returned empty message content');
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`Failed to parse Ollama structured JSON: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Ollama returned non-object JSON payload');
  }

  return parsed;
}

function deriveImageHeuristic(cleanBase64) {
  const hash = crypto.createHash('sha256').update(cleanBase64 || 'empty').digest();
  const candidateAnchors = ['curb_sidewalk', 'car_wheel_half', 'pedestrian_knee', 'car_tire_full'];
  const anchorKey = candidateAnchors[hash[0] % candidateAnchors.length];
  const ratio = Number((0.75 + (hash[1] / 255) * 0.4).toFixed(2));
  return { anchorKey, ratio };
}

function buildReferenceObjects(calibrated, confidence) {
  const refBoxes = (calibrated.overlayMarkers && Array.isArray(calibrated.overlayMarkers.boundingBoxes))
    ? calibrated.overlayMarkers.boundingBoxes.filter((b) => b.type === 'reference')
    : [];

  if (refBoxes.length === 0) {
    return [
      {
        key: calibrated.detectedAnchor.key,
        name: calibrated.detectedAnchor.name,
        estimatedDepthCm: calibrated.depthCm,
        submersionRatio: calibrated.detectedAnchor.submersionRatio,
        confidence,
        bbox: {
          xPercent: 28,
          yPercent: 48,
          widthPercent: 26,
          heightPercent: 22
        }
      }
    ];
  }

  return refBoxes.map((b) => ({
    key: calibrated.detectedAnchor.key,
    name: b.label || calibrated.detectedAnchor.name,
    estimatedDepthCm: calibrated.depthCm,
    submersionRatio: calibrated.detectedAnchor.submersionRatio,
    confidence,
    bbox: {
      xPercent: b.xPercent,
      yPercent: b.yPercent,
      widthPercent: b.widthPercent,
      heightPercent: b.heightPercent
    }
  }));
}

function normalizeDetectedVehicles(rawVehicles) {
  if (!Array.isArray(rawVehicles)) return [];
  const validTypes = new Set(['two-wheeler', 'auto-rickshaw', 'sedan', 'suv', 'bus_truck']);
  const validStages = new Set(Object.keys(VEHICLE_SUBMERSION_DEPTH_CM));
  return rawVehicles
    .filter((v) => v && typeof v === 'object')
    .map((v) => {
      const vehicleType = validTypes.has(v.vehicleType) ? v.vehicleType : 'sedan';
      const submersionStage = validStages.has(v.submersionStage) ? v.submersionStage : 'tire_bottom';
      const rawPct = Number(v.estimatedSubmersionPercent);
      const estimatedSubmersionPercent = Number.isFinite(rawPct)
        ? Math.min(100, Math.max(0, Math.round(rawPct)))
        : 0;
      return {
        vehicleType,
        submersionStage,
        estimatedSubmersionPercent,
        isStalled: Boolean(v.isStalled)
      };
    });
}

function computeConsensusRatio({ anchorKey, baseRatio, secondaryAnchors, detectedVehicles = [] }) {
  const anchorBaseline = REFERENCE_ANCHORS[anchorKey].typicalHeightCm;
  const primaryDepthCm = anchorBaseline * baseRatio;

  const samples = [{ depthCm: primaryDepthCm, weight: 1.0 }];

  if (Array.isArray(secondaryAnchors)) {
    for (const sec of secondaryAnchors) {
      if (!sec || typeof sec !== 'object' || !sec.anchor) continue;
      const secKey = resolveAnchorKey(sec.anchor);
      const secBaseline = REFERENCE_ANCHORS[secKey].typicalHeightCm;
      const secRatio = parsePositiveFinite(sec.submersionRatio);
      if (secRatio === null) continue;
      const rawConf = Number(sec.confidence);
      const weight = Number.isFinite(rawConf) ? Math.min(1.0, Math.max(0.1, rawConf)) : 0.5;
      samples.push({ depthCm: secBaseline * secRatio, weight });
    }
  }

  for (const veh of detectedVehicles) {
    const stageDepth = VEHICLE_SUBMERSION_DEPTH_CM[veh.submersionStage];
    if (typeof stageDepth === 'number' && veh.submersionStage !== 'dry') {
      samples.push({ depthCm: stageDepth, weight: 0.55 });
    }
  }

  if (samples.length === 1) {
    return baseRatio;
  }

  let totalWeightedDepth = 0;
  let totalWeight = 0;
  for (const s of samples) {
    totalWeightedDepth += s.depthCm * s.weight;
    totalWeight += s.weight;
  }

  const consensusDepthCm = totalWeightedDepth / totalWeight;
  return Number((consensusDepthCm / anchorBaseline).toFixed(3));
}

/**
 * Unified flood image analysis entrypoint with seamless deterministic heuristic fallback.
 */
async function analyzeFloodImage({
  imageBase64,
  anchorHint,
  submersionRatio,
  submersionRatioHint,
  sampleMeta,
  forceHeuristic = false,
  engineMode,
  geminiApiKey,
  geminiModel = DEFAULT_GEMINI_MODEL,
  model = DEFAULT_MODEL,
  timeoutMs = 60000,
  ollamaUrl
} = {}) {
  const cleanBase64 = stripBase64Header(imageBase64);
  if (!cleanBase64 && !sampleMeta && !anchorHint) {
    throw new Error('Image data, sampleMeta, or anchorHint is required for analysis');
  }

  const normalizedMode = forceHeuristic
    ? 'heuristic'
    : ['heuristic', 'qwen', 'gemini'].includes(String(engineMode || '').trim().toLowerCase())
    ? String(engineMode).trim().toLowerCase()
    : 'qwen';

  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_MODEL;
  const effectiveGeminiModel =
    typeof geminiModel === 'string' && geminiModel.trim() ? geminiModel.trim() : DEFAULT_GEMINI_MODEL;
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs, 60000);

  let visionResult = null;
  let fallbackUsed = false;
  let fallbackReason = null;
  let activeModelName = normalizedMode === 'gemini' ? effectiveGeminiModel : effectiveModel;
  let analysisSource = normalizedMode === 'gemini' ? `gemini-${effectiveGeminiModel}` : `ollama-${effectiveModel}`;

  if (normalizedMode === 'heuristic') {
    fallbackUsed = true;
    fallbackReason = 'Heuristic mode selected';
    analysisSource = 'deterministic-heuristic';
  } else if (!cleanBase64) {
    fallbackUsed = true;
    fallbackReason = 'No image bytes provided; using deterministic sample/anchor calibration';
    analysisSource = 'deterministic-heuristic';
  } else if (normalizedMode === 'gemini') {
    try {
      visionResult = await analyzeImageWithGemini(cleanBase64, {
        apiKey: geminiApiKey,
        model: effectiveGeminiModel,
        systemPrompt: buildSystemPrompt(),
        visionSchema: VISION_RESPONSE_SCHEMA,
        timeoutMs: effectiveTimeoutMs,
        rawImageInput: imageBase64
      });
    } catch (err) {
      fallbackUsed = true;
      fallbackReason = err && err.message ? err.message : 'Gemini API vision inference failed';
      analysisSource = 'deterministic-heuristic';
    }
  } else {
    try {
      visionResult = await analyzeImageWithOllama(cleanBase64, {
        model: effectiveModel,
        timeoutMs: effectiveTimeoutMs,
        ollamaUrl
      });
    } catch (err) {
      fallbackUsed = true;
      fallbackReason = err && err.message ? err.message : 'Ollama vision inference failed';
      analysisSource = 'deterministic-heuristic';
    }
  }

  let calibrated;
  let visualObservations;
  let detectedVehicles = [];
  let visibleSubmergedParts = [];
  const hintRatio = parsePositiveFinite(submersionRatio) ?? parsePositiveFinite(submersionRatioHint);

  if (!fallbackUsed && visionResult) {
    const anchorKey = resolveAnchorKey(anchorHint || visionResult.anchor);
    const anchorBaseline = REFERENCE_ANCHORS[anchorKey].typicalHeightCm;

    let effectiveRatio = 1.0;
    const visionRatio = parsePositiveFinite(visionResult.submersionRatio);
    const visionDepth = parsePositiveFinite(visionResult.depthCm);

    if (hintRatio !== null) {
      effectiveRatio = hintRatio;
    } else if (
      !anchorHint &&
      visionDepth !== null &&
      (visionRatio === null || Math.abs(visionRatio - 1.0) < 0.01)
    ) {
      effectiveRatio = visionDepth / anchorBaseline;
    } else if (visionRatio !== null) {
      effectiveRatio = visionRatio;
    }

    detectedVehicles = normalizeDetectedVehicles(visionResult.detectedVehicles);
    visibleSubmergedParts = Array.isArray(visionResult.visibleSubmergedParts)
      ? visionResult.visibleSubmergedParts.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
      : [];

    if (hintRatio === null && !anchorHint) {
      effectiveRatio = computeConsensusRatio({
        anchorKey,
        baseRatio: effectiveRatio,
        secondaryAnchors: visionResult.secondaryAnchors,
        detectedVehicles
      });
    }

    const contextOptions = {
      sampleId: sampleMeta && sampleMeta.id,
      location: sampleMeta && sampleMeta.location,
      ward: sampleMeta && sampleMeta.ward,
      waterLineYPercent: visionResult.waterLineYPercent,
      boundingBoxes: visionResult.boundingBoxes
    };

    calibrated = calibrateDepth(
      anchorKey,
      effectiveRatio,
      visionResult.secondaryHazards,
      contextOptions
    );

    visualObservations =
      typeof visionResult.visualObservations === 'string' && visionResult.visualObservations.trim()
        ? visionResult.visualObservations.trim()
        : `Vision model (${activeModelName}) identified ${calibrated.detectedAnchor.name} at ~${calibrated.depthCm} cm (${calibrated.severity.level}).`;
  } else {
    let anchorKey;
    let ratio;

    if (anchorHint) {
      anchorKey = resolveAnchorKey(anchorHint);
      ratio =
        hintRatio !== null
          ? hintRatio
          : sampleMeta && parsePositiveFinite(sampleMeta.defaultSubmersionRatio) !== null
          ? parsePositiveFinite(sampleMeta.defaultSubmersionRatio)
          : 1.0;
    } else if (sampleMeta && sampleMeta.defaultAnchor) {
      anchorKey = resolveAnchorKey(sampleMeta.defaultAnchor);
      ratio =
        hintRatio !== null
          ? hintRatio
          : parsePositiveFinite(sampleMeta.defaultSubmersionRatio) !== null
          ? parsePositiveFinite(sampleMeta.defaultSubmersionRatio)
          : 1.0;
    } else {
      const heuristic = deriveImageHeuristic(cleanBase64);
      anchorKey = heuristic.anchorKey;
      ratio = hintRatio !== null ? hintRatio : heuristic.ratio;
    }

    const rawHazards =
      sampleMeta && Array.isArray(sampleMeta.defaultHazards) ? sampleMeta.defaultHazards : [];

    const contextOptions = {
      sampleId: sampleMeta && sampleMeta.id,
      location: sampleMeta && sampleMeta.location,
      ward: sampleMeta && sampleMeta.ward,
      waterLineYPercent: sampleMeta && sampleMeta.defaultWaterLineYPercent,
      boundingBoxes: sampleMeta && sampleMeta.defaultBoundingBoxes
    };

    calibrated = calibrateDepth(anchorKey, ratio, rawHazards, contextOptions);

    visualObservations =
      (sampleMeta && sampleMeta.summary) ||
      `Deterministic reference-anchor calibration using ${calibrated.detectedAnchor.name} (~${calibrated.depthCm} cm / ${calibrated.depthInches} in, ${calibrated.severity.level} severity).`;
  }

  return {
    ok: true,
    analysisSource,
    fallbackUsed,
    fallbackReason,
    model: fallbackUsed ? 'deterministic-heuristic' : activeModelName,
    sampleId: sampleMeta && sampleMeta.id ? sampleMeta.id : null,
    depthCm: calibrated.depthCm,
    depthInches: calibrated.depthInches,
    severity: calibrated.severity,
    detectedAnchor: calibrated.detectedAnchor,
    referenceObjects: buildReferenceObjects(calibrated, fallbackUsed ? 0.78 : 0.88),
    vehicleClearance: calibrated.vehicleClearance,
    secondaryHazards: calibrated.secondaryHazards,
    advisories: calibrated.advisories,
    overlayMarkers: calibrated.overlayMarkers,
    detectedVehicles,
    visibleSubmergedParts,
    visualObservations,
    timestamp: calibrated.timestamp
  };
}

module.exports = {
  OLLAMA_BASE_URL,
  DEFAULT_MODEL,
  VISION_RESPONSE_SCHEMA,
  VEHICLE_SUBMERSION_DEPTH_CM,
  stripBase64Header,
  normalizeDetectedVehicles,
  computeConsensusRatio,
  checkOllamaStatus,
  analyzeImageWithOllama,
  analyzeFloodImage
};
