// 올리기 전 기본 검사: 문법, 파일끼리 연결(import), 함수 개수 제한, 화면 스크립트.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const api = new URL('../api/', import.meta.url);
const files = fs.readdirSync(api).filter((f) => f.endsWith('.js'));

test('서버 파일이 모두 문제없이 열린다', async () => { for (const f of files) await import(new URL(f, api)); });
test('Vercel 함수는 12개까지만', () => {
  const fns = files.filter((f) => !f.startsWith('_'));
  assert.ok(fns.length <= 12, fns.length + '개: ' + fns.join(', '));
});
test('화면 스크립트 문법', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const list = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/type="(?!text\/javascript|module)/.test(m[1]) && !/type="module"/.test(m[1]));
  assert.ok(list.length > 0);
  list.forEach((m) => new vm.Script(m[2]));
});
test('크론 주소가 실제로 있는 기능을 부른다', () => {
  const { crons } = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const c of crons) {
    const [, file, name] = /^\/api\/([\w-]+)\?(?:action|mode)=([\w-]+)(?:&[\w=&-]+)?$/.exec(c.path);
    assert.ok(fs.readFileSync(new URL(file + '.js', api), 'utf8').includes(`'${name}'`), c.path);
  }
});
