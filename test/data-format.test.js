'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');

const root = path.join(__dirname, '..');
const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: true });

const configSchema = readJson('schemas/config-v1.schema.json');
const annotationsSchema = readJson('schemas/annotations-v1.schema.json');
const validateConfig = ajv.compile(configSchema);
const validateAnnotations = ajv.compile(annotationsSchema);

function valid(validate, value) {
  const ok = validate(value);
  assert.equal(ok, true, JSON.stringify(validate.errors));
}

function invalid(validate, value) {
  assert.equal(validate(value), false);
}

test('MDReader v1 golden examples conform to schemas', () => {
  valid(validateConfig, readJson('schemas/examples/config-v1.json'));
  valid(validateAnnotations, readJson('schemas/examples/annotations-v1.json'));
});

test('config v1 rejects future versions and invalid persisted values', () => {
  const base = readJson('schemas/examples/config-v1.json');

  invalid(validateConfig, { ...base, schemaVersion: 2 });
  invalid(validateConfig, { ...base, recent: Array.from({ length: 16 }, (_, i) => `/tmp/${i}.md`) });
  invalid(validateConfig, { ...base, readPositions: { '/tmp/a.md': -1 } });
  invalid(validateConfig, { ...base, sidebarWidth: 199 });
  invalid(validateConfig, { ...base, recent: ['relative/path.md'] });
});

test('annotations v1 rejects future versions, invalid anchors and over-limit documents', () => {
  const base = readJson('schemas/examples/annotations-v1.json');
  const annotation = base.documents['/Users/example/Documents/guide.md'][0];

  invalid(validateAnnotations, { ...base, schemaVersion: 2 });
  invalid(validateAnnotations, {
    schemaVersion: 1,
    documents: { '/tmp/a.md': [{ ...annotation, quote: '' }] }
  });
  invalid(validateAnnotations, {
    schemaVersion: 1,
    documents: { '/tmp/a.md': [{ ...annotation, createdAt: -1 }] }
  });
  invalid(validateAnnotations, {
    schemaVersion: 1,
    documents: { '/tmp/a.md': Array.from({ length: 201 }, (_, i) => ({ ...annotation, id: `hl-${i}` })) }
  });
});

test('legacy v0 shapes remain explicitly distinguishable from v1', () => {
  const legacyConfig = { theme: 'auto', recent: ['/tmp/a.md'] };
  const legacyAnnotations = {
    '/tmp/a.md': [{ id: 'hl-1', quote: '正文', createdAt: 1760000000000 }]
  };

  assert.equal(legacyConfig.schemaVersion, undefined);
  assert.equal(legacyAnnotations.schemaVersion, undefined);
  assert.equal(legacyAnnotations.documents, undefined);
  invalid(validateConfig, legacyConfig);
  invalid(validateAnnotations, legacyAnnotations);
});
