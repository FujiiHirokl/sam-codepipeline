import { describe, expect, it } from 'vitest';
import { handler as listOrders } from '../src/handlers/list-orders';

describe('orders API', () => {
  it('GET /orders は一覧を返す', async () => {
    expect(await listOrders()).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ orders: [], count: 0 }),
    });
  });
});
