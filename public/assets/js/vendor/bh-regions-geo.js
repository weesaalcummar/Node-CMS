/* BasketHunt Enterprise CMS — Local MIT-licensed schematic GeoJSON regional map for ECharts map_chart */
(function () {
  if (typeof window === 'undefined' || !window.echarts || typeof window.echarts.registerMap !== 'function') return;
  window.echarts.registerMap('bh_regions', {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'North' }, geometry: { type: 'Polygon', coordinates: [[[0, 6], [4, 6], [4, 10], [0, 10], [0, 6]]] } },
      { type: 'Feature', properties: { name: 'West' }, geometry: { type: 'Polygon', coordinates: [[[0, 2], [4, 2], [4, 6], [0, 6], [0, 2]]] } },
      { type: 'Feature', properties: { name: 'Central' }, geometry: { type: 'Polygon', coordinates: [[[4, 3], [7, 3], [7, 7], [4, 7], [4, 3]]] } },
      { type: 'Feature', properties: { name: 'East' }, geometry: { type: 'Polygon', coordinates: [[[7, 2], [11, 2], [11, 7], [7, 7], [7, 2]]] } },
      { type: 'Feature', properties: { name: 'South' }, geometry: { type: 'Polygon', coordinates: [[[3, 0], [8, 0], [8, 3], [3, 3], [3, 0]]] } },
    ],
  });
})();
