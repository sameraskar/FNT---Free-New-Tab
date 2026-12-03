import { readFileSync, writeFileSync } from 'node:fs';

const real = JSON.parse(readFileSync('samples/infinityBackup-2026-12-1.infinity', 'utf8'));
const fixture = structuredClone(real);
let n = 0;
for (const page of fixture.data.site.sites) {
  for (const dial of page) {
    n += 1;
    dial.name = `Example site ${n}`;
    dial.target = `https://example.com/site-${n}`;
    dial.uuid = `anon-${n}`;
    dial.bgImage = `https://cdn.example.com/icon-${n}.png`;
    dial.bgColor = '#333333';
    dial.bgText = '#ffffff';
    dial.bgFont = '#ffffff';
    dial.bgColorImage = '#222222';
  }
}
fixture.data.weather.list[0].name = 'Example City';
fixture.data.weather.list[0].cid = 'X0000';
fixture.data.note.list[0].content = '';
fixture.data.note.list[0].title = '';
fixture.time = 1735689600000;
writeFileSync('tests/fixtures/infinity-anonymised.infinity', JSON.stringify(fixture, null, 2));
console.log('fixture written with', n, 'dials');
