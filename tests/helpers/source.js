import fs from 'node:fs';
import { parsers } from 'prettier/plugins/babel';

export const sourceAST = (file) => parsers.babel.parse(fs.readFileSync(file, 'utf8'), {}).program;

export function nodes(root, predicate) {
  const matches = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type && predicate(node)) matches.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'comments', 'tokens', 'extra'].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(root);
  return matches;
}

export const exportedAction = (file, name) =>
  nodes(sourceAST(file), (node) => node.type === 'VariableDeclarator' && node.id.name === name)[0]
    .init;

export const hasField = (root, field, valueName) =>
  nodes(
    root,
    (node) =>
      node.type === 'ObjectProperty' && node.key.name === field && node.value.name === valueName,
  ).length > 0;
