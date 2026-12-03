import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const dir = process.argv[2];
let touched = 0;
for (const file of walk(dir)) {
  let source = readFileSync(file, 'utf8');
  const before = source;
  source = source.replace(/(from\s+['"])(\.{1,2}\/[^'"]+?)(['"])/g, (m, a, p, c) =>
    /\.[a-z]+$/.test(p) ? m : `${a}${p}.js${c}`,
  );
  source = source.replace(/(^|\n)(\s*)import\s+['"](\.{1,2}\/[^'"]+?)['"]/g, (m, pre, ws, p) =>
    /\.[a-z]+$/.test(p) ? m : `${pre}${ws}import '${p}.js'`,
  );
  source = source.replace(/(import\(\s*['"])(\.{1,2}\/[^'"]+?)(['"]\s*\))/g, (m, a, p, c) =>
    /\.[a-z]+$/.test(p) ? m : `${a}${p}.js${c}`,
  );
  if (source !== before) {
    writeFileSync(file, source);
    touched += 1;
  }
}
console.log(`fixed import specifiers in ${touched} file(s)`);
