# HydroWatch — Urban Flood Resilience Platform & Depth Analyzer

A Bengaluru-focused urban flood monitoring and reference-calibrated depth analysis platform. Upload street-level flood photos (or test 4 built-in Bengaluru corridor presets) to estimate water depth, flood severity, vehicle passability, and secondary life-safety hazards with interactive canvas overlays.

## Key Features
- **Reference-Object Depth Calibration (`lib/depth-calibration.js`):** Estimates water depth (cm & inches) from urban visual anchors (`pedestrian_ankle`, `curb_sidewalk`, `car_wheel_half`, `pedestrian_knee`, `car_bumper`, `suv_door_sill`, etc.).
- **3-Engine Analysis Selector (`lib/ollama-vision.js` & `lib/gemini-vision.js`):**
  - **Local Qwen (`qwen3.5:4b` via Ollama):** Structured chain-of-thought JSON schema, per-vehicle submersion classification, and multi-anchor consensus.
  - **Gemini API (`gemini-3.5-flash-lite`):** Free-tier cloud vision via Google AI Studio (`GEMINI_API_KEY` env var or UI input).
  - **Heuristic (Offline Deterministic):** Built-in calibration engine with automatic seamless fallback if Ollama or Gemini is unavailable.
- **4 Bengaluru Flood Presets (`lib/sample-data.js` & `public/samples/`):**
  - **Koramangala** (Minimal, ~8 cm)
  - **Silk Board** (Moderate, ~23 cm)
  - **Hebbal Underpass** (Severe, ~45 cm)
  - **Bellandur** (Critical, ~68 cm)
- **Emergency Command Center UI (`public/`):** Drag-and-drop photo upload, interactive HTML5 `<canvas>` water-line & bounding-box overlays, 4-tier severity gauge, vehicle clearance matrix (Two-Wheelers, Sedans, SUVs, Buses/Trucks), and commuter/municipal advisories.
- **Zero-Dependency Node.js Server (`server.js`):** Built-in `node:http` REST API (`GET /api/health`, `GET /api/models`, `GET /api/samples`, `POST /api/analyze-image`) with a 15 MB payload guard and path-traversal protection.

## Quick Start

### 1. (Optional) Configure a Vision Model
- **Local Ollama (`qwen3.5:4b`):**
  ```powershell
  ollama serve
  ```
- **Gemini API (`gemini-3.5-flash-lite`):**  
  Create a free API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey) and either paste it into the UI or set it before starting:
  ```powershell
  $env:GEMINI_API_KEY="your-api-key"
  ```
*(If neither is configured, HydroWatch automatically uses the built-in deterministic heuristic engine.)*

### 2. Start the Server
```powershell
node server.js
```
Open **http://localhost:3000** in your browser.

## Running Tests
```powershell
# Unit & contract tests (38 checks)
npm run test:unit

# Full E2E verification suite (Tiers 1–5, 143 checks)
npm test
```

## Project Structure
- `server.js` — Node.js HTTP server & REST API
- `lib/` — Depth calibration engine, Ollama `qwen3.5:4b` vision, Gemini API vision, and Bengaluru sample presets
- `public/` — Emergency Command Center web UI and bundled sample JPEGs (`public/samples/`)
- `test/` — Unit tests (`unit_m1.js`, `unit_m2.js`, `unit_m3.js`) and E2E verification suite (`verify_analyzer.js`, `e2e/`)
