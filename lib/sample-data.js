/**
 * sample-data.js
 * Bengaluru Flood Presets & Bundled Local Sample Asset Loader (R4)
 */

const fs = require('node:fs');
const path = require('node:path');

const SAMPLES_DIR = path.join(__dirname, '..', 'public', 'samples');

const SAMPLES = [
  {
    id: 'koramangala',
    name: 'Koramangala',
    location: 'Koramangala 4th Block / Inner Ring Road',
    ward: 'Ward 151 — Koramangala',
    coordinates: { lat: 12.9352, lng: 77.6245 },
    imageUrl: '/samples/koramangala.jpg',
    localImagePath: 'public/samples/koramangala.jpg',
    expectedSeverity: 'Minimal',
    defaultAnchor: 'curb_sidewalk',
    defaultSubmersionRatio: 0.55,
    defaultWaterLineYPercent: 62,
    defaultBoundingBoxes: [
      {
        id: 'ref-1',
        type: 'reference',
        label: 'Parked Two-Wheelers & Curb (~8 cm)',
        xPercent: 31,
        yPercent: 58,
        widthPercent: 24,
        heightPercent: 28,
        color: '#38bdf8'
      },
      {
        id: 'haz-1',
        type: 'hazard',
        label: 'BESCOM Transformer Cage Proximity',
        xPercent: 72,
        yPercent: 52,
        widthPercent: 25,
        heightPercent: 32,
        color: '#f59e0b'
      }
    ],
    defaultHazards: [
      'Reduced road traction & hidden asphalt potholes',
      'Gutter drainage backflow near Inner Ring Road'
    ],
    summary:
      'Shallow monsoon sheet runoff (~8 cm) across Koramangala parking lane and curb; two-wheelers remain passable at reduced speed while gutter drains and nearby fenced transformer bay require monitoring.',
    attribution: {
      source: 'Wikimedia Commons',
      title: 'File:Bangalore monsoon.jpg',
      author: 'Wikimedia Commons contributor',
      license: 'CC BY 2.0',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Bangalore_monsoon.jpg?width=1024',
      sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Bangalore_monsoon.jpg'
    }
  },
  {
    id: 'silk-board',
    name: 'Silk Board',
    location: 'Silk Board Junction / Outer Ring Road',
    ward: 'Ward 174 — HSR Layout / Madivala',
    coordinates: { lat: 12.9177, lng: 77.6238 },
    imageUrl: '/samples/silk-board.jpg',
    localImagePath: 'public/samples/silk-board.jpg',
    expectedSeverity: 'Moderate',
    defaultAnchor: 'car_wheel_half',
    defaultSubmersionRatio: 0.75,
    defaultWaterLineYPercent: 65,
    defaultBoundingBoxes: [
      {
        id: 'ref-1',
        type: 'reference',
        label: 'Hatchback Wheel Hub (~23 cm)',
        xPercent: 0,
        yPercent: 48,
        widthPercent: 16,
        heightPercent: 23,
        color: '#38bdf8'
      },
      {
        id: 'veh-1',
        type: 'vehicle',
        label: 'Scooter — Two-Wheelers Impassable (>20 cm)',
        xPercent: 39,
        yPercent: 50,
        widthPercent: 7,
        heightPercent: 13,
        color: '#ef4444'
      },
      {
        id: 'haz-1',
        type: 'hazard',
        label: 'Submerged Storm Drain & Roadwork Zone',
        xPercent: 52,
        yPercent: 54,
        widthPercent: 26,
        heightPercent: 24,
        color: '#f59e0b'
      }
    ],
    defaultHazards: [
      'Open or dislodged storm-drain covers along ORR service road',
      'Two-wheeler silencer backflow & stalled commuter bottleneck',
      'Hidden road craters under turbid runoff'
    ],
    summary:
      'Moderate arterial flooding (~23 cm) along Bengaluru carriageway reaching sedan lower wheel hubs; two-wheelers face silencer backflow and stalling while low sedans must proceed with caution.',
    attribution: {
      source: 'Wikimedia Commons',
      title: 'File:Flooding in Bangalore 3.jpg',
      author: 'Shyamal',
      license: 'CC BY-SA 4.0',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Flooding_in_Bangalore_3.jpg?width=1280',
      sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Flooding_in_Bangalore_3.jpg'
    }
  },
  {
    id: 'hebbal-underpass',
    name: 'Hebbal Underpass',
    location: 'Hebbal Flyover Underpass / Bellary Road',
    ward: 'Ward 21 — Hebbal',
    coordinates: { lat: 13.0358, lng: 77.5970 },
    imageUrl: '/samples/hebbal-underpass.jpg',
    localImagePath: 'public/samples/hebbal-underpass.jpg',
    expectedSeverity: 'Severe',
    defaultAnchor: 'pedestrian_knee',
    defaultSubmersionRatio: 1.0,
    defaultWaterLineYPercent: 56,
    defaultBoundingBoxes: [
      {
        id: 'ref-1',
        type: 'reference',
        label: 'Underpass Wall Curb & Knee Benchmark (~45 cm)',
        xPercent: 14,
        yPercent: 48,
        widthPercent: 44,
        heightPercent: 36,
        color: '#38bdf8'
      },
      {
        id: 'haz-1',
        type: 'hazard',
        label: 'Underpass Bowl Accumulation & Drain Backflow',
        xPercent: 52,
        yPercent: 52,
        widthPercent: 22,
        heightPercent: 26,
        color: '#ef4444'
      }
    ],
    defaultHazards: [
      'Underpass bowl accumulation — sedans float & hydrolock',
      'BMTC low-floor Volvo bus restriction (>25–35 cm electronics risk)',
      'Submerged median barriers & BESCOM junction box leakage risk'
    ],
    summary:
      'Severe knee-deep underpass bowl flooding (~45 cm) submerging roadway curbs and retaining walls; completely impassable for two-wheelers and sedans, and hazardous for BMTC low-floor Volvo buses.',
    attribution: {
      source: 'Wikimedia Commons',
      title: 'File:Flooded underpass beneath the A1 - geograph.org.uk - 7667772.jpg',
      author: 'Jonathan Thacker',
      license: 'CC BY-SA 2.0',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Flooded_underpass_beneath_the_A1_-_geograph.org.uk_-_7667772.jpg?width=1024',
      sourcePageUrl:
        'https://commons.wikimedia.org/wiki/File:Flooded_underpass_beneath_the_A1_-_geograph.org.uk_-_7667772.jpg'
    }
  },
  {
    id: 'bellandur',
    name: 'Bellandur',
    location: 'Bellandur Lake / Ecospace Outer Ring Road',
    ward: 'Ward 150 — Bellandur',
    coordinates: { lat: 12.9260, lng: 77.6762 },
    imageUrl: '/samples/bellandur.jpg',
    localImagePath: 'public/samples/bellandur.jpg',
    expectedSeverity: 'Critical',
    defaultAnchor: 'car_hood_grille',
    defaultSubmersionRatio: 0.9,
    defaultWaterLineYPercent: 38,
    defaultBoundingBoxes: [
      {
        id: 'ref-1',
        type: 'reference',
        label: 'Hatchback Wheel Arch & Grille Line (~68 cm)',
        xPercent: 16,
        yPercent: 4,
        widthPercent: 64,
        heightPercent: 38,
        color: '#38bdf8'
      },
      {
        id: 'veh-1',
        type: 'vehicle',
        label: 'Submerged Two-Wheelers — Total Closure',
        xPercent: 48,
        yPercent: 22,
        widthPercent: 36,
        heightPercent: 28,
        color: '#ef4444'
      },
      {
        id: 'haz-1',
        type: 'hazard',
        label: 'BESCOM Electrical & UGD Biohazard Zone',
        xPercent: 6,
        yPercent: 44,
        widthPercent: 56,
        heightPercent: 34,
        color: '#ef4444'
      }
    ],
    defaultHazards: [
      'Exposed BESCOM electrical lines & submerged transformer electrocution hazard',
      'Bellandur rajakaluve & UGD sewage overflow (leptospirosis biohazard)',
      'Total vehicle immobilization & hydrodynamic sweep risk'
    ],
    summary:
      'Critical inundation (~68 cm) submerging parked motorcycles above seats and hatchbacks up to fender/grille height; total road closure required with high BESCOM electrical and UGD sewage biohazard risk.',
    attribution: {
      source: 'Wikimedia Commons',
      title: 'File:Vehicles submerged.jpg',
      author: 'Palanis1',
      license: 'CC BY-SA 4.0',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Vehicles_submerged.jpg?width=1280',
      sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Vehicles_submerged.jpg'
    }
  }
];

function cloneSample(sample) {
  return structuredClone(sample);
}

/**
 * Return cloned metadata list of all 4 Bengaluru flood presets.
 */
function getAllSamples() {
  return SAMPLES.map(cloneSample);
}

/**
 * Look up a preset by id (case-insensitive, trimmed). Returns null if not found.
 */
function getSampleById(id) {
  if (typeof id !== 'string') return null;
  const normalized = id.trim().toLowerCase();
  if (!normalized) return null;
  const found = SAMPLES.find((s) => s.id.toLowerCase() === normalized);
  return found ? cloneSample(found) : null;
}

/**
 * Load the locally bundled JPEG for a preset and return its raw base64 string.
 */
function loadSampleImageBase64(id) {
  const sample = getSampleById(id);
  if (!sample) {
    throw new Error(`Unknown flood sample preset: "${id}"`);
  }

  const filePath = path.join(SAMPLES_DIR, `${sample.id}.jpg`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Sample image file missing on disk: ${filePath}`);
  }

  const buf = fs.readFileSync(filePath);
  if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    throw new Error(`Sample image is not a valid JPEG: ${filePath}`);
  }

  return buf.toString('base64');
}

module.exports = {
  SAMPLES,
  getAllSamples,
  getSampleById,
  loadSampleImageBase64
};
