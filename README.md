# HydroWatch — Urban Flood Resilience Platform & Depth Analyzer

A Bengaluru-focused urban flood monitoring and reference-calibrated depth analysis platform. Upload street-level flood photos (or test 4 built-in Bengaluru corridor presets) to estimate water depth, flood severity, vehicle passability, and secondary life-safety hazards with interactive canvas overlays.

## Key Features
- **Reference-Object Depth Calibration (`lib/depth-calibration.js`):** Estimates water depth (cm & inches) from urban visual anchors (`pedestrian_ankle`, `curb_sidewalk`, `car_wheel_half`, `pedestrian_knee`, `car_bumper`, `suv_door_sill`, etc.).
- **Local Vision AI + Seamless Fallback (`lib/ollama-vision.js`):** Integrates local Ollama (`qwen3.5:4b` vision model) with structured JSON schema output and automatic fallback to the built-in deterministic heuristic engine.
- **4 Bengaluru Flood Presets (`lib/sample-data.js` & `public/samples/`):**
  - **Koramangala** (Minimal, ~8 cm)
  - **Silk Board** (Moderate, ~23 cm)
  - **Hebbal Underpass** (Severe, ~45 cm)
  - **Bellandur** (Critical, ~68 cm)
- **Emergency Command Center UI (`public/`):** Drag-and-drop photo upload, interactive HTML5 `<canvas>` water-line & bounding-box overlays, 4-tier severity gauge, vehicle clearance matrix (Two-Wheelers, Sedans, SUVs, Buses/Trucks), and commuter/municipal advisories.
- **Zero-Dependency Node.js Server (`server.js`):** Built-in `node:http` REST API (`GET /api/health`, `GET /api/models`, `GET /api/samples`, `POST /api/analyze-image`) with a 15 MB payload guard and path-traversal protection.

## Quick Start

### 1. (Optional) Start Local Ollama Vision Model
```powershell
ollama serve
```
*(Requires `qwen3.5:4b`. If Ollama is not running, HydroWatch automatically uses the built-in deterministic calibration engine.)*

### 2. Start the Server
```powershell
npm start
```
Open **http://localhost:3000** in your browser.

## Running Tests
```powershell
# Unit & contract tests (36 checks)
npm run test:unit

# Full E2E verification suite (Tiers 1–5)
npm test
```

## Project Structure
- `server.js` — Node.js HTTP server & REST API
- `lib/` — Depth calibration engine, Ollama vision integration, and Bengaluru sample presets
- `public/` — Emergency Command Center web UI and bundled sample JPEGs (`public/samples/`)
- `test/` — Unit tests (`unit_m1.js`, `unit_m2.js`, `unit_m3.js`) and E2E verification suite (`verify_analyzer.js`, `e2e/`)
