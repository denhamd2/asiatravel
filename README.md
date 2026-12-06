# Pocket FX — SGD ⇄ EUR

A mobile-first currency converter for the Southeast Asia trip. Type SGD, see EUR instantly. Tap banknotes to count cash in your hand. A "Local tips" button uses your GPS (or a typed place) to search the live web for nearby happy hours, food deals, landmarks, and photo spots.

## How it's put together

- **Frontend**: React (Vite) — everything in `src/App.jsx`
- **Server**: `server.js` serves the built site and uses Gemini for Local tips. Tag translation uses DeepSeek V4.1 Flash through Kie.ai, or Gemini when only the direct Google key is configured. API keys stay on the server.

## Deploy on Railway

1. In Railway: **New Project → Deploy from GitHub repo** → pick this repo
2. Once created, open the service → **Variables** → add:
   - Add `KIE_API_KEY` to use Kie.ai for Local tips and tag translation, or `GEMINI_API_KEY` to use Google directly. If both are set, the app uses Kie.ai.
3. **Settings → Networking → Generate Domain** to get your public URL
4. Open that URL on your phone → Chrome menu → **Add to Home screen**

Railway auto-detects Node, runs `npm install`, `npm run build`, then `npm start`. No other config needed.

> Currency conversion and camera price recognition run without an API key. Local tips and tag translation require one.

## Run locally (optional)

```bash
npm install
npm run build
npm start
# open http://localhost:3000
```

## Updating the exchange rate

The default rate (1 SGD = 0.678 EUR, mid-market 5 Jul 2026) is set in `src/App.jsx` (`DEFAULT_RATE`). You can also just tap the rate in the app to override it — it's saved on your device.

## Optional: real photos, ratings and review links

Add a `PLACES_API_KEY` variable in Railway (a Google Cloud key with **Places API (New)** enabled). Without it, results simply show no photos or ratings — nothing is ever invented.
