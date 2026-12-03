"""The input of an edge case generation: the specification text and the scope, as operators write them.

A specification is Refinery source: the metamodel (enums and classes), the predicates and the well-formedness
constraints (error predicates) of a scenario family, the first part of every FEC specification in the catalog, and
whatever the family fixes (the default pins the own ship). The scope says how many instances of a class a model has:

    TS = 2, StaticObstacle = 0        exactly two target ships, no static obstacle
    TS = 1..3                         one to three target ships

Entries are separated by commas; each is `<class> = <count>` or `<class> = <lower>..<upper>`. Both bounds must be
whole numbers, since the edge case generation only ends when every upper bound is finite. parse_scope gives the entries in the
form the Refinery generator takes them (`TS=2`, `TS=1..3`).

A generated model is the specification's metamodel and constraints as given, followed by the model (its instances and
relations, the fixed ones included), so it reads as a FEC specification of the catalog does: functional_level/models/model_parser.py parses it from its first `declare`.

The generator names an object it creates after its class, with the first letter in lower case and a number per class
(`tS1`, `staticObstacle1`). catalog_object_names gives such objects the names the catalog uses (`ts1`, `obst1`), so
a FEC reads the same wherever it comes from. generated_fecs makes the subsystem's result of the generator's: every
model as a functional scenario with the catalog's names, with its counts.
"""

import hashlib
import re
from functools import lru_cache
from typing import Any, Dict, List, Mapping, Sequence, Tuple

from utils.file_system_utils import ASSET_FOLDER

DEFAULT_SPECIFICATION_FILE = f"{ASSET_FOLDER}/edge_cases/default_specification.problem"
DEFAULT_SCOPE = "TS = 2, StaticObstacle = 0"
MAX_SCOPE_COUNT = 1000  # a typo guard: no scenario family has this many vessels

# The instances a model declares, as the class catalog counts them (assurance/campaign/class_catalog.py)
_VESSEL = re.compile(r"^(?:OS|TS)\(\w+\)\.\s*$", re.MULTILINE)
_STATIC_OBSTACLE = re.compile(r"^StaticObstacle\(\w+\)\.\s*$", re.MULTILINE)
# The objects of a model and their classes, to give them the catalog's names (catalog_object_names)
_DECLARE = re.compile(r"^[ \t]*declare\b", re.MULTILINE)
_CLASS = re.compile(r"^[ \t]*(?:abstract[ \t]+)?class[ \t]+([A-Za-z_]\w*)", re.MULTILINE)
_TYPE_ASSERTION = re.compile(r"^[ \t]*([A-Za-z_]\w*)\(([A-Za-z_]\w*)\)\.", re.MULTILINE)
_IDENTIFIER = re.compile(r"(?<!\w)(?<!::)[A-Za-z_]\w*(?!\w|::)")  # a whole name that is not part of a qualified one (TS::new)
_CATALOG_STEMS = {"TS": "ts", "StaticObstacle": "obst"}
_ENTRY = re.compile(r"^\s*(?P<type>[A-Za-z_]\w*)\s*=\s*(?P<lower>\d+)\s*(?:\.\.\s*(?P<upper>\d+)\s*)?$")


class ScopeError(ValueError):
    """A scope that is not a list of `<class> = <count>` or `<class> = <lower>..<upper>` entries."""


def normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def parse_scope(scope: str) -> Tuple[str, ...]:
    """The scope's entries as the generator takes them (`TS=2`, `StaticObstacle=0..1`), in the order given; raises ScopeError."""
    entries = [entry for entry in scope.split(",")]
    if not scope.strip():
        raise ScopeError("the scope is empty; give at least one entry such as TS = 2")
    parsed = []
    seen = set()
    for entry in entries:
        match = _ENTRY.match(entry)
        if match is None:
            raise ScopeError(f"{entry.strip()!r} is not a scope entry; write <class> = <count> or <class> = <lower>..<upper>, for example TS = 2 or TS = 1..3")
        name, lower = match.group("type"), int(match.group("lower"))
        upper = int(match.group("upper")) if match.group("upper") is not None else lower
        if upper < lower:
            raise ScopeError(f"{entry.strip()!r}: the upper bound {upper} is below the lower bound {lower}")
        if upper > MAX_SCOPE_COUNT:
            raise ScopeError(f"{entry.strip()!r}: a scope bound is at most {MAX_SCOPE_COUNT}")
        if name in seen:
            raise ScopeError(f"the scope names {name} twice")
        seen.add(name)
        parsed.append(f"{name}={lower}" if upper == lower else f"{name}={lower}..{upper}")
    return tuple(parsed)


def count_instances(model: str) -> Tuple[int, int]:
    """(vessels, static obstacles) a generated model declares: its own ship and target ships, its obstacles."""
    return len(_VESSEL.findall(model)), len(_STATIC_OBSTACLE.findall(model))


def _generated_stem(class_name: str) -> str:
    """The stem the generator gives the objects of a class: the class name with its first letter in lower case."""
    return class_name[:1].lower() + class_name[1:]


def _catalog_stem(class_name: str) -> str:
    """The stem the catalog would give them: `ts` for TS, `obst` for StaticObstacle, else the leading capitals in lower case."""
    known = _CATALOG_STEMS.get(class_name)
    if known is not None:
        return known
    capitals = len(class_name) - len(class_name.lstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZ"))
    if capitals == len(class_name):
        return class_name.lower()
    # an acronym keeps the capital that starts the next word: OSPassenger gives osPassenger
    lowered = max(capitals - 1, 1)
    return class_name[:lowered].lower() + class_name[lowered:]


def catalog_object_names(model: str) -> str:
    """A generated model with the objects the generator named (`tS1`, `staticObstacle1`) named as in the catalog (`ts1`, `obst1`).

    Only the model is rewritten, from its first `declare`: the specification before it stays as given, the names of
    its predicates' variables included. An object keeps its name when it is not one the generator gives an object of
    a class of the text, and when the new name is already taken in the model.
    """
    start = _DECLARE.search(model)
    if start is None:
        return model
    specification, part = model[: start.start()], model[start.start() :]
    classes = set(_CLASS.findall(model))
    taken = set(_IDENTIFIER.findall(part)) | classes
    renamed: Dict[str, str] = {}
    for class_name, name in _TYPE_ASSERTION.findall(part):
        if class_name not in classes or name in renamed:
            continue
        stem = _generated_stem(class_name)
        number = name[len(stem) :]
        if not name.startswith(stem) or not number.isdigit():
            continue
        new_name = _catalog_stem(class_name) + number
        if new_name == name or new_name in taken:
            continue
        renamed[name] = new_name
        taken.add(new_name)
    if not renamed:
        return model
    return specification + _IDENTIFIER.sub(lambda match: renamed.get(match.group(0), match.group(0)), part)


def edge_case_generation_hash(specification: str, scope: str) -> str:
    """The hash that pins what an edge case generation starts from: the specification with LF line endings and the scope's entries."""
    return edge_case_generations_hash(specification, (scope,))


def edge_case_generations_hash(specification: str, scopes: Sequence[str]) -> str:
    """The hash that pins what the edge case generations of several scopes start from: the specification with LF line endings and each scope's entries, in order.

    For one scope it is edge_case_generation_hash, so a campaign stored with one scope keeps its hash. The
    order counts: it numbers the FECs found. Raises ScopeError for no scope or one that does not parse.
    """
    if not scopes:
        raise ScopeError("an edge case generation takes at least one scope")
    canonical = normalize_newlines(specification) + "\n\x00" + "\x00".join(",".join(parse_scope(scope)) for scope in scopes)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@lru_cache(maxsize=1)
def default_specification() -> str:
    """The specification the control node ships: the catalog's metamodel and constraints with the own ship fixed."""
    with open(DEFAULT_SPECIFICATION_FILE, encoding="utf-8") as file:
        return normalize_newlines(file.read())


# What the generator says about a whole edge case generation, kept as it is in the result
RESULT_SUMMARY_FIELDS = ("stop_reason", "complete", "models_found", "max_models", "random_seed", "elapsed_s", "message")


def generated_fecs(generated: Mapping[str, Any]) -> Dict[str, Any]:
    """The result of an edge case generation from the generator's: the models' sources as functional scenarios with the catalog's object names, with their counts.

    functional_scenarios are the FECs in the order they were found, fecs their index and their vessel and obstacle
    counts; the summary fields say how the edge case generation ended. ValueError for a generator result without its models' sources.
    """
    models = generated.get("models")
    if not isinstance(models, list):
        raise ValueError("the model generator returned no model list")
    fecs: List[Dict[str, int]] = []
    scenarios: List[str] = []
    for index, model in enumerate(models):
        source = model.get("source") if isinstance(model, Mapping) else None
        if not isinstance(source, str) or not source.strip():
            raise ValueError(f"the model generator returned model {index} without its source")
        source = catalog_object_names(normalize_newlines(source))
        vessels, obstacles = count_instances(source)
        fecs.append({"index": index, "vessel_count": vessels, "obstacle_count": obstacles})
        scenarios.append(source)
    result: Dict[str, Any] = {field: generated.get(field) for field in RESULT_SUMMARY_FIELDS}
    result["fecs"] = fecs
    result["functional_scenarios"] = scenarios
    return result
