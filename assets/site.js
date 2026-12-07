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
  document.querySelectorAll('input[data-step]').forEach(function (c) {
    var k = 'clerksledger-step-' + c.getAttribute('data-step');
    if (store(k) === '1') c.checked = true;
    c.addEventListener('change', function () { store(k, c.checked ? '1' : '0'); });
  });
})();
