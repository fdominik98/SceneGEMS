# Architecture

## Layers

```
src/
  app/           AppShell (frame: left pane and the shown section), WorkbenchSection
                 (the workbench views and their state), UI-only Zustand (uiStore, theme)
  components/    Shared UI pieces: Disclosure (+ disclosureStore), PopoverMenu, EmptyState, PageHeader,
                 SectionFrame, LoadingSpinner
  domain/        Simulation protocol, WebSocket client, playback store; cluster/ has the
                 cluster list, the operator API client, the live channel client and stores
  features/      React UI by section: workbench/ (cluster, connection, controls, metrics, monitor,
                 pages, scene), encounter/ (the encounter view of a recorded or live run), domain/,
                 cluster/ (with instances/), capabilities/, campaigns/, history/ (with task/)
  language/      Lezer grammar for .problem files
```

## UI conventions

Sizes are tokens in `index.css` (`:root`): body 16px (`--font-size`), captions 13px at the smallest
(`--font-size-xs`), controls and every clickable thing at least 28px (`--control-height`,
`--hit-target`; 40px and more where the pointer is a finger, `@media (pointer: coarse)`), the rows of tabs
and sections 34px (`--nav-height`), spacing on a 4px scale (`--space-1` to `--space-6`). Screens use the tokens
rather than their own sizes, and a button takes its padding from `--control-pad-y` and `--control-pad-x`. One focus ring (`--focus-ring`) covers all keyboard focus. Scrollbars are overlays
(`app/overlayScrollbars.ts`, installed in `main.tsx`): the native ones are hidden and take no room, and
any element with `overflow: auto` gets a thin thumb while it scrolls or the pointer moves over it.

Colors are tokens too, in `theme.css`: one per role, `:root` is dark mode and `data-theme="light"` on the
root element overrides every one of them. Stylesheets and components hold no colors of their own
(`app/themeTokens.test.ts` fails on a literal color in a stylesheet, on a token one mode lacks and on a light
text token that cannot be read on its surface). A tint keeps its alpha where it is used:
`rgb(var(--danger-rgb) / 0.1)`. `app/theme.ts` keeps the mode per browser (`scenegems:theme`, light by default: `index.html` carries `data-theme="light"`)
and the left pane's footer switches it; an inline script in `index.html` sets a stored dark choice before the first paint. Most
things follow a token by themselves, also in SVG attributes and in React Flow's markers. `useTheme()` is for
the few that cannot: React Flow's `colorMode`, CodeMirror's themes (`controls/editorTheme.ts`, one extension
list per mode) and the ship colors, which are literals in both modes because the simulation stream's darker
twin is computed from them.

Each screen shows what its main task needs and hides the rest behind progressive disclosure:
`Disclosure` (a button with `aria-expanded`, optionally remembered per browser through its `id`, kept
open with `forceOpen` while it holds an error), `PopoverMenu` for small groups of options laid over a
canvas, and native `details` (given the same chevron and row size globally) in the monitor panels.
A screen has one primary action (`primary-btn accent`), shown in its `PageHeader` or at the top of its
control panel.

Things that mean the same look the same:

- A point in time is written by `domain/localDateTime.ts` everywhere (`2026-11-12 13:08:05`, local, 24 hours;
  `formatDateTime` of the campaigns and `formatTime` of the task view both use it, and so do the entry names of
  the workbench runs). A table that is short of room cuts it to the minute.
- A job type's name comes from `domain/cluster/jobTypeLabels.ts` (the Cluster page's slots, the wizard's
  resources, the workbench's notices).
- An entry's kind and state are `ToneBadge` and `StateBadge` of `features/history/campaignParts.tsx`, in
  Campaign History.
- The parts of an entry's page and of a task's view in Campaign History are `EntrySection`s: a `Disclosure` card
  of one look with a title and a short hint, its open state remembered per browser under `history:<name>`. Nothing
  else on those pages opens and closes, and a section that is closed is not mounted, so it reads nothing.
- The parts of a page, one shown at a time, are underlined tabs (`cap-tab`, `history-tab`
  styled together in `components.css`; `scene-gen-tab` and `ce-tab` are the same look). Two views of the same
  content are a joined switch (`pg-switch`, `wiz-switch`, `cap-views`), a filter is a pill (`camp-chip`).
- A file is opened from a button with the browser's own file field hidden (`UploadControl` of the wizard
  too), and a checkbox says in words what it does, never the config key it writes (the keys of the control
  node's generator and stack parameters are the exception: `ParameterInput` labels them by key on purpose).
- Every configuration field explains itself in a tooltip (native `title`) on its name, which carries `has-tip`
  (`components.css`: a dotted underline and the help cursor, the look of the monitor's `mon-hint`), whether or
  not the wizard shows its explanations. On the workbench pages `Setting`, `NumberSetting` and `CheckSetting`
  (`pages/StepPanel.tsx`) mark the name and copy the title to the control as `aria-description`; their texts
  are in `controls/settingTips.ts`. In the wizard `Field` takes `tip` (its text hint when left out), `Tip`
  explains a legend or a column, an option's label carries its hint as `title`, and `fieldTips.ts` builds
  the texts of catalog parameters. `wizard/wizardTooltips.dom.test.tsx` fails on a wizard field without one.
- The four step panels share their words (`pages/stepWords.ts`): `NO_INPUT_STATUS` ("No input yet"),
  `readyStatus(verb)` ("Ready to plan") and `describeWhere(resources)`; a disabled run button always says in
  its tooltip what it waits for, the input first and then the first notice.

## The state of the system in the left pane

The left pane tells the state of the system on every page (`app/systemStatus.ts`, pure, and
`app/useSystemStatus.ts`, which `AppShell` calls and passes to `LeftPane` as `system`):

- Above the navigation, the active cluster's select and a status line (`describeClusterStatus`): a dot and
  "Connected" with the worker nodes online and the slots in use, or "Connecting", "Cannot reach the control
  node" and the warnings. It reads the worker nodes store, whose feed the hook keeps running, and opens the
  Cluster section. On the rail only the dot is left.
- A mark on a workbench page (`describeStep`, from the page store's `status`, `output` and `loaded`): busy
  while it runs, follows or loads, bad after a failure, info while it shows a result.
- The number of running entries on Campaign History: the total of a one-row `listHistory` for the states
  `running` and `draining`, read again only when the `campaigns` topic pushes an entry that is new, deleted
  or in another state, and polled every 10 s while the topic is not live.

The pane's brand, cluster and footer keep their place and only the navigation scrolls; below 880px of height
the hints are left out so that every destination stays in view.

A button that only acts and tells nothing by itself (fit the view, hide or show a panel, export, switch
to the map) is an `IconButton` (`components/IconButton.tsx`, icons in `components/icons.tsx`): the icon
alone, its name as the tooltip and the accessible name; `PopoverMenu` takes `iconLabel` for the same.

## Canvas and nautical map

`features/workbench/scene/`: the encounter canvas (`EncounterCanvas.tsx`) and the nautical map
(`NauticalMapView.tsx`) draw the same layers (`EncounterLayers.tsx`, built from `nauticalLayers.tsx`)
under the same toolbar (`CanvasToolbar.tsx`: fit, north up or head up on the canvas, the layer menu, then
the caller's buttons). Every layer is in the one menu (`LayerMenu.tsx`): a row per vessel layer with a
switch per stream (the workbench's preview and simulation side by side, each of which can be hidden),
then the chart's marks (range rings, CPA, labels, legend) and the vector length (`canvasSettings.ts`,
kept per browser and shared by the canvas and the map). The monitor panels hold no layer switches.

The canvas colors are theme tokens (`encounterPalette.ts`): a night chart in dark mode, a day chart in light
mode. A screenshot rasterizes the SVG on its own, so `sceneExport.inlineCssVariables` writes the tokens' values
into it first.

The map is Leaflet with the OpenStreetMap tiles and the OpenSeaMap seamarks, in dark mode darkened by a CSS
filter (`--map-tile-filter`) to the canvas's sea and in light mode as published. The layers are an SVG over it, drawn with a canvas view transform that
`geoTransform.mapViewTransform` takes from the map at each move (linearized at its center: the frames'
local meters are UTM easting and northing from the reference geofence, as the backend's `Geofence` has
them). Clicks pass through the drawing to the map; a click near a vessel selects its pair.

## The workbench pages' panels

The panel under the canvas of the Scene Generation, Trajectory Generation and Simulation pages, and under
the FEC list of the Edge Case Generation page, is the
same `StepPanel` (`features/workbench/pages/StepPanel.tsx`): a header with the step ("Step N of M", from
the page's place in `WORKBENCH_STEP_PAGES` of `pages/workbenchTarget.ts`), a status chip, where
the run happens and the run button (Stop replaces it while running), a list of what blocks the run
elsewhere (the cluster, the domain configuration, the MQTT broker), then three `StepRow`s: Input (what
the next run takes; `PageInputPanel` offers the previous page's output, Campaign History or a file),
Setup (settings on one line, `Setting` and `NumberSetting`; rarely changed ones behind a link
disclosure), and Result (what the page shows, its entry as a link to Campaign History with
`PageEntryStatus`, Export and the button on to the next page). What the Input row already says is not
repeated as a notice; a disabled run button says in its tooltip what it waits for. The panel takes the
height it needs, at most half the page, until the resizer sets one. Playback is the bar under the
canvas on the trajectory and simulation pages (`WorkbenchEncounterStrip`, on the shown page's store).
Every run is kept as an entry of Campaign History, so the pages record nothing themselves; frames
export from the monitoring panel and the canvas's Export menu.

## Sections

The left pane has six sections: Workbench (with the views Edge Case Generation, Scene Generation,
Trajectory Generation, Simulation and Connections), Cluster, Domain Configuration (section id `domain`),
Capabilities, Campaigns and Campaign History (section id `history`). `uiStore` keeps
`section` and `workbenchView` (persisted; v7: the old workbench view `domainConfig` becomes the
section `domain`; v9: the former section `results` becomes `history`, which took Results in). `app/renamedState.ts`, the
first import of `main.tsx`, carries what a browser stored under the names the edge case generation had before 2026-12 (keys,
page and step ids, class ids, the wizard's page and draft section) over before any store reads it. Other sections
open an output on a workbench page through `openInWorkbench(target)` in
`features/workbench/pages/workbenchTarget.ts`, which shows the page and queues the target for it
(`takeTarget(page)`). The workbench stays mounted while another section is shown, so its gateway socket and state carry on.

The workbench pages (design doc 6.6, `features/workbench/pages/`): Edge Case Generation, Scene Generation, Trajectory
Generation and Simulation each hold `{input, loaded}` in a persisted page store (`pageStore.ts`): the
input (from the previous page's output, a Campaign History output or a file, `PageInputPanel`) and
the target of the latest loaded entry. Every run is a one-step workbench entry (`entryConfig.ts`
builds its format 4 config, one step with one replica and no new try; `WorkbenchJobDriver` creates it with `kind: "workbench"` and the page
as origin, follows the task of its step with `entryFollower.ts`, then loads its output). `entryLoader.ts` fetches
a target's output from the control node; a 404 clears the page. The shown page takes queued targets with
`useTargetConsumer`, and every page fetches its loaded entry again on start (`useLoadedRefresh`). The left
pane is 280px with a plain-language hint per destination (one line, also the item's tooltip), an icon rail of 72px when collapsed (the
choice is kept per browser) and a bar at the top below 800px. Below 1100px the workbench panes stack
and scroll as one page.

The Edge Case Generation page (`features/workbench/edgeCases/`, view and page id
`edgeCaseGeneration`) is the first step of the chain and has no canvas. Its right pane
(`EdgeCasesSidebar`) holds the specification editor, `EdgeCasesSpecificationEditor`: the one text
for the metamodel and the well-formedness constraints, on `controls/ProblemEditor.tsx` (the `.problem`
editor setup the scene sidebar uses too), with Load the default (`GET /cluster/catalog/edge-cases`
through `presetsApi.getEdgeCasesDefault`, null from a control node without the route), Open file and Export,
and a Text and Graph switch (`edgeCases/graphs/ViewSwitch.tsx`, kept as
`scenegems:edge-cases-specification-view`) whose Graph shows `MetamodelGraph` of the text, parsed a moment after
it changes (`useDebouncedValue`); the editor stays mounted, hidden. The wizard's edge case generation page uses the same editor.
Its centre pane (`GeneratedFecList`) is a windowed list of the FECs found (fixed row height, texts
fetched lazily for the selected and visible rows through `fecTexts.ts`), each with its counts and its
relations in words (`domain/edgeCases/fecRelations.ts`), and the selected FEC as `ModelGraph` or its text
(switch kept as `scenegems:edge-cases-fec-view`, Graph by default).

The graphs know no specification by its names. `domain/edgeCases/problemModel.ts` (`readProblem`) parses a
`.problem` text with the editor's Lezer parser (`language/refineryProblem/problem.grammar`, compiled by the Vite
Lezer plugin, so the node tests run the real grammar) and walks the syntax tree into the metamodel (classes with
abstract, superclasses and features: kind, multiplicity as written, opposite, subsets, and whether the type is a
class, an enum or a datatype; enums; predicates with parameters and `error`; other declarations by name; scopes), the
model (objects from `declare`, `multi`, `atom` and every assertion argument, their types, values and facts, the
binary links with `?` as possible and a pair in both directions as one two-way link; `default`, negative facts,
`X::new`, `exists`, `equals` and facts of more than two objects are counted, not drawn) and the syntax errors (count,
first line). It never throws; a text with errors gives what parsed. This grammar copy reads `module m.`, `atom a.` and
`multi a.` (contextual keywords) as functions without body; `readProblem` reads them back. `relationWords` and
`describeLink` say a link in words ("ts1 overtaking to port os"), which `fecRelations.ts` uses for a row (links only,
values left out, summaries cached by text). `edgeCases/graphs/` draws them with React Flow: `metamodelLayout.ts`
(pure: class and enum cards, inheritance, reference and containment edges, an opposite pair as one edge with a name
at each end; layers by inheritance depth, barycenter sweeps, rows of at most six, enums below) and `modelLayout.ts`
(pure: object cards, links; the object with the most links in the middle and flattened rings by link distance, spaced
so that no cards overlap and a link's name fits between two cards), `graphGeometry.ts` (edges from border to border, parallel edges bowed apart,
loops), `ProblemGraphCanvas.tsx` (the canvas, the one edge type, the markers per canvas, the legend behind a disclosure, the
syntax notice), `ProblemGraphNodes.tsx`, `MetamodelGraph.tsx` and `ModelGraph.tsx`. The cards follow Refinery's graph
view and the paper's FEC figure: a dark outline, the name on a colored header, a tagged row per class, fact and value;
edges are plain dark lines with their name beside them, a two-way link with an arrowhead at both ends. An object that
is a vessel takes the vessel's color of the rest of the console (`shipColorOfName` in `scene/shipColors.ts`, by id, any
case); other cards take a token by the place of their class among the classes (`pg-tone-<n>`), enums the danger token. Its `StepPanel`
(`EdgeCaseGenerationControls`) has the specification summary and the scope (`ScopeInput`, checked
as typed by `domain/edgeCases/edgeCasesScope.ts`) under Input, Seed, Max FECs (empty: every FEC)
and Timeout under Setup, and under Result what was found and what the stop reason means
(`domain/edgeCases/edgeCaseGenerationResult.ts`), the entry, the ZIP export and "Next: Scene Generation".
Stores: `useEdgeCaseGenerationPageStore` (in `PAGE_STORES`), `useEdgeCaseGenerationInputStore` (persisted as
`scenegems:edge-case-generation`: specification, label, scope, max FECs, timeout) and
`useEdgeCaseGenerationStore` (not persisted: progress, result, FECs, texts, selection).
`WorkbenchJobDriver.generateEdgeCases` creates the entry from `edgeCasesEntryConfig`
(`steps: [edge_case_generation]` and the `edge_case_generation` section, no scope and no input)
with origin `edge_case_generation`, waits for the task of the FEC `edge_case_generation`, follows its
`generate_edge_cases` job's status and progress, and loads the job's result, or the entry's FECs when
the job is gone (`entryLoader.generatedFecsOfTask`); it asks for no findings, since no monitor judges this step. A target of the page
names the edge case generation task and optionally a FEC (`fecId`). A found FEC reaches the scene page through
`pages/sceneSpecificationHandoff.ts` (`sendToScenePage({label, text})`): from "Next: Scene Generation",
from the scene page's "Edge case generation page" button and from Campaign History. A scene of a task whose FEC
is `generated/<scope>.<replica>/<index>` finds its functional scenario through the task's `input_artifact`
(`pages/inputSpecification.ts`).

A config or an entry that names no steps means scene generation, trajectory generation and simulation
(`IMPLIED_STEPS` in `domain/cluster/schemas.ts`), never the edge case generation.

The cluster sections work on the cluster selected in the left pane. `domain/cluster/clusterStore.ts`
keeps the list (name and operator URL, per browser). A control node's operator API listens on its
127.0.0.1:5174; from another machine it is reached over `ssh -L 5174:127.0.0.1:5174 <user>@<control node>`.

- `operatorApi.ts`: fetch client of the operator routes, answers checked by the Zod schemas
  in `schemas.ts`, errors as `OperatorApiError` with the server's reasons, `X-Total-Count`.
- `liveChannel.ts`: one WebSocket per cluster to `/cluster/live` (contract in `liveProtocol.ts`):
  reference-counted topic subscriptions, snapshot then updates with per-topic `seq`, reconnect
  with backoff and resubscribe, ping. `liveTopics.ts` has the reducers per topic.
- `useLiveTopic(topic, reducer)`: a topic of the selected cluster as React state.
- `presetsApi.ts`: everything the console starts from comes from the control node; the frontend ships no
  presets. The FEC catalog's functional scenarios (`GET /cluster/catalog/fecs/<fec id>` as
  text), the domain presets (`GET /cluster/catalog/domain-presets`), the cluster's domain
  configuration (`GET` and `POST /cluster/domain`) and the campaign presets (`GET`, `POST` and
  `DELETE /cluster/campaign-presets`), all read from `backend/assets/` in the control node image or the
  control node's database.

The domain configuration is global for the cluster. `features/domain/` is its section:
`useClusterDomain()` reads it (also for the workbench, whose runs and monitors take its texts,
and for the wizard's Domain page), `DomainSection` edits a draft per cluster
(`domainDraftStore.ts`, in memory) and saves it with `useSaveClusterDomain()`. The scene page lists
the control node's catalog (`useCatalogClasses`, `controls/scenarioCatalog.ts`) in one windowed list with a
checkbox per FEC (`controls/CatalogFecList.tsx`, texts read lazily and cached in `controls/catalogTexts.ts` for the rows
in view, the previewed and the selected FEC). What a run does follows from the selection
(`batchGenerationStore.selectedClassIds`, persisted as `scenegems:scene-generation-selection`; `sceneSelectionMode`):
none generates the editor's text, one a single scene of that FEC under its id (the single path, its text from the
cache), several a batch with a scene task per FEC (`runBatchGeneration.ts`, results in `SceneBatchResults.tsx`). The pane
(`SceneGenerationSidebar.tsx`) shows the editor only while nothing is selected, the one selected FEC read only with
"Edit a copy", and a preview of any row; each with the Graph and Text switch and `ModelGraph`. Every text put into the
editor from outside (a file, `sendToScenePage`, a loaded scene's scenario) clears the selection. When it loads a
generated scene, `pages/inputSpecification.ts` reads the scene's functional scenario (the task's `input_artifact`,
or the catalog class), and `controls/sceneSelection.placeOfInput` selects it when its label is a catalog FEC and
puts it into the editor otherwise; showing a batch row's task keeps the selection. The wizard's
`PresetBar` starts a draft from a campaign preset (`presetDraft.ts`: `draftFromConfig`, the inverse
of `configBuilder.ts`) and saves the draft as one without its input (`presetConfigOf`).

The wizard's dialogs share `DialogLayer.tsx`: a fixed layer under the scrollbars' layer, the focus kept inside and given
back on close, Escape and a click beside it close. Outputs of Campaign History reach the Input page through one
selector for every first step after the edge case generation (`HistoryInputSelector.tsx`: a button, then `HistoryPicker.tsx` in
the dialog): the entries that ran a fitting step (`stepPlan.sourceStepsFor`), read 100 at a time with "Show older
entries", each with its output count (one `listOutputs` row per step for the total; an entry with none cannot be
chosen), then the outputs of the chosen entry. A scene generation start takes the FECs an edge case generation
found (`functional_scenario` artifacts) as functional scenarios with a `source` kept in the draft only
(`inputItems.scenariosFromOutputs`), a later start takes items (`itemsFromOutputs`); both skip what the draft holds.
The page lists what was chosen in a table (`ScenarioFiles.tsx`, `ItemInput.tsx`).

The wizard picks presets and a run's stack from catalogs: `CatalogDialog.tsx` draws search, filters
and groups over any items, `catalogModel.ts` holds their rules (values of one filter are alternatives
unless the filter says all, different filters narrow together, a filter that cannot narrow is left
out), and `stackCatalog.ts` and `presetCatalog.ts` say what each catalog's items have. Nothing is
tagged by hand: a stack's values are the fields the control node reports, a preset's are read from its config
(`presetFacts`) against the stacks and the FEC catalog, so saved presets sort like shipped ones. The
filters and the grouping are kept per browser and per catalog.

The wizard has a page per step the campaign runs (Edge case generation, Scene generation, Trajectory generation, Simulation), each
with that step's monitor where it has one. The edge case generation page (`wizard/EdgeCaseGenerationStep.tsx`) has the specification editor and
the scopes (one or more, where the workbench page has one), the limits and the replicas of the edge case generation; a campaign that
generates names no catalog FECs and no input (`configBuilder.ts` writes the `edge_case_generation` section instead, and
`presetDraft.ts` reads it back, filling a preset's missing specification from the control node's default), and the review says the
tasks per generated FEC, since the FECs are not known before the edge case generation ran. Above the pages, the campaign map (`wizard/CampaignMap.tsx`, React Flow) draws the
draft: the chain from the input to the review with a box per simulation run in a frame, the steps not run as
dashed boxes, and a row of the settings of the whole campaign. `campaignMapModel.ts` (pure) builds the boxes,
their facts, the problem counts the stepper used and the layout; each box opens its page (a run's box scrolls to
the run). "List" replaces the map with the numbered pages (`scenegems:campaign-wizard-map`). Without "Show
explanations" (`scenegems:campaign-wizard-explanations`), the root carries `wiz--terse`: paragraphs marked
`wiz-explain` are hidden, a field's hint (`wiz-field-hint`) shows only while the field has the focus and an
option's hint only when it is chosen.

## Campaign History and the Cluster page's instances

`features/history/` is Campaign History: every entry of the selected cluster (campaigns and
workbench runs) from `listHistory` (`domain/cluster/historyApi.ts`), kept live by the `campaigns`
topic (`campaignsReducer` in `liveTopics.ts`: pushed rows patch the page, a new, deleted or
filtered-out entry has the page read again; polling while the topic is not live). An entry's page
follows `campaign:<id>` (`useCampaignFeed.ts`). It shows a tile per step with its tasks complete of planned
(`campaignModel.stepTotals` over the FECs' `steps`) and then sections (`EntrySection.tsx`): the tasks with a tab
per executed step (the one open at first), why tasks did not complete (`FailureReasons.tsx`), for a campaign the
analytics and the coverage per FEC with a column per step, the machine use, the activity log, and the config with
the entry's details. A step's tab (`StepOutputs.tsx`) reads
`listStepTasks` through `useStepTasks`: a findings line (`StepFindings.tsx`), a filter bar
(`OutputFilters.tsx`; state, monitor result, retried, sort and order all go to the control node) and one table of
tasks with seed, state and flags, tries, runtime and the monitor result summary. The edge case generation's tab
(`GeneratedFecOutputs.tsx`) lists the edge case generation tasks and the FECs they found, each with the task
that found it (`found_by` of the entry's FECs; entries from before 2026-12 merged them, so theirs may name
several tasks). "Open in workbench" and "Watch live" call
`openInWorkbench(outputTarget(...))`. A task opens on `task/TaskView.tsx` (`historyStore.taskId`): its parents,
one line per try of its jobs with the job's log (`task/TaskTries.tsx`), its monitor result with every rule's
outcome (`task/VerdictCard.tsx`), its outputs with downloads and its children by state. "Export..." in the
header (`ExportDialog.tsx` in `components/DialogLayer.tsx`) reads `GET <id>/export/size` and offers a plain
link to `GET <id>/export`, so the browser streams the ZIP archive to disk. Pure helpers are in
`historyModel.ts`, `campaignModel.ts` and `task/taskModel.ts`: a component file exports components only
(eslint's react-refresh rule). `historyStore.ts` keeps the open entry, step and task per browser; other
sections open an entry with `showHistoryEntry(id)`. The Campaigns section is the wizard only. The former
Results section, `resultsStore.ts`, `resultsApi.ts` and the case schemas are gone.

`features/history/analytics/` draws a campaign in bars, lines, areas, violins, dots and maps, without a chart library. It only reads
the routes the other sections read: `useAnalyticsData.ts` pages through all tasks, run records and verdicts of the
entry (and the problem texts of FECs no monitor result tells the encounters of), each view's own when it is shown.

- `analyticsModel.ts` (pure): groups of FECs by vessels, encounter type or own ship role, and the facts of runs and
  verdicts. `analyticsChoice.ts` is what the page remembers (`historyStore.analytics`).
- `overviewFigures.ts`, `generationFigures.ts`, `simulationFigures.ts` and `ruleFigures.ts` make from them the figures of
  each view as data (`figureTypes.ts`: panels of kind line, bar, violin, scatter or map, series with a color slot, axes),
  with `figureParts.ts` for what they share: `STATE_SERIES`, the one series of a state in every figure, and `stateBars`.
  A figure with a `section` is under that heading of the page. The panels of a figure are of one kind.
- `figureLayout.ts` lays a figure out at a width into a scene (`figureScene.ts`) of paths and texts plus the points the
  pointer can hit: legend or color key, panels and their scales. `figureAxes.ts` has the margins and the axes, and a file
  per kind the marks (`drawLines.ts`, `drawBars.ts`, `drawViolins.ts`, `drawScatter.ts`, `drawMap.ts`), with
  `statistics.ts` (quantiles, kernel density), `figureScale.ts` (ticks, log axes) and `textMetrics.ts` (advance widths of
  the font of the files, so a layout is the same everywhere). A new kind is a panel type, a draw file, its margins in
  `figureAxes.ts` and its rows in `figureTable.ts`.
- `figureStyle.ts` is how a layout looks: `SCREEN_STYLE` for the page and the files like it, `PAPER_STYLE` (serif, larger
  texts, trimmed room, one value axis per row of panels) for the paper SVG, which `paperFigure.ts` makes with its own
  widths, fonts and labels. A size or a room the two differ in is a field of the style, not a constant of the layout.
- One scene, four outputs: `FigureCard.tsx` renders it on the page, `figureSvg.ts` writes the SVG, `pdfWriter.ts` the
  PDF (vector, the font `figure_font.ttf` embedded through `trueType.ts`, with a
  Unicode map), and `exportFigure.ts` draws the SVG on a canvas for the PNG and packs the ZIP archive.
- Colors: the page uses `--chart-1` to `--chart-8`, `--chart-neutral-1` to `--chart-neutral-3` (what never was, such as
  tasks that did not start) and `--chart-grid` of `theme.css`; a file uses the light mode's values, kept in
  `figureColors.ts` (a test compares both). A series keeps its slot whatever else is shown.
- `figureTable.ts` is a figure's numbers as a table, the view for who cannot read the drawing.
- `figureDiagrams.ts` makes the panels of a figure into figures of their own for the choice of diagrams of
  `FigureCard.tsx`; `scaledWith` keeps the value scale of the whole figure (`saveDiagrams` is the archive of all).
- `figureGrid.ts` is the choice of the grid of a figure of several panels: `historyStore.figureGrids` keeps the columns by
  the figure's `gridKey` (or id), `useLaidOutFigures` (`useFigures.ts`) puts them on the figures as `Figure.grid`, which
  `layoutFigure` obeys in a drawing as wide as it needs, so the page, every file and "Save all" follow it.
- `machineFigures.ts` makes the figures of the machine use (`../ResourceUsage.tsx`), a measure each with a line panel per
  worker node over a stretch of the run. `FigureCard.tsx` takes a `timeline` (`figureTimeline.ts`) for its play head, which
  `FigureDrawing.tsx` lays over the plots of the scene (`FigureScene.plots`); it is never in a file.

`features/cluster/instances/` is the instance browser of a worker node (pools and leased jobs, from
`domain/cluster/observableInstances.ts`) with the viewers; a worker node card's "Instances" opens it.
A worker node has one pool for each subsystem it offers by its components (`poolInstances`, named
`<subsystem>-0`). Every pool shows what it runs and what waits in it (`PoolStatusPanel.tsx`, from the
`pool_status` updates of its topic); the pools of scene and trajectory generation also draw their previews,
the others have `PoolViewer.tsx`.
A viewer subscribes to its `instance:` topic only while it is shown. `domain/cluster/observeFrames.ts`
turns instance samples and frames into encounter view frames (the workbench's job driver uses it too).

## Capabilities

`features/capabilities/` draws the architecture documents of the selected cluster's control node
(`GET /cluster/catalog/architecture`, schemas in `domain/cluster/architectureApi.ts`). One document per
part of the system, in the order of the chain (edge case generation, scene generation, trajectory
generation, the vessel stack that simulates, monitoring), each with a metamodel (the generic layers,
interfaces and adapters) and the concrete implementations over the same lanes, and with its place in the
chain: `role` (step or support), `step`, `takes`, `gives` and the `job_types` that run it (all with
defaults, so a control node from before the overview still reads). The page opens on the Overview tab
(`ChainOverview.tsx`): a card per step joined by what one step hands to the next, the supporting parts
under it, and per card whether the selected cluster's machines offer the part's job now (the worker nodes feed
and `jobTypeResources`). Each document has a tab of its own with three views: the implemented graph, the
metamodel graph and, for the vessel stack, the availability matrix; the line beside the view buttons says
what the shown view is for. Nothing in the frontend lists parts, steps or implementations: a new simulator,
generator or step declared in the backend specs appears after the control node restarts.

- `capabilitiesModel.ts`: pure helpers (fact tones and formatting, path highlighting, the matrix, the
  `cluster_job` fact of an available stack: the job and runner that run it on a worker node ("simulation,
  runner kinematic"), the attended runner for a stack that needs an operator beside it; `chainOf`: the step
  parts numbered in the control node's order and the supporting parts; `describePartOffer`: what the cluster
  offers of a part, or why that is not known).
- `graphLayout.ts`: lanes as columns, card order by barycenter sweeps, lane bands.
- `ArchitectureGraph.tsx` (React Flow canvas, custom edge with a label), `GraphNodes.tsx` (cards and
  lane bands), `cardSizes.ts`, `DetailPanel.tsx` (with nothing selected: the part's counts, what it takes
  and gives, and its notes behind a disclosure), `MatrixView.tsx`, `ChainOverview.tsx`,
  `CapabilitiesSection.tsx`.
- `useFullscreen.ts` and `FullscreenButton.tsx`: full screen for the graph and its detail panel. It
  covers the window at once and asks the browser for the whole screen; where the browser refuses or
  never answers (an embedded browser), the window stays covered. Escape leaves it.
- `workerNodesStore.ts`: the worker nodes of the selected cluster from the `worker_nodes` topic, with a REST poll
  while the topic is not live.

## Data flow

```mermaid
flowchart LR
  Backend[(Python WS backend)]
  WS[BackendWsClient]
  Protocol[protocol.ts Zod]
  Playback[playbackStore]
  Scene[SceneCanvas SVG]
  Backend --> WS --> Protocol --> Playback --> Scene
```

## WebSocket lifecycle

1. **Connect**: `BackendWsClient` to the gateway of the active cluster's control-node-api (`gatewayWsUrl`; no socket without a selected cluster)
2. **Generate scenes and trajectories**: jobs on the active cluster (`features/workbench/cluster/`: `WorkbenchJobDriver` submits `scene_generation`, `trajectory_generation` and `monitoring.post_hoc` jobs through the operator API, follows them on the live channel and reports them to the stores as `generated_scene`, `trajectory_generation_preview` and `trajectory_generation_result`). A job type no usable worker node offers is not submitted; `workbenchResources.ts` says why.
3. **Load scenario**: `load_scenario_file` -> `preview_trajectory_chunk`(s), then the cluster's post-hoc monitor replaces the preview with monitored frames
   A bare scene loads as its initial scene only (`initial_state` with trajectory length 0); trajectories come from the trajectory generator, and the simulation refuses to run without them.
   On `initial_state` the console asks `query_vessel_model_presets`; the `vessel_model_presets` answer (the presets of the backend's vessel model catalog each vessel can take) is kept in `playbackStore.vesselModelPresets` with its `scenarioId`, only while that is the active scenario: an answer for another load is dropped, and the list goes with a new load or the socket. The Setup row's "Gazebo models" (an attended run in a Gazebo world) offers them per simulated vessel beside "Automatic"; the choice is the draft's `vesselModelPreset`, sent in the setup body only when chosen, persisted with the vessel's settings, and cleared once the gateway's list no longer has it for the vessel. Choosing clears the vessel's SDF, which the server would use instead.
4. **Run on the cluster**: a kinematic setup runs as one `simulation` job with runner `kinematic`, a replay on ArduPilot SITL or Gazebo as one with runner `ardupilot` and its `simulation_layer` (`simulationJobs.ts`; a plan names the components its job needs, and `workbenchResources.ts` counts the worker nodes that have them up to date), each as a workbench entry whose run is the matching stack of the campaign config (`pages/entryConfig.ts` `simulationStack`); the frames are observed on `instance:<worker node>/job-<id>-<attempt>`
5. **Attended run**: a setup no unattended runner takes (a real vessel, Mission Planner, USV Navigation or MOOS-IvP on a target ship, vessels on different control layers) runs as one `simulation` job with runner `attended` (`simulationJobs.ts` `planSimulationRun`, which says why it is attended). The job brings the vessels up on a worker node and waits: the run's status detail carries its phase, what each vessel still lacks (`clusterRunStore.vesselStates`, `vesselReadinessLabels`) and the ports a ground control station connects to. **Start** is `startJob` on the operator API. A run with a real vessel takes its broker from the Connections page (`connectionStore.attendedBroker`); nothing connects to a broker from the browser.

The gateway socket carries no simulation: there is no session on the control node. A control node of an earlier release still sends the messages of its former live session, which the console ignores (`wireTypes.ts` `RETIRED_GATEWAY_MESSAGES`).

The console computes the components a job needs as the control node does (`domain/cluster/components.ts`), to say which worker nodes can take it: the layers of every vessel's stack, and the `monitoring` component for a run that is judged while it runs (`runComponents`, `simulationPayloadComponents`), since the worker node's monitoring subsystem judges it.

`playbackStore.ts` makes one store per page (`createPlaybackStore`): `useScenePlaybackStore` (the
scene page's scene), `useTrajectoryPlaybackStore` (the planned trajectories) and `usePlaybackStore`
(the simulation page's preview and simulation streams, plus what the gateway says: the stream's
status, the preview monitor's state, the stack options, the vessel model presets of the loaded scenario and errors). `WorkbenchSection` provides the shown page's
store through `PlaybackStoreContext` (`playbackContext.ts`); the canvas, the playback bar and the
monitor panels read it with `useShownPlayback`, so each page renders its own frames. The monitoring
panel shows one stream at a time.

## Tests

`npm test` runs vitest in two projects (`vite.config.ts`). Every `src/**/*.test.{ts,tsx}` runs in the
`node` environment, without a DOM: stores, parsers, clients and static-markup checks
(`renderToStaticMarkup`), with `localStorage` or `window` stubbed where a module needs them
(`src/test/memoryStorage.ts`). A component test that needs a real DOM, with clicks, focus and
state changes, goes in a file named `*.dom.test.tsx` next to the component. Only those files run in
jsdom (chosen over happy-dom for the closest browser behaviour and the widest Testing Library
support; the cost is paid only by the few DOM files), with `src/test/domSetup.ts` as setup: it adds the
`jest-dom` matchers (`toBeVisible`, `toHaveAttribute`, ...), a `ResizeObserver` that never reports (React
Flow needs one to mount), and unmounts after every test and clears `localStorage`. Write them with React Testing Library: `render` the real component, find elements by role
and name (`screen.getByRole("button", { name: "..." })`), act through `userEvent.setup()` and `await` each
interaction, assert on what the user sees. Reset any Zustand store a test touches in `beforeEach`.
`components/Disclosure.dom.test.tsx` is the pattern to copy.

## Performance

Trajectory chunks merge into the store's current frames in one `set` (`playbackStore.mergeSortedUnique`: linear, a chunk that
continues the stream is appended), so a chunk never lands on a stale copy and no frame is copied out and back. Playback
uses **requestAnimationFrame** for smooth time advancement, over the preview and the simulation together (`playbackRange`).
Components that follow the play head subscribe to the frame or the cursor alone (the Charts tab, not the whole monitoring
panel), so the rest does not re-render every frame.
