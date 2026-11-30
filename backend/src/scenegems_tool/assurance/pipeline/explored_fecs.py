"""The FECs a campaign's exploration tasks found, merged into one class each.

Each exploration task explores one scope with one seed and returns the FECs it found, in the
order it found them, each as a functional scenario artifact (pinned by its sha256) with its
vessel and obstacle counts. Tasks of other scopes or seeds may find the same FEC. Once every
exploration task has ended, the FECs of those that completed are merged by content hash: they
are numbered 0, 1, 2, ... (class explored/<n>, campaign_inputs.explored_class_id) in scope,
replica and index order, by the first task that found each, and each records every task that
found it (found_by: task id, path, scope index, replica index and the FEC's index in that
task's result), in the same order. A FEC keeps the counts of its first finder. Pure: the engine
reads the tasks and writes the classes.
"""

from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Sequence, Tuple


@dataclass(frozen=True)
class FoundFec:
    """One FEC in one exploration task's result."""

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
class ExplorationResult:
    """The FECs one exploration task found."""

    task_id: int
    path: str
    scope_index: int
    replica_index: int
    fecs: Tuple[FoundFec, ...] = ()

    def finder(self, fec: FoundFec) -> Dict[str, Any]:
        return {"task_id": self.task_id, "path": self.path, "scope_index": self.scope_index, "replica_index": self.replica_index, "index": fec.index}


@dataclass(frozen=True)
class ExploredFec:
    """A FEC of the campaign: its number, content and counts, and the exploration tasks that found it."""

    number: int
    sha256: str
    vessel_count: int
    obstacle_count: int
    found_by: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)


def merge_explored(results: Iterable[ExplorationResult]) -> List[ExploredFec]:
    """The distinct FECs of the results by content hash, numbered in scope, replica and index order, each with every task that found it."""
    ordered: Sequence[ExplorationResult] = sorted(results, key=lambda result: (result.scope_index, result.replica_index, result.task_id))
    first: Dict[str, FoundFec] = {}
    finders: Dict[str, List[Dict[str, Any]]] = {}
    for result in ordered:
        for fec in sorted(result.fecs, key=lambda found: found.index):
            if fec.sha256 not in first:
                first[fec.sha256] = fec
                finders[fec.sha256] = []
            finders[fec.sha256].append(result.finder(fec))
    return [
        ExploredFec(number=number, sha256=sha256, vessel_count=fec.vessel_count, obstacle_count=fec.obstacle_count, found_by=tuple(finders[sha256]))
        for number, (sha256, fec) in enumerate(first.items())
    ]
