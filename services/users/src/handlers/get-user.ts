import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { json } from '../lib/http';
import { findUser } from '../lib/users';

/** GET /users/{id} */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const id = event.pathParameters?.id;
  if (!id) return json(400, { message: 'id is required' });

  const user = await findUser(id);
  return user ? json(200, user) : json(404, { message: `user ${id} not found` });
}
