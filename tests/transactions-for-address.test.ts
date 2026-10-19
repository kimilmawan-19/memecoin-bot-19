import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PUMP_PROGRAM } from '../src/discovery/parse-transaction.ts';
import { HeliusReadOnlyClient } from '../src/providers/solana/helius-readonly.ts';

test('Helius transactionsForAddress sends a finalized full-history query without putting the key in the body', async () => {
  const apiKey = 'local-test-key';
  let requestBody: unknown = null;
  let requestHost = '';
  let requestKey = '';
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? new URL(input.url) :
      input instanceof URL ? new URL(input.href) : new URL(input);
    requestHost = url.hostname;
    requestKey = url.searchParams.get('api-key') ?? '';
    requestBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { data: [{ slot: 12 }], paginationToken: null }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = new HeliusReadOnlyClient(apiKey, fetcher as typeof fetch);
  const page = await client.transactionsForAddress(PUMP_PROGRAM, 10, 20, 500);

  assert.equal(requestHost, 'mainnet.helius-rpc.com');
  assert.equal(requestKey, apiKey);
  assert.equal(JSON.stringify(requestBody).includes(apiKey), false);
  assert.deepEqual(page, { data: [{ slot: 12 }], paginationToken: null });
  assert.deepEqual(requestBody, {
    jsonrpc: '2.0',
    id: 1,
    method: 'getTransactionsForAddress',
    params: [PUMP_PROGRAM, {
      transactionDetails: 'full',
      encoding: 'jsonParsed',
      maxSupportedTransactionVersion: 1,
      commitment: 'finalized',
      sortOrder: 'asc',
      limit: 500,
      filters: { slot: { gte: 10, lte: 20 }, status: 'succeeded' }
    }]
  });

  await client.transactionsForAddress(PUMP_PROGRAM, 10, 20, 500, 'cursor:7');
  const secondBody = requestBody as unknown as { params: [string, Record<string, unknown>] };
  assert.equal(secondBody.params[1].paginationToken, 'cursor:7');
});

test('Helius transactionsForAddress rejects malformed pages and query bounds', async () => {
  const fetcher = async (): Promise<Response> => new Response(JSON.stringify({
    jsonrpc: '2.0', id: 1, result: { data: 'not-an-array', paginationToken: null }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const client = new HeliusReadOnlyClient('local-test-key', fetcher as typeof fetch);
  await assert.rejects(
    client.transactionsForAddress(PUMP_PROGRAM, 10, 20),
    /Invalid transactions-for-address page/
  );
  await assert.rejects(
    client.transactionsForAddress('11111111111111111111111111111111', 10, 20),
    /Invalid transactions-for-address query/
  );
  await assert.rejects(
    client.transactionsForAddress(PUMP_PROGRAM, 20, 10),
    /Invalid transactions-for-address query/
  );
  await assert.rejects(
    client.transactionsForAddress(PUMP_PROGRAM, 10, 20, 500, 'bad token'),
    /Invalid transactions-for-address query/
  );
});
