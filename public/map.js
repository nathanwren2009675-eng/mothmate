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

// Sequential greens. Chosen in OKLCH for even lightness steps, then pinned as hex so the browser
// does not need to support oklch() to draw them.
export const RICHNESS_COLOURS = ['#dff3e5', '#a8e0bd', '#63c391', '#2f9463', '#0c552d'];
const FIRST_COLOUR = '#0c552d';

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

function formatDate(iso) {
  if (!iso) return 'a date not recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function fitToFeatures(map, features) {
  const coordinates = features.map(feature => feature.geometry.coordinates);
  if (!coordinates.length) return;
  if (coordinates.length === 1) {
    map.jumpTo({ center: coordinates[0], zoom: 9 });
    return;
  }
  const bounds = coordinates.reduce((out, point) => ({
    west: Math.min(out.west, point[0]), south: Math.min(out.south, point[1]),
    east: Math.max(out.east, point[0]), north: Math.max(out.north, point[1])
  }), { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity });
  map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], {
    padding: 48, maxZoom: 10, duration: 0
  });
}

// Shades a site by how many different species were recorded there. Radius grows with the same
// value as the colour, so the pattern still reads without colour. `bands` comes from the caller
// and always starts at 1 with strictly rising boundaries: MapLibre rejects repeated steps, which
// is what happens when an account has only one or two sites with the same species count.
export function richnessPaint(bands) {
  const colour = ['step', ['get', 'speciesCount'], RICHNESS_COLOURS[0]];
  const radius = ['step', ['get', 'speciesCount'], 9];
  bands.slice(1).forEach((band, i) => {
    colour.push(band.from, RICHNESS_COLOURS[Math.min(i + 1, RICHNESS_COLOURS.length - 1)]);
    radius.push(band.from, Math.min(13 + i * 4, 27));
  });
  return {
    'circle-color': colour,
    'circle-radius': radius,
    'circle-opacity': 0.88,
    'circle-stroke-width': 1.5,
    'circle-stroke-color': '#ffffff'
  };
}

export async function createDashboardMap(container, { onOpenSite } = {}) {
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

  await new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The map provider did not respond in time.'));
    }, 12000);
    map.once('load', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    });
    map.on('error', event => {
      if (settled) {
        if (event.error) console.error('Dashboard map resource failed:', event.error);
        return;
      }
      if (!event.error) return;
      settled = true;
      clearTimeout(timeout);
      reject(event.error);
    });
  });

  const SOURCE = 'dashboard-points';
  let currentMode = 'richness';   // the view last drawn, read by the click handlers below

  function clearLayers() {
    for (const id of ['dash-clusters', 'dash-cluster-count', 'dash-points']) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    if (map.getSource(SOURCE)) map.removeSource(SOURCE);
  }

  function popupFor(feature, mode) {
    const p = feature.properties || {};
    if (mode === 'first') {
      return `<strong>${escapeHtml(p.taxon)}</strong>` +
        (p.common ? `<br><span>${escapeHtml(p.common)}</span>` : '') +
        `<br>First recorded ${escapeHtml(formatDate(p.firstDate))}` +
        `<br>at ${escapeHtml(p.siteName)}` +
        (p.gridRef ? ` (${escapeHtml(p.gridRef)})` : '');
    }
    return `<strong>${escapeHtml(p.siteName)}</strong>` +
      (p.gridRef ? `<br><span>${escapeHtml(p.gridRef)}</span>` : '') +
      `<br>${Number(p.speciesCount || 0).toLocaleString()} species` +
      `<br>${Number(p.recordCount || 0).toLocaleString()} record${Number(p.recordCount) === 1 ? '' : 's'}` +
      `<br><button type="button" class="map-open-site" data-site="${escapeHtml(p.rawSite || p.siteName)}">Open these records</button>`;
  }

  // Feature handlers are registered once for the life of the map. Registering them inside
  // render() added six more listeners on every filter change, and clearLayers never removed
  // them. MapLibre skips layers that do not exist yet, so this works before the first draw.
  map.on('click', 'dash-clusters', event => {
    const feature = event.features && event.features[0];
    if (!feature) return;
    const next = { center: feature.geometry.coordinates, zoom: Math.min(map.getZoom() + 2, 13) };
    if (reduceMotion()) map.jumpTo(next); else map.easeTo(next);
  });
  map.on('click', 'dash-points', event => {
    const feature = event.features && event.features[0];
    if (!feature) return;
    const popup = new Popup({ closeButton: true, closeOnClick: true, maxWidth: '280px' })
      .setLngLat(feature.geometry.coordinates)
      .setHTML(popupFor(feature, currentMode));
    popup.addTo(map);
    // The popup is the only place a site or species name appears on the map, so it is announced.
    const el = popup.getElement();
    if (el) {
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', currentMode === 'first' ? 'First record details' : 'Site details');
      el.addEventListener('click', click => {
        const button = click.target.closest('.map-open-site');
        if (button && onOpenSite) {
          click.preventDefault();
          onOpenSite(button.dataset.site);
        }
      });
    }
  });
  for (const layer of ['dash-clusters', 'dash-points']) {
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }

  // Draws one view. Called again whenever the filters change.
  function render(featureCollection, { mode = 'richness', bands = [] } = {}) {
    currentMode = mode;
    clearLayers();
    const collection = featureCollection || { type: 'FeatureCollection', features: [] };
    if (!collection.features.length) return;

    map.addSource(SOURCE, {
      type: 'geojson',
      data: collection,
      // Clustering only in the first-records view, where many species share one site centre.
      cluster: mode === 'first',
      clusterRadius: 40,
      clusterMaxZoom: 11
    });

    if (mode === 'first') {
      map.addLayer({ id: 'dash-clusters', type: 'circle', source: SOURCE, filter: ['has', 'point_count'],
        paint: { 'circle-color': FIRST_COLOUR, 'circle-radius': ['step', ['get', 'point_count'], 16, 25, 21, 100, 26],
          'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff' } });
      map.addLayer({ id: 'dash-cluster-count', type: 'symbol', source: SOURCE, filter: ['has', 'point_count'],
        layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-size': 12 }, paint: { 'text-color': '#ffffff' } });
      map.addLayer({ id: 'dash-points', type: 'circle', source: SOURCE, filter: ['!', ['has', 'point_count']],
        paint: { 'circle-color': FIRST_COLOUR, 'circle-radius': 7, 'circle-stroke-width': 1.5,
          'circle-stroke-color': '#ffffff' } });
    } else {
      map.addLayer({ id: 'dash-points', type: 'circle', source: SOURCE, paint: richnessPaint(bands) });
    }

    fitToFeatures(map, collection.features);
  }

  return {
    render,
    resize() { map.resize(); },
    destroy() { map.remove(); }
  };
}
