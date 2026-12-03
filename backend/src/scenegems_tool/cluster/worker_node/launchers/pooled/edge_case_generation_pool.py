"""The edge case generation pool: the edge case generation MQTT service with one Refinery generator process per edge case generation it runs at once."""

from typing import Optional

from scenegems_tool.cluster.worker_node.instance_scope import InstanceScope
from scenegems_tool.cluster.worker_node.launchers.kubernetes_api import ClusterPlace, KubernetesApi
from scenegems_tool.cluster.worker_node.launchers.pooled.pooled_service import SERVICE_CPUS, PooledService, PoolNames
from scenegems_tool.cluster.worker_node.subsystem import Subsystem
from scenegems_tool.messaging.mqtt_client import MQttConnectionInfo
from scenegems_tool.subsystems.edge_case_generation.edge_case_generation_types import EDGE_CASE_GENERATION_SERVICE_NAME
from scenegems_tool.vessel_stack.contracts.local_frame import Geofence


class EdgeCaseGenerationPool(PooledService):
    default_service_name = EDGE_CASE_GENERATION_SERVICE_NAME
    subsystem = Subsystem.EDGE_CASE_GENERATION

    @classmethod
    def for_scope(
        cls,
        scope: InstanceScope,
        mqtt_connection: MQttConnectionInfo,
        reference_geofence: Geofence,
        workers: int,
        cluster: ClusterPlace,
        api: KubernetesApi,
        service_name: Optional[str] = None,
    ) -> "EdgeCaseGenerationPool":
        return cls(
            PoolNames.for_scope(scope),
            mqtt_connection,
            reference_geofence,
            cpus=workers + SERVICE_CPUS,
            workers=workers,
            cluster=cluster,
            api=api,
            service_name=service_name,
        )
