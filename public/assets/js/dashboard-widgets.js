(function () {
  'use strict';

  var PALETTE = ['#FF6B00', '#0F172A', '#2563EB', '#16A34A', '#9333EA', '#0891B2', '#D97706', '#DC2626'];
  var chartInstances = new Map();
  var latestDataMap = new Map();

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

  function isDark() {
    return document.documentElement.classList.contains('dark');
  }

  function disposeChart(widgetId) {
    var prev = chartInstances.get(widgetId);
    if (prev && typeof prev.dispose === 'function') {
      try { prev.dispose(); } catch (_e) {}
    }
    chartInstances.delete(widgetId);
  }

  function buildEChartsOption(type, data) {
    var dark = isDark();
    var textCol = dark ? '#cbd5e1' : '#334155';
    var splitCol = dark ? '#21262d' : '#f1f5f9';
    var labels = Array.isArray(data.labels) ? data.labels : [];
    var values = Array.isArray(data.values) ? data.values : [];

    var base = {
      color: PALETTE,
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', confine: true },
      grid: { left: 42, right: 18, top: 28, bottom: data.zoom ? 48 : 28, containLabel: true },
    };

    if (type === 'pie_chart' || type === 'donut_chart' || type === 'rose_chart') {
      return {
        color: PALETTE,
        tooltip: { trigger: 'item', confine: true, formatter: '{b}: {c} ({d}%)' },
        legend: { bottom: 0, textStyle: { color: textCol, fontSize: 11 } },
        series: [{
          type: 'pie',
          radius: type === 'donut_chart' ? ['44%', '72%'] : (type === 'rose_chart' ? ['20%', '72%'] : '68%'),
          center: ['50%', '44%'],
          roseType: type === 'rose_chart' ? 'radius' : undefined,
          itemStyle: { borderRadius: 4, borderColor: dark ? '#161b22' : '#ffffff', borderWidth: 2 },
          label: { show: false },
          data: labels.map(function (l, i) { return { name: l, value: Number(values[i] || 0) }; }),
        }],
      };
    }

    if (type === 'funnel_chart') {
      return {
        color: PALETTE,
        tooltip: { trigger: 'item', confine: true },
        series: [{
          type: 'funnel',
          left: '10%', right: '10%', top: 16, bottom: 16,
          label: { show: false },
          data: labels.map(function (l, i) { return { name: l, value: Number(values[i] || 0) }; }),
        }],
      };
    }

    if (type === 'gauge_chart') {
      return {
        color: PALETTE,
        series: [{
          type: 'gauge',
          min: Number(data.min || 0),
          max: Number(data.max || 100),
          progress: { show: true, width: 12, itemStyle: { color: '#FF6B00' } },
          axisLine: { lineStyle: { width: 12, color: [[1, dark ? '#30363d' : '#e2e8f0']] } },
          axisTick: { show: false },
          splitLine: { length: 8, lineStyle: { color: textCol } },
          axisLabel: { color: textCol, fontSize: 10 },
          detail: { valueAnimation: true, formatter: '{value}' + (data.unit || '%'), color: textCol, fontSize: 20, offsetCenter: [0, '68%'] },
          data: [{ value: Number(data.value || 0), name: data.label || '' }],
        }],
      };
    }

    if (type === 'radar_chart') {
      return {
        color: PALETTE,
        tooltip: { confine: true },
        radar: {
          indicator: Array.isArray(data.indicators) ? data.indicators : [],
          axisName: { color: textCol, fontSize: 11 },
        },
        series: [{
          type: 'radar',
          data: (Array.isArray(data.series) ? data.series : []).map(function (s) {
            return { name: s.name, value: s.values };
          }),
        }],
      };
    }

    if (type === 'scatter_chart') {
      return {
        color: PALETTE,
        tooltip: { trigger: 'item', confine: true },
        grid: { left: 42, right: 18, top: 24, bottom: 28, containLabel: true },
        xAxis: { type: 'value', name: data.xLabel || '', axisLabel: { color: textCol }, splitLine: { lineStyle: { color: splitCol } } },
        yAxis: { type: 'value', name: data.yLabel || '', axisLabel: { color: textCol }, splitLine: { lineStyle: { color: splitCol } } },
        series: [{
          type: 'scatter',
          symbolSize: function (val) { return val && val[2] ? Math.max(8, Math.min(34, Number(val[2]))) : 12; },
          data: Array.isArray(data.points) ? data.points : [],
        }],
      };
    }

    if (type === 'heatmap_chart') {
      return {
        tooltip: { position: 'top', confine: true },
        grid: { left: 56, right: 20, top: 16, bottom: 42 },
        xAxis: { type: 'category', data: data.xLabels || [], axisLabel: { color: textCol, fontSize: 10 } },
        yAxis: { type: 'category', data: data.yLabels || [], axisLabel: { color: textCol, fontSize: 10 } },
        visualMap: { min: Number(data.min || 0), max: Number(data.max || 100), calculable: true, orient: 'horizontal', left: 'center', bottom: 0, inRange: { color: ['#fff7ed', '#fdba74', '#FF6B00', '#9a3412'] } },
        series: [{ type: 'heatmap', data: data.cells || [], label: { show: false } }],
      };
    }

    if (type === 'treemap_chart' || type === 'sunburst_chart') {
      return {
        color: PALETTE,
        tooltip: { confine: true },
        series: [{
          type: type === 'sunburst_chart' ? 'sunburst' : 'treemap',
          radius: type === 'sunburst_chart' ? [0, '88%'] : undefined,
          data: Array.isArray(data.nodes) ? data.nodes : [],
          label: { color: '#fff', fontSize: 11 },
        }],
      };
    }

    if (type === 'boxplot_chart') {
      return Object.assign({}, base, {
        tooltip: { trigger: 'item', confine: true },
        xAxis: { type: 'category', data: labels, axisLabel: { color: textCol, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: textCol }, splitLine: { lineStyle: { color: splitCol } } },
        series: [{ type: 'boxplot', data: Array.isArray(data.boxes) ? data.boxes : [] }],
      });
    }

    if (type === 'sankey_chart') {
      return {
        color: PALETTE,
        tooltip: { trigger: 'item', confine: true },
        series: [{ type: 'sankey', data: data.nodes || [], links: data.links || [], label: { color: textCol, fontSize: 11 } }],
      };
    }

    if (type === 'graph_chart') {
      return {
        color: PALETTE,
        tooltip: { confine: true },
        series: [{
          type: 'graph',
          layout: 'force',
          roam: true,
          label: { show: true, color: textCol, fontSize: 10 },
          data: data.nodes || [],
          links: data.links || [],
          force: { repulsion: 120 },
        }],
      };
    }

    if (type === 'map_chart') {
      return {
        color: PALETTE,
        tooltip: { trigger: 'item', confine: true, formatter: '{b}: {c}' + (data.unit ? ' ' + data.unit : '') },
        visualMap: { min: 0, max: Math.max(10, (data.regions || []).reduce(function (m, r) { return Math.max(m, Number(r.value) || 0); }, 0)), left: 'left', bottom: 4, inRange: { color: ['#fff7ed', '#fdba74', '#FF6B00', '#9a3412'] }, calculable: false },
        series: [{
          type: 'map',
          map: 'bh_regions',
          roam: true,
          emphasis: { label: { show: true } },
          data: Array.isArray(data.regions) ? data.regions : [],
        }],
      };
    }

    if (type === 'candlestick_chart') {
      return Object.assign({}, base, {
        xAxis: { type: 'category', data: labels, axisLabel: { color: textCol, fontSize: 10 } },
        yAxis: { type: 'value', scale: true, axisLabel: { color: textCol }, splitLine: { lineStyle: { color: splitCol } } },
        series: [{ type: 'candlestick', data: data.ohlc || [], itemStyle: { color: '#16A34A', color0: '#DC2626', borderColor: '#16A34A', borderColor0: '#DC2626' } }],
      });
    }

    if (type === 'waterfall_chart') {
      var helper = [];
      var running = 0;
      for (var i = 0; i < values.length; i++) {
        helper.push(i === values.length - 1 ? 0 : Math.max(0, running));
        running += Number(values[i] || 0);
      }
      return Object.assign({}, base, {
        xAxis: { type: 'category', data: labels, axisLabel: { color: textCol, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: textCol }, splitLine: { lineStyle: { color: splitCol } } },
        series: [
          { name: 'Base', type: 'bar', stack: 'total', itemStyle: { color: 'transparent' }, data: helper },
          { name: 'Value', type: 'bar', stack: 'total', data: values, itemStyle: { borderRadius: [3, 3, 0, 0] } },
        ],
      });
    }

    // line, area, bar, combo, histogram, pictorial
    var isHoriz = Boolean(data.horizontal);
    var catAxis = { type: 'category', data: labels, axisLabel: { color: textCol, fontSize: 11 } };
    var valAxis = { type: 'value', axisLabel: { color: textCol, fontSize: 11 }, splitLine: { lineStyle: { color: splitCol } } };
    var seriesArr;
    if (Array.isArray(data.series) && data.series.length) {
      seriesArr = data.series.map(function (s) {
        var st = s.type || (type === 'line_chart' || type === 'area_chart' ? 'line' : 'bar');
        return {
          name: s.name,
          type: st,
          yAxisIndex: s.yAxisIndex || 0,
          stack: s.stack || (data.stacked ? 's' : undefined),
          smooth: Boolean(s.smooth || data.smooth),
          step: s.step || (data.stepped ? 'middle' : undefined),
          areaStyle: type === 'area_chart' ? { opacity: 0.22 } : undefined,
          data: s.data || [],
        };
      });
    } else {
      seriesArr = [{
        type: type === 'line_chart' || type === 'area_chart' ? 'line' : (type === 'pictorial_chart' ? 'pictorialBar' : 'bar'),
        symbol: type === 'pictorial_chart' ? 'roundRect' : undefined,
        smooth: Boolean(data.smooth),
        step: data.stepped ? 'middle' : undefined,
        areaStyle: type === 'area_chart' ? { opacity: 0.22 } : undefined,
        barMaxWidth: 36,
        itemStyle: { borderRadius: isHoriz ? [0, 4, 4, 0] : [4, 4, 0, 0] },
        data: values,
      }];
    }

    var opt = Object.assign({}, base, {
      xAxis: isHoriz ? valAxis : catAxis,
      yAxis: type === 'combo_chart' ? [valAxis, valAxis] : (isHoriz ? catAxis : valAxis),
      series: seriesArr,
    });
    if (data.zoom) {
      opt.dataZoom = [{ type: 'inside' }, { type: 'slider', height: 14, bottom: 6 }];
    }
    if (seriesArr.length > 1) {
      opt.legend = { top: 0, textStyle: { color: textCol, fontSize: 11 } };
    }
    return opt;
  }

  var ECHARTS_TYPES = new Set([
    'line_chart', 'area_chart', 'bar_chart', 'pie_chart', 'donut_chart', 'combo_chart',
    'funnel_chart', 'gauge_chart', 'radar_chart', 'scatter_chart', 'heatmap_chart',
    'treemap_chart', 'sunburst_chart', 'waterfall_chart', 'histogram_chart',
    'boxplot_chart', 'sankey_chart', 'candlestick_chart', 'map_chart', 'graph_chart', 'rose_chart',
    'pictorial_chart',
  ]);

  function renderSparkline(host, points) {
    if (!window.echarts || !Array.isArray(points) || points.length < 2) return;
    var sp = el('div', 'bh-dash-sparkline');
    host.appendChild(sp);
    var ch = window.echarts.init(sp);
    ch.setOption({
      grid: { left: 0, right: 0, top: 4, bottom: 2 },
      xAxis: { type: 'category', show: false, data: points.map(function (_v, i) { return i; }) },
      yAxis: { type: 'value', show: false },
      series: [{ type: 'line', data: points, smooth: true, symbol: 'none', lineStyle: { color: '#FF6B00', width: 2 }, areaStyle: { color: 'rgba(255,107,0,0.12)' } }],
    });
  }

  function renderWidgetBody(widgetId, container, type, data) {
    disposeChart(widgetId);
    container.innerHTML = '';
    if (!data || typeof data !== 'object') {
      container.appendChild(el('div', 'bh-dash-metric-label', 'No data available.'));
      return;
    }
    latestDataMap.set(widgetId, { type: type, data: data });

    if (type === 'metric') {
      container.appendChild(el('div', 'bh-dash-metric-val', data.value));
      if (data.label) container.appendChild(el('div', 'bh-dash-metric-label', data.label));
      if (data.sublabel) container.appendChild(el('div', 'bh-dash-metric-label', data.sublabel));
      if (data.trend) container.appendChild(el('div', 'bh-dash-metric-trend ' + (data.trendDirection || ''), data.trend));
      if (Array.isArray(data.sparkline)) renderSparkline(container, data.sparkline);
      return;
    }

    if (type === 'multi_metric') {
      var grid = el('div', 'bh-dash-multi-grid');
      (Array.isArray(data.items) ? data.items : []).forEach(function (it) {
        var tile = el('div', 'bh-dash-multi-tile');
        var v = el('div', 'bh-dash-metric-val', it.value);
        v.style.fontSize = '20px';
        tile.appendChild(v);
        tile.appendChild(el('div', 'bh-dash-metric-label', it.label));
        if (it.trend) tile.appendChild(el('div', 'bh-dash-metric-trend', it.trend));
        grid.appendChild(tile);
      });
      container.appendChild(grid);
      return;
    }

    if (ECHARTS_TYPES.has(type) && window.echarts) {
      var box = el('div', 'bh-dash-chart-box');
      container.appendChild(box);
      var chart = window.echarts.init(box, null, { renderer: 'canvas' });
      chart.setOption(buildEChartsOption(type, data));
      chartInstances.set(widgetId, chart);
      return;
    }

    if (type === 'map_chart') {
      var regions = Array.isArray(data.regions) ? data.regions : [];
      var rwrap = el('div', 'bh-dash-list');
      regions.forEach(function (r) {
        var row = el('div', 'bh-dash-list-item');
        row.appendChild(el('span', '', r.name));
        row.appendChild(el('strong', 'mono', String(r.value) + (data.unit ? ' ' + data.unit : '')));
        rwrap.appendChild(row);
      });
      container.appendChild(regions.length ? rwrap : el('div', 'bh-dash-metric-label', 'No regional data.'));
      return;
    }

    if (type === 'table' || type === 'data_grid' || type === 'pivot_table' || type === 'comparison_matrix') {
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

    if (type === 'ranked_list') {
      var rl = el('div', 'bh-dash-list');
      (Array.isArray(data.items) ? data.items : []).forEach(function (it, idx) {
        var row = el('div', 'bh-dash-list-item');
        row.appendChild(el('span', '', (idx + 1) + '. ' + it.label));
        row.appendChild(el('strong', 'mono', String(it.value)));
        rl.appendChild(row);
      });
      container.appendChild(rl);
      return;
    }

    if (type === 'kanban_board') {
      var kb = el('div', 'bh-dash-kanban');
      (Array.isArray(data.columns) ? data.columns : []).forEach(function (col) {
        var cEl = el('div', 'bh-dash-kanban-col');
        cEl.appendChild(el('strong', 'bh-dash-kanban-title', col.title));
        (Array.isArray(col.items) ? col.items : []).forEach(function (it) {
          var card = el('div', 'bh-dash-kanban-item', it.title);
          cEl.appendChild(card);
        });
        kb.appendChild(cEl);
      });
      container.appendChild(kb);
      return;
    }

    if (type === 'calendar_view' || type === 'timeline_view') {
      var tl = el('div', 'bh-dash-list');
      (Array.isArray(data.items) ? data.items : []).forEach(function (it) {
        var row = el('div', 'bh-dash-list-item');
        var left = el('div');
        left.appendChild(el('strong', '', it.title));
        if (it.detail) left.appendChild(el('div', 'bh-dash-metric-label', it.detail));
        row.appendChild(left);
        row.appendChild(el('span', 'bh-dash-metric-label mono', it.date || ''));
        tl.appendChild(row);
      });
      container.appendChild(tl);
      return;
    }

    if (type === 'progress' || type === 'goal_tracking') {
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

    if (type === 'alerts') {
      var alist = el('div', 'bh-dash-list');
      (Array.isArray(data.items) ? data.items : []).forEach(function (it) {
        var cls = it.severity === 'error' ? 'bh-pill-err' : (it.severity === 'warn' ? 'bh-pill-warn' : 'bh-pill-ok');
        var row = el('div', 'bh-dash-list-item');
        row.appendChild(el('span', 'bh-pill ' + cls, it.severity || 'info'));
        row.appendChild(el('span', '', it.message));
        alist.appendChild(row);
      });
      container.appendChild(alist);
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

  function exportCsvForWidget(widgetId) {
    var entry = latestDataMap.get(widgetId);
    if (!entry || !entry.data) return;
    var lines = [];
    var d = entry.data;
    if (Array.isArray(d.columns) && Array.isArray(d.rows)) {
      lines.push(d.columns.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(','));
      d.rows.forEach(function (r) {
        lines.push(r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(','));
      });
    } else if (Array.isArray(d.labels) && Array.isArray(d.values)) {
      lines.push('"Label","Value"');
      d.labels.forEach(function (l, i) {
        lines.push('"' + String(l).replace(/"/g, '""') + '","' + String(d.values[i] ?? '') + '"');
      });
    } else {
      lines.push('"Key","Value"');
      Object.keys(d).forEach(function (k) {
        if (typeof d[k] === 'string' || typeof d[k] === 'number') {
          lines.push('"' + k + '","' + String(d[k]).replace(/"/g, '""') + '"');
        }
      });
    }
    var blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = widgetId.replace(/[^a-z0-9_-]/gi, '_') + '.csv';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function exportPngForWidget(widgetId) {
    var chart = chartInstances.get(widgetId);
    if (!chart) return;
    var url = chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: isDark() ? '#161b22' : '#ffffff' });
    var a = document.createElement('a');
    a.href = url;
    a.download = widgetId.replace(/[^a-z0-9_-]/gi, '_') + '.png';
    a.click();
  }

  function applyResult(res, typeMap) {
    var bodyEl = document.querySelector('[data-widget-body="' + res.widgetId + '"]');
    var footEl = document.querySelector('[data-widget-updated="' + res.widgetId + '"]');
    if (!bodyEl) return;
    if (!res.ok) {
      disposeChart(res.widgetId);
      bodyEl.innerHTML = '';
      bodyEl.appendChild(el('div', 'bh-dash-err', res.error || 'Unable to load widget data.'));
      if (footEl) footEl.textContent = 'Error';
      return;
    }
    renderWidgetBody(res.widgetId, bodyEl, typeMap[res.widgetId] || 'metric', res.data);
    if (footEl) {
      var t = res.updatedAt ? String(res.updatedAt).slice(11, 19) : '';
      footEl.textContent = (res.stale ? 'Stale · ' : (res.cached ? 'Cached · ' : '')) + (t ? 'Updated ' + t : 'Ready');
    }
  }

  async function loadBatch(widgetIds, typeMap, dateRange, compareMode, bypassCache) {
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
        body: JSON.stringify({ widgetIds: widgetIds, dateRange: dateRange, compareMode: compareMode, bypassCache: Boolean(bypassCache) }),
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

  async function saveLayoutOrder(grid) {
    var cards = Array.from(grid.querySelectorAll('.bh-dash-card[data-widget-id]'));
    var items = cards.map(function (c, idx) {
      return { widgetId: c.getAttribute('data-widget-id'), order: (idx + 1) * 10 };
    });
    await fetch('/api/v1/admin/dashboard/layout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-Token': getCsrf(),
      },
      body: JSON.stringify({ items: items }),
    }).catch(function () {});
  }

  document.addEventListener('DOMContentLoaded', function () {
    var root = document.getElementById('bh-admin-dashboard');
    if (!root) return;
    var widgets = [];
    try { widgets = JSON.parse(root.getAttribute('data-widgets') || '[]'); } catch (_e) { widgets = []; }
    var typeMap = {};
    var allIds = [];
    widgets.forEach(function (w) { typeMap[w.widgetId] = w.type; allIds.push(w.widgetId); });

    var rangeSelect = document.getElementById('bh-dash-range');
    var compareSelect = document.getElementById('bh-dash-compare');
    var getRange = function () { return rangeSelect ? rangeSelect.value : '30d'; };
    var getCompare = function () { return compareSelect ? compareSelect.value : 'none'; };

    if (allIds.length) loadBatch(allIds, typeMap, getRange(), getCompare(), false);

    var refreshAllBtn = document.getElementById('bh-dash-refresh-all');
    if (refreshAllBtn) refreshAllBtn.addEventListener('click', function () { loadBatch(allIds, typeMap, getRange(), getCompare(), true); });
    if (rangeSelect) rangeSelect.addEventListener('change', function () { loadBatch(allIds, typeMap, getRange(), getCompare(), false); });
    if (compareSelect) compareSelect.addEventListener('change', function () { loadBatch(allIds, typeMap, getRange(), getCompare(), false); });

    var printBtn = document.getElementById('bh-dash-print');
    if (printBtn) printBtn.addEventListener('click', function () { window.print(); });

    root.querySelectorAll('[data-widget-refresh]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var wid = btn.getAttribute('data-widget-refresh');
        if (wid) loadBatch([wid], typeMap, getRange(), getCompare(), true);
      });
    });

    root.querySelectorAll('[data-widget-export-csv]').forEach(function (btn) {
      btn.addEventListener('click', function () { exportCsvForWidget(btn.getAttribute('data-widget-export-csv')); });
    });

    root.querySelectorAll('[data-widget-export-png]').forEach(function (btn) {
      btn.addEventListener('click', function () { exportPngForWidget(btn.getAttribute('data-widget-export-png')); });
    });

    root.querySelectorAll('[data-widget-fullscreen]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var card = btn.closest('.bh-dash-card');
        if (!card) return;
        card.classList.toggle('is-fullscreen');
        var wid = card.getAttribute('data-widget-id');
        var ch = chartInstances.get(wid);
        if (ch) setTimeout(function () { ch.resize(); }, 80);
      });
    });

    // Drag-and-drop widget reordering with DB persistence
    var grid = root.querySelector('.bh-dash-grid');
    if (grid) {
      var dragCard = null;
      grid.querySelectorAll('.bh-dash-card').forEach(function (card) {
        card.setAttribute('draggable', 'true');
        card.addEventListener('dragstart', function () { dragCard = card; card.classList.add('is-dragging'); });
        card.addEventListener('dragend', function () { card.classList.remove('is-dragging'); dragCard = null; saveLayoutOrder(grid); });
        card.addEventListener('dragover', function (e) {
          e.preventDefault();
          if (!dragCard || dragCard === card) return;
          var rect = card.getBoundingClientRect();
          var after = (e.clientY - rect.top) > rect.height / 2;
          grid.insertBefore(dragCard, after ? card.nextSibling : card);
        });
      });
    }

    // Resize charts on viewport resize or theme toggle
    window.addEventListener('resize', function () {
      chartInstances.forEach(function (ch) { ch.resize(); });
    });
    window.addEventListener('bh-theme-change', function () {
      latestDataMap.forEach(function (entry, wid) {
        var b = document.querySelector('[data-widget-body="' + wid + '"]');
        if (b && ECHARTS_TYPES.has(entry.type)) renderWidgetBody(wid, b, entry.type, entry.data);
      });
    });

    var refreshTimer = setInterval(function () {
      if (document.hidden || !allIds.length) return;
      loadBatch(allIds, typeMap, getRange(), getCompare(), false);
    }, 300000);
    window.addEventListener('beforeunload', function () { clearInterval(refreshTimer); });
  });
})();
