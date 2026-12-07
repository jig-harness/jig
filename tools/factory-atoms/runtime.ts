/**
 * Zero-dependency client runtime script string for Factory Atoms Visualizer.
 *
 * Emitted as plain browser JavaScript so root `tsconfig.json` stays clean
 * without a DOM lib. Manages WAAPI phase-pinned ambient loops, interactive
 * scenario/scale/step/theme switching, and `deck-step` `data-step` observation
 * with zero external network calls.
 */

export function buildRuntimeScript(): string {
  return String.raw`(function(){
  var d = document;
  var W = window;
  var reduced = W.matchMedia ? W.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var printing = W.matchMedia ? W.matchMedia('print') : null;
  var catalogEl = d.getElementById('fav-catalog');
  var catalog = null;
  if (catalogEl) {
    try { catalog = JSON.parse(catalogEl.textContent || '{}'); } catch (e) { catalog = null; }
  }

  function isMotionBlocked(root) {
    if (d.hidden) return true;
    if (root.getAttribute('data-rest-frame') === 'true') return true;
    if (reduced && reduced.matches) return true;
    if (printing && printing.matches) return true;
    return false;
  }

  function stopAnimations(root) {
    if (root._favAnims) {
      root._favAnims.forEach(function(a) { try { a.cancel(); } catch (e) {} });
    }
    root._favAnims = [];
    root.removeAttribute('data-animating');
  }

  function syncAnimations(root) {
    stopAnimations(root);
    if (isMotionBlocked(root)) return;
    var raw = root.getAttribute('data-waapi-tracks');
    if (!raw) return;
    var tracks = [];
    try { tracks = JSON.parse(raw); } catch (e) { tracks = []; }
    var activeScene = root.querySelector('.fav-scene[data-state="active"]');
    if (!activeScene) return;
    var started = [];
    tracks.forEach(function(track) {
      var nodes = activeScene.querySelectorAll(track.selector);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!el.animate) continue;
        var anim = el.animate(track.keyframes, {
          duration: track.durationMs,
          iterations: Infinity,
          easing: 'ease-in-out'
        });
        anim.startTime = 0;
        started.push(anim);
      }
    });
    if (started.length > 0) {
      root._favAnims = started;
      root.setAttribute('data-animating', 'true');
    }
  }

  function applyStep(root, nextStep) {
    var total = parseInt(root.getAttribute('data-total-steps') || '1', 10);
    var step = Math.max(1, Math.min(total, nextStep));
    if (root.getAttribute('data-step') !== String(step)) {
      root.setAttribute('data-step', String(step));
    }
    var scenes = root.querySelectorAll('.fav-scene');
    for (var i = 0; i < scenes.length; i++) {
      var sc = scenes[i];
      var n = parseInt(sc.getAttribute('data-step') || '1', 10);
      sc.setAttribute('data-state', n === step ? 'active' : (n < step ? 'past' : 'future'));
    }
    var label = root.querySelector('[data-fav-step-label]');
    if (label) label.textContent = 'Step ' + step + ' of ' + total;
    var prev = root.querySelector('[data-fav-step-prev]');
    if (prev) prev.disabled = step <= 1;
    var next = root.querySelector('[data-fav-step-next]');
    if (next) next.disabled = step >= total;
    syncAnimations(root);
  }

  function swapFromCatalog(root, scenarioId, scale, theme, planned) {
    if (!catalog) return;
    var requestedKey = scenarioId + '|' + scale + '|' + (planned ? '1' : '0');
    var key = catalog[requestedKey] ? requestedKey : scenarioId + '|' + scale + '|0';
    var html = catalog[key];
    if (!html) return;
    var currentStep = root.getAttribute('data-step') || '1';
    var sameScenario = root.getAttribute('data-scenario') === scenarioId;
    var holder = d.createElement('div');
    holder.innerHTML = html;
    var fresh = holder.querySelector('.fav-root');
    if (!fresh) return;
    fresh.setAttribute('data-theme', theme);
    if (sameScenario) fresh.setAttribute('data-step', currentStep);
    var toggle = fresh.querySelector('[data-fav-theme-toggle]');
    if (toggle) {
      toggle.textContent = 'Theme: ' + (theme === 'luminous-studio' ? 'Luminous Studio' : 'Jig Paper');
      toggle.setAttribute('data-next-theme', theme === 'luminous-studio' ? 'jig-paper' : 'luminous-studio');
    }
    stopAnimations(root);
    root.replaceWith(fresh);
    initRoot(fresh);
  }

  function initRoot(root) {
    if (root._favBound) return;
    root._favBound = true;
    root.classList.add('fav-js-ready');
    var mode = root.getAttribute('data-mode') || 'interactive';

    if (mode === 'deck-step' && W.MutationObserver) {
      var mo = new W.MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
          if (mutations[i].attributeName === 'data-step') {
            applyStep(root, parseInt(root.getAttribute('data-step') || '1', 10));
          } else if (mutations[i].attributeName === 'data-rest-frame') {
            syncAnimations(root);
          }
        }
      });
      mo.observe(root, { attributes: true, attributeFilter: ['data-step', 'data-rest-frame'] });
    }

    if (mode === 'interactive') {
      root.addEventListener('click', function(e) {
        var target = e.target && e.target.closest ? e.target.closest('button') : null;
        if (!target || !root.contains(target)) return;
        var cur = parseInt(root.getAttribute('data-step') || '1', 10);
        if (target.hasAttribute('data-fav-step-prev')) {
          applyStep(root, cur - 1);
          return;
        }
        if (target.hasAttribute('data-fav-step-next')) {
          applyStep(root, cur + 1);
          return;
        }
        var scale = target.getAttribute('data-fav-scale');
        if (scale) {
          swapFromCatalog(
            root,
            root.getAttribute('data-scenario') || 'S7',
            scale,
            root.getAttribute('data-theme') || 'luminous-studio',
            root.getAttribute('data-planned-hub') === 'true'
          );
          return;
        }
        if (target.hasAttribute('data-fav-theme-toggle')) {
          var nextTheme = target.getAttribute('data-next-theme') || 'jig-paper';
          root.setAttribute('data-theme', nextTheme);
          target.setAttribute('data-next-theme', nextTheme === 'luminous-studio' ? 'jig-paper' : 'luminous-studio');
          target.textContent = 'Theme: ' + (nextTheme === 'luminous-studio' ? 'Luminous Studio' : 'Jig Paper');
          var body = d.body;
          if (body) body.setAttribute('data-preview-theme', nextTheme);
          var deckNodes = d.querySelectorAll('.fav-root[data-mode="deck-step"]');
          for (var j = 0; j < deckNodes.length; j++) {
            deckNodes[j].setAttribute('data-theme', nextTheme);
          }
        }
      });

      root.addEventListener('change', function(e) {
        var el = e.target;
        if (!el) return;
        if (el.hasAttribute('data-fav-scenario')) {
          var nextScenario = el.value;
          var primaryScale = (catalog && catalog['primary:' + nextScenario]) || 'meso';
          swapFromCatalog(
            root,
            nextScenario,
            primaryScale,
            root.getAttribute('data-theme') || 'luminous-studio',
            false
          );
          return;
        }
        if (el.hasAttribute('data-fav-planned-hub')) {
          swapFromCatalog(
            root,
            root.getAttribute('data-scenario') || 'S8',
            root.getAttribute('data-scale') || 'macro',
            root.getAttribute('data-theme') || 'luminous-studio',
            !!el.checked
          );
        }
      });
    }

    applyStep(root, parseInt(root.getAttribute('data-step') || '1', 10));
  }

  function refreshAll() {
    var roots = d.querySelectorAll('.fav-root');
    for (var i = 0; i < roots.length; i++) syncAnimations(roots[i]);
  }

  var roots = d.querySelectorAll('.fav-root');
  for (var i = 0; i < roots.length; i++) initRoot(roots[i]);

  d.addEventListener('visibilitychange', refreshAll);
  W.addEventListener('beforeprint', function() {
    var all = d.querySelectorAll('.fav-root');
    for (var k = 0; k < all.length; k++) stopAnimations(all[k]);
  });
  W.addEventListener('afterprint', refreshAll);
  if (reduced && reduced.addEventListener) reduced.addEventListener('change', refreshAll);
  if (printing && printing.addEventListener) printing.addEventListener('change', refreshAll);
})();`;
}
