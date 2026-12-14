import {
  AttributionControl,
  Map as MapLibreMap,
  NavigationControl,
  Popup
} from '/vendor/maplibre-gl/maplibre-gl.mjs';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const ATTRIBUTION = '<a href="https://openfreemap.org/" target="_blank" rel="noopener noreferrer">OpenFreeMap</a> · ' +
  '© <a href="https://openmaptiles.org/" target="_blank" rel="noopener noreferrer">OpenMapTiles</a> · ' +
  '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>';
let stylesheetPromise;

function loadStylesheet() {
  if (stylesheetPromise) return stylesheetPromise;
  stylesheetPromise = new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/vendor/maplibre-gl/maplibre-gl.css';
    link.onload = resolve;
    link.onerror = () => {
      link.remove();
      stylesheetPromise = null;
      reject(new Error('Could not load the map controls stylesheet.'));
    };
    document.head.append(link);
  });
  return stylesheetPromise;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fitToFeatures(map, features) {
  const coordinates = features.map(feature => feature.geometry.coordinates);
  if (coordinates.length === 1) {
    map.easeTo({ center: coordinates[0], zoom: 9 });
    return;
  }
  const bounds = coordinates.reduce((out, point) => ({
    west: Math.min(out.west, point[0]),
    south: Math.min(out.south, point[1]),
    east: Math.max(out.east, point[0]),
    north: Math.max(out.north, point[1])
  }), { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity });
  map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], {
    padding: 48,
    maxZoom: 10,
    duration: 0
  });
}

// Movement is switched off when the operating system asks for reduced motion: the map still
// works, it just jumps instead of gliding.
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export async function createSiteMap(container, featureCollection) {
  await loadStylesheet();
  const map = new MapLibreMap({
    container,
    style: STYLE_URL,
    center: [-2.5, 54],
    zoom: 5.3,
    minZoom: 4,
    maxZoom: 13,
    attributionControl: false,
    keyboard: true
  });
  map.addControl(new NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new AttributionControl({ compact: false, customAttribution: ATTRIBUTION }), 'bottom-right');

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('The map provider did not respond in time.'));
      }, 20000);
      map.once('load', () => {
        if (settled) return;
        try {
          map.addSource('recording-sites', {
            type: 'geojson',
            data: featureCollection,
            cluster: true,
            clusterRadius: 42,
            clusterMaxZoom: 12
          });
          map.addLayer({
            id: 'site-clusters',
            type: 'circle',
            source: 'recording-sites',
            filter: ['has', 'point_count'],
            paint: {
              'circle-color': '#17633c',
              'circle-radius': ['step', ['get', 'point_count'], 18, 25, 23, 100, 29],
              'circle-stroke-width': 2,
              'circle-stroke-color': '#ffffff'
            }
          });
          map.addLayer({
            id: 'site-cluster-count',
            type: 'symbol',
            source: 'recording-sites',
            filter: ['has', 'point_count'],
            layout: {
              'text-field': ['get', 'point_count_abbreviated'],
              'text-size': 12
            },
            paint: { 'text-color': '#ffffff' }
          });
          map.addLayer({
            id: 'site-points',
            type: 'circle',
            source: 'recording-sites',
            filter: ['!', ['has', 'point_count']],
            paint: {
              'circle-color': '#17633c',
              'circle-radius': 8,
              'circle-stroke-width': 2,
              'circle-stroke-color': '#ffffff'
            }
          });
          map.on('click', 'site-clusters', event => {
            const feature = event.features && event.features[0];
            if (!feature) return;
            const next = { center: feature.geometry.coordinates, zoom: Math.min(map.getZoom() + 2, 13) };
            if (reduceMotion()) map.jumpTo(next); else map.easeTo(next);
          });
          map.on('click', 'site-points', event => {
            const feature = event.features && event.features[0];
            if (!feature) return;
            const { siteName, recordCount } = feature.properties;
            const popup = new Popup({ closeButton: true, closeOnClick: true })
              .setLngLat(feature.geometry.coordinates)
              .setHTML(`<strong>${escapeHtml(siteName)}</strong><br>${Number(recordCount).toLocaleString()} record${Number(recordCount) === 1 ? '' : 's'}`);
            popup.addTo(map);
            // The popup is the only place a site name appears on the map, so it is announced.
            const el = popup.getElement();
            if (el) { el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Site details'); }
          });
          for (const layer of ['site-clusters', 'site-points']) {
            map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
            map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
          }
          fitToFeatures(map, featureCollection.features);
          settled = true;
          clearTimeout(timeout);
          resolve();
        } catch (error) {
          settled = true;
          clearTimeout(timeout);
          reject(error);
        }
      });
      map.on('error', event => {
        if (settled) {
          if (event.error) console.error('Site map resource failed:', event.error);
          return;
        }
        if (!event.error) return;
        settled = true;
        clearTimeout(timeout);
        reject(event.error);
      });
    });
  } catch (error) {
    map.remove();
    throw error;
  }

  return {
    update(nextFeatures) {
      const source = map.getSource('recording-sites');
      if (source) source.setData(nextFeatures);
    },
    show() {
      map.resize();
    },
    destroy() {
      map.remove();
    }
  };
}
