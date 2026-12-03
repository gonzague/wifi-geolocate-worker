import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker/index.js';

const requested = '02:00:00:00:00:01';
const second = '02:00:00:00:00:02';
const nearby = '02:00:00:00:00:03';
const endpoint = 'https://worker.example/';
const appleEndpoint = 'https://gs-loc.apple.com/clls/wloc';

function varint(value) {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (remaining > 127n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  return [...bytes, Number(remaining)];
}

function field(number, bytes) {
  return [(number << 3) | 2, ...varint(bytes.length), ...bytes];
}

function device(bssid, latitudeE8, longitudeE8) {
  return field(2, [
    ...field(1, new TextEncoder().encode(bssid)),
    ...field(2, [8, ...varint(latitudeE8), 16, ...varint(longitudeE8)]),
  ]);
}

function appleResponse(...fields) {
  const envelope = new Uint8Array(10);
  return new Response(Uint8Array.from([...envelope, ...fields.flat()]));
}

function lookup(bssid = requested, options = '') {
  return new Request(`${endpoint}?bssid=${encodeURIComponent(bssid)}${options}`);
}

function post(body, query = '') {
  return new Request(`${endpoint}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
}

test('normalizes a GET lookup and returns a signed coordinate', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, appleEndpoint);
    assert.equal(options.method, 'POST');
    assert.deepEqual([...options.body.slice(-2)], [0x20, 1]);
    assert.match(new TextDecoder().decode(options.body), /02:00:00:00:00:01/);
    return appleResponse(device(requested, -3386500000, 15120900000));
  });

  const response = await worker.fetch(lookup('0200.0000.0001'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    query: { accessPoints: [{ bssid: requested, signal: null }], all: false },
    found: true,
    results: [{
      bssid: requested,
      latitude: -33.865,
      longitude: 151.209,
      mapUrl: 'https://www.google.com/maps/search/?api=1&query=-33.865%2C151.209',
    }],
    mapUrl: 'https://www.google.com/maps/search/?api=1&query=-33.865%2C151.209',
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test('skips invalid positions before deduplicating results', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => appleResponse(
    device(requested, -18000000000, -18000000000),
    device(requested, 4885000000, 235000000),
    device(nearby, 9100000000, 235000000),
    device(second, 4885000000, 18100000000),
  ));

  const response = await worker.fetch(lookup(requested, '&all=true'));
  const result = await response.json();
  assert.equal(result.found, true);
  assert.deepEqual(result.results.map(({ bssid }) => bssid), [requested]);
});

test('upgrades a miss and geocodes the first nearby result', async (t) => {
  const modes = [];
  const signals = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === appleEndpoint) {
      modes.push(options.body.at(-1));
      signals.push(options.signal);
      return modes.length === 1
        ? appleResponse([0x18, 0])
        : appleResponse(device(nearby, 4885000000, 235000000));
    }
    assert.equal(new URL(url).hostname, 'nominatim.openstreetmap.org');
    return Response.json({ display_name: 'Paris' });
  });

  const response = await worker.fetch(lookup(requested, '&reverseGeocode=yes'));
  const result = await response.json();
  assert.deepEqual(modes, [1, 0]);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0], signals[1]);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(result.autoUpgraded, true);
  assert.equal(result.query.all, true);
  assert.deepEqual(result.results[0].address, { displayName: 'Paris', address: {} });
  assert.equal(result.mapUrl, result.results[0].mapUrl);
});

test('links to an exact result ahead of nearby points and preserves small coordinates', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => appleResponse(
    device(nearby, 4885000000, 235000000),
    device(requested, -1, 2),
  ));

  const response = await worker.fetch(lookup(requested, '&all=true'));
  const result = await response.json();
  assert.equal(result.results[0].bssid, nearby);
  assert.equal(result.results[1].mapUrl, 'https://www.google.com/maps/search/?api=1&query=-0.00000001%2C0.00000002');
  assert.equal(result.mapUrl, result.results[1].mapUrl);
});

test('returns the original query and GeoIP after two misses', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => appleResponse([0x18, 0]));
  const request = lookup();
  request.cf = { latitude: '0', longitude: '0', city: 'Example' };

  const response = await worker.fetch(request);
  const mapUrl = 'https://www.google.com/maps/search/?api=1&query=0%2C0';
  assert.deepEqual(await response.json(), {
    query: { accessPoints: [{ bssid: requested, signal: null }], all: false },
    found: false,
    results: [],
    fallback: { latitude: 0, longitude: 0, mapUrl, precision: 'city', source: 'cloudflare-geoip', city: 'Example' },
    mapUrl,
  });
  assert.equal(fetch.mock.callCount(), 2);
});

test('omits GeoIP when coordinates are blank or out of bounds', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => appleResponse([0x18, 0]));
  for (const latitude of ['', null, '91']) {
    const request = lookup(requested, '&all=true');
    request.cf = { latitude, longitude: '0' };
    const response = await worker.fetch(request);
    const result = await response.json();
    assert.equal(result.found, false);
    assert.equal(result.fallback, undefined);
    assert.equal(result.mapUrl, undefined);
  }
});

test('keeps duplicate RSSI samples and geocodes only the centroid', async (t) => {
  const coordinates = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === appleEndpoint) {
      const bssid = new TextDecoder().decode(options.body).includes(requested) ? requested : second;
      const longitude = bssid === requested ? 235000000 : 236000000;
      return appleResponse(device(bssid, 4885000000, longitude));
    }
    const params = new URL(url).searchParams;
    coordinates.push([params.get('lat'), params.get('lon')]);
    return Response.json({ display_name: 'Paris' });
  });

  const response = await worker.fetch(post({
    accessPoints: [
      { bssid: requested, signal: -50 },
      { bssid: '02-00-00-00-00-01', signal: '-60' },
      { bssid: second, signal: -55 },
    ],
    all: false,
    reverseGeocode: true,
  }, '?all=true&reverseGeocode=false'));
  const result = await response.json();
  assert.equal(result.query.all, false);
  assert.equal(result.query.accessPoints.length, 3);
  assert.equal(result.results[0].signal, -55);
  assert.equal(result.results[0].signalCount, 2);
  assert.equal(result.triangulated.pointsUsed, 2);
  assert.equal(result.triangulated.address.displayName, 'Paris');
  assert.ok(result.results.every(({ address }) => address === undefined));
  assert.deepEqual(coordinates, [[String(result.triangulated.latitude), String(result.triangulated.longitude)]]);
  assert.equal(new URL(result.triangulated.mapUrl).searchParams.get('query'), coordinates[0].join(','));
  assert.notEqual(result.triangulated.mapUrl, result.results[0].mapUrl);
  assert.equal(result.mapUrl, result.triangulated.mapUrl);
  assert.equal(fetch.mock.callCount(), 3);
});

test('rejects malformed, non-object or invalid input before a subrequest', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => appleResponse([0x18, 0]));
  const malformed = new Request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });

  const cases = [
    [malformed, /valid JSON/],
    [post(null), /JSON object/],
    [post([]), /JSON object/],
    [lookup('zz020000000001'), /hexadecimal/],
    [post({ bssid: requested, signal: 'NaN' }), /finite number/],
  ];
  for (const [request, message] of cases) {
    const response = await worker.fetch(request);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('reports Apple network and body read failures as 502', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('network details');
  });
  let response = await worker.fetch(lookup());
  assert.equal(response.status, 502);
  assert.doesNotMatch((await response.json()).error, /network details/);

  fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('body read error')); },
  })));
  response = await worker.fetch(lookup());
  assert.equal(response.status, 502);
});

test('includes the upstream status when Apple rejects the lookup', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  const response = await worker.fetch(lookup());
  assert.equal(response.status, 502);
  assert.equal((await response.json()).status, 429);
  assert.equal(fetch.mock.callCount(), 1);
});

test('reports malformed Apple protobuf as 502', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  const malformedFields = [
    [0x12, 0x80],                                   // truncated length varint
    [0x12, 0x7f, ...device(requested, 0, 0).slice(2)], // oversized length
    field(2, [0x0a, 0x7f, 0x30]),                    // truncated BSSID inside a device
    [0x29, 0x00],                                   // truncated fixed64 field
    [0x18, ...Array(9).fill(0xff), 0x02],             // varint exceeds 64 bits
  ];
  for (const bytes of malformedFields) {
    fetch.mock.mockImplementation(async () => appleResponse(bytes));
    const response = await worker.fetch(lookup());
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /unexpected payload/);
  }
});

test('reports Apple lookup timeouts as 504', async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    signal.throwIfAborted();
  });

  const response = await worker.fetch(lookup());
  assert.equal(response.status, 504);
});

test('keeps successful coordinates when reverse geocoding fails', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => url === appleEndpoint
    ? appleResponse(device(requested, 0, 0), device(nearby, 0, 0))
    : new Response(null, { status: 429 }));

  const response = await worker.fetch(lookup(requested, '&all=true&reverseGeocode=true'));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.results.length, 2);
  assert.ok(result.results.every(({ address }) => address === undefined));
  assert.equal(fetch.mock.callCount(), 2);
});

test('keeps addresses already retrieved when the reverse geocoding budget expires', async (t) => {
  const controller = new AbortController();
  const lookupTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (duration) => duration === 3_000
    ? controller.signal
    : lookupTimeout(duration));

  let addressRequests = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url === appleEndpoint) {
      return appleResponse(device(requested, 0, 0), device(second, 0, 0), device(nearby, 0, 0));
    }
    assert.equal(signal, controller.signal);
    addressRequests += 1;
    if (addressRequests > 1) {
      controller.abort();
      signal.throwIfAborted();
    }
    return Response.json({ display_name: 'Example' });
  });

  const response = await worker.fetch(post({
    accessPoints: [requested, second, nearby].map((bssid) => ({ bssid })),
    reverseGeocode: true,
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.results.length, 3);
  assert.deepEqual(result.results.map(({ address }) => address?.displayName), ['Example', undefined, undefined]);
  assert.equal(addressRequests, 2);
});
