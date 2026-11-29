/**
 * NearBasket - Atomic Order Processing & Inventory Transaction Service
 * 
 * Implements Phase 8:
 * - Server/Transaction-side price validation (prevents client-tampered prices)
 * - Atomic stock deduction via Firestore runTransaction
 * - Concurrency protection against overselling and negative inventory
 * - Strict single-shop verification
 * - Seamless sync with Shopkeeper ERP inventory
 */

import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  type DocumentData,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { app, auth, db, isFirebaseConfigured } from '../../../lib/firebase';
import { dbStore } from '../db/store';
import { buildMarketplaceInvoice, getMarketplaceInvoiceBlockReason } from './marketplaceInvoice';
import { MinorUnits, Order, OrderItemSnapshot, PaymentMethod, UserAddress, UserRole, OrderStatus } from '../../types';
import {
  canTransitionOrder,
} from '../../utils/formatters';
import { adjustMarketplaceCompletedPurchaseAmount } from '../../utils/marketplaceCustomers';
import { assertFirebaseReachable } from '../../../lib/firebaseConnectivity';
import { canArchiveShopOrder } from '../../utils/orderArchival';
import { normalizeFirestoreDate, normalizeOrderStatus, normalizePaymentStatus } from '../../utils/orderNormalization';

export interface PlaceOrderInput {
  customerId: string;
  idempotencyKey: string;
  customerName: string;
  customerPhone: string;
  shopId: string;
  items: { listingId: string; productId: string; quantity: number }[];
  deliveryAddress: UserAddress;
  paymentMethod: PaymentMethod;
  notes?: string;
}

export interface OrderPlacementResult {
  success: boolean;
  order: Order;
  transactionId?: string;
}

interface PlaceMarketplaceOrderRequest {
  idempotencyKey: string;
  selectedShopId: string;
  items: { listingId: string; productId: string; quantity: number }[];
  deliveryAddress: UserAddress;
  paymentMethod: PaymentMethod;
  notes?: string;
}

const marketplaceFunctions = getFunctions(app, 'us-central1');

export type CustomerShopOrderCursor = QueryDocumentSnapshot<DocumentData>;

export async function getCustomerShopOrderPage(
  shopId: string,
  customerId: string,
  cursor?: CustomerShopOrderCursor | null,
  pageSize = 25
): Promise<{ orders: Order[]; nextCursor: CustomerShopOrderCursor | null }> {
  if (!isFirebaseConfigured || !shopId || !customerId) {
    throw new Error('Order history requires a shop and customer account.');
  }
  const constraints = [
    where('shopId', '==', shopId),
    where('customerId', '==', customerId),
    orderBy('createdAt', 'desc'),
    ...(cursor ? [startAfter(cursor)] : []),
    limit(pageSize),
  ];
  const snapshot = await getDocs(query(collection(db, 'orders'), ...constraints));
  const orders = snapshot.docs.map((item) =>
    orderFromFirestore(item.id, item.data() as Record<string, unknown>)
  );
  return {
    orders,
    nextCursor: snapshot.docs.length === pageSize
      ? snapshot.docs[snapshot.docs.length - 1]
      : null,
  };
}

function orderFromFirestore(id: string, data: Record<string, unknown>): Order {
  const rawItems = Array.isArray(data.items) ? data.items as Record<string, unknown>[] : [];
  const items: OrderItemSnapshot[] = rawItems.map((item, index) => {
    const quantity = Number(item.quantity ?? 0);
    const unitPrice = Number(item.unitPrice ?? 0);
    return {
      id: String(item.id ?? `item_${index + 1}`),
      productId: String(item.productId ?? ''),
      productName: String(item.productName ?? 'Product'),
      unit: String(item.unit ?? '1 unit'),
      quantity,
      unitPrice,
      subtotal: Number(item.subtotal ?? item.totalPrice ?? unitPrice * quantity),
      gstRate: Number(item.gstRate ?? 0),
      gstAmount: Number(item.gstAmount ?? 0),
      imageUrl: String(item.imageUrl ?? ''),
    };
  });
  const createdAt = normalizeFirestoreDate(data.createdAt);
  const shopId = String(data.shopId ?? '');
  const shopName = String(data.shopName ?? 'Neighborhood Store');
  const shopPhone = String(data.shopPhone ?? '');
  const rawAddress = data.deliveryAddress as Partial<UserAddress> | undefined;
  const deliveryAddress: UserAddress = {
    id: String(rawAddress?.id ?? ''),
    userId: String(rawAddress?.userId ?? data.customerId ?? ''),
    label: String(rawAddress?.label ?? 'Delivery address'),
    recipientName: String(rawAddress?.recipientName ?? data.customerName ?? ''),
    phoneNumber: String(rawAddress?.phoneNumber ?? data.customerPhone ?? ''),
    streetAddress: String(rawAddress?.streetAddress ?? ''),
    locality: String(rawAddress?.locality ?? ''),
    landmark: rawAddress?.landmark,
    city: String(rawAddress?.city ?? ''),
    pincode: String(rawAddress?.pincode ?? ''),
    coordinates: rawAddress?.coordinates,
    mapsLink: rawAddress?.mapsLink,
    isDefault: Boolean(rawAddress?.isDefault),
  };
  const rawDelivery = data.delivery as Partial<Order['delivery']> | undefined;
  const rawShopAddress = data.shopAddress;
  const shopAddress = typeof rawShopAddress === 'string'
    ? rawShopAddress
    : rawShopAddress && typeof rawShopAddress === 'object'
      ? Object.values(rawShopAddress as Record<string, unknown>).filter(Boolean).join(', ')
      : '';
  const subtotal = Number(data.subtotal ?? data.itemTotal ?? items.reduce((sum, item) => sum + item.subtotal, 0));
  const gstBreakup = data.gstBreakup as { totalTax?: number } | undefined;

  return {
    id,
    orderNumber: String(data.orderNumber ?? id),
    customerId: String(data.customerId ?? ''),
    customerName: String(data.customerName ?? 'Customer'),
    customerPhone: String(data.customerPhone ?? ''),
    customerEmail: String(data.customerEmail ?? ''),
    shopId,
    shopName,
    selectedShopId: String(data.selectedShopId ?? shopId),
    selectedShopName: String(data.selectedShopName ?? shopName),
    shopkeeperId: typeof data.shopkeeperId === 'string' ? data.shopkeeperId : undefined,
    shopAddress,
    shopPhone,
    deliveryAddress,
    items,
    itemCount: Number(data.itemCount ?? items.reduce((sum, item) => sum + item.quantity, 0)),
    subtotal,
    deliveryCharge: Number(data.deliveryCharge ?? 0),
    gstTotal: Number(data.gstTotal ?? gstBreakup?.totalTax ?? items.reduce((sum, item) => sum + item.gstAmount, 0)),
    platformCommission: Number(data.platformCommission ?? 0),
    totalAmount: Number(data.totalAmount ?? 0),
    status: normalizeOrderStatus(data.status || 'pending_confirmation'),
    paymentMethod: (data.paymentMethod as PaymentMethod) ?? 'cash_on_delivery',
    paymentStatus: normalizePaymentStatus(data.paymentStatus),
    refundAmount: typeof data.refundAmount === 'number' ? data.refundAmount : undefined,
    shopArchived: data.shopArchived === true,
    statusHistory: Array.isArray(data.statusHistory) ? data.statusHistory.map((entry) => {
      const item = entry as Record<string, unknown>;
      return { ...item, status: normalizeOrderStatus(item.status), timestamp: normalizeFirestoreDate(item.timestamp, createdAt) };
    }) as Order['statusHistory'] : [],
    delivery: {
      orderId: String(rawDelivery?.orderId ?? id),
      shopId: String(rawDelivery?.shopId ?? shopId),
      deliveryAgentName: String(rawDelivery?.deliveryAgentName ?? `${shopName} Staff`),
      deliveryAgentPhone: String(rawDelivery?.deliveryAgentPhone ?? shopPhone),
      assignedAt: normalizeFirestoreDate(rawDelivery?.assignedAt, createdAt),
      dispatchedAt: rawDelivery?.dispatchedAt ? normalizeFirestoreDate(rawDelivery.dispatchedAt) : undefined,
      deliveredAt: rawDelivery?.deliveredAt ? normalizeFirestoreDate(rawDelivery.deliveredAt) : undefined,
      otpCode: String(rawDelivery?.otpCode ?? data.verificationOTP ?? ''),
      otpVerified: Boolean(rawDelivery?.otpVerified),
      notes: rawDelivery?.notes,
    },
    invoice: data.invoice as Order['invoice'],
    externalBillPilotOrderId: data.externalBillPilotOrderId as string | undefined,
    idempotencySignature: typeof data.idempotencySignature === 'string' ? data.idempotencySignature : undefined,
    invoiceIssue: typeof data.invoiceIssue === 'string' ? data.invoiceIssue : undefined,
    estimatedDeliveryTime: String(data.estimatedDeliveryTime ?? ''),
    createdAt,
    updatedAt: normalizeFirestoreDate(data.updatedAt, createdAt),
  };
}

export async function archiveClosedOrderForShop(
  orderId: string,
  shopId: string,
  ownerId: string
): Promise<void> {
  if (!isFirebaseConfigured) {
    throw new Error('Order archival requires marketplace cloud sync.');
  }
  if (!shopId || !orderId || auth.currentUser?.uid !== ownerId) {
    throw new Error('The signed-in shopkeeper does not match this order action.');
  }

  await assertFirebaseReachable();
  const orderRef = doc(db, 'orders', orderId);
  const shopRef = doc(db, 'shops', shopId);
  let archivedOrder: Order | null = null;
  await runTransaction(db, async (transaction) => {
    const [orderSnapshot, shopSnapshot] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(shopRef),
    ]);
    const isOriginalOwner = shopSnapshot.exists() && shopSnapshot.data().ownerId === ownerId;
    let isLinkedApprovedShopkeeper = false;
    if (!isOriginalOwner) {
      const userSnapshot = await transaction.get(doc(db, 'users', ownerId));
      const userData = userSnapshot.exists() ? userSnapshot.data() : null;
      isLinkedApprovedShopkeeper = userData?.role === 'shopkeeper'
        && userData?.shopkeeperStatus === 'approved'
        && userData?.shopId === shopId;
    }
    if (!orderSnapshot.exists()) throw new Error('Order not found.');
    if (!shopSnapshot.exists() || (!isOriginalOwner && !isLinkedApprovedShopkeeper) ||
        shopSnapshot.data().verificationStatus !== 'verified') {
      throw new Error('You are not authorized to archive this shop order.');
    }

    const order = orderFromFirestore(orderSnapshot.id, orderSnapshot.data() as Record<string, unknown>);
    if (order.shopId !== shopId) {
      throw new Error('This order does not belong to your shop.');
    }
    if (!canArchiveShopOrder(order)) {
      throw new Error('Only rejected, cancelled, or pending unpaid orders can be archived. Completed marketplace sales are retained.');
    }

    transaction.update(orderRef, {
      shopArchived: true,
      shopArchivedAt: serverTimestamp(),
      shopArchivedBy: ownerId,
    });
    archivedOrder = { ...order, shopArchived: true };
  });
  if (archivedOrder) dbStore.addExternalOrder(archivedOrder);
}

export function subscribeToOrders(
  customerId: string,
  shopId?: string,
  onShopSyncError?: (error: Error) => void,
  onShopOrdersUpdate?: (orders: Order[]) => void
): Unsubscribe {
  if (!isFirebaseConfigured || !customerId) return () => {};

  const unsubscribers: Unsubscribe[] = [];
  const ordersRef = collection(db, 'orders');
  const subscribe = (
    filters: { customerId?: string; shopId?: string },
    onError?: (error: Error) => void,
    onUpdate?: (orders: Order[]) => void
  ) => {
    const [field, value] = filters.shopId
      ? ['shopId', filters.shopId]
      : ['customerId', filters.customerId!];
    const ordersQuery = query(ordersRef, where(field, '==', value));
    unsubscribers.push(onSnapshot(
      ordersQuery,
      (snapshot) => {
        const orders = snapshot.docs
          .map((orderDoc) => orderFromFirestore(
            orderDoc.id,
            orderDoc.data() as Record<string, unknown>
          ))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        dbStore.syncOrdersFromFirestore(orders, filters);
        onUpdate?.(orders);
      },
      (error) => {
        console.error('Firestore order sync failed:', error);
        onError?.(error);
      }
    ));
  };

  try {
    subscribe({ customerId });
    if (shopId && shopId !== customerId) subscribe({ shopId }, onShopSyncError, onShopOrdersUpdate);
  } catch (error) {
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    console.error('Firestore order sync could not start:', error);
    return () => {};
  }

  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}

export async function transitionFirestoreOrderStatus(
  orderId: string,
  targetStatus: OrderStatus,
  actorId: string,
  actorRole: UserRole,
  options: { reason?: string; note?: string; otp?: string } = {}
): Promise<Order> {
  if (!isFirebaseConfigured) {
    throw new Error('Order status updates require marketplace cloud sync.');
  }

  if (auth.currentUser?.uid !== actorId) {
    throw new Error('The signed-in account does not match the requested order action.');
  }

  await assertFirebaseReachable();
  const orderRef = doc(db, 'orders', orderId);
  let result: Order | null = null;
  await runTransaction(db, async (transaction) => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists()) throw new Error('Order not found in marketplace cloud storage.');
    const order = orderFromFirestore(orderSnapshot.id, orderSnapshot.data() as Record<string, unknown>);
    const invoiceRef = doc(db, 'shops', order.shopId, 'marketplaceInvoices', order.id);
    const shopCustomerRef = doc(db, 'shops', order.shopId, 'marketplaceCustomers', order.customerId);
    const registrationRef = doc(db, 'shops', order.shopId, 'private', 'gstRegistration');
    const shouldIssueInvoice = targetStatus === 'accepted';
    const shopCustomerSnapshot = await transaction.get(shopCustomerRef);
    const invoiceSnapshot = shouldIssueInvoice ? await transaction.get(invoiceRef) : null;
    const registrationSnapshot = shouldIssueInvoice ? await transaction.get(registrationRef) : null;

    const isRetryOfAcceptance = shouldIssueInvoice && order.status === 'accepted';
    const transition = canTransitionOrder(order.status, targetStatus, actorRole);
    if (!transition.allowed && !isRetryOfAcceptance) {
      throw new Error(transition.error || 'This order status change is not allowed.');
    }
    if (actorRole === 'customer' && order.customerId !== actorId) {
      throw new Error('You can only update your own order.');
    }
    if (actorRole === 'shopkeeper' && !order.shopId) {
      throw new Error('This order is not linked to a marketplace shop.');
    }
    if (targetStatus === 'delivered' && actorRole === 'shopkeeper' &&
        (!options.otp || order.delivery.otpCode !== options.otp.trim())) {
      throw new Error('Invalid delivery OTP. Ask the customer to confirm the code.');
    }

    const now = new Date().toISOString();
    const updates: Record<string, unknown> = {};
    let invoiceDocumentData: Record<string, unknown> | null = null;
    let updatedOrder: Order = order;
    if (!isRetryOfAcceptance) {
      const statusHistory = [
        ...order.statusHistory,
        {
          status: targetStatus,
          timestamp: now,
          actorId,
          actorRole,
          ...(options.reason ? { reason: options.reason } : {}),
          ...(options.note ? { note: options.note } : {}),
        },
      ];
      Object.assign(updates, { status: targetStatus, statusHistory, updatedAt: now });
      updatedOrder = { ...order, status: targetStatus, statusHistory, updatedAt: now };
    }

    if (shouldIssueInvoice) {
      let invoice = order.invoice;
      if (!invoiceSnapshot?.exists()) {
        const registrationData = registrationSnapshot?.exists() ? registrationSnapshot.data() : null;
        const invoiceBlockReason = getMarketplaceInvoiceBlockReason(order, registrationData);
        if (invoiceBlockReason) {
          Object.assign(updates, { invoiceIssue: invoiceBlockReason });
          updatedOrder = { ...updatedOrder, invoiceIssue: invoiceBlockReason };
        } else {
          const builtInvoice = buildMarketplaceInvoice(order, registrationData, now);
          invoice = builtInvoice.reference;
          invoiceDocumentData = builtInvoice.document;
          Object.assign(updates, { invoice, invoiceIssue: null });
          updatedOrder = { ...updatedOrder, invoice, invoiceIssue: undefined };
        }
      } else {
        invoice = invoiceSnapshot.data() as NonNullable<Order['invoice']>;
        if (!order.invoice) {
          Object.assign(updates, { invoice });
          updatedOrder = { ...updatedOrder, invoice };
        }
      }
    }

    if (targetStatus === 'out_for_delivery' && !isRetryOfAcceptance) {
      const delivery = { ...order.delivery, dispatchedAt: now };
      updates.delivery = delivery;
      updatedOrder = { ...updatedOrder, delivery };
    }
    if (targetStatus === 'delivered') {
      const delivery = { ...order.delivery, deliveredAt: now, otpVerified: true };
      updates.delivery = delivery;
      updatedOrder = { ...updatedOrder, delivery };
      if (order.paymentMethod === 'cash_on_delivery') {
        updates.paymentStatus = 'completed';
        updatedOrder = { ...updatedOrder, paymentStatus: 'completed' };
      }
    }
    if ((actorRole === 'shopkeeper' || actorRole === 'customer') &&
        (targetStatus === 'cancelled' || targetStatus === 'rejected') &&
        order.paymentStatus === 'authorized') {
      updates.paymentStatus = 'refunded';
      updatedOrder = { ...updatedOrder, paymentStatus: 'refunded' };
    }
    if (targetStatus === 'refunded') {
      updates.paymentStatus = 'refunded';
      updatedOrder = { ...updatedOrder, paymentStatus: 'refunded' };
    }

    const restoreStock = (actorRole === 'shopkeeper' || actorRole === 'customer') &&
      (targetStatus === 'cancelled' || targetStatus === 'rejected');
    const productEntries = restoreStock
      ? Array.from(order.items.reduce((map, item) => {
          map.set(item.productId, (map.get(item.productId) || 0) + item.quantity);
          return map;
        }, new Map<string, number>()), ([productId, quantity]) => ({
          ref: doc(db, 'products', productId),
          quantity,
        }))
      : [];
    const productSnapshots = await Promise.all(productEntries.map(({ ref }) => transaction.get(ref)));
    const rawOrderItems = Array.isArray(orderSnapshot.data()?.items)
      ? orderSnapshot.data()!.items as Record<string, unknown>[]
      : [];
    const stockRestoration = Object.fromEntries(productEntries.map(({ ref, quantity }) => {
      const matchingItems = rawOrderItems.filter((item) => String(item.productId ?? '') === ref.id);
      if (matchingItems.length !== 1) {
        throw new Error('This order has duplicate product lines that cannot be safely restored automatically.');
      }
      return [ref.id, { quantity, item: matchingItems[0] }];
    }));
    if (restoreStock && productEntries.length > 0) {
      updates.stockRestoration = stockRestoration;
      updatedOrder = { ...updatedOrder, stockRestoration } as Order;
    }
    if (invoiceDocumentData) transaction.set(invoiceRef, invoiceDocumentData);
    if (Object.keys(updates).length) transaction.update(orderRef, updates);
    if (shopCustomerSnapshot.exists()) {
      const currentCompletedAmount = Number(shopCustomerSnapshot.data().completedPurchaseAmount ?? 0);
      const completedPurchaseAmount = adjustMarketplaceCompletedPurchaseAmount(
        currentCompletedAmount,
        order,
        updatedOrder
      );
      if (completedPurchaseAmount !== currentCompletedAmount) {
        transaction.update(shopCustomerRef, {
          completedPurchaseAmount,
          metricsUpdatedOrderId: order.id,
        });
      }
    }
    productSnapshots.forEach((snapshot, index) => {
      if (!snapshot.exists()) return;
      const ref = productEntries[index].ref;
      const stock = Number(snapshot.data().stockQuantity ?? 0) + productEntries[index].quantity;
      transaction.update(ref, {
        stockQuantity: stock,
        isAvailable: stock > 0,
        updatedAt: now,
        stockRestoreOrderId: order.id,
      });
    });
    result = updatedOrder;
  });

  if (!result) throw new Error('Order update did not produce a result.');
  dbStore.addExternalOrder(result);
  return result;
}

export async function processAtomicOrder(input: PlaceOrderInput): Promise<OrderPlacementResult> {
  if (!input.items || input.items.length === 0) {
    throw new Error('Cannot place an empty order.');
  }
  if (!isFirebaseConfigured) {
    throw new Error('Online ordering is unavailable because marketplace cloud sync is not configured.');
  }
  if (!auth.currentUser || auth.currentUser.uid !== input.customerId) {
    throw new Error('Sign in with the customer account that is placing this order.');
  }

  const placeOrder = httpsCallable<PlaceMarketplaceOrderRequest, OrderPlacementResult>(
    marketplaceFunctions,
    'placeMarketplaceOrder'
  );
  const response = await placeOrder({
    idempotencyKey: input.idempotencyKey,
    selectedShopId: input.shopId,
    items: input.items,
    deliveryAddress: input.deliveryAddress,
    paymentMethod: input.paymentMethod,
    notes: input.notes,
  });
  if (!response.data.success || !response.data.order?.id) {
    throw new Error('The marketplace did not confirm the order. Please retry with the same checkout session.');
  }
  dbStore.addExternalOrder(response.data.order);
  return response.data;
}
