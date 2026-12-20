const { xdr } = require('@stellar/stellar-sdk');

function enumName(enumType, value) {
  return enumType?.nameByValue?.get(Number(value)) || 'UNKNOWN';
}

function normaliseXdrValue(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(normaliseXdrValue);

  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = normaliseXdrValue(item);
    }
    return output;
  }

  return value;
}

function decodeUnion(schema, value, includePayload = true) {
  if (!schema || !value || value.code === undefined) {
    return { code: null, name: 'UNKNOWN' };
  }

  const code = Number(value.code);
  const name = enumName(schema.switchOn, code);
  const output = { code, name };

  if (includePayload) {
    const unionCase = schema.cases?.find(item => item.name === name);
    const arm = unionCase?.arm;

    if (arm?.name && value[arm.name] !== undefined) {
      output.payload = normaliseXdrValue(value[arm.name]);
    }
  }

  return output;
}

function decodeOperations(results) {
  return (results || []).map(operation => {
    const op = decodeUnion(xdr.OperationResult.schema, operation, false);

    if (op.name !== 'opInner' || !operation.tr) {
      return { ...op, operationType: 'UNKNOWN', result: null };
    }

    const schema = xdr.OperationResult.schema.cases
      .find(c => c.name === 'opInner').arm.schema;

    const operationType = enumName(schema.switchOn, operation.tr.type);
    const arm = schema.cases.find(c => c.name === operationType)?.arm;
    const resultValue = arm?.name ? operation.tr[arm.name] : null;

    return {
      ...op,
      operationType,
      result: decodeUnion(arm?.schema, resultValue)
    };
  });
}

function classification(name) {
  if (name === 'txSuccess') return 'SUCCESS';
  if (name === 'txFailed') return 'OPERATION_FAILURE';
  if (name === 'txFeeBumpInnerSuccess') return 'FEE_BUMP_INNER_SUCCESS';
  if (name === 'txFeeBumpInnerFailed') return 'FEE_BUMP_INNER_FAILURE';
  if (name === 'UNKNOWN') return 'UNKNOWN';
  return 'TRANSACTION_REJECTED';
}

function decodeTransactionResult(resultXdr) {
  if (typeof resultXdr !== 'string' || !resultXdr.trim()) {
    throw new Error('Missing transaction result XDR');
  }

  const result = xdr.TransactionResult
    .fromXDR(resultXdr, 'base64')
    .toXdrObject();

  const schema = xdr.TransactionResultResult.schema;
  const tx = decodeUnion(schema, result.result, false);
  const output = {
    classification: classification(tx.name),
    transaction: tx,
    feeChargedStroops: result.feeCharged.toString(),
    operations: [],
    innerTransaction: null
  };

  if (tx.name === 'txSuccess' || tx.name === 'txFailed') {
    output.operations = decodeOperations(result.result.results);
  } else if (
    tx.name === 'txFeeBumpInnerSuccess' ||
    tx.name === 'txFeeBumpInnerFailed'
  ) {
    const pair = result.result.innerResultPair;

    if (pair?.result) {
      const inner = pair.result;
      const innerTx = decodeUnion(
        xdr.InnerTransactionResultResult.schema,
        inner.result,
        false
      );

      output.innerTransaction = {
        hash: Buffer.from(pair.transactionHash).toString('hex') || null,
        classification: classification(innerTx.name),
        transaction: innerTx,
        feeChargedStroops: inner.feeCharged.toString(),
        operations: decodeOperations(inner.result.results)
      };
    }
  }

  return output;
}

module.exports = { decodeTransactionResult };
