---
title: Edge case generation MQTT API
sidebar_label: Edge case generation
---

# Edge case generation subsystem

Finds every functional equivalence class (FEC) of a specification within a scope, with the Refinery model generator. A request is one task: the whole edge case generation, which cannot be split. Different requests run side by side, as many as the pool has places.

| Property | Value |
|----------|-------|
| Name | `edge-case-generation-subsystem`, on a worker node `edge-case-generation-subsystem-<n>` |
| Base topic | `<root>/service/virtual/real/<name>` |
| Task | `generate-edge-cases` |
| Signals | `cancel` |
| Streams | `edge_cases` |

The heartbeat, the declarations, the command envelope and the task states are in [Subsystem channels](./subsystem-channels).

## Channels

| Operation | Topic | Message |
|-----------|-------|---------|
| SUB | `<base>/exec/command` | [generate-edge-cases](#generate-edge-cases) |
| PUB | `<base>/exec/feedback` | [Edge case generation progress](#edge-case-generation-progress) |
| PUB | `<base>/sensor/edge_cases` | [Edge cases](#edge-cases) |

## generate-edge-cases

**SUB** `<base>/exec/command`

The fields of `task.params`, next to `request-id` and `seed`. The seed is the generator's random seed: it fixes the order the FECs are found in.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `problem` | string | yes | Refinery source: the specification, and the scope when `scopes` does not give it. Not empty. |
| `scopes` | string[] | no | Scope entries in the generator's form, such as `TS=2` or `TS=1..3` |
| `scope-overrides` | string[] | no | Entries that replace the problem's scope of the same class |
| `max-models` | integer | no | The most FECs to generate, at least 1. Every FEC when left out. |
| `timeout` | number | no | The generation's time limit in seconds, above 0. None when left out. |
| `load-timeout` | number | no | Seconds the generator may take to load the problem, above 0. 120 when left out. |
| `state-coder-depth` | integer | no | Neighbourhood depth for telling models apart, at least 1. Refinery's default when left out. |
| `status-interval` | number | no | Seconds between two progress messages, above 0. 1 when left out. |

A field that is not in this table is refused, as the generator itself would refuse it, so a misspelled limit is never ignored.

```json
{
  "stamp": 1794650475.108,
  "task_sender": "pool_client",
  "task-uuid": "1a2b3c4d-5e6f-4789-9abc-def012345678",
  "command": "start-task",
  "execution-unit": "edge-case-generation-subsystem-1",
  "task": {
    "name": "generate-edge-cases",
    "params": {
      "problem": "class Vessel { ... }",
      "scopes": ["TS=2", "StaticObstacle=0"],
      "scope-overrides": [],
      "timeout": 600,
      "load-timeout": 120,
      "status-interval": 1,
      "request-id": "job-51aa0c3d-1",
      "seed": 7
    }
  }
}
```

## Edge case generation progress

**PUB** `<base>/exec/feedback`

One message per status interval while the generator works. `detail` holds the generator's other status fields.

| Field | Type | Description |
|-------|------|-------------|
| `message` | string | The generator's status line |
| `progress` | number or null | The fraction done, when the generator knows it |
| `detail.phase` | string | Where the generator is, such as `loading`, `generating` or `finished` |
| `detail.models_found` | integer | How many FECs it found so far |

## Edge cases

**PUB** `<base>/sensor/edge_cases`

One message per task, at its end. A generator error is a result and not a failed task: a specification that does not parse fails the same way at every attempt, and the requester has to hear that. A generator that ends without a result (killed, out of memory, past its limits) fails the task instead.

| Field | Type | Description |
|-------|------|-------------|
| `edge-cases` | object or null | The generated FECs; null when the generator could not generate the FECs |
| `edge-cases.functional_scenarios` | string[] | The FECs in the order they were found, each as the source of a functional scenario with the catalog's object names (`os`, `ts1`, `obst1`) |
| `edge-cases.fecs` | object[] | Per FEC its `index`, `vessel_count` and `obstacle_count` |
| `edge-cases.stop_reason` | string | Why the generation ended, such as `exhausted` or `cap_reached` |
| `edge-cases.complete` | boolean | Whether every FEC of the scope was found |
| `edge-cases.models_found` | integer | How many FECs were found |
| `edge-cases.max_models` | integer or null | The cap of the request |
| `edge-cases.random_seed` | integer | The seed the generator used |
| `edge-cases.elapsed_s` | number | The generation's time in seconds |
| `edge-cases.message` | string or null | The generator's closing message |
| `error` | string or null | Why the generator could not generate the FECs: a specification that does not parse, a bad scope |
| `retryable` | boolean | Whether another attempt could end differently |
| `final` | boolean | Always true |

```json
{
  "stamp": 1794650512.77,
  "task_sender": "edge-case-generation-subsystem-1",
  "task-uuid": "1a2b3c4d-5e6f-4789-9abc-def012345678",
  "request-id": "job-51aa0c3d-1",
  "edge-cases": {
    "stop_reason": "exhausted",
    "complete": true,
    "models_found": 2,
    "max_models": null,
    "random_seed": 7,
    "elapsed_s": 1.5,
    "message": null,
    "fecs": [
      {"index": 0, "vessel_count": 3, "obstacle_count": 0},
      {"index": 1, "vessel_count": 3, "obstacle_count": 0}
    ],
    "functional_scenarios": ["...", "..."]
  },
  "error": null,
  "retryable": false,
  "final": true
}
```

A cancelled edge case generation ends its generator at once and publishes nothing on the stream.
