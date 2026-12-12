#!/usr/bin/env node
// Regenerates the effect catalog artifacts from shared/effect-registry.json:
//   src/effects/effectRegistry.data.js
//   ios/FinalCut/Models/EffectRegistry.generated.swift
//   src/test/fixtures/effects/catalog.snapshot.json
//
// The drift test imports the renderers below and fails when a committed
// artifact disagrees with the JSON.
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EFFECT_REGISTRY_PATH = path.join(root, 'shared', 'effect-registry.json');
export const EFFECT_DATA_PATH = path.join(root, 'src', 'effects', 'effectRegistry.data.js');
export const EFFECT_SWIFT_PATH = path.join(root, 'ios', 'FinalCut', 'Models', 'EffectRegistry.generated.swift');
export const EFFECT_SNAPSHOT_PATH = path.join(root, 'src', 'test', 'fixtures', 'effects', 'catalog.snapshot.json');

export function loadEffectRegistry(json = readFileSync(EFFECT_REGISTRY_PATH, 'utf8')) {
  return JSON.parse(json);
}

function sortedEffects(registry) {
  return [...registry.effects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function renderDataModule(registry) {
  const canonical = { ...registry, effects: sortedEffects(registry) };
  return `// Generated from shared/effect-registry.json by scripts/generate-effect-catalog.js.\n// Do not edit. Run \`npm run schema:effects\`.\nexport const effectRegistry = ${JSON.stringify(canonical, null, 2)};\n`;
}

function swiftString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function swiftStringArray(values) {
  if (!values || !values.length) return '[]';
  return `[${values.map(swiftString).join(', ')}]`;
}

function swiftNumber(value) {
  if (value === undefined || value === null) return 'nil';
  return Number.isInteger(value) ? String(value) : String(value);
}

function swiftParam(param) {
  const fields = [
    `name: ${swiftString(param.name)}`,
    `type: ${swiftString(param.type)}`,
    `required: ${param.required ? 'true' : 'false'}`,
    `min: ${swiftNumber(param.min)}`,
    `max: ${swiftNumber(param.max)}`,
    `exclusiveMin: ${param.exclusiveMin ? 'true' : 'false'}`,
    `defaultNumber: ${typeof param.default === 'number' ? swiftNumber(param.default) : 'nil'}`,
    `defaultString: ${typeof param.default === 'string' ? swiftString(param.default) : 'nil'}`,
    `enumValues: ${swiftStringArray(param.enum)}`,
  ];
  return `Param(${fields.join(', ')})`;
}

function swiftMap(map) {
  const entries = Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!entries.length) return '[:]';
  return `[${entries.map(([key, value]) => `${swiftString(key)}: ${swiftString(value)}`).join(', ')}]`;
}

function swiftEffect(effect) {
  const params = effect.params.map(swiftParam).join(', ');
  const kind = effect.ios && effect.ios.kind ? swiftString(effect.ios.kind) : 'nil';
  return [
    '    EffectSpec(',
    `      id: ${swiftString(effect.id)},`,
    `      category: ${swiftString(effect.category)},`,
    `      summary: ${swiftString(effect.summary)},`,
    `      media: ${swiftStringArray(effect.media)},`,
    `      params: [${params}],`,
    `      iosKind: ${kind},`,
    `      serverOperation: ${swiftString(effect.server.operation)},`,
    `      serverChannel: ${swiftString(effect.server.channel)},`,
    `      argMap: ${swiftMap(effect.server.args)}`,
    '    )',
  ].join('\n');
}

export function effectIndexLine(registry) {
  const byCategory = new Map();
  for (const effect of sortedEffects(registry)) {
    if (!byCategory.has(effect.category)) byCategory.set(effect.category, []);
    byCategory.get(effect.category).push(effect.id);
  }
  const body = [...byCategory.keys()].sort()
    .map(category => `${category}: ${byCategory.get(category).sort().join(', ')}`)
    .join(' | ');
  return `Effect index (use apply_effect / clear_effect; call list_effects for parameters): ${body}`;
}

export function renderSwift(registry) {
  const effects = sortedEffects(registry).map(swiftEffect).join(',\n');
  return `// Generated from shared/effect-registry.json by scripts/generate-effect-catalog.js.
// Do not edit. Run \`npm run schema:effects\`.

/// Effect names, parameter constraints, and iOS/server mapping.
/// Both this file and the Node registry are generated from the same JSON.
enum EffectCatalog {
    struct Param: Equatable {
        var name: String
        var type: String
        var required: Bool
        var min: Double?
        var max: Double?
        var exclusiveMin: Bool
        var defaultNumber: Double?
        var defaultString: String?
        var enumValues: [String]
    }

    struct EffectSpec: Equatable {
        var id: String
        var category: String
        var summary: String
        var media: [String]
        var params: [Param]
        var iosKind: String?
        var serverOperation: String
        var serverChannel: String
        var argMap: [String: String]
    }

    static let indexPrompt = ${swiftString(effectIndexLine(registry))}

    static let effects: [EffectSpec] = [
${effects}
    ]

    static func spec(_ id: String) -> EffectSpec? {
        effects.first { $0.id == id }
    }
}
`;
}

export function renderSnapshot(registry, tools) {
  const body = {
    index: effectIndexLine(registry),
    effectIds: sortedEffects(registry).map(effect => effect.id),
    tools,
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

async function main() {
  const registry = loadEffectRegistry();
  mkdirSync(path.dirname(EFFECT_SNAPSHOT_PATH), { recursive: true });
  writeFileSync(EFFECT_DATA_PATH, renderDataModule(registry));
  const { validateRegistry, effectIndexPrompt } = await import('../src/effects/effectModel.js');
  const { effectTools } = await import('../src/effects/effectTools.js');
  const errors = validateRegistry(registry);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  if (effectIndexPrompt(registry) !== effectIndexLine(registry)) {
    console.error('effect index drifted between the generator and effectModel');
    process.exit(1);
  }
  writeFileSync(EFFECT_SWIFT_PATH, renderSwift(registry));
  writeFileSync(EFFECT_SNAPSHOT_PATH, renderSnapshot(registry, effectTools));
  console.log('Wrote effect catalog data, Swift, and schema snapshot');
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) main();
