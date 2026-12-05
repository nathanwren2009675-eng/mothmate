// Chooses the light or dark look before the page is drawn, so there is no flash of the wrong one.
// Kept as its own small file because the page's security rules do not allow inline scripts.
// The choice (Match my device / Light / Dark) is remembered in this browser and also used on the sign-in page.
(function () {
  var KEY = 'mothmate.theme', root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function pref() { try { var v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'auto'; } catch (e) { return 'auto'; } }
  function apply() {
    var p = pref(), dark = p === 'dark' || (p === 'auto' && !!mq && mq.matches);
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', dark ? '#031f0e' : '#052e15');
  }
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  window.mmTheme = {
    get: pref,
    set: function (v) { try { if (v === 'light' || v === 'dark') localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) {} apply(); }
  };
})();
