/**
 * depth-calibration.js
 * HydroWatch Reference-Object Depth Calibration, Passability & Hazard Engine (R2)
 */

// Grounded physical dimensions (in centimeters) for urban flood reference anchors
const REFERENCE_ANCHORS = {
  pedestrian_ankle: {
    name: 'Pedestrian Ankle Level',
    typicalHeightCm: 9,
    minCm: 7,
    maxCm: 10,
    category: 'pedestrian',
    description: 'Water reaching human ankle (malleolus)'
  },
  car_wheel_rim: {
    name: 'Sedan Wheel Rim Lower Edge',
    typicalHeightCm: 14,
    minCm: 12,
    maxCm: 15,
    category: 'sedan',
    description: 'Lower alloy/steel rim lip of passenger sedan'
  },
  curb_sidewalk: {
    name: 'Standard Sidewalk Curb',
    typicalHeightCm: 15,
    minCm: 10,
    maxCm: 20,
    category: 'infrastructure',
    description: 'Road curb / pedestrian walkway edge'
  },
  pedestrian_shin: {
    name: 'Pedestrian Mid-Shin Level',
    typicalHeightCm: 22,
    minCm: 20,
    maxCm: 25,
    category: 'pedestrian',
    description: 'Water reaching mid-shin / lower calf'
  },
  car_wheel_half: {
    name: 'Car Wheel Hub / Axle Center',
    typicalHeightCm: 31,
    minCm: 28,
    maxCm: 33,
    category: 'sedan',
    description: 'Submerged up to sedan wheel center hub (~half tire diameter)'
  },
  car_door_sill: {
    name: 'Passenger Car Door Sill',
    typicalHeightCm: 38,
    minCm: 35,
    maxCm: 42,
    category: 'sedan',
    description: 'Bottom of passenger sedan door threshold / rocker panel'
  },
  suv_axle_hub: {
    name: 'SUV Wheel Hub / Axle Center',
    typicalHeightCm: 38,
    minCm: 35,
    maxCm: 40,
    category: 'suv',
    description: 'Submerged up to SUV wheel center hub'
  },
  pedestrian_knee: {
    name: 'Pedestrian Knee Level',
    typicalHeightCm: 45,
    minCm: 40,
    maxCm: 50,
    category: 'pedestrian',
    description: 'Water reaching human knee (patella)'
  },
  car_bumper: {
    name: 'Sedan Front / Rear Bumper',
    typicalHeightCm: 50,
    minCm: 45,
    maxCm: 55,
    category: 'sedan',
    description: 'Water at sedan bumper / lower air-intake grille'
  },
  suv_door_sill: {
    name: 'SUV Door Sill / Rocker Panel',
    typicalHeightCm: 56,
    minCm: 50,
    maxCm: 65,
    category: 'suv',
    description: 'Bottom of SUV door threshold'
  },
  pedestrian_thigh: {
    name: 'Pedestrian Mid-Thigh Level',
    typicalHeightCm: 60,
    minCm: 55,
    maxCm: 65,
    category: 'pedestrian',
    description: 'Water reaching human mid-thigh; severe hydrodynamic drag'
  },
  car_tire_full: {
    name: 'Standard Car Tire Top',
    typicalHeightCm: 63,
    minCm: 60,
    maxCm: 65,
    category: 'sedan',
    description: 'Entire sedan tire fully submerged to wheel arch'
  },
  suv_bumper: {
    name: 'SUV Bumper / Grille',
    typicalHeightCm: 68,
    minCm: 60,
    maxCm: 75,
    category: 'suv',
    description: 'Water at SUV bumper / lower grille'
  },
  car_hood_grille: {
    name: 'Car Hood / Headlight Grille',
    typicalHeightCm: 75,
    minCm: 70,
    maxCm: 80,
    category: 'sedan',
    description: 'Water at sedan hood / engine bay level'
  },
  suv_tire_top: {
    name: 'SUV Full Tire / Wheel Arch',
    typicalHeightCm: 75,
    minCm: 70,
    maxCm: 80,
    category: 'suv',
    description: 'Entire SUV tire fully submerged to wheel arch'
  },
  pedestrian_waist: {
    name: 'Pedestrian Waist Level',
    typicalHeightCm: 95,
    minCm: 90,
    maxCm: 100,
    category: 'pedestrian',
    description: 'Waist-deep dangerous torrent; life-safety threshold'
  },
  suv_hood: {
    name: 'SUV Hood / Bonnet Level',
    typicalHeightCm: 100,
    minCm: 90,
    maxCm: 115,
    category: 'suv',
    description: 'Water reaching high SUV hood / bonnet level'
  }
};

const ANCHOR_ALIASES = {
  curb: 'curb_sidewalk',
  sidewalk_curb: 'curb_sidewalk',
  sedan_rim_bottom: 'car_wheel_rim',
  wheel_rim: 'car_wheel_rim',
  sedan_axle_hub: 'car_wheel_half',
  car_wheel: 'car_wheel_half',
  sedan_door_sill: 'car_door_sill',
  sedan_bumper: 'car_bumper',
  sedan_tire_top: 'car_tire_full',
  tire: 'car_tire_full',
  car_tire: 'car_tire_full',
  car_hood: 'car_hood_grille',
  sedan_hood: 'car_hood_grille',
  pedestrian_mid_shin: 'pedestrian_shin',
  pedestrian_mid_thigh: 'pedestrian_thigh'
};

const DEFAULT_ANCHOR_KEY = 'car_wheel_half';

/**
 * Resolve an anchor key or alias into a canonical REFERENCE_ANCHORS key.
 */
function resolveAnchorKey(anchorKey) {
  if (typeof anchorKey !== 'string') {
    return DEFAULT_ANCHOR_KEY;
  }
  const normalized = anchorKey.trim().toLowerCase();
  if (normalized && Object.prototype.hasOwnProperty.call(REFERENCE_ANCHORS, normalized)) {
    return normalized;
  }
  if (normalized && Object.prototype.hasOwnProperty.call(ANCHOR_ALIASES, normalized)) {
    return ANCHOR_ALIASES[normalized];
  }
  return DEFAULT_ANCHOR_KEY;
}

function sanitizeDepthCm(depthCm) {
  if (isBlankInput(depthCm)) return 0;
  const n = Number(depthCm);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

/**
 * Determine 4-tier flood severity based on depth in cm:
 * < 10: Minimal (tier 1)
 * 10 <= d < 30: Moderate (tier 2)
 * 30 <= d < 60: Severe (tier 3)
 * >= 60: Critical (tier 4)
 */
function calculateSeverity(depthCm) {
  const d = sanitizeDepthCm(depthCm);
  if (d < 10) {
    return {
      level: 'Minimal',
      tier: 1,
      color: '#10b981',
      bgBadge: 'rgba(16, 185, 129, 0.15)',
      description: 'Minor street/gutter pooling below curb (<10 cm). Passable with standard caution.',
      statusText: 'Low Risk — Safe Passability'
    };
  }
  if (d < 30) {
    return {
      level: 'Moderate',
      tier: 2,
      color: '#f59e0b',
      bgBadge: 'rgba(245, 158, 11, 0.15)',
      description: 'Overtops standard 15 cm curb (10–30 cm). Hazardous for two-wheelers and low sedans.',
      statusText: 'Moderate Flood — Two-Wheeler Hazard'
    };
  }
  if (d < 60) {
    return {
      level: 'Severe',
      tier: 3,
      color: '#ef4444',
      bgBadge: 'rgba(239, 68, 68, 0.15)',
      description: 'Axle-to-wheel-arch inundation (30–60 cm). Sedans float/stall; underpasses impassable.',
      statusText: 'Severe Flood — Impassable for Light Vehicles'
    };
  }
  return {
    level: 'Critical',
    tier: 4,
    color: '#b91c1c',
    bgBadge: 'rgba(185, 28, 28, 0.25)',
    description: 'Extreme submersion (>=60 cm). SUV sweep & electrical/life-safety threat; total road closure.',
    statusText: 'Critical Danger — Life Safety Threat'
  };
}

/**
 * Compute grounded clearance & passability matrix across 4 vehicle categories.
 */
function evaluateVehicleClearance(depthCm) {
  const d = sanitizeDepthCm(depthCm);

  const twoWheelerStatus = d <= 15 ? 'PASSABLE' : d <= 20 ? 'CAUTION' : 'IMPASSABLE';
  const sedanStatus = d <= 20 ? 'PASSABLE' : d <= 30 ? 'CAUTION' : 'IMPASSABLE';
  const suvStatus = d <= 40 ? 'PASSABLE' : d <= 60 ? 'CAUTION' : 'IMPASSABLE';
  const busStatus = d <= 50 ? 'PASSABLE' : d <= 80 ? 'CAUTION' : 'IMPASSABLE';

  const statusToColor = (status) =>
    status === 'PASSABLE' ? '#10b981' : status === 'CAUTION' ? '#f59e0b' : '#ef4444';

  let busAdvisory;
  if (d <= 25) {
    busAdvisory = 'Passable for all buses and heavy commercial trucks.';
  } else if (d <= 50) {
    busAdvisory =
      'Passable for high-floor buses/trucks; BMTC low-floor Volvo AC buses restricted (>25–35 cm floorboard electronics risk).';
  } else if (d <= 80) {
    busAdvisory =
      'Caution: high-floor buses/trucks only at crawl speed to limit bow waves; BMTC low-floor Volvo buses prohibited (>25–35 cm).';
  } else {
    busAdvisory =
      'Impassable. Water exceeds safe heavy-vehicle air-intake/undercarriage limit; suspend BMTC and freight movement.';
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
      advisory:
        twoWheelerStatus === 'PASSABLE'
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
      advisory:
        sedanStatus === 'PASSABLE'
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
      advisory:
        suvStatus === 'PASSABLE'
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

/**
 * Combine visual hazard detections with deterministic Bengaluru urban flood hazard rules.
 */
function deriveSecondaryHazards(depthCm, detectedHazards = [], context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const d = sanitizeDepthCm(depthCm);
  const combined = [];
  const seen = new Set();

  const pushUnique = (text) => {
    if (typeof text !== 'string') return;
    const cleaned = text.trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(cleaned);
    }
  };

  if (Array.isArray(detectedHazards)) {
    for (const h of detectedHazards) {
      pushUnique(h);
    }
  }

  if (d >= 5) {
    pushUnique('Hidden potholes ("moon craters") & hydroplaning risk on arterial/service roads');
  }
  if (d >= 15) {
    pushUnique('Open / dislodged manholes & overflowing storm drains (rajakaluves)');
  }
  if (d >= 20) {
    pushUnique('Stalled vehicle bottleneck & engine hydrolock risk');
  }
  if (d >= 30) {
    pushUnique('Exposed BESCOM electrical wires, junction boxes & submerged transformer electrocution risk');
  }

  const locationContext = `${ctx.sampleId || ''} ${ctx.location || ''} ${ctx.ward || ''}`;
  if (d >= 15 && (/bellandur|koramangala/i.test(locationContext) || ctx.sewageRisk === true)) {
    pushUnique('Sewage & UGD stormwater biohazard (leptospirosis / waterborne pathogen risk)');
  }

  if (combined.length === 0) {
    pushUnique('Minor gutter pooling; monitor curb drainage flow');
  }

  return combined;
}

/**
 * Generate audience-targeted operational advisories.
 */
function generateAdvisories(depthCm, severity, secondaryHazards = [], vehicleClearance = []) {
  const d = sanitizeDepthCm(depthCm);
  const sev =
    severity && typeof severity === 'object' && typeof severity.level === 'string' && severity.level.trim()
      ? severity
      : calculateSeverity(d);
  const blocked = (Array.isArray(vehicleClearance) ? vehicleClearance : [])
    .filter((v) => v.status === 'IMPASSABLE')
    .map((v) => v.category);
  const caution = (Array.isArray(vehicleClearance) ? vehicleClearance : [])
    .filter((v) => v.status === 'CAUTION')
    .map((v) => v.category);

  const commuterPriority = d >= 60 ? 'CRITICAL' : d >= 30 ? 'HIGH' : d >= 10 ? 'MEDIUM' : 'LOW';
  const commuterText =
    blocked.length > 0
      ? `Avoid corridor (${sev.level}: ~${d} cm). Impassable for ${blocked.join(', ')}${caution.length ? `; caution for ${caution.join(', ')}` : ''}. Reroute via elevated flyovers or Namma Metro.`
      : caution.length > 0
      ? `Proceed slowly (~${d} cm). Caution advised for ${caution.join(', ')} due to hidden potholes and splash waves.`
      : `Corridor passable (~${d} cm). Maintain safe braking distance on wet asphalt.`;

  const pedestrianPriority = d >= 45 ? 'CRITICAL' : d >= 15 ? 'HIGH' : 'LOW';
  const pedestrianText =
    d >= 30
      ? `Do NOT wade (~${d} cm). Extreme risk of open rajakaluves, dislodged manholes, and energized BESCOM poles/junction boxes.`
      : d >= 15
      ? `Avoid walking through turbid runoff (~${d} cm); submerged curbs and open storm drains pose fall and pathogen hazards.`
      : `Use raised footpaths and avoid gutter puddles where asphalt defects are masked.`;

  const bmtcPriority = d >= 30 ? 'HIGH' : d >= 25 ? 'MEDIUM' : 'LOW';
  const bmtcText =
    d >= 60
      ? `Close corridor & underpasses immediately (~${d} cm). Divert all BMTC fleet and deploy traffic barricades.`
      : d >= 30
      ? `Barricade underpass entry and divert BMTC low-floor Volvo AC buses (>25–35 cm electronics cutoff).`
      : d > 25
      ? `Monitor closely; reroute BMTC low-floor Volvo buses if water exceeds 25–35 cm floorboard threshold.`
      : `Normal BMTC bus operations; advise drivers to reduce speed near curb drains.`;

  const advisories = [
    { audience: 'Commuters', priority: commuterPriority, text: commuterText },
    { audience: 'Pedestrians', priority: pedestrianPriority, text: pedestrianText },
    { audience: 'BMTC / Traffic Ops', priority: bmtcPriority, text: bmtcText }
  ];

  const hasElecOrDrain = (Array.isArray(secondaryHazards) ? secondaryHazards : []).some((h) =>
    /bescom|electrical|manhole|drain|rajakaluve|biohazard|sewage/i.test(String(h))
  );

  if (d >= 20 || hasElecOrDrain) {
    advisories.push({
      audience: 'BBMP / BESCOM Emergency',
      priority: d >= 60 ? 'CRITICAL' : 'HIGH',
      text:
        d >= 30
          ? `Dispatch BBMP dewatering pumps, cordon open manholes, and isolate nearby BESCOM feeder pillars/transformers.`
          : `Inspect storm-drain inlets for silt blockage and place reflective cones over vulnerable manholes.`
    });
  }

  return advisories;
}

const BOX_COLORS = {
  reference: '#38bdf8',
  hazard: '#f59e0b',
  vehicle: '#a855f7'
};

function isBlankInput(val) {
  return (
    val === null ||
    val === undefined ||
    typeof val === 'boolean' ||
    typeof val === 'object' ||
    (typeof val === 'string' && val.trim() === '')
  );
}

function clampPercent(val, fallback) {
  if (isBlankInput(val)) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(100, Math.max(0, n)).toFixed(1));
}

/**
 * Build normalized canvas overlay markers for interactive rendering.
 */
function buildOverlayMarkers(depthCm, depthInches, detectedAnchor, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const d = sanitizeDepthCm(depthCm);
  const rawY = isBlankInput(opts.waterLineYPercent) ? Number.NaN : Number(opts.waterLineYPercent);
  const waterLineYPercent = Number.isFinite(rawY)
    ? Math.round(Math.min(95, Math.max(10, rawY)))
    : Math.round(Math.max(25, Math.min(88, 86 - d * 0.55)));

  const waterLineLabel = `Est. Water Surface (~${d} cm / ${depthInches} in)`;

  const rawBoxes = Array.isArray(opts.boundingBoxes) ? opts.boundingBoxes : [];
  const boundingBoxes = rawBoxes
    .filter((b) => b && typeof b === 'object')
    .map((b, idx) => {
      const type = ['reference', 'hazard', 'vehicle'].includes(b.type) ? b.type : 'reference';
      let xPercent = clampPercent(b.xPercent, 25);
      if (xPercent > 96) xPercent = 96;
      let widthPercent = Math.max(4, clampPercent(b.widthPercent, 22));
      if (xPercent + widthPercent > 100) {
        widthPercent = Number(Math.max(4, 100 - xPercent).toFixed(1));
      }

      let yPercent = clampPercent(b.yPercent, Math.max(10, waterLineYPercent - 14));
      if (yPercent > 96) yPercent = 96;
      let heightPercent = Math.max(4, clampPercent(b.heightPercent, 20));
      if (yPercent + heightPercent > 100) {
        heightPercent = Number(Math.max(4, 100 - yPercent).toFixed(1));
      }

      const defaultId = `${type.slice(0, 3)}-${idx + 1}`;
      const boxId = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : defaultId;
      const defaultLabel =
        detectedAnchor && typeof detectedAnchor.name === 'string' && detectedAnchor.name.trim()
          ? detectedAnchor.name.trim()
          : 'Reference Marker';
      const boxLabel = typeof b.label === 'string' && b.label.trim() ? b.label.trim() : defaultLabel;

      return {
        id: boxId,
        type,
        label: boxLabel,
        xPercent,
        yPercent,
        widthPercent,
        heightPercent,
        color: typeof b.color === 'string' && b.color.trim() ? b.color.trim() : BOX_COLORS[type]
      };
    });

  if (boundingBoxes.length === 0) {
    const boxY = Math.max(8, Math.min(72, waterLineYPercent - 16));
    boundingBoxes.push({
      id: 'ref-1',
      type: 'reference',
      label: `${detectedAnchor ? detectedAnchor.name : 'Reference Anchor'} (~${d} cm)`,
      xPercent: 28,
      yPercent: boxY,
      widthPercent: 26,
      heightPercent: 22,
      color: BOX_COLORS.reference
    });
  }

  return {
    waterLineYPercent,
    waterLineLabel,
    boundingBoxes
  };
}

/**
 * Deterministic, monotonic calibration from reference anchor and submersion ratio.
 */
function calibrateDepth(anchorKey, submersionRatio = 1.0, secondaryHazards = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedKey = resolveAnchorKey(anchorKey);
  const anchor = REFERENCE_ANCHORS[resolvedKey];

  const parsedRatio = isBlankInput(submersionRatio) ? Number.NaN : Number(submersionRatio);
  const clampedRatio = Number.isFinite(parsedRatio)
    ? Math.min(1.5, Math.max(0.1, parsedRatio))
    : 1.0;

  const depthCm = Math.max(1, Math.round(anchor.typicalHeightCm * clampedRatio));
  const depthInches = Number((depthCm / 2.54).toFixed(1));

  const severity = calculateSeverity(depthCm);
  const vehicleClearance = evaluateVehicleClearance(depthCm);
  const mergedHazards = deriveSecondaryHazards(depthCm, secondaryHazards, opts);
  const advisories = generateAdvisories(depthCm, severity, mergedHazards, vehicleClearance);

  const detectedAnchor = {
    key: resolvedKey,
    name: anchor.name,
    typicalBaselineCm: anchor.typicalHeightCm,
    submersionRatio: Number(clampedRatio.toFixed(3))
  };

  const overlayMarkers = buildOverlayMarkers(depthCm, depthInches, detectedAnchor, opts);

  return {
    depthCm,
    depthInches,
    detectedAnchor,
    severity,
    vehicleClearance,
    secondaryHazards: mergedHazards,
    advisories,
    overlayMarkers,
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  REFERENCE_ANCHORS,
  ANCHOR_ALIASES,
  resolveAnchorKey,
  calculateSeverity,
  evaluateVehicleClearance,
  deriveSecondaryHazards,
  generateAdvisories,
  buildOverlayMarkers,
  calibrateDepth
};
