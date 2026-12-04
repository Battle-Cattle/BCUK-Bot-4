(function () {
  const toggle = document.querySelector('.navbar-toggle');
  if (!toggle) return;
  const nav = toggle.closest('.navbar');
  const collapse = document.getElementById('navbar-collapse');
  /* The breakpoint lives in style.css as --nav-collapse-max, the widest viewport at which the nav collapses behind the
     toggle; reading it here keeps the script and the CSS in step. If the stylesheet declares none, `not all` never
     matches, so the nav stays in its full form. */
  const collapseMax = window.getComputedStyle(document.documentElement).getPropertyValue('--nav-collapse-max').trim();
  const mql = window.matchMedia(collapseMax ? '(max-width: ' + collapseMax + ')' : 'not all');

  /**
   * Unconditionally sync ARIA + open state to the current viewport.
   * @param mobile - True when the viewport is at or below the collapse breakpoint (--nav-collapse-max).
   */
  function syncToViewport(mobile) {
    nav.classList.remove('nav-open');
    toggle.setAttribute('aria-expanded', 'false');
    /* On mobile the collapse starts hidden; on desktop it is always visible. */
    collapse.setAttribute('aria-hidden', mobile ? 'true' : 'false');
  }

  /* Set correct initial ARIA state on page load. */
  syncToViewport(mql.matches);

  toggle.addEventListener('click', function () {
    const open = nav.classList.toggle('nav-open');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    collapse.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (!open) closeAllGroups();
  });

  document.addEventListener('click', function (e) {
    if (nav.classList.contains('nav-open') && !nav.contains(e.target)) {
      nav.classList.remove('nav-open');
      toggle.setAttribute('aria-expanded', 'false');
      collapse.setAttribute('aria-hidden', 'true');
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (nav.classList.contains('nav-open')) {
        nav.classList.remove('nav-open');
        toggle.setAttribute('aria-expanded', 'false');
        collapse.setAttribute('aria-hidden', 'true');
        toggle.focus();
      }
      closeAllGroups();
    }
  });

  mql.addEventListener('change', function (e) {
    syncToViewport(e.matches);
  });

  /* ── Nav group dropdowns ────────────────────────────────── */
  const groups = Array.prototype.slice.call(document.querySelectorAll('.nav-group'));

  /**
   * Collapses every nav dropdown group except `except`.
   * @param except - The `.nav-group` element to leave open, or undefined to close them all.
   */
  function closeAllGroups(except) {
    groups.forEach(function (g) {
      if (g !== except) {
        g.classList.remove('open');
        const lbl = g.querySelector('.nav-group-label');
        if (lbl) lbl.setAttribute('aria-expanded', 'false');
      }
    });
  }

  groups.forEach(function (group) {
    const label = group.querySelector('.nav-group-label');
    if (!label) return;

    label.addEventListener('click', function (e) {
      e.stopPropagation();
      const opening = !group.classList.contains('open');
      closeAllGroups(opening ? group : null);
      group.classList.toggle('open', opening);
      label.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });
  });

  /* Close open groups when clicking outside the navbar. */
  document.addEventListener('click', function (e) {
    if (!nav.contains(e.target)) closeAllGroups();
  });
}());
