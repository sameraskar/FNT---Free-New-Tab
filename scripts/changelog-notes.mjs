import { readFileSync } from 'node:fs';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const changelog = readFileSync('CHANGELOG.md', 'utf8');
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const heading = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm');
const match = heading.exec(changelog);

if (!match) {
  console.error(`No "## [${version}]" section found in CHANGELOG.md`);
  process.exit(1);
}

const start = match.index + match[0].length;
const rest = changelog.slice(start);
const next = /^## \[/m.exec(rest);
const body = (next ? rest.slice(0, next.index) : rest).trim();

if (!body) {
  console.error(`The "## [${version}]" section in CHANGELOG.md is empty`);
  process.exit(1);
}

process.stdout.write(`${body}\n`);
