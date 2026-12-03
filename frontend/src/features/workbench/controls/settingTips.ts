import { SCOPE_FORM, SCOPE_PLACEHOLDER } from "../../../domain/edgeCases/edgeCasesScope";
import type { TrajectoryGenerationParams } from "../../../domain/trajectoryGeneration/trajectoryGenerationStore";
import { SIMULATION_SPEED_MAX, SIMULATION_SPEED_MIN } from "./simulationInitConfig";

/**
 * What every setting of the workbench pages does, in the words of its tooltip (`title`). One place, so a page
 * and its tests read the same text and none is left without one. Each is grounded in what the backend does
 * with the value: the planner (`monitor_guided_planner.py`), the scene generation's predicates, the stacks'
 * wind and waves (`ardu_param_generator.py`, the Gazebo `world_generator.py`) and the MQTT client.
 */

// Trajectory Generation

/** A setting of the planner's form; `title` says what it does (the tooltip). */
export interface TrajectoryParamField {
  key: keyof TrajectoryGenerationParams;
  label: string;
  unit?: string;
  integer?: boolean;
  title: string;
}

export const TRAJECTORY_PARAM_FIELDS: TrajectoryParamField[] = [
  {
    key: "timeStep",
    label: "Time step",
    unit: "s",
    title: "Seconds between two points of the planned trajectories: the planner steps the scene by this much. A shorter step gives finer maneuvers and a longer search.",
  },
  {
    key: "timeout",
    label: "Timeout",
    unit: "s",
    integer: true,
    title: "Wall-clock limit of the search in seconds. When it runs out, the best path found so far is the result, marked incomplete when it is not a complete plan.",
  },
  {
    key: "maxIterations",
    label: "Max seed steps",
    integer: true,
    title: "Seed steps the planner may take; each one extends the plan by one time step along the give-way vessels' maneuvering corridors. The planner stops there and returns the plan as it stands.",
  },
  {
    key: "directionThreshold",
    label: "Rejoin tolerance",
    unit: "m",
    title: "The least distance, in meters, from the seed path at which a repaired stretch counts as rejoined and is spliced in. Each vessel's own tolerance grows to a quarter of the way it makes in one time step, and it may rejoin behind the seed. A larger tolerance accepts looser repairs.",
  },
  {
    key: "bestRandomNodesK",
    label: "Leaves expanded per round",
    integer: true,
    title: "How many of the cheapest leaves the repair's tree search expands in each round, with sampled heading changes, where the COLREGS monitor fails a step. More searches wider and takes longer.",
  },
  {
    key: "previewInterval",
    label: "Preview every",
    unit: "seed steps",
    integer: true,
    title: "Seed steps between two previews of the plan on the canvas while it runs. It changes what you see while planning, not the plan.",
  },
];

/** The time step of the straight generator, which searches nothing. */
export const STRAIGHT_TIME_STEP_TITLE = "Seconds between two points of the straight trajectories.";

export const MONITOR_RESULTS_TITLE =
  "On, every preview and the result carry the COLREGS monitor output of each scene: the side panel fills and the domains are drawn while planning. Off keeps previews small on long runs.";

export const TIMESPAN_TITLE = "How long every vessel goes straight on from its initial state, in seconds: the length of the trajectories.";

// Scene Generation

export const SCENE_TIMEOUT_TITLE =
  "How long one generation may search for a valid scene, in seconds (1 to 86400). When it runs out, the page shows the best attempt, which does not comply with the specification.";

export const LOW_TCPA_TITLE =
  "On, every vessel pair on a collision course in visibility must also come to its closest point of approach within the safe temporal distance of the COLREGS constants, so the encounter starts soon. Off, the time to the closest point of approach is free.";

export const LIVE_PREVIEW_TITLE =
  "On, the canvas draws the scenes the search tries while it runs, a batch's too. Off, it draws only the valid scenes of a single run. It changes what you see, not what is generated.";

export const FEC_SELECT_TITLE = "Select for the run: one FEC selected gives a scene of it, several a batch with a scene of each.";

// Edge Case Generation

export const EDGE_CASE_GENERATION_SCOPE_TITLE = `How many objects of each class a FEC has: ${SCOPE_FORM}, such as ${SCOPE_PLACEHOLDER}. The edge case generation finds the FECs of the specification within these counts.`;

export const MAX_FECS_TITLE = "Stop after this many FECs; empty generates every FEC within the scope.";

export const EDGE_CASE_GENERATION_TIMEOUT_TITLE = "How long the search may run, in seconds (1 to 86400); the FECs found until then are kept.";

// Simulation

export const SIMULATOR_TITLE =
  "Where the simulated vessels' physics run: Gazebo (a 3D world with wind and waves), the ArduPilot simulator (SITL's own boat model) or the kinematic layer (no wind or waves). It decides which ASV systems and control layers a vessel can take.";

export const PACE_TITLE = `Real-time factor of an attended or an ArduPilot run, ${SIMULATION_SPEED_MIN} to ${SIMULATION_SPEED_MAX}: how many times faster than real time the simulation runs (SITL's speedup).`;

export const VESSEL_KIND_TITLE =
  "Simulated: the vessel runs in the simulator chosen above. Real vessel: a real boat takes part through its ArduAgent on the MQTT broker of the Connections page, and the run waits for your Start.";

export const ASV_SYSTEM_TITLE =
  "The software that steers the vessel: Replay follows its generated trajectory, USV Navigation and MOOS-IvP do their own collision avoidance, Mission Planner leaves it to an operator, On board is a real vessel's own software.";

export const CONTROL_LAYER_TITLE =
  "What carries out the ASV system's commands: ArduPilot (the Rover autopilot), Custom (the custom controller) or None (the kinematic layer follows them exactly).";

export const WIND_TITLES = {
  east: "East part of the wind's velocity, in m/s (negative: west). Gazebo and the ArduPilot simulator apply the wind; the kinematic layer has none.",
  north: "North part of the wind's velocity, in m/s (negative: south). Gazebo and the ArduPilot simulator apply the wind; the kinematic layer has none.",
  up: "Upward part of the wind's velocity, in m/s; usually 0.",
} as const;

export const WAVE_TITLES = {
  amplitude: "Height of a wave crest above the mean sea level, in meters; 0 is a calm sea.",
  period: "Seconds between two crests passing a point. Gazebo takes the wavelength from it; the ArduPilot simulator takes the period times the wave speed.",
  steepness: "How sharp the crests are, from 0 (a smooth swell) to 1. It goes with the run's environment, but neither Gazebo nor the ArduPilot simulator uses it.",
  east: "East part of the waves' travel, in m/s. With the north part it gives the direction the waves go and their speed; there are waves only while the two are not both 0.",
  north: "North part of the waves' travel, in m/s. With the east part it gives the direction the waves go and their speed; there are waves only while the two are not both 0.",
} as const;

export const AGENT_TOPIC_TITLE = "The MQTT topic the agent on board the vessel publishes on, on the broker of the Connections page.";

export const VESSEL_MODEL_TITLE =
  "The ship the server makes this vessel's Gazebo model from: Automatic derives it from the vessel, a preset is a documented ship with the vessel's steering type that takes its size. Choosing one clears a loaded Gazebo model.";

export const GAZEBO_MODEL_TITLE = "The vessel's Gazebo model (SDF): the server makes it from the vessel model unless you load one. A loaded or generated model is used as it is.";
