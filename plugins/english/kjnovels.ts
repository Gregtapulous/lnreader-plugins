import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { defaultCover } from '@libs/defaultCover';
import { NovelStatus } from '@libs/novelStatus';

/**
 * KJNovels is a Next.js site.
 *
 * - Catalogue:    `/browse` lists every novel on one page.
 * - Novel page:   only links the first and the latest 8 chapters. The rest load
 *                 when "Show All Chapters" is pressed, so the full list is read
 *                 from the public `/sitemap.xml` instead.
 * - Chapter page: the text is inside `article`. The newest chapters are for
 *                 patrons and show a sign-in notice instead of an `article`.
 */
class KJNovels implements Plugin.PluginBase {
  id = 'kjnovels';
  name = 'KJNovels';
  icon = 'src/en/kjnovels/icon.png';
  site = 'https://kjnovels.com';
  version = '1.0.0';

  private covers: Record<string, string> = {};

  private async fetchText(url: string): Promise<string> {
    const res = await fetchApi(url);
    if (!res.ok) {
      throw Object.assign(new Error(`KJNovels: HTTP ${res.status}`), {
        status: res.status,
      });
    }
    return res.text();
  }

  private clean(text?: string): string {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  /** Site-relative path without query, hash or trailing slash. */
  private toPath(href?: string): string {
    return (href || '')
      .trim()
      .replace(/^https?:\/\/(www\.)?kjnovels\.com/i, '')
      .replace(/[?#].*$/, '')
      .replace(/\/$/, '');
  }

  /** Unwraps `/_next/image?url=<original>` to the original image. */
  private toCover(src?: string): string {
    if (!src || /^data:/i.test(src)) return defaultCover;
    const original = /[?&]url=([^&]+)/.exec(src);
    const url = original ? decodeURIComponent(original[1]) : src;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.indexOf('//') === 0) return 'https:' + url;
    return this.site + '/' + url.replace(/^\//, '');
  }

  private async browse(sort: string): Promise<Plugin.NovelItem[]> {
    const $ = parseHTML(
      await this.fetchText(`${this.site}/browse?sort=${sort}&order=desc`),
    );
    const novels: Plugin.NovelItem[] = [];
    const byPath: Record<string, Plugin.NovelItem> = {};

    // Each card has two links to the novel: the cover, then the title.
    $('a[href*="/novel/"]').each((_, el) => {
      const path = this.toPath($(el).attr('href'));
      if (!/^\/novel\/[^/]+$/.test(path)) return;
      if (!byPath[path]) {
        byPath[path] = { name: '', path, cover: defaultCover };
        novels.push(byPath[path]);
      }
      const novel = byPath[path];
      const title = this.clean($(el).find('h1,h2,h3,h4').first().text());
      if (title) novel.name = title;
      if (novel.cover === defaultCover) {
        const style = $(el).find('[style*="url("]').first().attr('style');
        const background = /url\(["']?([^"')]+)/.exec(style || '');
        novel.cover = this.toCover(
          $(el).find('img').first().attr('src') ||
            (background ? background[1] : undefined),
        );
      }
    });

    const named = novels.filter(novel => novel.name);
    // The catalogue does not always include covers, but novel pages do.
    await Promise.all(
      named
        .filter(novel => novel.cover === defaultCover)
        .slice(0, 20)
        .map(async novel => {
          if (!this.covers[novel.path]) {
            try {
              const page = parseHTML(
                await this.fetchText(this.site + novel.path),
              );
              this.covers[novel.path] = this.toCover(
                page('meta[property="og:image"]').attr('content'),
              );
            } catch {
              return;
            }
          }
          novel.cover = this.covers[novel.path];
        }),
    );
    return named;
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels }: Plugin.PopularNovelsOptions,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo !== 1) return [];
    return this.browse(showLatestNovels ? 'updated' : 'views');
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo !== 1) return [];
    const simplify = (text: string) =>
      this.clean(text.toLowerCase().replace(/[‘’]/g, "'"));
    const words = simplify(searchTerm).split(' ');
    const novels = await this.browse('views');
    return novels.filter(novel => {
      const name = simplify(novel.name);
      return words.every(word => name.indexOf(word) !== -1);
    });
  }

  private parseChapters(
    sitemap: string,
    novelHtml: string,
    novelPath: string,
  ): Plugin.ChapterItem[] {
    const prefix = novelPath + '/chapter-';
    const slugs: string[] = [];
    const seen: Record<string, boolean> = {};
    const add = (href?: string) => {
      const path = this.toPath(href);
      if (path.indexOf(prefix) !== 0) return;
      const slug = path.slice(prefix.length);
      if (!/^\d/.test(slug) || seen[slug]) return;
      seen[slug] = true;
      slugs.push(slug);
    };

    const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/g;
    let match: RegExpExecArray | null;
    while ((match = loc.exec(sitemap))) add(match[1]);
    // Covers a chapter released before the sitemap was refreshed.
    const $ = parseHTML(novelHtml);
    $('a[href*="/chapter-"]').each((_, el) => add($(el).attr('href')));

    // `314-1-announcement` is chapter 314.1 when `314-…` exists too. Otherwise
    // the second number belongs to the title.
    const whole: Record<string, number> = {};
    slugs.forEach(slug => {
      const number = parseInt(slug, 10);
      whole[number] = (whole[number] || 0) + 1;
    });

    const chapters = slugs.map(slug => {
      const parts = /^(\d+)(?:[.-](\d)(?=-|$))?/.exec(slug)!;
      const isPart = parts[2] !== undefined && whole[Number(parts[1])] > 1;
      const number = isPart ? `${parts[1]}.${parts[2]}` : parts[1];
      const title = slug
        .slice(isPart ? parts[0].length : parts[1].length)
        .replace(/-/g, ' ')
        .trim()
        .replace(/(^|\s)[a-z]/g, letter => letter.toUpperCase());
      const label = `Chapter ${number}`;
      return {
        name: title && title !== label ? `${label}: ${title}` : label,
        path: prefix + slug,
        chapterNumber: Number(number),
      };
    });
    return chapters.sort((a, b) => a.chapterNumber - b.chapterNumber);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const path = this.toPath(novelPath);
    const html = await this.fetchText(this.site + path);
    const $ = parseHTML(html);
    $('script,style').remove();

    const name = this.clean($('h1').first().text());
    if (!name) throw new Error('KJNovels: the novel could not be read.');

    const section = (label: string) =>
      $('h2,h3,h4')
        .filter((_, el) => this.clean($(el).text()).toLowerCase() === label)
        .first();

    const synopsis = section('synopsis').next();
    const paragraphs = (synopsis.is('p') ? synopsis : synopsis.find('p'))
      .toArray()
      .map(el => this.clean($(el).text()))
      .filter(text => text);

    const author = $('p,span')
      .toArray()
      .map(el => this.clean($(el).text()))
      .filter(text => /^by\s+\S/i.test(text))[0];

    const badge = $('span,div')
      .toArray()
      .filter(el => !$(el).children().length)
      .map(el => this.clean($(el).text()).toLowerCase())
      .filter(text =>
        /^(ongoing|completed|hiatus|on hiatus|dropped)$/.test(text),
      )[0];
    const statuses: Record<string, string> = {
      'ongoing': NovelStatus.Ongoing,
      'completed': NovelStatus.Completed,
      'hiatus': NovelStatus.OnHiatus,
      'on hiatus': NovelStatus.OnHiatus,
      'dropped': NovelStatus.Cancelled,
    };

    const sitemap = await this.fetchText(this.site + '/sitemap.xml');

    return {
      path: novelPath,
      name,
      cover: this.toCover(
        $('meta[property="og:image"]').attr('content') ||
          $('img[alt*="Cover Image"]').first().attr('src'),
      ),
      author: author ? author.replace(/^by\s+/i, '') : undefined,
      summary: paragraphs.join('\n\n') || this.clean(synopsis.text()),
      genres: section('genres')
        .next()
        .find('a')
        .toArray()
        .map(el => this.clean($(el).text()))
        .join(','),
      status: badge ? statuses[badge] : NovelStatus.Unknown,
      chapters: this.parseChapters(sitemap, html, path),
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const $ = parseHTML(
      await this.fetchText(this.site + this.toPath(chapterPath)),
    );
    $('script,style,noscript').remove();

    const article = $('article').first();
    if (!article.length) {
      throw new Error(
        /exclusive content for|sign in to access this content/i.test(
          $('main').text(),
        )
          ? 'This chapter is only for KJNovels patrons right now.'
          : 'KJNovels: the chapter text could not be found.',
      );
    }

    // The text is the block that directly holds the most paragraphs.
    let content = article;
    let most = article.children('p').length;
    article.find('div,section').each((_, el) => {
      const count = $(el).children('p').length;
      if (count > most) {
        most = count;
        content = $(el) as typeof article;
      }
    });
    content.find('iframe,object,embed,form,button,input,nav,svg').remove();
    return content.html() || '';
  }

  resolveUrl = (path: string) => this.site + this.toPath(path);
}

export default new KJNovels();
