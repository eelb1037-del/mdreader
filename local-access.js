const path = require('node:path');
const { realpath } = require('node:fs/promises');

function absolutePath(value) {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value)
    ? path.resolve(value)
    : null;
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function createLocalAccess() {
  const roots = new Map();
  const files = new Map();

  async function grant(value, isDirectory) {
    const requested = absolutePath(value);
    if (!requested) return false;
    const root = isDirectory ? requested : path.dirname(requested);
    try {
      const actualRoot = await realpath(root);
      if (!isDirectory) files.set(requested, await realpath(requested));
      roots.set(root, actualRoot);
      return true;
    } catch {
      return false;
    }
  }

  async function resolve(value) {
    const requested = absolutePath(value);
    if (!requested) return null;
    const allowed = [...roots].filter(([root, realRoot]) => within(root, requested) || within(realRoot, requested));
    const explicitFile = files.get(requested);
    if (!explicitFile && !allowed.length) return null;
    try {
      const actual = await realpath(requested);
      if (actual === explicitFile || allowed.some(([, root]) => within(root, actual))) {
        return actual;
      }
    } catch {}
    return null;
  }

  return { grant, resolve };
}

module.exports = { absolutePath, within, createLocalAccess };
