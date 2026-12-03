// U2(2026-10-14) — 이 저장소의 PowerShell 스크립트(.ps1)를 이 맥에서도 막는 간이 구문 검사.
//   pwsh 가 없어서 진짜 파서를 못 돌린다. 그래서 따옴표·주석·괄호 규칙만 PowerShell 대로 훑어 **문자열이 닫히는지, 괄호·중괄호가 맞는지**
//   본다. 90cfcfa 의 uninstall.ps1 99행처럼 큰따옴표 하나가 더 붙으면(`""` = 따옴표 한 글자로 읽혀 문자열이 다음 줄까지 이어짐)
//   제거.bat 전체가 구문 오류로 아무것도 못 한다 — 그런 실수를 잡는 용도. 완전한 파서는 아니다(진짜 확인은 Windows 에서).
//   규칙: 큰따옴표 안 `""`·백틱 = 이스케이프, `$( … )` 는 안쪽을 코드로 다시 훑음 · 작은따옴표 안 `''` · here-string @" "@ / @' '@
//   (줄 끝에서 열고 줄 첫머리에서 닫음) · 주석 # 와 <# #> · 코드의 백틱은 다음 한 글자 이스케이프.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPEN = { '(': ')', '{': '}', '[': ']' }, CLOSE = { ')': '(', '}': '{', ']': '[' };

/** 문제 목록을 돌려준다(빈 배열 = 통과). */
export function checkPs(src) {
  const s = src.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lineOf = i => s.slice(0, i).split('\n').length;
  const errs = [];
  let i = 0;
  const stack = [];
  // 코드 훑기. stopAt 이 ')' 이면 $( … ) 안 — 짝 맞는 ')' 에서 돌아온다.
  function code(stopDepth) {
    while (i < s.length) {
      const c = s[i], n = s[i + 1];
      if (c === '`') { i += 2; continue; }
      if (c === '<' && n === '#') { const e = s.indexOf('#>', i + 2); if (e < 0) { errs.push(`${lineOf(i)}행: <# 주석이 닫히지 않음`); i = s.length; return; } i = e + 2; continue; }
      if (c === '#') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
      if (c === '@' && (n === '"' || n === "'")) {
        const after = s.slice(i + 2, s.indexOf('\n', i + 2) < 0 ? s.length : s.indexOf('\n', i + 2));
        if (/^[ \t]*$/.test(after)) { // here-string
          const term = '\n' + n + '@';
          const e = s.indexOf(term, i + 2);
          if (e < 0) { errs.push(`${lineOf(i)}행: here-string @${n} 이 닫히지 않음`); i = s.length; return; }
          i = e + term.length; continue;
        }
      }
      if (c === "'") { single(); continue; }
      if (c === '"') { double(); continue; }
      if (OPEN[c]) { stack.push({ c, at: i }); i++; continue; }
      if (CLOSE[c]) {
        const top = stack.pop();
        if (!top) { errs.push(`${lineOf(i)}행: 여는 짝 없는 ${c}`); i++; continue; }
        if (top.c !== CLOSE[c]) errs.push(`${lineOf(i)}행: ${c} 가 ${lineOf(top.at)}행의 ${top.c} 와 짝이 안 맞음`);
        i++;
        if (stopDepth !== undefined && stack.length === stopDepth) return;
        continue;
      }
      i++;
    }
  }
  function single() {
    const start = i; i++;
    while (i < s.length) {
      if (s[i] === "'") { if (s[i + 1] === "'") { i += 2; continue; } i++; return; }
      i++;
    }
    errs.push(`${lineOf(start)}행: 작은따옴표 문자열이 닫히지 않음`);
  }
  function double() {
    const start = i; i++;
    while (i < s.length) {
      const c = s[i];
      if (c === '`') { i += 2; continue; }
      if (c === '"') { if (s[i + 1] === '"') { i += 2; continue; } i++; return; }
      if (c === '$' && s[i + 1] === '(') { const depth = stack.length; stack.push({ c: '(', at: i + 1 }); i += 2; code(depth); continue; }
      i++;
    }
    errs.push(`${lineOf(start)}행: 큰따옴표 문자열이 닫히지 않음`);
  }
  code();
  for (const t of stack) errs.push(`${lineOf(t.at)}행: ${t.c} 가 닫히지 않음`);
  return errs;
}

const ROOT = fileURLToPath(new URL('../installer/', import.meta.url));
async function ps1Files(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await ps1Files(p)); else if (e.name.endsWith('.ps1')) out.push(p);
  }
  return out;
}

test('검사기 자체 — PowerShell 따옴표 규칙', () => {
  assert.deepEqual(checkPs('Write-Host "a ""b"" c"\n'), [], '"" 는 따옴표 한 글자');
  assert.deepEqual(checkPs('Write-Host "a `"b`" c"\n'), [], '백틱 이스케이프');
  assert.deepEqual(checkPs("$x = 'it''s'\n"), [], "작은따옴표 안 ''");
  assert.deepEqual(checkPs('$x = "$($a.B("q")) 끝"\n'), [], '$( ) 안의 따옴표·괄호');
  assert.deepEqual(checkPs('$h = @"\n "안" 따옴표 { 괄호\n"@\n$y = 1\n'), [], 'here-string');
  assert.deepEqual(checkPs("$h = @'\n'안' \n'@\n"), [], "here-string 작은따옴표");
  assert.deepEqual(checkPs('# "주석 안 따옴표\n<# { 블록 주석 " #>\n$a = (1)\n'), [], '주석');
  assert.ok(checkPs('성공 "끝""\n} else {\n  경고 "다음"\n}\n').length > 0, '★ 90cfcfa uninstall.ps1 99행 모양 — 따옴표 하나 더');
  assert.ok(checkPs('if ($a) { "x"\n').length > 0, '중괄호 안 닫힘');
  assert.ok(checkPs("$x = 'abc\n").length > 0, '작은따옴표 안 닫힘');
  assert.ok(checkPs('$x = (1]\n').length > 0, '괄호 짝 틀림');
  assert.ok(checkPs('$h = @"\nabc\n').length > 0, 'here-string 안 닫힘');
});

test('★ 저장소의 모든 .ps1 — 문자열이 닫히고 괄호·중괄호가 맞는다', async () => {
  const files = await ps1Files(ROOT);
  assert.ok(files.some(f => f.endsWith('uninstall.ps1')) && files.some(f => f.endsWith('install.ps1')), files.join(', '));
  for (const f of files) assert.deepEqual(checkPs(await readFile(f, 'utf8')), [], path.relative(ROOT, f));
});

test('★ 회귀 — 지금 uninstall.ps1 에 90cfcfa 의 실수(따옴표 하나 더)를 다시 넣으면 잡힌다', async () => {
  const f = path.join(ROOT, 'scripts', 'uninstall.ps1');
  const src = await readFile(f, 'utf8');
  const line = '남겨 두었습니다"\n';
  assert.ok(src.includes(line), '그 줄이 있어야 시험이 뜻을 가진다');
  assert.ok(checkPs(src.replace(line, '남겨 두었습니다""\n')).length > 0);
});
