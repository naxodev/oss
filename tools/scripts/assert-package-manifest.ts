import { readFileSync } from 'node:fs';

const [project, version] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(0, 'utf8'));
if (
  !project ||
  !version ||
  manifest.name !== `@naxodev/${project}` ||
  manifest.version !== version
) {
  throw new Error(`Expected the manifest for @naxodev/${project}@${version}`);
}
