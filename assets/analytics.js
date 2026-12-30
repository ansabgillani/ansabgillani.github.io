/* Visit analytics on top of Umami. Loaded once, before the Umami script; needs no cookies or storage.
 *
 * Umami bills every property as one event, so each event carries only what gets read.
 *   *_added_s   new since the last event of this kind: add these up.
 *   *_total_s   running total for this page load: never add up, take the highest.
 *
 * Engagement heartbeat    visible_added_s, engaged_added_s, visible_total_s
 * Section viewed          section, duration_total_s, visit_count, scroll_depth
 * Section engagement      section, duration_added_s, duration_total_s, visit_count, scroll_depth
 * Scroll milestone        percent
 * Project opened          project          Experience opened      company
 * Navigation clicked      target           Contact clicked        method
 * External link clicked   type, link       Research paper opened  paper, action
 * Resume previewed        file             Resume downloaded      file
 * Visitor behaviour       classification, previous, reasons, webdriver, inputs, first_interaction_s,
 *                         sections_per_s, median_section_gap_s, fast_traversal
 * Visit summary           snapshot, classification, visible_total_s, engaged_total_s, sections_viewed, max_scroll
 */
(() => {
  if (typeof window === 'undefined' || window.siteAnalytics) return;
  window.siteAnalytics = true;
  // Umami still counts the visit; nothing below runs for people who ask not to be tracked.
  if (navigator.globalPrivacyControl || navigator.doNotTrack === '1') return;

  const HEARTBEAT = 15e3, IDLE = 60e3, VIEW = 2e3;
  const AWAY = 600e3;     // a page left open and untouched this long stops counting as visible time
  const SLEEP = 30e3;     // the clock ticks every 15 s, so a longer gap means the computer slept
  const FAST = { sections: 4, within: 2e3 };

  const off = new AbortController();
  const on = (target, types, fn, opts) => types.split(' ').forEach(t => target.addEventListener(t, fn, { signal: off.signal, ...opts }));
  const secs = ms => Math.round(ms / 1000);
  const tenths = ms => Math.round(ms / 100) / 10;

  // --- Sending. Events wait until the page has loaded, so Umami's own pageview goes first.
  let queue = [], ready = false;
  const track = (name, data) => { ready ? umami.track(name, data) : queue.push([name, data]); };
  const drain = () => {
    if (ready || !window.umami?.track) return;
    ready = true;
    queue.forEach(e => track(...e));
    queue = [];
  };
  const loaded = () => {
    drain();
    if (!ready) { off.abort(); stop(); queue = []; }   // Umami is blocked or down
  };

  // --- Clock. `last` is null while the page is hidden.
  let last = null, lastInput = 0, visible = 0, engaged = 0, beat = 0, viewTimer = 0;
  const tick = () => {
    if (last === null) return;
    const now = performance.now();
    const span = Math.min(now - last, SLEEP);
    const until = limit => Math.max(0, Math.min(span, lastInput + limit - last));
    const seen = until(AWAY);
    visible += seen;
    engaged += until(IDLE);
    if (current) current.time += seen;
    last = now;
  };
  let sentVisible = 0, sentEngaged = 0;
  const heartbeat = () => {
    tick();
    const v = secs(visible), e = secs(engaged);
    if (v > sentVisible) {
      track('Engagement heartbeat', { visible_added_s: v - sentVisible, engaged_added_s: e - sentEngaged, visible_total_s: v });
      sentVisible = v; sentEngaged = e;
    }
    behaviour(false);
  };

  // --- Sections. The dominant one fills the most of the screen, however tall it is.
  const sections = new Map([...document.querySelectorAll('section[id],[data-section]')].map(el =>
    [el, { el, name: el.dataset.section || el.id, time: 0, sent: 0, visits: 0, depth: 0 }]));
  const onScreen = new Set();
  let current = null, lastViewed = null, frame = 0, maxScroll = 0;
  const moves = [];       // when the dominant section changed, in visible time
  let fast = false, lastJump = -Infinity;
  const measure = () => {
    frame = 0;
    if (last === null) return;
    let best = null, most = 0;
    for (const s of onScreen) {
      const r = s.el.getBoundingClientRect();
      const px = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      if (px > most) { most = px; best = s; s.reach = Math.min(100, Math.round((innerHeight - r.top) / r.height * 100)); }
    }
    if (best !== current) {
      tick();
      if (current) moved();
      current = best;
      armView();
    }
    if (best) best.depth = Math.max(best.depth, best.reach);
    milestones();
  };
  const look = () => { frame ||= requestAnimationFrame(measure); };
  const moved = () => {
    moves.push(visible);
    // A menu click scrolls past sections by itself, so it does not count as rushing.
    const recent = moves.filter(t => t > lastJump + FAST.within && t > visible - FAST.within);
    if (recent.length >= FAST.sections) fast = true;
  };
  const armView = () => {
    clearTimeout(viewTimer);
    if (current && last !== null) viewTimer = setTimeout(viewed, VIEW);
  };
  const viewed = () => {
    tick();
    if (current === lastViewed) return;
    lastViewed = current;
    current.visits++;
    track('Section viewed', { section: current.name, duration_total_s: secs(current.time), visit_count: current.visits, scroll_depth: current.depth });
    behaviour(false);
  };

  const steps = [25, 50, 75, 90, 100];
  const milestones = () => {
    const room = document.documentElement.scrollHeight - innerHeight;
    if (room <= 0) return;
    maxScroll = Math.max(maxScroll, Math.min(100, Math.round(scrollY / room * 100)));
    while (steps[0] <= maxScroll) track('Scroll milestone', { percent: steps.shift() });
  };

  // --- Interaction. Only the kind of input is kept, never keys, text or positions.
  const inputs = new Set();
  let scripted = false, first = null;
  const active = () => {
    const now = performance.now();
    if (first !== null && now - lastInput < 1000) return;
    tick();
    lastInput = now;
    first ??= visible;
  };
  const input = kind => e => {
    if (!e.isTrusted) { scripted = true; return; }
    // Browsers report a move when the page loads under a resting mouse.
    if (e.type === 'pointermove' && !e.movementX && !e.movementY) return;
    inputs.add(e.pointerType === 'touch' ? 'touch' : kind);
    active();
  };
  on(window, 'pointerdown pointermove wheel', input('pointer'), { passive: true, capture: true });
  on(window, 'keydown', input('keyboard'), { capture: true });
  on(window, 'scroll', () => {
    look();
    tick();
    if (!inputs.size && visible < 1000) return;   // the browser restoring the last position
    inputs.add('scroll');
    active();
  }, { passive: true });

  const human = () => ['pointer', 'keyboard', 'touch'].filter(k => inputs.has(k));
  const classify = () => {
    const used = human();
    if (navigator.webdriver) return ['Likely automated', 'browser says it is controlled by automation'];
    if (used.length) return ['Likely human', `real ${used.join(' and ')} input`];
    const odd = [];
    if (scripted) odd.push('clicks or keys were made by a script');
    if (fast) odd.push(`passed ${FAST.sections}+ sections within ${secs(FAST.within)} s with no input`);
    if (odd.length) return [odd.length > 1 ? 'Likely automated' : 'Possibly automated', odd.join('; ')];
    return ['Insufficient evidence', inputs.has('scroll') ? 'scrolled, but no pointer, touch or keyboard input seen' : 'no input seen, which proves nothing'];
  };
  let told = 'none';
  // Automation is reported as soon as it shows, because such browsers often close without a goodbye.
  const behaviour = leaving => {
    const [classification, reasons] = classify();
    if (classification === told || !(leaving || classification.endsWith('automated'))) return;
    const gaps = moves.slice(1).map((t, i) => t - moves[i]).sort((a, b) => a - b);
    const data = { classification, previous: told, reasons, webdriver: !!navigator.webdriver, inputs: [...inputs].sort().join(', ') || 'none', fast_traversal: fast };
    if (first !== null) data.first_interaction_s = tenths(first);
    if (gaps.length) {
      data.sections_per_s = Math.round(gaps.length / Math.max(moves.at(-1) - moves[0], 100) * 1e5) / 100;
      data.median_section_gap_s = tenths(gaps[gaps.length >> 1]);
    }
    track('Visitor behaviour', data);
    told = classification;
  };

  // --- Clicks. "toggle" does not bubble, so everything listens in the capture phase.
  const opened = new Set();
  on(document, 'toggle', e => {
    look();
    const d = e.target;
    if (!d.open || opened.has(d) || !d.matches('details')) return;
    opened.add(d);
    if (d.matches('.project')) track('Project opened', { project: d.querySelector('summary').textContent.trim() });
    else track('Experience opened', { company: d.closest('.role').querySelector('h3').textContent.trim() });
  }, { capture: true });
  const link = a => {
    const text = a.textContent.trim(), file = a.pathname.split('/').pop();
    const pdf = /\.pdf$/i.test(file), saves = a.hasAttribute('download');
    if (a.protocol === 'mailto:' || a.protocol === 'tel:') return ['Contact clicked', { method: a.protocol === 'tel:' ? 'Phone' : 'Email' }];
    if (a.getAttribute('href').startsWith('#')) return ['Navigation clicked', { target: a.hash.slice(1) }];
    if ((pdf || saves) && /\b(cv|r[eé]sum[eé]|lebenslauf)\b/i.test(`${text} ${file.replace(/[_-]/g, ' ')}`)) return [saves ? 'Resume downloaded' : 'Resume previewed', { file }];
    if (/paper|publication|research/i.test(a.closest('ul')?.previousElementSibling?.textContent)) return ['Research paper opened', { paper: text, action: saves || pdf ? 'download' : 'open' }];
    if (a.host === location.host || !a.protocol.startsWith('http')) return null;
    const host = a.host.replace(/^www\./, '');
    return ['External link clicked', { type: { 'github.com': 'GitHub', 'linkedin.com': 'LinkedIn' }[host] || host, link: text }];
  };
  on(document, 'click auxclick', e => {
    if (e.type === 'auxclick' && e.button !== 1) return;
    if (!e.isTrusted) scripted = true;
    const a = e.target.closest?.('a[href]');
    const event = a && link(a);
    if (!event) return;
    if (event[0] === 'Navigation clicked') { tick(); lastJump = visible; }
    track(...event);
  }, { capture: true });

  // --- Leaving and coming back. Hiding the page is the last moment a phone reliably gives us.
  let snapshot = 0, summed = -1;
  const stop = () => { last = null; clearInterval(beat); clearTimeout(viewTimer); };
  const pause = () => {
    if (last === null) return;
    drain();
    heartbeat();
    for (const s of sections.values()) {
      const total = secs(s.time);
      if (!s.visits || total <= s.sent) continue;
      track('Section engagement', { section: s.name, duration_added_s: total - s.sent, duration_total_s: total, visit_count: s.visits, scroll_depth: s.depth });
      s.sent = total;
    }
    behaviour(true);
    if (secs(visible) > summed) {
      summed = secs(visible);
      track('Visit summary', { snapshot: ++snapshot, classification: told, visible_total_s: summed, engaged_total_s: secs(engaged), sections_viewed: [...sections.values()].filter(s => s.visits).length, max_scroll: maxScroll });
    }
    stop();
  };
  const resume = () => {
    if (last !== null || document.visibilityState !== 'visible') return;
    last = lastInput = performance.now();   // coming back to the tab is itself an action
    beat = setInterval(heartbeat, HEARTBEAT);
    armView();
    look();
  };
  on(document, 'visibilitychange', () => document.visibilityState === 'visible' ? resume() : pause());
  on(window, 'pagehide', pause);
  on(window, 'pageshow', resume);           // also fires when Back brings the page out of the cache
  on(window, 'resize', look);

  const io = new IntersectionObserver(es => {
    es.forEach(e => onScreen[e.isIntersecting ? 'add' : 'delete'](sections.get(e.target)));
    look();
  });
  sections.forEach((_, el) => io.observe(el));
  off.signal.addEventListener('abort', () => io.disconnect());
  resume();
  if (document.readyState === 'complete') loaded(); else on(window, 'load', loaded);
})();
