import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_ENGINES, buildSearchUrl, engineById, validateTemplate } from '../.test-build/data/engines.js';

test('bundled engines build https search URLs with the encoded query', () => {
  assert.equal(buildSearchUrl(engineById('google'), 'hello world'), 'https://www.google.com/search?q=hello%20world');
  for (const engine of BUILTIN_ENGINES) {
    assert.ok(validateTemplate(engine.urlTemplate), `${engine.name} template valid`);
    assert.equal(buildSearchUrl(engine, 'x & y').startsWith('https://'), true);
  }
});

test('custom engines resolve and fall back safely', () => {
  const custom = [{ id: 'custom-1', name: 'Mine', urlTemplate: 'https://example.com/?q=%s', color: '#123' }];
  assert.equal(engineById('custom-1', custom).name, 'Mine');
  assert.equal(engineById('missing', custom).id, 'google');
  assert.equal(validateTemplate('http://insecure.com/%s'), false, 'templates must be https');
  assert.equal(validateTemplate('https://ok.com/search?q=x'), false, 'template needs a %s placeholder');
});
