import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  type Auth,
} from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  query,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable, type Functions } from 'firebase/functions';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';

const DATABASE_ID = 'ai-studio-billpilotlocal-dad7381c-d4aa-45bc-835d-56f017beeec8';
const shouldRun = process.env.RUN_FIREBASE_EMULATOR_INTEGRATION === 'true';
const emulatorIntegration = describe.skipIf(!shouldRun);

emulatorIntegration('placeMarketplaceOrder callable', () => {
  let app: FirebaseApp;
  let adminApp: ReturnType<typeof initializeAdminApp>;
  let auth: Auth;
  let database: Firestore;
  let functions: Functions;
  let customerId: string;
  let emulatorProjectId = 'demo-order-test';
  const auxiliaryApps: FirebaseApp[] = [];
  const auxiliaryAuths: Auth[] = [];

  beforeAll(async () => {
    const projectId = process.env.GCLOUD_PROJECT || 'demo-order-test';
    emulatorProjectId = projectId;
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
    adminApp = initializeAdminApp({ projectId }, 'marketplace-order-admin-test');
    const adminDatabase = getAdminFirestore(adminApp, DATABASE_ID);
    const adminAuth = getAdminAuth(adminApp);

    app = initializeApp({
      apiKey: 'fake-api-key',
      authDomain: `${projectId}.firebaseapp.com`,
      projectId,
      appId: '1:123456789:web:emulator',
    }, 'marketplace-order-emulator-test');
    auth = getAuth(app);
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    database = getFirestore(app, DATABASE_ID);
    connectFirestoreEmulator(database, '127.0.0.1', 8080);
    functions = getFunctions(app, 'us-central1');
    connectFunctionsEmulator(functions, '127.0.0.1', 5001);

    const credential = await createUserWithEmailAndPassword(
      auth,
      `customer-${Date.now()}@example.test`,
      'emulator-test-password'
    );
    customerId = credential.user.uid;

    await adminDatabase.collection('users').doc(customerId).set({
      id: customerId,
      role: 'customer',
      name: 'Test Customer',
      phone: '5550100',
      email: credential.user.email,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    for (const suffix of ['a', 'b', 'c', 'd', 'xyz']) {
      const shopId = `shop-${suffix}`;
      const ownerId = `owner-${suffix}`;
      await Promise.all([
        adminAuth.createUser({
          uid: ownerId,
          email: `${ownerId}@example.test`,
          password: 'emulator-shopkeeper-password',
        }),
        adminDatabase.collection('shops').doc(shopId).set({
          id: shopId,
          ownerId,
          name: `Shop ${suffix.toUpperCase()}`,
          phone: '5550101',
          verificationStatus: 'verified',
          address: { coordinates: { latitude: 18.52, longitude: 73.85 } },
          deliverySettings: {
            isAcceptingOrders: true,
            isDeliveryAvailable: true,
            serviceRadiusKm: 10,
            minOrderValue: 0,
            baseDeliveryCharge: 0,
            freeDeliveryThreshold: 0,
          },
        }),
        adminDatabase.collection('users').doc(ownerId).set({
          id: ownerId,
          role: 'shopkeeper',
          shopkeeperStatus: 'approved',
          shopId,
        }),
        adminDatabase.collection('products').doc(`product-${suffix}`).set({
          id: `product-${suffix}`,
          shopId,
          ownerId,
          name: `Product ${suffix.toUpperCase()}`,
          unit: 'piece',
          shopPrice: 1200,
          salePrice: 900,
          standardGSTRate: suffix === 'xyz' ? 10 : 0,
          stockQuantity: 5,
          isVisible: true,
          isAvailable: true,
        }),
      ]);
    }

    expect((await adminDatabase.collection('shops').doc('shop-xyz').get()).exists).toBe(true);
  }, 30_000);

  afterAll(async () => {
    if (auth) await signOut(auth).catch(() => undefined);
    if (app) await deleteApp(app);
    for (const auxiliaryAuth of auxiliaryAuths) {
      await signOut(auxiliaryAuth).catch(() => undefined);
    }
    for (const auxiliaryApp of auxiliaryApps) await deleteApp(auxiliaryApp);
    if (adminApp) await deleteAdminApp(adminApp);
  });

  it('routes once to the selected shop, verifies prices, reserves stock, and handles retries', async () => {
    const placeOrder = httpsCallable<
      {
        idempotencyKey: string;
        selectedShopId: string;
        items: { productId: string; quantity: number }[];
        deliveryAddress: Record<string, unknown>;
        paymentMethod: 'cash_on_delivery';
        notes?: string;
      },
      { success: boolean; order: Record<string, unknown> }
    >(functions, 'placeMarketplaceOrder');

    const payload = {
      idempotencyKey: 'integration_order_xyz_001',
      selectedShopId: 'shop-xyz',
      items: [{ productId: 'product-xyz', quantity: 1 }],
      deliveryAddress: {
        recipientName: 'Test Customer',
        phoneNumber: '5550100',
        streetAddress: '1 Test Street',
        locality: 'Test locality',
        city: 'Pune',
        pincode: '411001',
        coordinates: { latitude: 18.52, longitude: 73.85 },
      },
      paymentMethod: 'cash_on_delivery' as const,
      notes: 'Leave at the door',
    };

    const first = await placeOrder(payload);
    const retry = await placeOrder(payload);
    expect(first.data.success).toBe(true);
    expect(retry.data.order.id).toBe(first.data.order.id);
    expect(first.data.order.selectedShopId).toBe('shop-xyz');
    expect(first.data.order.selectedShopName).toBe('Shop XYZ');
    expect(first.data.order.shopkeeperId).toBe('owner-xyz');
    expect(first.data.order.totalAmount).toBe(900);
    expect(first.data.order.gstTotal).toBe(82);

    const customerOrders = await getDocs(query(
      collection(database, 'orders'),
      where('customerId', '==', customerId)
    ));
    expect(customerOrders.size).toBe(1);

    const adminDatabase = getAdminFirestore(adminApp, DATABASE_ID);
    for (const suffix of ['a', 'b', 'c', 'd']) {
      const shopOrders = await adminDatabase.collection('orders')
        .where('shopId', '==', `shop-${suffix}`)
        .get();
      expect(shopOrders.size).toBe(0);
      const otherStock = await adminDatabase.collection('products').doc(`product-${suffix}`).get();
      expect(otherStock.data()?.stockQuantity).toBe(5);
    }
    const selectedShopOrders = await adminDatabase.collection('orders')
      .where('shopId', '==', 'shop-xyz')
      .get();
    expect(selectedShopOrders.size).toBe(1);
    const selectedStock = await adminDatabase.collection('products').doc('product-xyz').get();
    expect(selectedStock.data()?.stockQuantity).toBe(4);

    await expect(placeOrder({ ...payload, notes: 'Different notes with the same key' }))
      .rejects.toMatchObject({ code: 'functions/already-exists' });
    await expect(placeOrder({
      ...payload,
      idempotencyKey: 'integration_mismatch_001',
      items: [{ productId: 'product-a', quantity: 1 }],
    })).rejects.toMatchObject({ code: 'functions/permission-denied' });

    const shopkeeperApp = initializeApp({
      apiKey: 'fake-api-key',
      authDomain: `${emulatorProjectId}.firebaseapp.com`,
      projectId: emulatorProjectId,
      appId: '1:123456789:web:shopkeeper-xyz',
    }, 'marketplace-shopkeeper-xyz-test');
    const otherShopkeeperApp = initializeApp({
      apiKey: 'fake-api-key',
      authDomain: `${emulatorProjectId}.firebaseapp.com`,
      projectId: emulatorProjectId,
      appId: '1:123456789:web:shopkeeper-a',
    }, 'marketplace-shopkeeper-a-test');
    auxiliaryApps.push(shopkeeperApp, otherShopkeeperApp);
    const shopkeeperAuth = getAuth(shopkeeperApp);
    const otherShopkeeperAuth = getAuth(otherShopkeeperApp);
    auxiliaryAuths.push(shopkeeperAuth, otherShopkeeperAuth);
    connectAuthEmulator(shopkeeperAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectAuthEmulator(otherShopkeeperAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
    const shopkeeper = await signInWithEmailAndPassword(
      shopkeeperAuth,
      'owner-xyz@example.test',
      'emulator-shopkeeper-password'
    );
    const otherShopkeeper = await signInWithEmailAndPassword(
      otherShopkeeperAuth,
      'owner-a@example.test',
      'emulator-shopkeeper-password'
    );
    const shopkeeperDatabase = getFirestore(shopkeeperApp, DATABASE_ID);
    const otherShopkeeperDatabase = getFirestore(otherShopkeeperApp, DATABASE_ID);
    connectFirestoreEmulator(shopkeeperDatabase, '127.0.0.1', 8080);
    connectFirestoreEmulator(otherShopkeeperDatabase, '127.0.0.1', 8080);
    const orderRef = doc(shopkeeperDatabase, 'orders', String(first.data.order.id));
    const orderSnapshot = await getDocs(query(
      collection(shopkeeperDatabase, 'orders'),
      where('shopId', '==', 'shop-xyz')
    ));
    expect(orderSnapshot.size).toBe(1);
    const orderData = orderSnapshot.docs[0].data();
    const acceptedAt = new Date().toISOString();
    const acceptedHistory = [
      ...((Array.isArray(orderData.statusHistory) ? orderData.statusHistory : []) as Record<string, unknown>[]),
      { status: 'accepted', timestamp: acceptedAt, actorId: shopkeeper.user.uid, actorRole: 'shopkeeper' },
    ];
    await updateDoc(orderRef, {
      status: 'accepted',
      statusHistory: acceptedHistory,
      updatedAt: acceptedAt,
    });

    const otherOrderRef = doc(otherShopkeeperDatabase, 'orders', String(first.data.order.id));
    await expect(getDocs(query(
      collection(otherShopkeeperDatabase, 'orders'),
      where('shopId', '==', 'shop-xyz')
    ))).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(updateDoc(otherOrderRef, {
      status: 'preparing',
      statusHistory: [...acceptedHistory, {
        status: 'preparing',
        timestamp: new Date().toISOString(),
        actorId: otherShopkeeper.user.uid,
        actorRole: 'shopkeeper',
      }],
      updatedAt: new Date().toISOString(),
    })).rejects.toMatchObject({ code: 'permission-denied' });

    const customerOrder = await getDocFromServer(doc(database, 'orders', String(first.data.order.id)));
    expect(customerOrder.data()?.status).toBe('accepted');
  }, 30_000);
});
