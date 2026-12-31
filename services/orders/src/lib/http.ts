import type { APIGatewayProxyResultV2 } from 'aws-lambda';

/** JSON レスポンスを返す */
export function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}
