import { readFileSync, writeFileSync } from 'node:fs';
const src = readFileSync('server/channels/curatedStore.mjs', 'utf8');
const result = {};
for (const name of ['STUDIO_RULES', 'FACE_KEYWORDS', 'BODY_KEYWORDS', 'NEGATIVE_KEYWORDS']) {
  const body = src.split(`const ${name} = [`)[1]?.split('\n];')[0];
  if (!body) throw new Error(`Missing ${name}`);
  result[name] = [...body.matchAll(/re:\s*\/(.*?)\/([a-z]*),\s*(?:bonus|score|penalty):\s*(\d+)/g)]
    .map(m => ({ pattern: m[1], insensitive: m[2].includes('i'), value: Number(m[3]) }));
  if (!result[name].length) throw new Error(`No rules in ${name}`);
}
writeFileSync('backend/src/rule_score_data.json', JSON.stringify(result, null, 2) + '\n');
console.log(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.length])));
