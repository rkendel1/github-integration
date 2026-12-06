/**
 * The package boundary (owner requirements R2 and R3): only the documented exports exist, the only runtime
 * dependencies are the `@appport/core` and `@appport/schema` peers, and the packed tarball holds no token-shaped
 * string, no test, no source map of tests and nothing from 1.x's standalone stack.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

test('the root export is exactly the documented surface', async () => {
  const api = await import('../src/index.js');
  assert.deepEqual(Object.keys(api).sort(), ['GITHUB_PERMISSIONS', 'GITHUB_PROVIDER_VERSION', 'capabilityNames', 'default', 'githubEvents', 'githubProvider', 'oauthApp', 'personalAccessToken']);
  assert.equal(api.default, api.githubProvider);
  assert.equal(api.GITHUB_PROVIDER_VERSION, manifest.version);
  assert.equal(api.githubProvider.version, manifest.version);
});

test('the testing export is exactly the documented surface', async () => {
  const testing = await import('../src/testing/index.js');
  assert.deepEqual(Object.keys(testing).sort(), ['SIMULATOR_TOKEN', 'conformanceOptions', 'conformanceSamples', 'createGitHubSimulator', 'signedWebhook', 'simulatorConnection']);
});

test('package.json: two entry points, peers only, no runtime dependencies', () => {
  assert.equal(manifest.name, '@appport/github');
  assert.equal(manifest.version, '2.0.0');
  assert.deepEqual(Object.keys(manifest.exports), ['.', './testing']);
  assert.equal(manifest.dependencies, undefined);
  assert.deepEqual(manifest.peerDependencies, { '@appport/core': '^1.14.0', '@appport/schema': '^1.2.2' });
});

test('compiled sources import only @appport/core, @appport/schema, node: built-ins and their own files', async () => {
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  await walk(path.join(root, 'dist', 'src'));
  const imported = new Set<string>();
  for (const file of files) for (const match of (await readFile(file, 'utf8')).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) if (!match[1]!.startsWith('.')) imported.add(match[1]!);
  assert.deepEqual([...imported].sort(), ['@appport/core', '@appport/schema', 'node:crypto']);
});

test('the packed tarball: documented files only, and no token-shaped string or private key anywhere in it', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'appport-github-pack-'));
  try {
    const pack = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], { cwd: root, encoding: 'utf8', env: { ...process.env, npm_config_cache: path.join(temporary, 'cache') } });
    assert.equal(pack.status, 0, pack.stderr);
    const [packed] = JSON.parse(pack.stdout);
    const files: string[] = packed.files.map((file: { path: string }) => file.path).sort();
    assert.ok(files.includes('dist/src/index.js') && files.includes('dist/src/testing/index.js') && files.includes('MIGRATION.md') && files.includes('README.md'));
    assert.deepEqual(files.filter((file) => !/^(dist\/src\/.+\.(js|d\.ts)|package\.json|README\.md|MIGRATION\.md)$/.test(file)), []);
    assert.deepEqual(files.filter((file) => /tests?\/|vendor\/|feltdb|server\.|dsl\./.test(file)), []);
    const extract = spawnSync('tar', ['-xzf', path.join(temporary, packed.filename), '-C', temporary], { encoding: 'utf8' });
    assert.equal(extract.status, 0, extract.stderr);
    const tokenShaped = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|sk_(?:live|test)_[A-Za-z0-9]{10,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer [A-Za-z0-9._-]{20,}/;
    for (const file of files) {
      const text = await readFile(path.join(temporary, 'package', file), 'utf8');
      assert.doesNotMatch(text, tokenShaped, file);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
