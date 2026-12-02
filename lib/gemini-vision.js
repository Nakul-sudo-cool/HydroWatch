'use strict';

/**
 * gemini-vision.js
 * Optional Google Gemini API (Free Tier / Gemini Flash) structured flood vision analyzer.
 * Zero external dependencies — uses Node's built-in fetch against the REST API.
 */

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function detectMimeType(cleanBase64, rawInput = '') {
  const headerMatch = /^data:(image\/[a-zA-Z0-9+.-]+);base64,/i.exec(String(rawInput || ''));
  if (headerMatch && headerMatch[1]) {
    return headerMatch[1].toLowerCase();
  }
  if (cleanBase64.startsWith('/9j/')) return 'image/jpeg';
  if (cleanBase64.startsWith('iVBOR')) return 'image/png';
  if (cleanBase64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

function buildGeminiResponseSchema(visionSchema) {
  // Gemini REST responseSchema rejects `additionalProperties` in some schema subsets,
  // so we strip `additionalProperties` recursively while keeping strict types & enums.
  if (Array.isArray(visionSchema)) {
    return visionSchema.map(buildGeminiResponseSchema);
  }
  if (!visionSchema || typeof visionSchema !== 'object') {
    return visionSchema;
  }
  const out = {};
  for (const [k, v] of Object.entries(visionSchema)) {
    if (k === 'additionalProperties') continue;
    out[k] = buildGeminiResponseSchema(v);
  }
  return out;
}

/**
 * Analyze a flood image using Google Gemini API (generateContent with structured JSON).
 */
async function analyzeImageWithGemini(base64Image, {
  apiKey = process.env.GEMINI_API_KEY,
  model = DEFAULT_GEMINI_MODEL,
  systemPrompt = '',
  visionSchema = null,
  timeoutMs = 30000,
  rawImageInput = ''
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('Gemini API key not provided (pass geminiApiKey or set GEMINI_API_KEY)');
  }

  const cleanBase64 = String(base64Image || '')
    .replace(/^data:image\/[^;]+;base64,/i, '')
    .trim();
  if (!cleanBase64) {
    throw new Error('Cannot analyze empty image payload with Gemini');
  }

  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_GEMINI_MODEL;
  const mimeType = detectMimeType(cleanBase64, rawImageInput);
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(effectiveModel)}:generateContent`;

  const generationConfig = {
    temperature: 0.1,
    responseMimeType: 'application/json'
  };
  if (visionSchema && typeof visionSchema === 'object') {
    generationConfig.responseSchema = buildGeminiResponseSchema(visionSchema);
  }

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: 'Analyze this urban flood photo. List visibleSubmergedParts and waterLineDescription first, then primary anchor, submersionRatio, depthCm, secondaryAnchors, detectedVehicles, waterLineYPercent, secondaryHazards, and boundingBoxes.'
          },
          {
            inlineData: {
              mimeType,
              data: cleanBase64
            }
          }
        ]
      }
    ],
    generationConfig
  };

  if (systemPrompt) {
    payload.systemInstruction = {
      parts: [{ text: systemPrompt }]
    };
  }

  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new Error(`Gemini API connection error: ${err.message}`);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 220)}`);
  }

  const resp = await res.json();
  const candidate = Array.isArray(resp.candidates) ? resp.candidates[0] : null;
  const partText = candidate && candidate.content && Array.isArray(candidate.content.parts)
    ? candidate.content.parts.map((p) => p.text || '').join('').trim()
    : '';

  if (!partText) {
    throw new Error('Gemini API returned empty content');
  }

  const cleanedJson = partText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(cleanedJson);
  } catch (err) {
    throw new Error(`Failed to parse Gemini structured JSON: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Gemini API returned non-object JSON payload');
  }

  return parsed;
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  detectMimeType,
  buildGeminiResponseSchema,
  analyzeImageWithGemini
};
