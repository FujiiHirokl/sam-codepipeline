import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { handler as getUser } from '../src/handlers/get-user';
import { handler as health } from '../src/handlers/health';
import { handler as listUsers } from '../src/handlers/list-users';

const event = (pathParameters?: Record<string, string>) =>
  ({ pathParameters }) as unknown as APIGatewayProxyEventV2;

describe('users API', () => {
  it('GET /users は一覧を返す', async () => {
    const res = await listUsers();
    expect(res).toMatchObject({ statusCode: 200 });
    const body = JSON.parse((res as { body: string }).body);
    expect(body.users).toHaveLength(2);
    expect(body.count).toBe(2);
  });

  it('GET /users/{id} は該当ユーザーを返す', async () => {
    const res = await getUser(event({ id: '1' }));
    expect(res).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ id: '1', name: 'Alice' }),
    });
  });

  it('存在しない id は 404', async () => {
    expect(await getUser(event({ id: '999' }))).toMatchObject({
      statusCode: 404,
      body: JSON.stringify({ message: 'user 999 not found' }),
    });
  });

  it('id がなければ 400', async () => {
    expect(await getUser(event())).toMatchObject({ statusCode: 400 });
  });

  it('GET /health は ok を返す', async () => {
    expect(await health()).toMatchObject({ statusCode: 200, body: '{"status":"ok"}' });
  });
});
