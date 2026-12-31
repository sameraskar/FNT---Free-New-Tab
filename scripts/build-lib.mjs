import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { zipSync } from 'fflate';
import ts from 'typescript';

const ROOT = process.cwd();
const BUILD = join(ROOT, '.build');
const DIST = join(ROOT, 'dist');

const configSource = readFileSync(join(ROOT, 'src/config.ts'), 'utf8');
const APP_NAME = configSource.match(/APP_NAME = '([^']+)'/)?.[1] ?? 'Free New Tab';
const SHORT_NAME = configSource.match(/APP_SHORT_NAME = '([^']+)'/)?.[1] ?? APP_NAME;
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const APP_VERSION = pkg.version;

// Firefox add-on identity pinned by the live Mozilla Add-ons listing; changing
// this ID would orphan existing Firefox users on update.
const GECKO = {
  id: 'freenewtab@example.com',
  strict_min_version: '140.0',
  data_collection_permissions: { required: ['none'] },
};

function manifestFor(browser) {
  const base = {
    manifest_version: 3,
    name: APP_NAME,
    short_name: SHORT_NAME,
    version: APP_VERSION,
    description: 'Speed dials, folders, notes, to-dos, and optional encrypted sync in your new tab. Stored locally with no account required.',
    // The default policy is pinned here instead of relying on the browser's
    // default, so a future change cannot widen what the page may load.
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
    },
    chrome_url_overrides: { newtab: 'newtab.html' },
    action: { default_title: APP_NAME },
    icons: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
  };
  if (browser === 'chromium') {
    base.permissions = ['storage', 'favicon'];
    base.optional_permissions = ['bookmarks', 'history', 'management', 'topSites'];
    base.optional_host_permissions = ['https://*/*', 'http://*/*'];
    base.background = { service_worker: 'background.js' };
  } else {
    base.permissions = ['storage'];
    base.optional_permissions = ['bookmarks', 'history', 'management', 'topSites'];
    base.optional_host_permissions = ['https://*/*', 'http://*/*'];
    base.background = { scripts: ['background.js'] };
    base.browser_specific_settings = {
      gecko: { ...GECKO, data_collection_permissions: { required: [...GECKO.data_collection_permissions.required] } },
    };
  }
  return base;
}

function compactEmittedJs(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, false);
  const templateSpans = [];
  const visit = (node) => {
    if (ts.isTemplateLiteral(node)) {
      templateSpans.push([node.getStart(sf), node.getEnd()]);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const inTemplate = (offset) => templateSpans.some(([s, e]) => offset > s && offset < e);
  const lines = source.split(/\r?\n/);
  const out = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineLen = rawLine.length;
    const sepLen = source[offset + lineLen] === '\r' ? 2 : 1;
    if (inTemplate(offset)) {
      out.push(rawLine);
    } else {
      const trimmed = rawLine.replace(/^[ \t]+/, '');
      if (trimmed.length > 0) out.push(trimmed);
    }
    offset += lineLen + sepLen;
  }
  return `${out.join('\n')}\n`;
}

function fixSpecifiers(file) {
  let source = readFileSync(file, 'utf8');
  source = source.replace(/(from\s+['"])(\.{1,2}\/[^'"]+?)(['"])/g, (m, a, p, c) =>
    /\.[a-z]+$/.test(p) ? m : `${a}${p}.js${c}`,
  );
  source = source.replace(/(^|\n)(\s*)import\s+['"](\.{1,2}\/[^'"]+?)['"]/g, (m, pre, ws, p) =>
    /\.[a-z]+$/.test(p) ? m : `${pre}${ws}import '${p}.js'`,
  );
  source = source.replace(/(import\(\s*['"])(\.{1,2}\/[^'"]+?)(['"]\s*\))/g, (m, a, p, c) =>
    /\.[a-z]+$/.test(p) ? m : `${a}${p}.js${c}`,
  );
  source = compactEmittedJs(file, source);
  writeFileSync(file, source);
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function copyDir(from, to) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true });
}

async function build(kind) {
  const browsers = kind ? [kind] : ['chromium', 'firefox'];
  rmSync(DIST, { recursive: true, force: true });
  rmSync(BUILD, { recursive: true, force: true });
  execFileSync('node', [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const jsFiles = walk(BUILD).filter((f) => f.endsWith('.js'));
  for (const file of jsFiles) {
    fixSpecifiers(file);
    const stamped = readFileSync(file, 'utf8').split('__APP_VERSION__').join(APP_VERSION);
    writeFileSync(file, stamped);
  }

  for (const browser of browsers) {
    const out = join(DIST, browser);
    mkdirSync(out, { recursive: true });

    for (const file of jsFiles) {
      const rel = file.slice(BUILD.length + 1);
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      cpSync(file, join(out, rel));
    }

    cpSync(join(ROOT, 'src/styles.css'), join(out, 'styles.css'));
    cpSync(join(ROOT, 'src/newtab.html'), join(out, 'newtab.html'));
    // Only ship bundled SVG wallpaper presets; never bundle unreferenced local files.
    const wpSrc = join(ROOT, 'assets/wallpapers');
    const wpOut = join(out, 'wallpapers');
    if (existsSync(wpSrc)) {
      mkdirSync(wpOut, { recursive: true });
      for (const entry of readdirSync(wpSrc)) {
        if (entry.endsWith('.svg')) cpSync(join(wpSrc, entry), join(wpOut, entry));
      }
    }
    copyDir(join(ROOT, 'assets/icons'), join(out, 'icons'));

    writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifestFor(browser), null, 2));

    // guard: no external vendor hosts or third party reference material may ever ship
    const forbidden = /inftab|weatheroffer/i;
    for (const file of walk(out)) {
      const rel = file.slice(out.length + 1);
      if (/\.(js|html|json|css|svg)$/.test(rel) && forbidden.test(readFileSync(file, 'utf8'))) {
        throw new Error(`Vendor host string leaked into build: ${rel}`);
      }
    }
  }

  for (const browser of browsers) {
    const out = join(DIST, browser);
    const files = {};
    for (const file of walk(out)) {
      const rel = file.slice(out.length + 1).split('\\').join('/');
      files[rel] = new Uint8Array(readFileSync(file));
    }
    const zipped = zipSync(files, { level: 9 });
    writeFileSync(join(DIST, `${browser}.zip`), zipped);
    const unpacked = walk(out).reduce((sum, f) => sum + statSync(f).size, 0);
    console.log(
      `${browser}: unpacked ${(unpacked / 1024).toFixed(1)} KB, zipped ${(zipped.length / 1024).toFixed(1)} KB`,
    );
  }
}

export { build, manifestFor };
