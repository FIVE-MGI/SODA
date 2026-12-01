// Minimal glob -> RegExp. Supports ** (any depth), * (within a path segment), ?, {a,b,c},
// and [...] character classes. A pattern without '/' matches the BASENAME at any depth
// ('*.h5' == '**/*.h5'). Matching is case-sensitive unless { nocase: true }.
const cache = new Map();

export function globToRegExp(glob, { nocase = false } = {}) {
  const key = (nocase ? 'i:' : 's:') + glob;
  let re = cache.get(key);
  if (re) return re;
  let g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!g.includes('/')) g = '**/' + g;
  let src = '^';
  let inBrace = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        // '**/' -> any number of segments (incl. none); '**' at end -> anything
        if (g[i + 2] === '/') { src += '(?:.*/)?'; i += 2; }
        else { src += '.*'; i += 1; }
      } else src += '[^/]*';
    } else if (c === '?') src += '[^/]';
    else if (c === '{') { src += '(?:'; inBrace++; }
    else if (c === '}' && inBrace) { src += ')'; inBrace--; }
    else if (c === ',' && inBrace) src += '|';
    else if (c === '[') {
      const j = g.indexOf(']', i + 1);
      if (j < 0) { src += '\\['; continue; }
      let cls = g.slice(i + 1, j).replace(/\\/g, '\\\\');
      if (cls[0] === '!') cls = '^' + cls.slice(1);
      src += '[' + cls + ']';
      i = j;
    } else src += c.replace(/[.+^$()|\\/]/g, '\\$&');
  }
  src += '$';
  re = new RegExp(src, nocase ? 'i' : '');
  cache.set(key, re);
  return re;
}

export function globMatch(glob, path, opts) {
  if (typeof glob === 'function') return !!glob(path);
  if (glob instanceof RegExp) return glob.test(path);
  return globToRegExp(glob, opts).test(path);
}

/** Turn a "wanted" spec (function | glob | glob[] | RegExp) into a predicate (path, size) -> bool. */
export function toPredicate(spec, opts) {
  if (spec == null) return () => false;
  if (typeof spec === 'function') return spec;
  const list = Array.isArray(spec) ? spec : [spec];
  return (path) => list.some((g) => globMatch(g, path, opts));
}
