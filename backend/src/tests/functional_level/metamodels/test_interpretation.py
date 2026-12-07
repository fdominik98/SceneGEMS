"""Interpretations: the objects a unary relation holds for, with their values, and the pairs a binary one holds for."""

from functional_level.metamodels.functional_object import FuncObject
from functional_level.metamodels.interpretation import VesselInterpretation, VesselTypeInterpretation, headOnInterpretation, inBowSectorOfInterpretation

OWN_SHIP, TARGET_SHIP, OTHER = FuncObject(0), FuncObject(1), FuncObject(2)


def test_a_binary_interpretation_holds_the_pairs_added_in_their_direction():
    in_bow = inBowSectorOfInterpretation()
    in_bow.add(OWN_SHIP, TARGET_SHIP)
    in_bow.add(OWN_SHIP, TARGET_SHIP)
    assert len(in_bow) == 1 and list(in_bow) == [(OWN_SHIP, TARGET_SHIP)]
    assert in_bow.contains((OWN_SHIP, TARGET_SHIP)) and not in_bow.contains((TARGET_SHIP, OWN_SHIP))
    assert in_bow.name == "inBowSector" and inBowSectorOfInterpretation()._data == set(), "every interpretation has pairs of its own"


def test_two_directional_adds_the_reverse_of_every_pair():
    head_on = headOnInterpretation()
    head_on.add(OWN_SHIP, TARGET_SHIP)
    head_on.make_two_directional()
    assert set(head_on) == {(OWN_SHIP, TARGET_SHIP), (TARGET_SHIP, OWN_SHIP)}


def test_the_relations_of_an_object_say_which_side_of_the_pair_it_is():
    in_bow = inBowSectorOfInterpretation()
    in_bow.add(OWN_SHIP, TARGET_SHIP)
    in_bow.add(OTHER, OWN_SHIP)
    assert in_bow.get_relation_descs(OWN_SHIP) == {("inBowSector", 1, TARGET_SHIP), ("inBowSector", 2, OTHER)}
    assert in_bow.get_relation_descs(TARGET_SHIP) == {("inBowSector", 2, OWN_SHIP)}


def test_the_intersection_keeps_the_pairs_every_interpretation_has():
    first, second = inBowSectorOfInterpretation(), inBowSectorOfInterpretation()
    first.add(OWN_SHIP, TARGET_SHIP)
    first.add(OWN_SHIP, OTHER)
    second.add(OWN_SHIP, OTHER)
    assert set(inBowSectorOfInterpretation.intersection(first, second)) == {(OWN_SHIP, OTHER)}


def test_a_unary_interpretation_holds_objects_with_their_values_and_unites_with_another():
    types = VesselTypeInterpretation()
    types.add(OWN_SHIP, "OSPassengerShip")
    assert types.contains(OWN_SHIP) and not types.contains(TARGET_SHIP)
    assert (types.first, types.get_value(OWN_SHIP), types.name_with_value(OWN_SHIP)) == (OWN_SHIP, "OSPassengerShip", "VesselType_OSPassengerShip")
    others = VesselTypeInterpretation()
    others.add(TARGET_SHIP, "CargoShip")
    united = VesselTypeInterpretation.union(types, others)
    assert {object for (object,) in united} == {OWN_SHIP, TARGET_SHIP} and united.get_value(TARGET_SHIP) == "CargoShip"
    vessels = VesselInterpretation()
    vessels.add(OWN_SHIP)
    assert vessels.get_value(OWN_SHIP) == "" and vessels.get_value(OTHER) == "", "an object without a value has an empty one"
