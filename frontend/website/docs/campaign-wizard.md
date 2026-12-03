---
sidebar_position: 7
title: Campaign wizard
---

# Campaign wizard

The Campaigns section defines and starts campaigns. A campaign runs a consecutive part of the chain edge case generation, scene generation, trajectory generation and simulation, with an optional monitor after each step. The wizard walks through the choices and checks the finished config on the control node before it creates the campaign. Your entries are kept in this browser until the campaign is created or you discard them.

## Presets

Above the pages, **Start from a preset** opens the catalog of the campaign presets of the active cluster's control node: the ones its image ships for campaign runs that come up again and again (`backend/assets/campaign_presets/`), and the ones saved on the cluster. Each card says what the preset selects and runs: its vessel and obstacle counts, its FECs and cases, its simulation stacks and its steps.

Find a preset with the search box, or with the filters:

| Filter | What it looks at |
|--------|------------------|
| Source | Shipped with the control node, or saved on this cluster |
| Vessels | The vessel counts of the FECs in the preset's scope. **Set by the input** is a preset without a scope: the input you pick in the wizard decides |
| Obstacles | The obstacle counts of those FECs, or **Set by the input** |
| Simulation stack | The stacks of the preset's runs |
| Steps | The steps the preset runs; with several ticked it needs to run all of them |

Ticking several values of a filter shows the presets with any of them (Steps and the stack catalog's Supports need all of them), and different filters narrow together. The number beside a value says how many presets you would see with it. A filter that would not tell the presets apart is left out. **Group by** sorts the cards by source, vessels, simulation stack or steps; a preset with several values, such as two stacks, shows under each of them. The filters and the grouping are kept in this browser.

**Load into the wizard** replaces the draft with the preset (the wizard asks first when the draft has entries) and opens the Steps page, so you only adjust what differs. A card warns when a run of the preset needs a stack this control node cannot run.

| Shipped preset | What it runs |
|----------------|--------------|
| Smoke test: one scene per two-vessel FEC | The whole chain once per two-vessel FEC without obstacles, kinematic replay: the check after a deployment |
| Two-vessel encounters on the kinematic layer | Five scenes of each two-vessel FEC, with and without an obstacle |
| Three-vessel encounters on the kinematic layer | Three scenes of each three-vessel FEC |
| Four-vessel encounters on the kinematic layer | One scene of each four-vessel FEC, with longer timeouts |
| USV Navigation against the planned trajectories | Two runs per trajectory set: the planned trajectories replayed, and USV Navigation steering the own ship |
| ArduPilot SITL replay of two-vessel encounters | The planned trajectories replayed on ArduPilot SITL |
| ArduPilot SITL repeatability: three repeats per run | Three SITL repeats of each run, so calibration measures their deviation |
| Gazebo replay of two-vessel encounters | The planned trajectories replayed on SITL against a Gazebo world |
| Scene generation over the whole catalog | One scene per functional scenario, judged as a single scene |
| Trajectory planning check without simulation | Scene and trajectory generation with the planned trajectories judged |
| Simulate saved trajectories: kinematic and ArduPilot SITL | Simulation only; pick the trajectories on the Input page |
| USV Navigation on straight trajectories with low TCPA | One scene per two-vessel FEC without obstacles, low TCPA enforced and straight trajectories, USV Navigation steering the own ship, with the post hoc monitor after every step |
| Edge case generation: every three-vessel FEC, one scene each | Generates `TS = 2, StaticObstacle = 0` with the control node's default specification, then scene generation, trajectory generation and a kinematic replay with the post hoc monitor, one case of each FEC found |
| MOOS-IvP against the planned trajectories | Two runs per two-vessel trajectory set: the planned trajectories replayed, and MOOS-IvP's helm steering the own ship with its COLREGS behaviour. Needs a worker node with the MOOS-IvP layer |

**Save this draft as a preset** stores the current draft on the control node under a name, with a description; tick **Replace a saved preset of the same name** to overwrite one. A preset keeps the steps, scope, domain, trajectories, runs, resources and policy, but no input: uploaded files and picked outputs belong to one campaign, so you pick them again each time. A saved preset can be deleted; the shipped ones cannot.

## What is left to do

Under the header, the wizard lists what the draft still misses before the campaign can be created: the pages that miss something, in page order, each with the first thing it misses and a button that opens the page. The list names every open item at once, also on pages you have not opened yet, and an item goes as soon as it is done. Most pages have defaults that work, so a new campaign usually needs a name and an input and nothing else. When nothing is missing, the list says so and **Go to the review** opens the Review page, which says itself what is missing and what the control node made of the config.

## Campaign map

Above the pages, the campaign map draws the campaign as a graph of what it does, as set so far. The chain runs left to right: the input, each step the campaign runs, one box per simulation run inside the simulation frame (every trajectory set goes through each run), and the review. Arrows show what each part hands on. A step the campaign does not run is a dashed box marked "Not run". Under the chain, a row holds what applies to the whole campaign: Steps, Domain, Resources and Policy.

Each box says in a few words what its page holds (the FECs of the input, the scopes and replicas of the edge case generation, a step's monitor, a run's stack and repeats, whether the control node accepted the config), so you see what the earlier pages set while you fill in the next one. The review's box lists the tasks planned per FEC, one line per step, such as "2 scene generation", "6 trajectory generation", "24 simulation". A box opens its page; a run's box opens the Simulation page at that run. The boxes of the page shown are highlighted, and a red count marks the problems a page has. In a window too narrow for the whole map, it moves to the page you are on and shades the side that goes on; drag it sideways to see the rest.

**List** shows the pages as a numbered list in place of the map, and **Map** brings the map back. The choice is kept in this browser. The footer says which page of how many you are on.

## Explanations

The pages show their fields with little text by default: a field's explanation appears while you edit it, and of a set of options only the chosen one explains itself. Tick **Show explanations** above the map to see every explanation and the notes about each page. The choice is kept in this browser.

Whatever the choice, every setting explains itself in a tooltip: hold the pointer over a name with a dotted underline, or over an option, to read what it does. The workbench pages, the Connections page and the Domain Configuration page explain their settings the same way.

## Pages

The wizard shows only the pages the chosen steps need. Each step the campaign runs has a page of its own with its settings and the monitor after it.

| Page | Shown when | What it holds |
|------|------------|---------------|
| Steps | always | The campaign's name and description, the first and the last step |
| Input | always | What the first step starts from: catalog FECs and functional scenarios, scenes, or trajectories. A campaign that starts with the edge case generation takes none: its FECs come from the edge case generation |
| Domain | always | The cluster's domain configuration, or customized COLREGS constants, vessel types and obstacle types for this campaign only |
| Edge case generation | edge case generation is a step | The specification, one or several scopes, the maximum number of FECs, and the replicas, timeout and failure budget of the edge case generation |
| Scene generation | scene generation is a step | The monitor after scene generation, the replicas, timeout and failure budget of scene generation, and the low TCPA option |
| Trajectory generation | trajectory generation is a step | The trajectory generator and its parameters, the monitor after trajectory generation, and the replicas, timeout and failure budget of trajectory generation |
| Simulation | simulation is a step | The simulation runs: stack (the kinematic layer, ArduPilot on SITL or Gazebo, or the custom controller on Gazebo, each with replay, or with USV Navigation or MOOS-IvP on the own ship), environment, seed, repeats and monitor, and the replicas, timeout and failure budget shared by all runs |
| Resources | always | What the chosen steps need and the machines of the cluster that give it. There is nothing to set: a campaign uses every machine that can take jobs, also machines that join later, and each job goes to the first machine with a free slot for it. The page says whether the cluster can run the campaign at all |
| Policy | always | Retention, frames, the base seed and stop conditions |
| Review | always | The tasks and tries of each step, the generated YAML (config format 4, which lists a scope entry's FECs under `fecs`), the control node's check of it and the buttons that create the campaign |

A run's **Stack** field opens the catalog of the control node's stacks, with the same search, filters and grouping as the presets. It filters by simulation layer, control layer, own ship software, repeatability and what a run on the stack supports (wind, waves, early stop). A stack the control node cannot run stays listed with the reason, but cannot be picked. Picking another stack clears the values that belonged to the old one; picking the same stack again changes nothing.

## Steps

Choose **Start with** and **Stop after**. The steps in between run too, so the part is always consecutive: the edge case generation alone or with any steps after it, scene generation alone, scene generation and trajectory generation, scene generation through simulation, trajectory generation alone or with simulation, or simulation alone. A step that is not chosen hides its pages and writes nothing into the config.

The monitor after each step is chosen on the step's own page:

| Step | Monitor choice |
|------|----------------|
| Edge case generation | None: it has no monitor |
| Scene generation | No monitor, or the post hoc monitor, which judges each generated scene as a one-scene log (the initial situation) |
| Trajectory generation | No monitor, or the post hoc monitor, which judges the planned trajectories |
| Simulation | Set per run on the Simulation page: post hoc, live or none |

Changing the first step removes chosen input items that do not fit it, such as scenes when the campaign now starts with simulation.

## Edge case generation

This page is shown when the edge case generation is a step. It holds:

- **Metamodel and well-formedness constraints**: the specification editor, with **Load the default**, **Open file...** and an export, as on the [Edge Case Generation](./edge-case-generation) page. An empty editor starts from the control node's default, and a preset that leaves the specification out takes that default. Its **Text** and **Graph** switch shows the specification as a [metamodel graph](./edge-case-generation#text-or-graph); the choice is the same as on the workbench page.
- **Scopes**: how many objects of each class a model has, such as `TS = 2, StaticObstacle = 0`, checked as you type. **Add a scope** adds another one, up to 20, and **Remove** takes one out. Each scope runs on its own, and the campaign runs every FEC any of them finds, once. Two scopes with the same entries, in any order, are refused.
- **Max FECs**: each scope's edge case generation stops after this many; empty finds every FEC.
- **Replicas**, **Timeout** and **Failure budget** of the edge case generation: see [Replicas, tries and timeouts](#replicas-tries-and-timeouts). A replica is the same edge case generation task of a scope again with a different seed. It helps when the FEC cap or the timeout cuts an edge case generation short, as another seed can find other FECs. The FECs found until the timeout are kept.

How many FECs there are is known only once the edge case generation ran. The review therefore gives the planned tasks "per generated FEC" in place of a total, or says that the campaign ends with the list of FECs.

### How a campaign that generates edge cases runs

The campaign starts with one entry in its FEC list called `edge_case_generation`. It holds one edge case generation task per scope and replica, and these tasks may run on different machines. As soon as one of them completes, each FEC it found appears as `generated/<scope>.<replica>/<index>` (counted from 0) and runs through the later steps with the replicas of those steps, while the other edge case generations still run. A FEC that several scopes or replicas find is a FEC of each, and its scenes are generated again with the same seeds, so let the scopes not overlap. A campaign that only generates edge cases ends when its last edge case generation does. An edge case generation that finds nothing says why, and the campaign ends when none of them finds anything.

## Input

The Input page depends on the first step. A campaign that starts with the edge case generation has nothing to choose here: its FECs come from the edge case generation, with no catalog scope and no input.

### Scene generation

A functional equivalence class (FEC) is one functional scenario: a scenario of the control node's catalog, a file you add, or a FEC an edge case generation found.

- **Catalog FECs**: pick folders, patterns or FECs from the control node's catalog, in one or several scope entries.
- **Functional scenarios**: each becomes a FEC of its own named `scenario/<name>`, listed in one table. Give each a name without a slash; names must differ.
  - **Add scenario files**: your own functional scenario files (`.problem` files). Each file is uploaded to the control node when you pick it.
  - **Choose from Campaign History**: the FECs an edge case generation found, in a campaign or on the Edge Case Generation page. The selector lists the entries that ran the edge case generation with how many FECs each found; choose one, then add its FECs one by one, the page shown, or all of them. A FEC added twice, or with the same text as a scenario already chosen, is skipped. The campaign keeps the FEC's text; Campaign History does not link the new campaign to the entry the FECs came from.

Use either or both. Scope entries without FECs are ignored while there are functional scenarios.

How often each FEC is run is not set here: it is the number of replicas of the scene generation task, on the Scene generation page.

#### Seeds

The base seed on the Policy page is where the seeds start. Replica r of a FEC's first step runs with the base seed + r; an input item (a scene or trajectories a later start takes) also adds its number in the list. Replica j of a later step takes the seed of the task before it plus j x 100 (trajectory generation) or j x 10,000 (simulation), so replica 0 keeps that seed. A run can set its own seed on the Simulation page instead: replica 0 runs with it and each further replica counts up from it. A new try of a generation task takes a new seed derived from its task's seed; a new try of a run or a monitor keeps the seed. The same config and base seed give the same tasks again. The review repeats the base seed, and Campaign History shows it in the header of the entry.

### Trajectory generation and simulation

A campaign that starts with trajectory generation takes **scenes**. One that starts with simulation takes **trajectories**. Each item is the input of the tasks of the first step: with 2 replicas there, an item is run twice. Take them from Campaign History, from files, or both.

- **Choose from Campaign History**: opens a selector of its own. It lists the entries that ran the step whose outputs fit, newest first with **Show older entries** for the rest, and how many outputs each has (an entry with none cannot be chosen). Choose an entry, then a step of it (the scenes of scene generation, or the planned trajectories of trajectory generation and the recorded trajectories of a simulation run), then add outputs one by one, the outputs shown, or every output of the step (the first 1000 when there are more). Outputs the step dropped or found invalid cannot be added. **Done** closes the selector; the page lists what you chose. Each item keeps a link to its source, so Campaign History shows what the campaign was made from.
- **Add scene files** or **Add trajectory files**: the files must be JSON. Each file is uploaded to the control node when you pick it and keeps the file name as its source.

Items have a name you can change. Remove items from the chosen list at any time.

### Uploads expire

The control node keeps an uploaded file for 24 hours unless a campaign uses it. A campaign created with the file keeps it for as long as the campaign exists. The wizard shows how long each upload has left and reports an upload that expired, because a config that refers to a deleted file is refused. Upload the file again in that case. Outputs taken from Campaign History are kept by the control node with their entry and do not expire.

## Replicas, tries and timeouts

The pages of the edge case generation, scene generation, trajectory generation and simulation each have the same three fields. They apply to every task of the step.

| Field | Values | What it does |
|-------|--------|--------------|
| Replicas | 1 to 100, default 1 | How many times the step's task is run for each input it gets, each time with a different seed |
| Timeout | seconds | How long one try of a task may take |
| Failure budget | 0 to 20, default 2 | How many new tries a task gets after a try failed or timed out. The page says "up to n+1 tries" beside the box |

### Replicas

A task is one step applied to one input: the scene generation of one FEC, the trajectory generation of one scene, one run of one trajectory set, the edge case generation of one scope. A replica is the same task again with a different seed. Every replica goes on by itself, with tries of its own and its own tasks of the later steps, none waits for another, and replicas may run on different machines.

| Step | A replica is | Note |
|------|--------------|------|
| Edge case generation | The edge case generation of a scope again | A FEC found twice is a FEC of each replica |
| Scene generation | Another scene of the FEC | Each scene gets its own trajectory generation tasks |
| Trajectory generation | Another trajectory set of the scene | The straight generator draws no random numbers, so its replicas come out the same |
| Simulation | Another simulation of a run on a trajectory set | Where the seed does not change a stack's result, every replica gives the same one |

Replicas multiply along the chain. With 2 replicas of scene generation, 3 of trajectory generation, and two runs with 2 replicas each, a FEC gets 2 scene generation tasks, 6 trajectory generation tasks and 24 simulation tasks. The review and the campaign map show these numbers before the campaign is created.

A monitor judges each output once and would give the same result again, so it always has one replica; the pages show **Monitor replicas** fixed at 1 while the step has a monitor.

**Repeats** of a run are something else: a repeat simulates the same replica again with the same seed, to measure how repeatable a bounded stack is (its calibration). The Simulation page shows the repeats of the runs beside the replicas.

### Tries

A try that fails or times out starts over while the failure budget allows, each time with the same timeout. Generation steps (edge case generation, scenes, trajectories) take a new seed for each new try; runs, monitors and the calibration keep theirs. Every replica has a budget of its own. The post hoc monitor of a step and the calibration of the repeats get as many tries as their step, with timeouts of their own (**Monitor timeout**, **Calibration timeout**).

| Step | A try fails when | After the last try fails |
|------|------------------|--------------------------|
| Edge case generation | It fails or finds no FEC in time. One that ends because there is nothing to find is not tried again | The scope and replica give no FECs |
| Scene generation | It fails, times out or gives no valid scene | The scene goes no further and is not replaced; the other replicas go on |
| Trajectory generation | It fails, times out or gives no complete plan | The trajectory set goes no further and is not replaced; a campaign that ends with this step keeps the incomplete trajectories of the last try |
| Simulation | It fails or times out | The run is not replaced |

A FEC whose tasks all completed is complete. One that lost a task is partial: the tasks that completed keep their outputs and monitor results.

### Timeouts

| Step | What the timeout limits |
|------|-------------------------|
| Edge case generation | One try of the edge case generation of one scope. It then ends with the FECs found so far, which counts as a success |
| Scene generation | One try of the scene generator for one scene |
| Trajectory generation | One try for one scene. The search then stops and returns its best plan; a plan cut short is not complete |
| Simulation | One try of each run. Empty: each stack's own default, 600 s on the kinematic layer and 1800 s on ArduPilot SITL and Gazebo |

## Policy

| Field | What it does |
|-------|--------------|
| Retention | What the control node keeps of each task once it has its monitor result summaries: everything, failures only, or the monitor result summaries only |
| Monitor frames | Stores the frames the COLREGS monitor computed for every run. They take much disk space; without them a recorded run's frames are computed again when it is opened |
| Base seed | Where the seeds start, see [Seeds](#seeds) |
| Max tasks of the first step | The campaign starts no new task of its first step once this many were started, counted over all FECs. The later tasks that follow from those started still run |
| Most failed monitor result summaries | The campaign drains once this many monitor result summaries failed, over every monitored step |
| Longest run | The campaign drains once it has run this many seconds |

The stop conditions are optional, and the first one reached ends the campaign. A campaign that drains starts nothing new and lets the running tasks finish.

## Review and create

The review's **Tasks and tries** table has one row per step: its replicas, the tasks planned per FEC, the tries and the timeout of each try, with the monitor's and the calibration's timeouts in the same cell. The control node refuses a config that plans more than 10,000 tasks for one FEC.

The review step checks the config on the control node as soon as it is complete and has stopped changing. Reasons the control node gives are listed with the page and the entry they belong to, such as a functional scenario or an input item that no longer exists on the control node. **Create paused** stores the campaign without starting it. **Create and start** also needs a usable machine for every job the steps need; the Resources page lists what is missing. The campaign appears in Campaign History with the kind campaign and the origin wizard.

A draft saved by an earlier version of the wizard opens as a campaign with all three steps, on the Input page in place of the former Scope page. Drafts and loaded configs from before replicas had a quota per scope entry or scenario. Their quota becomes the replicas of scene generation, the largest when they differ, and the review says so. Their single edge case generation scope becomes the first of the scopes, and the case limit becomes the limit on tasks of the first step.
