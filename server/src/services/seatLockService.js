import crypto from 'node:crypto';
import { ObjectId } from 'mongodb';
import { getDatabase } from '../db/client.js';

export const SEAT_LOCK_TTL_SECONDS = 600;
export const SEAT_LOCK_TTL_MS = SEAT_LOCK_TTL_SECONDS * 1000;

/**
 * Mandatory ACID transaction options for multi-seat locking and purchase confirmation.
 * @type {Readonly<import('mongodb').TransactionOptions>}
 */
export const TRANSACTION_OPTIONS = Object.freeze({
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
  readPreference: 'primary',
});

/**
 * Domain error thrown whenever one or more requested seats cannot be locked or purchased
 * due to an active hold, sold status, duplicate key (11000), or write conflict (112).
 */
export class SeatLockConflictError extends Error {
  /**
   * @param {string[]} conflictingSeatIds
   * @param {string} [message]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(conflictingSeatIds, message, options = {}) {
    const normalizedIds = Array.from(new Set(conflictingSeatIds)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const defaultMessage =
      normalizedIds.length > 0
        ? `Seat lock conflict for seatId(s): ${normalizedIds.join(', ')}`
        : 'Seat lock conflict due to concurrent modification';

    super(message || defaultMessage, options);
    this.name = 'SeatLockConflictError';
    this.code = 'SEAT_LOCK_CONFLICT';
    this.statusCode = 409;
    this.conflictingSeatIds = normalizedIds;
  }

  toJSON() {
    return {
      error: this.code,
      message: this.message,
      conflictingSeatIds: this.conflictingSeatIds,
    };
  }
}

/**
 * Internal wrapper used inside `session.withTransaction` so MongoDB's driver immediately
 * aborts/rolls back the transaction on 11000 / 112 without entering a 120s transient retry storm.
 */
class RollbackOnMongoConflict extends Error {
  /**
   * @param {unknown} originalError
   */
  constructor(originalError) {
    super('Rolling back transaction due to MongoDB concurrency conflict');
    this.name = 'RollbackOnMongoConflict';
    this.originalError = originalError;
  }
}

/**
 * Validates and converts a string or ObjectId into a MongoDB ObjectId instance.
 *
 * @param {string | ObjectId} value
 * @param {string} fieldName
 * @returns {ObjectId}
 */
function toObjectId(value, fieldName) {
  if (value instanceof ObjectId) {
    return value;
  }
  if (typeof value === 'string' && ObjectId.isValid(value) && /^[0-9a-fA-F]{24}$/.test(value)) {
    return new ObjectId(value);
  }
  const err = new Error(`Invalid ObjectId provided for "${fieldName}": ${String(value)}`);
  err.code = 'INVALID_IDENTIFIER';
  err.statusCode = 400;
  throw err;
}

/**
 * Deduplicates and lexicographically sorts `seatIds` before any database writes
 * to prevent lock-ordering deadlocks and partial lock inconsistencies.
 *
 * @param {Array<string | ObjectId>} seatIds
 * @returns {{ sortedSeatIds: ObjectId[], sortedSeatHexIds: string[] }}
 */
export function normalizeAndSortSeatIds(seatIds) {
  if (!Array.isArray(seatIds) || seatIds.length === 0) {
    const err = new Error('seatIds must be a non-empty array of valid ObjectId values');
    err.code = 'INVALID_SEAT_IDS';
    err.statusCode = 400;
    throw err;
  }

  const uniqueHexIds = new Set(seatIds.map((id) => toObjectId(id, 'seatId').toHexString()));

  // Deterministic code-point lexicographical sort (locale-independent)
  const sortedSeatHexIds = Array.from(uniqueHexIds).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sortedSeatIds = sortedSeatHexIds.map((hex) => new ObjectId(hex));

  return { sortedSeatIds, sortedSeatHexIds };
}

/**
 * Checks whether an error or its bulkWrite sub-errors represent a DuplicateKey (11000)
 * or WriteConflict (112) server error.
 *
 * @param {any} error
 * @returns {boolean}
 */
function isDuplicateOrWriteConflict(error) {
  if (!error) return false;
  if (error.code === 11000 || error.code === 112) return true;
  if (Array.isArray(error.writeErrors)) {
    return error.writeErrors.some((we) => we?.code === 11000 || we?.code === 112);
  }
  return false;
}

/**
 * Checks whether a duplicate key error (11000) specifically violated `orders.idempotencyKey`.
 *
 * @param {any} error
 * @returns {boolean}
 */
function isIdempotencyDuplicateError(error) {
  if (!error || error.code !== 11000) return false;
  if (error.keyPattern && 'idempotencyKey' in error.keyPattern) return true;
  if (typeof error.message === 'string' && error.message.includes('idempotencyKey')) return true;
  return false;
}

/**
 * Extracts any explicit conflicting seatId embedded in a MongoDB duplicate key error.
 *
 * @param {any} error
 * @returns {string[]}
 */
function extractSeatIdsFromMongoError(error) {
  const extracted = [];
  if (error?.keyValue?.seatId) {
    extracted.push(String(error.keyValue.seatId));
  }
  if (Array.isArray(error?.writeErrors)) {
    for (const we of error.writeErrors) {
      const seatId = we?.err?.op?.seatId || we?.op?.seatId;
      if (seatId) extracted.push(String(seatId));
    }
  }
  return extracted;
}

/**
 * Inspects current state outside an aborted transaction to report every conflicting seatId
 * among the requested `sortedSeatIds` (already sold or actively locked by another cart/user).
 *
 * @param {import('mongodb').Db} db
 * @param {{
 *   eventObjId: ObjectId,
 *   sortedSeatIds: ObjectId[],
 *   sortedSeatHexIds: string[],
 *   userObjId?: ObjectId,
 *   cartId?: string,
 *   rawError?: any,
 *   requireOwnedLock?: boolean
 * }} params
 * @returns {Promise<string[]>}
 */
async function resolveConflictingSeatIdsAfterRollback(
  db,
  {
    eventObjId,
    sortedSeatIds,
    sortedSeatHexIds,
    userObjId,
    cartId,
    rawError,
    requireOwnedLock = false,
  },
) {
  const activeLockCutoff = new Date(Date.now() - SEAT_LOCK_TTL_MS);
  const conflicted = new Set(extractSeatIdsFromMongoError(rawError));

  const [seatDocs, activeLocks] = await Promise.all([
    db
      .collection('seats')
      .find(
        { eventId: eventObjId, _id: { $in: sortedSeatIds } },
        { projection: { _id: 1, status: 1 } },
      )
      .toArray(),
    db
      .collection('seat_locks')
      .find(
        {
          eventId: eventObjId,
          seatId: { $in: sortedSeatIds },
          createdAt: { $gt: activeLockCutoff },
        },
        { projection: { seatId: 1, userId: 1, cartId: 1 } },
      )
      .toArray(),
  ]);

  for (const seat of seatDocs) {
    if (seat.status === 'sold') {
      conflicted.add(seat._id.toHexString());
    }
  }

  const activeLockBySeatHex = new Map(
    activeLocks.map((lock) => [lock.seatId.toHexString(), lock]),
  );

  for (const seatHex of sortedSeatHexIds) {
    const lock = activeLockBySeatHex.get(seatHex);
    const isOwnedByCaller =
      Boolean(lock) &&
      Boolean(userObjId) &&
      lock.userId.equals(userObjId) &&
      lock.cartId === cartId;

    if (requireOwnedLock) {
      // During purchase confirmation, any seat not actively locked by this user+cart is in conflict
      if (!isOwnedByCaller) {
        conflicted.add(seatHex);
      }
    } else if (lock && !isOwnedByCaller) {
      conflicted.add(seatHex);
    }
  }

  // If a transient WriteConflict (112) rolled back before the winning tx became visible,
  // report the contested sortedSeatHexIds so conflictingSeatIds is never empty.
  if (conflicted.size === 0) {
    return sortedSeatHexIds;
  }

  return Array.from(conflicted).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Rounds currency figures to 2 decimal places to avoid IEEE-754 floating-point drift.
 *
 * @param {number} amount
 * @returns {number}
 */
function roundMoney(amount) {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

/**
 * Returns all currently available seats for an event while accounting for MongoDB's ~60s TTL sweep lag.
 * Explicitly excludes seats with active holds where `createdAt > new Date(Date.now() - 600 * 1000)`.
 *
 * @param {{
 *   eventId: string | ObjectId,
 *   tierId?: string,
 *   section?: string,
 *   client?: import('mongodb').MongoClient,
 *   db?: import('mongodb').Db,
 *   dbName?: string
 * }} params
 * @returns {Promise<Array<{
 *   _id: ObjectId,
 *   eventId: ObjectId,
 *   tierId: string,
 *   section: string,
 *   row: string,
 *   seatNumber: string,
 *   status: 'available'
 * }>>}
 */
export async function getAvailableSeats(params) {
  const { eventId, tierId, section, client, db: providedDb, dbName } = params || {};
  const eventObjId = toObjectId(eventId, 'eventId');
  const db = providedDb || (await getDatabase({ client, dbName })).db;

  // Never rely solely on the TTL background sweep thread; compute strict 600s cutoff
  const activeLockCutoff = new Date(Date.now() - SEAT_LOCK_TTL_MS);

  /** @type {Record<string, unknown>} */
  const seatMatch = {
    eventId: eventObjId,
    status: 'available',
  };
  if (tierId) seatMatch.tierId = String(tierId);
  if (section) seatMatch.section = String(section);

  const pipeline = [
    { $match: seatMatch },
    {
      $lookup: {
        from: 'seat_locks',
        let: { seatId: '$_id', eventId: '$eventId' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$eventId', '$$eventId'] },
                  { $eq: ['$seatId', '$$seatId'] },
                  // Active lock invariant: createdAt > now - 600s
                  { $gt: ['$createdAt', activeLockCutoff] },
                ],
              },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: 'activeHold',
      },
    },
    { $match: { activeHold: { $size: 0 } } },
    {
      $project: {
        activeHold: 0,
      },
    },
    {
      $sort: {
        tierId: 1,
        section: 1,
        row: 1,
        seatNumber: 1,
        _id: 1,
      },
    },
  ];

  return db.collection('seats').aggregate(pipeline).toArray();
}

/**
 * Atomically acquires 10-minute ephemeral cart holds across multiple seats in deterministic
 * lexicographical `seatId` order inside a snapshot ACID transaction.
 *
 * @param {{
 *   eventId: string | ObjectId,
 *   seatIds: Array<string | ObjectId>,
 *   userId: string | ObjectId,
 *   cartId: string,
 *   client?: import('mongodb').MongoClient,
 *   dbName?: string
 * }} params
 * @returns {Promise<{
 *   eventId: string,
 *   cartId: string,
 *   userId: string,
 *   lockedSeatIds: string[],
 *   lockedAt: Date,
 *   expiresAt: Date
 * }>}
 */
export async function lockCartSeats(params) {
  const { eventId, seatIds, userId, cartId, client: providedClient, dbName } = params || {};

  const eventObjId = toObjectId(eventId, 'eventId');
  const userObjId = toObjectId(userId, 'userId');
  if (typeof cartId !== 'string' || cartId.trim().length === 0) {
    const err = new Error('cartId must be a non-empty string');
    err.code = 'INVALID_CART_ID';
    err.statusCode = 400;
    throw err;
  }
  const normalizedCartId = cartId.trim();

  // Deduplicate and lexicographically sort seatIds BEFORE executing any DB operations
  const { sortedSeatIds, sortedSeatHexIds } = normalizeAndSortSeatIds(seatIds);

  const { client, db } = await getDatabase({ client: providedClient, dbName });
  const seatsCol = db.collection('seats');
  const seatLocksCol = db.collection('seat_locks');

  const session = client.startSession();
  let lockResult = null;

  try {
    await session.withTransaction(async () => {
      try {
        const now = new Date();
        const activeLockCutoff = new Date(now.getTime() - SEAT_LOCK_TTL_MS);

        // 1. Validate target seats exist for this event and are not already sold
        const seatDocs = await seatsCol
          .find({ eventId: eventObjId, _id: { $in: sortedSeatIds } }, { session })
          .toArray();

        if (seatDocs.length !== sortedSeatIds.length) {
          const foundHex = new Set(seatDocs.map((s) => s._id.toHexString()));
          const missingSeatIds = sortedSeatHexIds.filter((hex) => !foundHex.has(hex));
          const notFoundErr = new Error(
            `Seat(s) not found for event ${eventObjId.toHexString()}: ${missingSeatIds.join(', ')}`,
          );
          notFoundErr.code = 'SEAT_NOT_FOUND';
          notFoundErr.statusCode = 404;
          notFoundErr.missingSeatIds = missingSeatIds;
          throw notFoundErr;
        }

        const soldSeatHexIds = seatDocs
          .filter((seat) => seat.status === 'sold')
          .map((seat) => seat._id.toHexString());

        // 2. Explicitly purge expired locks (createdAt <= now - 600s) for target seatIds
        //    to eliminate MongoDB's 60-second background TTL sweep lag before insertMany.
        await seatLocksCol.deleteMany(
          {
            eventId: eventObjId,
            seatId: { $in: sortedSeatIds },
            createdAt: { $lte: activeLockCutoff },
          },
          { session },
        );

        // 3. Check remaining active locks (createdAt > now - 600s)
        const remainingActiveLocks = await seatLocksCol
          .find(
            {
              eventId: eventObjId,
              seatId: { $in: sortedSeatIds },
              createdAt: { $gt: activeLockCutoff },
            },
            { session },
          )
          .toArray();

        const foreignLockedHexIds = [];
        const ownExistingLockIds = [];

        for (const lock of remainingActiveLocks) {
          if (lock.userId.equals(userObjId) && lock.cartId === normalizedCartId) {
            ownExistingLockIds.push(lock._id);
          } else {
            foreignLockedHexIds.push(lock.seatId.toHexString());
          }
        }

        if (soldSeatHexIds.length > 0 || foreignLockedHexIds.length > 0) {
          throw new SeatLockConflictError([...soldSeatHexIds, ...foreignLockedHexIds]);
        }

        // If the same user + cart already holds locks on a subset, clear them so all
        // sortedSeatIds are uniformly inserted in strict lexicographical order below.
        if (ownExistingLockIds.length > 0) {
          await seatLocksCol.deleteMany(
            {
              _id: { $in: ownExistingLockIds },
              eventId: eventObjId,
              userId: userObjId,
              cartId: normalizedCartId,
            },
            { session },
          );
        }

        // 4. Insert locks strictly in sortedSeatIds order with { ordered: true, session }
        const lockDocs = sortedSeatIds.map((seatObjId) => ({
          _id: new ObjectId(),
          eventId: eventObjId,
          seatId: seatObjId,
          userId: userObjId,
          cartId: normalizedCartId,
          createdAt: now,
        }));

        await seatLocksCol.insertMany(lockDocs, { ordered: true, session });

        lockResult = {
          eventId: eventObjId.toHexString(),
          cartId: normalizedCartId,
          userId: userObjId.toHexString(),
          lockedSeatIds: sortedSeatHexIds,
          lockedAt: now,
          expiresAt: new Date(now.getTime() + SEAT_LOCK_TTL_MS),
        };
      } catch (innerError) {
        if (isDuplicateOrWriteConflict(innerError)) {
          throw new RollbackOnMongoConflict(innerError);
        }
        throw innerError;
      }
    }, TRANSACTION_OPTIONS);

    return lockResult;
  } catch (error) {
    if (error instanceof SeatLockConflictError) {
      throw error;
    }

    const rawError = error instanceof RollbackOnMongoConflict ? error.originalError : error;
    if (isDuplicateOrWriteConflict(rawError)) {
      const conflictingSeatIds = await resolveConflictingSeatIdsAfterRollback(db, {
        eventObjId,
        sortedSeatIds,
        sortedSeatHexIds,
        userObjId,
        cartId: normalizedCartId,
        rawError,
        requireOwnedLock: false,
      });
      throw new SeatLockConflictError(conflictingSeatIds, undefined, { cause: rawError });
    }

    throw rawError;
  } finally {
    await session.endSession();
  }
}

/**
 * Atomically confirms a cart purchase inside a snapshot ACID transaction:
 * 1. Deduplicates & lexicographically sorts `seatIds`.
 * 2. Enforces idempotency via `orders.idempotencyKey`.
 * 3. Verifies non-expired (`createdAt > now - 600s`) locks owned by `(userId, cartId)`.
 * 4. Transitions `seats.status` from `"available"` -> `"sold"` and attaches `orderId`.
 * 5. Decrements `events.ticketTiers.$.remainingQuantity`.
 * 6. Creates the `orders` record and issues individual top-level `tickets` (`insertMany` ordered) with unique `qrCodeHash`.
 * 7. Deletes consumed `seat_locks`.
 *
 * @param {{
 *   eventId: string | ObjectId,
 *   seatIds: Array<string | ObjectId>,
 *   userId: string | ObjectId,
 *   cartId: string,
 *   idempotencyKey: string,
 *   payment?: {
 *     provider?: string,
 *     transactionReference?: string | null,
 *     method?: string | null,
 *     feeRate?: number,
 *     taxRate?: number
 *   },
 *   attendee?: {
 *     fullName?: string,
 *     email?: string,
 *     phone?: string | null
 *   },
 *   client?: import('mongodb').MongoClient,
 *   dbName?: string
 * }} params
 * @returns {Promise<{
 *   order: Record<string, unknown>,
 *   tickets: Array<Record<string, unknown>>,
 *   idempotentReplay: boolean
 * }>}
 */
export async function confirmCartPurchase(params) {
  const {
    eventId,
    seatIds,
    userId,
    cartId,
    idempotencyKey,
    payment = {},
    attendee,
    client: providedClient,
    dbName,
  } = params || {};

  const eventObjId = toObjectId(eventId, 'eventId');
  const userObjId = toObjectId(userId, 'userId');

  if (typeof cartId !== 'string' || cartId.trim().length === 0) {
    const err = new Error('cartId must be a non-empty string');
    err.code = 'INVALID_CART_ID';
    err.statusCode = 400;
    throw err;
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    const err = new Error('idempotencyKey must be a non-empty unique string');
    err.code = 'INVALID_IDEMPOTENCY_KEY';
    err.statusCode = 400;
    throw err;
  }

  const normalizedCartId = cartId.trim();
  const normalizedIdempotencyKey = idempotencyKey.trim();

  // Deduplicate and lexicographically sort seatIds BEFORE any database writes
  const { sortedSeatIds, sortedSeatHexIds } = normalizeAndSortSeatIds(seatIds);

  const { client, db } = await getDatabase({ client: providedClient, dbName });
  const usersCol = db.collection('users');
  const eventsCol = db.collection('events');
  const seatsCol = db.collection('seats');
  const seatLocksCol = db.collection('seat_locks');
  const ordersCol = db.collection('orders');
  const ticketsCol = db.collection('tickets');

  const session = client.startSession();
  let confirmationResult = null;

  try {
    await session.withTransaction(async () => {
      try {
        const now = new Date();
        const activeLockCutoff = new Date(now.getTime() - SEAT_LOCK_TTL_MS);

        // 1. Check idempotency key inside snapshot transaction
        const existingOrder = await ordersCol.findOne(
          { idempotencyKey: normalizedIdempotencyKey },
          { session },
        );
        if (existingOrder) {
          if (
            !existingOrder.userId.equals(userObjId) ||
            !existingOrder.eventId.equals(eventObjId)
          ) {
            const mismatchErr = new Error(
              'idempotencyKey is already bound to a different user or event',
            );
            mismatchErr.code = 'IDEMPOTENCY_KEY_MISMATCH';
            mismatchErr.statusCode = 409;
            throw mismatchErr;
          }

          const existingTickets = await ticketsCol
            .find({ orderId: existingOrder._id }, { session })
            .toArray();

          confirmationResult = {
            order: existingOrder,
            tickets: existingTickets,
            idempotentReplay: true,
          };
          return;
        }

        // 2. Load user and published event metadata
        const [userDoc, eventDoc] = await Promise.all([
          usersCol.findOne({ _id: userObjId }, { session }),
          eventsCol.findOne({ _id: eventObjId }, { session }),
        ]);

        if (!userDoc) {
          const err = new Error(`User not found: ${userObjId.toHexString()}`);
          err.code = 'USER_NOT_FOUND';
          err.statusCode = 404;
          throw err;
        }
        if (!eventDoc) {
          const err = new Error(`Event not found: ${eventObjId.toHexString()}`);
          err.code = 'EVENT_NOT_FOUND';
          err.statusCode = 404;
          throw err;
        }
        if (eventDoc.status !== 'published') {
          const err = new Error(
            `Event ${eventObjId.toHexString()} is not open for sales (status: ${eventDoc.status})`,
          );
          err.code = 'EVENT_NOT_AVAILABLE';
          err.statusCode = 409;
          throw err;
        }

        // 3. Purge expired locks for target seatIds and verify active holds (createdAt > now - 600s)
        await seatLocksCol.deleteMany(
          {
            eventId: eventObjId,
            seatId: { $in: sortedSeatIds },
            createdAt: { $lte: activeLockCutoff },
          },
          { session },
        );

        const ownedActiveLocks = await seatLocksCol
          .find(
            {
              eventId: eventObjId,
              seatId: { $in: sortedSeatIds },
              userId: userObjId,
              cartId: normalizedCartId,
              createdAt: { $gt: activeLockCutoff },
            },
            { session },
          )
          .toArray();

        if (ownedActiveLocks.length !== sortedSeatIds.length) {
          const ownedHexSet = new Set(ownedActiveLocks.map((l) => l.seatId.toHexString()));
          const unheldHexIds = sortedSeatHexIds.filter((hex) => !ownedHexSet.has(hex));
          throw new SeatLockConflictError(
            unheldHexIds,
            `Active cart lock missing or expired for seatId(s): ${unheldHexIds.join(', ')}`,
          );
        }

        // 4. Verify all seats exist and are still "available"
        const seatDocs = await seatsCol
          .find({ eventId: eventObjId, _id: { $in: sortedSeatIds } }, { session })
          .toArray();

        const seatByHex = new Map(seatDocs.map((s) => [s._id.toHexString(), s]));
        const unavailableHexIds = [];

        for (const hexId of sortedSeatHexIds) {
          const seat = seatByHex.get(hexId);
          if (!seat || seat.status !== 'available') {
            unavailableHexIds.push(hexId);
          }
        }

        if (unavailableHexIds.length > 0) {
          throw new SeatLockConflictError(unavailableHexIds);
        }

        const orderedSeats = sortedSeatHexIds.map((hex) => seatByHex.get(hex));
        const orderId = new ObjectId();

        // 5. Claim seats in deterministic lexicographical order via ordered bulkWrite
        const seatClaimOps = sortedSeatIds.map((seatObjId) => ({
          updateOne: {
            filter: {
              _id: seatObjId,
              eventId: eventObjId,
              status: 'available',
            },
            update: {
              $set: {
                status: 'sold',
                orderId,
                updatedAt: now,
              },
            },
          },
        }));

        const seatWriteResult = await seatsCol.bulkWrite(seatClaimOps, {
          ordered: true,
          session,
        });

        if (seatWriteResult.modifiedCount !== sortedSeatIds.length) {
          throw new SeatLockConflictError(sortedSeatHexIds);
        }

        // 6. Decrement remainingQuantity per tier on the event document in sorted tierId order
        const tierMap = new Map(
          (eventDoc.ticketTiers || []).map((tier) => [tier.tierId, tier]),
        );
        /** @type {Map<string, number>} */
        const countsByTier = new Map();

        for (const seat of orderedSeats) {
          if (!tierMap.has(seat.tierId)) {
            const err = new Error(
              `Tier "${seat.tierId}" referenced by seat ${seat._id.toHexString()} does not exist on event`,
            );
            err.code = 'TIER_NOT_FOUND';
            err.statusCode = 409;
            throw err;
          }
          countsByTier.set(seat.tierId, (countsByTier.get(seat.tierId) || 0) + 1);
        }

        const sortedTierEntries = Array.from(countsByTier.entries()).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        );

        for (const [tierId, qty] of sortedTierEntries) {
          const tierUpdate = await eventsCol.updateOne(
            {
              _id: eventObjId,
              ticketTiers: {
                $elemMatch: {
                  tierId,
                  remainingQuantity: { $gte: qty },
                },
              },
            },
            {
              $inc: { 'ticketTiers.$.remainingQuantity': -qty },
              $set: { updatedAt: now },
            },
            { session },
          );

          if (tierUpdate.modifiedCount !== 1) {
            const exhaustedSeatHexIds = orderedSeats
              .filter((s) => s.tierId === tierId)
              .map((s) => s._id.toHexString());
            throw new SeatLockConflictError(
              exhaustedSeatHexIds,
              `Insufficient remaining quantity for tier "${tierId}"`,
            );
          }
        }

        // 7. Build order lineItems & pricing summary
        let currency = 'EGP';
        const lineItems = orderedSeats.map((seat) => {
          const tier = tierMap.get(seat.tierId);
          if (tier?.currency) currency = tier.currency;
          return {
            seatId: seat._id,
            tierId: seat.tierId,
            tierName: tier?.name || null,
            section: seat.section,
            row: seat.row,
            seatNumber: seat.seatNumber,
            unitPrice: Number(tier.price),
          };
        });

        const subtotal = roundMoney(
          lineItems.reduce((sum, item) => sum + item.unitPrice, 0),
        );
        const feeRate = typeof payment.feeRate === 'number' ? payment.feeRate : 0;
        const taxRate = typeof payment.taxRate === 'number' ? payment.taxRate : 0;
        const fees = roundMoney(subtotal * feeRate);
        const tax = roundMoney((subtotal + fees) * taxRate);
        const total = roundMoney(subtotal + fees + tax);

        const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
        const orderSuffix = crypto.randomBytes(4).toString('hex').toUpperCase();
        const orderDoc = {
          _id: orderId,
          orderNumber: `ORD-${dateStamp}-${orderSuffix}`,
          userId: userObjId,
          eventId: eventObjId,
          cartId: normalizedCartId,
          idempotencyKey: normalizedIdempotencyKey,
          lineItems,
          pricing: {
            subtotal,
            fees,
            tax,
            total,
            currency,
          },
          payment: {
            provider: payment.provider || 'card_gateway',
            transactionReference: payment.transactionReference ?? null,
            method: payment.method ?? 'card',
            status: 'succeeded',
            paidAt: now,
          },
          createdAt: now,
          updatedAt: now,
        };

        await ordersCol.insertOne(orderDoc, { session });

        // 8. Issue individual top-level tickets in sortedSeatIds order via ordered insertMany
        const attendeeSnapshot = {
          fullName: attendee?.fullName || userDoc.fullName,
          email: attendee?.email || userDoc.email,
          phone: attendee?.phone !== undefined ? attendee.phone : (userDoc.phone ?? null),
        };

        const ticketDocs = orderedSeats.map((seat) => {
          const ticketId = new ObjectId();
          const ticketNonce = crypto.randomBytes(16).toString('hex');
          const qrCodeHash = crypto
            .createHash('sha256')
            .update(
              `${ticketId.toHexString()}:${orderId.toHexString()}:${eventObjId.toHexString()}:${seat._id.toHexString()}:${ticketNonce}`,
            )
            .digest('hex');

          const codeSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
          const ticketCode = `TKT-${seat.tierId}-${seat.row}${seat.seatNumber}-${codeSuffix}`;

          return {
            _id: ticketId,
            ticketCode,
            qrCodeHash,
            orderId,
            eventId: eventObjId,
            userId: userObjId,
            tierId: seat.tierId,
            attendee: attendeeSnapshot,
            seatAssignment: {
              seatId: seat._id,
              section: seat.section,
              row: seat.row,
              seatNumber: seat.seatNumber,
            },
            status: 'valid',
            checkIn: {
              isCheckedIn: false,
              checkedInAt: null,
              scannedBy: null,
              gate: null,
            },
            issuedAt: now,
          };
        });

        await ticketsCol.insertMany(ticketDocs, { ordered: true, session });

        // 9. Remove consumed cart locks in deterministic order
        await seatLocksCol.deleteMany(
          {
            eventId: eventObjId,
            seatId: { $in: sortedSeatIds },
            userId: userObjId,
            cartId: normalizedCartId,
          },
          { session },
        );

        confirmationResult = {
          order: orderDoc,
          tickets: ticketDocs,
          idempotentReplay: false,
        };
      } catch (innerError) {
        if (isDuplicateOrWriteConflict(innerError)) {
          throw new RollbackOnMongoConflict(innerError);
        }
        throw innerError;
      }
    }, TRANSACTION_OPTIONS);

    return confirmationResult;
  } catch (error) {
    if (error instanceof SeatLockConflictError) {
      throw error;
    }

    const rawError = error instanceof RollbackOnMongoConflict ? error.originalError : error;

    // Handle concurrent duplicate payment submission sharing the exact same idempotencyKey
    if (isIdempotencyDuplicateError(rawError)) {
      const committedOrder = await ordersCol.findOne({
        idempotencyKey: normalizedIdempotencyKey,
      });
      if (
        committedOrder &&
        committedOrder.userId.equals(userObjId) &&
        committedOrder.eventId.equals(eventObjId)
      ) {
        const committedTickets = await ticketsCol
          .find({ orderId: committedOrder._id })
          .toArray();
        return {
          order: committedOrder,
          tickets: committedTickets,
          idempotentReplay: true,
        };
      }
    }

    if (isDuplicateOrWriteConflict(rawError)) {
      const conflictingSeatIds = await resolveConflictingSeatIdsAfterRollback(db, {
        eventObjId,
        sortedSeatIds,
        sortedSeatHexIds,
        userObjId,
        cartId: normalizedCartId,
        rawError,
        requireOwnedLock: true,
      });
      throw new SeatLockConflictError(conflictingSeatIds, undefined, { cause: rawError });
    }

    throw rawError;
  } finally {
    await session.endSession();
  }
}
