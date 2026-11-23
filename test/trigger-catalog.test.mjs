import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSkillFrontmatter,
  parseSkillDocument,
  skillRoots,
  collectToolTriggers,
  collectServiceSkills,
  mergeTriggerCatalog,
  selectTriggerLiterals,
  countTriggerLiteral,
  renderTriggerRule,
  validateTriggerPreservation,
} from '../src/trigger-catalog.mjs';
import {
  buildRefinePrompt,
  validateRefinedOutput,
} from '../src/refine-core.mjs';

test('parseSkillFrontmatter reads the common DSH frontmatter fields', () => {
  const data = parseSkillFrontmatter(`---
name: office-docx
description: Create Word documents
whenToUse: When the user asks for a .docx file
user-invocable: true
disable-model-invocation: false
---
# body`);
  assert.deepEqual(data, {
    name: 'office-docx',
    description: 'Create Word documents',
    whenToUse: 'When the user asks for a .docx file',
    'user-invocable': 'true',
    'disable-model-invocation': 'false',
  });
});

test('parseSkillDocument rejects missing or invalid names', () => {
  assert.equal(parseSkillDocument('---\nname: Bad Name\ndescription: x\n---\n', 'x.md'), null);
  assert.equal(parseSkillDocument('---\nname: good-name\n---\n', 'x.md'), null);
  const skill = parseSkillDocument('---\nname: good-name\ndescription: x\n---\n', 'x.md', 'test');
  assert.equal(skill.literal, '/good-name');
  assert.equal(skill.userInvocable, true);
});

test('skillRoots is portable and honors DSH_HOME/AGENTS_HOME/bundled dirs', () => {
  const roots = skillRoots({
    cwd: 'C:/work/project',
    home: 'C:/Users/example',
    env: {
      DSH_HOME: 'C:/Users/example/.dsh',
      AGENTS_HOME: 'C:/Users/example/.agents',
      DSH_BUNDLED_SKILL_DIR: 'C:/app/runtime/office-skills',
    },
  });
  const paths = roots.map((root) => root.path.replaceAll('\\', '/'));
  assert.ok(paths.includes('C:/work/project/.dsh/skills'));
  assert.ok(paths.includes('C:/work/project/.agents/skills'));
  assert.ok(paths.includes('C:/Users/example/.dsh/skills'));
  assert.ok(paths.includes('C:/Users/example/.agents/skills'));
  assert.ok(paths.includes('C:/app/runtime/office-skills'));
});

test('mergeTriggerCatalog keeps service skills over duplicate filesystem skills', () => {
  const fsSkill = { kind: 'skill', literal: '/same', name: 'same', source: 'filesystem' };
  const serviceSkill = { kind: 'skill', literal: '/same', name: 'same', source: 'service' };
  const tool = { kind: 'tool', literal: 'web_search', name: 'web_search' };
  // loadTriggerCatalog passes service skills first so the live service wins.
  const merged = mergeTriggerCatalog([serviceSkill, tool], [fsSkill]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((entry) => entry.kind === 'skill').source, 'service');
});

test('selectTriggerLiterals protects only exact /skill gestures and tool tokens', () => {
  const catalog = [
    { kind: 'skill', literal: '/brainstorm', name: 'brainstorm' },
    { kind: 'skill', literal: '/office-docx', name: 'office-docx' },
    { kind: 'tool', literal: 'web_search', name: 'web_search' },
    { kind: 'tool', literal: 'pwsh', name: 'pwsh' },
  ];
  assert.deepEqual(
    selectTriggerLiterals(catalog, '请用 /brainstorm 发散，再调用 web_search；不要碰 /other。'),
    ['/brainstorm', 'web_search'],
  );
  assert.deepEqual(
    selectTriggerLiterals(catalog, 'brainstorm 只是英文单词，不是 /brainstorm。'),
    [],
  );
});

test('countTriggerLiteral uses whitespace boundaries for gestures and word boundaries for tools', () => {
  const text = '用 /brainstorm 和 /brainstorm-x；再说 web_search 与 web_search_backup。';
  assert.equal(countTriggerLiteral(text, '/brainstorm'), 1);
  assert.equal(countTriggerLiteral(text, 'web_search'), 1);
  assert.equal(countTriggerLiteral(text, 'web_search_backup'), 1);
});

test('renderTriggerRule and validateTriggerPreservation detect lost slash triggers', () => {
  const rule = renderTriggerRule(['/brainstorm']);
  assert.match(rule, /触发标记保护/);
  assert.match(rule, /\/brainstorm/);
  const check = validateTriggerPreservation('请用 /brainstorm 帮我', '请用头脑风暴帮我', ['/brainstorm']);
  assert.equal(check.ok, false);
  assert.deepEqual(check.missing, ['/brainstorm']);
});

test('buildRefinePrompt injects the trigger rule before the base instructions', () => {
  const { system, user } = buildRefinePrompt('请用 /brainstorm 帮我梳理', {
    triggers: ['/brainstorm'],
    maxOutputChars: 1000,
  });
  assert.match(system, /触发标记保护（最高优先级/);
  assert.ok(system.indexOf('/brainstorm') < system.indexOf('你是提示词重构编辑'));
  assert.match(user, /<<<DRAFT\n请用 \/brainstorm 帮我梳理\nDRAFT>>>/);
});

test('validateRefinedOutput reports lost-triggers instead of silently accepting the rewrite', () => {
  const original = '请用 /brainstorm 帮我梳理';
  const lost = validateRefinedOutput(original, '请用头脑风暴帮我梳理', { triggers: ['/brainstorm'] });
  assert.equal(lost.ok, false);
  assert.equal(lost.reason, 'lost-triggers');
  assert.deepEqual(lost.missing, ['/brainstorm']);
  const kept = validateRefinedOutput(original, '请用 /brainstorm 帮我梳理并给出三个方向', { triggers: ['/brainstorm'] });
  assert.equal(kept.ok, true);
});

test('tool/skill descriptions expose optional quoted natural-language trigger phrases', () => {
  const tools = collectToolTriggers([
    {
      name: 'ppt_generate',
      description: 'Use when the user asks to "生成 PPT" or "make slides". Do not use for spreadsheets.',
    },
    { name: 'plain_tool', description: 'Use when the user says "report".' },
  ]);
  assert.deepEqual(tools[0].phrases, ['生成 PPT', 'make slides']);
  assert.deepEqual(tools[1].phrases, []);
  const skill = parseSkillDocument(
    '---\nname: ppt-helper\ndescription: Helps. Trigger with "生成 PPT".\n---\n',
    'SKILL.md',
    'test',
  );
  assert.deepEqual(skill.phrases, ['生成 PPT']);
});

test('selectTriggerLiterals protects a matching natural-language phrase without protecting ordinary words', () => {
  const catalog = [
    { kind: 'tool', literal: 'ppt_generate', name: 'ppt_generate', phrases: ['生成 PPT'] },
    { kind: 'tool', literal: 'plain_tool', name: 'plain_tool', phrases: ['report'] },
  ];
  assert.deepEqual(
    selectTriggerLiterals(catalog, '请帮我生成 PPT，然后整理成报告。'),
    ['生成 PPT'],
  );
  assert.deepEqual(selectTriggerLiterals(catalog, '请帮我生成 PPT。'), ['生成 PPT']);
  assert.equal(countTriggerLiteral('生成 PPT，再生成 PPT', '生成 PPT'), 2);
});
