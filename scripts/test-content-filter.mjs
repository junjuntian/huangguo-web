#!/usr/bin/env node
// 内容过滤单元测试：验证男同/BL 等特征精确拦截，且不误杀「男同事」「男同学」「BLG」「直男医生」等正常内容。

import assert from 'node:assert/strict';
import { createContentFilter } from '../server/channels/contentFilter.mjs';

const filter = createContentFilter(['自定义屏蔽词']);

// 必须拦截的样本
const shouldBlock = [
  { title: '九柱神', tags: ['超能力', '奇幻', '男同'], description: '' },
  { title: '同一屋檐', tags: ['天菜男同'], description: '合租故事' },
  { title: '外卖哥被壮熊老板操到腿软', tags: ['现代'], description: '' },
  { title: '强制分配体育生男友，无套内射到天亮', tags: [], description: '' },
  { title: '男寝里被调教的小伪娘', tags: [], description: '' },
  { title: '勾引直男继父', tags: ['系统'], description: '' },
  { title: '耽美短剧合集', tags: [], description: '' },
  { title: 'BL向短剧', tags: [], description: '' },
  { title: '普通标题', tags: ['GAY'], description: '' },
  { title: '普通标题', tags: ['bl'], description: '' },
  { title: '测试自定义屏蔽词条目', tags: [], description: '' }
];

for (const item of shouldBlock) {
  assert.equal(filter.isBlockedContent(item), true, `应当拦截: ${JSON.stringify(item)}`);
}

// 必须放行的样本（防误杀）
const shouldAllow = [
  { title: '项目结束的前一天', tags: ['都市邻里'], description: '她与男同事并肩奋战数月' },
  { title: '我结婚后那几年', tags: ['都市邻里'], description: '公司男同事一个不落' },
  { title: '校园日记', tags: ['校园'], description: '同班男同学和男同桌一起学习' },
  { title: 'BLG牛逼', tags: ['都市邻里'], description: 'bin哥厉害在全球总决赛期间一穿四' },
  { title: '浪花闺蜜同居日记', tags: [], description: '社区完美医生周屿的直男属性让她追求遇阻' },
  { title: '绿帽契约', tags: ['都市', 'ntr', '绿帽'], description: '妻子当着老公面和双男床上激情四射' },
  { title: '兄弟妈妈', tags: ['乱伦精选'], description: '兄弟的母亲在校园附近公寓' }
];

for (const item of shouldAllow) {
  assert.equal(filter.isBlockedContent(item), false, `不应误杀: ${JSON.stringify(item)}`);
}

// 分类名过滤
assert.equal(filter.isBlockedCategoryName('天菜男同'), true);
assert.equal(filter.isBlockedCategoryName('BL剧场'), true);
assert.equal(filter.isBlockedCategoryName('AI短剧'), false);
assert.equal(filter.isBlockedCategoryName('橙果原创'), false);

console.log('[PASS] Content filter: blocks male-same-sex/BL tags & keywords with zero false positives');
