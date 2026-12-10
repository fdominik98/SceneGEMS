---
sidebar_position: 19
title: Campaign History
---

# Campaign History

Campaign History lists every entry of the selected cluster, ongoing and finished: the campaigns made in the wizard or on the command line, and every run of the workbench (edge case generation, scene generation, trajectory generation, simulation). Each entry runs one or more consecutive steps of the chain edge case generation, scene generation, trajectory generation, simulation. The page shows what each step made, what its monitor found and how the work went, and every output can be opened on the workbench page of its subsystem. It took in the former Results page.

## Tasks

An entry works in **tasks**. A task is one replica of one step for one FEC (functional equivalence class): a scene to generate, a trajectory set to plan, a run to simulate. The tasks of a FEC form a tree: a scene task that succeeds starts the trajectory tasks of its scene, and a trajectory task that succeeds starts the simulation tasks of its trajectories, as many as the step's replicas ask for (see [the campaign wizard](./campaign-wizard.md)).

A task is named by its path in that tree, counted from 1:

| Path | Meaning |
|------|---------|
| `3` | Scene replica 3 of the FEC |
| `3 / 1` | Trajectory replica 1 of scene 3 |
| `3 / 1 / run 2` | Run 2 on the trajectories of `3 / 1` |
| `3 / 1 / run 2, replica 4` | Replica 4 of that run |
| `scope 1, replica 2` | An edge case generation task: replica 2 of scope 1 |

A task that fails, times out or gives no usable result starts over with a new **try**, up to the step's failure budget. A task whose last try fails ends **failed** (a job failed) or **dropped** (the step gave no output a later step can use), and its children are never started.

## The list

Each row shows:

| Column | Description |
|--------|-------------|
| Entry | The name, the kind (campaign or workbench run) and, for a campaign, where it was made (the wizard or the command line). A workbench run comes from the page of the step its **Steps** column names, so the row does not repeat it; the kind's tooltip has it. An entry an earlier release recorded from a live session on the control node says "live session", and entries made before Campaign History existed say "not recorded" |
| Steps | The steps the entry runs: one step by its name, more as the stretch of the chain they cover ("Scene generation to simulation"); the tooltip lists them |
| State | Created, running, paused, draining, stalled, stopped or completed, with what it is asked to become when that differs |
| Tasks and results | Tasks by state, and the monitor result summaries of the last step a monitor judged (the earlier steps' are in the tooltip) |
| Created | When the entry was made, in your local time to the minute (the tooltip has the seconds). Every page writes a time the same way: `2026-11-12 13:08` |

Filter the list by kind, by state, by step and by a part of the name. The kind, state and name filters are applied by the control node; the step filter narrows the page that is shown. The list follows the control node's live channel (the badge says **live**); when the channel does not deliver, it is read every 4 seconds (**polling**).

**New campaign** opens the Campaigns page.

### Deleting an entry

**Delete** on a finished entry (stopped or completed) asks for a confirmation, then removes the entry with its tasks and outputs. Outputs another entry took as its input stay; that entry's link then reads "a deleted entry". A running entry cannot be deleted: stop it first.

## An entry

Clicking a row opens the entry:

- **Header**: the name, the kind, the state, the steps, how long it ran and, when it took its input from other entries, links to them. **Export...** downloads the entry, see below; **Load the config** (campaigns only) starts a new campaign from its config, see below; **Delete** removes a finished entry.
- **Controls** (campaigns only): the controls that apply to the campaign now, each with what it does: Pause, Drain and Stop while it runs, Resume and Stop while it is paused or draining, Start before it started. A finished campaign has none, so the bar is not shown. A stop is confirmed and cannot be undone.
- **Tiles**: for each step the complete tasks against the planned ones, with the tasks queued or running, waiting, dropped or failed, cancelled and not reached. A task that has started is **queued or running**: its job waits for a free slot or runs in one, so there can be more of them than slots. A task is **waiting** while it is planned and has not started: its parent has not finished yet, or it is a task of the first step and enough tasks of that step are queued already. A task is **not reached** when it never starts, because its parent did not succeed or because its FEC or the campaign ended first. Beside them are the FECs by how they ended (complete, partial, abandoned, still open) and the monitor results (passed and failed).

The rest of the page are sections that all look and work the same. A click on a section's row opens or closes it, the row says in a few words what is in it, and the browser remembers what is open for every entry. Only **Tasks per step** is open at first. A section reads its data when it is opened.

- **Tasks per step**: a tab per executed step with the step's tasks, see below.
- **Why tasks did not complete**: shown when tasks were dropped or failed. It groups them by the stage they stopped at and the reason they share, the most frequent first, so one line says what many rows of the tables say one by one: "12 failed in trajectory generation" with the error, "8 dropped in scene generation" because no valid scene was found. **Open a task** shows one task of the reason with its tries and their logs. It reads at most 200 dropped and 200 failed tasks.
- **Analytics** (campaigns only): figures per step and rule, see below.
- **Coverage per FEC** (campaigns only): each FEC with its state, its complete tasks against the planned ones, and per step the tasks complete of planned, queued or running, waiting, lost and not reached, then the monitor results per run. A FEC is **complete** when every planned task completed, **partial** when every task ended and some were lost, and **abandoned** when the campaign was stopped before its tasks ended. A campaign that generates edge cases lists the FECs it found as `generated/<index>`; its edge case generation tasks are in their tile and tab.
- **Machine use**: the CPU, the memory, the disk and the slots of the worker nodes over the entry's run, with a play head. **Measure** chooses the figure, which has a diagram per worker node and is saved like the figures of the analytics (see there); **Save all** saves those of every measure. A click in a diagram moves the play head, Ctrl and the wheel zoom into the time, a drag moves through it, and a double click or **Show the whole run** shows all of it. A file shows the stretch of time that is shown, without the play head.
- **Activity log**: the entry's events.
- **Config and entry details**: who made the entry, its input, the base seed, the id, the times and the runs, then its config versions as YAML.

### The tasks of a step

The tab of a step starts with one line of findings: how many tasks were retried and how many tries they took in all, how long a try runs (the median, and the time nine of ten tries stay within), and what the monitor found (passed, failed, not monitored). Under it are the rules that failed most. A click on a failed rule adds "that vessel failed this rule" to the rule filter (any vessel for a rule of a pair); a second click takes it out again.

The filter bar narrows the table by state and by monitor result (passed, failed, not monitored, none yet), keeps only the retried tasks, and sorts by task, runtime, tries, first failure or monitor result, ascending or descending. On a monitored step, **Rule filter** opens a dialog that narrows the table by which vessel failed or passed which rules. Its quick picks cover the usual questions: the own ship failed, a target ship failed, the own ship did not fail, only target ships failed, only the own ship failed, a pairwise rule failed, a maneuvering rule failed. Each pick fills in conditions you can change. A condition names a vessel (the own ship, any target ship, any vessel, or one vessel such as ts2), an outcome (failed, did not fail, passed) and the rules: any rule, a pairwise rule (an encounter of two vessels), a maneuvering rule (a vessel's own maneuver) or rules you pick. Picked rules are listed once over every vessel, grouped into pairwise, maneuvering and other rules, each with how many tasks failed it per vessel. With several conditions the table keeps the tasks that meet **every condition** or **one of the conditions**. A rule of the encounter as a whole, such as passing at a safe distance, counts for both of its vessels; passed means the monitor judged the rule and it never failed; only tasks whose monitor result passed or failed meet a condition. The line under the filter bar says the filter in words, and in each task's monitor result summary the failed rules it looks for come first and stand out. The control node applies filters and order, so they work over every page. **Show all** clears them. A control node from before the rule filter ignores it: the table then says so above the tasks.

The table shows 20 tasks a page:

| Column | Description |
|--------|-------------|
| FEC | The FEC of the task: a catalog FEC by its name with its folder under it, a generated FEC as "FEC 3", a scenario given as content, or the input item of an entry that started at a later step |
| Task | The task's path, a link to the task's own view. A simulation task whose run was repeated says how many repeats it has |
| Seed | The seed the task was planned with. The tooltip has the seed of its newest try when that differs |
| State | In progress, complete, dropped, failed or cancelled, with the reason, and flags for what is off: **not valid** (the step gave no usable output), **incomplete** (the best trajectory set the planner found: it ends early or still fails a COLREGS rule), **N tries** (the step's job started over), **sensitive** (a repeat of the run may be judged the other way) and **stopped early** (the live monitor ended the run) |
| Tries | How many tries of the step's own job exist |
| Runtime | From the first start to the last end of the task's own jobs. The tooltip has what the worker nodes spent on all its jobs |
| Monitor result summary | Only for a step with a monitor configured: whether the monitor passed or failed the output and, per vessel pair, the scenario type, each vessel's role (give-way or stand-on) and the rules that failed. Pairs that never met in an encounter are only counted, and a list longer than three failed rules is cut short: the task's view has them all. The monitor judges the first repeat of a simulated run; the other repeats measure how repeatable the stack is |
| Input from | The task of another entry the input came from (a link), the uploaded file, or "a deleted entry". The column is left out when no task of the page names a source |

**Open in workbench** loads the output on its page: a scene on Scene Generation, a trajectory set on Trajectory Generation, a simulated run on Simulation. A run is shown at once as its state log recorded it; the monitor's judgment of it is a job on a worker node that takes a while, and the page says how far it is and adds the judgment when it is there. A task still working on the step shows **Watch live** instead, which opens the page following the running job.

### Analytics

The analytics draw the whole campaign, aggregated over all its tasks, runs and monitor results rather than a page of them. Bars count or share out what is in which state (the number in a part of a bar is how many), lines and areas follow a share or a count, a violin shows how a measure is spread (its width is the share of values there, the white dot is the median, the bar the middle half, and a group of few values shows every value as a dot), a dot is one run, and a map has a value per row and column as the strength of one color. A state has the same color in every figure, and gray is for what never was: tasks that were cancelled, wait or are not reached. The tabs are the views, and each view puts its figures in sections of what they show. A row of links over the figures names the sections with how many figures each has, and a click on one scrolls to it.

| View, section | Figures |
|------|---------|
| **Overview**: tasks by state | The planned tasks by state, of all steps together, of each step and of each group of FECs, and why tasks did not complete |
| **Overview**: FECs | The complete tasks of every FEC in every step as a map, and the FECs of each group by state |
| **Overview**: monitor results | What the monitor found in the outputs of each step, and how many of them are valid scenarios (no target ship failed a rule) and in how many of those the own ship failed a rule |
| **Overview**: progress over time | All tasks over time by what had become of them, the complete tasks through the steps and over time, and how many completed in each interval |
| **Overview**: time per step, worker nodes | The wall time of the run and of each step (before the first task of the step started a job, while some task of it ran and while none did, up to the end of its last task), the worker node time per task and the total of each step, with the part spent on tasks that did not complete, and, when the control node kept the machine use, the jobs of each worker node and the running jobs and the CPU in use over time |
| **A step**: outcome of the tasks, monitor results | How the tasks ended, the share that completed and that completed on their first try, how many tries they took, and what the monitor found; in the simulation, whose rules failed in the runs, the failed rules per run of the own ship and of the target ships, and the share of runs without a failed rule |
| **A step**: vessels | The own ships beside the target ships, by group of FECs: the speed of each vessel at the start of its scene, planned trajectory or simulated run, its length, breadth and draft, its mass and its speed against its length, and how many vessels there are of each type (and of each kind of steering, when they turn in more than one way) |
| **A step**: encounter at the start | Of the target ships at the start: their distance to the own ship, their closest point of approach (DCPA and TCPA, both vessels holding their course and speed) and their relative bearing and course |
| **Trajectory generation**, **Simulation**: motion through time | The change of speed and of course of each vessel since its start through time (the line is the median of the vessels, the pale band their middle half, and the lines end when nine in ten of the trajectories or runs have ended), the largest change of speed and of course of each vessel, and how long the trajectories or runs are |
| **Trajectory generation**, **Simulation**: approach to the own ship | The distance of the target ships to the own ship through time by group of FECs, the closest distance each reached and when |
| **A step**: run time, worker node time | The worker node time per task and the share that was complete within a time; in the simulation, the wall time and the real-time factor per run and the wall time of every run against the time it simulated |
| **Rules** | Valid scenarios (with only the valid scenarios chosen: the share of the outputs of each group that are valid, and how often each rule failed in the valid outputs against in the others), failures (the share of the outputs with a failed rule, of all FECs and by group, and the failed rules per output), each rule (the share in which each rule failed, each rule by group of FECs, also as a map, and which rules fail together) and when rules fail (the time of each rule's first failure and the share with a failure by a time of the scenario) |

The vessels are read from the outputs of the complete tasks: the scenes of the scene generation (at most 1000), the planned trajectories of the trajectory generation and the state logs of the simulated runs (at most 200 each), an even pick of them beyond. Each is read once and kept while the page is open. The line above the figures says how many were read. The runs of one plan start from one scene, so the vessels at the start count it once; the figures through time draw a diagram per run of the config.

**Group FECs by** chooses what the figures compare: the number of vessels of the FEC, the encounter types it contains (a FEC counts for every type it contains) or the role of the own ship in it. The encounter types come from the monitor results, or from the FEC's text where no output of it was monitored; the line under the choices spells out their abbreviations and says how many FECs could not be grouped. Where the campaign has several runs, the simulation and rule figures draw one series per run, so for example Gazebo stands beside the kinematic simulator. On **Rules**, **Step** chooses whose monitor results are drawn (the last monitored step at first) and **Rules of** keeps the rules of the own ship or of the target ships; a rule of an encounter as a whole counts for both of its vessels. **Scenarios** set to **Valid only** counts only the valid scenarios, the outputs in which no target ship failed a rule: with **Rules of** set to the own ship, the figures show how the own ship did where the target ships kept to the rules. A rule of an encounter of the own ship counts for the own ship there, so it does not make an output invalid. The choice is not offered for the target ships, whose rules never fail in a valid scenario. **Rules** opens the list of the rules that failed in the step's monitor results, each with how many outputs it failed in for the vessels chosen: a rule ticked off counts in no figure of the view and in none of its totals, and does not make a scenario invalid either. The list is applied as it changes, the line under the choices names the rules left out, and figures of some of the rules are saved under names of their own. The rules left out are remembered for every campaign.

The pointer over a figure shows the numbers under it, and **Table** shows them all. **SVG**, **Paper SVG**, **PDF** and **PNG** on a figure save it in that format, and **Save all** saves every figure of the view in all four formats as a ZIP archive with a folder per format. A saved figure has a fixed width (half a page, or a full page for a wide figure), the colors of light mode on white and no title, so it goes into a paper or a slide as it is. The PDF embeds its font and its text can be selected; the PNG has four pixels per point of the figure.

A figure of several diagrams, such as **Failed rules by group** with one per rule, has a choice beside its buttons. **All diagrams in one** saves them in one file. A single diagram from the list is shown on its own, and **Table** and the files are of it alone. **Each diagram as a file** makes the buttons save a ZIP archive with a file per diagram in their format. A diagram on its own keeps its title, the legend and the value axis of the whole figure, so several can be put side by side.

The choice next to it is the grid the diagrams are in, for example **2 columns, 5 rows**, on the page and in the files. **Automatic grid** puts as many beside each other as fit. One column makes a file half a page wide, unless the diagrams have names down their left. More columns than fit a page make a wider file, and the console shows the figure smaller. The browser remembers the grid of each figure for every campaign, and the machine use has one for all its measures.

**Paper SVG** is the figure set for a paper: Times New Roman, larger text (16 px, the values of the axes 14 px, at a width of 430 px for a column or 720 px for the page), little room around the plot, one value axis for panels beside each other, no background, and the vessels in lower case (own ship, target ships, any vessel). Its text stays text, so it can be changed in Inkscape; a computer without Times New Roman shows Times or Liberation Serif, which are as wide. Its file is named `<figure>_paper.svg`.

### One task

A click on a task's path opens its view. **Back to the entry** returns to the entry.

- **Header**: the FEC, the step and the path, the state, **Open in workbench**, and the task's parents from the first step on, each a link to its own view. A dropped or failed task says why.

Below are sections like those of the entry:

- **Tries**: one line for each try of each of the task's jobs (the step's own job, and the monitor's when the step is monitored): the stage, the try, when it started, how long it ran, how it ended with the reason, the worker node, the try's seed and its time limit. **Log** shows the last lines the control node kept for the job; it keeps 200 lines in memory, so a restart of the control node clears them.
- **Monitor result**: whether the task passed, the monitor, the time of the first failure, and a table of every rule per vessel pair with when it first failed or passed, failed rules first.
- **Outputs**: the task's scene or trajectory data, or for a simulation task each repeat's run record with its stack, seed, steps, worker node and durations and its artifacts (state log first). Every file has a **Download** button.
- **Children**: the tasks of the next step that this task started, by state, each a link.
- **Task details**: the FEC's id, the seed, the task's id, the config version, the times and where its input came from.

### The edge case generation tab

The tab of the edge case generation has two tables. The first lists the **edge case generation tasks**, one per scope and replica, with the seed, the state and why the task stopped (its scope was exhausted, or it reached its limit of FECs or its time limit), its tries, its runtime and how many FECs it found. The second lists the **FECs found** as the tasks complete; **Found by** names the task. A FEC that several tasks found is a FEC of each. Entries from before December 2026 merged them: there it is one FEC, and **Found by** names every task that found it.

**Open in workbench** on a task shows that edge case generation on the Edge Case Generation page; on a FEC it shows the edge case generation of the task that found it, with the FEC selected. **To scene generation** puts the FEC's text into the Scene Generation page's editor under its label, such as `generated/0.0/00003`. The step has no monitor, so there are no findings.

### Exporting an entry

**Export...** in the header downloads the entry as a ZIP archive. The browser saves it as it arrives, so a large archive never has to fit into memory. The archive always holds:

| File | Content |
|------|---------|
| `config.yaml`, `config_v<n>.yaml` | The config the entry runs with, and every earlier version |
| `summary.md` | The entry in words: steps, state, times, tasks per step, monitor results |
| `fecs.csv` | A row per FEC with its state and its tasks per step |
| `tasks.csv` | A row per task: FEC, step, path, parent, seed, state, reason, tries, runtime, monitor result |
| `tries.csv` | A row each time a worker node took up a try of a job: stage, try, outcome, reason, worker node, start, end, seed, time limit |
| `run_records.csv` | A row per simulated run and repeat |
| `monitor_results.csv`, `rule_outcomes.csv` | A row per monitor result, and a row per rule and vessel pair of each |
| `events.csv` | The activity log |

Tick **With the outputs** to add every scene, trajectory set and run artifact under `outputs/<FEC>/<task path>/` (a run's repeats under `repeat_<n>/`), with `outputs.csv` listing them. The dialog says how many outputs that is and how large they are as stored. The outputs are gzip files as the control node keeps them. An entry that still runs exports what exists at that moment.

### Loading a campaign's config into the wizard

**Load the config** in a campaign's header puts the config the campaign runs with into the [campaign wizard](./campaign-wizard.md) as its draft and opens the Campaigns page, to run the campaign again or to adjust it first. The wizard asks before it replaces a draft that has entries, and says above its pages which campaign and config version the draft came from. To start from an earlier version, choose it under **Config and entry details** and use **Load version N into the wizard** there. Nothing changes in the entry itself: creating the draft makes a new campaign.

The draft holds what the config says, written the way the wizard writes it:

- The input comes along: uploaded scenario files and the scenes or trajectories picked from other entries. The control node keeps those files for as long as an entry uses them; when an entry they came from was deleted, the Review page reports the item.
- Domain contents equal to the cluster's domain configuration become "the cluster's configuration", so a later change of the cluster's configuration applies. Contents that differ stay the campaign's own.
- The new campaign uses every machine of the cluster, with the queue caps sized to the cluster as it is now. The wizard has no setting for machines, labels or priority; when the loaded config named any, the notice says so.
- A run whose stack this control node does not offer needs another stack on the Simulation page; the notice counts such runs.
- A config of an earlier format had a quota of cases per FEC: it becomes the replicas of the scene generation step.

The button waits for the control node's stack catalog and domain configuration, which it needs to read the config. Workbench runs have no such button: run them again on their workbench page.

## Entries of an older control node

A control node of before tasks counts cases against a quota per FEC. Its entries show one tile with the complete cases of the quota, and the coverage has the lost cases and those in flight instead of columns per step. Its task tables cannot be read: update the control node to browse them.
