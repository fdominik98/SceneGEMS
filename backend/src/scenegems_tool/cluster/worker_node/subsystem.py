"""The subsystems a worker node runs, with the image each one runs in."""

import os
from enum import Enum

from utils.image_names import tagged


class Subsystem(str, Enum):
    EDGE_CASE_GENERATION = "edge_case_generation"
    SCENE_GENERATION = "scene_generation"
    TRAJECTORY_GENERATION = "trajectory_generation"
    MONITORING = "monitoring"
    SIMULATION = "simulation"


_DEFAULT_IMAGES = {
    Subsystem.EDGE_CASE_GENERATION: tagged("scenegems-edge-case-generation-subsystem"),
    Subsystem.SCENE_GENERATION: tagged("scenegems-scene-generation-subsystem"),
    Subsystem.TRAJECTORY_GENERATION: tagged("scenegems-trajectory-generation-subsystem"),
    Subsystem.MONITORING: tagged("scenegems-monitoring-subsystem"),
    Subsystem.SIMULATION: tagged("scenegems-simulation-subsystem"),
}
# Environment variables that replace a default image, on a worker node and in the tests alike.
IMAGE_ENVIRONMENT_VARIABLES = {
    Subsystem.EDGE_CASE_GENERATION: "EDGE_CASE_GENERATION_IMAGE",
    Subsystem.SCENE_GENERATION: "SCENE_GENERATION_IMAGE",
    Subsystem.TRAJECTORY_GENERATION: "TRAJECTORY_GENERATION_IMAGE",
    Subsystem.MONITORING: "MONITORING_IMAGE",
    Subsystem.SIMULATION: "SIMULATION_IMAGE",
}


def subsystem_image(subsystem: Subsystem) -> str:
    """The image a subsystem runs in: the environment override when set and not empty, else the default with SCENEGEMS_IMAGE_TAG."""
    return os.environ.get(IMAGE_ENVIRONMENT_VARIABLES[subsystem], "").strip() or _DEFAULT_IMAGES[subsystem]
