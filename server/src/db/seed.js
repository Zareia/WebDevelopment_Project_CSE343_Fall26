import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { closeMongoClient, getDatabase } from './client.js';
import { initDatabase } from './init.js';

/**
 * Deterministic ObjectIds for local development & testing convenience
 * while keeping full ObjectId BSON types across all collections.
 */
export const SEED_IDS = {
  organizer: new ObjectId('676000000000000000000001'),
  attendeeOne: new ObjectId('676000000000000000000002'),
  attendeeTwo: new ObjectId('676000000000000000000003'),
  cairoEvent: new ObjectId('676000000000000000000101'),
};

// Pre-computed bcrypt hash format (60 chars) for sample seed accounts (password: "Ticketing@2026!")
const SAMPLE_PASSWORD_HASH = '$2b$12$KIX9x5vQ6Y0P2rT8mN1zLu7eH4wC3bA9dF2gJ5kL8pQ1rS4tU7vW.';

/**
 * Builds the 20 seat inventory documents (8 VIP + 12 GA) for the Cairo event.
 *
 * @param {ObjectId} eventId
 * @param {Date} now
 */
function buildCairoEventSeats(eventId, now) {
  const seats = [];
  let seatIndex = 1;

  // 8 VIP seated inventory slots: Section "VIP-Orchestra", Rows A (01-04) & B (01-04)
  for (const row of ['A', 'B']) {
    for (let num = 1; num <= 4; num += 1) {
      const hexSuffix = String(seatIndex).padStart(4, '0');
      seats.push({
        _id: new ObjectId(`67600000000000000000${hexSuffix}`),
        eventId,
        tierId: 'VIP',
        section: 'VIP-Orchestra',
        row,
        seatNumber: String(num).padStart(2, '0'),
        status: 'available',
        orderId: null,
        createdAt: now,
        updatedAt: now,
      });
      seatIndex += 1;
    }
  }

  // 12 GA inventory slots: Section "GA-Terrace", Row "GA", Seat Numbers 01-12
  for (let num = 1; num <= 12; num += 1) {
    const hexSuffix = String(seatIndex).padStart(4, '0');
    seats.push({
      _id: new ObjectId(`67600000000000000000${hexSuffix}`),
      eventId,
      tierId: 'GA',
      section: 'GA-Terrace',
      row: 'GA',
      seatNumber: String(num).padStart(2, '0'),
      status: 'available',
      orderId: null,
      createdAt: now,
      updatedAt: now,
    });
    seatIndex += 1;
  }

  return seats;
}

/**
 * Seeds 1 organizer, 2 attendees, 1 Cairo event, and 20 seats across VIP and GA tiers.
 * Cleans up any prior seed records for these deterministic IDs/emails so re-runs reset cleanly.
 *
 * @param {import('mongodb').Db} db
 */
export async function seedDatabase(db) {
  await initDatabase(db);

  const now = new Date();
  const usersCol = db.collection('users');
  const eventsCol = db.collection('events');
  const seatsCol = db.collection('seats');
  const seatLocksCol = db.collection('seat_locks');
  const ordersCol = db.collection('orders');
  const ticketsCol = db.collection('tickets');

  const seedEmails = [
    'organizer@cairolive.eg',
    'salma.hassan@example.eg',
    'omar.tarek@example.eg',
  ];

  // Clean up dependent records for the seeded Cairo event & seed users so re-seeding is idempotent
  await Promise.all([
    seatLocksCol.deleteMany({ eventId: SEED_IDS.cairoEvent }),
    ticketsCol.deleteMany({ eventId: SEED_IDS.cairoEvent }),
    ordersCol.deleteMany({ eventId: SEED_IDS.cairoEvent }),
    seatsCol.deleteMany({ eventId: SEED_IDS.cairoEvent }),
    eventsCol.deleteMany({
      $or: [
        { _id: SEED_IDS.cairoEvent },
        { slug: 'cairo-symphony-nile-jazz-festival-2027' },
      ],
    }),
    usersCol.deleteMany({
      $or: [
        { _id: { $in: [SEED_IDS.organizer, SEED_IDS.attendeeOne, SEED_IDS.attendeeTwo] } },
        { email: { $in: seedEmails } },
      ],
    }),
  ]);

  const users = [
    {
      _id: SEED_IDS.organizer,
      fullName: 'Nour El-Din Mansour',
      email: 'organizer@cairolive.eg',
      phone: '+201001234567',
      passwordHash: SAMPLE_PASSWORD_HASH,
      role: 'organizer',
      isVerified: true,
      billingProfile: {
        addressLine1: '14 Gezira Street, Zamalek',
        city: 'Cairo',
        country: 'EG',
        postalCode: '11211',
        taxId: 'EG-TAX-904211',
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: SEED_IDS.attendeeOne,
      fullName: 'Salma Hassan',
      email: 'salma.hassan@example.eg',
      phone: '+201112345678',
      passwordHash: SAMPLE_PASSWORD_HASH,
      role: 'attendee',
      isVerified: true,
      billingProfile: {
        addressLine1: '9 Road 231, Degla, Maadi',
        city: 'Cairo',
        country: 'EG',
        postalCode: '11431',
        taxId: null,
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: SEED_IDS.attendeeTwo,
      fullName: 'Omar Tarek',
      email: 'omar.tarek@example.eg',
      phone: '+201223456789',
      passwordHash: SAMPLE_PASSWORD_HASH,
      role: 'attendee',
      isVerified: true,
      billingProfile: {
        addressLine1: '22 Baghdad Street, Korba, Heliopolis',
        city: 'Cairo',
        country: 'EG',
        postalCode: '11341',
        taxId: null,
      },
      createdAt: now,
      updatedAt: now,
    },
  ];

  const cairoEvent = {
    _id: SEED_IDS.cairoEvent,
    organizerId: SEED_IDS.organizer,
    title: 'Cairo Symphony & Nile Jazz Festival',
    slug: 'cairo-symphony-nile-jazz-festival-2027',
    description:
      'An open-air orchestral and contemporary jazz evening at the Cairo Opera House grounds in Zamalek.',
    category: 'Music & Performing Arts',
    status: 'published',
    schedule: {
      doorsOpen: new Date('2027-02-18T17:30:00.000Z'),
      startTime: new Date('2027-02-18T19:00:00.000Z'),
      endTime: new Date('2027-02-18T22:00:00.000Z'),
      timezone: 'Africa/Cairo',
    },
    venue: {
      name: 'Cairo Opera House - Open Air Theatre',
      address: 'Gezira Exhibition Grounds, Zamalek',
      city: 'Cairo',
      country: 'Egypt',
      capacity: 20,
      // GeoJSON Point: [longitude, latitude] for Cairo Opera House, Zamalek
      coordinates: {
        type: 'Point',
        coordinates: [31.2243, 30.0427],
      },
    },
    ticketTiers: [
      {
        tierId: 'VIP',
        name: 'VIP Front Orchestra',
        price: 1500,
        currency: 'EGP',
        totalQuantity: 8,
        remainingQuantity: 8,
        isSeated: true,
      },
      {
        tierId: 'GA',
        name: 'General Admission Terrace',
        price: 600,
        currency: 'EGP',
        totalQuantity: 12,
        remainingQuantity: 12,
        isSeated: false,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };

  const seats = buildCairoEventSeats(SEED_IDS.cairoEvent, now);

  await usersCol.insertMany(users, { ordered: true });
  await eventsCol.insertOne(cairoEvent);
  await seatsCol.insertMany(seats, { ordered: true });

  return {
    organizerId: SEED_IDS.organizer.toHexString(),
    attendeeIds: [
      SEED_IDS.attendeeOne.toHexString(),
      SEED_IDS.attendeeTwo.toHexString(),
    ],
    eventId: SEED_IDS.cairoEvent.toHexString(),
    totalSeats: seats.length,
    vipSeatIds: seats.filter((s) => s.tierId === 'VIP').map((s) => s._id.toHexString()),
    gaSeatIds: seats.filter((s) => s.tierId === 'GA').map((s) => s._id.toHexString()),
  };
}

async function runCli() {
  console.log('Seeding Event Ticketing sample dataset (Cairo event)...');
  const { db } = await getDatabase();
  const summary = await seedDatabase(db);

  console.log('Seed completed successfully:');
  console.log(`  - Organizer ID : ${summary.organizerId}`);
  console.log(`  - Attendee IDs : ${summary.attendeeIds.join(', ')}`);
  console.log(`  - Event ID     : ${summary.eventId} (Cairo Opera House, Zamalek)`);
  console.log(
    `  - Seats (${summary.totalSeats})   : ${summary.vipSeatIds.length} VIP + ${summary.gaSeatIds.length} GA`,
  );
  console.log(`  - Sample VIP Seat IDs: ${summary.vipSeatIds.slice(0, 3).join(', ')} ...`);
  console.log(`  - Sample GA Seat IDs : ${summary.gaSeatIds.slice(0, 3).join(', ')} ...`);
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCli()
    .catch((error) => {
      console.error('Database seed failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closeMongoClient();
    });
}
