"""What the engine knows of one campaign while it works on it: its record, its config, its stage graph and payload builder, the input per class."""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple, Union

from sqlalchemy.orm import Session

from scenegems_tool.assurance.campaign.campaign_config import CampaignConfig, CampaignStep, FunctionalScenarioInput, InputItem, campaign_config_from_dict
from scenegems_tool.assurance.campaign.campaign_inputs import input_of_class, input_source_of, is_generated_class
from scenegems_tool.assurance.campaign.class_catalog import ClassCatalog
from scenegems_tool.assurance.pipeline.payload_builder import PayloadBuilder, environment_of, required_fingerprints, stack_key
from scenegems_tool.assurance.pipeline.stage_graph import StageGraph
from scenegems_tool.cluster.protocol.artifacts import TEXT_MEDIA_TYPE, ArtifactKind
from scenegems_tool.persistence.stores import AssuranceStores, CampaignRecord, TaskRecord


@dataclass
class CampaignContext:
    campaign: CampaignRecord
    config: CampaignConfig
    graph: StageGraph
    builder: PayloadBuilder
    content_hashes: Dict[str, str] = field(default_factory=dict)  # class id to the content hash the campaign pinned
    generated_fecs: Dict[str, Dict[str, Any]] = field(default_factory=dict)  # generated class id to the reference of its functional scenario artifact
    found_by: Dict[str, List[Dict[str, Any]]] = field(default_factory=dict)  # generated class id to the edge case generation task that found it (every one, before 2026-12)

    @property
    def campaign_id(self) -> str:
        return self.campaign.campaign_id

    @property
    def pinned(self) -> Dict[str, str]:
        return self.campaign.pinned_fingerprints

    @staticmethod
    def scenario_name(task: TaskRecord) -> str:
        """The task as a calibration reference and post-hoc scenario id: <class id>#<path>."""
        return f"{task.class_id}#{task.path}"

    def input_of(self, class_id: str) -> Optional[Union[FunctionalScenarioInput, InputItem]]:
        """The functional scenario or item a class stands for; None for a catalog class."""
        return input_of_class(self.config, class_id)

    def task_input(self, class_id: str) -> Tuple[Optional[str], Optional[Dict]]:
        """What a new root task of the class records as its input: (input_artifact, input_source); (None, None) for a catalog class and for an edge case generation task.

        A generated FEC's source is the edge case generation task that found it (the first, for a campaign from before 2026-12).
        """
        if is_generated_class(class_id):
            source = None
            found = self.found_by.get(class_id) or []
            if found:
                source = {"campaign_id": self.campaign_id, "task_id": found[0]["task_id"], "step": CampaignStep.EDGE_CASE_GENERATION.value}
            return self.content_hashes.get(class_id), source
        found_input = self.input_of(class_id)
        if found_input is None:
            return None, None
        return found_input.ref.sha256, input_source_of(found_input) if isinstance(found_input, InputItem) else None

    def stack(self, run_index: int) -> Dict:
        return stack_key(self.config, run_index)

    def environment(self, run_index: int) -> Dict:
        return environment_of(self.config, run_index)

    def run_fingerprints(self, run_index: int) -> Dict[str, str]:
        """The pinned fingerprints of the images of a run's components (the simulation subsystem, and SITL and Gazebo on the ArduPilot layers): what calibration results are keyed by."""
        return required_fingerprints(self.graph.run_components(run_index), self.pinned)


class CampaignContexts:
    """Contexts per campaign and config version, with the parsed config kept across ticks."""

    def __init__(self, stores: AssuranceStores, catalog: Optional[ClassCatalog] = None):
        self._stores = stores
        self._catalog = catalog
        self._configs: Dict[Tuple[str, int], Tuple[CampaignConfig, StageGraph, PayloadBuilder]] = {}
        self._classes: Dict[str, Tuple[Dict[str, str], Dict[str, Dict[str, Any]], Dict[str, List[Dict[str, Any]]]]] = {}
        self._campaigns: Dict[str, CampaignRecord] = {}

    def refresh(self, campaigns) -> None:
        """The campaigns the engine works on in this step, as just read."""
        self._campaigns = {campaign.campaign_id: campaign for campaign in campaigns}

    def update(self, campaign: CampaignRecord) -> None:
        if campaign.campaign_id in self._campaigns:
            self._campaigns[campaign.campaign_id] = campaign

    def forget_classes(self, campaign_id: str) -> None:
        """The campaign's classes changed (its edge case generations added their FECs): they are read again for the next context."""
        self._classes.pop(campaign_id, None)

    def campaign_ids(self):
        return list(self._campaigns)

    def get(self, campaign_id: str, session: Session, version: Optional[int] = None) -> Optional[CampaignContext]:
        """The context of an unfinished campaign, at the given config version (its current one by default)."""
        campaign = self._campaigns.get(campaign_id)
        if campaign is None:
            return None
        version = campaign.config_version if version is None else version
        cached = self._configs.get((campaign_id, version))
        if cached is None:
            record = self._stores.campaigns.config_version(campaign_id, version, session=session)
            config = campaign_config_from_dict(record.config)
            cached = (config, StageGraph(config), PayloadBuilder(config, self._catalog))
            self._configs[(campaign_id, version)] = cached
        config, graph, builder = cached
        hashes, generated_fecs, found_by = self._classes_of(campaign_id, graph, session)
        return CampaignContext(campaign=campaign, config=config, graph=graph, builder=builder, content_hashes=hashes, generated_fecs=generated_fecs, found_by=found_by)

    def _classes_of(self, campaign_id: str, graph: StageGraph, session: Session):
        """The content hashes of the campaign's classes and, for a campaign that generates edge cases, the references of the generated FECs' artifacts and who found them."""
        cached = self._classes.get(campaign_id)
        if cached is not None:
            return cached
        records = self._stores.tasks.list_classes(campaign_id, session=session)
        hashes = {record.class_id: record.content_hash for record in records}
        references: Dict[str, Dict[str, Any]] = {}
        found_by: Dict[str, List[Dict[str, Any]]] = {}
        if graph.generates_edge_cases:
            for record in records:
                if not is_generated_class(record.class_id):
                    continue
                found_by[record.class_id] = [dict(entry) for entry in record.found_by or ()]
                artifact = self._stores.artifacts.get(record.content_hash, session=session)
                if artifact is not None:
                    references[record.class_id] = {
                        "sha256": record.content_hash,
                        "size_bytes": artifact.size_bytes,
                        "kind": ArtifactKind.FUNCTIONAL_SCENARIO.value,
                        "media_type": artifact.media_type or TEXT_MEDIA_TYPE,
                    }
        found = (hashes, references, found_by)
        self._classes[campaign_id] = found
        return found
