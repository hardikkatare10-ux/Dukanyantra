import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
const emulatorTests = describe.skipIf(!emulatorAddress);

emulatorTests('marketplace Firestore access and order transitions', () => {
  let environment: RulesTestEnvironment;

  beforeAll(async () => {
    const [host, port] = emulatorAddress!.split(':');
    environment = await initializeTestEnvironment({
      projectId: process.env.GCLOUD_PROJECT || 'demo-order-test',
      firestore: {
        host,
        port: Number(port),
        rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8'),
      },
    });

    await environment.clearFirestore();
    await environment.withSecurityRulesDisabled(async (context) => {
      const database = context.firestore();
      const shops = ['a', 'b', 'c', 'd', 'xyz'];
      for (const shop of shops) {
        const shopId = `shop-${shop}`;
        const ownerId = `owner-${shop}`;
        await setDoc(doc(database, 'shops', shopId), {
          ownerId,
          name: `Shop ${shop.toUpperCase()}`,
          verificationStatus: 'verified',
        });
        await setDoc(doc(database, 'users', ownerId), {
          id: ownerId,
          role: 'shopkeeper',
          shopkeeperStatus: 'approved',
          shopId,
        });
      }

      await setDoc(doc(database, 'users', 'customer-xyz'), {
        id: 'customer-xyz',
        role: 'customer',
      });
      await setDoc(doc(database, 'orders', 'order-xyz'), {
        id: 'order-xyz',
        customerId: 'customer-xyz',
        shopId: 'shop-xyz',
        selectedShopId: 'shop-xyz',
        shopkeeperId: 'owner-xyz',
        status: 'pending_confirmation',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'pending',
        statusHistory: [{
          status: 'pending_confirmation',
          timestamp: '2026-01-01T00:00:00.000Z',
          actorId: 'customer-xyz',
          actorRole: 'customer',
        }],
        delivery: { orderId: 'order-xyz', shopId: 'shop-xyz' },
        items: [{ id: 'item_1', productId: 'product-xyz', quantity: 1 }],
      });
      await setDoc(doc(database, 'orders', 'order-cancel'), {
        id: 'order-cancel',
        customerId: 'customer-xyz',
        shopId: 'shop-xyz',
        selectedShopId: 'shop-xyz',
        shopkeeperId: 'owner-xyz',
        status: 'pending_confirmation',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'pending',
        statusHistory: [{
          status: 'pending_confirmation',
          timestamp: '2026-01-01T00:00:00.000Z',
          actorId: 'customer-xyz',
          actorRole: 'customer',
        }],
        delivery: { orderId: 'order-cancel', shopId: 'shop-xyz' },
        items: [{ id: 'item_1', productId: 'product-cancel', quantity: 1 }],
      });
      await setDoc(doc(database, 'products', 'product-cancel'), {
        shopId: 'shop-xyz',
        ownerId: 'owner-xyz',
        stockQuantity: 4,
        isAvailable: true,
      });
      await setDoc(doc(database, 'orders', 'order-a'), {
        id: 'order-a',
        customerId: 'another-customer',
        shopId: 'shop-a',
        selectedShopId: 'shop-a',
        shopkeeperId: 'owner-a',
        status: 'pending_confirmation',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'pending',
        statusHistory: [],
        delivery: { orderId: 'order-a', shopId: 'shop-a' },
      });
    });
  }, 30_000);

  afterAll(async () => {
    await environment?.cleanup();
  });

  it('lets only the customer and selected shop operator read the order', async () => {
    const customer = environment.authenticatedContext('customer-xyz').firestore();
    const selectedShopkeeper = environment.authenticatedContext('owner-xyz').firestore();
    const otherShopkeeper = environment.authenticatedContext('owner-a').firestore();

    await assertSucceeds(getDoc(doc(customer, 'orders', 'order-xyz')));
    await assertSucceeds(getDoc(doc(selectedShopkeeper, 'orders', 'order-xyz')));
    await assertFails(getDoc(doc(otherShopkeeper, 'orders', 'order-xyz')));
    await assertFails(getDoc(doc(customer, 'orders', 'order-a')));
  }, 30_000);

  it('denies client order creation and customer changes to the assigned shop', async () => {
    const customer = environment.authenticatedContext('customer-xyz').firestore();

    await assertFails(setDoc(doc(customer, 'orders', 'forged-order'), {
      customerId: 'customer-xyz',
      shopId: 'shop-xyz',
    }));
    await assertFails(updateDoc(doc(customer, 'orders', 'order-xyz'), {
      shopId: 'shop-a',
    }));
  }, 30_000);

  it('allows one customer cancellation with its matching stock restoration', async () => {
    const customer = environment.authenticatedContext('customer-xyz').firestore();
    const orderRef = customer.doc('orders/order-cancel');
    const productRef = customer.doc('products/product-cancel');
    const item = { id: 'item_1', productId: 'product-cancel', quantity: 1 };
    const batch = customer.batch();
    batch.update(orderRef, {
      status: 'cancelled',
      statusHistory: [{
        status: 'pending_confirmation',
        timestamp: '2026-01-01T00:00:00.000Z',
        actorId: 'customer-xyz',
        actorRole: 'customer',
      }, {
        status: 'cancelled',
        timestamp: '2026-01-01T00:01:00.000Z',
        actorId: 'customer-xyz',
        actorRole: 'customer',
      }],
      updatedAt: '2026-01-01T00:01:00.000Z',
      stockRestoration: {
        'product-cancel': { quantity: 1, item },
      },
    });
    batch.update(productRef, {
      stockQuantity: 5,
      isAvailable: true,
      updatedAt: '2026-01-01T00:01:00.000Z',
      stockRestoreOrderId: 'order-cancel',
    });

    await assertSucceeds(batch.commit());
    await assertFails(productRef.update({
      stockQuantity: 6,
      isAvailable: true,
      updatedAt: '2026-01-01T00:02:00.000Z',
      stockRestoreOrderId: 'order-cancel',
    }));
    expect((await productRef.get()).data()?.stockQuantity).toBe(5);
  });

  it('allows the selected shopkeeper to accept, but not another shopkeeper', async () => {
    const selectedShopkeeper = environment.authenticatedContext('owner-xyz').firestore();
    const otherShopkeeper = environment.authenticatedContext('owner-a').firestore();
    const orderRef = doc(selectedShopkeeper, 'orders', 'order-xyz');
    const statusHistory = [{
      status: 'pending_confirmation',
      timestamp: '2026-01-01T00:00:00.000Z',
      actorId: 'customer-xyz',
      actorRole: 'customer',
    }, {
      status: 'accepted',
      timestamp: '2026-01-01T00:01:00.000Z',
      actorId: 'owner-xyz',
      actorRole: 'shopkeeper',
    }];

    await assertSucceeds(updateDoc(orderRef, {
      status: 'accepted',
      statusHistory,
      updatedAt: '2026-01-01T00:01:00.000Z',
    }));
    await assertFails(updateDoc(doc(otherShopkeeper, 'orders', 'order-xyz'), {
      status: 'preparing',
      statusHistory: [...statusHistory, {
        status: 'preparing',
        timestamp: '2026-01-01T00:02:00.000Z',
        actorId: 'owner-a',
        actorRole: 'shopkeeper',
      }],
      updatedAt: '2026-01-01T00:02:00.000Z',
    }));
    const customer = environment.authenticatedContext('customer-xyz').firestore();
    expect((await getDoc(doc(customer, 'orders', 'order-xyz'))).data()?.status).toBe('accepted');
  }, 30_000);
});
