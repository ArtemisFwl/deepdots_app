/*
 * Light / dark theme. Runs in <head> before the page draws, so there is no flash.
 * The choice is saved per device; with no saved choice it follows the system setting.
 * Any element with class "theme-toggle" becomes a toggle button.
 */
(function () {
  var KEY = 'dd.theme';
  var root = document.documentElement;

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function system() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function apply(theme) {
    root.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f4f6fb' : '#0f1420');
    var buttons = document.querySelectorAll('.theme-toggle');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].textContent = theme === 'light' ? '🌙' : '☀️';
      buttons[i].setAttribute('title', theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
      buttons[i].setAttribute('aria-label', buttons[i].getAttribute('title'));
    }
  }

  apply(saved() || system());

  window.ddToggleTheme = function () {
    var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(KEY, next); } catch (e) { /* not saved, still applied */ }
    apply(next);
    document.dispatchEvent(new CustomEvent('dd:theme', { detail: next }));
  };

  document.addEventListener('DOMContentLoaded', function () {
    apply(root.getAttribute('data-theme'));
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('.theme-toggle');
      if (t) window.ddToggleTheme();
    });
  });

  // Follow the system theme while the user hasn't picked one.
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: light)');
    var onChange = function () { if (!saved()) apply(system()); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }
})();
