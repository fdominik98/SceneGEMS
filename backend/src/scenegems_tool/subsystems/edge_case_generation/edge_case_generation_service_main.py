"""The container of the edge case generation subsystem: its pool on the broker (messaging/mqtt_edge_case_generation_service.py)."""

import multiprocessing

from scenegems_tool.messaging.mqtt_edge_case_generation_service import MqttEdgeCaseGenerationService
from scenegems_tool.subsystems.edge_case_generation.edge_case_generation_types import EDGE_CASE_GENERATION_SERVICE_NAME
from scenegems_tool.subsystems.pool.pool_service_main import serve, service_from_environment


def main() -> None:
    serve(service_from_environment(MqttEdgeCaseGenerationService, EDGE_CASE_GENERATION_SERVICE_NAME))


if __name__ == "__main__":
    multiprocessing.set_start_method("spawn")
    main()
