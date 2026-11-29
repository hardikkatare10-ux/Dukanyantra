export interface RequestedOrderItem {
  productId: string;
  quantity: number;
}

export interface ShopRoutingData {
  id: string;
  name: string;
  ownerId: string;
}

export interface OrderRoute {
  shopId: string;
  selectedShopId: string;
  shopName: string;
  selectedShopName: string;
  shopkeeperId: string;
}

export function normalizeRequestedItems(items: unknown): RequestedOrderItem[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    throw new Error('Choose between 1 and 30 products for one shop order.');
  }

  const quantities = new Map<string, number>();
  for (const rawItem of items) {
    if (typeof rawItem !== 'object' || rawItem === null) {
      throw new Error('Order items must include a product and quantity.');
    }

    const item = rawItem as Record<string, unknown>;
    const productId = typeof item.productId === 'string' && item.productId.trim()
      ? item.productId.trim()
      : typeof item.listingId === 'string'
        ? item.listingId.trim()
        : '';
    const quantity = item.quantity;
    if (!productId || productId.includes('/') || !Number.isSafeInteger(quantity) || Number(quantity) < 1) {
      throw new Error('Each product must have a valid ID and a positive whole-number quantity.');
    }
    if (Number(quantity) > 100) {
      throw new Error('A maximum of 100 units may be ordered per product.');
    }

    const combined = (quantities.get(productId) || 0) + Number(quantity);
    if (combined > 100) {
      throw new Error('A maximum of 100 units may be ordered per product.');
    }
    quantities.set(productId, combined);
  }

  return Array.from(quantities, ([productId, quantity]) => ({ productId, quantity }));
}

export function resolveOrderRoute(selectedShopId: string, shop: ShopRoutingData): OrderRoute {
  if (!selectedShopId || shop.id !== selectedShopId || !shop.ownerId) {
    throw new Error('The selected shop could not be verified.');
  }
  const shopName = shop.name.trim();
  return {
    shopId: selectedShopId,
    selectedShopId,
    shopName,
    selectedShopName: shopName,
    shopkeeperId: shop.ownerId,
  };
}
