// Runs the page in Chrome with Umami's real tracker and a fake Umami server, so nothing reaches the real statistics.
//   npm i --no-save playwright-core && node --test tests/*.test.mjs
// Waiting is simulated; REAL=1 waits for real (about 3 minutes).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core');

const SITE = 'http://ansabgillani.github.io/', ROOT = new URL('..', import.meta.url);
const REAL = !!process.env.REAL;
const TYPES = { html: 'text/html', js: 'text/javascript', webp: 'image/webp', woff: 'font/woff', jpg: 'image/jpeg' };

// One local server plays both the site and Umami. Requests are not intercepted: that loses the ones sent while a page closes.
const visits = [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, SITE);
  if (req.headers.host.startsWith('gateway')) {
    res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', '*');
    if (req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const e = JSON.parse(body);
      visits[new URL(e.payload.url, SITE).searchParams.get('v')].sent.push(e);
    }
    return res.setHeader('content-type', 'application/json').end('{"cache":"x"}');
  }
  const file = new URL('.' + (u.pathname === '/' ? '/index.html' : u.pathname), ROOT);
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  const body = fs.readFileSync(file);
  res.setHeader('content-type', TYPES[file.pathname.split('.').pop()] || 'text/plain');
  res.end(u.pathname === '/' && u.searchParams.has('v') ? visits[u.searchParams.get('v')].edit(body.toString()) : body);
});
let person, robot;
before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const map = `--host-resolver-rules=MAP ansabgillani.github.io:80 127.0.0.1:${server.address().port}, MAP gateway.umami.is:80 127.0.0.1:${server.address().port}`;
  const start = args => chromium.launch({ channel: 'chrome', args: [map, ...args], ignoreDefaultArgs: ['--disable-back-forward-cache'] });
  // Chrome driven by a test says so; a visitor's does not.
  [person, robot] = await Promise.all([start(['--disable-blink-features=AutomationControlled']), start([])]);
});
after(async () => { await Promise.all([person.close(), robot.close()]); server.close(); server.closeAllConnections(); });

async function visit(t, { browser = person, umami = 'real', edit = s => s, init, viewport = { width: 1440, height: 900 }, ...options } = {}) {
  const context = await browser.newContext({ viewport, ...options });
  t.after(() => context.close());
  const page = await context.newPage(), sent = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const gateway = umami === 'down' ? 'http://127.0.0.1:9' : 'http://gateway.umami.is';
  const url = `${SITE}?v=${visits.push({ sent, edit: s => edit(s.replace('data-domains', `data-host-url="${gateway}" data-domains`)
    .replace('https://cloud.umami.is/script.js', umami === 'blocked' ? 'http://127.0.0.1:9/script.js' : '$&')) }) - 1}`;
  if (!REAL) await page.clock.install();
  await page.addInitScript(() => {
    let state = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => state });
    window.show = on => { state = on ? 'visible' : 'hidden'; document.dispatchEvent(new Event('visibilitychange')); };
  });
  if (init) await page.addInitScript(init);
  await page.goto(url);
  const events = name => sent.filter(e => e.type === 'event' && (name ? e.payload.name === name : e.payload.name)).map(e => name ? e.payload.data : [e.payload.name, e.payload.data]);
  const wait = ms => REAL ? page.waitForTimeout(ms) : page.clock.runFor(ms);
  // Give the browser real time to paint, so the page notices what is on screen.
  const settle = async () => { for (let i = 0; i < 3; i++) { await page.waitForTimeout(60); await wait(40); } };
  await settle();
  return {
    page, errors, sent, events, settle, wait,
    leave: async () => { await page.goto('about:blank'); await page.waitForTimeout(200); },
    hide: () => page.evaluate(() => show(false)), show: () => page.evaluate(() => show(true)),
    at: async id => { await page.evaluate(i => (i === 'hero' ? scrollTo({ top: 0, behavior: 'instant' }) : document.getElementById(i).scrollIntoView({ behavior: 'instant' })), id); await settle(); },
    pageviews: () => sent.filter(e => e.type === 'event' && !e.payload.name).length,
  };
}
const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
const near = (value, want, slack = 3) => assert.ok(Math.abs(value - want) <= slack, `${value} is not about ${want}`);
const all = { concurrency: true };

test('visits', all, async t => {
  await Promise.all([
    t.test('reads 90 seconds without scrolling: 90 visible, 60 engaged, one section', async t => {
      const v = await visit(t);
      await v.wait(90e3); await v.leave();
      const beats = v.events('Engagement heartbeat');
      near(sum(beats, 'visible_added_s'), 90); near(sum(beats, 'engaged_added_s'), 60);
      assert.equal(Math.max(...beats.map(b => b.visible_total_s)), sum(beats, 'visible_added_s'), 'the parts add up to the total');
      assert.ok(beats.length >= 6 && beats.length <= 7);
      assert.deepEqual(v.events('Section viewed').map(s => s.section), ['hero']);
      const [who] = v.events('Visitor behaviour');
      assert.equal(who.classification, 'Insufficient evidence');
      assert.equal(v.pageviews(), 1);
    }),

    t.test('switches tabs for two minutes: that time is left out', async t => {
      const v = await visit(t);
      await v.wait(20e3); await v.hide(); await v.page.waitForTimeout(300); const before = v.events().length;
      await v.wait(120e3); await v.page.waitForTimeout(300);
      assert.equal(v.events().length, before, 'silent while hidden');
      await v.show(); await v.wait(20e3); await v.leave();
      near(sum(v.events('Engagement heartbeat'), 'visible_added_s'), 40);
      near(v.events('Visit summary').at(-1).engaged_total_s, 40);
      near(sum(v.events('Section engagement'), 'duration_added_s'), 40);
      assert.deepEqual(v.events('Visit summary').map(s => s.snapshot), [1, 2]);
      assert.equal(v.events('Section viewed').length, 1, 'coming back is not a new section view');
      assert.equal(v.pageviews(), 1);
    }),

    t.test('scrolls fast through every section: no section views, still a person', async t => {
      const v = await visit(t);
      await v.page.mouse.move(700, 400); await v.page.mouse.move(705, 420);
      const height = await v.page.evaluate(() => document.documentElement.scrollHeight);
      for (let y = 0; y < height; y += 700) { await v.page.mouse.wheel(0, 700); await v.page.waitForTimeout(REAL ? 30 : 60); if (!REAL) await v.page.clock.runFor(30); }
      await v.settle(); await v.leave();
      const names = v.events('Section viewed').map(s => s.section);
      assert.ok(names.length <= 2, `only where they stopped: ${names}`);
      const [who] = v.events('Visitor behaviour');
      assert.equal(who.classification, 'Likely human');
      assert.match(who.reasons, /real pointer/);
      assert.ok(who.sections_per_s > 0);
      assert.deepEqual(v.events('Scroll milestone').map(m => m.percent).sort((a, b) => a - b), [25, 50, 75, 90, 100]);
    }),

    t.test('returns to a section: the second view is counted, times add up', async t => {
      const v = await visit(t);
      await v.at('experience'); await v.wait(5e3);
      await v.at('toolkit'); await v.wait(4e3);
      await v.at('experience'); await v.wait(6e3); await v.leave();
      assert.deepEqual(v.events('Section viewed').map(s => [s.section, s.visit_count]), [['experience', 1], ['toolkit', 1], ['experience', 2]]);
      const rows = v.events('Section engagement'), row = rows.find(r => r.section === 'experience');
      near(row.duration_total_s, 11); assert.equal(row.visit_count, 2);
      assert.ok(row.scroll_depth > 0 && row.scroll_depth < 100, 'a tall section is not finished yet');
      assert.equal(rows.length, 2);
    }),

    t.test('downloads a resume and leaves at once: nothing is lost', async t => {
      const v = await visit(t, { edit: s => s.replace('<ul><li><a href="https://ansab', '<ul><li><a id="get" href="assets/Jane-Doe-CV.pdf" download>CV</a></li><li><a id="look" href="assets/Jane-Doe-CV.pdf">Resume</a></li><li><a href="https://ansab') });
      await v.page.evaluate(() => { for (const id of ['get', 'look']) document.getElementById(id).addEventListener('click', e => e.preventDefault()); });
      await v.at('contact'); await v.page.click('#look'); await v.page.click('#get'); await v.leave();
      assert.deepEqual(v.events('Resume downloaded'), [{ file: 'Jane-Doe-CV.pdf' }]);
      assert.equal(v.events('Resume previewed').length, 1);
      assert.equal(v.events('Visit summary').length, 1);
      assert.equal(v.events('Visitor behaviour')[0].classification, 'Likely human');
    }),

    t.test('closes the tab before the first heartbeat: the seconds are still sent', async t => {
      const v = await visit(t);
      await v.wait(6e3); await v.leave();
      const beats = v.events('Engagement heartbeat');
      assert.equal(beats.length, 1); near(beats[0].visible_added_s, 6);
      assert.equal(v.events('Visit summary').length, 1);
      assert.equal(v.events('Visitor behaviour')[0].classification, 'Insufficient evidence', 'a short quiet visit is not called a bot');
    }),

    ...['blocked', 'down'].map(umami => t.test(`Umami is ${umami}: the page works and stays quiet`, async t => {
      const v = await visit(t, { umami });
      await v.wait(20e3);
      await v.page.locator('[data-menu]').first().click();
      assert.ok(await v.page.locator('#menu').isVisible());
      await v.leave();
      assert.deepEqual(v.errors, []); assert.equal(v.sent.length, 0);
    })),

    t.test('an automated browser that does nothing is reported within seconds', async t => {
      const v = await visit(t, { browser: robot });
      await v.wait(3e3);
      const [who] = v.events('Visitor behaviour');
      assert.equal(who.classification, 'Likely automated'); assert.equal(who.webdriver, true); assert.equal(who.inputs, 'none');
      assert.match(who.reasons, /controlled by automation/);
      await v.leave();
      assert.equal(v.events('Visitor behaviour').length, 1, 'said once');
    }),

    t.test('a script rushing down the page and clicking is explained', async t => {
      const v = await visit(t);
      await v.wait(1500);
      for (const id of ['profile', 'results', 'experience', 'projects', 'writing', 'toolkit']) {
        await v.page.evaluate(i => document.getElementById(i).scrollIntoView({ behavior: 'instant' }), id);
        await v.page.waitForTimeout(50); await v.wait(60);
      }
      await v.page.evaluate(() => { const d = document.querySelector('details.project summary'); d.click(); });
      await v.settle(); await v.leave();
      const [who] = v.events('Visitor behaviour');
      assert.equal(who.fast_traversal, true);
      assert.equal(who.classification, 'Likely automated');
      assert.match(who.reasons, /made by a script; passed 4\+ sections/);
    }),

    t.test('clicks are named once each and never carry the email address', async t => {
      const v = await visit(t);
      await v.page.evaluate(() => document.addEventListener('click', e => { if (e.target.closest('a:not([href^="#"])')) e.preventDefault(); }));
      await v.page.locator('[data-menu]').first().click();
      await v.page.locator('#menu a[href="#projects"]').click();
      for (let i = 0; i < 25; i++) { await v.page.waitForTimeout(REAL ? 1 : 80); await v.wait(100); }   // the smooth scroll runs in real time
      const project = v.page.locator('details.project summary').first();
      for (let i = 0; i < 3; i++) await project.click();
      await v.page.locator('#writing a').first().click(); await v.page.locator('#writing a').last().click();
      await v.page.locator('#contact a[href^="mailto"]').click();
      await v.page.locator('#contact a', { hasText: 'LinkedIn' }).click(); await v.page.locator('#contact a', { hasText: /^GitHub$/ }).click();
      await v.leave();
      assert.deepEqual(v.events('Navigation clicked'), [{ target: 'projects' }]);
      assert.deepEqual(v.events('Project opened'), [{ project: 'Photoreal 3D House Walkthrough' }]);
      assert.equal(v.events('Research paper opened')[0].paper, 'Chance Constrained Optimization with Kernel Density Estimators');
      assert.deepEqual(v.events('External link clicked').map(e => e.type), ['GitHub', 'LinkedIn', 'GitHub']);
      assert.deepEqual(v.events('Contact clicked'), [{ method: 'Email' }]);
      assert.equal(v.events('Visitor behaviour')[0].fast_traversal, false, 'a menu jump is not rushing');
      assert.doesNotMatch(JSON.stringify(v.sent), /gmail/);
      assert.equal(v.pageviews(), 1, 'menu links do not add pageviews');
    }),

    t.test('Back restores the page: counting goes on with one timer', async t => {
      const v = await visit(t);
      await v.page.evaluate(() => { window.kept = true; });
      await v.wait(10e3); await v.leave(); await v.page.goBack({ waitUntil: 'commit' }); await v.page.waitForTimeout(300);
      if (!await v.page.evaluate(() => window.kept)) return t.skip('Chrome did not cache the page');
      const before = v.events('Engagement heartbeat').length;
      await v.wait(31e3); await v.page.waitForTimeout(300);
      assert.equal(v.events('Engagement heartbeat').length - before, 2);
      near(sum(v.events('Engagement heartbeat'), 'visible_added_s'), 40);
      await v.leave();
      near(v.events('Visit summary').at(-1).visible_total_s, 41);
      assert.equal(v.pageviews(), 1);
    }),

    t.test('Do Not Track and Global Privacy Control switch it all off', async t => {
      const v = await visit(t, { init: () => Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => true }) });
      await v.wait(20e3); await v.leave();
      assert.equal(v.events().length, 0); assert.equal(v.pageviews(), 1);
    }),

    t.test('phone: a tap counts as touch, every section can be the main one', async t => {
      const v = await visit(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await v.page.touchscreen.tap(200, 300);
      for (const id of ['profile', 'results', 'experience', 'projects', 'writing', 'toolkit', 'education', 'contact']) { await v.at(id); await v.wait(2500); }
      await v.leave();
      assert.equal(v.events('Visitor behaviour')[0].inputs, 'scroll, touch');
      assert.deepEqual(v.events('Section viewed').map(s => s.section), ['profile', 'results', 'experience', 'projects', 'writing', 'toolkit', 'education', 'contact']);
    }),
  ]);
});
