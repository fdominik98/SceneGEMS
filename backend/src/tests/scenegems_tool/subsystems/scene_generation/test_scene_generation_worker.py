"""The scene generation worker in process: the task's seed fixes the scene and is recorded, the last sample is final, a cancelled search has none."""

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from scenegems_tool.subsystems.scene_generation.scene_generation_types import GENERATED_SCENE_STREAM, MqttSceneGenerationTask
from scenegems_tool.subsystems.scene_generation.scene_generation_worker import run_scene_generation_worker
from tests.scenegems_tool.subsystems.pool.pool_fakes import RecordingChannel
from utils.file_system_utils import COLREGS_CONSTANTS_FOLDER, FUNCTIONAL_MODELS_FOLDER, STATIC_OBSTACLE_TYPES_FOLDER, VESSEL_TYPES_FOLDER

SMALL_CLASS = "2vessel_0obstacle_scenarios"


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as file:
        return file.read()


def vessel_types_with_min_speed(min_speed: float) -> str:
    """The shipped vessel types, with this min speed for the two types the FECs of the catalog use and none for the others."""
    vessel_types = yaml.safe_load(_read(f"{VESSEL_TYPES_FOLDER}/vessel_types.yaml"))
    for name, vessel_type in vessel_types.items():
        vessel_type["min_speed"] = min_speed if name in ("OSPassengerShip", "UnspecifiedVesselType") else 0.0
    return yaml.safe_dump(vessel_types)


def _task(seed, scenario_class: str = SMALL_CLASS, vessel_types_content=None) -> MqttSceneGenerationTask:
    return MqttSceneGenerationTask(
        sender="test",
        task_uuid="uuid",
        request_id="request",
        functional_scenario_content=_read(f"{FUNCTIONAL_MODELS_FOLDER}/all/{scenario_class}/fec0.problem"),
        colregs_constraints_content=_read(f"{COLREGS_CONSTANTS_FOLDER}/general_maritime_constants.yaml"),
        vessel_types_content=vessel_types_content or _read(f"{VESSEL_TYPES_FOLDER}/vessel_types.yaml"),
        obstacle_types_content=_read(f"{STATIC_OBSTACLE_TYPES_FOLDER}/static_obstacle_types.yaml"),
        timeout=60,
        seed=seed,
    )


def generate(seed, scenario_class: str = SMALL_CLASS, cancelled: bool = False, vessel_types_content=None):
    """Every (evaluation data, final) the worker put on its stream."""
    channel = RecordingChannel(cancelled=cancelled)
    run_scene_generation_worker(_task(seed, scenario_class, vessel_types_content), channel)
    assert {stream for stream, _, _ in channel.emitted} <= {GENERATED_SCENE_STREAM}
    return channel.of(GENERATED_SCENE_STREAM)


def _scene(samples) -> str:
    finals = [evaluation_data for evaluation_data, final in samples if final]
    assert len(finals) == 1 and samples[-1][1]  # one final sample, the last one
    return json.dumps(finals[0].best_scene.to_dict(), sort_keys=True)


def test_the_same_seed_gives_the_same_scene():
    first, second = generate(7), generate(7)
    assert _scene(first) == _scene(second)
    assert first[-1][0].random_seed == 7 and first[-1][0].is_valid


def test_another_seed_gives_another_scene():
    assert _scene(generate(7)) != _scene(generate(8))


def _speeds(seeds, vessel_types_content):
    """The speed of every vessel of the scenes these seeds give."""
    speeds = []
    for seed in seeds:
        evaluation_data = generate(seed, vessel_types_content=vessel_types_content)[-1][0]
        assert evaluation_data.is_valid, seed
        speeds.extend(state.speed for _, state in evaluation_data.best_scene.items())
    return speeds


def test_no_vessel_is_slower_than_the_min_speed_of_its_type():
    seeds = range(6)
    min_speed = 8.0
    assert min(_speeds(seeds, vessel_types_with_min_speed(0.0))) < min_speed  # what the limit changes
    # Scenic cuts the slow speeds of a target ship out as a polygon inside the circle, which is up to 0.03 percent smaller.
    assert min(_speeds(seeds, vessel_types_with_min_speed(min_speed))) >= min_speed * 0.9995


def test_a_cancelled_search_ends_without_a_final_scene():
    assert not [final for _, final in generate(7, cancelled=True) if final]


_SCRIPT = """
import hashlib, json, sys
from tests.scenegems_tool.subsystems.scene_generation.test_scene_generation_worker import _scene, generate
print(hashlib.sha256(_scene(generate(int(sys.argv[1]), sys.argv[2])).encode()).hexdigest())
"""


@pytest.mark.slow
@pytest.mark.parametrize("scenario_class", [SMALL_CLASS, "3vessel_0obstacle_scenarios"])
def test_the_scene_does_not_depend_on_the_process(scenario_class):
    """Workers are separate processes with their own hash seed, so set and dict orders must not reach the scene."""
    source = Path(__file__).resolve().parents[4]
    digests = set()
    for hash_seed in ("0", "1", "4242"):
        environment = {**os.environ, "PYTHONHASHSEED": hash_seed, "PYTHONPATH": str(source)}
        output = subprocess.run([sys.executable, "-c", _SCRIPT, "11", scenario_class], cwd=source.parent, env=environment, capture_output=True, text=True, check=True).stdout
        digests.add(output.strip().splitlines()[-1])
    assert len(digests) == 1, digests
    assert hashlib.sha256(b"").hexdigest() not in digests
