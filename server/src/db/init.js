import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeMongoClient, getDatabase, verifyReplicaSet } from './client.js';

export const SEAT_LOCK_TTL_SECONDS = 600;

const NUMERIC_BSON_TYPES = ['double', 'int', 'long', 'decimal'];

/**
 * Strict $jsonSchema definitions for the 6-collection Event Ticketing System architecture.
 */
export const COLLECTION_SCHEMAS = {
  users: {
    bsonType: 'object',
    required: [
      'fullName',
      'email',
      'passwordHash',
      'role',
      'isVerified',
      'createdAt',
      'updatedAt',
    ],
    properties: {
      _id: { bsonType: 'objectId' },
      fullName: {
        bsonType: 'string',
        minLength: 2,
        maxLength: 120,
        description: 'Full legal or display name of the attendee or organizer.',
      },
      email: {
        bsonType: 'string',
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        description: 'Unique normalized email address.',
      },
      phone: {
        bsonType: ['string', 'null'],
        description: 'Optional E.164 or local contact phone number.',
      },
      passwordHash: {
        bsonType: 'string',
        minLength: 20,
        description: 'Bcrypt/Argon2 password digest.',
      },
      role: {
        enum: ['attendee', 'organizer', 'admin'],
        description: 'Account authorization role.',
      },
      isVerified: {
        bsonType: 'bool',
        description: 'Whether email/identity verification has been completed.',
      },
      billingProfile: {
        bsonType: ['object', 'null'],
        properties: {
          addressLine1: { bsonType: ['string', 'null'] },
          city: { bsonType: ['string', 'null'] },
          country: { bsonType: ['string', 'null'] },
          postalCode: { bsonType: ['string', 'null'] },
          taxId: { bsonType: ['string', 'null'] },
        },
      },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  events: {
    bsonType: 'object',
    required: [
      'organizerId',
      'title',
      'status',
      'schedule',
      'venue',
      'ticketTiers',
      'createdAt',
      'updatedAt',
    ],
    properties: {
      _id: { bsonType: 'objectId' },
      organizerId: {
        bsonType: 'objectId',
        description: 'Reference to users._id with organizer role.',
      },
      title: {
        bsonType: 'string',
        minLength: 3,
        maxLength: 200,
      },
      slug: {
        bsonType: ['string', 'null'],
      },
      description: {
        bsonType: ['string', 'null'],
      },
      category: {
        bsonType: ['string', 'null'],
      },
      status: {
        enum: ['draft', 'published', 'cancelled', 'completed'],
      },
      schedule: {
        bsonType: 'object',
        required: ['doorsOpen', 'startTime', 'endTime', 'timezone'],
        properties: {
          doorsOpen: { bsonType: 'date' },
          startTime: { bsonType: 'date' },
          endTime: { bsonType: 'date' },
          timezone: {
            bsonType: 'string',
            minLength: 1,
            description: 'IANA timezone identifier (e.g., Africa/Cairo).',
          },
        },
      },
      venue: {
        bsonType: 'object',
        required: ['name', 'address', 'city', 'country', 'coordinates'],
        properties: {
          name: { bsonType: 'string', minLength: 1 },
          address: { bsonType: 'string', minLength: 1 },
          city: { bsonType: 'string', minLength: 1 },
          country: { bsonType: 'string', minLength: 1 },
          capacity: {
            bsonType: ['int', 'long', 'double', 'null'],
            minimum: 1,
            multipleOf: 1,
          },
          coordinates: {
            bsonType: 'object',
            required: ['type', 'coordinates'],
            properties: {
              type: { enum: ['Point'] },
              coordinates: {
                bsonType: 'array',
                minItems: 2,
                maxItems: 2,
                items: { bsonType: NUMERIC_BSON_TYPES },
                description: 'GeoJSON [longitude, latitude] pair.',
              },
            },
          },
        },
      },
      ticketTiers: {
        bsonType: 'array',
        minItems: 1,
        items: {
          bsonType: 'object',
          required: [
            'tierId',
            'name',
            'price',
            'totalQuantity',
            'remainingQuantity',
            'isSeated',
          ],
          properties: {
            tierId: { bsonType: 'string', minLength: 1 },
            name: { bsonType: 'string', minLength: 1 },
            price: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
            currency: { bsonType: 'string', minLength: 3, maxLength: 3 },
            totalQuantity: {
              bsonType: ['int', 'long', 'double'],
              minimum: 0,
              multipleOf: 1,
            },
            remainingQuantity: {
              bsonType: ['int', 'long', 'double'],
              minimum: 0,
              multipleOf: 1,
            },
            isSeated: { bsonType: 'bool' },
          },
        },
      },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  seats: {
    bsonType: 'object',
    required: ['eventId', 'tierId', 'section', 'row', 'seatNumber', 'status'],
    properties: {
      _id: { bsonType: 'objectId' },
      eventId: { bsonType: 'objectId' },
      tierId: { bsonType: 'string', minLength: 1 },
      section: { bsonType: 'string', minLength: 1 },
      row: { bsonType: 'string', minLength: 1 },
      seatNumber: { bsonType: 'string', minLength: 1 },
      status: { enum: ['available', 'sold'] },
      orderId: { bsonType: ['objectId', 'null'] },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  seat_locks: {
    bsonType: 'object',
    required: ['eventId', 'seatId', 'userId', 'cartId', 'createdAt'],
    properties: {
      _id: { bsonType: 'objectId' },
      eventId: { bsonType: 'objectId' },
      seatId: { bsonType: 'objectId' },
      userId: { bsonType: 'objectId' },
      cartId: { bsonType: 'string', minLength: 1 },
      createdAt: {
        bsonType: 'date',
        description: 'Lock acquisition timestamp; expires 600s after creation.',
      },
    },
  },

  orders: {
    bsonType: 'object',
    required: [
      'orderNumber',
      'userId',
      'eventId',
      'idempotencyKey',
      'lineItems',
      'pricing',
      'payment',
      'createdAt',
    ],
    properties: {
      _id: { bsonType: 'objectId' },
      orderNumber: { bsonType: 'string', minLength: 1 },
      userId: { bsonType: 'objectId' },
      eventId: { bsonType: 'objectId' },
      cartId: { bsonType: ['string', 'null'] },
      idempotencyKey: {
        bsonType: 'string',
        minLength: 1,
        description: 'Client-supplied unique key preventing duplicate payment execution.',
      },
      lineItems: {
        bsonType: 'array',
        minItems: 1,
        items: {
          bsonType: 'object',
          required: ['seatId', 'tierId', 'section', 'row', 'seatNumber', 'unitPrice'],
          properties: {
            seatId: { bsonType: 'objectId' },
            tierId: { bsonType: 'string', minLength: 1 },
            tierName: { bsonType: ['string', 'null'] },
            section: { bsonType: 'string', minLength: 1 },
            row: { bsonType: 'string', minLength: 1 },
            seatNumber: { bsonType: 'string', minLength: 1 },
            unitPrice: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
          },
        },
      },
      pricing: {
        bsonType: 'object',
        required: ['subtotal', 'fees', 'tax', 'total', 'currency'],
        properties: {
          subtotal: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
          fees: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
          tax: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
          total: { bsonType: NUMERIC_BSON_TYPES, minimum: 0 },
          currency: { bsonType: 'string', minLength: 3, maxLength: 3 },
        },
      },
      payment: {
        bsonType: 'object',
        required: ['provider', 'status'],
        properties: {
          provider: { bsonType: 'string', minLength: 1 },
          transactionReference: { bsonType: ['string', 'null'] },
          method: { bsonType: ['string', 'null'] },
          status: { enum: ['pending', 'succeeded', 'failed', 'refunded'] },
          paidAt: { bsonType: ['date', 'null'] },
        },
      },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  tickets: {
    bsonType: 'object',
    required: [
      'ticketCode',
      'qrCodeHash',
      'orderId',
      'eventId',
      'userId',
      'tierId',
      'attendee',
      'seatAssignment',
      'status',
      'checkIn',
      'issuedAt',
    ],
    properties: {
      _id: { bsonType: 'objectId' },
      ticketCode: { bsonType: 'string', minLength: 1 },
      qrCodeHash: {
        bsonType: 'string',
        minLength: 32,
        description: 'Unique SHA-256 hex digest encoded in the attendee QR payload.',
      },
      orderId: { bsonType: 'objectId' },
      eventId: { bsonType: 'objectId' },
      userId: { bsonType: 'objectId' },
      tierId: { bsonType: 'string', minLength: 1 },
      attendee: {
        bsonType: 'object',
        required: ['fullName', 'email'],
        properties: {
          fullName: { bsonType: 'string', minLength: 1 },
          email: { bsonType: 'string', minLength: 3 },
          phone: { bsonType: ['string', 'null'] },
        },
      },
      seatAssignment: {
        bsonType: 'object',
        required: ['seatId', 'section', 'row', 'seatNumber'],
        properties: {
          seatId: { bsonType: 'objectId' },
          section: { bsonType: 'string', minLength: 1 },
          row: { bsonType: 'string', minLength: 1 },
          seatNumber: { bsonType: 'string', minLength: 1 },
        },
      },
      status: {
        enum: ['valid', 'checked_in', 'cancelled', 'refunded'],
      },
      checkIn: {
        bsonType: 'object',
        required: ['isCheckedIn'],
        properties: {
          isCheckedIn: { bsonType: 'bool' },
          checkedInAt: { bsonType: ['date', 'null'] },
          scannedBy: { bsonType: ['objectId', 'null'] },
          gate: { bsonType: ['string', 'null'] },
        },
      },
      issuedAt: { bsonType: 'date' },
    },
  },
};

/**
 * Required index specifications for each collection.
 */
export const REQUIRED_INDEXES = {
  users: [{ key: { email: 1 }, options: { unique: true, name: 'idx_users_email_unique' } }],

  events: [
    {
      key: { 'venue.coordinates': '2dsphere' },
      options: { name: 'idx_events_venue_coordinates_2dsphere' },
    },
    {
      key: { 'schedule.startTime': 1, status: 1 },
      options: { name: 'idx_events_schedule_startTime_status' },
    },
  ],

  seats: [
    { key: { eventId: 1, _id: 1 }, options: { name: 'idx_seats_eventId_id' } },
    {
      key: { eventId: 1, section: 1, row: 1, seatNumber: 1 },
      options: { unique: true, name: 'idx_seats_event_physical_coord_unique' },
    },
  ],

  seat_locks: [
    {
      key: { eventId: 1, seatId: 1 },
      options: { unique: true, name: 'idx_seat_locks_eventId_seatId_unique' },
    },
    {
      key: { createdAt: 1 },
      options: {
        expireAfterSeconds: SEAT_LOCK_TTL_SECONDS,
        name: 'idx_seat_locks_createdAt_ttl_600s',
      },
    },
  ],

  orders: [
    {
      key: { userId: 1, createdAt: -1 },
      options: { name: 'idx_orders_userId_createdAt_desc' },
    },
    {
      key: { idempotencyKey: 1 },
      options: { unique: true, name: 'idx_orders_idempotencyKey_unique' },
    },
  ],

  tickets: [
    {
      key: { qrCodeHash: 1 },
      options: { unique: true, name: 'idx_tickets_qrCodeHash_unique' },
    },
    {
      key: { eventId: 1, userId: 1 },
      options: { name: 'idx_tickets_eventId_userId' },
    },
  ],
};

/**
 * Compares two index key objects for exact field & key-order equality.
 *
 * @param {Record<string, unknown>} a
 * @param {Record<string, unknown>} b
 * @returns {boolean}
 */
function isSameKeyPattern(a, b) {
  const aEntries = Object.entries(a);
  const bEntries = Object.entries(b);
  if (aEntries.length !== bEntries.length) return false;
  return aEntries.every(([k, v], idx) => bEntries[idx]?.[0] === k && bEntries[idx]?.[1] === v);
}

/**
 * Idempotently creates or updates a collection with its $jsonSchema validator.
 *
 * @param {import('mongodb').Db} db
 * @param {string} collectionName
 * @param {Record<string, unknown>} jsonSchema
 * @param {Set<string>} existingNames
 * @returns {Promise<'created' | 'updated'>}
 */
async function ensureValidatedCollection(db, collectionName, jsonSchema, existingNames) {
  const validationConfig = {
    validator: { $jsonSchema: jsonSchema },
    validationLevel: 'strict',
    validationAction: 'error',
  };

  if (!existingNames.has(collectionName)) {
    try {
      await db.createCollection(collectionName, validationConfig);
      existingNames.add(collectionName);
      return 'created';
    } catch (error) {
      // Handle race if collection was created concurrently (NamespaceExists = 48)
      if (error?.code !== 48) throw error;
    }
  }

  await db.command({
    collMod: collectionName,
    ...validationConfig,
  });
  return 'updated';
}

/**
 * Idempotently ensures an index exists with exact options (reconciling stale names or TTL changes).
 *
 * @param {import('mongodb').Db} db
 * @param {string} collectionName
 * @param {Record<string, 1 | -1 | '2dsphere'>} key
 * @param {import('mongodb').CreateIndexesOptions} options
 * @returns {Promise<string>}
 */
async function ensureCollectionIndex(db, collectionName, key, options) {
  const collection = db.collection(collectionName);
  try {
    return await collection.createIndex(key, options);
  } catch (error) {
    // Code 85 = IndexOptionsConflict (e.g. different name or expireAfterSeconds on same key pattern)
    // Code 86 = IndexKeySpecsConflict (same index name with different keys)
    if (error?.code === 85 || error?.code === 86) {
      const existingIndexes = await collection.indexes();
      const conflicting = existingIndexes.find(
        (idx) =>
          idx.name !== '_id_' &&
          (idx.name === options.name || isSameKeyPattern(idx.key, key)),
      );

      if (conflicting && conflicting.name) {
        await collection.dropIndex(conflicting.name);
        return await collection.createIndex(key, options);
      }
    }
    throw error;
  }
}

/**
 * Idempotently initializes all 6 Event Ticketing collections, $jsonSchema rules, and indexes.
 *
 * @param {import('mongodb').Db} db
 * @returns {Promise<{
 *   topology: { supportsTransactions: boolean, topology: string, setName: string | null },
 *   collections: Record<string, { status: 'created' | 'updated', indexes: string[] }>
 * }>}
 */
export async function initDatabase(db) {
  const topology = await verifyReplicaSet(db);

  const existingCollections = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existingCollections.map((c) => c.name));

  /** @type {Record<string, { status: 'created' | 'updated', indexes: string[] }>} */
  const summary = {};

  for (const [collectionName, jsonSchema] of Object.entries(COLLECTION_SCHEMAS)) {
    const status = await ensureValidatedCollection(db, collectionName, jsonSchema, existingNames);
    const indexSpecs = REQUIRED_INDEXES[collectionName] || [];
    const ensuredIndexes = [];

    for (const spec of indexSpecs) {
      const indexName = await ensureCollectionIndex(db, collectionName, spec.key, spec.options);
      ensuredIndexes.push(indexName);
    }

    summary[collectionName] = { status, indexes: ensuredIndexes };
  }

  return { topology, collections: summary };
}

async function runCli() {
  console.log('Initializing Event Ticketing MongoDB schema and indexes...');
  const { db } = await getDatabase();
  const result = await initDatabase(db);

  console.log(`Database: ${db.databaseName} | Topology: ${result.topology.topology}`);
  for (const [name, details] of Object.entries(result.collections)) {
    console.log(
      `  - ${name}: collection ${details.status} | indexes: [${details.indexes.join(', ')}]`,
    );
  }
  console.log('Database initialization completed successfully.');
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCli()
    .catch((error) => {
      console.error('Database initialization failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeMongoClient();
    });
}
