import json

import pytest

from scenegems_tool.persistence.stores.task_output_query import (
    MAX_CONDITION_RULES,
    MAX_RULE_CONDITIONS,
    RuleCondition,
    RuleFilter,
    TaskOutputFilter,
    parse_rule_filter,
    relation_scope,
)


def test_a_rule_filter_parses_with_the_defaults_of_a_condition():
    parsed = parse_rule_filter(json.dumps({"conditions": [{}, {"vessel": "own_ship", "outcome": "not_failed", "scope": "maneuver", "rules": ["Rule 16: A", "Rule 16: A", "Rule 8(b): B"]}]}))
    assert parsed == RuleFilter((RuleCondition(), RuleCondition(vessel="own_ship", outcome="not_failed", scope="maneuver", rules=("Rule 16: A", "Rule 8(b): B"))), "all")
    assert parse_rule_filter('{"match": "any", "conditions": [{"vessel": "ts2", "outcome": "passed"}]}') == RuleFilter((RuleCondition(vessel="ts2", outcome="passed"),), "any")
    assert not TaskOutputFilter(rule_filter=parsed).is_empty


@pytest.mark.parametrize(
    "text, message",
    [
        ("not json", "not JSON"),
        ("[]", "an object"),
        ('{"conditions": [], "extra": 1}', "unknown keys"),
        ('{"match": "every", "conditions": [{}]}', "match is all or any"),
        ('{"conditions": []}', "1 to"),
        ('{"conditions": [1]}', "condition 1 is an object"),
        ('{"conditions": [{}, {"who": "os"}]}', "condition 2 has unknown keys"),
        ('{"conditions": [{"outcome": "won"}]}', "outcome is one of"),
        ('{"conditions": [{"scope": "fleet"}]}', "scope is one of"),
        ('{"conditions": [{"vessel": ""}]}', "vessel is a non-empty text"),
        ('{"conditions": [{"rules": "Rule 16"}]}', "rules is a list"),
        ('{"conditions": [{"rules": [16]}]}', "a rule is a non-empty text"),
    ],
)
def test_a_rule_filter_that_does_not_parse_names_what_is_wrong(text, message):
    with pytest.raises(ValueError, match=message):
        parse_rule_filter(text)


def test_a_rule_filter_has_a_limit_of_conditions_and_rules():
    parse_rule_filter(json.dumps({"conditions": [{}] * MAX_RULE_CONDITIONS}))
    with pytest.raises(ValueError):
        parse_rule_filter(json.dumps({"conditions": [{}] * (MAX_RULE_CONDITIONS + 1)}))
    with pytest.raises(ValueError):
        parse_rule_filter(json.dumps({"conditions": [{"rules": [f"Rule {index}" for index in range(MAX_CONDITION_RULES + 1)]}]}))


def test_the_scope_of_a_relation_is_a_pair_or_a_vessels_own_manoeuvre():
    assert relation_scope("os - ts1") == "pair" and relation_scope("OS_0 - TS_1") == "pair"
    assert relation_scope("os - os") == "maneuver" and relation_scope("TS_1 - TS_1") == "maneuver"
    assert relation_scope("") is None and relation_scope("0->1") is None and relation_scope("os - ") is None and relation_scope("a - b - c") is None
