import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { extractJsonBlock, JsonReplyError, parseJsonReply } from '../src/services/anthropic';

test('a plain JSON reply is returned as is', () => {
  assert.equal(extractJsonBlock('{"a":1}'), '{"a":1}');
});

test('when the model corrects itself, its final answer is used -- not a merge', () => {
  const reply = '{"answers":[{"question":6}]}\n\nWait -- I must return all five. Corrected full output:\n\n{"answers":[{"question":6},{"question":7}]}';
  assert.deepEqual(JSON.parse(extractJsonBlock(reply)).answers.length, 2);
});

test('braces inside strings do not confuse it', () => {
  assert.deepEqual(JSON.parse(extractJsonBlock('Here: {"q":"a } in text { here"} done')), { q: 'a } in text { here' });
});

test('a truncated final object falls back to the last complete one', () => {
  assert.deepEqual(JSON.parse(extractJsonBlock('{"x":1} then {"x":2, "y": [1,')), { x: 1 });
});

test('no JSON at all is still an error', () => {
  assert.throws(() => extractJsonBlock('I could not do that.'), /No JSON object/);
});

test('extraction errors never contain the malformed reply', () => {
  const sentinel = 'PRIVATE_REPLY_SENTINEL_M4';
  for (const reply of [sentinel, `{"answer":"${sentinel}",}`]) {
    assert.throws(() => extractJsonBlock(reply), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'No JSON object found in Claude response.');
      assert.doesNotMatch(inspect(err), /PRIVATE_REPLY_SENTINEL_M4/);
      return true;
    });
  }
});

test('malformed replies keep usage and reply length without retaining their content', () => {
  const sentinel = 'PRIVATE_REPLY_SENTINEL_M4';
  const usage = { inputTokens: 7, outputTokens: 3 };
  for (const reply of [sentinel, `${'x'.repeat(250)}${sentinel}`, `{"answer":"${sentinel}",}`]) {
    assert.throws(() => parseJsonReply(reply, usage), (err: unknown) => {
      assert.ok(err instanceof JsonReplyError);
      assert.equal(err.message, 'Failed to parse JSON from Claude.');
      assert.deepEqual(err.usage, usage);
      assert.equal(err.replyLength, reply.length);
      assert.doesNotMatch(inspect(err, { depth: null }), /PRIVATE_REPLY_SENTINEL_M4/);
      assert.doesNotMatch(JSON.stringify(err), /PRIVATE_REPLY_SENTINEL_M4/);
      return true;
    });
  }
});

test('nested parser errors cannot put model output into JsonReplyError', (t) => {
  let calls = 0;
  t.mock.method(JSON, 'parse', () => {
    calls += 1;
    if (calls === 1) return {};
    throw new SyntaxError('PRIVATE_NESTED_ERROR_SENTINEL_M4');
  });
  assert.throws(() => parseJsonReply('{}', { inputTokens: 7, outputTokens: 3 }), (err: unknown) => {
    assert.ok(err instanceof JsonReplyError);
    assert.doesNotMatch(inspect(err, { depth: null }), /PRIVATE_NESTED_ERROR_SENTINEL_M4/);
    return true;
  });
});
