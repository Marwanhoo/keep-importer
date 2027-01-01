// Builds the archive that is uploaded to the Chrome Web Store (and attached to
// GitHub releases): the contents of extension/, nothing else.
//
//   npm run package   ->   dist/keep-importer-<version>.zip
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZip } from './lib/zip-writer.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'extension');
const SKIP = new Set(['.DS_Store', 'Thumbs.db', 'icon.svg']);

function walk(dir) {
  return readdirSync(dir)
    .filter((name) => !SKIP.has(name) && !name.startsWith('._'))
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
}

const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
const files = walk(source).sort();
const archive = createZip(files.map((path) => ({ name: relative(source, path).split('\\').join('/'), data: readFileSync(path) })));

const out = join(root, 'dist');
mkdirSync(out, { recursive: true });
const target = join(out, `keep-importer-${manifest.version}.zip`);
writeFileSync(target, archive);
console.log(`${relative(root, target)}  (${files.length} files, ${(archive.length / 1024).toFixed(1)} kB)`);
