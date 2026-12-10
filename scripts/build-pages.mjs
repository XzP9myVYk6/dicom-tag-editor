#!/usr/bin/env node
/**
 * Generates the localized static landing pages from `index.html`:
 *   - `index.html`    → English (x-default), served at https://dcm.tyty.uk/
 *   - `ko/index.html` → Korean, served at https://dcm.tyty.uk/ko/
 *
 * Crawlers index the HTML as served, so every `data-i18n*` element, the <head> SEO metadata,
 * and the hreflang/canonical links are baked in per language instead of only being swapped by JS.
 * `index.html` is both the template and the English output, so the script is idempotent.
 *
 * Usage: node scripts/build-pages.mjs          (write files)
 *        node scripts/build-pages.mjs --check  (exit 1 if committed files are stale)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLang, setLang, t } from '../src/i18n.js';

export const SITE_ORIGIN = 'https://dcm.tyty.uk';

export const PAGES = {
  en: {
    file: 'index.html',
    url: `${SITE_ORIGIN}/`,
    assetPrefix: './',
    htmlLang: 'en',
    title: 'DICOM Tag Editor — Free Online DICOM Viewer, Editor & Compare (No Upload)',
    description: 'Free online DICOM tag editor that runs 100% in your browser with zero upload. View and edit DICOM metadata (5,000+ PS3.6 & MPPS tags), compare two .dcm files side by side, validate VR, anonymize PHI, export dcmdump/JSON, and save byte-preserving .dcm files.',
    keywords: 'DICOM tag editor, DICOM metadata viewer, online DICOM editor, DICOM compare, compare DICOM tags, DICOM anonymizer, DICOM VR validator, dcmdump online, MPPS DICOM tags, PS3.6 dictionary, local DICOM viewer, browser DICOM tool',
    ogTitle: 'DICOM Tag Editor — Free Online DICOM Tag Viewer, Editor & Compare',
    ogDescription: 'Edit 5,000+ PS3.6 & MPPS DICOM tags, compare two .dcm files side by side, validate VR rules, anonymize PHI, and preview PixelData W/L directly in your browser with zero server upload.',
    ogLocale: 'en_US',
    ogLocaleAlternate: 'ko_KR',
    ldName: 'DICOM Tag Editor',
    ldAlternateName: ['Online DICOM Tag Editor', 'Free Online DICOM Tag Editor'],
    ldInLanguage: 'en',
    treeAriaLabel: 'DICOM tags',
    altLink: { lang: 'ko', label: '한국어' },
  },
  ko: {
    file: 'ko/index.html',
    url: `${SITE_ORIGIN}/ko/`,
    assetPrefix: '../',
    htmlLang: 'ko',
    title: 'DICOM 태그 편집기 (DICOM Tag Editor) — 무료 온라인 DICOM 뷰어 · 헤더 수정 · 비교',
    description: '서버 업로드 없이 브라우저에서 100% 로컬로 동작하는 무료 온라인 DICOM 태그 편집기. DICOM 헤더·메타데이터 조회/수정(PS3.6·MPPS 5,000+ 태그), 두 .dcm 파일 나란히 비교, VR 검증, 개인정보 익명화, dcmdump/JSON 내보내기, 원본 바이트 보존 저장을 지원합니다.',
    keywords: 'DICOM 태그 편집기, DICOM 헤더 수정, DICOM 비교, DICOM 뷰어, DICOM 익명화, 온라인 DICOM 편집기, DICOM tag editor, DICOM metadata viewer, dcmdump online, MPPS DICOM tags, PS3.6 dictionary',
    ogTitle: 'DICOM 태그 편집기 — 무료 온라인 DICOM 뷰어 · 편집 · 비교',
    ogDescription: 'PS3.6·MPPS 5,000+ DICOM 태그 편집, 두 .dcm 파일 나란히 비교, VR 검증, 개인정보 익명화, PixelData W/L 프리뷰까지 서버 전송 없이 브라우저에서 바로.',
    ogLocale: 'ko_KR',
    ogLocaleAlternate: 'en_US',
    ldName: 'DICOM 태그 편집기 (DICOM Tag Editor)',
    ldAlternateName: ['DICOM Tag Editor', '온라인 DICOM 태그 편집기'],
    ldInLanguage: 'ko',
    treeAriaLabel: 'DICOM 태그',
    altLink: { lang: 'en', label: 'English' },
  },
};

// Toolbar buttons whose tooltips main.js sets imperatively (no data-i18n-title).
const TITLE_KEYS_BY_ID = {
  'btn-open': 'btnOpenTitle',
  'btn-files': 'btnFilesTitle',
  'btn-undo': 'btnUndoTitle',
  'btn-redo': 'btnRedoTitle',
  'btn-edit-menu': 'btnEditTitle',
  'btn-diff': 'btnDiffTitle',
  'btn-save-main': 'btnSaveAsTitle',
  'btn-save-menu': 'btnSaveMenuTitle',
  'btn-settings': 'btnSettingsTitle',
};

const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;');

function translate(key) {
  const val = t(key);
  if (val === key) throw new Error(`Missing i18n key: ${key}`);
  return val;
}

/** Replace the inner HTML of every element carrying `data-i18n` / `data-i18n-html`. */
function replaceElementContents(html) {
  const openRe = /<([a-zA-Z][\w-]*)\b([^>]*?)\sdata-i18n(-html)?="([^"]+)"([^>]*)>/g;
  let out = '';
  let cursor = 0;
  let m;
  while ((m = openRe.exec(html))) {
    const [openTag, tag, , isHtml, key] = m;
    const contentStart = m.index + openTag.length;
    // Find the matching close tag, honouring nested elements of the same name.
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let close;
    while (depth > 0 && (close = tagRe.exec(html))) depth += close[1] ? -1 : 1;
    if (depth !== 0) throw new Error(`Unclosed <${tag} data-i18n="${key}">`);
    const val = translate(key);
    out += html.slice(cursor, contentStart) + (isHtml ? val : escapeText(val));
    cursor = close.index;
    openRe.lastIndex = close.index;
  }
  return out + html.slice(cursor);
}

function replaceAttr(html, re, value) {
  if (!re.test(html)) throw new Error(`Pattern not found: ${re}`);
  return html.replace(re, (_, pre, post) => `${pre}${escapeAttr(value)}${post}`);
}

export function renderPage(template, lang) {
  const page = PAGES[lang];
  const prevLang = getLang();
  setLang(lang);
  try {
    return renderPageWithCurrentLang(template, page);
  } finally {
    setLang(prevLang);
  }
}

function renderPageWithCurrentLang(template, page) {
  let html = template;

  html = html.replace(/<html lang="[^"]*"/, `<html lang="${page.htmlLang}"`);
  html = replaceElementContents(html);
  html = html.replace(/(data-i18n-title="([^"]+)"[^>]*?\stitle=")[^"]*(")/g, (_, pre, key, post) => `${pre}${escapeAttr(translate(key))}${post}`);
  html = html.replace(/(\stitle=")[^"]*("[^>]*?data-i18n-title="([^"]+)")/g, (_, pre, post, key) => `${pre}${escapeAttr(translate(key))}${post}`);
  html = html.replace(/(data-i18n-placeholder="([^"]+)"[^>]*?\splaceholder=")[^"]*(")/g, (_, pre, key, post) => `${pre}${escapeAttr(translate(key))}${post}`);
  html = html.replace(/(\splaceholder=")[^"]*("[^>]*?data-i18n-placeholder="([^"]+)")/g, (_, pre, post, key) => `${pre}${escapeAttr(translate(key))}${post}`);
  for (const [id, key] of Object.entries(TITLE_KEYS_BY_ID)) {
    html = replaceAttr(html, new RegExp(`(id="${id}"[^>]*?\\stitle=")[^"]*(")`), translate(key));
  }
  html = replaceAttr(html, /(id="tree-body"[^>]*?\saria-label=")[^"]*(")/, page.treeAriaLabel);

  // <head> SEO metadata
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeText(page.title)}</title>`);
  html = replaceAttr(html, /(<meta name="description" content=")[^"]*(")/, page.description);
  html = replaceAttr(html, /(<meta name="keywords" content=")[^"]*(")/, page.keywords);
  html = replaceAttr(html, /(<meta property="og:title" content=")[^"]*(")/, page.ogTitle);
  html = replaceAttr(html, /(<meta property="og:description" content=")[^"]*(")/, page.ogDescription);
  html = replaceAttr(html, /(<meta property="og:url" content=")[^"]*(")/, page.url);
  html = replaceAttr(html, /(<meta property="og:locale" content=")[^"]*(")/, page.ogLocale);
  html = replaceAttr(html, /(<meta property="og:locale:alternate" content=")[^"]*(")/, page.ogLocaleAlternate);
  html = replaceAttr(html, /(<meta name="twitter:title" content=")[^"]*(")/, page.ogTitle);
  html = replaceAttr(html, /(<meta name="twitter:description" content=")[^"]*(")/, page.ogDescription);
  html = replaceAttr(html, /(<link rel="canonical" href=")[^"]*(")/, page.url);
  const alternates = [
    `<link rel="alternate" hreflang="en" href="${PAGES.en.url}" />`,
    `<link rel="alternate" hreflang="ko" href="${PAGES.ko.url}" />`,
    `<link rel="alternate" hreflang="x-default" href="${PAGES.en.url}" />`,
  ].join('\n  ');
  html = html.replace(
    /<link rel="alternate" hreflang="[^"]+" href="[^"]*" \/>(?:\r?\n[ \t]*<link rel="alternate" hreflang="[^"]+" href="[^"]*" \/>)*/,
    alternates
  );

  // Localize JSON-LD structured data so WebApplication and FAQPage match the page language & URL.
  html = html.replace(
    /(<script type="application\/ld\+json">\r?\n)([\s\S]*?)(\r?\n[ \t]*<\/script>)/,
    (_, open, rawJson, close) => {
      const ld = JSON.parse(rawJson);
      const appNode = ld['@graph']?.find((item) => item['@type'] === 'WebApplication');
      if (appNode) {
        appNode.name = page.ldName;
        appNode.alternateName = page.ldAlternateName;
        appNode.url = page.url;
        appNode.description = page.description;
        appNode.inLanguage = page.ldInLanguage;
      }
      const faqNode = ld['@graph']?.find((item) => item['@type'] === 'FAQPage');
      if (faqNode) {
        faqNode.mainEntity = [1, 2, 3, 4, 5].map((n) => ({
          '@type': 'Question',
          name: translate(`seoFaq${n}Q`),
          acceptedAnswer: {
            '@type': 'Answer',
            text: translate(`seoFaq${n}A`),
          },
        }));
      }
      const indented = JSON.stringify(ld, null, 2).replace(/^/gm, '  ');
      return `${open}${indented}${close}`;
    }
  );

  // Same-origin asset paths are relative to the page directory.
  html = html.replace(/(\s(?:href|src)=")(?:\.\.?\/)(?=src\/|icons\/|vendor\/|manifest\.webmanifest)/g, `$1${page.assetPrefix}`);

  // Crawlable link to the other language page (main.js keeps it in sync at runtime).
  const altHref = page.altLink.lang === 'en' ? page.assetPrefix : `${page.assetPrefix}ko/`;
  html = html.replace(
    /<a class="lang-alt-link"[^>]*>[^<]*<\/a>/,
    `<a class="lang-alt-link" id="lang-alt-link" href="${altHref}" hreflang="${page.altLink.lang}" lang="${page.altLink.lang}">${page.altLink.label}</a>`
  );
  return html;
}

export function buildPages(rootUrl = new URL('../', import.meta.url)) {
  const template = readFileSync(new URL('index.html', rootUrl), 'utf8');
  return Object.fromEntries(Object.keys(PAGES).map((lang) => [PAGES[lang].file, renderPage(template, lang)]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = new URL('../', import.meta.url);
  const outputs = buildPages(root);
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [file, html] of Object.entries(outputs)) {
    const target = new URL(file, root);
    let current = null;
    try { current = readFileSync(target, 'utf8'); } catch { /* missing */ }
    if (current === html) continue;
    if (check) {
      console.error(`stale: ${file}`);
      stale = true;
    } else {
      mkdirSync(new URL('.', target), { recursive: true });
      writeFileSync(target, html);
      console.log(`wrote ${file}`);
    }
  }
  if (stale) {
    console.error('Run `node scripts/build-pages.mjs` and commit the result.');
    process.exit(1);
  }
}
