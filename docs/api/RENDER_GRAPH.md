# Render graph (Phase G)

Non-destructive multi-layer compositing IR. A **RenderGraph v1** keeps
picture, titles, captions, effects, and audio as editable nodes. Titles can
be resized, moved, or removed without baking a second title over the first
(the free-play diary failure on issue #186).

Implemented in `src/server/renderGraph.js` (schema, validator, mutations)
and `src/server/renderGraphCompiler.js` (ffmpeg 4.4.2 compile + single-chain
migration). Existing web/server executors stay on the current single-chain
path; `migrateSingleChainToRenderGraph` is the incremental bridge.

## RenderGraph v1

```jsonc
{
  "schemaVersion": 1,
  "canvas": { "width": 1280, "height": 720, "fps": 30, "duration": 10 },
  "inputs": [
    { "id": "in0", "kind": "video", "path": "clip.mp4", "hasAudio": true, "duration": 10 }
  ],
  "layers": [
    {
      "id": "base",
      "kind": "video",          // video | overlay | title | caption
      "role": "base",           // base | overlay | pip
      "inputId": "in0",
      "z": 0,                   // unique integer; lower z is behind
      "x": 0, "y": 0,
      "scale": 1,
      "opacity": 1,             // 0..1
      "start": 0, "end": 10,    // timeline window, seconds
      "sourceStart": 0, "sourceEnd": 10,
      "speed": 1,
      "effects": [{ "name": "brightness", "params": { "brightness": 0.1 } }]
    },
    {
      "id": "title1",
      "kind": "title",
      "text": "SUMMER VIBES",
      "x": 10, "y": 10,
      "fontsize": 24,
      "color": "white",
      "z": 10,
      "opacity": 1
    },
    {
      "id": "captions",
      "kind": "caption",
      "z": 20,
      "lines": [{ "start": 0.5, "end": 2.0, "text": "Hello there" }],
      "style": { "fontsize": 36, "color": "white" }
    }
  ],
  "audioTracks": [
    { "id": "orig", "kind": "original", "inputId": "in0", "volume": 1, "mute": false },
    {
      "id": "music",
      "kind": "soundtrack",     // original | soundtrack | music
      "inputId": "music0",
      "volume": 0.8,
      "mute": false,
      "start": 0,
      "ducking": { "amount": 0.25, "windows": [{ "start": 1, "end": 3 }] }
    }
  ],
  "output": { "video": "vout", "audio": "aout" }
}
```

Effect `name` values are ids from the shared registry
(`src/effects/effectRegistry.data.js`). Optional `range: { start, end }`
becomes ffmpeg `enable='between(t,...)'`.

Bounds: 8 inputs, 16 layers, 8 audio tracks, 16 effects per chain, 200
caption lines, 30 minute duration, canvas edge 3840.

## Validation

`validateRenderGraph(graph)` is pure and returns `{ ok, errors }`. It
rejects:

- cycles in layer `inputId` references
- dangling inputs and layer-id `inputId` values
- out-of-range timings, opacity, scale, volume, canvas
- invalid layer order (non-integer or duplicate `z`, more than one base)
- unknown effect names or invalid effect params
- caption style colors that are not a color name or hex value

## Mutations

Each helper returns a **new** graph and leaves the input unchanged:

- `addLayer(graph, layer)`
- `updateLayer(graph, layerId, patch)`
- `removeLayer(graph, layerId)`
- `reorderLayers(graph, orderedIds)` — first id is back, last is front
- `setLayerEffects(graph, layerId, effects)`

Updating a title's size or position, or deleting it, leaves exactly one
updated title or zero titles.

## Compiler (ffmpeg 4.4.2)

`compileRenderGraph(graph, { outputPath, paths })` validates, then returns
`{ ok, argv, filterComplex, maps }`. `argv` is an array (no shell
interpolation). Output maps are `[vout]` and `[aout]`.

Compile rules pinned to production ffmpeg 4.4.2:

- every visual layer composites in `z` order, including titles and captions
  interleaved with picture overlays; timed overlays use
  `enable='between(t,start,end)'` and `eof_action=pass`
- opacity uses `format=yuva420p,colorchannelmixer=aa=`
- titles and captions use `drawtext` with `expansion=none` and the same
  two-level escaping as the current visual builder
- caption style colors (`color`, `backgroundColor`, `boxColor`,
  `borderColor`) must match the same color token rule as titles
- picture `inputId` values must name a source input, not another layer
- trim/speed use `trim`/`setpts` and chained `atempo` (0.5–2.0 per stage)
- audio tracks mix with `amix=inputs=N:duration=first:dropout_transition=2`
- a track `end` becomes `volume=0:enable='gte(t,end)'`
- ducking is `volume=amount:enable='between(t,...)'` on the music track
- mute is `volume=0`

## Incremental migration

`migrateSingleChainToRenderGraph(spec)` accepts a `run_edit_plan`-style
`plan.steps` list and/or an `effects` array, plus optional `title` /
`titles`, `captions`, `trim`, `speed`, and `audio` (original volume/mute
and a soundtrack). It writes an equivalent RenderGraph v1 so a caller can
compile through the graph without changing the current single-chain
executor in the same change.

Parity: trim → speed → effects stay in that order; `add_text` uses the
current drawtext filter; soundtrack mix keeps the current volume + `amix`
parameters. Output labels are `[vout]` / `[aout]`.
