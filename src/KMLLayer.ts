import {
    computed,
    defineComponent,
    h,
    inject,
    onBeforeUnmount,
    provide,
    shallowRef,
    toRaw,
    watch,
    type InjectionKey,
    type PropType,
} from 'vue';
import {
    LocalTileServer,
    OverlayCollector,
    TileScheme,
    TileServerRegistry,
    createRasterLayerState,
} from '@mapconductor/js-sdk-core';
import { RasterLayer, type DefaultSlot, type SdkComponent } from '@mapconductor/js-sdk-vue';
import { rawState, rawStates } from '@mapconductor/js-sdk-vue/internal';
import {
    KMLDefaults,
    KMLFeatureState,
    KMLLayerState,
    KMLTileRenderer,
    type KMLFeatureData,
} from '@mapconductor/js-kml';

// ─── Context ──────────────────────────────────────────────────────────────────

const KMLFeatureCollectorKey: InjectionKey<OverlayCollector<KMLFeatureState>> =
    Symbol('MapConductorKMLFeatureCollector');

function useFeatureCollector(): OverlayCollector<KMLFeatureState> {
    const collector = inject(KMLFeatureCollectorKey, null);
    if (!collector) throw new Error('KMLFeature must be rendered inside <KMLLayer>');
    return collector;
}

const EMPTY_FEATURES: KMLFeatureData[] = [];

// ─── Props (explicit types, as in react-kml) ─────────────────────────────

/** Children go in the default slot (React: `children`). */
export interface KMLLayerProps {
    state?: KMLLayerState;
    features?: KMLFeatureData[];
    tileSize?: number;
    trackFeatureUpdates?: boolean;
}

export interface KMLFeatureStateProps {
    state: KMLFeatureState;
    geometry?: never;
}

export interface KMLFeatureParamsProps {
    state?: never;
    geometry: KMLFeatureState['geometry'];
    featureId?: string | null;
    properties?: Record<string, unknown>;
    strokeColor?: number | null;
    fillColor?: number | null;
    strokeWidth?: number | null;
    pointRadius?: number | null;
    visible?: boolean;
}

export type KMLFeatureProps = KMLFeatureStateProps | KMLFeatureParamsProps;

export interface KMLFeaturesProps {
    states: KMLFeatureState[];
}

// ─── KMLLayer ─────────────────────────────────────────────────────────────

/**
 * Draws KML features (e.g. from `KMLParser.parse`) as raster tiles served by the local tile server.
 * `features` are static; `<KMLFeature>` / `<KMLFeatures>` in the
 * default slot add reactive ones. Mirrors react-kml's `KMLLayer`.
 */
export const KMLLayer = defineComponent({
    name: 'KMLLayer',
    inheritAttrs: false,
    props: {
        state: Object as PropType<KMLLayerState>,
        features: Array as PropType<KMLFeatureData[]>,
        tileSize: Number,
        trackFeatureUpdates: { type: Boolean, default: undefined },
    },
    setup(props, { slots }) {
        const state = computed(() => (props.state ? rawState(props.state) : new KMLLayerState()));
        const tileSize = computed(() => props.tileSize ?? KMLDefaults.DEFAULT_TILE_SIZE);
        const features = computed(() => (props.features ? toRaw(props.features) : EMPTY_FEATURES));
        const groupId = `kml-${Math.random().toString(36).slice(2)}`;
        const renderer = computed(() => new KMLTileRenderer({ tileSize: tileSize.value }));
        const collector = new OverlayCollector<KMLFeatureState>();
        const tileServer = TileServerRegistry.get();

        const rasterState = createRasterLayerState({
            source: {
                type: 'UrlTemplate',
                template: tileServer.urlTemplate({ routeId: groupId, tileSize: tileSize.value }),
                tileSize: tileSize.value,
                maxZoom: KMLDefaults.DEFAULT_MAX_ZOOM,
                scheme: TileScheme.XYZ,
            },
            opacity: Math.max(0, Math.min(1, state.value.opacity)),
            visible: state.value.visible,
            id: `kml-${groupId}`,
        });

        const isTileServerRegistered = shallowRef(false);
        const hasRenderedOnce = shallowRef(false);
        const featureVersion = shallowRef(0);
        const updateToken = shallowRef(0);
        let featureMap: ReadonlyMap<string, KMLFeatureState> = new Map();

        provide(KMLFeatureCollectorKey, collector);

        // ── Opacity / visibility updates ──────────────────────────────────────
        // The layer state is a plain object: these follow it when it is reactive
        // or replaced (React reads it on each render of the layer).
        watch(() => state.value.opacity, (opacity) => {
            rasterState.opacity = Math.max(0, Math.min(1, opacity));
        });
        watch(() => state.value.visible, (visible) => {
            rasterState.visible = visible;
        });

        // ── Register tile server ──────────────────────────────────────────────
        watch(renderer, (current, _previous, onCleanup) => {
            tileServer.register(groupId, current);

            // `/__tiles/` URLs are only resolvable while the tile SW controls the page.
            // Start it and wait before mounting RasterLayer to avoid 404s or timeouts.
            let cancelled = false;
            if (LocalTileServer.isServiceWorkerSupported()) {
                tileServer.startServiceWorker('/tile-sw.js');
                tileServer.waitForController().then(() => {
                    if (!cancelled) isTileServerRegistered.value = true;
                });
            } else {
                isTileServerRegistered.value = true;
            }

            onCleanup(() => {
                cancelled = true;
                tileServer.unregister(groupId);
                isTileServerRegistered.value = false;
            });
        }, { immediate: true });

        // ── Wire renderer to state for hit-testing ────────────────────────────
        watch([state, renderer], ([currentState, currentRenderer], _previous, onCleanup) => {
            currentState.renderer = currentRenderer;
            onCleanup(() => { currentState.renderer = null; });
        }, { immediate: true });

        // ── Subscribe to child-based feature changes ──────────────────────────
        const unsubscribe = collector.subscribe((map: ReadonlyMap<string, KMLFeatureState>) => {
            featureMap = map;
            featureVersion.value += 1;
        });

        // ── Track per-feature state changes ──────────────────────────────────
        watch(() => props.trackFeatureUpdates ?? false, (track, _previous, onCleanup) => {
            if (track) {
                collector.setUpdateHandler(() => { updateToken.value += 1; });
            } else {
                collector.setUpdateHandler(null);
            }
            onCleanup(() => { collector.setUpdateHandler(null); });
        }, { immediate: true });

        // ── Re-render tiles when features or style changes ────────────────────
        watch([
            featureVersion, updateToken,
            features,
            () => state.value.strokeColor, () => state.value.fillColor,
            () => state.value.strokeWidth, () => state.value.pointRadius,
            tileSize, renderer,
        ], () => {
            const staticFeatures = features.value;
            const dynamicFeatures = Array.from(featureMap.values());
            const current = state.value;
            const layerStyle = {
                strokeColor: current.strokeColor,
                fillColor: current.fillColor,
                strokeWidth: current.strokeWidth,
                pointRadius: current.pointRadius,
            };

            renderer.value.update(staticFeatures, dynamicFeatures, layerStyle);

            if (staticFeatures.length === 0 && dynamicFeatures.length === 0) {
                hasRenderedOnce.value = false;
                return;
            }

            hasRenderedOnce.value = true;
            rasterState.source = {
                type: 'UrlTemplate',
                template: tileServer.urlTemplate({
                    routeId: groupId,
                    tileSize: tileSize.value,
                    // As react-kml: unlike react-geojson, no per-update revision.
                    cacheKey: String(featureVersion.value + updateToken.value),
                }),
                tileSize: tileSize.value,
                maxZoom: KMLDefaults.DEFAULT_MAX_ZOOM,
                scheme: TileScheme.XYZ,
            };
        }, { immediate: true });

        // ── Cleanup on unmount ────────────────────────────────────────────────
        onBeforeUnmount(() => {
            unsubscribe();
            collector.setUpdateHandler(null);
            collector.clear();
        });

        return () => [
            isTileServerRegistered.value && hasRenderedOnce.value
                ? h(RasterLayer, { state: rasterState })
                : null,
            slots.default?.(),
        ];
    },
}) as unknown as SdkComponent<KMLLayerProps, DefaultSlot>;

// ─── KMLFeature (child component) ────────────────────────────────────────

const KMLFeatureWithState = defineComponent({
    name: 'KMLFeatureWithState',
    inheritAttrs: false,
    props: {
        state: { type: Object as PropType<KMLFeatureState>, required: true },
    },
    setup(props) {
        const collector = useFeatureCollector();
        watch(() => props.state, (state) => { collector.add(rawState(state)); }, { immediate: true });
        watch(() => props.state.id, (id, _previous, onCleanup) => {
            onCleanup(() => collector.remove(id));
        }, { immediate: true });
        return () => null;
    },
});

const featureParamsProps = {
    geometry: { type: Object as PropType<KMLFeatureState['geometry']>, required: true as const },
    featureId: String as PropType<string | null>,
    properties: Object as PropType<Record<string, unknown>>,
    strokeColor: Number as PropType<number | null>,
    fillColor: Number as PropType<number | null>,
    strokeWidth: Number as PropType<number | null>,
    pointRadius: Number as PropType<number | null>,
    visible: { type: Boolean, default: undefined },
};

const KMLFeatureFromParams = defineComponent({
    name: 'KMLFeatureFromParams',
    inheritAttrs: false,
    props: featureParamsProps,
    setup(props) {
        const s = new KMLFeatureState({
            featureId: props.featureId,
            geometry: props.geometry,
            properties: props.properties,
            strokeColor: props.strokeColor,
            fillColor: props.fillColor,
            strokeWidth: props.strokeWidth,
            pointRadius: props.pointRadius,
            visible: props.visible,
        });
        watch(() => props.geometry, (v) => { s.geometry = v; });
        watch(() => props.properties, (v) => { s.properties = v ?? {}; });
        watch(() => props.strokeColor, (v) => { s.strokeColor = v ?? null; });
        watch(() => props.fillColor, (v) => { s.fillColor = v ?? null; });
        watch(() => props.strokeWidth, (v) => { s.strokeWidth = v ?? null; });
        watch(() => props.pointRadius, (v) => { s.pointRadius = v ?? null; });
        watch(() => props.visible, (v) => { s.visible = v ?? true; });
        return () => h(KMLFeatureWithState, { state: s });
    },
});

/** One feature in a `<KMLLayer>`: `:state`, or `:geometry` and the other props. */
export const KMLFeature = defineComponent({
    name: 'KMLFeature',
    inheritAttrs: false,
    props: {
        ...featureParamsProps,
        state: Object as PropType<KMLFeatureState>,
        geometry: Object as PropType<KMLFeatureState['geometry']>,
    },
    setup(props) {
        return () => {
            if (props.state !== undefined) return h(KMLFeatureWithState, { state: props.state });
            if (props.geometry === undefined) return null;
            const { state: _state, ...rest } = props;
            return h(KMLFeatureFromParams, { ...rest, geometry: props.geometry });
        };
    },
}) as unknown as SdkComponent<KMLFeatureProps>;

// ─── KMLFeatures (bulk) ───────────────────────────────────────────────────

/** Many feature states at once in a `<KMLLayer>`. */
export const KMLFeatures = defineComponent({
    name: 'KMLFeatures',
    inheritAttrs: false,
    props: {
        states: { type: Array as PropType<KMLFeatureState[]>, required: true },
    },
    setup(props) {
        const collector = useFeatureCollector();
        watch([() => props.states, () => props.states.length], ([states]) => {
            collector.replaceAll([...rawStates(states)]);
        }, { immediate: true });
        onBeforeUnmount(() => { collector.clear(); });
        return () => null;
    },
}) as unknown as SdkComponent<KMLFeaturesProps>;
