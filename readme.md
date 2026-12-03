# 📍 WiFi Geolocate Worker

![Geolocation Demo](https://img.shields.io/badge/Geolocate-WiFi%20Positioning-blue?style=for-the-badge&logo=wifi&logoColor=white)

> Cloudflare Worker that proxies Apple's Wi-Fi positioning service. Provide one or more Wi-Fi access point BSSIDs (MAC addresses) and the worker returns the latitude/longitude Apple has on record. When you include signal strength readings, the worker also performs a weighted centroid to approximate the device position.

## ✨ Features
- 🌐 Accepts single or batched BSSID lookups over HTTP (GET or POST JSON)
- ✅ Normalises and validates BSSIDs/signals before querying Apple
- 📊 Summarises per-BSSID signal samples when provided
- 🎯 Computes a weighted-centroid estimate when multiple signals are supplied
- 🔄 Falls back to Cloudflare's IP-based geolocation when Apple returns nothing
- 🗺️ Reverse geocoding - converts coordinates to human-readable addresses (optional)
- 🔄 Smart auto-upgrade - automatically retries with `all=true` if no results found

## 📋 Prerequisites
- **Node.js 18+** - Required to run Wrangler CLI. Install from [nodejs.org](https://nodejs.org/) or use a version manager like [Volta](https://volta.sh/) or [nvm](https://github.com/nvm-sh/nvm)
- **Wrangler CLI** - Cloudflare's command-line tool for Workers development. See [installation guide](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- **Cloudflare account** - With Workers enabled (works with free plans at [cloudflare.com](https://cloudflare.com))

## 🛠️ Wrangler Installation
Install Wrangler locally in your project (recommended) or globally:

**Local installation (recommended):**
```bash
npm install -D wrangler@latest
```

**Global installation:**
```bash
npm install -g wrangler@latest
```

**Check installation:**
```bash
npx wrangler --version
```

## ⚙️ Setup
1. 📦 Install project dependencies:
   ```bash
   npm install
   ```

2. 🔐 Authenticate Wrangler with your Cloudflare account (one-time setup):
   ```bash
   npx wrangler login
   ```
   This will open your browser to authenticate with Cloudflare. After authentication, you can close the browser tab and return to your terminal.

3. ⚙️ Verify your Wrangler configuration:
   ```bash
   npx wrangler whoami
   ```
   This should display your Cloudflare account email if authentication was successful.

## 🛠️ Local Development
Run the worker locally with Wrangler's dev server:
```bash
npx wrangler dev
```

Requests sent to the printed local endpoint (default `http://127.0.0.1:8787`) will be formatted & forwarded to Apple's service and return the worker's JSON payload.

Run the API regression tests with `npm test` on Node.js 22 or later. These tests use simulated responses from Apple and Nominatim.

## 🚀 Deployment
Publish the worker to Cloudflare:
```bash
npx wrangler deploy
```
The deployment uses `wrangler.toml`, which points to `worker/index.js` and enables Smart Placement plus log streaming.

## 📡 API Reference

### 🌐 GET `/`
Lookup a single access point by query string:
```
GET https://<your-worker>.workers.dev/?bssid=34:DB:FD:43:E3:A1&all=true&reverseGeocode=true
```
- `bssid` (required): 12 hexadecimal characters. Colons, hyphens, dots and whitespace are accepted as separators.
- `all` (optional): Return every access point Apple responds with (`true`/`1`/`yes`). Defaults to `false`, which limits results to the requested BSSID(s).
- `reverseGeocode` (optional): Convert coordinates to human-readable addresses (`true`/`1`/`yes`). Defaults to `false`.

### 📮 POST `/`
Submit JSON to query multiple access points and optionally include received signal strength indicator (RSSI) values in dBm.
```json
{
  "accessPoints": [
    { "bssid": "34:DB:FD:43:E3:A1", "signal": -52 },
    { "bssid": "34:DB:FD:43:E3:B2", "signal": -60 },
    { "bssid": "34:DB:FD:40:01:10", "signal": -70 }
  ],
  "all": false,
  "reverseGeocode": true
}
```
- `accessPoints`: Array of objects with `bssid` (string) and optional `signal` (number). For one access point, you can send `bssid` and optional `signal` at the top level.
- `all` (optional): Same behaviour as the query parameter.
- `reverseGeocode` (optional): Convert coordinates to human-readable addresses (`true`/`1`/`yes`). Defaults to `false`.

### 📄 Response Shape
A successful lookup returns JSON similar to:
```json
{
  "query": {
    "accessPoints": [
      { "bssid": "34:db:fd:43:e3:a1", "signal": -52 }
    ],
    "all": false
  },
  "found": true,
  "mapUrl": "https://www.google.com/maps/search/?api=1&query=48.856613%2C2.352222",
  "results": [
    {
      "bssid": "34:db:fd:43:e3:a1",
      "latitude": 48.856613,
      "longitude": 2.352222,
      "mapUrl": "https://www.google.com/maps/search/?api=1&query=48.856613%2C2.352222",
      "signal": -52,
      "signalCount": 1,
      "signalMin": -52,
      "signalMax": -52,
      "address": {
        "displayName": "Champs-Élysées, Paris, Île-de-France, France",
        "address": {
          "road": "Champs-Élysées",
          "city": "Paris",
          "state": "Île-de-France",
          "country": "France"
        }
      }
    }
  ]
}
```

When at least two requested access points have coordinates and RSSI samples, `triangulated` contains the weighted centroid, the number of access points used and the sum of their weights.

When Apple returns no usable coordinates, `found` is `false` and `results` is empty. If Cloudflare provides valid GeoIP coordinates, the response also includes `fallback`:
```json
{
  "query": {
    "accessPoints": [
      { "bssid": "12:34:56:78:90:ab", "signal": -65 }
    ],
    "all": false
  },
  "found": false,
  "results": [],
  "mapUrl": "https://www.google.com/maps/search/?api=1&query=40.7128%2C-74.006",
  "fallback": {
    "latitude": 40.7128,
    "longitude": -74.006,
    "mapUrl": "https://www.google.com/maps/search/?api=1&query=40.7128%2C-74.006",
    "precision": "city",
    "source": "cloudflare-geoip",
    "country": "US",
    "region": "New York",
    "city": "New York",
    "postalCode": "10001"
  }
}
```

- Each result, `triangulated` and `fallback` has its own `mapUrl` when present. The top-level `mapUrl` points to the centroid when available, otherwise to the first exact BSSID match, the first nearby result or the GeoIP fallback, in that order. If no coordinates are available, the response omits `mapUrl`. [Google Maps URLs](https://developers.google.com/maps/documentation/urls/get-started#search-action)
- Validation failures return HTTP 400 with an `error` message.
- Apple network errors, unsuccessful HTTP responses and malformed responses return HTTP 502. An unsuccessful Apple HTTP response also includes its `status`.
- The Apple lookup has a 10-second budget across the batch and automatic retry. A timeout returns HTTP 504.
- When `reverseGeocode=true`, an `address` may appear in a result or in `triangulated`.
- When `all=false` finds no results, the Worker retries with `all=true`. If the retry succeeds, the response sets `autoUpgraded: true` and `query.all: true`. If both attempts miss, `query.all` remains `false`.

## 🔄 Smart Auto-Upgrade

When you query with `all=false` (or omit the parameter), the worker first attempts to find the exact BSSID you requested. If Apple doesn't have that specific BSSID in their database, the worker automatically retries with `all=true` to find nearby access points.

**How it works:**
1. Initial query with your `all` preference (default: `false`)
2. If no results found and `all=false`, automatically retry with `all=true`
3. If results found after retry, response includes `autoUpgraded: true`

**Example:**
```bash
# Query for a BSSID not in Apple's database
GET /?bssid=f8:ab:05:03:e9:40&all=false

# Response includes nearby access points and indicates auto-upgrade
{
  "query": {
    "accessPoints": [{"bssid": "f8:ab:05:03:e9:40", "signal": null}],
    "all": true  // ← Upgraded from false
  },
  "found": true,
  "autoUpgraded": true,  // ← Indicates automatic retry occurred
  "results": [ /* nearby access points */ ]
}
```

This feature improves the user experience by automatically providing useful results even when the exact BSSID isn't available.

## 🗺️ Reverse Geocoding Behavior

When `reverseGeocode=true` is specified, the worker intelligently decides which coordinates to geocode:

**Smart Geocoding Strategy:**

1. **Triangulated location exists** (multiple BSSIDs with signal strengths):
   - ✅ Only the **triangulated position** gets geocoded
   - ❌ Individual access points do NOT get geocoded
   - The weighted centroid estimates the device position from access point coordinates and signal strengths.

2. **No triangulation** (single BSSID or no signals):
   - **Exact matches**: If your requested BSSID(s) are found, only those get geocoded
   - **No exact matches**: Only the first result gets geocoded
   - **Multiple requests**: All exact matches get geocoded

The reverse geocoding step has a shared 3-second budget per incoming request. The Worker returns the coordinates and any addresses fetched before the deadline.

**Examples:**
```bash
# With triangulation: Only triangulated location gets address
POST / {
  "accessPoints": [
    {"bssid": "aa:bb:cc:dd:ee:f1", "signal": -52},
    {"bssid": "aa:bb:cc:dd:ee:f2", "signal": -60},
    {"bssid": "aa:bb:cc:dd:ee:f3", "signal": -45}
  ],
  "reverseGeocode": true
}
# → 3 results (no addresses), triangulated object has address ✅

# Without triangulation: Exact match gets address
GET /?bssid=34:49:5b:af:62:f5&reverseGeocode=true
# → 1 result with address data

# No exact match (auto-upgraded): First result gets address
GET /?bssid=02:00:00:00:00:01&all=false&reverseGeocode=true
# → 6 nearby results, only first has address data
```

## 📝 Data Notes
- BSSIDs are normalised to lowercase colon-separated hex (e.g., `aa:bb:cc:dd:ee:ff`).
- Signal values are interpreted as RSSI in dBm and clamped between -120 and -5 when computing weights.
- The public Nominatim service limits the application to 1 request per second across all Worker instances. [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/)

## ⚠️ Caveats
Apple's Wi-Fi positioning service is undocumented and may change without notice. Use this worker responsibly and respect local laws and Apple terms of service.

## 🙏 Credits
This project builds upon foundational research and implementations in Wi-Fi geolocation:

**Academic Research:**
- **[François-Xavier AGUESSY](https://fx.aguessy.fr/resources/pdf-articles/Rapport-PFE-interception-SSL-analyse-localisation-smatphones.pdf)** - Comprehensive academic study on SSL interception and smartphone geolocation data analysis
- **[Côme DEMOUSTIER](https://www.linkedin.com/in/c%C3%B4me-demoustier-54943a45/)** - Co-author of the groundbreaking research on Apple's geolocation protocols

**Open Source Implementation:**
- **[Darko Sancanin](https://github.com/darkosancanin)** - Creator of **[Apple BSSID Locator](https://github.com/darkosancanin/apple_bssid_locator)**, the original Python tool for Wi-Fi access point geolocation

This Cloudflare Worker version adapts these concepts for serverless HTTP API deployment while maintaining compatibility with Apple's Location Services API and protocol buffer structures documented in the original research. However we didn't implement the cell towers part.

---

## 🔗 Useful Links

- **💻 Coded with the help of Cursor** - [Cursor IDE](https://go.gonzague.me/cursor) - The AI-powered code editor that helped build this project
- **🏠 For hosting, check out Hetzner** - [Hetzner Cloud](https://go.gonzague.me/hetzner) - Reliable cloud hosting with excellent performance
- **🛡️ For great DNS protection, use NextDNS** - [NextDNS](https://go.gonzague.me/nextdns) - Advanced DNS security and privacy protection
