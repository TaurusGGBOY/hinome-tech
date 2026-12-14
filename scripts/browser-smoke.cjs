const { chromium } = require('playwright');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
require('../public/resources.js');
const root = path.resolve(__dirname, '../public');
const releases = JSON.parse(fs.readFileSync(path.join(root, 'releases.json'), 'utf8'));

async function openCatalog(page, url, expectedLinks, name) {
  let links;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await page.goto(url, { waitUntil: 'networkidle' });
    assert.equal(response.status(), 200);
    links = await page.locator('#groups .item').evaluateAll((items) => items.map((item) => item.href));
    if (isDeepStrictEqual(links, expectedLinks)) return;
    if (attempt < 5) {
      console.warn(`${name}: catalog differs from the candidate (attempt ${attempt}); retrying`);
      await delay(3000);
    }
  }
  assert.deepEqual(links, expectedLinks, `${name}: browser catalog must match the candidate`);
}

async function main() {
  const { parseCatalog } = await import('../worker/fields.mjs');
  const recommendations = parseCatalog(fs.readFileSync(path.join(root, 'recommendations.js'), 'utf8'));
  const expectedLinks = globalThis.RESOURCE_GROUPS.flatMap(({ title, items }) =>
    [...items, ...recommendations.filter(({ section }) => section === title)]
      .map(({ url }) => new URL(url).href));
  let server;
  let url = process.argv[2];
  if (!url) {
    server = http.createServer((req, res) => {
      const pathname = decodeURIComponent(
        new URL(req.url, 'http://localhost').pathname,
      );
      const file = path.resolve(
        root,
        '.' + (pathname === '/' ? '/index.html' : pathname),
      );
      if (!file.startsWith(root + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const types = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css',
        '.js': 'text/javascript',
        '.json': 'application/json',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
      };
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type':
            types[path.extname(file)] || 'application/octet-stream',
        });
        res.end(data);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/`;
  }
  const options = { headless: true };
  if (process.argv[2] && process.env.CHROME_PROXY) {
    options.proxy = { server: process.env.CHROME_PROXY };
  }
  if (process.env.CHROME_PATH) options.executablePath = process.env.CHROME_PATH;
  let browser;
  try {
    browser = await chromium.launch(options);
    for (const [name, viewport] of Object.entries({
      desktop: { width: 1440, height: 900 },
      mobile: { width: 390, height: 844 },
      compactMobile: { width: 320, height: 740 },
    })) {
      const page = await browser.newPage({ viewport });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });
      await openCatalog(page, url, expectedLinks, name);
      const initialCount = expectedLinks.length;
      assert.deepEqual(await page.locator('#groups .group h2').allTextContents(), [
        '实用工具',
        'MC创作',
        '百科资料',
        '影像档案',
        '亲历回顾',
        '动画短片',
        '音乐鬼畜',
        '同人绘画',
      ]);
      const expectedIcons = {
        火の眼: 'eye',
        万舰的风景: 'voyage',
        火羽舰队: 'fleet',
        '千舰史料 · 直播回放检索': 'replay',
        '火羽ひのめ · 直播回放字幕检索': 'replay',
        火羽ひのめ百科: 'encyclopedia',
        '火羽ひのめ 情报屋': 'profile',
        绝对不会抛下B站去其他地方的日本vtuber: 'original',
        '2022年10月12日火羽生日会直播录像': 'replay',
        '《信》': 'letter',
        '《誓火未熄》': 'anthem',
      };
      for (const [title, slug] of Object.entries(expectedIcons)) {
        const icon = page
          .getByRole('link', {
            name: `${title}（在新标签页打开）`,
            exact: true,
          })
          .locator('img');
        assert.equal(await icon.count(), 1, title);
        assert.equal(
          await icon.evaluate((el) => el.complete && el.naturalWidth > 0),
          true,
          `${title}: image loaded`,
        );
        assert.equal(
          new URL(await icon.getAttribute('src'), url).pathname
            .split('/')
            .pop(),
          `${slug}.png`,
          title,
        );
      }
      assert.equal(
        await page
          .locator('.site-icon')
          .evaluate((el) => el.complete && el.naturalWidth > 0),
        true,
      );
      assert.equal(await page.locator('#palette, [data-border-option]').count(), 0);
      const cardStyle = await page.locator('.card').first().evaluate((card) => ({
        fill: getComputedStyle(card).backgroundColor,
        edge: getComputedStyle(card, '::before').paddingTop,
        title: getComputedStyle(card.querySelector('.item-title')).color,
        tag: getComputedStyle(card.querySelector('.tags')).color,
        section: getComputedStyle(card.closest('.group').querySelector('h2')).color,
      }));
      assert.deepEqual(cardStyle, {
        fill: 'rgba(0, 0, 0, 0)',
        edge: '1.5px',
        title: 'rgb(255, 212, 166)',
        tag: 'rgb(183, 216, 242)',
        section: 'rgb(255, 172, 156)',
      });
      const descriptionLines = await page.locator('.card .description').first().evaluate((description) => {
        const original = description.textContent;
        description.textContent = '用于检查卡片简介只显示两行。'.repeat(40);
        const lineHeight = parseFloat(getComputedStyle(description).lineHeight);
        const visibleLines = description.clientHeight / lineHeight;
        const clipped = description.scrollHeight > description.clientHeight;
        description.textContent = original;
        return { visibleLines, clipped };
      });
      assert(Math.abs(descriptionLines.visibleLines - 2) < 0.1 && descriptionLines.clipped);
      const tagGaps = await page.locator('.card').evaluateAll((cards) =>
        cards.map((card) =>
          card.getBoundingClientRect().bottom - card.querySelector('.tags').getBoundingClientRect().bottom,
        ),
      );
      assert(tagGaps.every((gap) => Math.abs(gap - 10) < 0.5));

      const homeUrl = page.url();
      assert.equal(await page.getByRole('button', { name: '关于火の眼' }).count(), 0);
      assert.equal(await page.locator('#hinome-eye').count(), 0);
      const header = page.locator('header');
      assert.doesNotMatch(await header.innerText(), /在这里查找|关于本站|联系作者/);
      const topNav = page.locator('nav.top-nav');
      const liveLink = topNav.getByRole('link', { name: '火羽直播间（在新标签页打开）', exact: true });
      const spaceLink = topNav.getByRole('link', { name: 'B站主页（在新标签页打开）', exact: true });
      const updatesBtn = topNav.getByRole('button', { name: '更新记录', exact: true });
      const aboutBtn = topNav.getByRole('button', { name: '关于本站', exact: true });
      const recommendBtn = topNav.getByRole('button', { name: '提交推荐', exact: true });
      for (const [label, el] of [
        ['liveLink', liveLink],
        ['spaceLink', spaceLink],
        ['updatesBtn', updatesBtn],
        ['aboutBtn', aboutBtn],
        ['recommendBtn', recommendBtn],
      ]) {
        assert.equal(await el.isVisible(), true, `${name}: ${label} visible`);
      }
      assert.equal(await liveLink.getAttribute('href'), 'https://live.bilibili.com/22748536');
      assert.equal(await spaceLink.getAttribute('href'), 'https://space.bilibili.com/2094031249');
      for (const linkEl of [liveLink, spaceLink]) {
        assert.equal(await linkEl.getAttribute('target'), '_blank');
        assert((await linkEl.getAttribute('rel')).includes('noopener'));
      }
      assert.equal(await updatesBtn.getAttribute('data-dialog'), 'updates');
      assert.equal(await aboutBtn.getAttribute('data-dialog'), 'about-site');
      assert.equal(await recommendBtn.getAttribute('data-dialog'), 'recommend');
      const navGeometry = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('nav.top-nav .nav-btn')).map((el) => el.getBoundingClientRect());
        const br = document.querySelector('.brand').getBoundingClientRect();
        const rightEdge = document.body.getBoundingClientRect().right;
        return {
          minLeft: Math.min(...btns.map((r) => r.left)),
          maxRight: Math.max(...btns.map((r) => r.right)),
          maxBottom: Math.max(...btns.map((r) => r.bottom)),
          brandTop: br.top,
          rightEdge,
        };
      });
      assert(
        navGeometry.minLeft >= 0 && navGeometry.maxRight <= navGeometry.rightEdge + 1,
        `${name}: top-nav stays within viewport (${JSON.stringify(navGeometry)})`,
      );
      assert(
        navGeometry.maxBottom <= navGeometry.brandTop + 1,
        `${name}: top-nav stays above brand (${navGeometry.maxBottom} vs ${navGeometry.brandTop})`,
      );
      const footer = page.locator('footer');
      assert.equal(await footer.getByRole('button', { name: /关于本站|更新记录|提交推荐/ }).count(), 0);
      assert.match(await footer.locator('.site-summary').innerText(), /直播回放.*实用工具.*粉丝作品/);
      assert.equal(
        await footer.getByRole('link', { name: /联系作者.*游戏memory/ }).getAttribute('href'),
        'https://space.bilibili.com/1302404',
      );
      await aboutBtn.click();
      const siteDialog = page.getByRole('dialog', { name: '关于本站' });
      assert(await siteDialog.getByRole('link', { name: 'GitHub 反馈' }).isVisible());
      assert(await siteDialog.getByRole('link', { name: '时风瞬K' }).isVisible());
      assert.equal(
        await siteDialog.getByRole('link', { name: '时风瞬K' }).getAttribute('href'),
        'https://space.bilibili.com/361092442',
      );
      assert(await siteDialog.getByRole('link', { name: /大小姐谈二创/ }).isVisible());
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await siteDialog.getByRole('button', { name: '关闭关于本站' }).click();
      assert.equal(await siteDialog.count(), 0);
      assert.equal(page.url(), homeUrl);

      const peekContainer = page.locator('#hinome-peek');
      const peekImg = page.locator('#hinome-peek-img');
      if (viewport.width >= 1240) {
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        assert.equal(await peekImg.isVisible(), true);
        assert.equal(
          await peekImg.evaluate((el) => el.complete && el.naturalWidth > 0),
          true,
          'hinome-peek.webp loaded',
        );
        const peekBefore = await page.evaluate(() => {
          const ir = document.getElementById('hinome-peek-img').getBoundingClientRect();
          const cr = document.getElementById('catalog').getBoundingClientRect();
          return {
            visibleLeft: cr.x - ir.x,
            hoverX: cr.x - Math.max(16, Math.round((cr.x - ir.x) * 0.45)),
            hoverY: ir.y + Math.round(ir.height * 0.42),
          };
        });
        await page.mouse.move(peekBefore.hoverX, peekBefore.hoverY);
        await page.waitForTimeout(450);
        const peekAfter = await page.evaluate(() => {
          const img = document.getElementById('hinome-peek-img');
          const ir = img.getBoundingClientRect();
          const cr = document.getElementById('catalog').getBoundingClientRect();
          return {
            hovered: img.matches(':hover'),
            visibleLeft: cr.x - ir.x,
          };
        });
        assert.equal(peekAfter.hovered, true, 'peek image stays hovered');
        assert(
          peekAfter.visibleLeft > peekBefore.visibleLeft + 20,
          `hover should reveal more (${peekBefore.visibleLeft} -> ${peekAfter.visibleLeft})`,
        );
        await page.mouse.move(10, 10);
      } else {
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        await page.mouse.move(10, 10);
        await page.waitForTimeout(450);
        assert.equal(await peekImg.isVisible(), true, `${name}: peek image visible`);
        assert.equal(
          await peekImg.evaluate((el) => el.complete && el.naturalWidth > 0),
          true,
          `${name}: hinome-peek.webp loaded`,
        );
        const peekBefore = await page.evaluate(() => {
          const cr = document.getElementById('hinome-peek').getBoundingClientRect();
          const ir = document.getElementById('hinome-peek-img').getBoundingClientRect();
          const sr = document.querySelector('.search').getBoundingClientRect();
          const navBtns = Array.from(document.querySelectorAll('nav.top-nav .nav-btn')).map((el) => el.getBoundingClientRect());
          const rightEdge = document.body.getBoundingClientRect().right;
          const visibleWidth = rightEdge - ir.x;
          return {
            containerRightDiff: Math.abs(cr.right - rightEdge),
            containerTop: cr.top,
            containerBottom: cr.bottom,
            searchTop: sr.top,
            navMaxRight: Math.max(...navBtns.map((r) => r.right)),
            peekImgLeft: ir.left,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            visibleWidth,
            clickX: rightEdge - Math.max(14, Math.round(visibleWidth * 0.35)),
            clickY: Math.max(8, Math.min(cr.bottom - 12, ir.y + Math.round(ir.height * 0.42))),
          };
        });
        assert(
          peekBefore.containerRightDiff <= 1 && peekBefore.containerTop <= 4,
          `${name}: peek anchored at top-right (${JSON.stringify(peekBefore)})`,
        );
        assert(
          peekBefore.containerBottom <= peekBefore.searchTop + 6,
          `${name}: peek stays above search (${peekBefore.containerBottom} vs ${peekBefore.searchTop})`,
        );
        assert(
          peekBefore.navMaxRight <= peekBefore.peekImgLeft + 1,
          `${name}: top-nav clears peek image (${peekBefore.navMaxRight} vs ${peekBefore.peekImgLeft})`,
        );
        assert(
          peekBefore.visibleWidth >= 35,
          `${name}: default top-right peek visible (${peekBefore.visibleWidth})`,
        );
        assert(
          peekBefore.scrollWidth <= peekBefore.innerWidth,
          `${name}: no horizontal overflow (${peekBefore.scrollWidth} > ${peekBefore.innerWidth})`,
        );
        await page.mouse.click(peekBefore.clickX, peekBefore.clickY);
        await page.waitForTimeout(450);
        const peekAfter = await page.evaluate(() => {
          const img = document.getElementById('hinome-peek-img');
          const ir = img.getBoundingClientRect();
          const rightEdge = document.body.getBoundingClientRect().right;
          return {
            peeking: img.classList.contains('is-peeking'),
            visibleWidth: rightEdge - ir.x,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.equal(peekAfter.peeking, true, `${name}: click activates peeking`);
        assert(
          peekAfter.visibleWidth > peekBefore.visibleWidth + 12,
          `${name}: click should reveal more (${peekBefore.visibleWidth} -> ${peekAfter.visibleWidth})`,
        );
        assert(
          peekAfter.scrollWidth <= peekAfter.innerWidth,
          `${name}: no horizontal overflow when peeking`,
        );
        await page.mouse.click(5, 5);
        await page.waitForTimeout(450);
        const peekClosed = await page.evaluate(() => {
          const img = document.getElementById('hinome-peek-img');
          const rightEdge = document.body.getBoundingClientRect().right;
          return {
            peeking: img.classList.contains('is-peeking'),
            visibleWidth: rightEdge - img.getBoundingClientRect().x,
          };
        });
        assert.equal(peekClosed.peeking, false, `${name}: outside click retracts peek`);
        assert(
          peekClosed.visibleWidth <= peekBefore.visibleWidth + 8,
          `${name}: peek retracted (${peekClosed.visibleWidth} vs ${peekBefore.visibleWidth})`,
        );
      }
      const recommendation = page.getByRole('dialog', { name: '提交推荐' });
      if (server) {
        await page.route(new URL('/config', url).href, route =>
          route.fulfill({ json: { accepting: true } }));
      } else if (name === 'desktop') {
        // Exercise the deployed submission route without creating a real recommendation.
        const invalid = await page.request.post(new URL('/submit', url).href, {
          headers: { Origin: new URL(url).origin },
          data: {},
        });
        assert.equal(invalid.status(), 400);
        assert.match((await invalid.json()).message, /请核对表单内容/);
      }
      await page.route(new URL('/submit', url).href, async route => {
        const submission = route.request().postDataJSON();
        assert.deepEqual(Object.keys(submission).sort(), ['description', 'section', 'tags', 'title', 'url']);
        assert.deepEqual(submission.tags, ['直播数据']);
        await route.fulfill({ json: { accepted: true } });
      });
      const entry = topNav.getByRole('button', { name: '提交推荐', exact: true });
      const siteVersion = footer.locator('#site-version');
      await siteVersion.waitFor({ state: 'visible' });
      assert.equal(await siteVersion.innerText(), releases[0].version);
      const footerRows = await footer.locator('.footer-links').evaluate((line) =>
        Array.from(line.querySelectorAll('a,span'), (item) => {
          const { top, height } = item.getBoundingClientRect();
          return top + height / 2;
        }));
      assert(footerRows.every((top) => Math.abs(top - footerRows[0]) < 1));
      const updatePanel = page.getByRole('dialog', { name: '更新记录' });
      assert.equal(await updatePanel.count(), 0);
      await entry.click();
      assert.equal(await recommendation.getByText(/审核结果|按编号查询|更新记录/).count(), 0);
      assert.equal(await recommendation.locator('[type=email], input[name=receipt], input[name=code]').count(), 0);
      assert.equal(await recommendation.locator('input[name=tags]:not([type=checkbox])').count(), 0);
      await recommendation.getByLabel('资源名称').fill('联调目录资源');
      await recommendation.getByLabel('资源链接').fill('https://example.org/qa');
      await recommendation.getByLabel('建议分区').selectOption('实用工具');
      await recommendation.getByLabel('简介').fill('本地或 CI 验收。');
      await recommendation.getByText('选择已有标签（选填）', { exact: true }).click();
      await recommendation.getByRole('checkbox', { name: '直播数据', exact: true }).check();
      await recommendation.getByRole('button', { name: '提交推荐', exact: true }).click();
      const notice = page.getByRole('status').filter({ hasText: '推荐已收到，感谢补充。' });
      await notice.waitFor();
      assert.equal(await recommendation.count(), 0);
      assert.equal(page.url(), homeUrl);
      await page.waitForFunction(() => document.activeElement?.matches('nav.top-nav [data-dialog="recommend"]'));
      await entry.click();
      assert.equal(await recommendation.getByLabel('资源名称').inputValue(), '');
      assert.equal(await recommendation.locator('input[name=tags]:checked').count(), 0);
      assert.equal(await notice.count(), 0);
      await recommendation.getByRole('button', { name: '关闭提交推荐' }).click();
      assert(await entry.evaluate((el) => el === document.activeElement));
      const updateEntry = topNav.getByRole('button', { name: '更新记录', exact: true });
      await updateEntry.click();
      await updatePanel.getByText(releases[0].title, { exact: true }).first().waitFor();
      assert.deepEqual(await updatePanel.locator('article h3').allTextContents(), releases.map(({ title }) => title));
      assert.deepEqual(await updatePanel.locator('article time').allTextContents(), releases.map(({ date }) => date.replaceAll('-', '.')));
      assert.match(await updatePanel.locator('article small').first().innerText(), /^v\d+\.\d+\.\d+ · /);
      assert(await updatePanel.getByText('推荐提交后自动关闭表单', { exact: true }).isVisible());
      const approvedResource = updatePanel.getByRole('link', { name: '火羽ひのめ《信》Ai教案短片', exact: true });
      assert.equal(await approvedResource.getAttribute('href'), 'https://www.bilibili.com/video/BV19QsA6aE4C');
      const closeUpdates = updatePanel.getByRole('button', { name: '关闭更新记录' });
      const beforeScroll = await closeUpdates.boundingBox();
      const scrolled = await updatePanel.locator('#updates-list').evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
      assert(scrolled > 0);
      assert.deepEqual(await closeUpdates.boundingBox(), beforeScroll);
      await closeUpdates.click();
      assert(await updateEntry.evaluate((el) => el === document.activeElement));
      await page.goto(new URL('about.html#hinome-eye', url).href);
      await siteDialog.waitFor();
      assert.equal(new URL(page.url()).pathname, new URL(homeUrl).pathname);
      await openCatalog(page, homeUrl, expectedLinks, name);

      assert.equal(await page.locator('h1').innerText(), '火市 技術課');
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
        `${name}: horizontal overflow`,
      );
      const input = page.locator('#search');
      const layout = () => page.evaluate(() => {
        const { x, y, width, height } = document.querySelector('#catalog').getBoundingClientRect();
        return { x, y, width, height, footer: document.querySelector('footer').offsetTop };
      });
      const fullLayout = await layout();
      await input.fill('舰长');
      assert(await page.getByRole('link', { name: /万舰的风景/ }).isVisible());
      assert.equal(await page.getByRole('link', { name: /火の眼/ }).count(), 0);
      await input.fill('HANE VOYAGE');
      assert(await page.getByRole('link', { name: /火羽舰队/ }).isVisible());
      assert.equal(await page.getByRole('link', { name: /火の眼/ }).count(), 0);
      await input.fill('千舰');
      const archive = page.getByRole('link', { name: /千舰史料/ });
      assert(await archive.isVisible());
      assert.equal(
        await archive.getAttribute('href'),
        'https://hinome.renode-editor.com/',
      );
      assert.equal(
        await archive.locator('xpath=ancestor::section').locator('h2').innerText(),
        '实用工具',
      );
      const expectedSections = {
        '影像档案': ['BV1NR4y1o7bK', 'BV1iMnY6BEJb'],
        '亲历回顾': ['BV15e411V7kT', 'BV1wdpZ6hEQW', 'BV1W2Jv64EuG', 'BV1y5WF6KEuc'],
      };
      await input.fill('字幕检索');
      assert.deepEqual(await layout(), fullLayout);
      const subtitles = page.getByRole('link', { name: /直播回放字幕检索/ });
      assert(await subtitles.isVisible());
      assert.equal(await subtitles.getAttribute('href'), 'https://hinome-subtitles.pages.dev/');
      assert.equal(
        await subtitles.locator('xpath=ancestor::section').locator('h2').innerText(),
        '实用工具',
      );
      for (const [sectionTitle, videoIds] of Object.entries(expectedSections)) {
        await input.fill(sectionTitle);
        const sectionHeading = page.locator('#groups .group h2').filter({ hasText: sectionTitle });
        assert.equal(await sectionHeading.count(), 1, sectionTitle);
        const videoLinks = await sectionHeading
          .locator('xpath=ancestor::section')
          .locator('.item')
          .evaluateAll((items) =>
            items.map((item) => new URL(item.href).pathname.split('/')[2]),
          );
        assert.deepEqual(videoLinks.slice(0, videoIds.length), videoIds, sectionTitle);
      }
      await input.fill('完全不存在的搜索');
      assert.equal(await page.locator('#empty').isVisible(), true);
      assert.deepEqual(await layout(), fullLayout);
      await page.locator('#empty-clear').click();
      assert.deepEqual(await layout(), fullLayout);
      assert.equal(await page.locator('#groups .item').count(), initialCount);
      await input.fill('生日');
      await page.locator('#clear').click();
      assert.equal(await page.locator('#groups .item').count(), initialCount);
      await page.locator('body').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('Control+k');
      assert.equal(
        await input.evaluate((el) => document.activeElement === el),
        true,
      );
      await input.evaluate((el) => {
        el.dispatchEvent(
          new CompositionEvent('compositionstart', { bubbles: true }),
        );
        el.value = '舰';
        el.dispatchEvent(
          new InputEvent('input', { bubbles: true, isComposing: true }),
        );
      });
      assert.equal(await page.locator('#groups .item').count(), initialCount);
      await input.evaluate((el) => {
        el.value = '舰长';
        el.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true }),
        );
      });
      assert(await page.getByRole('link', { name: /万舰的风景/ }).isVisible());
      assert.equal(await page.getByRole('link', { name: /火の眼/ }).count(), 0);
      await input.fill('MC');
      assert(await page.getByRole('link', { name: /火羽万舰纪念碑/ }).isVisible());
      assert(await page.getByRole('link', { name: /火羽MC粉丝服应援拉票/ }).isVisible());
      await input.fill('贴吧');
      assert(await page.getByRole('link', { name: /头发没画好QAQ/ }).isVisible());
      await page.locator('#clear').click();
      const disallowedTags = new Set([
        '本人投稿', '二创', '二创作品',
        '实用工具', 'MC创作', '百科资料', '影像档案', '亲历回顾', '动画短片', '音乐鬼畜', '同人绘画',
      ]);
      const cardTagLists = await page.locator('#groups .card .tags').evaluateAll((nodes) =>
        nodes.map((el) => Array.from(el.querySelectorAll('span'), (span) => span.textContent)),
      );
      assert(
        cardTagLists.every((tags) => tags.length >= 2 && tags.every((tag) => !disallowedTags.has(tag))),
        `${name}: all cards have >=2 valid tags without forbidden tags (${JSON.stringify(cardTagLists)})`,
      );
      const links = await page
        .locator('#groups .item')
        .evaluateAll((nodes) =>
          nodes.map((a) => ({ href: a.href, target: a.target, rel: a.rel })),
        );
      assert.equal(links.length, initialCount);
      assert(
        links.every(
          (a) =>
            a.href.startsWith('https://') &&
            a.target === '_blank' &&
            a.rel.includes('noopener'),
        ),
      );
      const first = page.locator('#groups .item').first();
      const popupPromise = page.waitForEvent('popup');
      await page
        .context()
        .route('https://best-hinome.pages.dev/**', (route) =>
          route.fulfill({ status: 200, body: 'external link test' }),
        );
      await first.click();
      const popup = await popupPromise;
      await popup.waitForLoadState();
      assert.equal(new URL(popup.url()).hostname, 'best-hinome.pages.dev');
      await popup.close();
      assert.deepEqual(errors, []);
      if (process.env.SCREENSHOT_DIR) {
        await page.screenshot({
          path: path.join(process.env.SCREENSHOT_DIR, `${name}.png`),
          fullPage: true,
        });
      }
      console.log(
        `${name}: catalog, search, recommendation, version history, external links, overflow and console passed`,
      );
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
