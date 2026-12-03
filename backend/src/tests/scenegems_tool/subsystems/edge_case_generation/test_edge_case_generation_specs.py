"""The edge case generation document names what the job runs: its literals are checked against the code."""

from pathlib import Path

from scenegems_tool.architecture.architecture_model import ROLE_STEP
from scenegems_tool.assurance.campaign.campaign_config import EdgeCaseGenerationConfig
from scenegems_tool.cluster.fingerprints.components import EDGE_CASE_GENERATION_IMAGE
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.cluster.worker_node.jobs import edge_case_generation_job
from scenegems_tool.subsystems.edge_case_generation import edge_case_generation_specs as specs
from scenegems_tool.subsystems.edge_case_generation import edge_case_generation_types, edge_case_generation_worker, edge_cases
from scenegems_tool.subsystems.edge_case_generation.edge_case_generation_specs import edge_case_generation_document
from scenegems_tool.subsystems.subsystem_spec import default_measured_facts
from utils.file_system_utils import BACKEND_ROOT
from utils.image_names import image_repository

SOURCE_ROOT = Path(BACKEND_ROOT) / "src"
REPOSITORY_ROOT = Path(BACKEND_ROOT).parent


def test_the_literals_match_the_job_the_image_and_the_defaults():
    assert specs.JOB_TYPE == JobType.EDGE_CASE_GENERATION.value
    assert specs.IMAGE_REPOSITORY == image_repository(EDGE_CASE_GENERATION_IMAGE)
    assert specs.GENERATOR_COMMAND == " ".join(edge_case_generation_worker.GENERATOR_COMMAND) + " <task folder>"
    assert specs.REQUEST == edge_case_generation_types.GENERATE_EDGE_CASES_TASK
    assert specs.DEFAULT_SCOPE == edge_cases.DEFAULT_SCOPE
    section = EdgeCaseGenerationConfig(specification="class A.", scope="A = 1")
    assert (specs.DEFAULT_TIMEOUT_S, specs.DEFAULT_MAX_FECS) == (section.timeout_s, section.max_fecs)
    assert specs.DEFAULT_TIMEOUT_S == edge_case_generation_job.DEFAULT_TIMEOUT_S


def test_the_request_flows_through_the_problem_and_the_generator_to_the_fecs():
    document = edge_case_generation_document()
    assert [lane.id for lane in document.lanes] == ["entry", "problem", "edge_case_generation", "output"]
    edges = {(edge.source.split("/")[1], edge.target.split("/")[1]) for edge in document.edges}
    assert edges == {
        ("request", "colregs_specification"),
        ("request", "scope_bounds"),
        ("colregs_specification", "refinery"),
        ("scope_bounds", "refinery"),
        ("refinery", "fec_sources"),
    }


def test_the_request_says_how_the_pool_runs_it():
    document = edge_case_generation_document()
    [request] = [node for node in document.nodes if node.lane == "entry"]
    facts = {fact.key: fact.value for fact in request.facts}
    assert (request.id, facts["request"]) == ("edge_case_generation/request", "generate-edge-cases")
    assert "whole edge case generation" in facts["tasks"] and "slots" in facts["pool"] and "random seed" in facts["seed"]
    assert "sensor/edge_cases" in facts["publishes"] and "exec/feedback" in facts["publishes"] and "queued" in facts["task_states"]
    assert facts["max_fecs"] == specs.DEFAULT_MAX_FECS, "the request's own parameters stay"


def test_every_interface_of_the_metamodel_is_implemented():
    document = edge_case_generation_document()
    assert {node.id for node in document.metamodel_nodes} == {node.implements for node in document.nodes}


def test_it_is_the_first_step_of_the_chain_and_names_its_job_type():
    document = edge_case_generation_document()
    assert (document.role, document.step, document.takes, document.gives) == (ROLE_STEP, "Edge case generation", "a specification and a scope", "FECs")
    assert document.job_types == (JobType.EDGE_CASE_GENERATION.value,)


def test_every_code_location_in_the_repository_exists():
    document = edge_case_generation_document()
    locations = [str(fact.value) for node in document.nodes for fact in node.facts if fact.key == "code"]
    locations += [node.code for node in document.metamodel_nodes if node.code]
    for location in locations:
        if location == specs.UPSTREAM:
            continue  # the generator lives in the Refinery repository
        root = REPOSITORY_ROOT if location.startswith("backend/") else SOURCE_ROOT
        assert (root / location).exists(), location


def test_the_measured_edge_case_generation_times_are_shown_on_the_generator():
    document = edge_case_generation_document(default_measured_facts())
    generator = next(node for node in document.nodes if node.id == "edge_case_generation/refinery")
    measured = {fact.key: fact.value for fact in generator.facts if fact.measured}
    assert measured == {"fecs_one_target_ship": 7, "fecs_two_target_ships": 28, "fecs_two_target_ships_one_obstacle": 28}
    assert generator.evidence
