(function () {
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
  function sel(el) { try { var r = document.createRange(); r.selectNodeContents(el); var s = getSelection(); s.removeAllRanges(); s.addRange(r); } catch (e) {} }
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    var label = b.textContent;
    b.addEventListener('click', function () {
      var el = document.getElementById(b.getAttribute('data-copy'));
      if (!el) return;
      var done = function (t) { b.textContent = t; setTimeout(function () { b.textContent = label; }, 1600); };
      try { navigator.clipboard.writeText(el.textContent).then(function () { done('Copied'); }, function () { sel(el); done('Select and copy'); }); }
      catch (e) { sel(el); done('Select and copy'); }
    });
  });
  var tb = document.getElementById('copy-tpl'), TPL = null;
  if (tb) {
    try { fetch('downloads/clerks-ledger-template.html').then(function (r) { return r.ok ? r.text() : null; }).then(function (t) { TPL = t; }).catch(function () {}); } catch (e) {}
    tb.addEventListener('click', function () {
      var say = function (t) { tb.textContent = t; setTimeout(function () { tb.textContent = 'Copy'; }, 2200); };
      if (!TPL) { say('Use the download link'); return; }
      try { navigator.clipboard.writeText(TPL).then(function () { say('Copied'); }, function () { say('Use the download link'); }); } catch (e) { say('Use the download link'); }
    });
  }

  // ---- animations (all optional: the page reads the same without them) ----
  var still = false;
  try { still = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
  // fade sections and cards in as they scroll into view
  if (!still && 'IntersectionObserver' in window) {
    document.documentElement.classList.add('js');
    var sel = '.reveal,.band,.who>div,.cards .card,.glance li,.flow li,.tour figure,.layers li,.rules li,figure.schema,.tablewrap,.step,#need,#lessons,.asks .ask,main.home>section>h2,main.doc>section>h2';
    var seen = new Map();
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { threshold: 0, rootMargin: '0px 0px -6% 0px' });
    document.querySelectorAll(sel).forEach(function (el) {
      var p = el.parentNode, n = seen.get(p) || 0; seen.set(p, n + 1);
      el.style.setProperty('--rd', Math.min(n, 6) * 70 + 'ms');
      el.classList.add('rv'); io.observe(el);
    });
  }
  // header shadow once the page has scrolled
  var onScroll = function () { document.documentElement.classList.toggle('scrolled', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();
  // highlight the current section in the install page's contents list
  var tocLinks = document.querySelectorAll('nav.toc a[href^="#"]');
  if (tocLinks.length && 'IntersectionObserver' in window) {
    var byId = {}; tocLinks.forEach(function (a) { byId[a.getAttribute('href').slice(1)] = a; });
    var spy = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        if (!e.isIntersecting) return;
        tocLinks.forEach(function (a) { a.classList.remove('active'); });
        var a = byId[e.target.id]; if (a) a.classList.add('active');
      });
    }, { rootMargin: '-15% 0px -70% 0px' });
    Object.keys(byId).forEach(function (id) { var t = document.getElementById(id); if (t) spy.observe(t); });
  }
  var hc = document.getElementById('hero-chart');
  if (hc) {
    var cap = document.getElementById('hc-cap'), btns = hc.querySelectorAll('.hc-toggle button'), timer = null;
    var shown = Number(hc.getAttribute('data-avg-all').replace(/,/g, ''));
    var setMode = function (m) {
      hc.setAttribute('data-mode', m);
      btns.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-mode') === m ? 'true' : 'false'); });
      if (!cap) return;
      var to = Number(hc.getAttribute(m === 'all' ? 'data-avg-all' : 'data-avg-core').replace(/,/g, ''));
      var tail = m === 'all' ? '. March and October include big one-off purchases.' : '. With the one-offs left out, the everyday trend is steady.';
      var from = shown, t0 = null;
      var fmt = function (v) { return Math.round(v).toLocaleString('en'); };
      if (still || !window.requestAnimationFrame) { shown = to; cap.textContent = 'Average month ' + fmt(to) + tail; return; }
      var step = function (ts) {
        if (t0 === null) t0 = ts;
        var k = Math.min(1, (ts - t0) / 600), e = 1 - Math.pow(1 - k, 3);
        shown = from + (to - from) * e;
        cap.textContent = 'Average month ' + fmt(shown) + tail;
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    btns.forEach(function (b) { b.addEventListener('click', function () { if (timer) { clearInterval(timer); timer = null; } setMode(b.getAttribute('data-mode')); }); });
    if (!still) timer = setInterval(function () { setMode(hc.getAttribute('data-mode') === 'all' ? 'core' : 'all'); }, 4500);
  }
  document.querySelectorAll('input[data-step]').forEach(function (c) {
    var k = 'clerksledger-step-' + c.getAttribute('data-step');
    if (store(k) === '1') c.checked = true;
    c.addEventListener('change', function () { store(k, c.checked ? '1' : '0'); });
  });
})();
