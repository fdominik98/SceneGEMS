"""The classes of a campaign's input: functional scenarios given as content, and items.

A functional scenario given as content is a class of its own with id scenario/<name>, its
content pinned by its reference's hash. An item (a scene for trajectory generation,
trajectories for simulation) is a class with id item/<index>, the index of the item in
input.items, its content hash the item's sha256. A class's replicas are the root tasks it
starts (class_replicas): the first step's replicas from config format 4 on
(CampaignConfig.first_step_replicas), before it the entry's quota (an item's 1), as a stored
campaign reads as a chain. A class replaces no task (a failed job starts over as a new try of its
task instead, from config format 4 on). The vessel and obstacle counts are read from the content:
from the instances a functional scenario declares, or from the actors of the item's (initial)
scene.

The content comes from the artifact store; these functions take it as bytes.

A campaign that generates edge cases starts with one class edge_case_generation: the
edge case generation itself, one task per scope and replica (its replicas are the section's, per scope),
pinned by the hash of its specification and of every scope it takes (edge_case_generations_hash; the
one scope before format 4). Once one of its tasks is complete, each FEC the task found becomes a
class generated/<scope>.<replica>/<index> (the task's path and the FEC's index in its result, five
digits; generated_fecs), its content hash the sha256 of its functional scenario artifact, with the
replicas of the step after the edge case generation from format 4 on and the quota of the config's
edge_case_generation section before (generated_replicas), and the edge case generation task that found
it (found_by). A FEC several tasks found is a class of each. Campaigns from before 2026-12 have
classes generated/<index> instead, merged over their tasks.
"""

import json
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple, Union

from scenegems_tool.assurance.campaign.campaign_config import ITEM_CLASS_PREFIX, CampaignConfig, CampaignStep, EdgeCaseGenerationConfig, FunctionalScenarioInput, InputItem
from scenegems_tool.assurance.campaign.class_catalog import count_instances
from scenegems_tool.cluster.protocol.artifacts import json_pointer
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID, GENERATED_CLASS_PREFIX, ClassSpec
from scenegems_tool.subsystems.edge_case_generation.edge_cases import edge_case_generations_hash

SCENARIO_CLASS_PREFIX = "scenario/"
SCENE_KEYS = ("best_scene", "scene", "initial_scene")  # where a document keeps its scene (EvaluationData uses best_scene)


class InputContentError(ValueError):
    """An input's content is not what its kind promises."""


def scenario_class_id(name: str) -> str:
    return f"{SCENARIO_CLASS_PREFIX}{name}"


def item_class_id(index: int) -> str:
    return f"{ITEM_CLASS_PREFIX}{index}"


def generated_class_id(scope_index: int, replica_index: int, index: int) -> str:
    """The class of the FEC an edge case generation task found at index: generated/0.1/00012 for replica 1 of scope 0."""
    return f"{GENERATED_CLASS_PREFIX}{scope_index}.{replica_index}/{index:05d}"


def is_generated_class(class_id: str) -> bool:
    return class_id.startswith(GENERATED_CLASS_PREFIX)


def edge_case_generation_class_spec(section: EdgeCaseGenerationConfig) -> ClassSpec:
    """The class of the edge case generation itself: the section's replicas per scope (1 before format 4), pinned by every scope it takes."""
    content_hash = edge_case_generations_hash(section.specification, section.scopes_in_order)
    return ClassSpec(class_id=EDGE_CASE_GENERATION_CLASS_ID, content_hash=content_hash, vessel_count=0, obstacle_count=0, replicas=int(section.replicas))


def generated_replicas(config: CampaignConfig) -> int:
    """The root tasks a generated FEC starts: the replicas of the step after the edge case generation from format 4 on, the section's quota before (1 when the campaign only generates edge cases)."""
    section = config.edge_case_generation
    if not config.has_step_tries:
        return section.quota if section is not None and section.quota is not None else 1
    later = [step for step in config.steps if step != CampaignStep.EDGE_CASE_GENERATION]
    return config.replicas_of(later[0]) if later else 1


def generated_class_spec(
    scope_index: int, replica_index: int, index: int, sha256: str, vessel_count: int, obstacle_count: int, replicas: int, found_by: Optional[Sequence[Dict[str, Any]]] = None
) -> ClassSpec:
    """The class of a generated FEC, pinned by its functional scenario artifact, with its replicas (generated_replicas) and the edge case generation task that found it."""
    return ClassSpec(
        class_id=generated_class_id(scope_index, replica_index, index),
        content_hash=sha256,
        vessel_count=vessel_count,
        obstacle_count=obstacle_count,
        replicas=replicas,
        found_by=None if found_by is None else tuple(dict(entry) for entry in found_by),
    )


def class_replicas(config: CampaignConfig, quota: Optional[int]) -> int:
    """The replicas (root tasks) of a class of the config: the first step's replicas from format 4 on, the entry's quota (an item's 1) before."""
    replicas = config.first_step_replicas
    if replicas is not None:
        return replicas
    if quota is None:
        raise ValueError("a class needs a quota before format 4")  # the config refuses an entry without one
    return quota


def input_of_class(config: CampaignConfig, class_id: str) -> Optional[Union[FunctionalScenarioInput, InputItem]]:
    """The functional scenario or item a class of the config stands for; None for a catalog class."""
    if class_id.startswith(SCENARIO_CLASS_PREFIX):
        name = class_id[len(SCENARIO_CLASS_PREFIX) :]
        return next((scenario for scenario in config.input.functional_scenarios if scenario.name == name), None)
    if class_id.startswith(ITEM_CLASS_PREFIX):
        index = class_id[len(ITEM_CLASS_PREFIX) :]
        if index.isdigit() and int(index) < len(config.input.items):
            return config.input.items[int(index)]
    return None


def input_source_of(item: InputItem) -> Dict[str, Any]:
    """An item's source as a root task stores it (campaign_task.input_source): {campaign_id, task_id, step} ({campaign_id, case_id, step} before format 4) or {file}."""
    return item.source.model_dump(mode="json", exclude_none=True)


def _text(content: bytes) -> str:
    try:
        return content.decode("utf-8").replace("\r\n", "\n")
    except UnicodeDecodeError as error:
        raise InputContentError(f"not UTF-8 text ({error})") from error


def _document(content: bytes, pointer: Optional[str]) -> Any:
    try:
        document = json.loads(_text(content))
    except json.JSONDecodeError as error:
        raise InputContentError(f"not JSON ({error.msg})") from error
    try:
        return json_pointer(document, pointer)
    except (KeyError, IndexError, ValueError) as error:
        raise InputContentError(f"the pointer {pointer} names nothing in the document") from error


def _scene_of(document: Any) -> Mapping[str, Any]:
    """The (initial) scene of a scene, EvaluationData, Trajectories or TrajectoryData document."""
    if isinstance(document, Mapping):
        if isinstance(document.get("_data"), list):
            return document
        for key in SCENE_KEYS:
            if isinstance(document.get(key), Mapping):
                return _scene_of(document[key])
        if isinstance(document.get("trajectories"), Mapping):
            return _scene_of(document["trajectories"])
        scenes = document.get("scene_list")
        if isinstance(scenes, list) and scenes:
            return _scene_of(scenes[0])
    raise InputContentError("no scene in the document (expected a scene, EvaluationData, trajectories or trajectory data)")


def scene_counts(document: Any) -> Tuple[int, int]:
    """(vessels, static obstacles) among the actors of the document's (initial) scene."""
    vessels = obstacles = 0
    for entry in _scene_of(document)["_data"]:
        actor = entry[0] if isinstance(entry, (list, tuple)) and entry else None
        if not isinstance(actor, Mapping) or "is_vessel" not in actor:
            raise InputContentError("a scene actor without is_vessel")
        if actor["is_vessel"]:
            vessels += 1
        else:
            obstacles += 1
    return vessels, obstacles


def scenario_class_spec(scenario: FunctionalScenarioInput, content: bytes, replicas: Optional[int] = None) -> ClassSpec:
    """The class of a functional scenario given as content, with the replicas given (class_replicas), the scenario's quota when none are."""
    vessels, obstacles = count_instances(_text(content))
    if vessels < 1:
        raise InputContentError("the functional scenario declares no vessel (OS or TS)")
    return ClassSpec(
        class_id=scenario_class_id(scenario.name),
        content_hash=scenario.ref.sha256,
        vessel_count=vessels,
        obstacle_count=obstacles,
        replicas=scenario.quota if replicas is None else replicas,
    )


def item_class_spec(index: int, item: InputItem, content: bytes, replicas: int = 1) -> ClassSpec:
    """The class of the item at index in input.items: 1 replica before format 4, the first step's replicas from format 4 on (class_replicas)."""
    vessels, obstacles = scene_counts(_document(content, item.ref.pointer))
    if vessels < 1:
        raise InputContentError("the scene has no vessel")
    return ClassSpec(class_id=item_class_id(index), content_hash=item.ref.sha256, vessel_count=vessels, obstacle_count=obstacles, replicas=replicas)
