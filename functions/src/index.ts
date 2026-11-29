import { createHash, randomInt } from 'node:crypto';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { normalizeRequestedItems, resolveOrderRoute } from './orderDomain';

const FIRESTORE_DATABASE_ID = 'ai-studio-billpilotlocal-dad7381c-d4aa-45bc-835d-56f017beeec8';
const app = getApps()[0] || initializeApp();
const db = getFirestore(app, FIRESTORE_DATABASE_ID);

interface DeliveryAddress {
  id: string;
  userId: string;
  label: string;
  recipientName: string;
  phoneNumber: string;
  streetAddress: string;
  locality: string;
  landmark?: string;
  city: string;
  state?: string;
  pincode: string;
  coordinates: { latitude: number; longitude: number };
  mapsLink?: string;
  isDefault: boolean;
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new HttpsError('invalid-argument', `A valid ${field} is required.`);
  }
  return value.trim();
}

function validateAddress(value: unknown, uid: string): DeliveryAddress {
  if (typeof value !== 'object' || value === null) {
    throw new HttpsError('invalid-argument', 'A delivery address is required.');
  }
  const address = value as Record<string, unknown>;
  const coordinates = address.coordinates as Record<string, unknown> | undefined;
  const latitude = Number(coordinates?.latitude);
  const longitude = Number(coordinates?.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new HttpsError('invalid-argument', 'A valid map pin is required for delivery.');
  }

  return {
    id: typeof address.id === 'string' ? address.id.slice(0, 128) : '',
    userId: uid,
    label: typeof address.label === 'string' ? address.label.slice(0, 40) : 'Delivery address',
    recipientName: requiredText(address.recipientName, 'recipient name', 120),
    phoneNumber: requiredText(address.phoneNumber, 'delivery phone number', 40),
    streetAddress: requiredText(address.streetAddress, 'street address', 240),
    locality: requiredText(address.locality, 'locality', 120),
    ...(typeof address.landmark === 'string' && address.landmark.trim()
      ? { landmark: address.landmark.trim().slice(0, 160) }
      : {}),
    city: requiredText(address.city, 'city', 120),
    ...(typeof address.state === 'string' && address.state.trim()
      ? { state: address.state.trim().slice(0, 120) }
      : {}),
    pincode: requiredText(address.pincode, 'postal code', 20),
    coordinates: { latitude, longitude },
    ...(typeof address.mapsLink === 'string' && address.mapsLink.startsWith('https://')
      ? { mapsLink: address.mapsLink.slice(0, 500) }
      : {}),
    isDefault: address.isDefault === true,
  };
}

function distanceKm(
  first: { latitude: number; longitude: number },
  second: { latitude: number; longitude: number }
): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latDelta = radians(second.latitude - first.latitude);
  const lonDelta = radians(second.longitude - first.longitude);
  const value = Math.sin(latDelta / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude))
    * Math.sin(lonDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function signatureFor(
  uid: string,
  shopId: string,
  paymentMethod: string,
  address: DeliveryAddress,
  items: { productId: string; quantity: number }[],
  notes: string
): string {
  return JSON.stringify({
    customerId: uid,
    selectedShopId: shopId,
    paymentMethod,
    notes,
    deliveryAddress: {
      recipientName: address.recipientName,
      phoneNumber: address.phoneNumber,
      streetAddress: address.streetAddress,
      locality: address.locality,
      landmark: address.landmark || '',
      city: address.city,
      state: address.state || '',
      pincode: address.pincode,
      coordinates: address.coordinates,
    },
    items: [...items].sort((a, b) => a.productId.localeCompare(b.productId)),
  });
}

export const placeMarketplaceOrder = onCall({ region: 'us-central1' }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Sign in with a customer account before placing an order.');
  }
  if (typeof request.data !== 'object' || request.data === null) {
    throw new HttpsError('invalid-argument', 'Order details are required.');
  }

  const input = request.data as Record<string, unknown>;
  if (typeof input.idempotencyKey !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(input.idempotencyKey)) {
    throw new HttpsError('invalid-argument', 'A valid order submission key is required.');
  }
  if (input.paymentMethod !== 'cash_on_delivery') {
    throw new HttpsError('failed-precondition', 'Only cash on delivery is currently available.');
  }

  let items: { productId: string; quantity: number }[];
  try {
    items = normalizeRequestedItems(input.items);
  } catch (error) {
    throw new HttpsError('invalid-argument', error instanceof Error ? error.message : 'Order items are invalid.');
  }
  const selectedShopId = requiredText(input.selectedShopId, 'selected shop', 150);
  if (selectedShopId.includes('/')) {
    throw new HttpsError('invalid-argument', 'The selected shop ID is invalid.');
  }
  const deliveryAddress = validateAddress(input.deliveryAddress, uid);
  const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 500) : '';
  const signature = signatureFor(uid, selectedShopId, 'cash_on_delivery', deliveryAddress, items, notes);
  const signatureHash = createHash('sha256').update(signature).digest('hex');
  const orderId = `ord_${createHash('sha256').update(`${uid}:${input.idempotencyKey}`).digest('hex').slice(0, 40)}`;
  const orderRef = db.collection('orders').doc(orderId);
  const shopRef = db.collection('shops').doc(selectedShopId);
  const customerRef = db.collection('users').doc(uid);
  const shopCustomerRef = shopRef.collection('marketplaceCustomers').doc(uid);

  return db.runTransaction(async (transaction) => {
    const existingOrder = await transaction.get(orderRef);
    if (existingOrder.exists) {
      if (existingOrder.get('customerId') !== uid ||
          existingOrder.get('selectedShopId') !== selectedShopId ||
          existingOrder.get('idempotencySignature') !== signatureHash) {
        throw new HttpsError('already-exists', 'This order submission key was already used for different details.');
      }
      return { success: true, order: existingOrder.data() };
    }

    const [shopSnapshot, customerSnapshot, shopCustomerSnapshot] = await Promise.all([
      transaction.get(shopRef),
      transaction.get(customerRef),
      transaction.get(shopCustomerRef),
    ]);
    if (!shopSnapshot.exists) {
      throw new HttpsError('not-found', 'The selected shop no longer exists.');
    }
    if (!customerSnapshot.exists || customerSnapshot.get('role') !== 'customer') {
      throw new HttpsError('permission-denied', 'Only an authenticated customer account can place marketplace orders.');
    }

    const shop = shopSnapshot.data()!;
    if (shop.verificationStatus !== 'verified' || shop.deliverySettings?.isAcceptingOrders === false) {
      throw new HttpsError('failed-precondition', 'The selected shop is not currently accepting orders.');
    }
    if (shop.deliverySettings?.isDeliveryAvailable === false) {
      throw new HttpsError('failed-precondition', 'The selected shop is not offering delivery.');
    }
    if (!shop.ownerId || typeof shop.ownerId !== 'string') {
      throw new HttpsError('failed-precondition', 'The selected shop has no assigned shopkeeper account.');
    }
    const shopkeeperSnapshot = await transaction.get(db.collection('users').doc(shop.ownerId));
    if (!shopkeeperSnapshot.exists ||
        shopkeeperSnapshot.get('role') !== 'shopkeeper' ||
        shopkeeperSnapshot.get('shopkeeperStatus') !== 'approved' ||
        shopkeeperSnapshot.get('shopId') !== selectedShopId) {
      throw new HttpsError('failed-precondition', 'The selected shop has no approved shopkeeper assigned to it.');
    }
    const route = resolveOrderRoute(selectedShopId, {
      id: shopSnapshot.id,
      name: String(shop.name || ''),
      ownerId: String(shop.ownerId),
    });

    const shopCoordinates = shop.address?.coordinates;
    if (!shopCoordinates ||
        !Number.isFinite(Number(shopCoordinates.latitude)) ||
        Number(shopCoordinates.latitude) < -90 ||
        Number(shopCoordinates.latitude) > 90 ||
        !Number.isFinite(Number(shopCoordinates.longitude)) ||
        Number(shopCoordinates.longitude) < -180 ||
        Number(shopCoordinates.longitude) > 180) {
      throw new HttpsError('failed-precondition', 'The selected shop has not configured a delivery location.');
    }
    const radiusKm = Math.min(Number(shop.deliverySettings?.serviceRadiusKm) || 10, 10);
    if (radiusKm <= 0) {
      throw new HttpsError('failed-precondition', 'The selected shop has an invalid delivery radius.');
    }
    if (distanceKm(
      { latitude: Number(shopCoordinates.latitude), longitude: Number(shopCoordinates.longitude) },
      deliveryAddress.coordinates
    ) > radiusKm) {
      throw new HttpsError('failed-precondition', `Delivery is available only within ${radiusKm} km of this shop.`);
    }

    const productRefs = items.map((item) => db.collection('products').doc(item.productId));
    const productSnapshots = await Promise.all(productRefs.map((ref) => transaction.get(ref)));
    let subtotal = 0;
    let gstTotal = 0;
    const orderItems = items.map((item, index) => {
      const productSnapshot = productSnapshots[index];
      if (!productSnapshot.exists) {
        throw new HttpsError('failed-precondition', 'A product in your cart is no longer available.');
      }
      const product = productSnapshot.data()!;
      if (product.shopId !== selectedShopId) {
        throw new HttpsError('permission-denied', 'Every item must belong to the selected shop.');
      }
      if (product.isVisible === false || product.isAvailable === false) {
        throw new HttpsError('failed-precondition', `${product.name || 'A product'} is not available.`);
      }
      const stock = Number(product.stockQuantity);
      if (!Number.isSafeInteger(stock) || stock < item.quantity) {
        throw new HttpsError('failed-precondition', `Insufficient stock for "${product.name || 'a product'}".`);
      }
      const basePrice = Number(product.shopPrice);
      const salePrice = Number(product.salePrice);
      const unitPrice = salePrice > 0 ? salePrice : basePrice;
      const gstRate = Number(product.standardGSTRate);
      if (!Number.isSafeInteger(unitPrice) || unitPrice < 0 ||
          !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100) {
        throw new HttpsError('failed-precondition', `${product.name || 'A product'} has invalid pricing or tax data.`);
      }
      const lineTotal = unitPrice * item.quantity;
      if (!Number.isSafeInteger(lineTotal)) {
        throw new HttpsError('failed-precondition', `${product.name || 'A product'} has an invalid order value.`);
      }
      const gstAmount = Math.round((lineTotal * gstRate) / (100 + gstRate));
      subtotal += lineTotal;
      gstTotal += gstAmount;
      if (!Number.isSafeInteger(subtotal) || !Number.isSafeInteger(gstTotal)) {
        throw new HttpsError('failed-precondition', 'The order total exceeds the supported amount.');
      }
      return {
        id: `item_${index + 1}`,
        productId: productSnapshot.id,
        productName: String(product.name || 'Product'),
        unit: String(product.unit || '1 unit'),
        quantity: item.quantity,
        unitPrice,
        subtotal: lineTotal,
        gstRate,
        gstAmount,
        imageUrl: String(product.imageUrl || ''),
      };
    });

    const deliverySettings = shop.deliverySettings || {};
    const minimumOrderValue = Number(deliverySettings.minOrderValue || 0);
    const baseDelivery = Number(deliverySettings.baseDeliveryCharge ?? 3000);
    const freeDeliveryThreshold = Number(deliverySettings.freeDeliveryThreshold ?? 50000);
    if (!Number.isSafeInteger(minimumOrderValue) || minimumOrderValue < 0 ||
        !Number.isSafeInteger(baseDelivery) || baseDelivery < 0 ||
        !Number.isSafeInteger(freeDeliveryThreshold) || freeDeliveryThreshold < 0) {
      throw new HttpsError('failed-precondition', 'The selected shop has invalid delivery pricing settings.');
    }
    if (subtotal < minimumOrderValue) {
      throw new HttpsError('failed-precondition', `The minimum order value is ₹${minimumOrderValue / 100}.`);
    }
    const deliveryCharge = subtotal >= freeDeliveryThreshold ? 0 : baseDelivery;
    const now = new Date().toISOString();
    const customer = customerSnapshot.data()!;
    const shopAddress = shop.address;
    const shopAddressText = typeof shopAddress === 'string'
      ? shopAddress
      : [shopAddress?.street, shopAddress?.locality, shopAddress?.city, shopAddress?.pincode]
        .filter(Boolean)
        .join(', ');
    const totalAmount = subtotal + deliveryCharge;
    if (!Number.isSafeInteger(totalAmount)) {
      throw new HttpsError('failed-precondition', 'The order total exceeds the supported amount.');
    }
    const order = {
      id: orderId,
      orderNumber: `NB-${orderId.slice(-8).toUpperCase()}`,
      customerId: uid,
      customerName: String(customer.name || deliveryAddress.recipientName),
      customerPhone: String(customer.phone || deliveryAddress.phoneNumber),
      customerEmail: String(customer.email || request.auth?.token.email || ''),
      ...route,
      shopPhone: String(shop.phone || ''),
      shopAddress: shopAddressText,
      deliveryAddress,
      items: orderItems,
      itemCount: orderItems.reduce((sum, item) => sum + item.quantity, 0),
      subtotal,
      deliveryCharge,
      gstTotal,
      platformCommission: Math.round(subtotal * 5 / 100),
      totalAmount,
      status: 'pending_confirmation',
      paymentMethod: 'cash_on_delivery',
      paymentStatus: 'pending',
      idempotencySignature: signatureHash,
      statusHistory: [{
        status: 'pending_confirmation',
        timestamp: now,
        actorId: uid,
        actorRole: 'customer',
        note: 'Order placed by customer via NearBasket marketplace checkout.',
      }],
      delivery: {
        orderId,
        shopId: selectedShopId,
        deliveryAgentName: `${route.shopName} Staff`,
        deliveryAgentPhone: String(shop.phone || ''),
        assignedAt: now,
        otpCode: String(randomInt(1000, 10000)),
        otpVerified: false,
      },
      createdAt: now,
      updatedAt: now,
      estimatedDeliveryTime: new Date(Date.now() + 35 * 60 * 1000).toISOString(),
    };

    for (let index = 0; index < productSnapshots.length; index += 1) {
      const product = productSnapshots[index].data()!;
      const newStock = Number(product.stockQuantity) - items[index].quantity;
      transaction.update(productRefs[index], {
        stockQuantity: newStock,
        isAvailable: newStock > 0,
        updatedAt: now,
      });
    }
    transaction.create(orderRef, order);
    const existingShopCustomer = shopCustomerSnapshot.exists ? shopCustomerSnapshot.data()! : {};
    transaction.set(shopCustomerRef, {
      customerId: uid,
      customerAccountId: uid,
      shopId: selectedShopId,
      shopkeeperId: route.shopkeeperId,
      name: order.customerName,
      phone: order.customerPhone,
      email: order.customerEmail,
      customerRegisteredAt: String(customer.createdAt || existingShopCustomer.customerRegisteredAt || now),
      source: 'marketplace',
      firstOrderAt: String(existingShopCustomer.firstOrderAt || now),
      lastOrderAt: now,
      lastOrderId: orderId,
      lastDeliveryAddress: deliveryAddress,
      deliveryInstructions: notes,
      totalOrderCount: Number(existingShopCustomer.totalOrderCount || 0) + 1,
      completedPurchaseAmount: Number(existingShopCustomer.completedPurchaseAmount || 0),
      createdAt: String(existingShopCustomer.createdAt || now),
      ...(existingShopCustomer.metricsUpdatedOrderId
        ? { metricsUpdatedOrderId: existingShopCustomer.metricsUpdatedOrderId }
        : {}),
    });
    return { success: true, order };
  });
});
