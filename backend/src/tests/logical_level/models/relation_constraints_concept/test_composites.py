"""Terms and clauses of relation constraints: a term adds the penalties of its components up, a clause takes the least."""

from logical_level.constraint_satisfaction.assignments import Assignments
from logical_level.constraint_satisfaction.evaluation_cache import EvaluationCache
from logical_level.models.penalty import Penalty
from logical_level.models.relation_constraints_concept.composites import RelationConstrClause, RelationConstrComposite, RelationConstrTerm


class Fixed(RelationConstrComposite):
    """A component with a penalty of its own, whatever the assignments."""

    def __init__(self, value: float):
        super().__init__(set())
        self.value = value

    def _evaluate_penalty(self, eval_cache: EvaluationCache) -> Penalty:
        return Penalty(self.value, {}, {})

    def __repr__(self) -> str:
        return f"fixed {self.value}"


def test_a_term_adds_the_penalties_of_its_components_up():
    term = RelationConstrTerm({Fixed(1.5), Fixed(0.0), Fixed(2.0)})
    assert term.evaluate_penalty(Assignments()).value == 3.5
    assert not term.holds(EvaluationCache(Assignments()))
    assert RelationConstrTerm({Fixed(0.0)}).holds(EvaluationCache(Assignments()))


def test_a_clause_takes_the_least_penalty_of_its_components():
    clause = RelationConstrClause({Fixed(1.5), Fixed(0.0), Fixed(2.0)})
    assert clause.evaluate_penalty(Assignments()).value == 0.0
    assert clause.holds(EvaluationCache(Assignments()))
    assert RelationConstrClause({Fixed(1.5), Fixed(2.0)}).evaluate_penalty(Assignments()).value == 1.5


def test_a_term_of_clauses_holds_when_every_clause_has_a_component_that_holds():
    holds = RelationConstrTerm({RelationConstrClause({Fixed(0.0), Fixed(4.0)}), RelationConstrClause({Fixed(0.0)})})
    fails = RelationConstrTerm({RelationConstrClause({Fixed(0.0), Fixed(4.0)}), RelationConstrClause({Fixed(3.0), Fixed(4.0)})})
    assert holds.holds(EvaluationCache(Assignments()))
    assert fails.evaluate_penalty(Assignments()).value == 3.0


def test_a_term_without_components_holds_and_the_default_components_are_not_shared():
    term = RelationConstrTerm()
    assert term.components == set() and term.evaluate_penalty(Assignments()).is_zero
    term.components.add(Fixed(1.0))
    assert RelationConstrTerm().components == set() and RelationConstrClause().components == set()
    clause = RelationConstrClause()
    clause.components.add(Fixed(1.0))
    assert RelationConstrClause().components == set()
    given = {Fixed(2.0)}
    assert RelationConstrTerm(given).components is given, "the set given is the one kept"
