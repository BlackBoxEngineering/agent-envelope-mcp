import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { buildMintDelegate, buildMintRequest, canonicalJSON, contentHash, hexToBytes, mintActionCapability, seedAddress, signAction } from 'agent-envelope-sdk';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, decisionFromReport } from '../src/server.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

function spawnedToolNames(env) {
  return execFileSync(
    process.execPath,
    [
      '-e',
      "import('./src/server.js').then(({createServer})=>console.log(Object.keys(createServer()._registeredTools||{}).sort().join(',')))",
    ],
    {
      cwd: projectRoot,
      env,
      encoding: 'utf8',
    },
  ).trim().split(',').filter(Boolean);
}

test('registers mint tool by default', () => {
  const { AE_TOOLS: _aeTools, ...env } = process.env;
  const names = spawnedToolNames(env);
  assert.ok(names.includes('ae_mint'));
  assert.ok(names.includes('ae_register_delegated_action'));
});

test('AE_TOOLS=readonly omits mint tool', () => {
  const names = spawnedToolNames({ ...process.env, AE_TOOLS: 'readonly' });
  assert.equal(names.includes('ae_mint'), false);
  assert.equal(names.includes('ae_register_delegated_action'), false);
  assert.ok(names.includes('ae_verify_action'));
  assert.ok(names.includes('ae_check_legitimacy'));
});

test('AE_TOOLS=sovereign exposes only offline sovereign verification', () => {
  const names = spawnedToolNames({ ...process.env, AE_TOOLS: 'sovereign' });
  assert.deepEqual(names, [
    'ae_verify_sovereign',
    'ae_verify_sovereign_record',
  ]);
});

test('an explicit unknown or blank mode stops the CLI before it exposes tools', () => {
  for (const mode of ['soverign', '', '   ']) {
    const result = spawnSync(process.execPath, ['bin/agent-envelope-mcp.js'], {
      cwd: projectRoot, env: { ...process.env, AE_TOOLS: mode }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid AE_TOOLS setting/);
    assert.equal(result.stdout, '');
  }
  assert.deepEqual(spawnedToolNames({ ...process.env, AE_TOOLS: ' Read-Only ' }),
    spawnedToolNames({ ...process.env, AE_TOOLS: 'readonly' }));
});

async function connectClient(t) {
  const server = createServer();
  const client = new Client({ name: 'mcp-integration-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function hostedFetch(t, handler) {
  const previousKey = process.env.AE_API_KEY;
  process.env.AE_API_KEY = 'test-api-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.AE_API_KEY;
    else process.env.AE_API_KEY = previousKey;
  });
  return t.mock.method(globalThis, 'fetch', handler);
}

function signedMint(legitimacyRef) {
  const now = new Date().toISOString();
  const seed = n => new Uint8Array(32).fill(n);
  const domainInfo = { type: 'agentenvelope.domainInfo', version: 1, namespace: 'test', domainId: 'cold-room', kind: 'device' };
  const domain = {
    domainInfo, canonicalDomainInfo: canonicalJSON(domainInfo), domainHash: contentHash(domainInfo),
    domainAddress: seedAddress(seed(1)), domainFingerprint: 'ae-domain-test', createdAt: now,
  };
  const delegate = buildMintDelegate(seed(1), {
    domainHash: domain.domainHash, legitimacyRef, allowedOperations: ['read'], allowedResources: ['sensor:1'],
    botPolicy: 'any-signed-bot', actionIndexPolicy: { min: 0, max: 5 }, maxMints: 5, maxUsesPerAction: 1,
    timeWindow: { notBefore: null, notAfter: null }, nonce: '0x' + 'ab'.repeat(32), issuedAt: now,
  });
  const request = buildMintRequest(seed(2), delegate, {
    agentId: 'fridge.reader', operation: 'read', resources: ['sensor:1'], actionIndex: 0, maxUses: 1,
    legitimacyId: legitimacyRef?.legitimacyId,
    timeWindow: delegate.timeWindow, nonce: 'test-mint-1', requestedAt: now,
  });
  const capability = mintActionCapability(seed(3), delegate, request);
  const actionEnvelope = {
    type: 'agentenvelope.actionEnvelope', version: 1, agentId: request.agentId,
    domain: { domainId: domainInfo.domainId, domainHash: domain.domainHash },
    actionIndex: 0, operation: request.operation, resources: request.resources, timeWindow: request.timeWindow,
    decayPolicy: { mode: 'ACTION' }, limits: { maxUses: 1, enforcement: 'external' },
  };
  const record = {
    type: 'agentenvelope.publicActionRecord', version: 1, recordId: 'ae-action-test', ownerUserId: 'test',
    custodyMode: 'remote-mint-delegate', verifierProfile: 'domain-action-envelope', createdAt: now,
    agentId: request.agentId, agentAddress: capability.agentAddress, status: 'active', domain,
    actionEnvelope, canonicalActionEnvelope: canonicalJSON(actionEnvelope), actionEnvelopeHash: contentHash(actionEnvelope), expiry: null,
  };
  const payload = { sensor: 1 };
  const signature = signAction(hexToBytes(capability.actionSeedHex), payload);
  return { delegate, request, record, payload, signature };
}

test('offline MCP verifies SDK-signed records in both supported domain projections', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('offline tool used the network'); });
  const client = await connectClient(t);
  const { record, payload, signature } = signedMint();
  const verify = candidate => client.callTool({ name: 'ae_verify_sovereign_record', arguments: {
    record: candidate, payload, signature, actionIndex: 0, expectedActionEnvelopeHash: record.actionEnvelopeHash,
  } });
  for (const domain of [record.domain, record.actionEnvelope.domain]) {
    assert.equal((await verify({ ...record, domain })).structuredContent.valid, true);
  }
  const rejected = await verify({ ...record, canonicalActionEnvelope: '{}' });
  assert.equal(rejected.structuredContent.valid, false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('hosted mint and registration preserve signed inputs and require matching references', async t => {
  const { delegate, request, record } = signedMint();
  const calls = [];
  hostedFetch(t, async (url, init) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(init.body), key: init.headers['X-Api-Key'] });
    return new Response(JSON.stringify({ statusCode: 200, body: JSON.stringify({ valid: true }) }));
  });
  const client = await connectClient(t);
  const mint = (permit, req) => client.callTool({ name: 'ae_mint', arguments: { delegate: permit, request: req } });
  const invalidScope = buildMintRequest(new Uint8Array(32).fill(2), delegate, { ...request, maxUses: null });
  assert.equal((await mint(delegate, invalidScope)).isError, true);
  assert.equal((await mint({ ...delegate, delegateId: 'ae-delegate-wrong-id' }, request)).isError, true);
  assert.equal(calls.length, 0);
  assert.equal((await mint(delegate, request)).structuredContent.valid, true);
  const register = delegateId => client.callTool({
    name: 'ae_register_delegated_action', arguments: { delegateId, request, record },
  });
  assert.equal((await register('ae-delegate-wrong-id')).isError, true);
  assert.equal((await register(delegate.delegateId)).isError, undefined);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].path.endsWith('/sovereign/mint'));
  assert.ok(calls[1].path.endsWith('/sovereign/agents/register-delegated'));
  assert.ok(calls.every(call => call.key === 'test-api-key'));
  assert.deepEqual(calls[0].body, { delegate, request });
  assert.deepEqual(calls[1].body, { delegateId: delegate.delegateId, request, record });
});

test('a valid signed mint still needs hosted admission', async t => {
  const { delegate, request } = signedMint();
  hostedFetch(t, async () => new Response(JSON.stringify({
    code: 'MINT_LIMIT_REACHED', error: 'delegate mint limit reached',
  }), { status: 409 }));
  const client = await connectClient(t);
  const result = await client.callTool({ name: 'ae_mint', arguments: { delegate, request } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'MINT_LIMIT_REACHED');
});

test('mint precheck returns hosted legitimacy codes and details before contacting the portal', async t => {
  const requiredLegitimacyId = 'ae-legit-test0001';
  const { delegate, request } = signedMint({ required: true, legitimacyId: requiredLegitimacyId });
  const fetch = hostedFetch(t, () => { throw new Error('unexpected hosted request'); });
  const client = await connectClient(t);
  for (const [legitimacyId, code] of [
    [undefined, 'LEGITIMACY_REF_REQUIRED'], [' ', 'LEGITIMACY_REF_REQUIRED'],
    ['ae-legit-test0002', 'LEGITIMACY_SCOPE_MISMATCH'],
  ]) {
    const signed = buildMintRequest(new Uint8Array(32).fill(2), delegate, { ...request, legitimacyId });
    const result = await client.callTool({ name: 'ae_mint', arguments: { delegate, request: signed } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, code);
    assert.equal(result.structuredContent.message, result.structuredContent.error);
    assert.deepEqual(result.structuredContent.legitimacy, {
      requiredLegitimacyId, ...(code === 'LEGITIMACY_SCOPE_MISMATCH' ? { suppliedLegitimacyId: legitimacyId } : {}),
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('legitimacy uses the SDK expiry rules and binds the hosted state to the requested ID', async t => {
  const legitimacyId = 'ae-legit-test0001';
  let state = { type: 'agentenvelope.legitimacyState', version: 1, legitimacyId, status: 'legitimate' };
  hostedFetch(t, async () => new Response(JSON.stringify({ state })));
  const client = await connectClient(t);
  const check = async () => (await client.callTool({ name: 'ae_check_legitimacy', arguments: { legitimacyId } })).structuredContent;
  assert.equal((await check()).allowed, true);
  for (const [expiresAt, allowed] of [[null, true], ['', false], ['invalid-date', false], ['2000-01-01T00:00:00Z', false]]) {
    state = { ...state, expiresAt };
    assert.equal((await check()).allowed, allowed);
  }
  state = { ...state, expiresAt: null, legitimacyId: 'ae-legit-another1' };
  assert.equal((await check()).allowed, false);
});

test('decisionFromReport fails closed when operation is requested but absent from report envelope', () => {
  const decision = decisionFromReport(
    { valid: true, agentId: 'agent-1', actionIndex: 0, envelope: { resources: ['refund:123'] } },
    { agentId: 'agent-1', actionIndex: 0, operation: 'refund', resource: 'refund:123' },
  );

  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'operation_missing');
});

test('decisionFromReport fails closed when resource is requested but absent from report envelope', () => {
  const decision = decisionFromReport(
    { valid: true, agentId: 'agent-1', actionIndex: 0, envelope: { operation: 'refund' } },
    { agentId: 'agent-1', actionIndex: 0, operation: 'refund', resource: 'refund:123' },
  );

  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'resources_missing');
});

test('decisionFromReport allows matching operation and resource', () => {
  const decision = decisionFromReport(
    { valid: true, agentId: 'agent-1', actionIndex: 0, envelope: { operation: 'refund', resources: ['refund:*'] } },
    { agentId: 'agent-1', actionIndex: 0, operation: 'refund', resource: 'refund:123' },
  );

  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, 'verified');
});

test('authorization requires a boolean verdict for the requested agent, index and envelope', () => {
  const input = { agentId: 'agent-1', actionIndex: 0, expectedActionEnvelopeHash: '0x' + '12'.repeat(32) };
  const report = { valid: true, agentId: input.agentId, actionIndex: 0, actionEnvelopeHash: input.expectedActionEnvelopeHash };
  assert.equal(decisionFromReport(report, input).allowed, true);
  for (const fields of [{ valid: 'false' }, { valid: 1 }, { agentId: 'other' }, { actionIndex: 1 }, { actionEnvelopeHash: undefined }]) {
    assert.equal(decisionFromReport({ ...report, ...fields }, input).allowed, false);
  }
});
