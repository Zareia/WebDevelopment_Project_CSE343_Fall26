import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load server/.env reliably whether executed from repo root or server/ workspace
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

const DEFAULT_DB_NAME = 'event-ticketing';

/** @type {MongoClient | null} */
let sharedClient = null;
/** @type {Promise<MongoClient> | null} */
let connectingPromise = null;

/**
 * Resolves the MongoDB connection URI from environment variables.
 * Prioritizes MONGODB_URI and falls back to MONGO_URI for workspace compatibility.
 *
 * @param {string} [overrideUri]
 * @returns {string}
 */
export function resolveMongoUri(overrideUri) {
  const uri = overrideUri || process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    throw new Error(
      'Missing required environment variable MONGODB_URI (or MONGO_URI). ' +
        'Configure a MongoDB Replica Set connection string in server/.env ' +
        '(e.g., MONGODB_URI=mongodb://127.0.0.1:27017/event-ticketing?replicaSet=rs0).',
    );
  }
  return uri;
}

/**
 * Extracts the target database name from MONGODB_DB_NAME, the URI path, or the default.
 *
 * @param {string} [uri]
 * @param {string} [overrideDbName]
 * @returns {string}
 */
export function resolveDbName(uri, overrideDbName) {
  if (overrideDbName) return overrideDbName;
  if (process.env.MONGODB_DB_NAME) return process.env.MONGODB_DB_NAME;

  if (uri) {
    const match = uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/i);
    if (match && match[1]) {
      return decodeURIComponent(match[1]);
    }
  }

  return DEFAULT_DB_NAME;
}

/**
 * Returns a connected singleton MongoClient configured for high-concurrency ACID workloads.
 *
 * @param {{ uri?: string }} [options]
 * @returns {Promise<MongoClient>}
 */
export async function getMongoClient(options = {}) {
  const uri = resolveMongoUri(options.uri);

  if (sharedClient) {
    return sharedClient;
  }

  if (!connectingPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 50,
      minPoolSize: 5,
      retryWrites: true,
      retryReads: true,
      w: 'majority',
    });

    connectingPromise = client
      .connect()
      .then((connected) => {
        sharedClient = connected;
        connectingPromise = null;
        return connected;
      })
      .catch((err) => {
        connectingPromise = null;
        throw err;
      });
  }

  return connectingPromise;
}

/**
 * Returns a connected `{ client, db }` pair.
 *
 * @param {{ client?: MongoClient, uri?: string, dbName?: string }} [options]
 * @returns {Promise<{ client: MongoClient, db: import('mongodb').Db }>}
 */
export async function getDatabase(options = {}) {
  const uri = options.client ? undefined : resolveMongoUri(options.uri);
  const client = options.client || (await getMongoClient({ uri }));
  const dbName = resolveDbName(uri, options.dbName);
  return { client, db: client.db(dbName) };
}

/**
 * Inspects the MongoDB deployment topology to verify multi-document ACID transaction support.
 * Multi-document transactions require either a Replica Set (`setName`) or Sharded Cluster (`isdbgrid`).
 *
 * @param {import('mongodb').Db} db
 * @param {{ strict?: boolean }} [options]
 * @returns {Promise<{ supportsTransactions: boolean, topology: string, setName: string | null }>}
 */
export async function verifyReplicaSet(db, options = {}) {
  const hello = await db.admin().command({ hello: 1 });
  const isReplicaSet = Boolean(hello.setName);
  const isMongos = hello.msg === 'isdbgrid';
  const supportsTransactions = isReplicaSet || isMongos;
  const topology = isMongos
    ? 'sharded-cluster'
    : isReplicaSet
      ? `replica-set (${hello.setName})`
      : 'standalone';

  if (!supportsTransactions) {
    const message =
      '[MongoDB Topology Warning] Connected instance is running as a STANDALONE mongod. ' +
      'Multi-document ACID transactions in seatLockService require a Replica Set (e.g., --replSet rs0 or MongoDB Atlas).';

    if (options.strict) {
      throw new Error(message);
    }
    console.warn(message);
  }

  return {
    supportsTransactions,
    topology,
    setName: hello.setName || null,
  };
}

/**
 * Gracefully closes the shared MongoClient singleton if open.
 *
 * @returns {Promise<void>}
 */
export async function closeMongoClient() {
  if (connectingPromise) {
    try {
      const client = await connectingPromise;
      await client.close();
    } finally {
      sharedClient = null;
      connectingPromise = null;
    }
    return;
  }

  if (sharedClient) {
    const client = sharedClient;
    sharedClient = null;
    await client.close();
  }
}
