"""The classes of a campaign's input: functional scenarios given as content, and items.

A functional scenario given as content is a class of its own with id scenario/<name>, its
content pinned by its reference's hash, its quota from the config. An item (a scene for
trajectory generation, trajectories for simulation) is a class with id item/<index>, the
index of the item in input.items, its content hash the item's sha256, quota 1. From config
format 4 on there is no quota: every class takes the first step's replicas
(CampaignConfig.first_step_replicas) as its quota instead (class_quota). A class starts its
quota of cases and replaces none (a failed task starts over in its case instead, from config
format 4 on). The vessel and obstacle counts are read from the content: from the instances a
functional scenario declares, or from the actors of the item's (initial) scene.

Until the task engine replaces cases, this is how a format 4 campaign runs on cases: each class
starts its first step's replicas as cases, and the replicas of the later steps are not used yet.

The content comes from the artifact store; these functions take it as bytes.

A campaign that explores the design space starts with one class, exploration: the
exploration itself, one case, pinned by the hash of its specification and of every scope it
explores (explorations_hash; the one scope before format 4). Each FEC the exploration finds
becomes a class explored/<index> (five digits, the order they were found in), its content hash
the sha256 of its functional scenario artifact, with the quota of the config's
design_space_exploration section before format 4 and the section's replicas from format 4 on
(the first step's replicas, as every class takes them; its failure_budget is the exploration's
own tries from format 4 on, no FEC's). Until the task engine replaces cases, the one case of a
format 4 exploration explores its first scope (PayloadBuilder.design_space_exploration).
"""

import json
from typing import Any, Dict, Mapping, Optional, Tuple, Union

from scenegems_tool.assurance.campaign.campaign_config import ITEM_CLASS_PREFIX, CampaignConfig, DesignSpaceExplorationConfig, FunctionalScenarioInput, InputItem
from scenegems_tool.assurance.campaign.class_catalog import count_instances
from scenegems_tool.cluster.protocol.artifacts import json_pointer
from scenegems_tool.persistence.stores import EXPLORATION_CLASS_ID, EXPLORED_CLASS_PREFIX, ClassSpec
from scenegems_tool.subsystems.design_space_exploration.design_space import explorations_hash

SCENARIO_CLASS_PREFIX = "scenario/"
SCENE_KEYS = ("best_scene", "scene", "initial_scene")  # where a document keeps its scene (EvaluationData uses best_scene)


class InputContentError(ValueError):
    """An input's content is not what its kind promises."""


def scenario_class_id(name: str) -> str:
    return f"{SCENARIO_CLASS_PREFIX}{name}"


def item_class_id(index: int) -> str:
    return f"{ITEM_CLASS_PREFIX}{index}"


def explored_class_id(index: int) -> str:
    """The class of the FEC a design space exploration found at index: explored/00012."""
    return f"{EXPLORED_CLASS_PREFIX}{index:05d}"


def is_explored_class(class_id: str) -> bool:
    return class_id.startswith(EXPLORED_CLASS_PREFIX)


def exploration_class_spec(section: DesignSpaceExplorationConfig) -> ClassSpec:
    """The class of the exploration itself: one case (a new try of its task gets a new seed, from format 4 on), pinned by every scope it explores."""
    content_hash = explorations_hash(section.specification, section.explored_scopes)
    return ClassSpec(class_id=EXPLORATION_CLASS_ID, content_hash=content_hash, vessel_count=0, obstacle_count=0, quota=1)


def explored_class_spec(index: int, sha256: str, vessel_count: int, obstacle_count: int, section: DesignSpaceExplorationConfig) -> ClassSpec:
    """The class of an explored FEC, pinned by its functional scenario artifact: the section's quota before format 4, its replicas from format 4 on (where it has no quota)."""
    return ClassSpec(
        class_id=explored_class_id(index),
        content_hash=sha256,
        vessel_count=vessel_count,
        obstacle_count=obstacle_count,
        quota=section.quota if section.quota is not None else section.replicas,
    )


def class_quota(config: CampaignConfig, quota: Optional[int]) -> int:
    """The quota of a class of the config: the first step's replicas from format 4 on, the entry's quota (an item's 1) before."""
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
    """An item's source as a case stores it (scenario_case.input_source): {campaign_id, case_id, step} ({campaign_id, task_id, step} from format 4 on) or {file}."""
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


def scenario_class_spec(scenario: FunctionalScenarioInput, content: bytes, quota: Optional[int] = None) -> ClassSpec:
    """The class of a functional scenario given as content, with the quota given (class_quota), the scenario's own when none is."""
    vessels, obstacles = count_instances(_text(content))
    if vessels < 1:
        raise InputContentError("the functional scenario declares no vessel (OS or TS)")
    return ClassSpec(
        class_id=scenario_class_id(scenario.name),
        content_hash=scenario.ref.sha256,
        vessel_count=vessels,
        obstacle_count=obstacles,
        quota=scenario.quota if quota is None else quota,
    )


def item_class_spec(index: int, item: InputItem, content: bytes, quota: int = 1) -> ClassSpec:
    """The class of the item at index in input.items: quota 1 before format 4, the first step's replicas from format 4 on (class_quota)."""
    vessels, obstacles = scene_counts(_document(content, item.ref.pointer))
    if vessels < 1:
        raise InputContentError("the scene has no vessel")
    return ClassSpec(class_id=item_class_id(index), content_hash=item.ref.sha256, vessel_count=vessels, obstacle_count=obstacles, quota=quota)
