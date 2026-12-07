// Marca própria: troca o nome (e, se quiser, os ícones) mostrado pelo Habblaud. Roda no HOST, sem dependências:
//   npm run brand:apply -- "Minha Empresa"          # só o nome
//   npm run brand:apply -- infinita-digital         # um pacote de brand/<nome>/ (brand.json + PNGs dos ícones)
//   npm run brand:apply -- "Minha Empresa" --icons C:\meus-icones   # nome + PNGs com os mesmos nomes de client/public/assets/brand/
//   npm run brand:reset                             # volta a "Habblaud" (ícones: git checkout -- client/public/assets/brand)
// Depois, `npm run build` e reinicie o servidor.
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ICON_DIR = join(ROOT, 'client', 'public', 'assets', 'brand');
const rd = (p) => readFileSync(p, 'utf8');
const wr = (p, s) => writeFileSync(p, s);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function setName(name) {
  const brandTs = join(ROOT, 'client', 'src', 'brand.ts');
  wr(brandTs, rd(brandTs).replace(/BRAND_NAME = '.*?';/, `BRAND_NAME = ${JSON.stringify(name).replace(/^"|"$/g, "'")};`));
  const html = join(ROOT, 'client', 'index.html');
  const meta = (k) => new RegExp(`(<meta (?:property|name)="${k}" content=")[^"]*(")`);
  let h = rd(html).replace(/<title>.*?<\/title>/, `<title>${esc(name)}</title>`);
  for (const k of ['og:site_name', 'og:title', 'twitter:title', 'apple-mobile-web-app-title']) h = h.replace(meta(k), `$1${esc(name)}$2`);
  h = h.replace(/(content="O escritório do )[^"]*?( em pixel art)/, `$1${esc(name)}$2`);
  wr(html, h);
  for (const f of [join(ROOT, 'client', 'public', 'manifest.webmanifest'), join(ROOT, 'client', 'public', 'assets', 'manifest.json')]) {
    if (existsSync(f)) wr(f, rd(f).replace(/("(?:short_)?name"\s*:\s*)"[^"]*"/g, `$1${JSON.stringify(name)}`));
  }
}

function copyIcons(dir) {
  const have = new Set(readdirSync(ICON_DIR));
  const png = readdirSync(dir).filter((f) => f.endsWith('.png') && have.has(f));
  for (const f of png) copyFileSync(join(dir, f), join(ICON_DIR, f));
  return png.length;
}

const [cmd, arg, flag, iconsArg] = process.argv.slice(2);
if (cmd === 'reset') { setName('Habblaud'); console.log('Marca: Habblaud. Rode npm run build. Ícones: git checkout -- client/public/assets/brand'); }
else if (cmd === 'apply' && arg) {
  const preset = join(ROOT, 'brand', arg);
  let name = arg, icons = flag === '--icons' ? iconsArg : undefined;
  if (existsSync(join(preset, 'brand.json'))) { name = JSON.parse(rd(join(preset, 'brand.json'))).name; icons = preset; }
  setName(name);
  const n = icons ? copyIcons(resolve(icons)) : 0;
  console.log(`Marca: ${name}${n ? ` (${n} ícones trocados)` : ''}. Rode npm run build e reinicie o servidor.`);
} else { console.log('Uso: npm run brand:apply -- "Nome" [--icons pasta] | <pacote em brand/> | npm run brand:reset'); process.exitCode = 1; }
