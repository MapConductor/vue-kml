# @mapconductor/vue-kml

KML layer for the MapConductor Vue SDK (web). Draws KML placemarks with their
`<Style>`s as a tiled overlay inside any `vue-for-*` map view, with click
hit-testing. The logic is `@mapconductor/js-kml` (re-exported from here); this
package adds `<KMLLayer>`, `<KMLFeature>` and `<KMLFeatures>`.

```vue
<script setup lang="ts">
import { shallowRef } from 'vue';
import type { GeoPoint } from '@mapconductor/js-sdk-core';
import { KMLLayer, KMLLayerState, KMLParser } from '@mapconductor/vue-kml';

const layerState = new KMLLayerState({
  onClick: (feature) => console.log(feature.properties),
});
const features = shallowRef(KMLParser.parse(kmlText));
// From the map view's @map-click:
const onMapClick = (point: GeoPoint) => layerState.processClick(point);
</script>

<template>
  <!-- inside <MapLibreMapView>, <LeafletMapView>, ... -->
  <KMLLayer :state="layerState" :features="features" />
</template>
```

Same components and props as react-kml, except that children are the default
slot. Keep feature arrays and states out of deep `ref()` / `reactive()`. Tiles
come from the js-sdk-core tile Service Worker, served at `/tile-sw.js`. A full
example is in `../examples/basic` (`kml-layer`).
