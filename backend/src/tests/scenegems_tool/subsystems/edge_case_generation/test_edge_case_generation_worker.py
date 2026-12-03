"""The worker of an edge case generation task against a stand-in for the generator: the job document it writes, the progress it relays, the result it emits and how it ends without one."""

import json
import os
import tempfile

import pytest

from scenegems_tool.subsystems.edge_case_generation import edge_case_generation_worker as worker
from scenegems_tool.subsystems.edge_case_generation.edge_case_generation_types import EDGE_CASES_STREAM, STOP_MARGIN_S
from scenegems_tool.subsystems.edge_case_generation.edge_case_generation_worker import GeneratorFailed, generate_fecs, generator_environment, status_of
from tests.scenegems_tool.subsystems.edge_case_generation.generator_fakes import NAMED_MODEL, STAND_IN_COMMAND, EdgeCaseGenerationChannel, edge_case_generation


@pytest.fixture
def task_folders(monkeypatch, tmp_path):
    """The folders the worker makes for its tasks, under the test's own; what is left of them after a task says whether it cleaned up."""
    made = []

    def mkdtemp(prefix=""):
        folder = tmp_path / f"{prefix}{len(made)}"
        folder.mkdir()
        made.append(folder)
        return str(folder)

    monkeypatch.setattr(tempfile, "mkdtemp", mkdtemp)
    return made


def run(task, channel=None, **options):
    channel = channel or EdgeCaseGenerationChannel()
    generate_fecs(task, channel, command=STAND_IN_COMMAND, pool_size=1, **options)
    return channel


def test_the_generated_fecs_are_the_tasks_result_with_the_catalogs_names(task_folders):
    channel = run(edge_case_generation(seed=7))
    [(message, final)] = channel.of(EDGE_CASES_STREAM)
    assert final and (message["error"], message["retryable"]) == (None, False)
    edge_cases = message["edge-cases"]
    assert edge_cases["functional_scenarios"] == [NAMED_MODEL, NAMED_MODEL]
    assert edge_cases["fecs"] == [{"index": 0, "vessel_count": 3, "obstacle_count": 1}, {"index": 1, "vessel_count": 3, "obstacle_count": 1}]
    assert (edge_cases["stop_reason"], edge_cases["complete"], edge_cases["models_found"], edge_cases["random_seed"]) == ("exhausted", True, 2, 7)
    assert "models" not in edge_cases
    assert len(task_folders) == 1 and not task_folders[0].exists(), "the task's folder is gone with the task"


def test_the_generator_gets_the_request_as_its_payload_with_the_tasks_seed_and_no_field_it_does_not_know():
    task = edge_case_generation("class A.", seed=41, scopes=("A=1",), scope_overrides=("B=0",), max_models=3, timeout_s=30.0, load_timeout_s=20.0, state_coder_depth=5, status_interval_s=0.5)
    [(message, _)] = run(task).of(EDGE_CASES_STREAM)
    assert message["error"] is None, "the stand-in refuses unknown fields, as the generator does"
    assert json.loads(message["edge-cases"]["message"]) == {
        "problem": "class A.",
        "scopes": ["A=1"],
        "scope_overrides": ["B=0"],
        "random_seed": 41,
        "max_models": 3,
        "timeout_s": 30.0,
        "load_timeout_s": 20.0,
        "state_coder_depth": 5,
        "status_interval_s": 0.5,
    }
    assert message["edge-cases"]["models_found"] == 3 and not message["edge-cases"]["complete"]


def test_limits_the_request_leaves_out_are_left_to_the_generator():
    [(message, _)] = run(edge_case_generation()).of(EDGE_CASES_STREAM)
    assert set(json.loads(message["edge-cases"]["message"])) == {"problem", "scopes", "scope_overrides", "random_seed", "load_timeout_s", "status_interval_s"}


def test_the_generators_status_lines_are_the_tasks_progress_and_its_other_lines_are_not(capfd):
    channel = run(edge_case_generation())
    assert channel.progressed == [("loading the problem", None), ("generating models: 1 of 2 found", 0.5), ("finished: 2 models", 1.0)]
    assert channel.details == [{"phase": "loading"}, {"phase": "generating", "models_found": 1}, {"phase": "finished", "models_found": 2}]
    assert "Loading the problem" in capfd.readouterr().err, "a log line goes to the container's log"


def test_an_error_of_the_generator_is_a_result_that_is_not_retried(task_folders):
    [(message, final)] = run(edge_case_generation("// stand-in: error\nclass A extends Missing.")).of(EDGE_CASES_STREAM)
    assert final and message == {"edge-cases": None, "error": "the problem has errors: line 1: no such class Missing", "retryable": False}
    assert not task_folders[0].exists()


@pytest.mark.parametrize(
    "behavior, reason",
    [("crash", "the model generator ended with exit code 3 and left no result"), ("garbage", "neither a result nor an error")],
)
def test_a_generator_that_ends_without_a_result_fails_the_task(task_folders, behavior, reason):
    channel = EdgeCaseGenerationChannel()
    with pytest.raises(GeneratorFailed, match=reason):
        run(edge_case_generation(f"// stand-in: {behavior}\nclass A."), channel)
    assert channel.of(EDGE_CASES_STREAM) == [] and not task_folders[0].exists()


def test_a_cancelled_edge_case_generation_ends_its_generator_and_emits_nothing(task_folders):
    channel = EdgeCaseGenerationChannel(cancel_after=1)  # cancelled once the generator said that it loads
    run(edge_case_generation("// stand-in: hang\nclass A."), channel)
    assert channel.of(EDGE_CASES_STREAM) == [] and channel.progressed == [("loading the problem", None)]
    assert not task_folders[0].exists(), "the generator is gone: its folder could be removed"


def test_an_edge_case_generation_cancelled_as_it_starts_starts_no_generator(task_folders):
    channel = EdgeCaseGenerationChannel()
    channel.cancelled = True
    run(edge_case_generation(), channel)
    assert task_folders == [] and channel.emitted == [] and channel.progressed == []


def test_a_generator_that_runs_past_its_own_limits_is_ended_and_fails_the_task(task_folders):
    task = edge_case_generation("// stand-in: hang\nclass A.", timeout_s=30.0, load_timeout_s=10.0)
    assert task.run_limit_s == 10.0 + 30.0 + STOP_MARGIN_S
    times = iter([0.0])  # the start; every later look at the clock is past the limit
    with pytest.raises(GeneratorFailed, match="did not end within 100 s"):
        run(task, clock=lambda: next(times, 1000.0))
    assert not task_folders[0].exists()


def test_an_edge_case_generation_without_a_time_limit_has_no_limit_of_the_workers_either():
    assert edge_case_generation().run_limit_s is None


def test_a_generator_that_cannot_be_started_fails_the_task(task_folders):
    with pytest.raises(OSError):
        generate_fecs(edge_case_generation(), EdgeCaseGenerationChannel(), command=(os.path.join(os.path.dirname(__file__), "no-such-generator"), "job", "-folder"), pool_size=1)
    assert not task_folders[0].exists()


def test_each_generator_gets_its_share_of_the_containers_memory():
    assert generator_environment(1, {"PATH": "/bin", "JAVA_OPTS": "-Xmx1g"}) == {"PATH": "/bin", "JAVA_OPTS": "-XX:MaxRAMPercentage=75"}
    assert generator_environment(2, {})["JAVA_OPTS"] == "-XX:MaxRAMPercentage=37.5"
    assert generator_environment(3, {})["JAVA_OPTS"] == "-XX:MaxRAMPercentage=25"


def test_the_pool_size_comes_from_the_containers_environment(monkeypatch):
    seen = []
    monkeypatch.setenv("WORKER_COUNT", "3")
    monkeypatch.setattr(worker, "generator_environment", lambda pool_size: seen.append(pool_size) or dict(os.environ))
    generate_fecs(edge_case_generation(), EdgeCaseGenerationChannel(), command=STAND_IN_COMMAND)
    assert seen == [3]


def test_a_status_line_is_told_from_a_log_line():
    assert status_of('scenegems-status {"message":"generating","progress":0.17,"phase":"generating","models_found":17}') == ("generating", 0.17, {"phase": "generating", "models_found": 17})
    assert status_of('scenegems-status {"message":"loading"}') == ("loading", None, {})
    assert status_of("Loading the problem") is None and status_of("scenegems-status not json") is None and status_of('scenegems-status {"progress":1}') is None


def test_the_pools_worker_generates_its_task_with_the_images_generator(monkeypatch):
    seen = []
    monkeypatch.setattr(worker, "generate_fecs", lambda task, channel: seen.append((task.request_id, channel)))
    worker.run_edge_case_generation_worker(edge_case_generation(), "channel")
    assert seen == [("r1", "channel")] and worker.GENERATOR_COMMAND == ("generate-models", "job", "-folder")
