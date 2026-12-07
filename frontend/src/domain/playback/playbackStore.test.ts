import { beforeEach, describe, expect, it } from "vitest";
import { sampleFrames } from "../../test/fixtures/sampleFrames";
import { createPlaybackStore, getCurrentFrame, mergeSortedUnique, playbackRange, usePlaybackStore, useScenePlaybackStore, useTrajectoryPlaybackStore } from "./playbackStore";

describe("playbackStore", () => {
  beforeEach(() => {
    usePlaybackStore.setState({
      streamStatus: "disconnected",
      errorMessage: null,
      isPlaying: true,
      speed: 1,
      followLatestPush: true,
      activeScenarioId: null,
      serverTimeStep: null,
      simulationInitialized: false,
      autoFitPending: false,
      hasTrajectoryChunk: false,
      currentTimestamp: 0,
      playbackCursor: 0,
      latestTimestamp: 0,
      frames: [],
      frameIndexByTimestamp: {},
      hasSimulationTrajectoryChunk: false,
      simulationFrames: [],
      simulationFrameIndexByTimestamp: {},
    });
  });

  it("ingests frames and tracks latest timestamp", () => {
    const { ingestFrames } = usePlaybackStore.getState();
    ingestFrames([sampleFrames[0]]);
    ingestFrames([sampleFrames[1]]);
    const state = usePlaybackStore.getState();
    expect(state.frames).toHaveLength(2);
    expect(state.latestTimestamp).toBe(1);
  });

  it("seeks to the latest buffered frame at or before the requested time", () => {
    const { ingestFrames, seek } = usePlaybackStore.getState();
    ingestFrames([sampleFrames[0]]);
    ingestFrames([sampleFrames[2]]);
    seek(1);
    const frame = getCurrentFrame(usePlaybackStore.getState());
    expect(frame?.timestamp).toBe(0);
    seek(2);
    expect(getCurrentFrame(usePlaybackStore.getState())?.timestamp).toBe(2);
  });

  it("leaves the state alone when the same simulation frames are applied again", () => {
    const frames = [0, 5].map((timestamp) => ({ ...sampleFrames[0], timestamp }));
    const { applyMergedSimulationFrames } = usePlaybackStore.getState();
    applyMergedSimulationFrames(frames);
    const applied = usePlaybackStore.getState();
    expect(applied.simulationFrames).toBe(frames);
    applyMergedSimulationFrames(frames);
    expect(usePlaybackStore.getState()).toBe(applied);
    applyMergedSimulationFrames([...frames, { ...sampleFrames[0], timestamp: 9 }]);
    expect(usePlaybackStore.getState().simulationFrames).toHaveLength(3);
  });

  it("followSimulationLive jumps to latest simulation frame without playing", () => {
    const { ingestSimulationFrames, followSimulationLive } = usePlaybackStore.getState();
    ingestSimulationFrames(
      [0, 5, 12].map((timestamp) => ({
        ...sampleFrames[0],
        timestamp,
      }))
    );
    usePlaybackStore.setState({ isPlaying: true, followLatestPush: false, playbackCursor: 0 });
    followSimulationLive();
    const state = usePlaybackStore.getState();
    expect(state.isPlaying).toBe(false);
    expect(state.followLatestPush).toBe(true);
    expect(state.playbackCursor).toBe(12);
    expect(state.currentTimestamp).toBe(12);
  });

  it("advancePlayback steps through sparse timestamps without freezing mid-gap", () => {
    const { ingestFrames, advancePlayback } = usePlaybackStore.getState();
    ingestFrames(
      [0, 10, 20].map((timestamp) => ({
        ...sampleFrames[0],
        timestamp,
      }))
    );
    advancePlayback(5);
    expect(usePlaybackStore.getState().currentTimestamp).toBe(0);
    expect(usePlaybackStore.getState().playbackCursor).toBe(5);
    advancePlayback(10);
    expect(usePlaybackStore.getState().currentTimestamp).toBe(10);
    advancePlayback(19);
    expect(usePlaybackStore.getState().currentTimestamp).toBe(10);
    advancePlayback(20);
    expect(usePlaybackStore.getState().currentTimestamp).toBe(20);
  });

  it("sets latest timestamp from init payload horizon", () => {
    const { setLatestTimestamp } = usePlaybackStore.getState();
    setLatestTimestamp(300);
    const state = usePlaybackStore.getState();
    expect(state.latestTimestamp).toBe(300);
  });

  it("allows requesting auto-fit when revisiting simulation view", () => {
    const { requestAutoFit, consumeAutoFit } = usePlaybackStore.getState();
    requestAutoFit();
    expect(usePlaybackStore.getState().autoFitPending).toBe(true);
    consumeAutoFit();
    expect(usePlaybackStore.getState().autoFitPending).toBe(false);
  });

  it("keeps full buffered history for chunked trajectories", () => {
    const { ingestFrames, seek } = usePlaybackStore.getState();
    const frames = Array.from({ length: 3001 }, (_, timestamp) => ({
      ...sampleFrames[0],
      timestamp,
    }));
    ingestFrames(frames);

    const stateAfterIngest = usePlaybackStore.getState();
    expect(stateAfterIngest.frames).toHaveLength(3001);

    seek(0);
    const frameAtStart = getCurrentFrame(usePlaybackStore.getState());
    expect(frameAtStart?.timestamp).toBe(0);
  });

  it("follows latest simulation chunk timestamp while auto-follow is enabled", () => {
    const { ingestSimulationFrames } = usePlaybackStore.getState();
    const simulationFrames = [0, 1, 2].map((timestamp) => ({
      ...sampleFrames[0],
      timestamp,
    }));
    ingestSimulationFrames(simulationFrames);
    const state = usePlaybackStore.getState();
    expect(state.currentTimestamp).toBe(2);
    expect(state.playbackCursor).toBe(2);
  });

  it("clears loaded simulation trajectory chunks and rewinds simulation-only playback", () => {
    const { ingestSimulationFrames, clearSimulationTrajectories } =
      usePlaybackStore.getState();
    ingestSimulationFrames(
      [0, 1, 5].map((timestamp) => ({
        ...sampleFrames[0],
        timestamp,
      }))
    );
    clearSimulationTrajectories();
    const state = usePlaybackStore.getState();
    expect(state.simulationFrames).toEqual([]);
    expect(state.hasSimulationTrajectoryChunk).toBe(false);
    expect(state.latestTimestamp).toBe(0);
    expect(state.currentTimestamp).toBe(0);
    expect(state.playbackCursor).toBe(0);
  });

  it("sorts a large unsorted preview chunk by timestamp", () => {
    const { ingestFrames } = usePlaybackStore.getState();
    const timestamps = Array.from({ length: 100 }, (_, i) => i);
    const shuffled = [...timestamps].sort(() => Math.random() - 0.5);
    const frames = shuffled.map((timestamp) => ({
      ...sampleFrames[0],
      timestamp,
    }));
    ingestFrames(frames);
    const { frames: stored } = usePlaybackStore.getState();
    expect(stored).toHaveLength(100);
    expect(stored.map((f) => f.timestamp)).toEqual(timestamps);
  });

  it("refreshes preview frames when the same timestamp arrives again", () => {
    const { ingestFrames } = usePlaybackStore.getState();
    const first = { ...sampleFrames[0], timestamp: 5, actors: sampleFrames[0].actors };
    const refreshed = {
      ...sampleFrames[0],
      timestamp: 5,
      actors: sampleFrames[0].actors.map((a) => ({ ...a, maxSpeed: 99 })),
    };
    ingestFrames([first]);
    ingestFrames([refreshed]);
    const stored = usePlaybackStore.getState().frames.find((f) => f.timestamp === 5);
    expect(stored?.actors[0]?.maxSpeed).toBe(99);
    expect(usePlaybackStore.getState().frames).toHaveLength(1);
  });

  it("sorts a large unsorted simulation chunk and follows latest", () => {
    const { ingestSimulationFrames } = usePlaybackStore.getState();
    const timestamps = Array.from({ length: 100 }, (_, i) => i);
    const shuffled = [...timestamps].sort(() => Math.random() - 0.5);
    ingestSimulationFrames(
      shuffled.map((timestamp) => ({ ...sampleFrames[0], timestamp }))
    );
    const state = usePlaybackStore.getState();
    expect(state.simulationFrames.map((f) => f.timestamp)).toEqual(timestamps);
    expect(state.currentTimestamp).toBe(99);
    expect(state.playbackCursor).toBe(99);
  });

  it("setVisualizedScenario replaces buffered trajectories", () => {
    const { ingestFrames, setVisualizedScenario } = usePlaybackStore.getState();
    ingestFrames(sampleFrames);
    setVisualizedScenario({
      scene: sampleFrames[0],
      evaluationData: { scenario_name: "test" },
      valid: true,
    });
    const state = usePlaybackStore.getState();
    expect(state.frames).toEqual([]);
    expect(state.hasTrajectoryChunk).toBe(false);
    expect(state.latestGeneratedScene?.valid).toBe(true);
  });

  it("retains the visualized scene when the first preview trajectory chunk arrives", () => {
    const { setVisualizedScenario, ingestFrames } = usePlaybackStore.getState();
    setVisualizedScenario({
      scene: sampleFrames[0],
      evaluationData: { scenario_name: "test" },
      valid: true,
    });
    ingestFrames([sampleFrames[0]]);
    // The scene stays in the scene generation panel so it can be initialized again.
    expect(usePlaybackStore.getState().latestGeneratedScene?.valid).toBe(true);
    expect(usePlaybackStore.getState().hasTrajectoryChunk).toBe(true);
  });

  it("clears simulation chunks but keeps preview playback horizon", () => {
    const { ingestFrames, ingestSimulationFrames, clearSimulationTrajectories } =
      usePlaybackStore.getState();
    ingestFrames(sampleFrames);
    ingestSimulationFrames([
      { ...sampleFrames[0], timestamp: 10 },
      { ...sampleFrames[0], timestamp: 20 },
    ]);
    clearSimulationTrajectories();
    const state = usePlaybackStore.getState();
    expect(state.simulationFrames).toEqual([]);
    expect(state.frames).toHaveLength(sampleFrames.length);
    expect(state.latestTimestamp).toBe(199);
  });

  it("keeps the trajectory length the backend reported until a new scene replaces it", () => {
    const { setScenarioTrajectoryLength, resetForNewScene } = usePlaybackStore.getState();
    expect(usePlaybackStore.getState().scenarioTrajectoryLength).toBeNull();
    setScenarioTrajectoryLength(0);
    expect(usePlaybackStore.getState().scenarioTrajectoryLength).toBe(0);
    resetForNewScene();
    expect(usePlaybackStore.getState().scenarioTrajectoryLength).toBeNull();
  });
});

describe("a playback store per page", () => {
  it("keeps the pages' frames apart", () => {
    usePlaybackStore.getState().clearVisualizedScenario();
    usePlaybackStore.getState().ingestFrames(sampleFrames.slice(0, 5));
    useTrajectoryPlaybackStore.getState().setTrajectoryPreviewFrames(sampleFrames.slice(0, 2));
    useScenePlaybackStore.getState().setVisualizedScenario({ scene: sampleFrames[0], valid: true });
    // Showing a scene clears nothing of the simulation page, and planning nothing of the scene page.
    expect(usePlaybackStore.getState().frames).toHaveLength(5);
    expect(useTrajectoryPlaybackStore.getState().frames).toHaveLength(2);
    expect(usePlaybackStore.getState().latestGeneratedScene).toBeNull();
    expect(useScenePlaybackStore.getState().latestGeneratedScene?.scene.timestamp).toBe(0);
    useTrajectoryPlaybackStore.getState().seek(1);
    expect(usePlaybackStore.getState().currentTimestamp).toBe(0);
    expect(useTrajectoryPlaybackStore.getState().currentTimestamp).toBe(1);
  });

  it("makes stores that start empty", () => {
    const store = createPlaybackStore();
    expect(store.getState().frames).toEqual([]);
    expect(store.getState().latestGeneratedScene).toBeNull();
  });
});

describe("playback over both streams", () => {
  const at = (timestamp: number) => ({ ...sampleFrames[0]!, timestamp });

  it("seeks and plays a run that has only simulation frames", () => {
    const store = createPlaybackStore();
    store.getState().ingestSimulationFrames([at(0), at(10), at(20)]);
    expect(playbackRange(store.getState())).toEqual({ min: 0, max: 20 });
    store.getState().seek(15);
    expect(store.getState().playbackCursor).toBe(15);
    store.getState().advancePlayback(99);
    expect(store.getState().playbackCursor).toBe(20);
  });

  it("plays a simulation past the end of its shorter preview", () => {
    const store = createPlaybackStore();
    store.getState().setTrajectoryPreviewFrames([at(0), at(15)]);
    store.getState().ingestSimulationFrames([at(0), at(10), at(20), at(30)]);
    store.getState().seek(25);
    expect(store.getState().playbackCursor).toBe(25);
    // The preview stays on its last frame.
    expect(getCurrentFrame(store.getState())?.timestamp).toBe(15);
  });

  it("keeps the preview frame while following a simulation that samples at other times", () => {
    const store = createPlaybackStore();
    store.getState().setTrajectoryPreviewFrames([at(0), at(15), at(30)]);
    store.getState().setFollowLatestPush(true);
    store.getState().ingestSimulationFrames([at(0), at(12), at(21)]);
    expect(store.getState().playbackCursor).toBe(21);
    expect(getCurrentFrame(store.getState())?.timestamp).toBe(15);
    store.getState().followSimulationLive();
    expect(getCurrentFrame(store.getState())?.timestamp).toBe(15);
  });
});

describe("the vessel model presets of the loaded scenario", () => {
  const mariner = { id: "mariner", name: "Mariner class cargo ship", source: "MSS", steeringType: "rudder", bounds: { length: [137, 185] as [number, number] }, particulars: { length: 160.93 }, notes: "" };
  const presetsOf = (scenarioId: string) => ({ scenarioId, presetsByAgentId: { "0": [mariner], "1": [] } });

  it("are unknown until the gateway answered", () => {
    expect(createPlaybackStore().getState().vesselModelPresets).toBeNull();
  });

  it("are kept with their scenario when the answer is for the active one", () => {
    const store = createPlaybackStore();
    store.getState().setActiveScenarioId("scenario-1");
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    expect(store.getState().vesselModelPresets).toEqual(presetsOf("scenario-1"));
  });

  it("are dropped when the answer is for another load, or comes with no scenario loaded", () => {
    const store = createPlaybackStore();
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    expect(store.getState().vesselModelPresets).toBeNull();
    store.getState().setActiveScenarioId("scenario-2");
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    expect(store.getState().vesselModelPresets).toBeNull();
    // A late answer leaves the list of the active scenario as it is.
    store.getState().setVesselModelPresets(presetsOf("scenario-2"));
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    expect(store.getState().vesselModelPresets?.scenarioId).toBe("scenario-2");
  });

  it("go when another scenario becomes the active one, and stay when the same one is named again", () => {
    const store = createPlaybackStore();
    store.getState().setActiveScenarioId("scenario-1");
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    store.getState().setActiveScenarioId("scenario-1");
    expect(store.getState().vesselModelPresets?.scenarioId).toBe("scenario-1");
    store.getState().setActiveScenarioId("scenario-2");
    expect(store.getState().vesselModelPresets).toBeNull();
  });

  it("go when the gateway's scenario is gone, and with a reset for a new scene", () => {
    const store = createPlaybackStore();
    store.getState().setActiveScenarioId("scenario-1");
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    store.getState().setActiveScenarioId(null);
    expect(store.getState().vesselModelPresets).toBeNull();

    store.getState().setActiveScenarioId("scenario-1");
    store.getState().setVesselModelPresets(presetsOf("scenario-1"));
    store.getState().resetForNewScene();
    expect(store.getState().vesselModelPresets).toBeNull();
    expect(store.getState().activeScenarioId).toBeNull();
  });
});

describe("mergeSortedUnique", () => {
  const at = (timestamp: number, tag = "") => ({ ...sampleFrames[0]!, timestamp, timeStep: tag.length });
  const times = (frames: { timestamp: number }[]) => frames.map((frame) => frame.timestamp);

  it("appends a chunk that continues the buffered frames", () => {
    const existing = [at(0), at(1)];
    const merged = mergeSortedUnique(existing, [at(3), at(2)]);
    expect(times(merged)).toEqual([0, 1, 2, 3]);
    expect(merged[0]).toBe(existing[0]);
  });

  it("interleaves an overlapping chunk, the incoming frame replacing one at the same time", () => {
    const merged = mergeSortedUnique([at(0), at(2), at(4)], [at(2, "new"), at(3)]);
    expect(times(merged)).toEqual([0, 2, 3, 4]);
    expect(merged[1]!.timeStep).toBe(3);
  });

  it("keeps one frame per time inside a chunk", () => {
    expect(times(mergeSortedUnique([], [at(1), at(1), at(0)]))).toEqual([0, 1]);
  });
});
