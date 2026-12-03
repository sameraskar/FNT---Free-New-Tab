import { writeFileSync, mkdirSync } from 'node:fs';

const defs = [
  { file: 'quiet-dusk', base: ['#1d2634', '#101317'], glow: ['#4F8DF7', 'rgba(79,141,247,0)'], ring: '#4F8DF7' },
  { file: 'slate-horizon', base: ['#323a43', '#111417'], glow: ['#8fa3b8', 'rgba(143,163,184,0)'], ring: '#b9c7d6' },
  { file: 'moss-light', base: ['#22332c', '#0f1513'], glow: ['#6fb59a', 'rgba(111,181,154,0)'], ring: '#8fd0b6' },
  { file: 'ember-ridge', base: ['#3a2722', '#130f0f'], glow: ['#e08a63', 'rgba(224,138,99,0)'], ring: '#f0a37c' },
  { file: 'tide', base: ['#1d303a', '#0d1317'], glow: ['#5fa8c4', 'rgba(95,168,196,0)'], ring: '#8cc6dc' },
  { file: 'paper-night', base: ['#232629', '#101214'], glow: ['#c9ced4', 'rgba(201,206,212,0)'], ring: '#dfe3e7' },
];

mkdirSync('assets/wallpapers', { recursive: true });
for (const d of defs) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080" role="img" aria-label="${d.file.replace(/-/g, ' ')}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${d.base[0]}"/>
      <stop offset="1" stop-color="${d.base[1]}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.72" cy="0.18" r="0.75">
      <stop offset="0" stop-color="${d.glow[0]}" stop-opacity="0.20"/>
      <stop offset="0.55" stop-color="${d.glow[1]}" stop-opacity="0"/>
      <stop offset="1" stop-color="${d.glow[1]}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="veil" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#000" stop-opacity="0"/>
      <stop offset="1" stop-color="#000" stop-opacity="0.35"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#bg)"/>
  <rect width="1920" height="1080" fill="url(#glow)"/>
  <g fill="none" stroke="${d.ring}" stroke-opacity="0.12">
    <circle cx="1480" cy="250" r="300"/>
    <circle cx="1480" cy="250" r="420"/>
    <circle cx="380" cy="880" r="260"/>
  </g>
  <path d="M0 780 C 420 690, 720 860, 1080 760 S 1680 640, 1920 720 L1920 1080 L0 1080 Z" fill="#000" opacity="0.12"/>
  <rect width="1920" height="1080" fill="url(#veil)"/>
</svg>`;
  writeFileSync(`assets/wallpapers/${d.file}.svg`, svg);
}
console.log('wallpapers written');
