'use strict';
const { fetchApi } = require('@libs/fetch');
const { load } = require('cheerio');
const { NovelStatus } = require('@libs/novelStatus');

const SITE = 'https://kjnovels.com';
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const escapeRx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function localPath(href) {
  const s = String(href || '').trim().replace(/^https:\/\/kjnovels\.com(?=\/)/i, '').split(/[?#]/)[0].replace(/\/$/, '');
  return /^\/novel\/[\w%-]+(?:\/[\w%-]+)?$/i.test(s) ? s : '';
}
function imageUrl(src) {
  if (!src || /^data:/i.test(src)) return undefined;
  if (/^https?:\/\//i.test(src)) return src;
  if (src.startsWith('//')) return 'https:' + src;
  return SITE + '/' + src.replace(/^\//, '');
}
function chapterInfo(path) {
  const match = path.match(/\/chapter-(\d+(?:[.-]\d+)?)(?:-(.*))?$/i);
  if (!match) return null;
  const chapterNumber = Number(match[1].replace('-', '.'));
  let title = (match[2] || '').replace(/-/g, ' ');
  try { title = decodeURIComponent(title); } catch (_) {}
  title = title.replace(/\b\w/g, c => c.toUpperCase());
  return { path, chapterNumber, name: title ? `Chapter ${chapterNumber}: ${title}` : `Chapter ${chapterNumber}` };
}
class KJNovelsPlugin {
  constructor() {
    this.id = 'kjNovels'; this.name = 'KJNovels'; this.site = SITE;
    this.version = '0.1.0'; this.icon = 'icon.png';
  }
  resolveUrl(path) { return SITE + String(path).replace(/^https:\/\/kjnovels\.com/i, ''); }
  async html(url) {
    const response = await fetchApi(url);
    if (!response.ok) throw new Error(`KJNovels returned HTTP ${response.status}. Open the website to check access.`);
    const html = await response.text();
    if (!html) throw new Error('KJNovels returned an empty page.');
    return html;
  }
  listings(html) {
    const $ = load(html), items = new Map();
    $('a[href]').each((_, el) => {
      const a = $(el), path = localPath(a.attr('href'));
      if (!/^\/novel\/[^/]+$/.test(path)) return;
      const img = a.find('img').first();
      const heading = clean(a.find('h1,h2,h3,h4').first().text());
      const text = clean(a.text());
      const alt = clean(img.attr('alt')).replace(/\s*-\s*Cover Image$/i, '');
      const name = heading || alt || (text && !/^(ongoing|completed|hiatus|translated|n\/a|\d|start reading|view details)/i.test(text) ? text : '');
      const cover = imageUrl(img.attr('data-src') || img.attr('src'));
      const old = items.get(path) || { path };
      if (name && (!old.name || heading || (!alt && text))) old.name = name;
      if (cover && !old.cover) old.cover = cover;
      items.set(path, old);
    });
    return [...items.values()].filter(x => x.name);
  }
  async popularNovels(pageNo, options = {}) {
    // The observed catalogue fits on one page. Stop when it has no next link.
    let url = SITE + (options.showLatestNovels ? '/browse?order=desc&sort=updated' : '/browse?sort=views');
    for (let page = 1; page <= pageNo; page++) {
      const html = await this.html(url);
      if (page === pageNo) return this.listings(html);
      const $ = load(html);
      const next = $('a[rel=next],a[aria-label="Next page"],a[aria-label="Go to next page"]').first().attr('href');
      if (!next || !/^(?:https:\/\/kjnovels\.com)?\/browse(?:\?|$)/.test(next)) return [];
      url = next.startsWith('/') ? SITE + next : next;
    }
    return [];
  }
  async searchNovels(searchTerm, pageNo) {
    // Local catalogue search avoids guessing the site's client-side search API.
    if (pageNo !== 1) return [];
    const terms = clean(searchTerm).toLowerCase().split(' ').filter(Boolean);
    const all = new Map();
    for (let page = 1; page <= 5; page++) {
      const novels = await this.popularNovels(page);
      let added = 0;
      for (const n of novels) if (!all.has(n.path)) { all.set(n.path, n); added++; }
      if (!added) break;
    }
    return [...all.values()].filter(n => terms.every(t => n.name.toLowerCase().includes(t)));
  }
  async parseNovel(novelPath) {
    const path = localPath(novelPath);
    if (!/^\/novel\/[^/]+$/.test(path)) throw new Error('Invalid KJNovels novel URL.');
    const html = await this.html(SITE + path), $ = load(html);
    const name = clean($('h1').first().text());
    if (!name) throw new Error('Novel title not found. The website layout may have changed.');
    const novel = { path: novelPath, name, chapters: [] };
    const cover = $('img').filter((_, el) => clean($(el).attr('alt')).toLowerCase().includes(name.toLowerCase())).first();
    novel.cover = imageUrl(cover.attr('data-src') || cover.attr('src') || $('meta[property="og:image"]').attr('content'));
    const h1 = $('h1').first();
    let section = h1.parent();
    for (let i = 0; i < 4 && section.length; i++, section = section.parent()) {
      const author = section.find('p,span').filter((_, el) => /^by\s+\S/i.test(clean($(el).text()))).first();
      if (author.length) { novel.author = clean(author.text()).replace(/^by\s+/i, ''); break; }
    }
    const heading = label => $('h2,h3,h4,h5').filter((_, el) => clean($(el).text()).toLowerCase() === label).first();
    const synopsis = heading('synopsis');
    if (synopsis.length) {
      const next = synopsis.next();
      novel.summary = clean(next.length ? next.text() : synopsis.parent().text().replace(/^synopsis\s*/i, ''));
    }
    const genres = heading('genres');
    if (genres.length) {
      const scope = genres.next().length ? genres.next() : genres.parent();
      novel.genres = scope.find('a').map((_, el) => clean($(el).text())).get().filter(Boolean).join(', ');
    }
    const statusText = clean($('body').text());
    if (/\bONGOING\b/i.test(statusText)) novel.status = NovelStatus.Ongoing;
    else if (/\bCOMPLETED\b/i.test(statusText)) novel.status = NovelStatus.Completed;
    else if (/\bHIATUS\b/i.test(statusText)) novel.status = NovelStatus.OnHiatus || 'Hiatus';
    const chapters = new Map();
    const add = (href, label) => {
      const p = localPath(href);
      if (!p.startsWith(path + '/')) return;
      const ch = chapterInfo(p);
      if (!ch || chapters.has(p)) return;
      // Prefer stable slug-derived titles rather than dates, views, or lock icons.
      chapters.set(p, ch);
    };
    $('a[href]').each((_, el) => add($(el).attr('href'), $(el).text()));
    // Some server-rendered pages serialize the public chapter index for Show All.
    // Only use chapter-link metadata, never embedded chapter content.
    const linkRx = new RegExp(escapeRx(path) + '/chapter-[A-Za-z0-9%_.-]+', 'g');
    const slugRx = /"(?:chapterSlug|slug)"\s*:\s*"(chapter-[A-Za-z0-9%_.-]+)"/g;
    $('script').each((_, el) => {
      const raw = $(el).html() || '';
      const text = raw.replace(/\\"/g, '"').replace(/\\\//g, '/').replace(/\\u002f/gi, '/');
      for (const m of text.matchAll(linkRx)) add(m[0]);
      for (const m of text.matchAll(slugRx)) add(path + '/' + m[1]);
    });
    novel.chapters = [...chapters.values()].sort((a,b) => a.chapterNumber - b.chapterNumber || a.path.localeCompare(b.path));
    if (!novel.chapters.length) throw new Error('No KJNovels chapter links found.');
    // Do not silently return a partial index when the site reports more chapters.
    const count = statusText.match(/\b(\d[\d,]*)\s+Chapters\s+Showing\s+\d+/i);
    if (count && novel.chapters.length < Number(count[1].replace(/,/g, ''))) {
      novel.summary = (novel.summary || '') + `\n\nPlugin beta: ${novel.chapters.length} of ${count[1]} chapter links found. The remaining links require a site-specific update.`;
    }
    return novel;
  }
  async parseChapter(chapterPath) {
    const path = localPath(chapterPath);
    if (!/^\/novel\/[^/]+\/chapter-/.test(path)) throw new Error('Invalid KJNovels chapter URL.');
    const $ = load(await this.html(SITE + path));
    $('script,style,noscript').remove();
    const pageText = clean($('body').text());
    if (/exclusive content for.{0,100}patrons|please sign in to access this content|sign in to connect your patreon account/i.test(pageText)) {
      throw new Error('This chapter requires a KJNovels/Patreon subscription. Open it on the website.');
    }
    // Find the smallest prose-rich container, not the navigation or comments.
    let best = null, bestScore = 0;
    $('article,main,section,div').each((_, el) => {
      const node = $(el);
      if (node.find('h2,h3').filter((_, h) => /^comments$/i.test(clean($(h).text()))).length) return;
      if (node.find('form,nav').length) return;
      const paragraphs = node.find('p').filter((_, p) => clean($(p).text()).length >= 20);
      const words = paragraphs.toArray().reduce((sum,p) => sum + clean($(p).text()).split(' ').length, 0);
      if (paragraphs.length < 3 || words < 100) return;
      const score = words - Math.max(0, clean(node.text()).length - paragraphs.toArray().reduce((sum,p) => sum + clean($(p).text()).length, 0)) / 20;
      if (score >= bestScore) { best = node; bestScore = score; }
    });
    if (!best) throw new Error('Readable chapter content was not found. Open the website to check the chapter.');
    // Preserve the site's prose, attribution, and text markers. Remove executable markup only.
    const content = best.clone();
    content.find('script,style,iframe,object,embed,form,button,input,nav').remove();
    content.find('*').each((_, el) => {
      for (const attr of Object.keys(el.attribs || {})) {
        if (/^on/i.test(attr) || /^(srcdoc)$/i.test(attr)) $(el).removeAttr(attr);
        else if (/^(href|src|xlink:href)$/i.test(attr) && /^\s*(javascript|vbscript):/i.test($(el).attr(attr) || '')) $(el).removeAttr(attr);
      }
    });
    return content.html() || '';
  }
}
Object.defineProperty(exports, '__esModule', { value: true });
exports.default = new KJNovelsPlugin();
