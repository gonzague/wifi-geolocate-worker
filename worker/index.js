import { AppleServiceError, requestAppleDevices } from './apple-location.js';

const APPLE_LOOKUP_TIMEOUT_MS = 10_000;
const REVERSE_GEOCODING_TIMEOUT_MS = 3_000;

class RequestError extends Error {}

export default {
  async fetch(request) {
    try {
      const { accessPoints: rawAccessPoints, includeAll, reverseGeocode } = await extractParams(request);
      const accessPoints = rawAccessPoints.map((point) => {
        const bssid = normalizeBssid(point.bssid);
        if (!bssid) {
          throw new RequestError('Each BSSID must contain 12 hexadecimal characters, optionally separated by colons, hyphens, dots or whitespace.');
        }
        return { bssid, signal: normalizeSignal(point.signal) };
      });
      const requestedBssids = new Set(accessPoints.map((point) => point.bssid));
      const lookupSignal = AbortSignal.timeout(APPLE_LOOKUP_TIMEOUT_MS);
      const devices = await collectAppleDevices(requestedBssids, includeAll, lookupSignal);
      let result = formatResults(devices, accessPoints, includeAll);

      if (!result.found && !includeAll) {
        const nearbyDevices = await collectAppleDevices(requestedBssids, true, lookupSignal);
        const retry = formatResults(nearbyDevices, accessPoints, true);
        if (retry.found) {
          result = { ...retry, autoUpgraded: true };
        }
      }

      if (!result.found) {
        const fallback = extractIpFallback(request.cf);
        if (fallback) {
          result.fallback = fallback;
        }
      } else if (reverseGeocode) {
        await addAddresses(result, requestedBssids);
      }

      const position = result.triangulated
        ?? result.results.find(({ bssid }) => requestedBssids.has(bssid))
        ?? result.results[0]
        ?? result.fallback;
      if (position) {
        result.mapUrl = position.mapUrl;
      }

      return jsonResponse(result);
    } catch (error) {
      if (error instanceof RequestError) {
        return jsonResponse({ error: error.message }, 400);
      }
      if (error instanceof AppleServiceError) {
        return jsonResponse({ error: error.message, ...error.details }, error.statusCode);
      }
      console.error('Unexpected geolocation error:', error);
      return jsonResponse({ error: 'Unexpected error.' }, 500);
    }
  },
};

async function collectAppleDevices(bssids, includeAll, signal) {
  const locations = new Map();
  for (const bssid of bssids) {
    const devices = await requestAppleDevices(bssid, includeAll, signal);
    for (const device of devices) {
      if (!device.bssid || !device.location) {
        continue;
      }
      const normalized = normalizeBssid(device.bssid);
      if (!normalized || locations.has(normalized)) {
        continue;
      }
      const latitude = device.location.latitudeE8 / 1e8;
      const longitude = device.location.longitudeE8 / 1e8;
      if (isValidCoordinates(latitude, longitude)) {
        locations.set(normalized, { bssid: normalized, latitude, longitude });
      }
    }
  }
  return locations.values();
}

async function extractParams(request) {
  const url = new URL(request.url);
  const includeAllQuery = parseBoolean(url.searchParams.get('all'));
  const reverseGeocodeQuery = parseBoolean(url.searchParams.get('reverseGeocode'));
  const method = request.method.toUpperCase();

  if (method !== 'POST') {
    const bssid = url.searchParams.get('bssid');
    if (!bssid) {
      throw new RequestError('Provide `bssid` as a query string parameter or use POST JSON with `accessPoints`.');
    }
    return {
      accessPoints: [{ bssid, signal: null }],
      includeAll: includeAllQuery,
      reverseGeocode: reverseGeocodeQuery,
    };
  }

  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new RequestError('POST requests must use JSON (`application/json`).');
  }

  let body;
  try {
    body = await request.json();
  } catch {
    throw new RequestError('POST body must contain valid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError('POST body must be a JSON object.');
  }

  const includeAllBody = typeof body.all !== 'undefined' ? parseBoolean(String(body.all)) : includeAllQuery;
  const reverseGeocodeBody = typeof body.reverseGeocode !== 'undefined'
    ? parseBoolean(String(body.reverseGeocode))
    : reverseGeocodeQuery;

  if (Array.isArray(body.accessPoints) && body.accessPoints.length > 0) {
    const accessPoints = body.accessPoints.map((point, index) => {
      if (!point || typeof point.bssid !== 'string') {
        throw new RequestError(`accessPoints[${index}].bssid must be a string.`);
      }
      return {
        bssid: point.bssid,
        signal: point.signal ?? null,
      };
    });
    return {
      accessPoints,
      includeAll: includeAllBody,
      reverseGeocode: reverseGeocodeBody,
    };
  }

  if (typeof body.bssid === 'string') {
    return {
      accessPoints: [{ bssid: body.bssid, signal: body.signal ?? null }],
      includeAll: includeAllBody,
      reverseGeocode: reverseGeocodeBody,
    };
  }

  throw new RequestError('POST JSON payload must include `bssid` or an `accessPoints` array with `bssid` values.');
}

function parseBoolean(value) {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value).trim().toLowerCase();
  return normalized === '' || normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function normalizeSignal(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (!Number.isNaN(numeric) && Number.isFinite(numeric)) {
      return numeric;
    }
  }
  throw new RequestError('Signal strength must be a finite number.');
}

function normalizeBssid(input) {
  const hex = input.replace(/[:.\s-]/g, '').toLowerCase();
  return /^[a-f0-9]{12}$/.test(hex) ? hex.match(/../g).join(':') : null;
}

async function lookupAddress(latitude, longitude, signal) {
  try {
    const response = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&zoom=18&addressdetails=1`,
      {
        headers: {
          'User-Agent': 'geolocate-worker/1.0',
        },
        signal,
      }
    );

    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    if (data && data.display_name) {
      return {
        displayName: data.display_name,
        address: data.address || {},
      };
    }
  } catch {
    // Addresses are optional, including when the geocoding deadline expires.
  }
  return null;
}

async function addAddresses(result, requestedBssids) {
  const signal = AbortSignal.timeout(REVERSE_GEOCODING_TIMEOUT_MS);
  const targets = result.triangulated
    ? [result.triangulated]
    : result.results.filter(({ bssid }) => requestedBssids.has(bssid));
  if (targets.length === 0) {
    targets.push(result.results[0]);
  }

  for (const target of targets) {
    if (signal.aborted) {
      break;
    }
    const address = await lookupAddress(target.latitude, target.longitude, signal);
    if (address) {
      target.address = address;
    }
  }
}

function formatResults(devices, requestedAccessPoints, includeAll) {
  const signalsByBssid = new Map();
  for (const point of requestedAccessPoints) {
    const signals = signalsByBssid.get(point.bssid) ?? [];
    if (point.signal !== null) {
      signals.push(point.signal);
    }
    signalsByBssid.set(point.bssid, signals);
  }

  const results = [];
  const triangulationCandidates = [];

  for (const { bssid, latitude, longitude } of devices) {
    const requestedSignals = signalsByBssid.get(bssid);
    if (!includeAll && !requestedSignals) {
      continue;
    }
    const signals = requestedSignals ?? [];
    results.push({
      bssid,
      latitude,
      longitude,
      mapUrl: googleMapsUrl(latitude, longitude),
      ...summarizeSignals(signals),
    });

    const weight = signals.reduce((total, signal) => total + weightFromSignal(signal), 0);
    if (weight > 0) {
      triangulationCandidates.push({ latitude, longitude, weight });
    }
  }

  const triangulated = computeTriangulatedLocation(triangulationCandidates);
  const response = {
    query: {
      accessPoints: requestedAccessPoints,
      all: includeAll,
    },
    found: results.length > 0,
    results,
  };

  if (triangulated) {
    response.triangulated = {
      latitude: triangulated.latitude,
      longitude: triangulated.longitude,
      mapUrl: googleMapsUrl(triangulated.latitude, triangulated.longitude),
      pointsUsed: triangulated.pointsUsed,
      weightSum: triangulated.weightSum,
      method: 'weighted-centroid',
      signalWeightModel: '10^(dBm/10)',
    };
  }

  return response;
}

function summarizeSignals(signals) {
  if (!Array.isArray(signals) || signals.length === 0) {
    return null;
  }
  let min = signals[0];
  let max = signals[0];
  let total = 0;
  for (const value of signals) {
    min = Math.min(min, value);
    max = Math.max(max, value);
    total += value;
  }
  const average = total / signals.length;
  return {
    signal: Number(average.toFixed(2)),
    signalCount: signals.length,
    signalMin: min,
    signalMax: max,
  };
}

function weightFromSignal(signal) {
  if (!Number.isFinite(signal)) {
    return 0;
  }
  const clamped = Math.max(Math.min(signal, -5), -120);
  return Math.pow(10, clamped / 10);
}

function computeTriangulatedLocation(points) {
  if (!Array.isArray(points) || points.length < 2) {
    return null;
  }

  let totalWeight = 0;
  let x = 0;
  let y = 0;
  let z = 0;

  for (const point of points) {
    const weight = point.weight;
    if (!(weight > 0)) {
      continue;
    }
    const latRad = toRadians(point.latitude);
    const lonRad = toRadians(point.longitude);
    const cosLat = Math.cos(latRad);

    x += cosLat * Math.cos(lonRad) * weight;
    y += cosLat * Math.sin(lonRad) * weight;
    z += Math.sin(latRad) * weight;
    totalWeight += weight;
  }

  if (totalWeight <= 0) {
    return null;
  }

  x /= totalWeight;
  y /= totalWeight;
  z /= totalWeight;

  const hyp = Math.sqrt(x * x + y * y);
  const latitude = Math.atan2(z, hyp);
  const longitude = Math.atan2(y, x);

  return {
    latitude: Number(toDegrees(latitude).toFixed(7)),
    longitude: Number(toDegrees(longitude).toFixed(7)),
    pointsUsed: points.length,
    weightSum: totalWeight,
  };
}

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function toDegrees(radians) {
  return (radians * 180) / Math.PI;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function isValidCoordinates(latitude, longitude) {
  return Number.isFinite(latitude) && Math.abs(latitude) <= 90
    && Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

function googleMapsUrl(latitude, longitude) {
  // Keep the eight decimal places supported by Apple's coordinates, even near zero.
  const coordinates = [latitude, longitude].map((value) => value.toFixed(8).replace(/\.?0+$/, ''));
  const url = new URL('https://www.google.com/maps/search/?api=1');
  url.searchParams.set('query', coordinates.join(','));
  return url.href;
}

function extractIpFallback(cf) {
  if (!String(cf?.latitude ?? '').trim() || !String(cf?.longitude ?? '').trim()) {
    return null;
  }

  const latitude = Number(cf.latitude);
  const longitude = Number(cf.longitude);

  if (!isValidCoordinates(latitude, longitude)) {
    return null;
  }

  const roundedLatitude = Number(latitude.toFixed(6));
  const roundedLongitude = Number(longitude.toFixed(6));
  const response = {
    latitude: roundedLatitude,
    longitude: roundedLongitude,
    mapUrl: googleMapsUrl(roundedLatitude, roundedLongitude),
    precision: cf.metroCode ? 'metro' : 'city',
    source: 'cloudflare-geoip',
  };

  if (cf.metroCode) {
    response.metroCode = cf.metroCode;
  }
  if (cf.country) {
    response.country = cf.country;
  }
  if (cf.region) {
    response.region = cf.region;
  }
  if (cf.city) {
    response.city = cf.city;
  }
  if (cf.postalCode) {
    response.postalCode = cf.postalCode;
  }

  return response;
}
