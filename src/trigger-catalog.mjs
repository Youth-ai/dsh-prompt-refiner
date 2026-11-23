/**
 * Portable trigger catalog for prompt-refiner.
 *
 * DSH skills are discovered from the same public locations as
 * `@deepseek-ai/dsh-skill-filesystem`:
 *   - <project>/.dsh/skills and <project>/.agents/skills
 *   - <DSH_HOME>/skills and <AGENTS_HOME>/skills
 *   - <DSH_BUNDLED_SKILL_DIR>
 *   - extra directories from DSH_SKILL_DIRS
 *
 * A directory entry is a `<name>/SKILL.md` skill; a root-level `*.md` file is
 * also accepted. This module deliberately has no dependency on a fixed user
 * path or on this machine: all roots come from the cwd, the environment, or
 * the home directory passed by the caller.
 *
 * Plugin/tool triggers are supplied by the Host through
 * `ctx.tools.schemas()` (the same public ToolSchema contract the model sees).
 * The module only decides which catalog literals actually occur in a draft;
 * it never sends the catalog, descriptions, or draft paths to the model.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GESTURE_RE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g;
const COMMON_TOOL_WORDS = new Set([
  'read', 'write', 'edit', 'list', 'search', 'fetch', 'run', 'exec',
  'bash', 'shell', 'open', 'close', 'help', 'view', 'get', 'set',
]);

function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Plugin authors sometimes put an explicit natural-language trigger in a
 * quoted/backticked phrase inside a tool or skill description (for example
 * `"生成 PPT"`). Those phrases are optional metadata: when present, protect the
 * exact phrase if it also occurs in the draft. Single ordinary English words
 * are not treated as phrases; the tool/skill name already handles those.
 * @param {string} value
 * @returns {string[]}
 */
function extractTriggerPhrases(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  const out = [];
  const re = /["“”`]([^"“”`]{2,80})["“”`]/g;
  for (const match of value.matchAll(re)) {
    const phrase = match[1].trim();
    if (phrase.length < 2) continue;
    if (!/\s/.test(phrase) && !/[\u3400-\u9fff]/.test(phrase)) continue;
    if (!out.includes(phrase)) out.push(phrase);
  }
  return out;
}

function unquote(value) {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return v;
}

/**
 * Parse the small, dependency-free subset of YAML frontmatter used by DSH
 * skills. Returns null when the document has no closed frontmatter block.
 * @param {string} raw
 * @returns {Record<string, unknown>|null}
 */
export function parseSkillFrontmatter(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end < 0) return null;
  const data = {};
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (!line || /^\s*(#|$)/.test(line)) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if (value === '|' || value === '>') {
      const parts = [];
      while (i + 1 < end && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        parts.push(lines[i].replace(/^\s+/, ''));
      }
      value = (value === '|' ? parts.join('\n') : parts.join(' ')).trim();
    } else {
      value = unquote(value);
    }
    data[key] = value;
  }
  return data;
}

function boolField(data, key) {
  const value = data && data[key];
  if (typeof value !== 'string') return undefined;
  if (/^(true|yes|on|1)$/i.test(value)) return true;
  if (/^(false|no|off|0)$/i.test(value)) return false;
  return undefined;
}

function optionalString(data, key) {
  const value = data && data[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Parse one SKILL.md into a summary. Invalid definitions are ignored (the
 * filesystem provider logs and skips them in the same way).
 * @param {string} raw
 * @param {string} filePath
 * @param {string} source
 * @returns {object|null}
 */
export function parseSkillDocument(raw, filePath, source = 'custom') {
  const data = parseSkillFrontmatter(raw);
  if (!data) return null;
  const name = optionalString(data, 'name');
  const description = optionalString(data, 'description');
  if (!name || !description || !SKILL_NAME_RE.test(name)) return null;
  const userInvocable = boolField(data, 'user-invocable') !== false;
  const modelInvocable = boolField(data, 'disable-model-invocation') !== true;
  const whenToUse = optionalString(data, 'whenToUse');
  return {
    kind: 'skill',
    literal: '/' + name,
    name,
    description,
    whenToUse,
    phrases: extractTriggerPhrases([description, whenToUse].filter(Boolean).join('\n')),
    source,
    path: filePath,
    userInvocable,
    modelInvocable,
  };
}

/**
 * Build the standard skill roots for a caller. Duplicate roots are removed.
 * @param {{ cwd?: string, home?: string, env?: Record<string,string|undefined> }} [opts]
 * @returns {Array<{path:string, source:string, skipSystem?:boolean}>}
 */
export function skillRoots(opts = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const home = path.resolve(opts.home || os.homedir());
  const env = opts.env || process.env;
  const dshHome = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(home, '.dsh');
  const agentsHome = env.AGENTS_HOME ? path.resolve(env.AGENTS_HOME) : path.join(home, '.agents');
  const roots = [
    { path: path.join(cwd, '.dsh', 'skills'), source: 'project-dsh' },
    { path: path.join(cwd, '.agents', 'skills'), source: 'project-agents' },
    { path: path.join(dshHome, 'skills'), source: 'user-dsh' },
    // A custom DSH_HOME can point at a fresh isolated profile while the machine
    // still has the normal user skill directory. Scan both, then dedupe.
    { path: path.join(home, '.dsh', 'skills'), source: 'user-home-dsh' },
    { path: path.join(agentsHome, 'skills'), source: 'user-agents', skipSystem: true },
    { path: path.join(home, '.agents', 'skills'), source: 'user-home-agents', skipSystem: true },
  ];
  if (env.DSH_BUNDLED_SKILL_DIR) {
    roots.push({ path: path.resolve(env.DSH_BUNDLED_SKILL_DIR), source: 'bundled' });
  }
  if (env.DSH_SKILL_DIRS) {
    for (const part of String(env.DSH_SKILL_DIRS).split(path.delimiter)) {
      if (part.trim()) roots.push({ path: path.resolve(part.trim()), source: 'custom' });
    }
  }
  const seen = new Set();
  return roots.filter((root) => {
    const key = path.resolve(root.path).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Discover skills from the filesystem roots without requiring a DSH service.
 * Only one directory level below each root is inspected, matching the public
 * skill-filesystem provider: `<root>/<skill>/SKILL.md` or `<root>/<skill>.md`.
 * @param {{ cwd?: string, home?: string, env?: Record<string,string|undefined> }} [opts]
 * @returns {Promise<object[]>}
 */
export async function discoverFilesystemSkills(opts = {}) {
  const found = [];
  const roots = skillRoots(opts);
  for (const root of roots) {
    let entries;
    try {
      entries = await fs.readdir(root.path, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (root.skipSystem && entry.name === '.system') continue;
      let filePath;
      const source = root.source;
      let stat;
      try {
        // Skill directories are commonly symlinks (single-copy global skills).
        // Dirent.isDirectory() is false for a symlink, so follow it with stat().
        stat = await fs.stat(path.join(root.path, entry.name));
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        filePath = path.join(root.path, entry.name, 'SKILL.md');
      } else if (stat.isFile() && entry.name.endsWith('.md')) {
        filePath = path.join(root.path, entry.name);
      } else {
        continue;
      }
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const skill = parseSkillDocument(raw, filePath, source);
        if (skill) found.push(skill);
      } catch {
        // Missing/unreadable skill files are skipped by discovery.
      }
    }
  }
  return found;
}

/**
 * Convert public ToolSchema entries into model-facing trigger records.
 * Tool names are the stable lexical anchors; descriptions are retained for
 * diagnostics/status, never for matching arbitrary prose.
 * @param {Array<{name?: string, description?: string}>} schemas
 * @returns {object[]}
 */
export function collectToolTriggers(schemas) {
  if (!Array.isArray(schemas)) return [];
  const seen = new Set();
  const out = [];
  for (const schema of schemas) {
    const name = schema && typeof schema.name === 'string' ? schema.name : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = asString(schema.description);
    out.push({
      kind: 'tool',
      literal: name,
      name,
      description,
      phrases: extractTriggerPhrases(description),
    });
  }
  return out;
}

/**
 * Normalize skill records supplied by the Host `skills` service.
 * @param {Array<object>} skills
 * @returns {object[]}
 */
export function collectServiceSkills(skills) {
  if (!Array.isArray(skills)) return [];
  const out = [];
  for (const skill of skills) {
    const name = skill && typeof skill.name === 'string' ? skill.name : '';
    if (!name || !SKILL_NAME_RE.test(name)) continue;
    const description = asString(skill.description);
    const whenToUse = asString(skill.whenToUse) || undefined;
    out.push({
      kind: 'skill',
      literal: '/' + name,
      name,
      description,
      whenToUse,
      phrases: extractTriggerPhrases([description, whenToUse].filter(Boolean).join('\n')),
      source: typeof skill.source === 'string' ? skill.source : 'service',
      path: typeof skill.path === 'string' ? skill.path : undefined,
      userInvocable: !skill.invocation || skill.invocation.userInvocable !== false,
      modelInvocable: !skill.invocation || skill.invocation.modelInvocable !== false,
    });
  }
  return out;
}

/**
 * Merge and dedupe catalog entries. Skills win over tools with the same literal;
 * service-provided skills win over filesystem duplicates of the same name.
 * @param {object[]} groups
 * @returns {object[]}
 */
export function mergeTriggerCatalog(...groups) {
  const byKey = new Map();
  for (const group of groups) {
    for (const entry of Array.isArray(group) ? group : []) {
      if (!entry || typeof entry.literal !== 'string' || entry.literal.length === 0) continue;
      const key = entry.kind + '\u0000' + entry.literal;
      if (!byKey.has(key)) byKey.set(key, entry);
    }
  }
  return [...byKey.values()];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDistinctiveToolName(name) {
  if (typeof name !== 'string' || name.length < 4) return false;
  if (COMMON_TOOL_WORDS.has(name.toLowerCase())) return false;
  // Names with _ or a namespace separator are unambiguous. Bare names are
  // accepted only when long enough to avoid protecting ordinary English words.
  return name.includes('_') || name.includes('/') || name.length >= 7;
}

function matchingPhrases(entry, text) {
  if (!Array.isArray(entry.phrases) || typeof text !== 'string') return [];
  return entry.phrases.filter((phrase) => typeof phrase === 'string' && phrase.length > 0 && text.includes(phrase));
}

function mentionsEntryName(text, entry) {
  if (typeof text !== 'string') return false;
  if (entry.kind === 'skill') {
    GESTURE_RE.lastIndex = 0;
    for (const match of text.matchAll(GESTURE_RE)) {
      if (match[2] === entry.name) return true;
    }
    return false;
  }
  if (entry.kind === 'tool') {
    if (!isDistinctiveToolName(entry.name)) return false;
    const re = new RegExp('(?<![\\w-])' + escapeRegExp(entry.name) + '(?![\\w-])', 'u');
    return re.test(text);
  }
  return text.includes(entry.literal);
}

/**
 * Select only the catalog literals that occur in this draft. This keeps the
 * model prompt small and avoids protecting unrelated names.
 * @param {object[]} catalog
 * @param {string} text
 * @returns {string[]}
 */
export function selectTriggerLiterals(catalog, text) {
  const out = [];
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    if (!entry || typeof entry.literal !== 'string') continue;
    const phrases = matchingPhrases(entry, text);
    const nameMatched = mentionsEntryName(text, entry);
    if (!nameMatched && phrases.length === 0) continue;
    if (nameMatched && !out.includes(entry.literal)) out.push(entry.literal);
    for (const phrase of phrases) {
      if (!out.includes(phrase)) out.push(phrase);
    }
  }
  return out;
}

/**
 * Render the exact-literal protection rule added to the refinement system
 * prompt. Returns an empty string when the draft has no known trigger.
 * @param {string[]} literals
 * @returns {string}
 */
export function renderTriggerRule(literals) {
  const values = Array.isArray(literals)
    ? [...new Set(literals.filter((v) => typeof v === 'string' && v.length > 0))]
    : [];
  if (values.length === 0) return '';
  return [
    '触发标记保护（最高优先级，必须遵守）：',
    '- 下列内容是用户草稿中可触发技能、插件或工具的真实标识，不是普通文字；必须逐字原样保留，不得翻译、解释、改写、拆分、合并、移动、改变大小写或删除：',
    ...values.map((value) => '- ' + value),
    '- 围绕这些标记改写其余文字；即使你认为可以换成同义词或更自然的说法，也不得替换它们。',
  ].join('\n');
}

/**
 * Count literal occurrences using the same boundary semantics as selection.
 * @param {string} text
 * @param {string} literal
 * @returns {number}
 */
export function countTriggerLiteral(text, literal) {
  if (typeof text !== 'string' || typeof literal !== 'string' || literal.length === 0) return 0;
  if (literal.startsWith('/')) {
    const name = literal.slice(1);
    if (!SKILL_NAME_RE.test(name)) return 0;
    const re = new RegExp('(^|\\s)' + escapeRegExp(literal) + '(?=\\s|$)', 'gu');
    return [...text.matchAll(re)].length;
  }
  // Natural-language trigger phrases (for example "生成 PPT") are matched as
  // exact substrings; single tool identifiers still use word boundaries below.
  if (/\s|[\u3400-\u9fff]/.test(literal)) {
    return text.split(literal).length - 1;
  }
  if (!isDistinctiveToolName(literal)) return 0;
  const re = new RegExp('(?<![\\w-])' + escapeRegExp(literal) + '(?![\\w-])', 'gu');
  return [...text.matchAll(re)].length;
}

/**
 * Compare trigger occurrences in the original and refined text.
 * @param {string} original
 * @param {string} refined
 * @param {string[]} literals
 * @returns {{ok:boolean, missing:string[]}}
 */
export function validateTriggerPreservation(original, refined, literals) {
  const missing = [];
  for (const literal of Array.isArray(literals) ? literals : []) {
    const before = countTriggerLiteral(original, literal);
    if (before === 0) continue;
    const after = countTriggerLiteral(refined, literal);
    if (after < before) missing.push(literal);
  }
  return { ok: missing.length === 0, missing };
}

/**
 * Load the full catalog from a Host scope when available, plus the portable
 * filesystem roots. Never throws because trigger discovery must not break a
 * refinement whose text has no trigger at all.
 * @param {{ cwd?: string, home?: string, env?: object, skillsService?: any, toolsService?: any }} opts
 * @returns {Promise<object[]>}
 */
export async function loadTriggerCatalog(opts = {}) {
  const [filesystemSkills] = await Promise.all([
    discoverFilesystemSkills(opts).catch(() => []),
  ]);
  let serviceSkills = [];
  const skillsService = opts.skillsService;
  if (skillsService && typeof skillsService.list === 'function') {
    try {
      const listed = await skillsService.list({ cwd: opts.cwd || process.cwd() });
      serviceSkills = collectServiceSkills(listed);
    } catch {
      serviceSkills = [];
    }
  }
  let tools = [];
  const toolsService = opts.toolsService;
  if (toolsService && typeof toolsService.schemas === 'function') {
    try {
      tools = collectToolTriggers(toolsService.schemas());
    } catch {
      tools = [];
    }
  }
  return mergeTriggerCatalog(serviceSkills, filesystemSkills, tools);
}
