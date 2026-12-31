import path from 'node:path';
import { FlagDriftError } from './types.js';

// Node 20 has no path.matchesGlob. A whole ** component can cross directory
// boundaries; ordinary wildcards stay inside one name.
function compilePattern(pattern: string): RegExp {
  const parts = pattern.split('/');
  const source = parts.map((part, index) => {
    const last = index === parts.length - 1;
    if (part === '**') return last ? '.*' : '(?:[^/]+/)*';
    const name = part.replace(/\*+|[?^$.+(){}[\]|]/g, (token) => {
      if (token.startsWith('*')) return '[^/]*';
      if (token === '?') return '[^/]';
      return '\\' + token;
    });
    return name + (last ? '' : '/');
  }).join('');

  // A matched directory also excludes descendants supplied by a second --docs.
  const start = pattern.replace(/\/$/, '').includes('/') ? '^' : '(?:^|/)';
  const end = pattern.endsWith('/') ? '' : '(?:/|$)';
  return new RegExp(start + source + end, 'u');
}

export function createDocExcluder(patterns: string[], docArgs: string[]) {
  if (patterns.length === 0) return () => false;
  const relative: RegExp[] = [];
  const absolute: RegExp[] = [];
  for (const raw of patterns) {
    const pattern = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    if (!pattern.trim()) throw new FlagDriftError('--exclude requires a non-empty pattern.');
    const target = path.isAbsolute(pattern) ? absolute : relative;
    target.push(compilePattern(pattern));
  }

  const roots = new Set([process.cwd(), ...docArgs.map((arg) => path.resolve(arg))]);
  return (file: string, directory: boolean): boolean => {
    const slash = directory ? '/' : '';
    const matches = (rules: RegExp[], candidate: string) => {
      const normalized = candidate.split(path.sep).join('/') + slash;
      return rules.some((rule) => rule.test(normalized));
    };
    if (absolute.length && matches(absolute, file)) return true;
    if (!relative.length) return false;
    for (const root of roots) {
      const rel = path.relative(root, file);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      if (matches(relative, rel || path.basename(file))) return true;
    }
    return false;
  };
}
