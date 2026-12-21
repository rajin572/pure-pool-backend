import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'c'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'd'.repeat(48);
// Empty (not deleted) so dotenv cannot load the real SMTP server from .env: tests never send email.
process.env.SMTP_HOST = '';
const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');

test(
  'customer account deletion anonymizes the account and respects roles and open billing',
  { timeout: 120000 },
  async (t) => {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    let server;
    try {
      await mongoose.connect(mongo.getUri());
      await Promise.all(Object.values(M).map((model) => model.init()));
      server = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}/api/v1`;
      const token = (u) =>
        jwt.sign({ sub: String(u._id), type: 'access', ver: 0 }, process.env.JWT_ACCESS_SECRET, {
          issuer: 'pure-pool',
          audience: 'pure-pool-api',
          expiresIn: '15m',
        });
      const call = async (path, user, method = 'GET', body) => {
        const headers = { 'Content-Type': 'application/json' };
        if (user) headers.Authorization = `Bearer ${token(user)}`;
        const response = await fetch(base + path, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, ...(await response.json()) };
      };

      const passwordHash = await bcrypt.hash('Valid-password-123', 4);
      const [admin, manager, backOffice, customer] = await M.User.create(
        ['ADMIN', 'MANAGER', 'BACK_OFFICE', 'CUSTOMER'].map((role) => ({
          name: `${role} user`,
          email: `${role.toLowerCase()}@delete.test`,
          role,
          accountStatus: 'APPROVED',
          passwordHash,
          emailVerified: true,
          phone: '+34600000000',
          avatarUrl: 'https://example.test/me.png',
        })),
      );
      const property = await M.Property.create({
        customerId: customer._id,
        name: 'Home',
        address: 'Calle Mayor 1',
        city: 'Madrid',
      });
      await M.Pool.create({
        customerId: customer._id,
        propertyId: property._id,
        name: 'Garden pool',
        accessInstructions: 'Gate code 1234',
      });
      // Raw inserts: only the fields the deletion rule reads.
      const contract = await M.Contract.collection.insertOne({
        customerId: customer._id,
        status: 'ACTIVE',
      });
      const invoice = await M.Invoice.collection.insertOne({
        customerId: customer._id,
        number: 'INV-DEL-1',
        status: 'ISSUED',
      });

      const url = `/customers/${customer.id}`;

      await t.test('only ADMIN and MANAGER may delete', async () => {
        assert.equal((await call(url, backOffice, 'DELETE')).status, 403);
        assert.equal((await call(url, customer, 'DELETE')).status, 403);
      });

      await t.test('a live contract or an unpaid invoice blocks the deletion', async () => {
        const res = await call(url, admin, 'DELETE');
        assert.equal(res.status, 409);
        assert.match(res.error.message, /1 open contract/);
        assert.match(res.error.message, /1 unpaid invoice/);
        await M.Contract.collection.updateOne(
          { _id: contract.insertedId },
          { $set: { status: 'ENDED' } },
        );
        assert.equal((await call(url, admin, 'DELETE')).status, 409);
        await M.Invoice.collection.updateOne(
          { _id: invoice.insertedId },
          { $set: { status: 'PAID' } },
        );
      });

      await t.test(
        'a manager can delete once nothing is open: personal data is wiped, billing stays',
        async () => {
          await call('/auth/me/deletion-request', customer, 'POST');
          const pending = await call('/customers?deletionRequested=true', manager);
          assert.deepEqual(
            pending.data.map((c) => c._id),
            [customer.id],
          );

          const res = await call(url, manager, 'DELETE');
          assert.equal(res.status, 200);

          const user = await M.User.findById(customer._id).select('+passwordHash +tokenVersion');
          assert.equal(user.name, 'Deleted customer');
          assert.equal(user.email, `deleted-${customer.id}@deleted.invalid`);
          assert.equal(user.phone, undefined);
          assert.equal(user.avatarUrl, undefined);
          assert.equal(user.passwordHash, undefined);
          assert.equal(user.accountStatus, 'SUSPENDED');
          assert.ok(user.deletedAt);
          assert.equal(user.tokenVersion, 1);

          const prop = await M.Property.findById(property._id);
          assert.equal(prop.address, 'Removed');
          assert.equal(prop.city, undefined);
          assert.equal(
            (await M.Pool.findOne({ customerId: customer._id })).accessInstructions,
            undefined,
          );
          // The invoice is still there for accounting.
          assert.equal(await M.Invoice.countDocuments({ customerId: customer._id }), 1);

          // The old session and the old password no longer work, and the list hides the account.
          assert.equal((await call('/auth/me', customer)).status, 401);
          const login = await call('/auth/login', null, 'POST', {
            email: 'customer@delete.test',
            password: 'Valid-password-123',
          });
          assert.equal(login.status, 401);
          const list = await call('/customers', admin);
          assert.equal(
            list.data.some((c) => c._id === customer.id),
            false,
          );
        },
      );

      await t.test('deleting twice is refused', async () => {
        assert.equal((await call(url, admin, 'DELETE')).status, 409);
      });
    } finally {
      if (server) server.closeAllConnections?.();
      await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
      await mongoose.disconnect();
      await stopMongo(mongo);
    }
  },
);
