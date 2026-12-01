import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const data = JSON.parse(gunzipSync(readFileSync(new URL('./data/world-atlas-creature-types.json.gz', import.meta.url))));
const types = new Map(data.creatures.map(([id, name, type]) => [id, { name: name.trim().toLowerCase(), type }]));

export function worldAtlasCreatureType(id, name) {
  const reference = types.get(id);
  return reference && reference.name === name.trim().toLowerCase() ? reference.type : null;
}
