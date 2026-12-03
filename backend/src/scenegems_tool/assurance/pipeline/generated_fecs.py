"""The FECs a campaign's edge case generation tasks found, each a class of its own.

Each edge case generation task runs one scope with one seed and returns the FECs it found, in the
order it found them, each as a functional scenario artifact (pinned by its sha256) with its
vessel and obstacle counts. As soon as the task is complete its FECs join the campaign, whatever
the other edge case generation tasks do: the FEC at an index of its result is the class
generated/<scope>.<replica>/<index> (campaign_inputs.generated_class_id), which names the task
(found_by: task id, path, scope index, replica index and the FEC's index in the task's result).
The ids follow the plan and not the order the tasks end in. FECs are not compared with those of
other tasks: one that several tasks find is a class of each. Pure: the engine reads the tasks and
writes the classes.
"""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Tuple


@dataclass(frozen=True)
class FoundFec:
    """One FEC in one edge case generation task's result."""

    sha256: str
    vessel_count: int
    obstacle_count: int
    index: int  # its position in the task's result

    def to_json(self) -> Dict[str, Any]:
        return {"sha256": self.sha256, "vessel_count": self.vessel_count, "obstacle_count": self.obstacle_count, "index": self.index}

    @classmethod
    def from_json(cls, value: Dict[str, Any]) -> "FoundFec":
        return cls(sha256=str(value["sha256"]), vessel_count=int(value["vessel_count"]), obstacle_count=int(value["obstacle_count"]), index=int(value["index"]))


@dataclass(frozen=True)
class EdgeCaseGenerationResult:
    """The FECs one edge case generation task found."""

    task_id: int
    path: str
    scope_index: int
    replica_index: int
    fecs: Tuple[FoundFec, ...] = ()

    def finder(self, fec: FoundFec) -> Dict[str, Any]:
        return {"task_id": self.task_id, "path": self.path, "scope_index": self.scope_index, "replica_index": self.replica_index, "index": fec.index}


@dataclass(frozen=True)
class GeneratedFec:
    """A FEC of the campaign: the edge case generation task that found it, its index there, its content and counts."""

    scope_index: int
    replica_index: int
    index: int
    sha256: str
    vessel_count: int
    obstacle_count: int
    found_by: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)  # the one task that found it


def generated_fecs_of(result: EdgeCaseGenerationResult) -> List[GeneratedFec]:
    """The FECs an edge case generation task found, in index order."""
    return [
        GeneratedFec(
            scope_index=result.scope_index,
            replica_index=result.replica_index,
            index=fec.index,
            sha256=fec.sha256,
            vessel_count=fec.vessel_count,
            obstacle_count=fec.obstacle_count,
            found_by=(result.finder(fec),),
        )
        for fec in sorted(result.fecs, key=lambda found: found.index)
    ]
