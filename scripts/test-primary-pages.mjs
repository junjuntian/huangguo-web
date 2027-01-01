import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

for (const file of ['ranks.html', 'topics.html']) {
  const html = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const source = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  const setup = source.slice(0, source.indexOf('function reset()'));
  const requests = [];
  const grid = { innerHTML: '', insertAdjacentHTML() {}, querySelectorAll: () => [] };
  const nodes = new Map([['#grid', grid]]);
  const context = vm.createContext({
    document: { querySelector: (key) => nodes.get(key) || (nodes.set(key, {}), nodes.get(key)) },
    PAGE_SIZE: 50, setStatus() {}, gridHtml: () => '', bindCards() {},
    api: async (path) => {
      requests.push(path);
      const page = Number(new URL('https://fixture.invalid' + path).searchParams.get('page'));
      assert.equal(page, requests.length);
      return { list: Array.from({ length: 20 }, () => ({})), page, pagecount: 3, total: 60 };
    }
  });
  vm.runInContext(setup, context);
  for (let page = 1; page <= 3; page++) await vm.runInContext(`loadPage(${page === 1})`, context);
  await vm.runInContext('loadPage(false)', context);
  assert.equal(requests.length, 3, file + ' must reach page 3 despite upstream batch cap');
  assert.equal(vm.runInContext('STATE.page', context), 3);
  context.api = async () => ({ list: Array.from({ length: 50 }, () => ({})), page: 1, pagecount: 1, total: 50 });
  await vm.runInContext('loadPage(true)', context);
  assert.equal(vm.runInContext('STATE.pages', context), 1, 'an authoritative full final page must stop');
}
console.log('[PASS] Primary rank/topic pagination survives upstream batch caps and stops at declared end');
