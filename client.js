/* dsh-composer-tray — client bundle (hand-written against the shipped
 * `window.__ModuleLoader__` closure-factory shape, so no build step is needed).
 *
 * What it does
 * ------------
 * The composer tool row (`conversation.input.left`) is a shared seat: every
 * installed plugin that wants a button in it registers another entry, and once
 * there are more than a few the row no longer fits on one line. This plugin
 * registers ONE entry at the very front of that slot — a small round chevron —
 * and folds every later entry of the same slot into a floating tray panel
 * above the tool row:
 *
 *   [ + ] [ permissions ] [ plan ] [ ⌃ 5 ]      <- collapsed
 *   [ + ] [ permissions ] [ plan ] [ ⌄ 5 ]
 *            ┌───────────────────────────┐
 *            │ [chip] [chip] [chip]      │      <- open
 *            │ [chip] [chip]             │
 *            └───────────────────────────┘
 *
 * Everything after the tray entry in the slot is collected, so a plugin
 * installed later lands in the tray with no change here: entries are re-read
 * from the DOM on every registration change (MutationObserver) and the panel is
 * re-measured. The first sight of the tray opens it once, so an install never
 * looks like the buttons disappeared.
 *
 * How the entries are moved without touching React
 * ------------------------------------------------
 * The entries are other plugins' React subtrees. Reparenting their DOM nodes
 * (or rendering their React components directly) would desynchronise React's
 * copy of the tree and break the next sibling update, so this plugin never
 * moves a node: it hides the collected entries with `display: none` while
 * collapsed and only assigns *inline geometry* (`position/left/bottom/
 * visibility`) while the tray is open. Every inline property the owner plugin
 * wrote itself is snapshotted before this plugin first writes, and put back
 * verbatim on close or unload — a chip that keeps its own `position: relative`
 * for its own popover still gets it back.
 *
 * Layout is a tiny flow algorithm because the entries are siblings rather than
 * children of the panel: they cannot be laid out by a flex container that does
 * not contain them. Each entry is measured at its natural size (temporarily
 * absolute + hidden inside one synchronous task, so nothing paints) and placed
 * into rows inside the panel's rectangle, which the panel itself draws.
 *
 * Overlay safety
 * --------------
 * The panel is absolutely positioned inside the composer card — the same
 * pattern the shipped model/permission menus and the jailbreak/prompt-manager
 * chips use — so it needs no portal. `position: fixed` would have to portal to
 * `document.body`; this plugin never uses fixed positioning.
 *
 * Failure posture
 * ---------------
 * Every DOM step is guarded. If anything fails, the collected entries are
 * restored to their own styles so the row keeps working exactly as before this
 * plugin was installed.
 */

window.__ModuleLoader__.load({
  id: 'dsh-composer-tray',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require('react');
    var h = React.createElement;

    /* ---- constants ----------------------------------------------------- */

    var SLOT = 'conversation.input.left';
    var ENTRY_ID = 'composer-tray';
    /* A deliberately tiny order: the tray must be the FIRST entry of the slot so
     * that every sibling after it is collectable. The registry only sorts by
     * `order`, so a negative value is fine. */
    var ENTRY_ORDER = -1000000;
    var NS = 'composer-tray';
    var OPEN_KEY = 'dsh-composer-tray/open';

    /* Panel geometry (CSS px). PANEL_GAP is mirrored by the panel's
     * `bottom: calc(100% + 8px)`; keep the two in step. */
    var PANEL_GAP = 8;
    var PANEL_PAD = 8;
    var ITEM_GAP = 6;
    var MAX_PANEL_WIDTH = 460;
    var MIN_PANEL_WIDTH = 140;
    var CARD_EDGE = 8;

    var STYLE_ID = 'dsh-composer-tray/styles';

    /* Inline properties this plugin may write on a collected element. */
    var STYLE_PROPS = ['display', 'position', 'left', 'right', 'top', 'bottom', 'margin', 'visibility', 'z-index'];

    /* The session whose composer the tray last rendered in. Module level on
     * purpose: the composer may remount per session, and a component-local ref
     * would be reset by that remount. */
    var lastSessionId = null;
    var panelSeq = 0;

    /* ---- copy ---------------------------------------------------------- */

    var EN = {
      'tray.title': 'Plugin tools',
      'tray.open': 'Open plugin tools',
      'tray.close': 'Close plugin tools',
    };
    var ZH = {
      'tray.title': '插件工具',
      'tray.open': '展开插件工具',
      'tray.close': '收起插件工具',
    };

    function format(text, params) {
      if (params === undefined || params === null) return text;
      var out = text;
      for (var key in params) {
        if (Object.prototype.hasOwnProperty.call(params, key)) {
          out = out.split('{' + key + '}').join(String(params[key]));
        }
      }
      return out;
    }

    /** Locale-service-free translation used until (or instead of) the service. */
    function localTranslate(key, params) {
      var dict = EN;
      try {
        var nav = window.navigator;
        var tag = nav === undefined || nav === null ? '' : String(nav.language || nav.userLanguage || '');
        var doc = document.documentElement;
        var docLang = doc === null ? '' : String(doc.getAttribute('lang') || '');
        if (/^zh/i.test(tag) || /^zh/i.test(docLang)) dict = ZH;
      } catch (error) {
        dict = EN;
      }
      var text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : EN[key];
      return format(text === undefined ? key : text, params);
    }

    /* ---- styles -------------------------------------------------------- */

    var CSS = [
      /* Seat: our slot entry. `position: relative` makes it the panel's
         containing block, so the panel opens above the chevron rather than
         above the whole tool row. */
      '.dct-seat { position: relative; display: inline-flex; align-items: center; flex: none; }',
      /* Nothing to collect: the seat must add no gap of its own. */
      '.dct-seat[data-dct-empty="1"] { display: none; }',
      '.dct-toggle { position: relative; z-index: 2; display: grid; place-items: center; width: 28px; height: 28px;'
        + ' margin: 0; padding: 0; border: none; border-radius: 999px; background: transparent;'
        + ' color: var(--dsw-alias-label-secondary); cursor: pointer; }',
      '@media (hover: hover) { .dct-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); } }',
      '.dct-toggle[data-dct-open="1"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.dct-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.dct-glyph { display: block; width: 16px; height: 16px; pointer-events: none; transition: transform 140ms ease; }',
      '.dct-toggle[data-dct-open="1"] .dct-glyph { transform: rotate(180deg); }',
      /* A collected switch is currently on: one dot, so folding a toggle away
         never hides whether it is on. */
      '.dct-live { position: absolute; right: 1px; bottom: 1px; width: 6px; height: 6px;'
        + ' border-radius: 50%; background: var(--dsw-alias-state-success-primary);'
        + ' box-shadow: 0 0 0 1.5px var(--dsw-specific-input-major, transparent); pointer-events: none; }',
      /* The tray surface. Geometry (left/bottom/width/height) is written inline
         because it is measured from the live tool row. */
      '.dct-panel { position: absolute; box-sizing: border-box; display: block;'
        + ' border-radius: var(--dsw-radius-lg, 14px); border: 1px solid var(--dsw-alias-border-l1);'
        + ' background: var(--dsw-menu-surface-fill, var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1)));'
        + ' box-shadow: var(--dsw-elevation-prominent, 0 10px 28px rgba(15, 23, 42, 0.18));'
        + ' backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); }',
      '@media (prefers-reduced-motion: reduce) { .dct-glyph { transition: none; } }',
    ].join('\n');

    /** Install the stylesheet once; returns its disposer. */
    function installStyles() {
      if (typeof document === 'undefined') return function () {};
      var selector = 'style[data-plugin-css="' + STYLE_ID + '"]';
      if (document.querySelector(selector) !== null) return function () {};
      var tag = document.createElement('style');
      tag.setAttribute('data-plugin', 'dsh-composer-tray');
      tag.setAttribute('data-plugin-css', STYLE_ID);
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return function () {
        if (tag.parentNode !== null) tag.parentNode.removeChild(tag);
      };
    }

    /* ---- inline-style ownership ---------------------------------------- */

    /* element -> the inline values its owner had before this plugin wrote. */
    var savedStyles = new WeakMap();

    function rememberStyles(el) {
      if (savedStyles.has(el)) return;
      var saved = {};
      for (var i = 0; i < STYLE_PROPS.length; i += 1) {
        var prop = STYLE_PROPS[i];
        saved[prop] = el.style.getPropertyValue(prop);
      }
      savedStyles.set(el, saved);
    }

    function restoreStyles(el) {
      var saved = savedStyles.get(el);
      if (saved === undefined) return;
      savedStyles.delete(el);
      for (var i = 0; i < STYLE_PROPS.length; i += 1) {
        var prop = STYLE_PROPS[i];
        el.style.setProperty(prop, saved[prop]);
      }
    }

    /* ---- DOM helpers --------------------------------------------------- */

    function isContents(node) {
      if (node === null || node === undefined) return false;
      var style = window.getComputedStyle(node);
      return style !== null && style.display === 'contents';
    }

    /**
     * The nearest ancestor that actually generates a box. Slot render sites are
     * `display: contents` anchors, and a `display: contents` element cannot be
     * the containing block for absolute children — so the panel and the placed
     * entries must be measured against the first real boxed ancestor (the
     * composer's `.tools` control group).
     * @param seat - our own seat element (itself boxed).
     * @returns the boxed ancestor, or null when the composer is unreachable.
     */
    function boxedAncestor(seat) {
      var node = seat.parentElement;
      var guard = 0;
      while (node !== null && guard < 32) {
        if (node === document.body || node === document.documentElement) return null;
        if (!isContents(node)) return node;
        node = node.parentElement;
        guard += 1;
      }
      return null;
    }

    /**
     * The slot entry root that contains our seat. The renderer gives every entry
     * of a `list` slot its own anchor (`[data-slot-item]`, `display: contents`),
     * so the seat's own siblings are empty — the collectable entries are the
     * siblings of that wrapper, not of the seat. Falls back to the nearest
     * `display: contents` ancestor (a renderer that wraps entries without the
     * attribute) and finally to the seat itself (an entry that is not wrapped).
     * @param seat - our own seat element.
     * @returns the entry root whose siblings are the collectable entries.
     */
    function entryRootOf(seat) {
      if (typeof seat.closest === 'function') {
        var wrapper = seat.closest('[data-slot-item]');
        if (wrapper !== null) return wrapper;
      }
      var node = seat;
      var guard = 0;
      while (node.parentElement !== null && guard < 32) {
        var parent = node.parentElement;
        if (parent.hasAttribute('data-slot') || !isContents(parent)) break;
        node = parent;
        guard += 1;
      }
      return node;
    }

    /** The slot entries registered after ours, in render order. */
    function collectEntries(seat) {
      var entries = [];
      var node = entryRootOf(seat).nextElementSibling;
      while (node !== null) {
        /* A retired cell renders this marker: it contributes no button. */
        if (!node.hasAttribute('data-slot-error')) entries.push(node);
        node = node.nextElementSibling;
      }
      return entries;
    }

    /**
     * The boxed elements contributed by one entry. An entry whose own root is a
     * `display: contents` fragment contributes its boxed descendants instead,
     * because a contents element cannot be positioned or measured.
     * @param entry - one slot entry root.
     * @returns the boxed elements, in document order.
     */
    function boxesOf(entry) {
      var boxes = [];
      var queue = [entry];
      var guard = 0;
      while (queue.length > 0 && guard < 256) {
        var node = queue.shift();
        guard += 1;
        if (isContents(node)) {
          var child = node.firstElementChild;
          while (child !== null) {
            queue.push(child);
            child = child.nextElementSibling;
          }
        } else {
          boxes.push(node);
        }
      }
      return boxes;
    }

    /** Collapsed: geometry handed back, entry hidden. */
    function hideEntries(entries) {
      for (var i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        var boxes = boxesOf(entry);
        for (var b = 0; b < boxes.length; b += 1) restoreStyles(boxes[b]);
        if (savedStyles.has(entry) && entry.style.display === 'none') continue;
        rememberStyles(entry);
        entry.style.display = 'none';
      }
    }

    /** Unload: every collected element gets its own inline styles back. */
    function restoreEntries(entries) {
      for (var i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        var boxes = boxesOf(entry);
        for (var b = 0; b < boxes.length; b += 1) restoreStyles(boxes[b]);
        restoreStyles(entry);
      }
    }

    /**
     * Place every collected entry inside the tray panel.
     * @param seat - our seat element (the panel's containing block).
     * @param host - the boxed ancestor all placed geometry is relative to.
     * @param panel - the panel element.
     * @param entries - collected entries, in render order.
     * @returns the number of placed boxes (0 when nothing was measurable).
     */
    function placeEntries(seat, host, panel, entries) {
      if (panel === null || panel === undefined) return 0;

      host.style.position = 'relative';

      /* Pass 1: hand each entry its own display back, then make every box
       * measurable at its natural size. Absolute + hidden takes it out of the
       * row flow, and the whole pass runs synchronously, so the intermediate
       * state never paints. */
      var candidates = [];
      var i;
      for (i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        restoreStyles(entry);
        rememberStyles(entry);
        var boxes = boxesOf(entry);
        for (var b = 0; b < boxes.length; b += 1) {
          var box = boxes[b];
          rememberStyles(box);
          box.style.setProperty('visibility', 'hidden');
          box.style.setProperty('position', 'absolute');
          box.style.setProperty('left', '0px');
          box.style.setProperty('right', 'auto');
          box.style.setProperty('top', '0px');
          box.style.setProperty('bottom', 'auto');
          box.style.setProperty('margin', '0px');
          candidates.push({ el: box });
        }
      }

      /* Pass 2: measure (one layout flush for the whole batch). */
      var measured = [];
      for (i = 0; i < candidates.length; i += 1) {
        var rect = candidates[i].el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          measured.push({ el: candidates[i].el, w: rect.width, h: rect.height });
        }
      }
      if (measured.length === 0) {
        panel.style.display = 'none';
        return 0;
      }

      /* Pass 3: flow the items into rows that fit the space the card offers. */
      var card = seat.closest('[data-composer-card]');
      var cardRect = (card === null ? host : card).getBoundingClientRect();
      var hostRect = host.getBoundingClientRect();
      var seatRect = seat.getBoundingClientRect();

      var cardLeft = cardRect.left + CARD_EDGE;
      var cardRight = cardRect.right - CARD_EDGE;
      var available = Math.max(MIN_PANEL_WIDTH, cardRight - cardLeft);
      var wrapLimit = Math.min(MAX_PANEL_WIDTH, available) - PANEL_PAD * 2;
      if (wrapLimit < 80) wrapLimit = 80;

      var rows = [];
      var row = null;
      for (i = 0; i < measured.length; i += 1) {
        var item = measured[i];
        var gap = row === null || row.items.length === 0 ? 0 : ITEM_GAP;
        if (row === null || (row.items.length > 0 && row.w + gap + item.w > wrapLimit)) {
          row = { items: [], w: 0, h: 0 };
          rows.push(row);
          gap = 0;
        }
        row.items.push(item);
        row.w += gap + item.w;
        if (item.h > row.h) row.h = item.h;
      }

      var contentWidth = 0;
      var contentHeight = 0;
      for (i = 0; i < rows.length; i += 1) {
        if (rows[i].w > contentWidth) contentWidth = rows[i].w;
        contentHeight += rows[i].h + (i > 0 ? ITEM_GAP : 0);
      }
      var panelWidth = Math.min(available, Math.ceil(contentWidth) + PANEL_PAD * 2);
      var panelHeight = Math.ceil(contentHeight) + PANEL_PAD * 2;

      /* Horizontal seat: the panel opens from the chevron and slides left only
       * when the card edge would be crossed. */
      var spaceRight = cardRight - seatRect.left;
      var shift = panelWidth > spaceRight ? spaceRight - panelWidth : 0;
      var minShift = cardLeft - seatRect.left;
      if (shift < minShift) shift = minShift;
      if (shift > 0) shift = 0;

      panel.style.display = '';
      panel.style.setProperty('left', Math.round(shift) + 'px');
      panel.style.setProperty('bottom', 'calc(100% + ' + PANEL_GAP + 'px)');
      panel.style.setProperty('width', Math.round(panelWidth) + 'px');
      panel.style.setProperty('height', Math.round(panelHeight) + 'px');

      /* Vertical seat: `bottom` is measured from the host's bottom edge, and the
       * panel's bottom edge sits PANEL_GAP above the seat's top edge. */
      var seatTopUp = hostRect.bottom - seatRect.top;
      var panelBottomUp = seatTopUp + PANEL_GAP;
      var baseLeft = (seatRect.left - hostRect.left) + shift + PANEL_PAD;
      var cursorY = PANEL_PAD;

      for (i = 0; i < rows.length; i += 1) {
        var currentRow = rows[i];
        var cursorX = 0;
        for (var j = 0; j < currentRow.items.length; j += 1) {
          var cell = currentRow.items[j];
          if (j > 0) cursorX += ITEM_GAP;
          var topInPanel = cursorY + (currentRow.h - cell.h) / 2;
          var bottomUp = panelBottomUp + panelHeight - topInPanel - cell.h;
          cell.el.style.setProperty('left', Math.round(baseLeft + cursorX) + 'px');
          cell.el.style.setProperty('bottom', Math.round(bottomUp) + 'px');
          cell.el.style.setProperty('top', 'auto');
          cell.el.style.setProperty('visibility', 'visible');
          cursorX += cell.w;
        }
        cursorY += currentRow.h + ITEM_GAP;
      }

      return measured.length;
    }

    /* ---- component ----------------------------------------------------- */

    function Chevron() {
      /* "Fold into a tray": a chevron above a tray lip. Rotates 180deg while the
       * tray is open (see the stylesheet). */
      return h('svg', {
        className: 'dct-glyph', viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
      },
        h('path', {
          d: 'M4.2 9.1 8 5.3l3.8 3.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M3.4 11.4v.6a2 2 0 0 0 2 2h5.2a2 2 0 0 0 2-2v-.6',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }));
    }

    /* An install opens the tray once, so the buttons are visibly accounted for
     * instead of simply gone; the first toggle stores the real preference. */
    function readOpen() {
      try {
        var stored = window.localStorage.getItem(OPEN_KEY);
        return stored === null ? true : stored === '1';
      } catch (error) {
        return true;
      }
    }

    function writeOpen(open) {
      try {
        window.localStorage.setItem(OPEN_KEY, open ? '1' : '0');
      } catch (error) {
        /* a blocked storage must not break the tray */
      }
    }

    /**
     * The composer tool tray: one chevron plus the collected plugin entries.
     * @param props - slot props for `conversation.input.left` (`sessionId`, `t`).
     */
    function ComposerTray(props) {
      var service = typeof props.t === 'function' ? props.t : null;
      var panelId = React.useMemo(function () {
        panelSeq += 1;
        return 'dct-panel-' + panelSeq;
      }, []);

      /**
       * Copy through the Client locale service, falling back to the bundled
       * dictionary whenever the service is absent or has no entry for the key
       * (a translator that echoes the key means "unknown namespace").
       */
      function translate(key, params) {
        if (service !== null) {
          try {
            var text = service(key, params);
            if (typeof text === 'string' && text !== key && text !== '') return text;
          } catch (error) {
            /* fall through to the bundled dictionary */
          }
        }
        return localTranslate(key, params);
      }

      var openState = React.useState(readOpen);
      var open = openState[0];
      var setOpen = openState[1];
      var countState = React.useState(0);
      var count = countState[0];
      var setCount = countState[1];
      var liveState = React.useState(false);
      var live = liveState[0];
      var setLive = liveState[1];

      var seatRef = React.useRef(null);
      var panelRef = React.useRef(null);
      var openRef = React.useRef(open);
      var countRef = React.useRef(0);
      var entriesRef = React.useRef([]);
      var hostRef = React.useRef(null);
      openRef.current = open;

      /**
       * Close and remember it; every close path goes through here.
       * @param remember - whether this close is the user's choice. An automatic
       *   close (the slot is still empty on first paint, before the sibling
       *   plugins have registered) must NOT overwrite the stored preference:
       *   doing so permanently defeats the one-time first-install open.
       */
      function closeTray(remember) {
        openRef.current = false;
        setOpen(false);
        if (remember !== false) writeOpen(false);
      }

      /**
       * Re-read the slot entries and apply the current posture. Idempotent: it
       * runs on mount, on every toggle, on slot mutations and on resize.
       */
      function sync() {
        var seat = seatRef.current;
        if (seat === null) return;
        try {
          var host = boxedAncestor(seat);
          var entries = collectEntries(seat);
          entriesRef.current = entries;
          hostRef.current = host;

          if (openRef.current && host !== null) {
            /* A tray with nothing measurable (every entry still unmounted, or
             * a zero-sized chip) would leave the entries in the measuring
             * posture: absolutely positioned and hidden, so they would vanish
             * from the row without ever reaching the panel. Fall back to the
             * collapsed posture instead, which hides them in one known way. */
            if (placeEntries(seat, host, panelRef.current, entries) === 0) hideEntries(entries);
          } else {
            hideEntries(entries);
            if (host !== null && host.style.position === 'relative') host.style.position = '';
          }

          /* A collected switch that is on right now stays visible as one dot:
           * folding a toggle away must not hide whether it is on. */
          var switchedOn = false;
          for (var i = 0; i < entries.length; i += 1) {
            if (entries[i].querySelector('[aria-pressed="true"],[aria-checked="true"],[data-state="on"],[data-state="checked"]') !== null) {
              switchedOn = true;
              break;
            }
          }
          setLive(switchedOn);

          /* Collectable entries decide whether the seat exists at all; no count
           * is shown, so an entry that renders nothing right now still belongs
           * to the tray without changing the visible state. */
          var next = entries.length;
          if (next !== countRef.current) {
            countRef.current = next;
            setCount(next);
          }
          if (next === 0 && openRef.current) closeTray(false);
        } catch (error) {
          /* Never leave the row in a half-applied state. */
          try {
            restoreEntries(entriesRef.current);
            var failedHost = hostRef.current;
            if (failedHost !== null) failedHost.style.position = '';
          } catch (ignored) {
            /* the row keeps its own styles */
          }
          closeTray(false);
        }
      }

      React.useLayoutEffect(function () {
        sync();
      }, [open, count]);

      /* Slot churn, label growth, switch state and window resizes all matter. */
      React.useEffect(function () {
        var seat = seatRef.current;
        if (seat === null) return undefined;
        var host = boxedAncestor(seat);
        var frame = 0;
        var schedule = function () {
          if (frame !== 0) return;
          frame = window.requestAnimationFrame(function () {
            frame = 0;
            sync();
          });
        };
        var observer = null;
        if (typeof MutationObserver === 'function' && host !== null) {
          observer = new MutationObserver(schedule);
          observer.observe(host, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['aria-pressed', 'aria-checked', 'data-state'],
          });
        }
        var resizeObserver = null;
        if (typeof ResizeObserver === 'function' && host !== null) {
          resizeObserver = new ResizeObserver(schedule);
          resizeObserver.observe(host);
        }
        window.addEventListener('resize', schedule);
        return function () {
          if (observer !== null) observer.disconnect();
          if (resizeObserver !== null) resizeObserver.disconnect();
          window.removeEventListener('resize', schedule);
          if (frame !== 0) window.cancelAnimationFrame(frame);
          /* Unloading while open must hand the buttons back untouched. */
          try {
            restoreEntries(entriesRef.current);
            if (hostRef.current !== null) hostRef.current.style.position = '';
          } catch (ignored) {
            /* best effort: the entries keep whatever React renders next */
          }
        };
      }, []);

      /* Outside press / Escape closes the tray. */
      React.useEffect(function () {
        if (!open) return undefined;
        var onPointerDown = function (event) {
          var seat = seatRef.current;
          if (seat === null) return;
          var target = event.target;
          if (target === null || typeof target !== 'object') return;
          if (seat.contains(target)) return;
          var entries = entriesRef.current;
          for (var i = 0; i < entries.length; i += 1) {
            if (entries[i].contains(target)) return;
          }
          /* A collected button may own a popover whose portal lives outside the
           * card; those surfaces must not count as "outside" on their first
           * click, or the button would disappear from under its own menu. */
          if (typeof Element !== 'undefined' && target instanceof Element
            && target.closest('[role="menu"],[role="listbox"],[role="dialog"],[role="grid"],[role="tooltip"],[data-composer-overlay],[data-dct-panel]') !== null) {
            return;
          }
          closeTray();
        };
        var onKeyDown = function (event) {
          if (event.key !== 'Escape' && event.key !== 'Esc') return;
          /* Consumed here: a bare Escape must not also reach the app's global
           * shortcuts while the tray owns the key. */
          event.stopPropagation();
          var seat = seatRef.current;
          var active = document.activeElement;
          var focusWasInside = seat !== null
            && (seat.contains(active) || entriesRef.current.some(function (entry) {
              return entry.contains(active);
            }));
          closeTray();
          /* Only pull focus back when it came from the tray; a pointer user's
           * caret stays in the draft. */
          if (focusWasInside && seat !== null) {
            var button = seat.querySelector('button[data-dct-toggle]');
            if (button !== null && typeof button.focus === 'function') button.focus();
          }
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return function () {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [open]);

      /* A session switch folds the tray again. */
      React.useEffect(function () {
        if (lastSessionId !== null && lastSessionId !== props.sessionId) {
          /* Automatic: switching sessions must not erase the user's choice. */
          closeTray(false);
          var seat = seatRef.current;
          if (seat !== null) {
            /* The new session may render a different set of entries. */
            entriesRef.current = collectEntries(seat);
          }
        }
        lastSessionId = props.sessionId;
      }, [props.sessionId]);

      function toggle() {
        if (openRef.current) {
          closeTray();
          return;
        }
        openRef.current = true;
        setOpen(true);
        writeOpen(true);
      }

      var empty = count === 0;
      var label = open ? translate('tray.close') : translate('tray.open');
      var title = label;

      return h('span', {
        ref: seatRef,
        className: 'dct-seat',
        'data-dct-seat': '1',
        'data-dct-empty': empty ? '1' : '0',
        'data-dct-open': open ? '1' : '0',
      },
      h('button', {
        type: 'button',
        className: 'dct-toggle',
        'data-dct-toggle': '1',
        'data-dct-open': open ? '1' : '0',
        'aria-label': label,
        'aria-expanded': open ? 'true' : 'false',
        'aria-controls': panelId,
        title: title,
        onMouseDown: function (event) { event.preventDefault(); },
        onClick: toggle,
      },
      h(Chevron),
      live ? h('span', { className: 'dct-live', 'aria-hidden': 'true' }) : null),
      open
        ? h('div', {
          ref: panelRef,
          className: 'dct-panel',
          id: panelId,
          role: 'group',
          'aria-label': translate('tray.title'),
        })
        : null);
    }

    /* ---- plugin body ---------------------------------------------------- */

    var inject = ['slots'];

    /**
     * Register the tray entry at the head of the composer tool slot.
     * @param ctx - client root context.
     * @param config - optional row config (`{ order }` repositions the chevron).
     */
    function apply(ctx, config) {
      var cfg = config === null || typeof config !== 'object' ? {} : config;
      var order = typeof cfg.order === 'number' ? cfg.order : ENTRY_ORDER;

      ctx.effect(function () {
        return installStyles();
      });

      var translate = localTranslate;
      var locale = ctx.get('locale');
      if (locale !== undefined && locale !== null) {
        try {
          ctx.effect(function () {
            return locale.register(NS, { en: EN, zh: ZH });
          });
          var bound = locale.bind(NS);
          if (typeof bound === 'function') translate = bound;
        } catch (error) {
          translate = localTranslate;
        }
      }

      ctx.slots.inject(SLOT, function () {
        return ctx.slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: order,
          locale: NS,
          label: function () { return translate('tray.title'); },
        }, ComposerTray);
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
