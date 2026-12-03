---
sidebar_position: 18
title: Campaigns
---

# Campaigns

The Campaigns page defines a campaign and starts it on the selected cluster. Following, controlling and deleting campaigns happens in [Campaign History](./campaign-history.md), which the page opens with **Open Campaign History**.

## The wizard

The wizard builds the campaign config step by step: the steps of the chain the campaign runs (edge case generation, scene generation, trajectory generation, simulation) and their monitors, the input (none when the campaign generates edge cases), the domain, the trajectory generator, the runs, the resources and the policy. The review step checks the config on the control node before the campaign is created. What you enter is kept in this browser until the campaign is created or you discard it.

Once created, the campaign opens in Campaign History, where it can be started (unless it was started on creation) and followed.

## What a campaign runs

For every FEC (functional equivalence class) a campaign runs a tree of tasks. A task is one replica of one step: each step has a number of **replicas**, so with 2 scene replicas, 2 trajectory replicas and one run a FEC gets 2 scenes, 4 trajectory sets and 4 runs. A replica is the same work with another seed, not another machine. A task starts the tasks of the next step only when it succeeded; a task that fails starts over as a new try, within the step's failure budget, and when its last try fails its branch of the tree ends there.

A FEC ends **complete** when every planned task completed, **partial** when all its tasks ended and some were lost, and **abandoned** when the campaign was stopped first. The campaign completes when every FEC has ended.

| Wizard action | What it does |
|---------------|--------------|
| Create paused | Creates the campaign; it holds its jobs until you start it in Campaign History |
| Create and start | Creates the campaign and starts it at once (off while no machine offers a job type it needs) |
| Close, keep the draft | Leaves the wizard for Campaign History; the draft waits in this browser |
| Discard the draft | Forgets everything entered in the wizard |
