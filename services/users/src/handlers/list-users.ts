import type { APIGatewayProxyResultV2 } from 'aws-lambda';
import { json } from '../lib/http';
import { listUsers } from '../lib/users';

/** GET /users */
export async function handler(): Promise<APIGatewayProxyResultV2> {
  const users = await listUsers();
  return json(200, { users, count: users.length });
}
