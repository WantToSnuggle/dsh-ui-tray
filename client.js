/* dsh-ui-tray — client bundle (hand-written against the shipped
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
 * Dragging
 * --------
 * Tools can be dragged INTO the tray from the toolbar, and back OUT of the
 * tray onto the toolbar. Dropping a toolbar tool on the chevron or the open
 * panel collects it; dropping a tray tool anywhere outside the panel and the
 * chevron hands it back to the toolbar. The choices are stored in
 * `localStorage` (`dsh-ui-tray/layout`) as two explicit lists, so the default
 * behaviour (entries after the tray) still applies to tools never dragged.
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
 * chips use — so it needs no portal. The panel itself never uses fixed
 * positioning; the only fixed element is the transient drag preview
 * (`.dct-ghost`), which lives on `document.body` and is removed when the drag
 * ends.
 *
 * Failure posture
 * ---------------
 * Every DOM step is guarded. If anything fails, the collected entries are
 * restored to their own styles so the row keeps working exactly as before this
 * plugin was installed.
 */

window.__ModuleLoader__.load({
  id: 'dsh-ui-tray',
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
    var NS = 'dsh-ui-tray';
    var OPEN_KEY = 'dsh-ui-tray/open';
    var LAYOUT_KEY = 'dsh-ui-tray/layout';
    var DRAG_THRESHOLD = 5;

    /* Panel geometry (CSS px). PANEL_GAP is mirrored by the panel's
     * `bottom: calc(100% + 8px)`; keep the two in step. */
    var PANEL_GAP = 8;
    var PANEL_PAD = 8;
    var ITEM_GAP = 6;
    var MAX_PANEL_WIDTH = 460;
    var MIN_PANEL_WIDTH = 140;
    var CARD_EDGE = 8;

    var STYLE_ID = 'dsh-ui-tray/styles';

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
      'tray.empty': 'Drag tools here',
      'tray.dropIn': 'Drop to add to tray',
      'tray.dropOut': 'Drop to move back to toolbar',
      'tray.dropSort': 'Drop to reorder',
    };
    var ZH = {
      'tray.title': '插件工具',
      'tray.open': '展开插件工具',
      'tray.close': '收起插件工具',
      'tray.empty': '把工具拖到这里',
      'tray.dropIn': '松手收进托盘',
      'tray.dropOut': '松手移回工具栏',
      'tray.dropSort': '松手调整顺序',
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
      /* Empty tray: a visible drop target that asks for the first tool. */
      '.dct-panel[data-dct-empty="1"] { padding: 10px 14px; white-space: nowrap; }',
      '.dct-hint { display: block; font-size: 12px; line-height: 16px;'
        + ' color: var(--dsw-alias-label-secondary); pointer-events: none; user-select: none; }',
      /* While a toolbar tool hovers the tray, light up both possible targets. */
      '.dct-seat[data-dct-hover="in"] .dct-toggle { background: var(--dsw-alias-interactive-bg-hover);'
        + ' color: var(--dsw-alias-label-primary); box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary); }',
      '.dct-seat[data-dct-hover="in"] .dct-panel { outline: 2px dashed var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      '.dct-seat[data-dct-hover="sort"] .dct-panel { outline: 2px dashed var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      /* The source control stays in place (React owns it) and only becomes a
         gap while a visual clone follows the pointer. */
      '.dct-entry-dragging { opacity: 0 !important; }',
      /* Neighbours slide to their new slots while the tray is being reordered. */
      '.dct-entry-sliding { transition: left 180ms cubic-bezier(0.2, 0.8, 0.2, 1), bottom 180ms cubic-bezier(0.2, 0.8, 0.2, 1); }',
      'body.dct-dragging, body.dct-dragging * { cursor: grabbing !important; user-select: none !important; }',
      /* Outlined slot the dragged tool will occupy if released now. */
      '.dct-placeholder { position: fixed; z-index: 2147482900; display: block; box-sizing: border-box; pointer-events: none;'
        + ' border-radius: 12px; border: 1.5px dashed var(--dsw-alias-brand-primary, #4d6bfe);'
        + ' background: rgba(77, 107, 254, 0.09); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 10%, transparent);'
        + ' }',
      /* Cursor-following clone; an ephemeral body child, never inside the composer. */
      '.dct-ghost { position: fixed; z-index: 2147483000; display: block; pointer-events: none; user-select: none; will-change: left, top; }',
      '.dct-ghost-items { position: relative; opacity: 0.97; transform: scale(1.06) rotate(1.2deg); transform-origin: 50% 50%;'
        + ' filter: drop-shadow(0 12px 20px rgba(15, 23, 42, 0.28)) drop-shadow(0 2px 4px rgba(15, 23, 42, 0.18));'
        + ' animation: dct-pickup 140ms cubic-bezier(0.2, 0.8, 0.2, 1); }',
      '.dct-ghost-clone { pointer-events: none !important; }',
      '.dct-ghost-hint { position: absolute; left: 0; top: calc(100% + 10px); display: inline-flex; align-items: center;'
        + ' padding: 3px 9px; border-radius: 999px; background: var(--dsw-alias-brand-primary, #4d6bfe); color: #fff;'
        + ' font: 500 11px/16px system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 4px 12px rgba(15, 23, 42, 0.24);'
        + ' white-space: nowrap; pointer-events: none; }',
      '.dct-ghost-hint:empty { display: none; }',
      '.dct-ghost[data-dct-drop="out"] .dct-ghost-hint { background: var(--dsw-alias-label-primary, #1f2328); color: var(--dsw-specific-input-major, #fff); }',
      '@keyframes dct-pickup { from { transform: scale(1) rotate(0deg); filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.16)); }'
        + ' to { transform: scale(1.06) rotate(1.2deg); filter: drop-shadow(0 12px 20px rgba(15, 23, 42, 0.28)) drop-shadow(0 2px 4px rgba(15, 23, 42, 0.18)); } }',
      '@media (prefers-reduced-motion: reduce) { .dct-glyph { transition: none; }'
        + ' .dct-entry-sliding, .dct-placeholder { transition: none !important; }'
        + ' .dct-ghost-items { animation: none; transform: none; } }',
    ].join('\n');

    /** Install the stylesheet once; returns its disposer. */
    function installStyles() {
      if (typeof document === 'undefined') return function () {};
      var selector = 'style[data-plugin-css="' + STYLE_ID + '"]';
      if (document.querySelector(selector) !== null) return function () {};
      var tag = document.createElement('style');
      tag.setAttribute('data-plugin', 'dsh-ui-tray');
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
     * The slot cell that owns this entry. The renderer wraps every list entry
     * in its own `<div data-slot-item style="display:contents">` anchor, and
     * our seat is rendered INSIDE that anchor — so the seat's siblings are
     * nothing; the sibling entries are siblings of the anchor. Without this
     * hop the tray would see zero entries and hide itself.
     * @param seat - our own seat element.
     * @returns the entry cell to start collecting after.
     */
    function ownCell(seat) {
      if (typeof seat.closest === 'function') {
        var cell = seat.closest('[data-slot-item]');
        if (cell !== null) return cell;
      }
      return seat;
    }

    /**
     * Stable DOM identity: the registrant's module name, disambiguated by
     * occurrence order when one plugin registers several entries in this slot.
     * @param entry - one slot entry cell.
     * @param all - every sibling entry cell, in DOM order.
     * @returns the key, or '' when the entry carries no plugin id.
     */
    function keyForEntry(entry, all) {
      var plugin = entry.getAttribute('data-plugin') || '';
      if (plugin === '') return '';
      var duplicate = 0;
      for (var i = 0; i < all.length; i += 1) {
        if (all[i] === entry) return duplicate === 0 ? plugin : plugin + '#' + (duplicate + 1);
        if ((all[i].getAttribute('data-plugin') || '') === plugin) duplicate += 1;
      }
      return '';
    }

    /**
     * Tray sort order: keys recorded by dragging come first, in that recorded
     * order; entries never dragged keep their DOM order and follow. Stale keys
     * (an uninstalled tool) are ignored. This keeps a newly installed plugin
     * appended to the tray without touching earlier manual ordering.
     * @param entries - collected entry cells in DOM order.
     * @param all - every sibling entry cell.
     * @param order - persisted list of entry keys.
     * @returns the collected entries in display order.
     */
    function orderEntries(entries, all, order) {
      if (!Array.isArray(order) || order.length === 0 || entries.length < 2) return entries;
      var byKey = {};
      for (var i = 0; i < entries.length; i += 1) {
        var key = keyForEntry(entries[i], all);
        if (key !== '' && !Object.prototype.hasOwnProperty.call(byKey, key)) byKey[key] = entries[i];
      }
      var result = [];
      var placed = [];
      for (var j = 0; j < order.length; j += 1) {
        var k = order[j];
        if (Object.prototype.hasOwnProperty.call(byKey, k) && placed.indexOf(byKey[k]) === -1) {
          result.push(byKey[k]);
          placed.push(byKey[k]);
        }
      }
      for (var m = 0; m < entries.length; m += 1) {
        if (placed.indexOf(entries[m]) === -1) result.push(entries[m]);
      }
      return result;
    }

    /**
     * Split every sibling slot entry into "inside the tray" and "on the
     * toolbar". Entries after our cell default to inside (the original
     * behaviour); the two explicit lists only record drag decisions.
     * @param seat - our own seat element.
     * @param layout - `{ in: string[], out: string[] }` persisted override lists.
     * @returns `{ all, inside, outside }` entry cells in render order.
     */
    function partitionEntries(seat, layout) {
      var result = { all: [], inside: [], outside: [] };
      var own = ownCell(seat);
      var parent = own.parentElement;
      if (parent === null) return result;
      var seenOwn = false;
      var node = parent.firstElementChild;
      while (node !== null) {
        if (node === own) {
          seenOwn = true;
        } else if (!node.hasAttribute('data-slot-error')) {
          result.all.push(node);
          var key = keyForEntry(node, result.all);
          var inside;
          if (key !== '' && layout.out.indexOf(key) !== -1) inside = false;
          else if (key !== '' && layout.in.indexOf(key) !== -1) inside = true;
          else inside = seenOwn;
          if (inside) result.inside.push(node);
          else result.outside.push(node);
        }
        node = node.nextElementSibling;
      }
      result.inside = orderEntries(result.inside, result.all, layout.order);
      return result;
    }

    /** A visible label for the drag preview, taken from the entry itself. */
    function entryLabel(entry) {
      var label = '';
      var control = entry.querySelector('button,[role="button"],[role="switch"],input,textarea,select');
      if (control !== null) {
        label = control.getAttribute('aria-label') || control.getAttribute('title') || '';
        if (label === '') label = String(control.textContent || '').replace(/\s+/g, ' ').trim();
      }
      if (label === '') label = String(entry.textContent || '').replace(/\s+/g, ' ').trim();
      if (label === '') label = entry.getAttribute('data-plugin') || '';
      if (label.length > 48) label = label.slice(0, 47) + '…';
      return label;
    }

    /* ---- layout persistence --------------------------------------------- */

    function stringList(value) {
      if (!Array.isArray(value)) return [];
      var out = [];
      for (var i = 0; i < value.length && out.length < 2000; i += 1) {
        if (typeof value[i] === 'string') out.push(value[i]);
      }
      return out;
    }

    function readLayout() {
      try {
        var raw = window.localStorage.getItem(LAYOUT_KEY);
        if (raw === null || raw === '') return { in: [], out: [], order: [] };
        var parsed = JSON.parse(raw);
        return { in: stringList(parsed && parsed.in), out: stringList(parsed && parsed.out), order: stringList(parsed && parsed.order) };
      } catch (error) {
        return { in: [], out: [], order: [] };
      }
    }

    function writeLayout(layout) {
      try {
        window.localStorage.setItem(LAYOUT_KEY, JSON.stringify({ v: 1, in: layout.in, out: layout.out, order: layout.order || [] }));
      } catch (error) {
        /* a blocked storage must not break dragging */
      }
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
    /**
     * @param floor - optional minimum panel box ({width, height}) kept during
     * a live reorder preview so the panel never shrinks away from the pointer.
     */
    function placeEntries(seat, host, panel, entries, floor) {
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
        /* Nothing to lay out: show the panel as an empty drop target. The
         * hint child rendered by the component gives it its natural size. */
        panel.setAttribute('data-dct-empty', '1');
        panel.style.display = '';
        panel.style.removeProperty('width');
        panel.style.removeProperty('height');
        panel.style.setProperty('left', '0px');
        panel.style.setProperty('bottom', 'calc(100% + ' + PANEL_GAP + 'px)');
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
      if (floor !== null && floor !== undefined) {
        if (floor.width > panelWidth) panelWidth = Math.min(available, floor.width);
        if (floor.height > panelHeight) panelHeight = floor.height;
      }

      /* Horizontal seat: the panel opens from the chevron and slides left only
       * when the card edge would be crossed. */
      var spaceRight = cardRight - seatRect.left;
      var shift = panelWidth > spaceRight ? spaceRight - panelWidth : 0;
      var minShift = cardLeft - seatRect.left;
      if (shift < minShift) shift = minShift;
      if (shift > 0) shift = 0;

      panel.removeAttribute('data-dct-empty');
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
      var translateRef = React.useRef(translate);
      translateRef.current = translate;

      var openState = React.useState(readOpen);
      var open = openState[0];
      var setOpen = openState[1];
      var layoutState = React.useState(readLayout);
      var layout = layoutState[0];
      var setLayout = layoutState[1];
      var layoutRef = React.useRef(layout);
      layoutRef.current = layout;
      var countState = React.useState(0);
      var count = countState[0];
      var setCount = countState[1];
      var totalState = React.useState(0);
      var total = totalState[0];
      var setTotal = totalState[1];
      var totalRef = React.useRef(0);
      var liveState = React.useState(false);
      var live = liveState[0];
      var setLive = liveState[1];

      var seatRef = React.useRef(null);
      var panelRef = React.useRef(null);
      var openRef = React.useRef(open);
      var countRef = React.useRef(0);
      var entriesRef = React.useRef([]);
      var insideRef = React.useRef([]);
      var outsideRef = React.useRef([]);
      var allRef = React.useRef([]);
      var dragRef = React.useRef(null);
      var hostRef = React.useRef(null);
      openRef.current = open;

      /** Close and remember it; every close path goes through here. */
      function closeTray() {
        openRef.current = false;
        setOpen(false);
        writeOpen(false);
      }

      /** Open and remember it (used when a drag lands in the tray). */
      function ensureOpen() {
        if (openRef.current) return;
        openRef.current = true;
        setOpen(true);
        writeOpen(true);
      }

      /**
       * Persist one drag decision. The two lists stay disjoint: the latest
       * drag always wins, and reloads replay the same posture.
       * @param key - entry identity from `partitionEntries`.
       * @param collected - true = inside the tray, false = on the toolbar.
       * @param ordered - optional visible tray order to keep when a tool is
       * dropped at a precise spot (omitted = append at the end).
       */
      function setCollected(key, collected, ordered) {
        if (key === '') return;
        var previous = layoutRef.current;
        var nextIn = previous.in.filter(function (item) { return item !== key; });
        var nextOut = previous.out.filter(function (item) { return item !== key; });
        if (collected) nextIn.push(key);
        else nextOut.push(key);
        var previousOrder = previous.order || [];
        var nextOrder = [];
        if (collected && Array.isArray(ordered)) {
          for (var m = 0; m < ordered.length; m += 1) {
            var orderedKey = keyForEntry(ordered[m], allRef.current);
            if (orderedKey !== '' && nextOrder.indexOf(orderedKey) === -1) nextOrder.push(orderedKey);
          }
          if (nextOrder.indexOf(key) === -1) nextOrder.push(key);
        } else if (collected) {
          /* A tool dragged back in lands at the end of the tray as it looked
           * just now, after every entry that was already there. */
          var current = insideRef.current;
          for (var i = 0; i < current.length; i += 1) {
            var currentKey = keyForEntry(current[i], allRef.current);
            if (currentKey !== '' && currentKey !== key && nextOrder.indexOf(currentKey) === -1) nextOrder.push(currentKey);
          }
          nextOrder.push(key);
        } else {
          for (var j = 0; j < previousOrder.length; j += 1) {
            if (previousOrder[j] !== key) nextOrder.push(previousOrder[j]);
          }
        }
        var next = { in: nextIn, out: nextOut, order: nextOrder };
        layoutRef.current = next;
        writeLayout(next);
        setLayout(next);
      }

      /**
       * Persist a new tray order after a reorder drop. The list mirrors what
       * the user sees now, so every keyed tray entry has an explicit position.
       * @param ordered - collected entries in their new display order.
       */
      function setInsideOrder(ordered) {
        var previous = layoutRef.current;
        var keys = [];
        for (var i = 0; i < ordered.length; i += 1) {
          var key = keyForEntry(ordered[i], allRef.current);
          if (key !== '' && keys.indexOf(key) === -1) keys.push(key);
        }
        if (keys.length < 2) return;
        var previousOrder = previous.order || [];
        var unchanged = previousOrder.length === keys.length;
        for (var j = 0; unchanged && j < keys.length; j += 1) {
          if (previousOrder[j] !== keys[j]) unchanged = false;
        }
        if (unchanged) return;
        var next = { in: previous.in, out: previous.out, order: keys };
        layoutRef.current = next;
        writeLayout(next);
        setLayout(next);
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
          var partition = partitionEntries(seat, layoutRef.current);
          var entries = partition.inside;
          allRef.current = partition.all;
          insideRef.current = partition.inside;
          outsideRef.current = partition.outside;
          entriesRef.current = entries;
          hostRef.current = host;

          /* Tools handed back to the toolbar must look exactly as their
           * owner left them. */
          restoreEntries(partition.outside);

          if (openRef.current && host !== null) {
            /* Keep the live drag preview on screen if a slot mutation happens
             * mid-drag; membership still comes from the persisted layout. */
            var display = entries;
            var dragNow = dragRef.current !== null ? dragRef.current.active : null;
            if (dragNow !== null && Array.isArray(dragNow.preview)) {
              display = [];
              for (var p = 0; p < dragNow.preview.length; p += 1) {
                var shown = dragNow.preview[p];
                if ((entries.indexOf(shown) !== -1 || shown === dragNow.entry) && display.indexOf(shown) === -1) display.push(shown);
              }
              for (var q = 0; q < entries.length; q += 1) {
                if (display.indexOf(entries[q]) === -1) display.push(entries[q]);
              }
            }
            placeEntries(seat, host, panelRef.current, display, dragNow !== null ? dragNow.floor : null);
            if (dragNow !== null && typeof dragNow.refreshPlaceholder === 'function') dragNow.refreshPlaceholder();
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
          var nextTotal = partition.all.length;
          if (nextTotal !== totalRef.current) {
            totalRef.current = nextTotal;
            setTotal(nextTotal);
          }
        } catch (error) {
          /* Never leave the row in a half-applied state. */
          try {
            restoreEntries(entriesRef.current);
            var failedHost = hostRef.current;
            if (failedHost !== null) failedHost.style.position = '';
          } catch (ignored) {
            /* the row keeps its own styles */
          }
          closeTray();
        }
      }

      React.useLayoutEffect(function () {
        sync();
      }, [open, count, total, layout]);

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
          /* A press on any tool of this slot may become a drag into the tray;
           * keep the drop surface open until we know it was just a click. */
          if (typeof target.closest === 'function') {
            var cell = target.closest('[data-slot-item]');
            var own = ownCell(seat);
            if (cell !== null && own.parentElement !== null && cell.parentElement === own.parentElement) return;
          }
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
          var drag = dragRef.current;
          if (drag !== null && (drag.pending !== null || drag.active !== null)) return;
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
          closeTray();
          var seat = seatRef.current;
          if (seat !== null) {
            /* The new session may render a different set of entries. */
            entriesRef.current = partitionEntries(seat, layoutRef.current).inside;
          }
        }
        lastSessionId = props.sessionId;
      }, [props.sessionId]);

      /* ---- pointer dragging: toolbar <-> tray --------------------------- */

      React.useEffect(function () {
        var seat = seatRef.current;
        if (seat === null) return undefined;
        var host = boxedAncestor(seat);
        var cellParent = ownCell(seat).parentElement;
        var listen = cellParent !== null ? cellParent : host;
        if (listen === null) return undefined;

        /* `pending` is a press that may still be a click; `active` is a real
         * drag. Neither ever moves a node: a drag only records a preference
         * and the regular sync pass rearranges the same entries. */
        var drag = {
          pending: null,
          active: null,
          suppressClick: false,
          timer: 0,
          hover: '',
          slidingBoxes: [],
          slidingTimer: 0,
        };
        dragRef.current = drag;

        function pointInRect(rect, x, y, pad) {
          return rect.width > 0 && rect.height > 0
            && x >= rect.left - pad && x <= rect.right + pad
            && y >= rect.top - pad && y <= rect.bottom + pad;
        }

        function dropTargetAt(x, y) {
          var toggleHit = false;
          var panelHit = false;
          var seatEl = seatRef.current;
          if (seatEl !== null) {
            var toggle = seatEl.querySelector('[data-dct-toggle]');
            if (toggle !== null) toggleHit = pointInRect(toggle.getBoundingClientRect(), x, y, 6);
          }
          var panel = panelRef.current;
          if (panel !== null) panelHit = pointInRect(panel.getBoundingClientRect(), x, y, 0);
          return { toggle: toggleHit, panel: panelHit };
        }

        function setHover(mode) {
          if (drag.hover === mode) return;
          drag.hover = mode;
          var seatEl = seatRef.current;
          if (seatEl === null) return;
          if (mode === '') seatEl.removeAttribute('data-dct-hover');
          else seatEl.setAttribute('data-dct-hover', mode);
        }

        function sameEntries(a, b) {
          if (a === null || b === null || a.length !== b.length) return false;
          for (var i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
          return true;
        }

        /** Visual box of one entry: the union of its boxed parts. */
        function entryRect(entry) {
          var boxes = boxesOf(entry);
          var left = Infinity;
          var top = Infinity;
          var right = -Infinity;
          var bottom = -Infinity;
          for (var i = 0; i < boxes.length; i += 1) {
            var rect = boxes[i].getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.left < left) left = rect.left;
            if (rect.top < top) top = rect.top;
            if (rect.right > right) right = rect.right;
            if (rect.bottom > bottom) bottom = rect.bottom;
          }
          return left === Infinity ? null : { left: left, top: top, right: right, bottom: bottom };
        }

        /**
         * Target rectangle of a placed tray entry, read from the inline
         * geometry written by placeEntries rather than the animated mid-flight
         * rect. This keeps insertion decisions stable while neighbours slide.
         */
        function placedRect(entry) {
          var boxes = boxesOf(entry);
          var hostRect = host.getBoundingClientRect();
          var left = Infinity;
          var top = Infinity;
          var right = -Infinity;
          var bottom = -Infinity;
          for (var i = 0; i < boxes.length; i += 1) {
            var box = boxes[i];
            var rect = box.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            var boxLeft = rect.left;
            var boxTop = rect.top;
            var l = parseFloat(box.style.left);
            var b = parseFloat(box.style.bottom);
            if (box.style.position === 'absolute' && box.style.visibility === 'visible' && isFinite(l) && isFinite(b)) {
              boxLeft = hostRect.left + l;
              boxTop = hostRect.bottom - b - rect.height;
            }
            if (boxLeft < left) left = boxLeft;
            if (boxTop < top) top = boxTop;
            if (boxLeft + rect.width > right) right = boxLeft + rect.width;
            if (boxTop + rect.height > bottom) bottom = boxTop + rect.height;
          }
          return left === Infinity ? null : { left: left, top: top, right: right, bottom: bottom };
        }

        /**
         * Where the dragged entry would land among the other tray entries.
         * Rows are reconstructed from the live boxes; within the hovered row
         * the pointer is compared with each item's horizontal midpoint.
         * @param others - the other collected entries, in current order.
         * @param x - pointer clientX.
         * @param y - pointer clientY.
         * @returns insertion index in `others`, 0..others.length.
         */
        function insertionIndex(others, x, y) {
          var rows = [];
          var last = null;
          for (var i = 0; i < others.length; i += 1) {
            var box = placedRect(others[i]);
            if (box === null) continue;
            var item = { entry: others[i], rect: box, index: i };
            if (last === null || box.top > last.bottom - 1) {
              last = { top: box.top, bottom: box.bottom, items: [item] };
              rows.push(last);
            } else {
              last.items.push(item);
              if (box.top < last.top) last.top = box.top;
              if (box.bottom > last.bottom) last.bottom = box.bottom;
            }
          }
          if (rows.length === 0) return others.length;
          var chosen = rows[rows.length - 1];
          for (var r = 0; r < rows.length; r += 1) {
            if (y <= (rows[r].top + rows[r].bottom) / 2) {
              chosen = rows[r];
              break;
            }
          }
          var first = chosen.items[0];
          var end = chosen.items[chosen.items.length - 1];
          if (y < chosen.top - 1) return first.index;
          if (y > chosen.bottom + 1) return end.index + 1;
          for (var j = 0; j < chosen.items.length; j += 1) {
            var cell = chosen.items[j];
            if (x < (cell.rect.left + cell.rect.right) / 2) return cell.index;
          }
          return end.index + 1;
        }

        function clearSliding() {
          if (drag.slidingTimer !== 0) {
            window.clearTimeout(drag.slidingTimer);
            drag.slidingTimer = 0;
          }
          for (var i = 0; i < drag.slidingBoxes.length; i += 1) drag.slidingBoxes[i].classList.remove('dct-entry-sliding');
          drag.slidingBoxes = [];
        }

        /** Neighbours glide to their fresh slots; the lifted clone does not. */
        function addSliding(activeEntry) {
          clearSliding();
          var entries = insideRef.current;
          for (var i = 0; i < entries.length; i += 1) {
            if (entries[i] === activeEntry) continue;
            var boxes = boxesOf(entries[i]);
            for (var b = 0; b < boxes.length; b += 1) {
              boxes[b].classList.add('dct-entry-sliding');
              drag.slidingBoxes.push(boxes[b]);
            }
          }
        }

        function releaseSliding(keepPreview) {
          if (drag.slidingBoxes.length === 0) return;
          if (keepPreview) {
            clearSliding();
            return;
          }
          /* Let undone moves glide back before dropping the transition. */
          drag.slidingTimer = window.setTimeout(function () {
            drag.slidingTimer = 0;
            for (var i = 0; i < drag.slidingBoxes.length; i += 1) drag.slidingBoxes[i].classList.remove('dct-entry-sliding');
            drag.slidingBoxes = [];
          }, 220);
        }

        function releaseGeometry(entry) {
          restoreStyles(entry);
          var boxes = boxesOf(entry);
          for (var i = 0; i < boxes.length; i += 1) restoreStyles(boxes[i]);
        }

        /**
         * Build the visual drag proxy: a computed-style snapshot clone of the
         * real control(s). The React-owned source never leaves its slot.
         */
        function buildGhost(entry, boxes, origin) {
          var ghost = document.createElement('div');
          ghost.className = 'dct-ghost';
          ghost.setAttribute('data-dct-ghost', '1');
          ghost.setAttribute('aria-hidden', 'true');
          ghost.setAttribute('data-dct-ghost-label', entryLabel(entry));
          var items = document.createElement('div');
          items.className = 'dct-ghost-items';
          items.setAttribute('data-dct-ghost-items', '1');
          if (origin !== null) {
            items.style.setProperty('width', Math.max(1, Math.round(origin.right - origin.left)) + 'px');
            items.style.setProperty('height', Math.max(1, Math.round(origin.bottom - origin.top)) + 'px');
          }
          for (var i = 0; i < boxes.length; i += 1) {
            var box = boxes[i];
            var rect = box.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            var clone = box.cloneNode(true);
            clone.classList.add('dct-ghost-clone');
            clone.classList.remove('dct-entry-dragging', 'dct-entry-sliding');
            try {
              var cs = window.getComputedStyle(box);
              for (var p = 0; p < cs.length; p += 1) {
                var prop = cs[p];
                var val = cs.getPropertyValue(prop);
                if (val !== '') {
                  try { clone.style.setProperty(prop, val); } catch (ignored) { /* unsupported computed property */ }
                }
              }
            } catch (error) { /* the clone keeps its original classes and inline styles */ }
            clone.style.setProperty('position', 'absolute');
            clone.style.setProperty('left', Math.round(rect.left - origin.left) + 'px');
            clone.style.setProperty('top', Math.round(rect.top - origin.top) + 'px');
            clone.style.setProperty('right', 'auto');
            clone.style.setProperty('bottom', 'auto');
            clone.style.setProperty('margin', '0px');
            clone.style.setProperty('width', Math.round(rect.width) + 'px');
            clone.style.setProperty('height', Math.round(rect.height) + 'px');
            clone.style.setProperty('box-sizing', 'border-box');
            clone.style.setProperty('visibility', 'visible');
            clone.style.setProperty('opacity', '1');
            clone.style.setProperty('transition', 'none');
            clone.style.setProperty('animation', 'none');
            clone.style.setProperty('pointer-events', 'none');
            clone.setAttribute('aria-hidden', 'true');
            clone.setAttribute('tabindex', '-1');
            clone.setAttribute('draggable', 'false');
            clone.removeAttribute('id');
            clone.removeAttribute('autofocus');
            clone.removeAttribute('data-slot-item');
            var withIds = clone.querySelectorAll('[id]');
            for (var j = 0; j < withIds.length; j += 1) withIds[j].removeAttribute('id');
            items.appendChild(clone);
          }
          var hint = document.createElement('span');
          hint.className = 'dct-ghost-hint';
          ghost.appendChild(items);
          ghost.appendChild(hint);
          return { ghost: ghost, hint: hint };
        }

        function buildPlaceholder() {
          var ph = document.createElement('div');
          ph.className = 'dct-placeholder';
          ph.setAttribute('data-dct-placeholder', '1');
          ph.setAttribute('aria-hidden', 'true');
          ph.style.display = 'none';
          return ph;
        }

        function movePlaceholder(active, preferred) {
          var ph = active.placeholder;
          if (ph === null) return;
          var rect;
          if (arguments.length > 1) rect = preferred;
          else rect = placedRect(active.entry) || entryRect(active.entry);
          if (rect === null || rect === undefined) {
            ph.style.display = 'none';
            return;
          }
          ph.style.setProperty('left', Math.round(rect.left) + 'px');
          ph.style.setProperty('top', Math.round(rect.top) + 'px');
          ph.style.setProperty('width', Math.max(1, Math.round(rect.right - rect.left)) + 'px');
          ph.style.setProperty('height', Math.max(1, Math.round(rect.bottom - rect.top)) + 'px');
          ph.style.display = 'block';
        }

        /** Put the dragged entry back at its origin and undo the live preview. */
        function revertPreview(active) {
          var seatEl = seatRef.current;
          var panelEl = panelRef.current;
          if (active.from === 'inside' && active.preview !== null && active.original !== null
            && !sameEntries(active.preview, active.original)) {
            active.preview = active.original.slice();
            if (seatEl !== null && host !== null && panelEl !== null) placeEntries(seatEl, host, panelEl, active.original, active.floor);
          } else if (active.from === 'outside' && active.preview !== null) {
            active.preview = null;
            releaseGeometry(active.entry);
            if (seatEl !== null && host !== null && panelEl !== null) placeEntries(seatEl, host, panelEl, insideRef.current, active.floor);
          }
          if (active.from === 'outside') movePlaceholder(active, active.originRect);
          else movePlaceholder(active);
        }

        /** Insert the dragged entry into `base` at the pointer's position. */
        function previewAt(active, base, x, y) {
          var others = [];
          for (var i = 0; i < base.length; i += 1) {
            if (base[i] !== active.entry) others.push(base[i]);
          }
          var index = insertionIndex(others, x, y);
          var next = others.slice(0, index).concat([active.entry]).concat(others.slice(index));
          return sameEntries(next, active.preview) ? active.preview : next;
        }

        /** A tool brought in from the toolbar joins the end of the tray. */
        function appendPreview(active, base) {
          var others = [];
          for (var i = 0; i < base.length; i += 1) {
            if (base[i] !== active.entry) others.push(base[i]);
          }
          others.push(active.entry);
          return sameEntries(others, active.preview) ? active.preview : others;
        }

        function showPreview(active, next) {
          if (sameEntries(next, active.preview)) return;
          active.preview = next;
          var seatEl = seatRef.current;
          var panelEl = panelRef.current;
          if (seatEl === null || host === null || panelEl === null) return;
          placeEntries(seatEl, host, panelEl, next, active.floor);
          movePlaceholder(active);
        }

        function moveGhost(x, y) {
          var active = drag.active;
          if (active === null) return;
          var ghost = active.ghost;
          var width = ghost.offsetWidth;
          var height = ghost.offsetHeight;
          var left = x - active.grabX;
          var top = y - active.grabY;
          if (left < 8) left = 8;
          if (top < 8) top = 8;
          if (left + width + 8 > window.innerWidth) left = Math.max(8, window.innerWidth - width - 8);
          if (top + height + 8 > window.innerHeight) top = Math.max(8, window.innerHeight - height - 8);
          ghost.style.setProperty('left', Math.round(left) + 'px');
          ghost.style.setProperty('top', Math.round(top) + 'px');
          active.pointerX = x;
          active.pointerY = y;

          var over = dropTargetAt(x, y);
          var onTray = over.toggle || over.panel;
          if (active.from === 'outside') {
            if (over.panel) {
              setHover('in');
              active.hint.textContent = translateRef.current('tray.dropIn');
              ghost.setAttribute('data-dct-drop', 'in');
              showPreview(active, appendPreview(active, insideRef.current));
            } else {
              revertPreview(active);
              setHover(over.toggle ? 'in' : '');
              active.hint.textContent = onTray ? translateRef.current('tray.dropIn') : '';
              ghost.setAttribute('data-dct-drop', onTray ? 'in' : 'none');
            }
          } else if (over.panel && active.preview !== null) {
            setHover('sort');
            active.hint.textContent = translateRef.current('tray.dropSort');
            ghost.setAttribute('data-dct-drop', 'sort');
            showPreview(active, previewAt(active, active.preview, x, y));
          } else {
            /* Outside the panel (including the chevron and the toolbar) the
             * drop either puts the tool back or changes nothing, so the tray
             * shows its original order again. */
            revertPreview(active);
            setHover(over.toggle ? '' : 'out');
            active.hint.textContent = over.toggle ? '' : translateRef.current('tray.dropOut');
            ghost.setAttribute('data-dct-drop', over.toggle ? 'none' : 'out');
          }
        }

        function onPointerDown(event) {
          /* A fresh press starts a fresh interaction: any click left over from
           * the previous drag belongs to the past and must not be swallowed. */
          if (drag.timer !== 0) {
            window.clearTimeout(drag.timer);
            drag.timer = 0;
          }
          drag.suppressClick = false;
          if (drag.pending !== null || drag.active !== null) return;
          if (event.isPrimary === false) return;
          if (event.pointerType === 'mouse' && event.button !== 0) return;
          var target = event.target;
          if (target === null || typeof target.closest !== 'function') return;
          /* Controls that own their own dragging/typing must keep it. */
          if (target.closest('input,textarea,select,option,[contenteditable=""],[contenteditable="true"],[draggable="true"],[role="menu"],[role="listbox"],[role="dialog"],[role="tooltip"],[data-composer-overlay]') !== null) return;
          var seatEl = seatRef.current;
          if (seatEl === null) return;
          var cell = target.closest('[data-slot-item]');
          if (cell === null || seatEl.contains(cell)) return;
          var from = insideRef.current.indexOf(cell) !== -1 ? 'inside'
            : (outsideRef.current.indexOf(cell) !== -1 ? 'outside' : null);
          if (from === null) return;
          var boxes = boxesOf(cell);
          var box = boxes.length > 0 ? boxes[0] : cell;
          drag.pending = {
            pointerId: event.pointerId,
            entry: cell,
            box: box,
            from: from,
            x: event.clientX,
            y: event.clientY,
          };
        }

        function activate(pending, event) {
          var entry = pending.entry;
          var boxes = boxesOf(entry);
          var originRect = entryRect(entry);
          var panelBox = panelRef.current !== null ? panelRef.current.getBoundingClientRect() : null;
          var body = document.body || document.documentElement;
          var visual = buildGhost(entry, boxes, originRect);
          var placeholder = buildPlaceholder();
          body.appendChild(visual.ghost);
          body.appendChild(placeholder);
          var active = {
            pointerId: pending.pointerId,
            entry: entry,
            from: pending.from,
            boxes: boxes,
            ghost: visual.ghost,
            hint: visual.hint,
            placeholder: placeholder,
            originRect: originRect,
            grabX: originRect !== null && originRect !== undefined ? pending.x - originRect.left : -14,
            grabY: originRect !== null && originRect !== undefined ? pending.y - originRect.top : -16,
            pointerX: pending.x,
            pointerY: pending.y,
            original: pending.from === 'inside' ? insideRef.current.slice() : null,
            preview: pending.from === 'inside' ? insideRef.current.slice() : null,
            floor: panelBox !== null && panelBox.width > 0 && panelBox.height > 0
              ? { width: panelBox.width, height: panelBox.height } : null,
          };
          active.refreshPlaceholder = function () { movePlaceholder(active); };
          drag.active = active;
          drag.pending = null;
          drag.suppressClick = true;
          for (var i = 0; i < boxes.length; i += 1) boxes[i].classList.add('dct-entry-dragging');
          addSliding(entry);
          movePlaceholder(active, originRect);
          document.body.classList.add('dct-dragging');
          try {
            pending.box.setPointerCapture(pending.pointerId);
          } catch (error) {
            /* window listeners still follow the pointer */
          }
          moveGhost(event.clientX, event.clientY);
        }

        function endDrag(keepPreview) {
          var active = drag.active;
          if (active === null) return;
          drag.active = null;
          if (!keepPreview) {
            var seatEl = seatRef.current;
            var panelEl = panelRef.current;
            if (active.from === 'inside' && active.preview !== null && active.original !== null
              && !sameEntries(active.preview, active.original)) {
              active.preview = active.original.slice();
              if (seatEl !== null && host !== null && panelEl !== null) placeEntries(seatEl, host, panelEl, active.original, active.floor);
            } else if (active.from === 'outside' && active.preview !== null) {
              active.preview = null;
              releaseGeometry(active.entry);
              if (seatEl !== null && host !== null && panelEl !== null) placeEntries(seatEl, host, panelEl, insideRef.current, active.floor);
            }
          }
          for (var i = 0; i < active.boxes.length; i += 1) active.boxes[i].classList.remove('dct-entry-dragging');
          if (active.ghost.parentNode !== null) active.ghost.parentNode.removeChild(active.ghost);
          if (active.placeholder !== null && active.placeholder.parentNode !== null) active.placeholder.parentNode.removeChild(active.placeholder);
          releaseSliding(keepPreview);
          document.body.classList.remove('dct-dragging');
          setHover('');
          if (drag.timer !== 0) window.clearTimeout(drag.timer);
          /* A drag that ended over its origin can still produce a click.
           * Swallow that one click, then let the controls work again. */
          drag.suppressClick = true;
          drag.timer = window.setTimeout(function () {
            drag.timer = 0;
            drag.suppressClick = false;
          }, 80);
        }

        function onPointerMove(event) {
          var pending = drag.pending;
          if (pending !== null && event.pointerId === pending.pointerId) {
            if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
              drag.pending = null;
              return;
            }
            var dx = event.clientX - pending.x;
            var dy = event.clientY - pending.y;
            if (dx * dx + dy * dy >= DRAG_THRESHOLD * DRAG_THRESHOLD) activate(pending, event);
            return;
          }
          var active = drag.active;
          if (active !== null && event.pointerId === active.pointerId) {
            if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
              endDrag();
              return;
            }
            if (event.cancelable) event.preventDefault();
            moveGhost(event.clientX, event.clientY);
          }
        }

        function onPointerUp(event) {
          var pending = drag.pending;
          if (pending !== null && event.pointerId === pending.pointerId) {
            drag.pending = null;
            if (drag.active === null) return;
          }
          var active = drag.active;
          if (active === null || event.pointerId !== active.pointerId) return;
          moveGhost(event.clientX, event.clientY);
          var entry = active.entry;
          var from = active.from;
          var key = keyForEntry(entry, allRef.current);
          var over = dropTargetAt(event.clientX, event.clientY);
          var onTray = over.toggle || over.panel;
          var reorder = from === 'inside' && over.panel && key !== '' && active.preview !== null
            && !sameEntries(active.preview, active.original);
          var insert = from === 'outside' && over.panel && key !== '' && active.preview !== null
            && active.preview.indexOf(entry) !== -1;
          var preview = active.preview;
          endDrag(reorder || insert);
          if (key === '') return;
          if (from === 'outside' && onTray) {
            setCollected(key, true, insert ? preview : undefined);
            ensureOpen();
          } else if (from === 'inside' && !onTray) {
            setCollected(key, false);
          } else if (reorder) {
            setInsideOrder(preview);
          }
        }

        function onPointerCancel(event) {
          var pending = drag.pending;
          if (pending !== null && event.pointerId === pending.pointerId) drag.pending = null;
          var active = drag.active;
          if (active !== null && event.pointerId === active.pointerId) endDrag();
        }

        function onClickCapture(event) {
          if (!drag.suppressClick) return;
          drag.suppressClick = false;
          event.stopPropagation();
          event.preventDefault();
        }

        /* While a drag is live the browser must not start a native link/image
         * drag, and Escape cancels the drag before it can close the tray. */
        function onDragStartCapture(event) {
          if (drag.active === null) return;
          event.preventDefault();
          event.stopPropagation();
        }

        function onKeyDown(event) {
          if (event.key !== 'Escape' && event.key !== 'Esc') return;
          if (drag.pending === null && drag.active === null) return;
          if (drag.pending !== null) drag.pending = null;
          if (drag.active !== null) endDrag();
          event.preventDefault();
          event.stopPropagation();
        }

        function onWindowBlur() {
          drag.pending = null;
          if (drag.active !== null) endDrag();
        }

        listen.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('pointermove', onPointerMove, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('pointercancel', onPointerCancel, true);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('dragstart', onDragStartCapture, true);
        window.addEventListener('click', onClickCapture, true);
        window.addEventListener('blur', onWindowBlur);
        return function () {
          dragRef.current = null;
          listen.removeEventListener('pointerdown', onPointerDown, true);
          window.removeEventListener('pointermove', onPointerMove, true);
          window.removeEventListener('pointerup', onPointerUp, true);
          window.removeEventListener('pointercancel', onPointerCancel, true);
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('dragstart', onDragStartCapture, true);
          window.removeEventListener('click', onClickCapture, true);
          window.removeEventListener('blur', onWindowBlur);
          if (drag.pending !== null) drag.pending = null;
          if (drag.active !== null) endDrag();
          clearSliding();
          if (drag.timer !== 0) window.clearTimeout(drag.timer);
          drag.suppressClick = false;
          var seatEl = seatRef.current;
          if (seatEl !== null) seatEl.removeAttribute('data-dct-hover');
          if (typeof document !== 'undefined' && document.body !== null) document.body.classList.remove('dct-dragging');
        };
      }, []);

      function toggle() {
        if (openRef.current) {
          closeTray();
          return;
        }
        openRef.current = true;
        setOpen(true);
        writeOpen(true);
      }

      /* The chevron stays reachable as long as the slot has any other tool,
       * even with nothing collected yet: it is a drop target and shows the
       * hint when opened. It disappears only when the slot is truly alone. */
      var empty = total === 0;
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
        }, count === 0
          ? h('span', { className: 'dct-hint' }, translate('tray.empty'))
          : null)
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
