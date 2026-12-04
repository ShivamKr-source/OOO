import { writeFile } from 'node:fs/promises';

const string = { type: 'string' };
const integer = { type: 'integer', minimum: 0 };
const dateTime = { ...string, format: 'date-time' };
const boolean = { type: 'boolean' };
const uuid = { ...string, format: 'uuid' };
const number = { type: 'number' };
const source = { type: 'string', enum: ['native', 'fixture'] };
const coordinate = {
  type: 'array', minItems: 2, maxItems: 2,
  prefixItems: [{ ...number, minimum: -180, maximum: 180 }, { ...number, minimum: -90, maximum: 90 }],
  description: 'Longitude, latitude in WGS84.',
};
const list = (items: object, maxItems?: number) => ({ type: 'array', items, maxItems });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required });

const binding = { deviceId: string, consentEpoch: integer };
const traceFix = {
  elapsedMs: integer, lat: number, lng: number, horizontalAccuracyM: number,
};
const cellSync = { cells: list(ref('Cell'), 100), asOfRevision: integer, cursor: string };
const schemas = {
  JsonRecord: { type: 'object', additionalProperties: true },
  ReportBody: object({ kind: { enum: ['place', 'player', 'message', 'craft'] }, targetId: string, reason: string }),
  ClaimBody: object({ subplotIds: list(string) }, []),
  ConfirmAccountDeletion: object({ confirm: { const: 'DELETE' } }),
  AccountRemoved: object({ deleted: { const: true } }),
  EquippedTitle: object({ titleId: { type: ['string', 'null'] } }),
  CraftFinalize: object({
    recipeId: string, title: string, draft: { type: 'object' }, craftId: uuid, baseVersionId: uuid,
  }, ['recipeId', 'title', 'draft']),
  Progress: object({
    xp: integer, equippedTitle: { type: ['string','null'] }, discoveredCells: integer,
    titles: list(ref('JsonRecord')), nextTitle: { type: ['object','null'] }, recent: list(ref('JsonRecord')),
  }),
  Inventory: object({ resources: list(object({ id: { enum: ['wood','water','rock'] }, quantity: integer, carryMs: integer, creditedMs: integer })) }),
  Error: object({ code: string, message: string, expectedSeq: integer }, ['code', 'message']),
  Player: object({ playerId: uuid, displayName: string, consentEpoch: integer }),
  Pilots: object({ pilots: list(ref('Pilot')) }),
  Pilot: object({
    id: string, name: string, bbox: { ...list(number, 4), minItems: 4, description: 'West, south, east, north.' },
    resolution: { const: 10 }, styleVersion: string,
    source: { enum: ['osm', 'fixture', 'curated'] },
  }),
  LiveRegionInput: object({
    latitudeBand: { type: 'integer', minimum: -1700, maximum: 1699 },
    longitudeBand: { type: 'integer', minimum: -3600, maximum: 3599 },
  }),
  LiveRegion: object({
    pilot: ref('Pilot'),
    map: object({ status: { enum: ['ready', 'unavailable'] }, observedAt: { type: ['string', 'null'] },
      attribution: string, attributionUrl: { type: 'string', format: 'uri' },
      fetchedAt: { type: ['string', 'null'] }, attributions: list(object({ label: string, url: { type: 'string', format: 'uri' } })),
    }, ['status', 'observedAt', 'attribution', 'attributionUrl']),
  }),
  Fixtures: object({
    walk: list(ref('TraceFix')), gathering: list(ref('TraceFix')), jitter: list(ref('TraceFix')), invalidAccuracy: list(ref('TraceFix')),
    gap: list(ref('TraceFix')), jump: list(ref('TraceFix')), firstRevealSeq: integer, expectedCells: list(string),
  }),
  TraceFix: object(traceFix),
  StartWalk: object({ ...binding, pilotId: string, source: { ...source, default: 'native' } },
    [...Object.keys(binding), 'pilotId']),
  WalkLease: object({
    sessionId: uuid, pilotId: string, ...binding, startedAt: dateTime, captureUntil: dateTime,
    uploadUntil: dateTime, rulesVersion: integer,
  }),
  Sample: object({
    seq: { ...integer, minimum: 1 }, capturedAt: dateTime, ...traceFix, source,
    segment: { ...integer, default: 0 }, mocked: { ...boolean, default: false },
  }, ['seq', 'capturedAt', ...Object.keys(traceFix), 'source']),
  SampleBatch: object({
    schemaVersion: { const: 1 }, ...binding, samples: { ...list(ref('Sample'), 100), minItems: 1 },
  }),
  SampleResult: object({
    seq: integer, status: { type: 'string', enum: ['already_processed', 'rejected', 'valid', 'confirmed'] },
    reason: string,
  }, ['seq', 'status']),
  SampleReceipt: object({
    watermark: integer, discoveryRevision: integer, discoveries: list(ref('Cell'), 100),
    results: list(ref('SampleResult'), 100),
  }),
  EndWalk: object({ ...binding, lastSeq: integer }),
  EndReceipt: object({ endedAt: dateTime, lastSeq: integer, watermark: integer }),
  PrivacyReceipt: object({ consentEpoch: integer }),
  Cell: object({
    pilotId: string, cellId: { ...string, pattern: '^[0-9a-f]{15}$' },
    boundary: { ...list(coordinate), description: 'Closed polygon ring in GeoJSON coordinate order.' },
    discoveredAt: dateTime, revision: integer,
  }),
  Snapshot: object({ ...cellSync, nextPageToken: { type: ['string', 'null'] } }),
  Delta: object({ ...cellSync, hasMore: boolean }),
  FeatureCollection: object({
    type: { const: 'FeatureCollection' }, features: list(ref('MapFeature'), 500),
    styleVersion: string, discoveryRevision: integer,
  }),
  MapFeature: object({
    type: { const: 'Feature' }, id: string,
    properties: object({ cellId: string, kind: string, name: string, height: number }, ['cellId', 'kind']),
    geometry: object({ type: { const: 'MultiPolygon' }, coordinates: list(list(list(coordinate))) }),
  }),
};

function parameter(name: string, location: 'query' | 'header' | 'path', required: boolean,
                   description: string, schema: object = string) {
  return { name, in: location, required, description, schema };
}
const idempotency = parameter('Idempotency-Key', 'header', true,
  'Retry with the same key and payload. A reused key with a different payload returns 409.');
const id = parameter('id', 'path', true, 'Session from Start walk.', uuid);
const pilot = parameter('pilot', 'query', true, 'Pilot district ID.');
const viewport = parameter('bbox', 'query', false,
  'Comma-separated west,south,east,north in WGS84, up to 0.25° per axis. Defaults to the pilot bounds.');
const json = (schema: object) => ({ 'application/json': { schema } });

function operation(
  summary: string, response: string,
  { status = 200, body, parameters = [], errors = {}, description }:
  { status?: number; body?: string; parameters?: object[]; errors?: Record<number, string>; description?: string } = {},
) {
  return {
    summary, description, parameters,
    requestBody: body ? { required: true, content: json(ref(body)) } : undefined,
    responses: {
      [status]: { description: summary, content: json(ref(response)) },
      401: { description: 'OIDC token could not be verified.', content: json(ref('Error')) },
      ...Object.fromEntries(Object.entries(errors).map(([code, message]) => [
        code, { description: message, content: json(ref('Error')) },
      ])),
    },
  };
}

const extendedOperations: [string, string, string, string?, string?, boolean?][] = [
  ['/progress', 'get', 'Read private XP, titles and discovery activity', undefined, 'Progress'],
  ['/profile/equipped-title', 'put', 'Equip or clear an earned title', 'EquippedTitle', 'Progress'],
  ['/inventory', 'get', 'Read private balance and material carry', undefined, 'Inventory'],
  ['/craft-recipes', 'get', 'Read available versioned recipes'],
  ['/crafts', 'get', 'List private craft versions'],
  ['/crafts/shared', 'get', 'List crafts explicitly shared with this explorer'],
  ['/crafts/{id}', 'get', 'Read an authorized craft'],
  ['/craft-jobs/{id}', 'get', 'Read a private craft finalization job'],
  ['/crafts:finalize', 'post', 'Replay a draft, debit materials and save an immutable version', 'CraftFinalize', undefined, true],
  ['/crafts/{id}/sharing', 'put', 'Set craft visibility', 'JsonRecord'],
  ['/parcels', 'get', 'List eligible parcels and authorized ownership detail'],
  ['/parcels/{id}/claim', 'post', 'Claim eligible and available subplots', 'ClaimBody', undefined, true],
  ['/social/profile', 'get', 'Read own public alias and listing preferences'],
  ['/social/players', 'get', 'List visible and unblocked explorer aliases'],
  ['/social/visibility', 'put', 'Update public alias and listing preferences', 'JsonRecord', undefined, true],
  ['/social/demo', 'post', 'Prepare fixture-only territory and craft prerequisites', undefined, undefined, true],
  ['/inbox', 'get', 'Read private conversations, invitations and contests'],
  ['/chat/requests', 'post', 'Request an opt-in conversation', 'JsonRecord', undefined, true],
  ['/chat/requests/{id}/respond', 'post', 'Accept or decline a conversation request', 'JsonRecord', undefined, true],
  ['/chat/threads/{id}/messages', 'get', 'Read a page of messages in an authorized conversation'],
  ['/chat/threads/{id}/messages', 'post', 'Send a bounded message in an authorized conversation', 'JsonRecord', undefined, true],
  ['/chat/threads/{id}/mute', 'post', 'Mute or unmute a conversation', 'JsonRecord', undefined, true],
  ['/social/blocks', 'post', 'Block or unblock contact with an explorer', 'JsonRecord', undefined, true],
  ['/social/reports', 'get', 'Read authorized reports and appeal availability'],
  ['/social/reports', 'post', 'Submit a scoped safety report', 'ReportBody', undefined, true],
  ['/social/reports/{id}/appeal', 'post', 'Appeal an eligible decision', 'JsonRecord', undefined, true],
  ['/social/moderation', 'get', 'Read the operator-only moderation queue'],
  ['/social/moderation/{id}', 'post', 'Record a moderation decision', 'JsonRecord', undefined, true],
  ['/challenges', 'post', 'Propose a craft contest for an eligible subplot', 'JsonRecord', undefined, true],
  ['/challenges/{id}/respond', 'post', 'Accept or decline a contest proposal', 'JsonRecord', undefined, true],
  ['/challenges/{id}/submit', 'post', 'Submit an owned or loaned immutable craft version', 'JsonRecord', undefined, true],
  ['/challenges/{id}/settle', 'post', 'Settle a locked contest exactly once', undefined, undefined, true],
  ['/challenges/{id}/cancel', 'post', 'Cancel an unlocked contest', undefined, undefined, true],
  ['/alliances', 'get', 'Read current alliances and granted craft pool'],
  ['/alliances', 'post', 'Start a named alliance', 'JsonRecord', undefined, true],
  ['/alliances/{id}/invite', 'post', 'Invite a visible explorer', 'JsonRecord', undefined, true],
  ['/alliances/invitations/{id}/respond', 'post', 'Accept or decline an alliance invitation', 'JsonRecord', undefined, true],
  ['/alliances/{id}/pool', 'post', 'Offer an immutable craft version as a loan', 'JsonRecord', undefined, true],
  ['/alliances/{id}/pool/{grantId}/revoke', 'post', 'Revoke a previously offered loan', undefined, undefined, true],
  ['/alliances/{id}/members/{playerId}/remove', 'post', 'Remove a member from an owned alliance', undefined, undefined, true],
  ['/alliances/{id}/leave', 'post', 'Leave an alliance and revoke outstanding grants', undefined, undefined, true],
  ['/account/export', 'get', 'Export private account data without raw location fixes'],
  ['/account:delete', 'post', 'Delete private player data and revoke the identity', 'ConfirmAccountDeletion', 'AccountRemoved'],
];
const extendedPaths: Record<string, Record<string, object>> = {};
for (const [path, method, summary, body, schema = 'JsonRecord', keyed] of extendedOperations) {
  const parameters: object[] = [...path.matchAll(/\{(\w+)\}/g)]
    .map((match) => parameter(match[1], 'path', true, 'Resource identifier.'));
  if (keyed) parameters.push(idempotency);
  if (path.endsWith('/messages') && method === 'get') parameters.push(parameter('before', 'query', false, 'Previous page cursor.'));
  extendedPaths[path] ??= {};
  extendedPaths[path][method] = operation(summary, schema, { body, parameters, errors: {
    400: 'Invalid request data.', 403: 'Operation not permitted.', 404: 'Resource unavailable.',
    409: 'Conflict or changed resource state.',
  } });
}
const contract = {
  openapi: '3.1.0',
  info: { title: 'Field Atlas exploration API', version: '1.0.0' },
  servers: [{ url: '/v1' }],
  security: [{ bearerAuth: [] }],
  paths: {
    ...extendedPaths,
    '/health': {
      get: {
        summary: 'Check whether the API is listening', security: [],
        responses: { 200: { description: 'API is listening.', content: json(object({ status: { const: 'ok' } })) } },
      },
    },
    '/me': { get: operation('Read the signed-in player', 'Player') },
    '/pilots': { get: operation('List currently enabled pilot districts', 'Pilots') },
    '/fixtures/walks': {
      get: operation('Read deterministic fixture traces', 'Fixtures', {
        errors: { 404: 'The fixture flag or fixture identity is absent.' },
      }),
    },
    '/walks': {
      post: operation('Start a device-bound walk lease', 'WalkLease', {
        status: 201, body: 'StartWalk', parameters: [idempotency],
        errors: {
          400: 'Invalid lease request.', 403: 'Fixture capture disabled.', 404: 'Unknown district.',
          409: 'Active walk, changed consent epoch, or conflicting idempotency key.',
        },
      }),
    },
    '/walks/{id}/samples:batch': {
      post: operation('Consume an ordered batch and return confirmed discoveries', 'SampleReceipt', {
        body: 'SampleBatch', parameters: [id],
        description: 'Send contiguous sequence numbers. Already accepted sequences are safe to replay. Rejected fixes consume their sequence. Request bodies are limited to 64 KiB.',
        errors: {
          400: 'Invalid batch envelope.', 404: 'Walk not found for this account and device.',
          409: 'Sequence gap, closed walk, revoked consent, or expired upload lease.',
          413: 'Request exceeds 64 KiB.',
        },
      }),
    },
    '/walks/{id}/end': {
      post: operation('Close capture and retain the queued suffix for upload', 'EndReceipt', {
        body: 'EndWalk', parameters: [id, idempotency],
        errors: {
          400: 'Invalid close request.', 404: 'Walk not found for this account and device.',
          409: 'Changed consent, conflicting idempotency key, or invalid final sequence.',
        },
      }),
    },
    '/privacy/location:withdraw': {
      post: operation('Revoke existing leases and advance the consent epoch', 'PrivacyReceipt', {
        parameters: [idempotency], errors: { 400: 'Missing or invalid idempotency key.' },
      }),
    },
    '/exploration/cells': {
      get: operation('Read a bounded snapshot of the signed-in player’s confirmed cells', 'Snapshot', {
        parameters: [pilot, viewport, parameter('pageToken', 'query', false, 'Continuation from the preceding page.')],
        errors: { 400: 'Invalid viewport.', 404: 'Unknown district.', 410: 'Continuation expired. Reload the snapshot.' },
      }),
    },
    '/exploration/changes': {
      get: operation('Read the next page of the signed-in player’s discoveries', 'Delta', {
        parameters: [parameter('cursor', 'query', true, 'Cursor from a snapshot or the previous delta.')],
        errors: { 410: 'Cursor is invalid, belongs to another account, or has expired. Reload the snapshot.' },
      }),
    },
    '/map/real-region': {
      post: operation('Load OpenStreetMap details for an approximate area', 'LiveRegion', {
        body: 'LiveRegionInput',
        description: 'Send signed integer indexes for a 0.05 degree latitude/longitude band. This endpoint loads map geography and does not accept precise position fixes.',
        errors: { 400: 'Invalid area-band indexes.', 404: 'Real-world mode disabled.' },
      }),
    },
    '/map/features': {
      get: operation('Read display features clipped to revealed cells', 'FeatureCollection', {
        parameters: [pilot, viewport, parameter('zoom', 'query', false, 'Map zoom.', {
          type: 'number', minimum: 0, maximum: 22,
        })],
        errors: { 400: 'Invalid viewport.', 404: 'Unknown district.' },
      }),
    },
  },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }, schemas },
};

const output = new URL('../../../../packages/contracts/openapi.json', import.meta.url);
await writeFile(output, `${JSON.stringify(contract, null, 2)}\n`);
