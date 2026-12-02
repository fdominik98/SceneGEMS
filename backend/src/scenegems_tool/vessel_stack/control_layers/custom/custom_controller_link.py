"""Runner side of a custom controller container: TwinThrustAutopilot's interface over the wire.

The Gazebo lockstep runner (gz_lockstep_runner.run_gz_lockstep) calls a CustomControllerLink
exactly as it calls a TwinThrustAutopilot in its own process. MissionGuidance is the lockstep
participant of a vessel whose ASV system hands the controller a waypoint mission: it starts the
software, passes its mission on, and from then on the controller steers by itself.
"""

import dataclasses
from typing import Any, Dict, Optional

from concrete_level.models.concrete_actors import ConcreteVessel
from scenegems_tool.vessel_stack.asv_system.asv_system_link import AsvSystemLink
from scenegems_tool.vessel_stack.contracts.clock import StepRequest
from scenegems_tool.vessel_stack.contracts.lockstep_wire import ROLE_CONTROLLER, Endpoint, LineClient, WireError, state_row
from scenegems_tool.vessel_stack.contracts.ports import HeadingSpeedCommand, VesselStateObservation
from scenegems_tool.vessel_stack.control_layers.custom.actuator_allocation import ActuatorCommand
from scenegems_tool.vessel_stack.control_layers.custom.twin_thrust_autopilot import AutopilotGains, HullObservation


class CustomControllerLink:
    def __init__(self, endpoint: Endpoint, vessel: ConcreteVessel, gains: AutopilotGains):
        self.gains = gains
        self._vessel = vessel
        self._mission: Optional[Dict[str, Any]] = None
        self._seed = 0
        self._client = LineClient(endpoint, ROLE_CONTROLLER)

    def connect(self, timeout_s: float = 300.0) -> "CustomControllerLink":
        self._client.connect(timeout_s)
        return self

    def load_mission(self, mission: Dict[str, Any], seed: int) -> None:
        """The waypoint mission the controller follows from its next reset on."""
        self._mission = mission
        self._seed = int(seed)

    def reset(self) -> None:
        """Start the controller for a run: fresh integrators, and the mission when one is loaded."""
        self._client.request({"op": "start", "seed": self._seed, "vessel": self._vessel.to_dict(), "gains": dataclasses.asdict(self.gains), "mission": self._mission})

    def guide(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        """The setpoint of a control step from the controller's own waypoint follower."""
        reply = self._client.request({"op": "guide", "index": request.index, "time": request.time, "target_time": request.target_time, "own": state_row(observation.own_state)})
        return HeadingSpeedCommand(heading=float(reply["heading"]), speed=float(reply["speed"]))

    def command(self, desired_heading: float, desired_speed: float, observation: HullObservation, dt: float) -> ActuatorCommand:
        reply = self._client.request(
            {
                "op": "step",
                "dt": float(dt),
                "hull": [float(observation.heading), float(observation.surge), float(observation.yaw_rate), float(observation.sway)],
                "setpoint": [float(desired_heading), float(desired_speed)],
            }
        )
        return ActuatorCommand(
            thrusts=tuple(float(thrust) for thrust in reply["thrusts"]),
            helm_angle=None if reply["helm_angle"] is None else float(reply["helm_angle"]),
            force=float(reply["force"]),
            moment=float(reply["moment"]),
            yaw_saturated=bool(reply["yaw_saturated"]),
            surge_saturated=bool(reply["surge_saturated"]),
        )

    def close(self) -> None:
        self._client.close()


class MissionGuidance:
    """Lockstep participant of a vessel whose ASV system gives its controller a waypoint mission.

    run_up_s: scenario time 0 on the mission's clock, which the runner knows and the ASV system does not.
    """

    def __init__(self, asv_system: AsvSystemLink, controller: CustomControllerLink, run_up_s: float = 0.0):
        self.participant_id = asv_system.participant_id
        self.run_up_s = float(run_up_s)
        self._asv_system = asv_system
        self._controller = controller

    def start(self, seed: int) -> None:
        self._asv_system.start(seed)
        if self._asv_system.mission is None:
            raise WireError(f"{self.participant_id} handed over no waypoint mission")
        self._controller.load_mission({**self._asv_system.mission, "run_up_s": self.run_up_s}, seed)

    def on_step(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        return self._controller.guide(request, observation)

    def guide(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        return self._controller.guide(request, observation)

    def report(self) -> Dict[str, Any]:
        return self._asv_system.report()
