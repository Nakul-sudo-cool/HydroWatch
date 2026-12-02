/**
 * public/app.js
 * HydroWatch — Emergency Command Center Frontend
 * Dual-mode classic script: runs natively in browsers and exports testable
 * normalizers, API client, and canvas overlay helpers in Node CommonJS.
 */
(function (root) {
  'use strict';

  const MAX_JSON_PAYLOAD_BYTES = 15 * 1024 * 1024;
  const SAFE_IMAGE_PAYLOAD_BYTES = Math.floor(14.5 * 1024 * 1024);
  const DOWNSCALE_THRESHOLD_BYTES = 8 * 1024 * 1024;
  const ANALYZE_TIMEOUT_MS = 95000;
  const DEFAULT_API_TIMEOUT_MS = 10000;
  const COLD_START_NOTICE_MS = 3000;
  const HEALTH_POLL_MS = 15000;

  const BOX_TYPE_COLORS = {
    reference: '#38bdf8',
    hazard: '#f97316',
    vehicle: '#a78bfa'
  };

  const SEVERITY_TIERS = {
    1: {
      level: 'Minimal',
      tier: 1,
      color: '#10b981',
      bgBadge: 'rgba(16, 185, 129, 0.15)',
      statusText: 'Low Risk — Safe Passability',
      description: 'Minor water-logging. Passable for all vehicles with normal caution.'
    },
    2: {
      level: 'Moderate',
      tier: 2,
      color: '#f59e0b',
      bgBadge: 'rgba(245, 158, 11, 0.15)',
      statusText: 'Moderate Flood — Two-Wheeler Hazard',
      description: 'Ankle-to-shin water. Hazardous for two-wheelers and low sedans; engine stall risk.'
    },
    3: {
      level: 'Severe',
      tier: 3,
      color: '#ef4444',
      bgBadge: 'rgba(239, 68, 68, 0.15)',
      statusText: 'Severe Flood — Impassable for Light Vehicles',
      description: 'Knee-to-waist inundation. Impassable for sedans; high risk for SUVs; underpasses flooded.'
    },
    4: {
      level: 'Critical',
      tier: 4,
      color: '#b91c1c',
      bgBadge: 'rgba(185, 28, 28, 0.25)',
      statusText: 'Critical Danger — Life Safety Threat',
      description: 'Extreme submersion. Total road closure; vehicle buoyancy and electrical hazard risk.'
    }
  };

  const FALLBACK_ANCHORS = [
    { key: 'pedestrian_ankle', name: 'Pedestrian Ankle Level', typicalHeightCm: 10, description: 'Water reaching human ankle' },
    { key: 'curb_sidewalk', name: 'Standard Sidewalk Curb', typicalHeightCm: 15, description: 'Road curb / pedestrian walkway edge' },
    { key: 'car_wheel_rim', name: 'Car Wheel Rim Bottom', typicalHeightCm: 15, description: 'Lower rim edge of passenger car wheel' },
    { key: 'pedestrian_shin', name: 'Pedestrian Shin Level', typicalHeightCm: 22, description: 'Water reaching mid-shin' },
    { key: 'car_door_sill', name: 'Passenger Car Door Sill', typicalHeightCm: 38, description: 'Bottom of passenger car door threshold' },
    { key: 'car_wheel_half', name: 'Car Wheel Center Hub', typicalHeightCm: 31, description: 'Submerged up to car wheel axle hub' },
    { key: 'pedestrian_knee', name: 'Pedestrian Knee Level', typicalHeightCm: 45, description: 'Water reaching human knee' },
    { key: 'car_bumper', name: 'Passenger Car Bumper', typicalHeightCm: 50, description: 'Front/rear passenger car bumper' },
    { key: 'car_tire_full', name: 'Standard Car Tire Top', typicalHeightCm: 63, description: 'Entire car tire submerged to wheel arch' },
    { key: 'car_hood_grille', name: 'Car Hood / Headlight Grille', typicalHeightCm: 75, description: 'Water at front grille / air intake' },
    { key: 'pedestrian_waist', name: 'Pedestrian Waist Level', typicalHeightCm: 95, description: 'Waist-deep dangerous torrent' },
    { key: 'suv_hood', name: 'SUV / Bus Threshold', typicalHeightCm: 105, description: 'Water reaching high SUV hood level' }
  ];

  const VEHICLE_ORDER = ['two-wheelers', 'sedans', 'SUVs', 'buses/trucks'];

  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  function toFiniteNumber(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
      if (value.trim() === '') return null;
      const num = Number(value);
      return Number.isFinite(num) ? num : null;
    }
    return null;
  }

  function toNonEmptyString(val, fallback = '') {
    return typeof val === 'string' && val.trim() ? val.trim() : fallback;
  }

  function formatSampleAttribution(attr) {
    if (typeof attr === 'string') {
      return attr.trim();
    }
    if (attr && typeof attr === 'object' && !Array.isArray(attr)) {
      const parts = [attr.source, attr.title, attr.author, attr.license]
        .map((v) => toNonEmptyString(v, ''))
        .filter(Boolean);
      return parts.join(' — ');
    }
    return '';
  }

  function estimatePayloadBytes(obj) {
    try {
      const json = typeof obj === 'string' ? obj : JSON.stringify(obj);
      if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(json).length;
      }
      return Buffer.byteLength(json, 'utf8');
    } catch (_err) {
      return 0;
    }
  }

  function getSeverityFromDepth(depthCm) {
    const rawD = toFiniteNumber(depthCm);
    const d = rawD !== null ? Math.max(0, rawD) : 0;
    if (d < 10) return Object.assign({}, SEVERITY_TIERS[1]);
    if (d < 30) return Object.assign({}, SEVERITY_TIERS[2]);
    if (d < 60) return Object.assign({}, SEVERITY_TIERS[3]);
    return Object.assign({}, SEVERITY_TIERS[4]);
  }

  function resolveSeverityTier(level, fallbackDepthCm) {
    const norm = String(level || '').trim().toLowerCase();
    if (norm === 'minimal') return 1;
    if (norm === 'moderate') return 2;
    if (norm === 'severe') return 3;
    if (norm === 'critical') return 4;
    return getSeverityFromDepth(fallbackDepthCm).tier;
  }

  function synthesizeVehicleClearance(depthCm) {
    const rawD = toFiniteNumber(depthCm);
    const d = rawD !== null ? Math.max(0, rawD) : 0;

    const twoWheelerStatus = d <= 15 ? 'PASSABLE' : d <= 20 ? 'CAUTION' : 'IMPASSABLE';
    const sedanStatus = d <= 20 ? 'PASSABLE' : d <= 30 ? 'CAUTION' : 'IMPASSABLE';
    const suvStatus = d <= 40 ? 'PASSABLE' : d <= 60 ? 'CAUTION' : 'IMPASSABLE';
    const busStatus = d <= 50 ? 'PASSABLE' : d <= 80 ? 'CAUTION' : 'IMPASSABLE';

    const statusToColor = (status) => (
      status === 'PASSABLE' ? '#10b981' : status === 'CAUTION' ? '#f59e0b' : '#ef4444'
    );

    let busAdvisory;
    if (d <= 25) {
      busAdvisory = 'Passable for all buses and heavy commercial trucks.';
    } else if (d <= 50) {
      busAdvisory = 'Passable for high-floor buses/trucks; BMTC low-floor Volvo AC buses restricted (>25–35 cm floorboard electronics risk).';
    } else if (d <= 80) {
      busAdvisory = 'Caution: high-floor buses/trucks only at crawl speed to limit bow waves; BMTC low-floor Volvo buses prohibited (>25–35 cm).';
    } else {
      busAdvisory = 'Impassable. Water exceeds safe heavy-vehicle air-intake/undercarriage limit; suspend BMTC and freight movement.';
    }

    return [
      {
        id: 'two-wheelers',
        category: 'two-wheelers',
        vehicle: 'Two-Wheelers (Scooters/Motorcycles)',
        intakeLimitCm: 15,
        cautionLimitCm: 20,
        status: twoWheelerStatus,
        passable: twoWheelerStatus === 'PASSABLE',
        statusColor: statusToColor(twoWheelerStatus),
        advisory: twoWheelerStatus === 'PASSABLE'
          ? 'Passable. Watch for slick surfaces and hidden road craters.'
          : twoWheelerStatus === 'CAUTION'
          ? 'Caution: silencer backflow & pothole instability risk above 15 cm.'
          : 'Impassable (>20 cm). Engine hydrolock and rider sweep hazard.'
      },
      {
        id: 'sedans',
        category: 'sedans',
        vehicle: 'Sedans & Hatchbacks',
        intakeLimitCm: 20,
        cautionLimitCm: 30,
        status: sedanStatus,
        passable: sedanStatus === 'PASSABLE',
        statusColor: statusToColor(sedanStatus),
        advisory: sedanStatus === 'PASSABLE'
          ? 'Passable. Maintain steady low speed to prevent bow wave splash.'
          : sedanStatus === 'CAUTION'
          ? 'Caution: water approaching door sill/intake. Avoid entering deep troughs.'
          : 'Impassable (>30 cm). High risk of engine hydrolock, electrical short, and vehicle floatation.'
      },
      {
        id: 'SUVs',
        category: 'SUVs',
        vehicle: 'SUVs & High-Clearance Crossovers',
        intakeLimitCm: 40,
        cautionLimitCm: 60,
        status: suvStatus,
        passable: suvStatus === 'PASSABLE',
        statusColor: statusToColor(suvStatus),
        advisory: suvStatus === 'PASSABLE'
          ? 'Passable with adequate axle clearance.'
          : suvStatus === 'CAUTION'
          ? 'Caution: engage low gear with steady throttle; avoid underpass dips.'
          : 'Impassable (>60 cm). Buoyancy/sweep threshold reached; do not attempt crossing.'
      },
      {
        id: 'buses/trucks',
        category: 'buses/trucks',
        vehicle: 'Buses & Heavy Trucks',
        intakeLimitCm: 50,
        cautionLimitCm: 80,
        status: busStatus,
        passable: busStatus === 'PASSABLE',
        statusColor: statusToColor(busStatus),
        advisory: busAdvisory
      }
    ];
  }

  function getVehicleDisplayMeta(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const probe = `${raw.id || ''} ${raw.category || ''} ${raw.vehicle || ''}`.toLowerCase();

    let canonicalId = 'sedans';
    let defaultLabel = 'Sedans & Hatchbacks';
    let defaultIntake = 20;
    let defaultCaution = 30;

    if (probe.includes('two-wheel') || probe.includes('2-wheel') || probe.includes('scooter') || probe.includes('bike')) {
      canonicalId = 'two-wheelers';
      defaultLabel = 'Two-Wheelers (Scooters/Motorcycles)';
      defaultIntake = 15;
      defaultCaution = 20;
    } else if (probe.includes('suv') || probe.includes('crossover')) {
      canonicalId = 'SUVs';
      defaultLabel = 'SUVs & High-Clearance Crossovers';
      defaultIntake = 40;
      defaultCaution = 60;
    } else if (probe.includes('bus') || probe.includes('truck') || probe.includes('heavy')) {
      canonicalId = 'buses/trucks';
      defaultLabel = 'Buses & Heavy Commercial Trucks';
      defaultIntake = 50;
      defaultCaution = 80;
    }

    const rawStatus = toNonEmptyString(raw.status, 'CAUTION').toUpperCase();
    const status = rawStatus === 'PASSABLE' || rawStatus === 'CAUTION' || rawStatus === 'IMPASSABLE'
      ? rawStatus
      : (raw.passable === true ? 'PASSABLE' : 'CAUTION');

    const statusColor = toNonEmptyString(raw.statusColor, (
      status === 'PASSABLE' ? '#10b981' : status === 'CAUTION' ? '#f59e0b' : '#ef4444'
    ));

    const parsedIntake = toFiniteNumber(raw.intakeLimitCm);
    const intakeLimitCm = parsedIntake !== null && parsedIntake > 0 ? parsedIntake : defaultIntake;
    const parsedCaution = toFiniteNumber(raw.cautionLimitCm);
    const cautionLimitCm = parsedCaution !== null
      ? Math.max(0, parsedCaution)
      : (raw.cautionLimitCm === null ? null : defaultCaution);

    return {
      id: canonicalId,
      category: toNonEmptyString(raw.category, canonicalId),
      vehicle: toNonEmptyString(raw.vehicle, defaultLabel),
      intakeLimitCm,
      cautionLimitCm,
      status,
      passable: typeof raw.passable === 'boolean' ? raw.passable : status === 'PASSABLE',
      statusColor,
      advisory: toNonEmptyString(raw.advisory, '')
    };
  }

  function normalizeHealthResponse(raw) {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const ollama = data.ollama && typeof data.ollama === 'object' && !Array.isArray(data.ollama)
      ? data.ollama
      : {};
    const models = Array.isArray(ollama.models)
      ? ollama.models.map((m) => (typeof m === 'string' ? m.trim() : toNonEmptyString(m && (m.name || m.model), ''))).filter(Boolean)
      : [];

    const ollamaOnline = Boolean(ollama.online);
    const heuristicFallbackReady = data.heuristicFallbackReady !== false;
    const parsedPort = toFiniteNumber(data.port);

    return {
      status: toNonEmptyString(data.status, 'ok'),
      service: toNonEmptyString(data.service, 'hydrowatch-analyzer'),
      port: parsedPort !== null && parsedPort >= 0 ? parsedPort : 3000,
      ollama: {
        online: ollamaOnline,
        activeVisionModel: toNonEmptyString(ollama.activeVisionModel, null),
        models,
        reason: toNonEmptyString(ollama.reason, toNonEmptyString(ollama.error, null))
      },
      heuristicFallbackReady,
      timestamp: toNonEmptyString(data.timestamp, new Date().toISOString())
    };
  }

  function normalizeModelsResponse(raw) {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const installedModels = Array.isArray(data.installedModels)
      ? data.installedModels
        .map((m) => (typeof m === 'string' ? m.trim() : toNonEmptyString(m && (m.name || m.model), '')))
        .filter(Boolean)
      : [];

    const anchorsInput = data.referenceAnchors;
    const referenceAnchors = [];

    if (Array.isArray(anchorsInput)) {
      for (const item of anchorsInput) {
        if (!item || typeof item !== 'object') continue;
        const key = toNonEmptyString(item.key, toNonEmptyString(item.id, ''));
        if (!key) continue;
        const rawHeight = toFiniteNumber(item.typicalHeightCm ?? item.typicalBaselineCm ?? item.heightCm ?? item.cm);
        const height = rawHeight !== null ? Math.max(0, rawHeight) : null;
        referenceAnchors.push({
          key,
          name: toNonEmptyString(item.name, key),
          typicalHeightCm: height,
          description: toNonEmptyString(item.description, '')
        });
      }
    } else if (anchorsInput && typeof anchorsInput === 'object') {
      for (const [key, item] of Object.entries(anchorsInput)) {
        if (!item || typeof item !== 'object') continue;
        const rawHeight = toFiniteNumber(item.typicalHeightCm ?? item.typicalBaselineCm ?? item.heightCm ?? item.cm);
        const height = rawHeight !== null ? Math.max(0, rawHeight) : null;
        referenceAnchors.push({
          key,
          name: toNonEmptyString(item.name, key),
          typicalHeightCm: height,
          description: toNonEmptyString(item.description, '')
        });
      }
    }

    return {
      defaultVisionModel: toNonEmptyString(data.defaultVisionModel, 'qwen3.5:4b'),
      ollamaOnline: Boolean(data.ollamaOnline),
      installedModels,
      fallbackEngine: toNonEmptyString(data.fallbackEngine, 'deterministic-reference-calibration-v1'),
      referenceAnchors: referenceAnchors.length > 0 ? referenceAnchors : FALLBACK_ANCHORS.slice()
    };
  }

  function normalizeSamplesResponse(raw) {
    const list = Array.isArray(raw)
      ? raw
      : (raw && Array.isArray(raw.samples) ? raw.samples : []);

    return list
      .filter((s) => s && typeof s === 'object' && typeof s.id === 'string' && s.id.trim())
      .map((s) => {
        const id = s.id.trim();
        return {
          id,
          name: toNonEmptyString(s.name, id),
          location: toNonEmptyString(s.location, ''),
          ward: toNonEmptyString(s.ward, ''),
          coordinates: s.coordinates && typeof s.coordinates === 'object' ? s.coordinates : null,
          imageUrl: toNonEmptyString(s.imageUrl, `/samples/${id}.jpg`),
          expectedSeverity: toNonEmptyString(s.expectedSeverity, 'Moderate'),
          defaultAnchor: toNonEmptyString(s.defaultAnchor, null),
          summary: toNonEmptyString(s.summary, ''),
          attribution: formatSampleAttribution(s.attribution)
        };
      });
  }

  function normalizeAnalysisResponse(raw) {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const rawDepthNum = toFiniteNumber(data.depthCm);
    const rawDepthCm = rawDepthNum !== null && rawDepthNum >= 0 ? rawDepthNum : 0;
    const depthCm = Math.round(rawDepthCm * 10) / 10;

    const rawInchesNum = toFiniteNumber(data.depthInches);
    const depthInches = rawInchesNum !== null && rawInchesNum >= 0
      ? Number(rawInchesNum.toFixed(1))
      : Number((rawDepthCm / 2.54).toFixed(1));

    const fallbackSev = getSeverityFromDepth(rawDepthCm);
    const rawSev = data.severity && typeof data.severity === 'object' && !Array.isArray(data.severity)
      ? data.severity
      : {};
    const parsedTier = toFiniteNumber(rawSev.tier);
    const tier = parsedTier !== null
      ? clamp(Math.round(parsedTier), 1, 4)
      : resolveSeverityTier(typeof rawSev.level === 'string' ? rawSev.level : '', rawDepthCm);
    const tierPreset = SEVERITY_TIERS[tier] || fallbackSev;
    const rawSevLevel = toNonEmptyString(rawSev.level, '');

    const severity = {
      level: rawSevLevel || tierPreset.level,
      tier,
      color: toNonEmptyString(rawSev.color, tierPreset.color),
      bgBadge: toNonEmptyString(rawSev.bgBadge, tierPreset.bgBadge),
      statusText: toNonEmptyString(rawSev.statusText, tierPreset.statusText),
      description: toNonEmptyString(rawSev.description, tierPreset.description)
    };

    const rawVehicles = Array.isArray(data.vehicleClearance) ? data.vehicleClearance : [];
    const normalizedVehicles = rawVehicles.length > 0
      ? rawVehicles.map(getVehicleDisplayMeta)
      : synthesizeVehicleClearance(rawDepthCm);
    normalizedVehicles.sort((a, b) => {
      const ia = VEHICLE_ORDER.indexOf(a.id);
      const ib = VEHICLE_ORDER.indexOf(b.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    const rawHazards = Array.isArray(data.secondaryHazards) ? data.secondaryHazards : [];
    const secondaryHazards = rawHazards
      .map((h) => {
        if (typeof h === 'string') return h.trim();
        if (h && typeof h === 'object' && !Array.isArray(h)) {
          return toNonEmptyString(h.label, toNonEmptyString(h.name, toNonEmptyString(h.description, toNonEmptyString(h.type, ''))));
        }
        return '';
      })
      .filter(Boolean);

    let detectedAnchor = null;
    if (data.detectedAnchor && typeof data.detectedAnchor === 'object' && !Array.isArray(data.detectedAnchor)) {
      const baselineNum = toFiniteNumber(
        data.detectedAnchor.typicalBaselineCm ?? data.detectedAnchor.typicalHeightCm
      );
      const ratioNum = toFiniteNumber(data.detectedAnchor.submersionRatio);
      const anchorKey = toNonEmptyString(data.detectedAnchor.key, 'unknown');
      detectedAnchor = {
        key: anchorKey,
        name: toNonEmptyString(data.detectedAnchor.name, anchorKey === 'unknown' ? 'Reference Anchor' : anchorKey),
        typicalBaselineCm: baselineNum !== null && baselineNum > 0 ? baselineNum : null,
        submersionRatio: ratioNum !== null ? clamp(ratioNum, 0.1, 1.5) : 1.0
      };
    }

    let referenceObjects = Array.isArray(data.referenceObjects)
      ? data.referenceObjects
        .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
        .map((r, idx) => {
          const estDepthNum = toFiniteNumber(r.estimatedDepthCm ?? r.depthCm);
          const refSubmersionNum = toFiniteNumber(r.submersionRatio);
          const refConfNum = toFiniteNumber(r.confidence);
          const refKey = toNonEmptyString(r.key, 'reference');
          return {
            id: toNonEmptyString(r.id, toNonEmptyString(r.boxId, `ref-${idx + 1}`)),
            key: refKey,
            name: toNonEmptyString(r.name, toNonEmptyString(r.label, refKey === 'reference' ? 'Reference Object' : refKey)),
            estimatedDepthCm: estDepthNum !== null ? Math.max(0, estDepthNum) : depthCm,
            submersionRatio: refSubmersionNum !== null ? clamp(refSubmersionNum, 0.1, 1.5) : null,
            confidence: refConfNum !== null ? clamp(refConfNum, 0, 1) : null,
            bbox: r.bbox && typeof r.bbox === 'object' && !Array.isArray(r.bbox) ? r.bbox : null
          };
        })
      : [];

    if (referenceObjects.length === 0 && detectedAnchor) {
      referenceObjects = [{
        id: 'ref-1',
        key: detectedAnchor.key,
        name: detectedAnchor.name,
        estimatedDepthCm: depthCm,
        submersionRatio: detectedAnchor.submersionRatio,
        confidence: null,
        bbox: null
      }];
    }

    const rawAdvisories = Array.isArray(data.advisories) ? data.advisories : [];
    let advisories = rawAdvisories
      .map((a) => {
        if (typeof a === 'string') {
          const text = a.trim();
          return text ? { audience: 'Commuters & Ops', priority: tier >= 3 ? 'HIGH' : 'MEDIUM', text } : null;
        }
        if (a && typeof a === 'object' && !Array.isArray(a)) {
          const text = toNonEmptyString(a.text, '');
          if (!text) return null;
          return {
            audience: toNonEmptyString(a.audience, 'General Public'),
            priority: toNonEmptyString(a.priority, tier >= 4 ? 'CRITICAL' : tier === 3 ? 'HIGH' : 'MEDIUM').toUpperCase(),
            text
          };
        }
        return null;
      })
      .filter(Boolean);

    if (advisories.length === 0) {
      advisories = [
        {
          audience: 'Commuters',
          priority: tier >= 4 ? 'CRITICAL' : tier === 3 ? 'HIGH' : tier === 2 ? 'MEDIUM' : 'LOW',
          text: severity.description
        }
      ];
      if (secondaryHazards.length > 0) {
        advisories.push({
          audience: 'BBMP Field Ops',
          priority: tier >= 3 ? 'HIGH' : 'MEDIUM',
          text: `Monitor secondary hazards: ${secondaryHazards.slice(0, 2).join('; ')}.`
        });
      }
    }

    const rawOverlay = data.overlayMarkers && typeof data.overlayMarkers === 'object' && !Array.isArray(data.overlayMarkers)
      ? data.overlayMarkers
      : null;

    const rawWaterLine = rawOverlay ? toFiniteNumber(rawOverlay.waterLineYPercent) : null;
    const waterLineYPercent = rawWaterLine !== null ? clamp(rawWaterLine, 0, 100) : null;

    const defaultWaterLineLabel = waterLineYPercent !== null
      ? `Est. Water Surface (~${depthCm} cm / ${depthInches} in)`
      : null;
    const waterLineLabel = rawOverlay
      ? toNonEmptyString(rawOverlay.waterLineLabel, defaultWaterLineLabel)
      : defaultWaterLineLabel;

    const rawBoxes = rawOverlay && Array.isArray(rawOverlay.boundingBoxes)
      ? rawOverlay.boundingBoxes
      : [];

    const boundingBoxes = rawBoxes
      .filter((b) => b && typeof b === 'object' && !Array.isArray(b))
      .map((b, idx) => {
        const rawType = toNonEmptyString(b.type, 'reference').toLowerCase();
        const type = rawType === 'hazard' || rawType === 'vehicle' || rawType === 'reference'
          ? rawType
          : 'reference';
        const rawX = toFiniteNumber(b.xPercent);
        const rawY = toFiniteNumber(b.yPercent);
        const rawW = toFiniteNumber(b.widthPercent);
        const rawH = toFiniteNumber(b.heightPercent);
        const rawConf = toFiniteNumber(b.confidence);
        const xPercent = clamp(rawX !== null ? rawX : 10, 0, 98);
        const yPercent = clamp(rawY !== null ? rawY : 10, 0, 98);
        const widthPercent = clamp(rawW !== null ? rawW : 15, 2, Math.max(2, 100 - xPercent));
        const heightPercent = clamp(rawH !== null ? rawH : 15, 2, Math.max(2, 100 - yPercent));

        return {
          id: toNonEmptyString(b.id, `${type}-${idx + 1}`),
          type,
          label: toNonEmptyString(b.label, toNonEmptyString(b.name, type.toUpperCase())),
          xPercent,
          yPercent,
          widthPercent,
          heightPercent,
          color: toNonEmptyString(b.color, BOX_TYPE_COLORS[type] || BOX_TYPE_COLORS.reference),
          confidence: rawConf !== null ? clamp(rawConf, 0, 1) : null
        };
      });

    const fallbackUsed = Boolean(data.fallbackUsed);
    const analysisSource = toNonEmptyString(
      data.analysisSource,
      fallbackUsed ? 'deterministic-heuristic' : 'ollama-qwen3.5:4b'
    );

    return {
      ok: data.ok !== false,
      analysisSource,
      fallbackUsed,
      fallbackReason: toNonEmptyString(data.fallbackReason, null),
      model: toNonEmptyString(data.model, 'qwen3.5:4b'),
      sampleId: toNonEmptyString(data.sampleId, null),
      depthCm,
      depthInches,
      severity,
      detectedAnchor,
      referenceObjects,
      vehicleClearance: normalizedVehicles,
      secondaryHazards,
      advisories,
      overlayMarkers: {
        waterLineYPercent,
        waterLineLabel,
        boundingBoxes
      },
      visualObservations: toNonEmptyString(data.visualObservations, ''),
      timestamp: toNonEmptyString(data.timestamp, new Date().toISOString())
    };
  }

  // --- API Client ---
  async function requestJson(url, options, fetchImpl) {
    const fetchFn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) {
      return { ok: false, status: 0, error: 'Fetch API is unavailable in this environment.' };
    }

    const opts = options || {};
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_API_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;

    const externalSignal = opts.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        return { ok: false, status: 0, aborted: true, error: 'Request aborted.' };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchFn(url, {
        method: opts.method || 'GET',
        headers: opts.headers,
        body: opts.body,
        signal: controller.signal
      });

      let parsed = null;
      let jsonInvalid = false;
      const text = await response.text();
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch (_parseErr) {
          jsonInvalid = true;
          parsed = { rawText: text };
        }
      } else {
        jsonInvalid = true;
      }

      if (!response.ok) {
        const msg = (parsed && (parsed.error || parsed.message)) || `HTTP ${response.status} error`;
        return { ok: false, status: response.status, error: msg, data: parsed };
      }

      if (jsonInvalid || parsed === null || typeof parsed !== 'object') {
        return {
          ok: false,
          status: response.status || 502,
          error: 'Invalid JSON response from server.',
          data: parsed
        };
      }

      return { ok: true, status: response.status, data: parsed };
    } catch (err) {
      if (err && err.name === 'AbortError' && !timedOut) {
        return { ok: false, status: 0, aborted: true, error: 'Request aborted.' };
      }
      if (timedOut) {
        return {
          ok: false,
          status: 408,
          error: `Request timed out after ${Math.round(timeoutMs / 1000)}s.`
        };
      }
      return {
        ok: false,
        status: 0,
        error: err && err.message ? err.message : 'Network error connecting to HydroWatch server.'
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async function fetchHealth(opts) {
    const o = opts || {};
    const res = await requestJson('/api/health', { signal: o.signal, timeoutMs: o.timeoutMs || 6000 }, o.fetchImpl);
    if (!res.ok) return res;
    return { ok: true, status: res.status, data: normalizeHealthResponse(res.data) };
  }

  async function fetchModels(opts) {
    const o = opts || {};
    const res = await requestJson('/api/models', { signal: o.signal, timeoutMs: o.timeoutMs || 6000 }, o.fetchImpl);
    if (!res.ok) return res;
    return { ok: true, status: res.status, data: normalizeModelsResponse(res.data) };
  }

  async function fetchSamples(opts) {
    const o = opts || {};
    const res = await requestJson('/api/samples', { signal: o.signal, timeoutMs: o.timeoutMs || 8000 }, o.fetchImpl);
    if (!res.ok) return res;
    return { ok: true, status: res.status, data: normalizeSamplesResponse(res.data) };
  }

  async function analyzeImage(payload, opts) {
    const o = opts || {};
    const bodyObj = payload && typeof payload === 'object' ? payload : {};
    if (!bodyObj.sampleId && !bodyObj.image) {
      return {
        ok: false,
        status: 400,
        error: 'Either a Bengaluru sampleId or an uploaded image is required.'
      };
    }

    const bodyStr = JSON.stringify(bodyObj);
    const payloadBytes = estimatePayloadBytes(bodyStr);
    if (payloadBytes > SAFE_IMAGE_PAYLOAD_BYTES) {
      const mb = (payloadBytes / (1024 * 1024)).toFixed(1);
      return {
        ok: false,
        status: 413,
        error: `Encoded image payload (${mb} MB) exceeds the 15 MB server JSON limit. Please use a smaller image.`
      };
    }

    const res = await requestJson(
      '/api/analyze-image',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        signal: o.signal,
        timeoutMs: o.timeoutMs || ANALYZE_TIMEOUT_MS
      },
      o.fetchImpl
    );

    if (!res.ok) return res;
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      return {
        ok: false,
        status: res.status || 502,
        error: 'Invalid JSON analysis response from server.',
        data: res.data
      };
    }
    if (res.data.ok === false) {
      return {
        ok: false,
        status: res.status || 500,
        error: res.data.error || res.data.message || 'Analysis failed.',
        data: res.data
      };
    }
    return { ok: true, status: res.status, data: normalizeAnalysisResponse(res.data) };
  }

  // --- File Validation ---
  function validateImageFile(file) {
    if (!file) {
      return { valid: false, error: 'No file selected.' };
    }
    const name = String(file.name || '');
    const type = String(file.type || '').toLowerCase();

    if (type === 'image/svg+xml' || /\.svg$/i.test(name)) {
      return {
        valid: false,
        error: 'Unsupported file type (SVG). Please upload a JPEG, PNG, or WebP flood photo.'
      };
    }

    const isAllowedMime = type.startsWith('image/');
    const isAllowedExt = /\.(jpe?g|png|webp|gif|bmp)$/i.test(name);

    if (!isAllowedMime && !isAllowedExt) {
      return {
        valid: false,
        error: 'Unsupported file type. Please upload a JPEG, PNG, or WebP flood photo.'
      };
    }

    if (Number.isFinite(file.size) && file.size > 25 * 1024 * 1024) {
      return {
        valid: false,
        error: 'File exceeds 25 MB maximum upload size. Please choose a smaller photo.'
      };
    }

    return { valid: true };
  }

  // --- Canvas Geometry, Overlay & Hit-Testing ---
  function fitCanvasDimensions(imgWidth, imgHeight, availWidth, maxHeight) {
    const parsedW = toFiniteNumber(imgWidth);
    const parsedH = toFiniteNumber(imgHeight);
    const parsedAvailW = toFiniteNumber(availWidth);
    const parsedMaxH = toFiniteNumber(maxHeight);

    const safeW = parsedW !== null && parsedW > 0 ? parsedW : 800;
    const safeH = parsedH !== null && parsedH > 0 ? parsedH : 600;
    const aspect = safeW / safeH;

    const boundW = Math.max(240, parsedAvailW !== null && parsedAvailW > 0 ? parsedAvailW : 640);
    const boundH = Math.max(180, parsedMaxH !== null && parsedMaxH > 0 ? parsedMaxH : 520);

    let displayW = boundW;
    let displayH = displayW / aspect;
    if (displayH > boundH) {
      displayH = boundH;
      displayW = displayH * aspect;
    }

    return {
      displayW: Math.max(1, Math.round(displayW)),
      displayH: Math.max(1, Math.round(displayH))
    };
  }

  function clientPointToPercent(rect, clientX, clientY) {
    if (!rect || !rect.width || !rect.height) {
      return { xPercent: 0, yPercent: 0, px: 0, py: 0 };
    }
    const px = clamp(clientX - rect.left, 0, rect.width);
    const py = clamp(clientY - rect.top, 0, rect.height);
    return {
      xPercent: (px / rect.width) * 100,
      yPercent: (py / rect.height) * 100,
      px,
      py
    };
  }

  function hitTestBoundingBox(xPercent, yPercent, boxes, layers) {
    if (!Array.isArray(boxes) || boxes.length === 0) return null;
    const activeLayers = layers || { reference: true, hazard: true, vehicle: true };
    const candidates = boxes
      .filter((box) => box && activeLayers[box.type] !== false)
      .filter((box) => (
        xPercent >= box.xPercent &&
        xPercent <= box.xPercent + box.widthPercent &&
        yPercent >= box.yPercent &&
        yPercent <= box.yPercent + box.heightPercent
      ));

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (a.widthPercent * a.heightPercent) - (b.widthPercent * b.heightPercent));
    return candidates[0];
  }

  function hexToRgba(hex, alpha) {
    if (typeof hex !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
      return `rgba(56, 189, 248, ${alpha})`;
    }
    let clean = hex.slice(1);
    if (clean.length === 3) {
      clean = clean.split('').map((c) => c + c).join('');
    }
    const num = parseInt(clean, 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function rectsOverlap(a, b) {
    return !(
      a.x + a.w <= b.x ||
      b.x + b.w <= a.x ||
      a.y + a.h <= b.y ||
      b.y + b.h <= a.y
    );
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    if (!ctx || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return false;
    }
    const rawR = toFiniteNumber(r);
    const radius = Math.max(0, Math.min(rawR !== null ? rawR : 0, w / 2, h / 2));
    if (typeof ctx.roundRect === 'function') {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      return true;
    }
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
    return true;
  }

  function renderCanvasOverlay(canvas, ctx, imageEl, analysis, uiState) {
    if (!canvas || !ctx) {
      return { renderedBoxes: [], waterPillRect: null };
    }

    const opts = uiState || {};
    const parsedDisplayW = toFiniteNumber(opts.displayW);
    const parsedCanvasW = toFiniteNumber(canvas.width);
    const parsedDisplayH = toFiniteNumber(opts.displayH);
    const parsedCanvasH = toFiniteNumber(canvas.height);
    const displayW = Math.max(1, parsedDisplayW !== null && parsedDisplayW > 0 ? parsedDisplayW : (parsedCanvasW !== null && parsedCanvasW > 0 ? parsedCanvasW : 640));
    const displayH = Math.max(1, parsedDisplayH !== null && parsedDisplayH > 0 ? parsedDisplayH : (parsedCanvasH !== null && parsedCanvasH > 0 ? parsedCanvasH : 400));
    const layers = Object.assign({ water: true, reference: true, hazard: true, vehicle: true }, opts.layers || {});
    const hoveredBoxId = opts.hoveredBoxId || null;
    const selectedBoxId = opts.selectedBoxId || null;
    const wavePhase = toFiniteNumber(opts.wavePhase) || 0;

    ctx.clearRect(0, 0, displayW, displayH);

    if (imageEl) {
      ctx.drawImage(imageEl, 0, 0, displayW, displayH);
    }

    if (!analysis) {
      return { renderedBoxes: [], waterPillRect: null };
    }

    const overlay = analysis.overlayMarkers || {};
    const occupiedRects = [];
    let waterPillRect = null;

    // Stage 2 & 3: Water mask + glowing dashed water-line + depth pill
    const waterPctNum = toFiniteNumber(overlay.waterLineYPercent);
    const hasValidWaterLine = waterPctNum !== null;

    if (layers.water && hasValidWaterLine) {
      const pct = clamp(waterPctNum, 0, 100);
      const waterY = (pct / 100) * displayH;

      if (pct < 100) {
        ctx.save();
        if (typeof ctx.createLinearGradient === 'function') {
          const grad = ctx.createLinearGradient(0, waterY, 0, displayH);
          grad.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
          grad.addColorStop(0.35, 'rgba(14, 165, 233, 0.30)');
          grad.addColorStop(1, 'rgba(3, 105, 161, 0.44)');
          ctx.fillStyle = grad;
        } else {
          ctx.fillStyle = 'rgba(14, 165, 233, 0.30)';
        }

        if (wavePhase !== 0 && typeof ctx.beginPath === 'function' && typeof ctx.clip === 'function') {
          ctx.beginPath();
          ctx.moveTo(0, waterY);
          const step = Math.max(12, Math.round(displayW / 32));
          for (let x = 0; x <= displayW; x += step) {
            const wy = clamp(waterY + Math.sin(x * 0.035 + wavePhase) * 2.2, 0, displayH);
            ctx.lineTo(x, wy);
          }
          ctx.lineTo(displayW, displayH);
          ctx.lineTo(0, displayH);
          ctx.closePath();
          ctx.clip();
        }

        ctx.fillRect(0, waterY, displayW, displayH - waterY);
        ctx.restore();
      }

      // Dashed glowing water-line
      const padY = Math.min(2, displayH / 2);
      const lineY = clamp(waterY, padY, Math.max(padY, displayH - padY));
      ctx.save();
      ctx.shadowColor = '#38bdf8';
      ctx.shadowBlur = 10;
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
      ctx.lineWidth = 2.5;
      if (typeof ctx.setLineDash === 'function') {
        ctx.setLineDash([10, 6]);
      }
      ctx.beginPath();
      ctx.moveTo(0, lineY);
      ctx.lineTo(displayW, lineY);
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.strokeStyle = '#e0f2fe';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(0, lineY);
      ctx.lineTo(displayW, lineY);
      ctx.stroke();
      ctx.restore();

      // Depth pill label (flips below line if near top edge; skipped on extreme narrow/short strips)
      if (displayW >= 24 && displayH >= 24) {
        const labelText = overlay.waterLineLabel || `Est. Water Surface (~${analysis.depthCm} cm / ${analysis.depthInches} in)`;
        ctx.save();
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Consolas, monospace';
        const measuredW = typeof ctx.measureText === 'function' ? ctx.measureText(labelText).width : labelText.length * 6.6;
        const pillW = Math.max(1, Math.min(displayW - 16, Math.round(measuredW + 18)));
        const pillH = Math.min(22, Math.max(12, displayH - 8));
        const pillX = Math.min(12, Math.max(2, displayW - pillW - 2));
        const preferAboveY = lineY - pillH - 6;
        const maxPillY = Math.max(4, displayH - pillH - 4);
        const pillY = preferAboveY >= 4
          ? Math.min(preferAboveY, maxPillY)
          : clamp(lineY + 8, 4, maxPillY);

        ctx.fillStyle = 'rgba(9, 16, 29, 0.90)';
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1;
        if (drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, 5)) {
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#f0f9ff';
          ctx.textBaseline = 'middle';
          ctx.fillText(labelText, pillX + 9, pillY + pillH / 2 + 0.5);
          waterPillRect = { x: pillX, y: pillY, w: pillW, h: pillH };
          occupiedRects.push(waterPillRect);
        }
        ctx.restore();
      }
    }

    // Stage 4 & 5: Type-coded bounding boxes + collision-avoidant label badges
    const boxes = Array.isArray(overlay.boundingBoxes) ? overlay.boundingBoxes : [];
    const visibleBoxes = boxes.filter((box) => box && layers[box.type] !== false);
    const hasAnyActive = Boolean(hoveredBoxId || selectedBoxId);
    const renderedBoxes = [];

    for (const box of visibleBoxes) {
      const bx = clamp((box.xPercent / 100) * displayW, 0, Math.max(0, displayW - 10));
      const by = clamp((box.yPercent / 100) * displayH, 0, Math.max(0, displayH - 10));
      const bw = clamp((box.widthPercent / 100) * displayW, Math.min(10, displayW), Math.max(1, displayW - bx));
      const bh = clamp((box.heightPercent / 100) * displayH, Math.min(10, displayH), Math.max(1, displayH - by));
      const color = box.color || BOX_TYPE_COLORS[box.type] || BOX_TYPE_COLORS.reference;
      const isActive = box.id === hoveredBoxId || box.id === selectedBoxId;

      ctx.save();
      if (hasAnyActive && !isActive) {
        ctx.globalAlpha = 0.55;
      }

      ctx.fillStyle = hexToRgba(color, isActive ? 0.24 : 0.08);
      ctx.fillRect(bx, by, bw, bh);

      ctx.strokeStyle = color;
      ctx.lineWidth = isActive ? 2.5 : 1.3;
      if (isActive) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 10;
      }
      ctx.strokeRect(bx, by, bw, bh);
      ctx.shadowBlur = 0;

      // 4 L-shaped corner brackets
      const bracketLen = Math.min(Math.max(1, Math.min(14, bw * 0.22, bh * 0.22)), bw / 2, bh / 2);
      ctx.lineWidth = isActive ? 3 : 2;
      ctx.beginPath();
      // Top-left
      ctx.moveTo(bx, by + bracketLen);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + bracketLen, by);
      // Top-right
      ctx.moveTo(bx + bw - bracketLen, by);
      ctx.lineTo(bx + bw, by);
      ctx.lineTo(bx + bw, by + bracketLen);
      // Bottom-right
      ctx.moveTo(bx + bw, by + bh - bracketLen);
      ctx.lineTo(bx + bw, by + bh);
      ctx.lineTo(bx + bw - bracketLen, by + bh);
      // Bottom-left
      ctx.moveTo(bx + bracketLen, by + bh);
      ctx.lineTo(bx, by + bh);
      ctx.lineTo(bx, by + bh - bracketLen);
      ctx.stroke();

      // Label badge placement (skipped on extreme narrow/short strips)
      if (displayW >= 24 && displayH >= 24) {
        const rawLabel = String(box.label || box.type);
        const label = rawLabel.length > 28 ? `${rawLabel.slice(0, 26)}..` : rawLabel;
        ctx.font = '600 11px system-ui, -apple-system, sans-serif';
        const textW = typeof ctx.measureText === 'function' ? ctx.measureText(label).width : label.length * 6.5;
        const badgeW = Math.max(1, Math.min(displayW - 8, Math.round(textW + 16)));
        const badgeH = Math.min(19, Math.max(10, displayH - 8));
        const maxBadgeX = Math.max(4, displayW - badgeW - 4);
        const maxBadgeY = Math.max(4, displayH - badgeH - 4);

        const candidates = [
          { x: bx, y: by - badgeH - 4 },
          { x: bx + 4, y: by + 4 },
          { x: bx, y: by + bh + 4 },
          { x: bx + 4, y: by + bh - badgeH - 4 }
        ];

        let chosen = null;
        for (const c of candidates) {
          const clamped = {
            x: clamp(c.x, 4, maxBadgeX),
            y: clamp(c.y, 4, maxBadgeY),
            w: badgeW,
            h: badgeH
          };
          if (!occupiedRects.some((occ) => rectsOverlap(clamped, occ))) {
            chosen = clamped;
            break;
          }
        }

        if (!chosen) {
          let nudged = {
            x: clamp(bx, 4, maxBadgeX),
            y: clamp(by + 4, 4, maxBadgeY),
            w: badgeW,
            h: badgeH
          };
          for (let step = 0; step < 4; step += 1) {
            if (!occupiedRects.some((occ) => rectsOverlap(nudged, occ))) break;
            nudged = {
              x: nudged.x,
              y: clamp(nudged.y + badgeH + 3, 4, maxBadgeY),
              w: badgeW,
              h: badgeH
            };
          }
          chosen = nudged;
        }

        occupiedRects.push(chosen);
        ctx.fillStyle = 'rgba(9, 16, 29, 0.90)';
        if (drawRoundedRectPath(ctx, chosen.x, chosen.y, chosen.w, chosen.h, 4)) {
          ctx.fill();
          ctx.fillStyle = color;
          ctx.fillRect(chosen.x, chosen.y, Math.min(3, chosen.w), chosen.h);

          ctx.fillStyle = '#f8fafc';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, chosen.x + 8, chosen.y + chosen.h / 2 + 0.5);
        }
      }

      ctx.restore();
      renderedBoxes.push({ box, bx, by, bw, bh });
    }

    return { renderedBoxes, waterPillRect };
  }

  // --- Browser DOM Controller ---
  function initApp() {
    const els = {
      engineStatusPill: document.getElementById('engine-status-pill'),
      activeModelPill: document.getElementById('active-model-pill'),
      lastPollReadout: document.getElementById('last-poll-readout'),
      refreshHealthBtn: document.getElementById('refresh-health-btn'),

      globalAlert: document.getElementById('global-alert'),
      globalAlertMessage: document.getElementById('global-alert-message'),
      alertRetryBtn: document.getElementById('alert-retry-btn'),
      alertHeuristicBtn: document.getElementById('alert-heuristic-btn'),
      alertDismissBtn: document.getElementById('alert-dismiss-btn'),

      presetGrid: document.getElementById('preset-grid'),
      presetsStatusHint: document.getElementById('presets-status-hint'),
      dropzone: document.getElementById('dropzone'),
      fileInput: document.getElementById('file-input'),
      anchorHintSelect: document.getElementById('anchor-hint-select'),
      engineModeSelect: document.getElementById('engine-mode-select'),
      geminiKeyGroup: document.getElementById('gemini-key-group'),
      geminiApiKeyInput: document.getElementById('gemini-api-key-input'),
      forceHeuristicToggle: document.getElementById('force-heuristic-toggle'),
      settingsDirtyBadge: document.getElementById('settings-dirty-badge'),
      reanalyzeBtn: document.getElementById('reanalyze-btn'),
      clearBtn: document.getElementById('clear-btn'),

      activeSourceCaption: document.getElementById('active-source-caption'),
      layerWater: document.getElementById('layer-water'),
      layerReference: document.getElementById('layer-reference'),
      layerHazard: document.getElementById('layer-hazard'),
      layerVehicle: document.getElementById('layer-vehicle'),
      countReference: document.getElementById('count-reference'),
      countHazard: document.getElementById('count-hazard'),
      countVehicle: document.getElementById('count-vehicle'),

      canvasStage: document.getElementById('canvas-stage'),
      canvasEmptyState: document.getElementById('canvas-empty-state'),
      floodCanvas: document.getElementById('flood-canvas'),
      canvasTooltip: document.getElementById('canvas-tooltip'),
      canvasLoading: document.getElementById('canvas-loading'),
      loadingStageText: document.getElementById('loading-stage-text'),
      loadingSubtext: document.getElementById('loading-subtext'),
      abortToHeuristicBtn: document.getElementById('abort-to-heuristic-btn'),
      spatialNote: document.getElementById('spatial-note'),

      analysisSourceBadge: document.getElementById('analysis-source-badge'),
      fallbackReasonPill: document.getElementById('fallback-reason-pill'),
      analysisTimestamp: document.getElementById('analysis-timestamp'),
      depthCmValue: document.getElementById('depth-cm-value'),
      depthInchesValue: document.getElementById('depth-inches-value'),
      depthFill: document.getElementById('depth-fill'),
      depthNeedle: document.getElementById('depth-needle'),

      severityCard: document.getElementById('severity-card'),
      severityTierBadge: document.getElementById('severity-tier-badge'),
      severityStatusText: document.getElementById('severity-status-text'),
      severityDescription: document.getElementById('severity-description'),

      vehicleClearanceGrid: document.getElementById('vehicle-clearance-grid'),
      hazardsList: document.getElementById('hazards-list'),
      visualObservations: document.getElementById('visual-observations'),
      detectedAnchorSummary: document.getElementById('detected-anchor-summary'),
      referenceObjectsList: document.getElementById('reference-objects-list'),
      advisoriesList: document.getElementById('advisories-list')
    };

    const ctx = els.floodCanvas.getContext('2d');
    const reducedMotion = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false;

    const state = {
      samples: [],
      anchors: FALLBACK_ANCHORS.slice(),
      currentSampleId: null,
      uploadedDataUrl: null,
      sourceLabel: '',
      loadedImage: null,
      imageLoadSeq: 0,
      fileLoadSeq: 0,
      analysis: null,
      anchorHint: '',
      engineMode: 'qwen',
      geminiApiKey: '',
      forceHeuristic: false,
      layers: { water: true, reference: true, hazard: true, vehicle: true },
      hoveredBoxId: null,
      selectedBoxId: null,
      displayW: 640,
      displayH: 400,
      wavePhase: 0,
      activeController: null,
      requestSeq: 0,
      coldStartTimer: null,
      healthTimer: null,
      waveRafId: null,
      lastAnalyzePayload: null
    };

    function formatTime(isoOrDate) {
      const d = isoOrDate ? new Date(isoOrDate) : new Date();
      if (Number.isNaN(d.getTime())) return '--:--:--';
      return d.toLocaleTimeString([], { hour12: false });
    }

    function showAlert(message, options) {
      const opts = options || {};
      els.globalAlertMessage.textContent = message;
      els.alertRetryBtn.hidden = !opts.canRetry;
      els.alertHeuristicBtn.hidden = !opts.canTryHeuristic;
      els.globalAlert.hidden = false;
    }

    function hideAlert() {
      els.globalAlert.hidden = true;
    }

    function updateHealthUi(health) {
      const pill = els.engineStatusPill;
      const label = pill.querySelector('.status-label');
      if (health.ollama.online && health.ollama.activeVisionModel) {
        pill.dataset.state = 'online';
        label.textContent = 'OLLAMA VISION LIVE';
        els.activeModelPill.textContent = `Model: ${health.ollama.activeVisionModel}`;
      } else if (health.heuristicFallbackReady) {
        pill.dataset.state = 'fallback';
        label.textContent = 'HEURISTIC FALLBACK';
        els.activeModelPill.textContent = 'Model: deterministic-v1';
      } else {
        pill.dataset.state = 'offline';
        label.textContent = 'ENGINE OFFLINE';
        els.activeModelPill.textContent = 'Model: unavailable';
      }
      els.lastPollReadout.textContent = `Poll: ${formatTime(health.timestamp)}`;
    }

    async function refreshHealth() {
      const res = await fetchHealth();
      if (res.ok) {
        updateHealthUi(res.data);
      } else {
        els.engineStatusPill.dataset.state = 'offline';
        els.engineStatusPill.querySelector('.status-label').textContent = 'SERVER UNREACHABLE';
        els.lastPollReadout.textContent = `Poll: ${formatTime()}`;
      }
    }

    function populateAnchors(anchors) {
      state.anchors = anchors;
      const currentVal = els.anchorHintSelect.value;
      els.anchorHintSelect.textContent = '';

      const autoOpt = document.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = 'Auto-Detect Reference Anchor';
      els.anchorHintSelect.appendChild(autoOpt);

      for (const anchor of anchors) {
        const opt = document.createElement('option');
        opt.value = anchor.key;
        opt.textContent = anchor.typicalHeightCm !== null
          ? `${anchor.name} (~${anchor.typicalHeightCm} cm)`
          : anchor.name;
        els.anchorHintSelect.appendChild(opt);
      }

      if (currentVal && anchors.some((a) => a.key === currentVal)) {
        els.anchorHintSelect.value = currentVal;
      }
    }

    function renderPresetGrid(samples) {
      state.samples = samples;
      els.presetGrid.textContent = '';

      if (samples.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'preset-skeleton';
        empty.textContent = 'No Bengaluru presets returned by /api/samples.';
        els.presetGrid.appendChild(empty);
        return;
      }

      for (const sample of samples) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'preset-card';
        btn.dataset.sampleId = sample.id;
        btn.setAttribute('aria-pressed', state.currentSampleId === sample.id ? 'true' : 'false');
        if (state.currentSampleId === sample.id) btn.classList.add('is-active');
        if (sample.summary) btn.title = sample.summary;

        const top = document.createElement('div');
        top.className = 'preset-top';

        const nameEl = document.createElement('span');
        nameEl.className = 'preset-name';
        nameEl.textContent = sample.name;

        const sevEl = document.createElement('span');
        const sevKey = sample.expectedSeverity.toLowerCase();
        sevEl.className = `preset-sev-pill preset-sev-${sevKey}`;
        sevEl.textContent = sample.expectedSeverity;

        top.appendChild(nameEl);
        top.appendChild(sevEl);

        const locEl = document.createElement('span');
        locEl.className = 'preset-location';
        locEl.textContent = sample.location || 'Bengaluru Corridor';

        const wardEl = document.createElement('span');
        wardEl.className = 'preset-ward';
        wardEl.textContent = sample.ward || sample.id;

        btn.appendChild(top);
        btn.appendChild(locEl);
        btn.appendChild(wardEl);

        btn.addEventListener('click', () => selectSamplePreset(sample));
        els.presetGrid.appendChild(btn);
      }
    }

    function updatePresetActiveButtons() {
      const buttons = els.presetGrid.querySelectorAll('.preset-card');
      buttons.forEach((btn) => {
        const active = btn.dataset.sampleId === state.currentSampleId;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function fitAndResizeCanvas() {
      if (!state.loadedImage) return;
      const availW = Math.max(280, els.canvasStage.clientWidth - 2);
      const maxH = Math.min(540, Math.round(window.innerHeight * 0.62));
      const { displayW, displayH } = fitCanvasDimensions(
        state.loadedImage.naturalWidth || 800,
        state.loadedImage.naturalHeight || 600,
        availW,
        maxH
      );
      state.displayW = displayW;
      state.displayH = displayH;

      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      els.floodCanvas.style.width = `${displayW}px`;
      els.floodCanvas.style.height = `${displayH}px`;
      els.floodCanvas.width = Math.round(displayW * dpr);
      els.floodCanvas.height = Math.round(displayH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawCanvas() {
      if (!state.loadedImage) return;
      renderCanvasOverlay(els.floodCanvas, ctx, state.loadedImage, state.analysis, {
        displayW: state.displayW,
        displayH: state.displayH,
        layers: state.layers,
        hoveredBoxId: state.hoveredBoxId,
        selectedBoxId: state.selectedBoxId,
        wavePhase: state.wavePhase
      });
    }

    function loadCanvasImage(src, caption) {
      state.imageLoadSeq += 1;
      const seq = state.imageLoadSeq;
      const img = new Image();
      img.onload = () => {
        if (seq !== state.imageLoadSeq) return;
        state.loadedImage = img;
        els.canvasEmptyState.hidden = true;
        els.floodCanvas.classList.add('is-ready');
        els.activeSourceCaption.textContent = caption;
        els.reanalyzeBtn.disabled = false;
        els.clearBtn.hidden = false;
        fitAndResizeCanvas();
        drawCanvas();
      };
      img.onerror = () => {
        if (seq !== state.imageLoadSeq) return;
        showAlert(`Failed to render image from "${caption}".`, { canRetry: false });
      };
      img.src = src;
    }

    function updateLayerCountBadges(analysis) {
      const boxes = analysis && analysis.overlayMarkers ? analysis.overlayMarkers.boundingBoxes : [];
      let refCount = 0;
      let hazardCount = 0;
      let vehicleCount = 0;
      for (const b of boxes) {
        if (b.type === 'reference') refCount += 1;
        else if (b.type === 'hazard') hazardCount += 1;
        else if (b.type === 'vehicle') vehicleCount += 1;
      }
      els.countReference.textContent = String(refCount);
      els.countHazard.textContent = String(hazardCount);
      els.countVehicle.textContent = String(vehicleCount);
    }

    function syncReferenceCardHighlight() {
      const items = els.referenceObjectsList.querySelectorAll('.reference-item[data-box-id]');
      items.forEach((el) => {
        const id = el.dataset.boxId;
        el.classList.toggle('is-highlighted', Boolean(id && id === state.hoveredBoxId));
        el.classList.toggle('is-selected', Boolean(id && id === state.selectedBoxId));
      });
    }

    function showTooltipForBox(box, px, py) {
      if (!box) {
        els.canvasTooltip.hidden = true;
        return;
      }
      els.canvasTooltip.textContent = '';

      const typeEl = document.createElement('div');
      typeEl.className = 'tooltip-type';
      typeEl.textContent = box.type;

      const titleEl = document.createElement('div');
      titleEl.className = 'tooltip-title';
      titleEl.textContent = box.label;

      const metaEl = document.createElement('div');
      metaEl.className = 'tooltip-meta';
      const confText = box.confidence !== null ? ` • Conf ${Math.round(box.confidence * 100)}%` : '';
      metaEl.textContent = `Box (${Math.round(box.xPercent)}%, ${Math.round(box.yPercent)}%)${confText}`;

      els.canvasTooltip.appendChild(typeEl);
      els.canvasTooltip.appendChild(titleEl);
      els.canvasTooltip.appendChild(metaEl);

      const stageRect = typeof els.canvasStage.getBoundingClientRect === 'function'
        ? els.canvasStage.getBoundingClientRect()
        : { left: 0, top: 0, width: els.canvasStage.clientWidth || 500, height: els.canvasStage.clientHeight || 360 };
      const canvasRect = typeof els.floodCanvas.getBoundingClientRect === 'function'
        ? els.floodCanvas.getBoundingClientRect()
        : { left: stageRect.left, top: stageRect.top };

      const rawOffsetX = canvasRect.left - stageRect.left;
      const rawOffsetY = canvasRect.top - stageRect.top;
      const offsetX = Number.isFinite(rawOffsetX) ? rawOffsetX : 0;
      const offsetY = Number.isFinite(rawOffsetY) ? rawOffsetY : 0;
      const stageX = px + offsetX;
      const stageY = py + offsetY;

      const stageW = els.canvasStage.clientWidth || stageRect.width || 500;
      const stageH = els.canvasStage.clientHeight || stageRect.height || 360;
      const left = stageX > stageW - 210
        ? Math.max(8, stageX - 200)
        : Math.min(Math.max(8, stageW - 190), stageX + 14);
      const top = stageY > stageH - 95
        ? Math.max(8, stageY - 84)
        : Math.min(Math.max(8, stageH - 76), stageY + 14);

      els.canvasTooltip.style.left = `${Math.round(left)}px`;
      els.canvasTooltip.style.top = `${Math.round(top)}px`;
      els.canvasTooltip.hidden = false;
    }

    function renderTelemetry(analysis) {
      state.analysis = analysis;
      state.hoveredBoxId = null;
      state.selectedBoxId = null;
      els.canvasTooltip.hidden = true;
      els.settingsDirtyBadge.hidden = true;

      // Provenance bar
      const isHeuristic = analysis.analysisSource === 'deterministic-heuristic' || analysis.fallbackUsed;
      els.analysisSourceBadge.className = `provenance-badge ${isHeuristic ? 'provenance-heuristic' : 'provenance-vision'}`;
      els.analysisSourceBadge.textContent = isHeuristic
        ? 'SOURCE: DETERMINISTIC HEURISTIC'
        : `SOURCE: ${analysis.model || 'qwen3.5:4b'} VISION`;

      if (analysis.fallbackReason) {
        els.fallbackReasonPill.textContent = `Fallback: ${analysis.fallbackReason}`;
        els.fallbackReasonPill.hidden = false;
      } else {
        els.fallbackReasonPill.hidden = true;
      }
      els.analysisTimestamp.textContent = formatTime(analysis.timestamp);

      // Depth readout & ruler
      els.depthCmValue.textContent = String(analysis.depthCm);
      els.depthInchesValue.textContent = `${analysis.depthInches} in`;
      const pct = clamp((analysis.depthCm / 100) * 100, 0, 100);
      els.depthFill.style.width = `${pct}%`;
      els.depthNeedle.style.left = `${pct}%`;

      // Severity meter
      const sev = analysis.severity;
      els.severityCard.dataset.tier = String(sev.tier);
      els.severityTierBadge.textContent = `TIER ${sev.tier} // ${sev.level.toUpperCase()}`;
      els.severityStatusText.textContent = sev.statusText;
      els.severityDescription.textContent = sev.description;

      const segs = els.severityCard.querySelectorAll('.tier-seg');
      segs.forEach((seg) => {
        seg.classList.toggle('is-active', Number(seg.dataset.tier) === sev.tier);
      });

      // Vehicle clearance grid
      els.vehicleClearanceGrid.textContent = '';
      if (analysis.vehicleClearance.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-inline';
        empty.textContent = 'No vehicle clearance entries returned.';
        els.vehicleClearanceGrid.appendChild(empty);
      } else {
        for (const item of analysis.vehicleClearance) {
          const card = document.createElement('article');
          card.className = 'clearance-card';
          card.dataset.status = item.status;

          const head = document.createElement('div');
          head.className = 'clearance-head';

          const title = document.createElement('span');
          title.className = 'clearance-vehicle';
          title.textContent = item.vehicle;

          const statusPill = document.createElement('span');
          statusPill.className = 'clearance-status-pill';
          statusPill.textContent = item.status;

          head.appendChild(title);
          head.appendChild(statusPill);

          const limits = document.createElement('div');
          limits.className = 'clearance-limits';
          limits.textContent = item.cautionLimitCm !== null
            ? `Pass <= ${item.intakeLimitCm} cm • Caution <= ${item.cautionLimitCm} cm`
            : `Intake Limit: ${item.intakeLimitCm} cm`;

          const adv = document.createElement('p');
          adv.className = 'clearance-advisory';
          adv.textContent = item.advisory;

          card.appendChild(head);
          card.appendChild(limits);
          card.appendChild(adv);
          els.vehicleClearanceGrid.appendChild(card);
        }
      }

      // Secondary hazards & visual observations
      els.hazardsList.textContent = '';
      if (analysis.secondaryHazards.length === 0) {
        const none = document.createElement('span');
        none.className = 'empty-inline';
        none.textContent = 'No secondary hazards flagged at current depth.';
        els.hazardsList.appendChild(none);
      } else {
        for (const hz of analysis.secondaryHazards) {
          const chip = document.createElement('span');
          chip.className = 'hazard-chip';
          chip.textContent = hz;
          els.hazardsList.appendChild(chip);
        }
      }

      els.visualObservations.textContent = analysis.visualObservations
        || 'Calibrated from reference anchor submersion geometry.';

      // Detected anchor & reference objects list
      if (analysis.detectedAnchor) {
        const a = analysis.detectedAnchor;
        const base = a.typicalBaselineCm !== null ? ` (~${a.typicalBaselineCm} cm baseline)` : '';
        const ratio = a.submersionRatio !== null ? `, ${Math.round(a.submersionRatio * 100)}% submerged` : '';
        els.detectedAnchorSummary.textContent = `Primary Anchor: ${a.name}${base}${ratio}`;
        els.detectedAnchorSummary.hidden = false;
      } else {
        els.detectedAnchorSummary.hidden = true;
      }

      els.referenceObjectsList.textContent = '';
      const boxes = analysis.overlayMarkers.boundingBoxes;
      const refBoxes = boxes.filter((b) => b.type === 'reference');
      const usedBoxIds = new Set();
      if (analysis.referenceObjects.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-inline';
        empty.textContent = 'No reference objects reported.';
        els.referenceObjectsList.appendChild(empty);
      } else {
        analysis.referenceObjects.forEach((refObj, idx) => {
          const row = document.createElement('div');
          row.className = 'reference-item';
          row.tabIndex = 0;

          let matchedBox = boxes.find((b) => b.id === refObj.id);
          if (!matchedBox) {
            const refNameLow = String(refObj.name || '').toLowerCase();
            const refKeyLow = String(refObj.key || '').toLowerCase().replace(/_/g, ' ');
            matchedBox = refBoxes.find((b) => {
              if (usedBoxIds.has(b.id)) return false;
              const lbl = String(b.label || '').toLowerCase();
              return (refNameLow && lbl.includes(refNameLow)) || (refKeyLow && lbl.includes(refKeyLow));
            });
          }
          if (!matchedBox && refBoxes[idx] && !usedBoxIds.has(refBoxes[idx].id)) {
            matchedBox = refBoxes[idx];
          }
          if (!matchedBox) {
            matchedBox = refBoxes.find((b) => !usedBoxIds.has(b.id)) || null;
          }
          if (matchedBox) {
            usedBoxIds.add(matchedBox.id);
            row.dataset.boxId = matchedBox.id;
          }

          const main = document.createElement('div');
          main.className = 'ref-main';

          const name = document.createElement('span');
          name.className = 'ref-name';
          name.textContent = refObj.name;

          const meta = document.createElement('span');
          meta.className = 'ref-meta';
          const parts = [];
          if (refObj.submersionRatio !== null) parts.push(`Submersion ${Math.round(refObj.submersionRatio * 100)}%`);
          if (refObj.confidence !== null) parts.push(`Conf ${Math.round(refObj.confidence * 100)}%`);
          meta.textContent = parts.length > 0 ? parts.join(' • ') : refObj.key;

          main.appendChild(name);
          main.appendChild(meta);

          const depth = document.createElement('span');
          depth.className = 'ref-depth';
          depth.textContent = `~${refObj.estimatedDepthCm} cm`;

          row.appendChild(main);
          row.appendChild(depth);

          row.addEventListener('mouseenter', () => {
            if (!row.dataset.boxId) return;
            state.hoveredBoxId = row.dataset.boxId;
            syncReferenceCardHighlight();
            drawCanvas();
          });
          row.addEventListener('mouseleave', () => {
            if (!row.dataset.boxId) return;
            state.hoveredBoxId = null;
            syncReferenceCardHighlight();
            drawCanvas();
          });
          row.addEventListener('click', () => {
            if (!row.dataset.boxId) return;
            state.selectedBoxId = state.selectedBoxId === row.dataset.boxId ? null : row.dataset.boxId;
            syncReferenceCardHighlight();
            drawCanvas();
          });
          row.addEventListener('keydown', (e) => {
            if (!row.dataset.boxId) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              row.click();
            }
          });

          els.referenceObjectsList.appendChild(row);
        });
      }

      // Advisories
      els.advisoriesList.textContent = '';
      for (const adv of analysis.advisories) {
        const card = document.createElement('article');
        card.className = 'advisory-card';
        card.dataset.priority = adv.priority;

        const meta = document.createElement('div');
        meta.className = 'advisory-meta';

        const aud = document.createElement('span');
        aud.className = 'advisory-audience';
        aud.textContent = adv.audience;

        const prio = document.createElement('span');
        prio.className = 'advisory-priority';
        prio.textContent = adv.priority;

        meta.appendChild(aud);
        meta.appendChild(prio);

        const body = document.createElement('p');
        body.className = 'advisory-text';
        body.textContent = adv.text;

        card.appendChild(meta);
        card.appendChild(body);
        els.advisoriesList.appendChild(card);
      }

      updateLayerCountBadges(analysis);
      els.spatialNote.textContent = analysis.overlayMarkers.waterLineYPercent !== null || boxes.length > 0
        ? 'Hover or click markers to inspect'
        : 'No spatial overlay markers returned';

      drawCanvas();
    }

    function setLoadingState(active, isHeuristicMode) {
      if (state.coldStartTimer) {
        clearTimeout(state.coldStartTimer);
        state.coldStartTimer = null;
      }

      if (!active) {
        els.canvasLoading.hidden = true;
        els.abortToHeuristicBtn.hidden = true;
        return;
      }

      els.loadingStageText.textContent = isHeuristicMode
        ? 'Running deterministic calibration...'
        : 'Analyzing flood depth...';
      els.loadingSubtext.textContent = isHeuristicMode
        ? 'Evaluating reference anchor geometry and vehicle wading limits'
        : 'Querying vision pipeline (Ollama qwen3.5:4b or fallback)';
      els.abortToHeuristicBtn.hidden = true;
      els.canvasLoading.hidden = false;

      if (!isHeuristicMode) {
        state.coldStartTimer = setTimeout(() => {
          els.loadingSubtext.textContent = 'Local Ollama qwen3.5:4b cold start may take 15–40s...';
          els.abortToHeuristicBtn.hidden = false;
        }, COLD_START_NOTICE_MS);
      }
    }

    async function runAnalysis(payload) {
      hideAlert();

      if (state.activeController) {
        state.activeController.abort();
      }
      const controller = new AbortController();
      state.activeController = controller;
      state.requestSeq += 1;
      const mySeq = state.requestSeq;
      state.lastAnalyzePayload = payload;

      setLoadingState(true, Boolean(payload.forceHeuristic));

      const res = await analyzeImage(payload, { signal: controller.signal });
      if (mySeq !== state.requestSeq) return;

      setLoadingState(false, false);

      if (res.aborted) return;

      if (!res.ok) {
        showAlert(res.error || 'Analysis failed.', {
          canRetry: true,
          canTryHeuristic: !payload.forceHeuristic
        });
        return;
      }

      renderTelemetry(res.data);
    }

    function buildCurrentPayload(overrideHeuristic) {
      const effectiveMode =
        overrideHeuristic === true
          ? 'heuristic'
          : overrideHeuristic === false && state.engineMode === 'heuristic'
          ? 'qwen'
          : state.engineMode;
      const payload = {
        engineMode: effectiveMode,
        forceHeuristic: effectiveMode === 'heuristic'
      };
      if (effectiveMode === 'gemini' && state.geminiApiKey && state.geminiApiKey.trim()) {
        payload.geminiApiKey = state.geminiApiKey.trim();
      }
      if (state.anchorHint) {
        payload.anchorHint = state.anchorHint;
      }
      if (state.currentSampleId) {
        payload.sampleId = state.currentSampleId;
      } else if (state.uploadedDataUrl) {
        payload.image = state.uploadedDataUrl;
      }
      return payload;
    }

    function setEmptyInlineMessage(container, tagName, text) {
      container.textContent = '';
      const el = document.createElement(tagName);
      el.className = 'empty-inline';
      el.textContent = text;
      container.appendChild(el);
    }

    function resetTelemetryStandby() {
      state.analysis = null;
      state.hoveredBoxId = null;
      state.selectedBoxId = null;
      els.canvasTooltip.hidden = true;
      els.settingsDirtyBadge.hidden = true;

      els.analysisSourceBadge.className = 'provenance-badge provenance-idle';
      els.analysisSourceBadge.textContent = 'STANDBY';
      els.fallbackReasonPill.hidden = true;
      els.analysisTimestamp.textContent = '--';
      els.depthCmValue.textContent = '--';
      els.depthInchesValue.textContent = '-- in';
      els.depthFill.style.width = '0%';
      els.depthNeedle.style.left = '0%';

      els.severityCard.dataset.tier = '0';
      els.severityTierBadge.textContent = 'TIER -- // STANDBY';
      els.severityStatusText.textContent = 'Load a sample or upload a photo to assess severity.';
      els.severityDescription.textContent = 'Waiting for calibration output.';
      els.severityCard.querySelectorAll('.tier-seg').forEach((s) => s.classList.remove('is-active'));

      els.countReference.textContent = '0';
      els.countHazard.textContent = '0';
      els.countVehicle.textContent = '0';
      els.detectedAnchorSummary.hidden = true;
      els.visualObservations.textContent = 'Visual observations from vision model or heuristic calibration will appear here.';
      els.spatialNote.textContent = 'Hover or click markers to inspect';

      setEmptyInlineMessage(els.vehicleClearanceGrid, 'div', 'Awaiting depth calibration for vehicle passability matrix.');
      setEmptyInlineMessage(els.hazardsList, 'span', 'No hazards evaluated yet.');
      setEmptyInlineMessage(els.referenceObjectsList, 'div', 'No calibrated reference objects loaded yet.');
      setEmptyInlineMessage(els.advisoriesList, 'div', 'Actionable municipal and commuter advisories will display after analysis.');
    }

    function selectSamplePreset(sample) {
      state.fileLoadSeq += 1;
      if (state.currentSampleId !== sample.id || state.uploadedDataUrl !== null) {
        resetTelemetryStandby();
      }
      state.currentSampleId = sample.id;
      state.uploadedDataUrl = null;
      state.sourceLabel = `${sample.name} (${sample.location || 'Bengaluru'})`;
      updatePresetActiveButtons();
      loadCanvasImage(sample.imageUrl, `Preset: ${state.sourceLabel}`);
      runAnalysis(buildCurrentPayload());
    }

    async function readAndDownscaleIfNeeded(file) {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read selected image file.'));
        reader.readAsDataURL(file);
      });

      const currentBytes = estimatePayloadBytes({ image: dataUrl });
      if (file.size <= DOWNSCALE_THRESHOLD_BYTES && currentBytes <= SAFE_IMAGE_PAYLOAD_BYTES) {
        return dataUrl;
      }

      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('Selected file could not be decoded as an image.'));
        image.src = dataUrl;
      });

      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const targetW = Math.max(1, Math.round((img.naturalWidth || 800) * scale));
      const targetH = Math.max(1, Math.round((img.naturalHeight || 600) * scale));

      const offscreen = document.createElement('canvas');
      offscreen.width = targetW;
      offscreen.height = targetH;
      const octx = offscreen.getContext('2d');
      octx.drawImage(img, 0, 0, targetW, targetH);

      return offscreen.toDataURL('image/jpeg', 0.85);
    }

    async function handleFileSelection(file) {
      const check = validateImageFile(file);
      if (!check.valid) {
        showAlert(check.error, { canRetry: false });
        return;
      }

      state.fileLoadSeq += 1;
      const seq = state.fileLoadSeq;
      hideAlert();
      try {
        const dataUrl = await readAndDownscaleIfNeeded(file);
        if (seq !== state.fileLoadSeq) return;
        const bytes = estimatePayloadBytes({ image: dataUrl });
        if (bytes > SAFE_IMAGE_PAYLOAD_BYTES) {
          const mb = (bytes / (1024 * 1024)).toFixed(1);
          showAlert(
            `Encoded image (${mb} MB) exceeds the 15 MB server payload limit. Please choose a smaller photo.`,
            { canRetry: false }
          );
          return;
        }

        resetTelemetryStandby();
        state.currentSampleId = null;
        state.uploadedDataUrl = dataUrl;
        state.sourceLabel = file.name || 'Uploaded Photo';
        updatePresetActiveButtons();
        loadCanvasImage(dataUrl, `Upload: ${state.sourceLabel}`);
        runAnalysis(buildCurrentPayload());
      } catch (err) {
        if (seq !== state.fileLoadSeq) return;
        showAlert(err && err.message ? err.message : 'Unable to process image file.', { canRetry: false });
      }
    }

    function clearWorkspace() {
      if (state.activeController) {
        state.activeController.abort();
      }
      state.requestSeq += 1;
      state.imageLoadSeq += 1;
      state.fileLoadSeq += 1;
      setLoadingState(false, false);
      hideAlert();

      state.currentSampleId = null;
      state.uploadedDataUrl = null;
      state.sourceLabel = '';
      state.loadedImage = null;
      state.lastAnalyzePayload = null;
      updatePresetActiveButtons();

      ctx.clearRect(0, 0, state.displayW, state.displayH);
      els.floodCanvas.classList.remove('is-ready');
      els.canvasEmptyState.hidden = false;
      els.activeSourceCaption.textContent = 'No flood photo loaded';
      els.reanalyzeBtn.disabled = true;
      els.clearBtn.hidden = true;

      resetTelemetryStandby();
    }

    // Event Wiring
    els.refreshHealthBtn.addEventListener('click', () => refreshHealth());
    els.alertDismissBtn.addEventListener('click', () => hideAlert());
    els.alertRetryBtn.addEventListener('click', () => {
      if (state.lastAnalyzePayload) runAnalysis(state.lastAnalyzePayload);
    });
    els.alertHeuristicBtn.addEventListener('click', () => {
      state.engineMode = 'heuristic';
      state.forceHeuristic = true;
      if (els.engineModeSelect) els.engineModeSelect.value = 'heuristic';
      if (els.geminiKeyGroup) els.geminiKeyGroup.hidden = true;
      els.forceHeuristicToggle.checked = true;
      runAnalysis(buildCurrentPayload(true));
    });
    els.abortToHeuristicBtn.addEventListener('click', () => {
      state.engineMode = 'heuristic';
      state.forceHeuristic = true;
      if (els.engineModeSelect) els.engineModeSelect.value = 'heuristic';
      if (els.geminiKeyGroup) els.geminiKeyGroup.hidden = true;
      els.forceHeuristicToggle.checked = true;
      runAnalysis(buildCurrentPayload(true));
    });

    els.dropzone.addEventListener('click', () => els.fileInput.click());
    els.dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        els.fileInput.click();
      }
    });
    els.dropzone.addEventListener('dragenter', (e) => {
      e.preventDefault();
      els.dropzone.classList.add('is-dragover');
    });
    els.dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      els.dropzone.classList.add('is-dragover');
    });
    els.dropzone.addEventListener('dragleave', () => {
      els.dropzone.classList.remove('is-dragover');
    });
    els.dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      els.dropzone.classList.remove('is-dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleFileSelection(file);
    });

    els.fileInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handleFileSelection(file);
      e.target.value = '';
    });

    els.anchorHintSelect.addEventListener('change', () => {
      state.anchorHint = els.anchorHintSelect.value;
      if (state.loadedImage) els.settingsDirtyBadge.hidden = false;
    });

    if (els.engineModeSelect) {
      els.engineModeSelect.addEventListener('change', () => {
        state.engineMode = els.engineModeSelect.value || 'qwen';
        state.forceHeuristic = state.engineMode === 'heuristic';
        els.forceHeuristicToggle.checked = state.forceHeuristic;
        if (els.geminiKeyGroup) {
          els.geminiKeyGroup.hidden = state.engineMode !== 'gemini';
        }
        if (state.loadedImage) els.settingsDirtyBadge.hidden = false;
      });
    }

    if (els.geminiApiKeyInput) {
      els.geminiApiKeyInput.addEventListener('input', () => {
        state.geminiApiKey = els.geminiApiKeyInput.value;
        if (state.loadedImage) els.settingsDirtyBadge.hidden = false;
      });
    }

    els.forceHeuristicToggle.addEventListener('change', () => {
      state.forceHeuristic = els.forceHeuristicToggle.checked;
      state.engineMode = state.forceHeuristic ? 'heuristic' : 'qwen';
      if (els.engineModeSelect) els.engineModeSelect.value = state.engineMode;
      if (els.geminiKeyGroup) els.geminiKeyGroup.hidden = state.engineMode !== 'gemini';
      if (state.loadedImage) els.settingsDirtyBadge.hidden = false;
    });

    els.reanalyzeBtn.addEventListener('click', () => {
      if (!state.currentSampleId && !state.uploadedDataUrl) return;
      runAnalysis(buildCurrentPayload());
    });

    els.clearBtn.addEventListener('click', () => clearWorkspace());

    [els.layerWater, els.layerReference, els.layerHazard, els.layerVehicle].forEach((input) => {
      input.addEventListener('change', () => {
        const layer = input.dataset.layer;
        state.layers[layer] = input.checked;
        drawCanvas();
      });
    });

    els.floodCanvas.addEventListener('pointermove', (e) => {
      if (!state.analysis) return;
      const rect = els.floodCanvas.getBoundingClientRect();
      const pt = clientPointToPercent(rect, e.clientX, e.clientY);
      const boxes = state.analysis.overlayMarkers.boundingBoxes;
      const hit = hitTestBoundingBox(pt.xPercent, pt.yPercent, boxes, state.layers);
      const nextId = hit ? hit.id : null;

      if (nextId !== state.hoveredBoxId) {
        state.hoveredBoxId = nextId;
        syncReferenceCardHighlight();
        drawCanvas();
      }
      if (hit) {
        showTooltipForBox(hit, pt.px, pt.py);
      } else if (!state.selectedBoxId) {
        els.canvasTooltip.hidden = true;
      }
    });

    els.floodCanvas.addEventListener('click', (e) => {
      if (!state.analysis) return;
      const rect = els.floodCanvas.getBoundingClientRect();
      const pt = clientPointToPercent(rect, e.clientX, e.clientY);
      const boxes = state.analysis.overlayMarkers.boundingBoxes;
      const hit = hitTestBoundingBox(pt.xPercent, pt.yPercent, boxes, state.layers);

      if (hit) {
        state.selectedBoxId = state.selectedBoxId === hit.id ? null : hit.id;
        if (state.selectedBoxId) {
          showTooltipForBox(hit, pt.px, pt.py);
          const card = Array.from(
            els.referenceObjectsList.querySelectorAll('.reference-item[data-box-id]')
          ).find((el) => el.dataset.boxId === hit.id);
          if (card && typeof card.scrollIntoView === 'function') {
            card.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
          }
        } else {
          els.canvasTooltip.hidden = true;
        }
      } else {
        state.selectedBoxId = null;
        els.canvasTooltip.hidden = true;
      }
      syncReferenceCardHighlight();
      drawCanvas();
    });

    els.floodCanvas.addEventListener('pointerleave', () => {
      if (state.hoveredBoxId !== null) {
        state.hoveredBoxId = null;
        syncReferenceCardHighlight();
        drawCanvas();
      }
      if (!state.selectedBoxId) {
        els.canvasTooltip.hidden = true;
      }
    });

    if (typeof ResizeObserver === 'function') {
      let resizeRaf = null;
      const observer = new ResizeObserver(() => {
        if (!state.loadedImage) return;
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
          fitAndResizeCanvas();
          drawCanvas();
        });
      });
      observer.observe(els.canvasStage);
    }

    // Subtle water shimmer loop when active & visible
    if (!reducedMotion && typeof requestAnimationFrame === 'function') {
      let lastFrame = 0;
      const tick = (ts) => {
        state.waveRafId = requestAnimationFrame(tick);
        if (document.hidden || !state.loadedImage || !state.analysis || !state.layers.water) return;
        if (state.analysis.overlayMarkers.waterLineYPercent === null) return;
        if (ts - lastFrame < 48) return;
        lastFrame = ts;
        state.wavePhase = (state.wavePhase + 0.14) % (Math.PI * 2);
        drawCanvas();
      };
      state.waveRafId = requestAnimationFrame(tick);
    }

    // Health polling paused when tab is hidden
    function startHealthPolling() {
      if (state.healthTimer) clearInterval(state.healthTimer);
      state.healthTimer = setInterval(() => {
        if (!document.hidden) refreshHealth();
      }, HEALTH_POLL_MS);
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        refreshHealth();
      }
    });

    // Startup hydration
    populateAnchors(FALLBACK_ANCHORS);
    startHealthPolling();

    Promise.allSettled([fetchHealth(), fetchModels(), fetchSamples()]).then(([healthRes, modelsRes, samplesRes]) => {
      if (healthRes.status === 'fulfilled' && healthRes.value.ok) {
        updateHealthUi(healthRes.value.data);
      } else {
        els.engineStatusPill.dataset.state = 'offline';
        els.engineStatusPill.querySelector('.status-label').textContent = 'SERVER UNREACHABLE';
      }

      if (modelsRes.status === 'fulfilled' && modelsRes.value.ok) {
        populateAnchors(modelsRes.value.data.referenceAnchors);
      }

      if (samplesRes.status === 'fulfilled' && samplesRes.value.ok) {
        renderPresetGrid(samplesRes.value.data);
        els.presetsStatusHint.textContent = `${samplesRes.value.data.length} Bengaluru flood presets ready`;
      } else {
        els.presetGrid.textContent = '';
        const errDiv = document.createElement('div');
        errDiv.className = 'preset-skeleton';
        errDiv.textContent = 'Unable to load Bengaluru presets from /api/samples.';
        els.presetGrid.appendChild(errDiv);
      }
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initApp);
    } else {
      initApp();
    }
  }

  const exportsObj = {
    MAX_JSON_PAYLOAD_BYTES,
    SAFE_IMAGE_PAYLOAD_BYTES,
    ANALYZE_TIMEOUT_MS,
    HEALTH_POLL_MS,
    FALLBACK_ANCHORS,
    SEVERITY_TIERS,
    BOX_TYPE_COLORS,
    clamp,
    toFiniteNumber,
    toNonEmptyString,
    estimatePayloadBytes,
    getSeverityFromDepth,
    synthesizeVehicleClearance,
    getVehicleDisplayMeta,
    normalizeHealthResponse,
    normalizeModelsResponse,
    normalizeSamplesResponse,
    normalizeAnalysisResponse,
    validateImageFile,
    requestJson,
    fetchHealth,
    fetchModels,
    fetchSamples,
    analyzeImage,
    fitCanvasDimensions,
    clientPointToPercent,
    hitTestBoundingBox,
    drawRoundedRectPath,
    renderCanvasOverlay
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  } else if (root) {
    root.HydroWatchApp = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
