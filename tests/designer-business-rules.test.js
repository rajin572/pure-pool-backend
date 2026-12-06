import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceAST, nodes, exportedAction, hasField } from './helpers/source.js';

test('maintenance term follows the contract start; visits wait for installation', () => {
  const ast = sourceAST('src/services/activation.service.js');
  const payment = nodes(
    ast,
    (n) =>
      n.type === 'IfStatement' &&
      n.test.type === 'BinaryExpression' &&
      n.test.left.object?.name === 'invoice' &&
      n.test.left.property?.name === 'kind' &&
      n.test.right.value === 'INSTALLATION',
  )[0];
  assert.ok(payment);
  assert.equal(
    nodes(
      payment.consequent,
      (n) =>
        n.type === 'ObjectProperty' && n.key.name === 'maintenanceActive' && n.value.value === true,
    ).length,
    0,
  );
  const completion = nodes(
    ast,
    (n) => n.type === 'FunctionDeclaration' && n.id.name === 'completeInstallation',
  )[0];
  assert.ok(hasField(completion, 'installationCompletedAt', 'now'));
  // Client #1: the term starts at the contract start date, not at installation completion.
  assert.ok(hasField(completion, 'maintenanceStartAt', 'termStart'));
  assert.ok(hasField(payment.consequent, 'maintenanceStartAt', 'termStart'));
});

test('commercial policies follow the client decisions and stay configurable', async () => {
  const { POLICY_DEFAULTS, validatePolicyValue } = await import('../src/services/shared/policy.js');
  // Client #2: one free extra visit per pool per contract year.
  assert.equal(POLICY_DEFAULTS.complimentaryExtraVisitPolicy.freeVisitsPerYear, 1);
  assert.equal(POLICY_DEFAULTS.complimentaryExtraVisitPolicy.scope, 'PER_POOL_PER_CONTRACT_YEAR');
  // Client #3: excess chemicals are charged to the customer.
  assert.equal(POLICY_DEFAULTS.chemicalAllowancePolicy.chargeExcessToCustomer, true);
  assert.equal(POLICY_DEFAULTS.chemicalAllowancePolicy.allowanceFormulaConfirmed, false);
  // Client #4: every pool information correction is verified, including the address.
  for (const field of ['poolType', 'volumeM3', 'length', 'shape', 'surfaceType', 'address'])
    assert.ok(POLICY_DEFAULTS.commercialPoolCorrectionPolicy.reviewFields.includes(field));
  // Client #5: 50 % upfront for every repair, signature always.
  assert.equal(POLICY_DEFAULTS.repairBillingPolicy.depositThresholdEUR, 0);
  assert.equal(POLICY_DEFAULTS.repairBillingPolicy.depositPercentage, 50);
  assert.equal(POLICY_DEFAULTS.repairBillingPolicy.signatureThresholdEUR, 0);
  for (const key of [
    'repairBillingPolicy',
    'complimentaryExtraVisitPolicy',
    'chemicalAllowancePolicy',
    'commercialPoolCorrectionPolicy',
  ])
    assert.equal(POLICY_DEFAULTS[key].clientApproved, true);
  assert.throws(() => validatePolicyValue('repairBillingPolicy', { depositPercentage: 150 }));
  const files = ['sales', 'billing', 'visits'];
  const asts = files.map((name) => sourceAST(`src/services/${name}.service.js`));
  const keys = asts.flatMap((ast) =>
    nodes(ast, (n) => n.type === 'StringLiteral').map((n) => n.value),
  );
  for (const key of [
    'repairBillingPolicy',
    'complimentaryExtraVisitPolicy',
    'chemicalAllowancePolicy',
  ])
    assert.ok(keys.includes(key));
});

test('charges are invoiced only through office verification, never from field work', () => {
  const visits = sourceAST('src/services/visits.service.js');
  assert.equal(nodes(visits, (n) => n.type === 'Identifier' && n.name === 'Invoice').length, 0);
  const allowance = nodes(
    sourceAST('src/services/billing.service.js'),
    (n) => n.type === 'FunctionDeclaration' && n.id.name === 'applyExtraVisitAllowance',
  )[0];
  assert.ok(allowance);
  assert.equal(
    nodes(allowance, (n) => n.type === 'MemberExpression' && n.object.name === 'Invoice').length,
    0,
  );
});

test('repair acceptance and signature keep their audit metadata', () => {
  const acceptance = exportedAction('src/services/sales.service.js', 'respondQuote');
  for (const field of ['acceptedSnapshot', 'acceptanceIp', 'acceptanceUserAgent'])
    assert.ok(
      nodes(acceptance, (n) => n.type === 'MemberExpression' && n.property.name === field).length >
        0,
    );
  const signature = exportedAction('src/services/sales.service.js', 'confirmRepairSignature');
  assert.ok(
    nodes(signature, (n) => n.type === 'ObjectProperty' && n.key.name === 'signature').length > 0,
  );
});

test('pool corrections never rewrite the signed contract; price changes go through a quote', () => {
  const action = exportedAction('src/services/pools.service.js', 'reviewCorrection');
  assert.equal(
    nodes(action, (n) => n.type === 'MemberExpression' && n.object.name === 'Contract').length,
    0,
  );
  assert.ok(
    nodes(
      action,
      (n) =>
        n.type === 'CallExpression' &&
        n.callee.object?.name === 'Quote' &&
        n.callee.property?.name === 'create',
    ).length > 0,
  );
});
