(function () {
  'use strict';

  function getCsrf() {
    var m = document.querySelector('meta[name="csrf-token"]');
    return m ? m.content : '';
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderWidgetBody(container, type, data) {
    container.innerHTML = '';
    if (!data || typeof data !== 'object') {
      container.appendChild(el('div', 'bh-dash-metric-label', 'No data available.'));
      return;
    }
    if (type === 'metric') {
      container.appendChild(el('div', 'bh-dash-metric-val', data.value));
      if (data.label) container.appendChild(el('div', 'bh-dash-metric-label', data.label));
      if (data.sublabel) container.appendChild(el('div', 'bh-dash-metric-label', data.sublabel));
      if (data.trend) {
        var tr = el('div', 'bh-dash-metric-trend ' + (data.trendDirection || ''), data.trend);
        container.appendChild(tr);
      }
      return;
    }
    if (type === 'multi_metric') {
      var grid = el('div', 'bh-dash-multi-grid');
      (Array.isArray(data.items) ? data.items : []).forEach(function (it) {
        var tile = el('div', 'bh-dash-multi-tile');
        tile.appendChild(el('div', 'bh-dash-metric-val', it.value)).style.fontSize = '20px';
        tile.appendChild(el('div', 'bh-dash-metric-label', it.label));
        grid.appendChild(tile);
      });
      container.appendChild(grid);
      return;
    }
    if (type === 'bar_chart' || type === 'line_chart' || type === 'donut_chart') {
      var labels = Array.isArray(data.labels) ? data.labels : [];
      var values = Array.isArray(data.values) ? data.values : [];
      var max = values.reduce(function (m, v) { return Math.max(m, Number(v) || 0); }, 0) || 1;
      if (!labels.length) {
        container.appendChild(el('div', 'bh-dash-metric-label', 'No chart points available.'));
        return;
      }
      var wrap = el('div', 'bh-dash-list');
      labels.forEach(function (lbl, idx) {
        var val = Number(values[idx] || 0);
        var pct = Math.max(0, Math.min(100, Math.round((val / max) * 100)));
        var row = el('div', 'bh-dash-bar-row');
        row.appendChild(el('span', '', lbl));
        var track = el('div', 'bh-dash-bar-track');
        var fill = el('div', 'bh-dash-bar-fill');
        fill.style.width = pct + '%';
        track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el('span', 'mono', String(val) + (data.unit ? ' ' + data.unit : '')));
        wrap.appendChild(row);
      });
      container.appendChild(wrap);
      return;
    }
    if (type === 'table') {
      var wrapT = el('div', 'bh-table-wrap');
      var tbl = el('table', 'bh-table');
      var cols = Array.isArray(data.columns) ? data.columns : [];
      var rows = Array.isArray(data.rows) ? data.rows : [];
      if (cols.length) {
        var thead = el('thead');
        var hr = el('tr');
        cols.forEach(function (c) { hr.appendChild(el('th', '', c)); });
        thead.appendChild(hr);
        tbl.appendChild(thead);
      }
      var tbody = el('tbody');
      if (!rows.length) {
        var er = el('tr');
        var ed = el('td', 'bh-dash-metric-label', data.emptyText || 'No records found.');
        ed.colSpan = Math.max(1, cols.length);
        er.appendChild(ed);
        tbody.appendChild(er);
      } else {
        rows.forEach(function (r) {
          var trw = el('tr');
          (Array.isArray(r) ? r : []).forEach(function (cell) { trw.appendChild(el('td', '', cell)); });
          tbody.appendChild(trw);
        });
      }
      tbl.appendChild(tbody);
      wrapT.appendChild(tbl);
      container.appendChild(wrapT);
      return;
    }
    if (type === 'activity') {
      var list = el('div', 'bh-dash-list');
      var items = Array.isArray(data.items) ? data.items : [];
      if (!items.length) {
        container.appendChild(el('div', 'bh-dash-metric-label', 'No recent activity.'));
        return;
      }
      items.forEach(function (it) {
        var row = el('div', 'bh-dash-list-item');
        var left = el('div');
        left.appendChild(el('strong', '', it.title));
        if (it.subtitle) {
          var sub = el('div', 'bh-dash-metric-label', it.subtitle);
          left.appendChild(sub);
        }
        row.appendChild(left);
        if (it.time) row.appendChild(el('span', 'bh-dash-metric-label mono', String(it.time).slice(0, 16).replace('T', ' ')));
        list.appendChild(row);
      });
      container.appendChild(list);
      return;
    }
    if (type === 'alerts') {
      var alist = el('div', 'bh-dash-list');
      var aitems = Array.isArray(data.items) ? data.items : [];
      if (!aitems.length) {
        container.appendChild(el('div', 'bh-dash-metric-label', 'No active alerts.'));
        return;
      }
      aitems.forEach(function (it) {
        var cls = it.severity === 'error' ? 'bh-pill-err' : (it.severity === 'warn' ? 'bh-pill-warn' : 'bh-pill-ok');
        var row = el('div', 'bh-dash-list-item');
        row.appendChild(el('span', 'bh-pill ' + cls, it.severity || 'info'));
        row.appendChild(el('span', '', it.message));
        alist.appendChild(row);
      });
      container.appendChild(alist);
      return;
    }
    if (type === 'progress') {
      var pctP = Math.max(0, Math.min(100, Number(data.percent || 0)));
      var top = el('div', 'bh-dash-card-head');
      top.appendChild(el('span', 'bh-dash-metric-label', data.label || 'Progress'));
      top.appendChild(el('strong', 'mono', pctP + '%'));
      container.appendChild(top);
      var trackP = el('div', 'bh-dash-progress-track');
      var fillP = el('div', 'bh-dash-progress-fill');
      fillP.style.width = pctP + '%';
      trackP.appendChild(fillP);
      container.appendChild(trackP);
      if (data.detail) container.appendChild(el('div', 'bh-dash-metric-label', data.detail));
      return;
    }
    if (type === 'quick_actions') {
      var qgrid = el('div', 'bh-dash-actions-grid');
      (Array.isArray(data.actions) ? data.actions : []).forEach(function (act) {
        var a = el('a', 'bh-dash-action-link', act.label);
        a.setAttribute('href', act.href || '/admin');
        qgrid.appendChild(a);
      });
      container.appendChild(qgrid);
    }
  }

  function applyResult(res, typeMap) {
    var bodyEl = document.querySelector('[data-widget-body="' + res.widgetId + '"]');
    var footEl = document.querySelector('[data-widget-updated="' + res.widgetId + '"]');
    if (!bodyEl) return;
    if (!res.ok) {
      bodyEl.innerHTML = '';
      bodyEl.appendChild(el('div', 'bh-dash-err', res.error || 'Unable to load widget data.'));
      if (footEl) footEl.textContent = 'Error';
      return;
    }
    renderWidgetBody(bodyEl, typeMap[res.widgetId] || 'metric', res.data);
    if (footEl) {
      var t = res.updatedAt ? String(res.updatedAt).slice(11, 19) : '';
      footEl.textContent = (res.stale ? 'Stale · ' : (res.cached ? 'Cached · ' : '')) + (t ? 'Updated ' + t : 'Ready');
    }
  }

  async function loadBatch(widgetIds, typeMap, dateRange, bypassCache) {
    if (!widgetIds.length) return;
    try {
      var resp = await fetch('/api/v1/admin/dashboard/widgets/batch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'X-CSRF-Token': getCsrf(),
        },
        body: JSON.stringify({ widgetIds: widgetIds, dateRange: dateRange, bypassCache: Boolean(bypassCache) }),
      });
      if (!resp.ok) return;
      var json = await resp.json();
      if (json && Array.isArray(json.results)) {
        json.results.forEach(function (r) { applyResult(r, typeMap); });
      }
    } catch (_err) {
      widgetIds.forEach(function (id) {
        applyResult({ widgetId: id, ok: false, error: 'Network error loading widget.' }, typeMap);
      });
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var root = document.getElementById('bh-admin-dashboard');
    if (!root) return;
    var widgets = [];
    try {
      widgets = JSON.parse(root.getAttribute('data-widgets') || '[]');
    } catch (_e) {
      widgets = [];
    }
    var typeMap = {};
    var allIds = [];
    widgets.forEach(function (w) {
      typeMap[w.widgetId] = w.type;
      allIds.push(w.widgetId);
    });
    var rangeSelect = document.getElementById('bh-dash-range');
    var getRange = function () { return rangeSelect ? rangeSelect.value : '30d'; };

    if (allIds.length) {
      loadBatch(allIds, typeMap, getRange(), false);
    }

    var refreshAllBtn = document.getElementById('bh-dash-refresh-all');
    if (refreshAllBtn) {
      refreshAllBtn.addEventListener('click', function () {
        loadBatch(allIds, typeMap, getRange(), true);
      });
    }

    if (rangeSelect) {
      rangeSelect.addEventListener('change', function () {
        loadBatch(allIds, typeMap, getRange(), false);
      });
    }

    root.querySelectorAll('[data-widget-refresh]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var wid = btn.getAttribute('data-widget-refresh');
        if (wid) loadBatch([wid], typeMap, getRange(), true);
      });
    });

    // Pause background refresh when browser tab is hidden
    var refreshTimer = setInterval(function () {
      if (document.hidden || !allIds.length) return;
      loadBatch(allIds, typeMap, getRange(), false);
    }, 300000);
    window.addEventListener('beforeunload', function () { clearInterval(refreshTimer); });
  });
})();
