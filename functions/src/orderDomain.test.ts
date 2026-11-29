import { describe, expect, it } from 'vitest';
import { normalizeRequestedItems, resolveOrderRoute } from './orderDomain';

describe('shop-specific order routing', () => {
  const shops = ['A', 'B', 'C', 'D', 'XYZ'].map((name) => ({
    id: `shop-${name.toLowerCase()}`,
    name: `Shop ${name}`,
    ownerId: `owner-${name.toLowerCase()}`,
  }));

  it('routes an order by the selected unique shop ID, not its display name', () => {
    const route = resolveOrderRoute('shop-xyz', shops[4]);

    expect(route).toEqual({
      shopId: 'shop-xyz',
      selectedShopId: 'shop-xyz',
      shopName: 'Shop XYZ',
      selectedShopName: 'Shop XYZ',
      shopkeeperId: 'owner-xyz',
    });
    expect(shops.filter((shop) => shop.id === route.shopId)).toHaveLength(1);
    expect(shops.filter((shop) => shop.ownerId === route.shopkeeperId)).toHaveLength(1);
  });

  it('rejects a shop record that does not match the selected shop ID', () => {
    expect(() => resolveOrderRoute('shop-xyz', shops[0])).toThrow('selected shop could not be verified');
  });

  it('aggregates duplicate product lines before stock is reserved', () => {
    expect(normalizeRequestedItems([
      { productId: 'milk', quantity: 2 },
      { listingId: 'milk', quantity: 3 },
    ])).toEqual([{ productId: 'milk', quantity: 5 }]);
  });

  it('rejects invalid quantities and path-like product IDs', () => {
    expect(() => normalizeRequestedItems([{ productId: 'milk', quantity: 0 }])).toThrow();
    expect(() => normalizeRequestedItems([{ productId: 'shops/other', quantity: 1 }])).toThrow();
  });
});
