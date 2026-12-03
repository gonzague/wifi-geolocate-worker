const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const USER_AGENT = 'locationd/1753.17 CFNetwork/889.9 Darwin/17.2.0';
const RESPONSE_HEADER_BYTES = 10;

export class AppleServiceError extends Error {
  constructor(message, statusCode, details = null) {
    super(message);
    this.name = 'AppleServiceError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

export async function requestAppleDevices(bssid, includeAll, signal) {
  const payload = buildEnvelope(encodeAppleWLocRequest(bssid, includeAll));

  let body;
  try {
    const response = await fetch('https://gs-loc.apple.com/clls/wloc', {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT },
      body: payload,
      signal,
    });

    if (!response.ok) {
      throw new AppleServiceError('Apple location service returned a non-success status.', 502, {
        status: response.status,
      });
    }

    body = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof AppleServiceError) {
      throw error;
    }
    if (signal.aborted) {
      throw new AppleServiceError('Apple location lookup timed out.', 504);
    }
    throw new AppleServiceError('Could not read the response from the Apple location service.', 502);
  }

  if (body.length <= RESPONSE_HEADER_BYTES) {
    throw new AppleServiceError('Apple location service returned an unexpected payload.', 502);
  }

  try {
    return parseAppleWLoc(body.subarray(RESPONSE_HEADER_BYTES));
  } catch {
    throw new AppleServiceError('Apple location service returned an unexpected payload.', 502);
  }
}

function encodeAppleWLocRequest(bssid, includeAll) {
  const bssidBytes = TEXT_ENCODER.encode(bssid);
  const wifiDevice = [0x0a, ...encodeVarint(bssidBytes.length), ...bssidBytes];
  return Uint8Array.from([
    0x12, ...encodeVarint(wifiDevice.length), ...wifiDevice,
    0x18, 0,
    0x20, includeAll ? 0 : 1,
  ]);
}

function buildEnvelope(message) {
  const segments = [
    Uint8Array.from([0x00, 0x01, 0x00, 0x05]),
    TEXT_ENCODER.encode('en_US'),
    Uint8Array.from([0x00, 0x13]),
    TEXT_ENCODER.encode('com.apple.locationd'),
    Uint8Array.from([0x00, 0x0a]),
    TEXT_ENCODER.encode('8.1.12B411'),
    Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]),
    Uint8Array.from([message.length]),
    message,
  ];

  const totalLength = segments.reduce((sum, arr) => sum + arr.length, 0);
  const envelope = new Uint8Array(totalLength);
  let offset = 0;
  for (const segment of segments) {
    envelope.set(segment, offset);
    offset += segment.length;
  }
  return envelope;
}

function parseAppleWLoc(buffer) {
  const devices = [];
  let offset = 0;
  while (offset < buffer.length) {
    const [fieldNumber, wireType, valueOffset] = readTag(buffer, offset);

    if (fieldNumber === 2 && wireType === 2) {
      const [start, end] = readDelimitedRange(buffer, valueOffset);
      devices.push(parseWifiDevice(buffer.subarray(start, end)));
      offset = end;
    } else {
      offset = skipField(buffer, valueOffset, wireType);
    }
  }
  return devices;
}

function parseWifiDevice(buffer) {
  let offset = 0;
  let bssid = null;
  let location = null;

  while (offset < buffer.length) {
    const [fieldNumber, wireType, valueOffset] = readTag(buffer, offset);

    if (fieldNumber === 1 && wireType === 2) {
      const [start, end] = readDelimitedRange(buffer, valueOffset);
      bssid = TEXT_DECODER.decode(buffer.subarray(start, end));
      offset = end;
    } else if (fieldNumber === 2 && wireType === 2) {
      const [start, end] = readDelimitedRange(buffer, valueOffset);
      location = parseLocation(buffer.subarray(start, end));
      offset = end;
    } else {
      offset = skipField(buffer, valueOffset, wireType);
    }
  }

  return { bssid, location };
}

function parseLocation(buffer) {
  let offset = 0;
  let latitude = null;
  let longitude = null;

  while (offset < buffer.length) {
    const [fieldNumber, wireType, valueOffset] = readTag(buffer, offset);

    if (wireType === 0) {
      const [value, nextOffset] = readVarint(buffer, valueOffset);
      offset = nextOffset;
      if (fieldNumber === 1) {
        latitude = BigInt.asIntN(64, value);
      } else if (fieldNumber === 2) {
        longitude = BigInt.asIntN(64, value);
      }
    } else {
      offset = skipField(buffer, valueOffset, wireType);
    }
  }

  if (latitude === null || longitude === null) {
    return null;
  }

  return { latitudeE8: Number(latitude), longitudeE8: Number(longitude) };
}

function readTag(buffer, offset) {
  const [tag, nextOffset] = readVarint(buffer, offset);
  if (tag < 8n || tag > 0xffffffffn) {
    throw new Error('Invalid protobuf field tag.');
  }
  return [Number(tag >> 3n), Number(tag & 7n), nextOffset];
}

function readDelimitedRange(buffer, offset) {
  const [length, start] = readVarint(buffer, offset);
  return [start, checkedEnd(buffer, start, Number(length))];
}

function checkedEnd(buffer, offset, length) {
  if (length > buffer.length - offset) {
    throw new Error('Truncated protobuf field.');
  }
  return offset + length;
}

function skipField(buffer, offset, wireType) {
  switch (wireType) {
    case 0: {
      const [, nextOffset] = readVarint(buffer, offset);
      return nextOffset;
    }
    case 1:
      return checkedEnd(buffer, offset, 8);
    case 2: {
      const [, end] = readDelimitedRange(buffer, offset);
      return end;
    }
    case 5:
      return checkedEnd(buffer, offset, 4);
    default:
      throw new Error(`Unsupported wire type: ${wireType}`);
  }
}

function readVarint(buffer, offset) {
  let result = 0n;
  for (let index = 0; index < 10 && offset + index < buffer.length; index += 1) {
    const byte = buffer[offset + index];
    if (index === 9 && byte > 1) {
      throw new Error('Protobuf varint exceeds 64 bits.');
    }
    result |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) {
      return [result, offset + index + 1];
    }
  }
  throw new Error('Encountered truncated varint.');
}

function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return bytes;
}
