import { computeRuleScore } from '../server/channels/curatedStore.mjs';
import { writeFileSync } from 'node:fs';
const fixtures = [
  {item: {}, rules: {}},
  {item: {title: 'Sample recording', pixels: 1080, lines: [{alive: true}]}, rules: {}},
  {item: {title: 'Sample', pixels: 719, lines: [{alive: false}, {}]}, rules: {}},
  {item: {title: 'BXKG-123', pixels: '720', lines: [{}, {}]}, rules: {}},
  {item: {title: 'xBXKG-123', studio: '爱豆', tags: ['露脸', '高颜值', '女神', '长腿']}, rules: {}},
  {item: {title: '露脸 高颜值 女神 长腿 黑丝 口罩 模糊', pixels: 1080}, rules: {}},
  {item: {title: 'Actor X', actor: 'other'}, rules: {boosted: ['actor x']}},
  {item: {actor: '  PERSON ', pixels: 1080, lines: [{}, {}]}, rules: {boosted: ['person'], blocked: ['PERSON']}},
  {item: {title: 'Actor X', author: 'Actor X'}, rules: {boosted: ['actor x']}},
  {item: {title: 'Actor X'}, rules: {boosted: ['actor x']}},
];
for (const f of fixtures) f.expected = computeRuleScore(f.item, f.rules);
writeFileSync('backend/src/rule_score_cases.json', JSON.stringify(fixtures, null, 2) + '\n');
