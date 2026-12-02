/**
 * Development testing only: gives an existing account a known password, in the database in DATABASE_URL.
 *
 *   node scripts/set-dev-password.js <email> <password>
 *
 * Passwords set so far:
 *   name "Ines Kahale"   email ines@papolona.test   password Ines12345
 *
 * Refuses to run in production.
 */

const { eq } = require('drizzle-orm');
const env = require('../src/config/env');
const db = require('../src/db');
const { db: drizzle } = require('../src/db/postgres/connection');
const { users } = require('../src/db/postgres/schema');
const { hashPassword } = require('../src/modules/auth/auth.service');

async function main() {
  if (env.NODE_ENV === 'production') throw new Error('Refusing to change passwords in production.');
  const [email, password] = process.argv.slice(2);
  if (!email || !password) throw new Error('Usage: node scripts/set-dev-password.js <email> <password>');
  await db.connect(env.DATABASE_URL);
  const rows = await drizzle()
    .update(users)
    .set({ passwordHash: await hashPassword(password) })
    .where(eq(users.email, email.toLowerCase()))
    .returning({ id: users.id, name: users.name });
  if (!rows.length) throw new Error(`No account with email ${email}.`);
  console.log(`Password set for ${rows[0].name} (${email}).`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => db.disconnect());
