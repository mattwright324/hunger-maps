"""Estimate item drop odds and compare acquisition effort within each rarity.

Reads inventory, loot, resource-node, AI, and map CSVs from data/ and writes
output/item_difficulty.csv. Map odds assume listed placements refresh each match
and roll independently; the report does not include crafting, vendors, routes, or
the time and combat cost of reaching a source.
"""
import argparse
import csv
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parent
MAPS = ("map01", "map02", "map03")
OUTPUT_COLUMNS = (
    "ItemType", "ItemName", "DisplayName", "Value", "Rarity",
    "SourceCount", "PlacementCount", "SourceTypes", "BestSource", "BestSourceKey",
    "BestSourceType", "BestSourceMap", "BestSourceRestrictions", "BestSourceDropRatePercent",
    "BestSourceSpawnChancePercent", "BestEncounterDropChancePercent", "BestMap",
    "BestMapAtLeastOneChancePercent", "ExpectedMatchesPerDrop",
    "Map01AtLeastOneChancePercent", "Map01ExpectedItemBearingEncountersPerMatch",
    "Map02AtLeastOneChancePercent", "Map02ExpectedItemBearingEncountersPerMatch",
    "Map03AtLeastOneChancePercent", "Map03ExpectedItemBearingEncountersPerMatch",
    "RarityMedianMatchesPerDrop", "RelativeDifficultyVsRarityMedian", "KeepOrSell",
)


def read_csv(path):
    with open(path, newline="", encoding="utf-8") as file:
        return list(csv.DictReader(file))


def number(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def probability(value):
    return min(1.0, max(0.0, value))


def percent_probability(value, default=100.0):
    return probability(number(value, default) / 100.0)


def is_true(value):
    return str(value).strip().lower() in ("true", "1", "yes")


def weighted_probabilities(rows):
    """Return normalized probabilities for weighted rows, including zero-weight rows."""
    if not rows:
        return []
    denominator = max((number(row.get("WeightSum")) for row in rows), default=0.0)
    weights = [max(0.0, number(row.get("Weight"))) for row in rows]
    if denominator <= 0:
        denominator = sum(weights)
    if denominator <= 0:
        return [0.0 for _ in rows]
    return [weight / denominator for weight in weights]


def loot_table_probabilities(rows):
    """Compute one-roll item odds per table; repeated item rows contribute together."""
    by_table = defaultdict(list)
    for row in rows:
        by_table[row.get("TableName", "")].append(row)

    result = {}
    for table, table_rows in by_table.items():
        weights = [max(0.0, number(row.get("Weight"))) for row in table_rows]
        denominator = max((number(row.get("WeightSum")) for row in table_rows), default=0.0)
        if denominator <= 0:
            denominator = sum(weights)
        if denominator <= 0:
            result[table] = {}
            continue
        item_weights = defaultdict(float)
        for row, weight in zip(table_rows, weights):
            item = row.get("ObjectName", "")
            if item and item != "Nothing":
                item_weights[item] += weight
        result[table] = {item: probability(weight / denominator) for item, weight in item_weights.items()}
    return result


def source_drop_probability(rows, table_probabilities, item):
    """Probability of at least one item from a source opening, averaging roll counts."""
    if not rows:
        return 0.0

    always_rows = [row for row in rows if is_true(row.get("AlwaysSpawn"))]
    random_weights = weighted_probabilities(rows)
    random_item_chance = sum(
        weight * table_probabilities.get(row.get("TableName", ""), {}).get(item, 0.0)
        for row, weight in zip(rows, random_weights)
    )
    always_miss = math.prod(
        1.0 - table_probabilities.get(row.get("TableName", ""), {}).get(item, 0.0)
        for row in always_rows
    )

    first = rows[0]
    minimum = max(0, int(number(first.get("MinEntries"), 1)))
    maximum = max(minimum, int(number(first.get("MaxEntries"), minimum or 1)))
    outcomes = []
    for rolls in range(minimum, maximum + 1):
        random_rolls = max(0, rolls - len(always_rows))
        miss = always_miss * (1.0 - random_item_chance) ** random_rolls
        outcomes.append(1.0 - miss)
    return probability(sum(outcomes) / len(outcomes)) if outcomes else 0.0


def source_item_probabilities(source_name, source_rows, table_probabilities, items):
    """Resolve either a multi-roll loot source or a direct one-roll loot table."""
    if source_name in source_rows:
        return {
            item: source_drop_probability(source_rows[source_name], table_probabilities, item)
            for item in items
        }
    return dict(table_probabilities.get(source_name, {}))


def weighted_alternative_probability(spawn_chance, alternatives, item_drop_chances):
    """Chance an AI placement yields an item across mutually exclusive AI choices."""
    selected_item_chance = sum(
        selection_chance * item_drop_chances.get(source, 0.0)
        for source, selection_chance in alternatives.items()
    )
    return probability(spawn_chance * selected_item_chance)


def aggregate_encounter_probability(encounter_chances):
    """Chance of at least one success across independent map placements."""
    return probability(1.0 - math.prod(1.0 - probability(chance) for chance in encounter_chances))


def rarity_comparisons(records):
    """Add same-rarity effort baselines and keep/sell guidance to item records."""
    groups = defaultdict(list)
    for record in records:
        if record["Rarity"] and record["ExpectedMatchesPerDrop"]:
            groups[record["Rarity"]].append(record["ExpectedMatchesPerDrop"])
    baselines = {rarity: median(values) for rarity, values in groups.items()}

    for record in records:
        baseline = baselines.get(record["Rarity"])
        if baseline is None or not record["ExpectedMatchesPerDrop"]:
            record["RarityMedianMatchesPerDrop"] = ""
            record["RelativeDifficultyVsRarityMedian"] = ""
            record["KeepOrSell"] = "Unassessed"
            continue
        relative = record["ExpectedMatchesPerDrop"] / baseline if baseline else 1.0
        record["RarityMedianMatchesPerDrop"] = baseline
        record["RelativeDifficultyVsRarityMedian"] = relative
        if relative > 1.0 + 1e-9:
            record["KeepOrSell"] = "Keep"
        elif relative < 1.0 - 1e-9:
            record["KeepOrSell"] = "Sell"
        else:
            record["KeepOrSell"] = "Typical"
    return records


def analyze_data(data_dir):
    """Analyze inventory and map data; return one report row per inventory row."""
    data_dir = Path(data_dir)
    inventory = read_csv(data_dir / "inventory_items.csv")
    table_probs = loot_table_probabilities(read_csv(data_dir / "loot_tables.csv"))

    source_rows = defaultdict(list)
    for row in read_csv(data_dir / "loot_sources.csv"):
        if row.get("TableName"):
            source_rows[row["SourceName"]].append(row)

    ai_rows = defaultdict(list)
    for row in read_csv(data_dir / "ai_tables.csv"):
        ai_rows[row.get("TableName", "")].append(row)

    node_rows = {
        row["ResourceKey"]: row for row in read_csv(data_dir / "resource_nodes.csv")
        if row.get("ResourceKey")
    }
    all_items = {row.get("ItemName", "") for row in inventory if row.get("ItemName")}
    source_cache = {}

    def get_source_items(source_name):
        if source_name not in source_cache:
            source_cache[source_name] = source_item_probabilities(
                source_name, source_rows, table_probs, all_items
            )
        return source_cache[source_name]

    map_events = {map_name: defaultdict(list) for map_name in MAPS}
    item_sources = defaultdict(set)
    item_placements = defaultdict(set)
    item_source_types = defaultdict(set)
    item_candidates = defaultdict(list)

    def add_candidate(item, *, source_id, source_key, label, kind, map_name,
                      presence, selection, drop_chance, restrictions=""):
        encounter_chance = probability(presence * selection * drop_chance)
        if encounter_chance <= 0:
            return
        item_sources[item].add(source_id)
        item_source_types[item].add(kind)
        item_candidates[item].append({
            "source_id": source_id,
            "source_key": source_key,
            "label": label or source_key,
            "kind": kind,
            "map": map_name,
            "presence": probability(presence * selection),
            "drop": probability(drop_chance),
            "effective": encounter_chance,
            "restrictions": restrictions,
        })

    for map_name in MAPS:
        seen_placements = set()
        for row in read_csv(data_dir / f"{map_name}_components.csv"):
            outer_name = row.get("OuterName", "")
            placement_id = outer_name or f"row:{len(seen_placements)}"
            if placement_id in seen_placements:
                continue
            seen_placements.add(placement_id)

            extra = json.loads(row.get("JSON") or "{}")
            presence = percent_probability(row.get("Chance"), 100.0)
            event_parts = defaultdict(list)

            node = node_rows.get(extra.get("node_tag"))
            if node:
                item = node.get("Item", "")
                node_presence = presence * percent_probability(node.get("SpawnChance"), 100.0)
                profession = extra.get("harvestable_by", "").replace("Profession.", "")
                required_level = int(number(node.get("RequiredLevel")))
                restriction_parts = []
                if profession:
                    restriction_parts.append(profession)
                if required_level > 1 or profession:
                    restriction_parts.append(f"level {required_level}")
                label = node.get("DisplayName") or node.get("ResourceKey")
                restrictions = "; ".join(restriction_parts)
                event_parts[item].append(node_presence)
                add_candidate(
                    item, source_id="node:" + node.get("ResourceKey", ""),
                    source_key=node.get("ResourceKey", ""), label=label, kind="Resource node",
                    map_name=map_name, presence=presence,
                    selection=percent_probability(node.get("SpawnChance"), 100.0),
                    drop_chance=1.0, restrictions=restrictions,
                )
                item_placements[item].add((map_name, placement_id))

            source_name = row.get("LootSource", "")
            contains = extra.get("contains", {}) or {}
            parent_summarizes_loot_nodes = (
                row.get("OuterType") != "LootNode" and number(contains.get("LootNode")) > 0
            )
            if source_name and not node and not parent_summarizes_loot_nodes:
                source_items = get_source_items(source_name)
                kind = "Loose" if row.get("OuterType") == "LootNode" or source_name.startswith("LIT_") else "Container"
                source_label = row.get("DisplayName") or (
                    f"Loose loot ({source_name})" if kind == "Loose" else source_name
                )
                keyed = extra.get("keyed")
                restrictions = f"Key: {keyed}" if keyed else ""
                for item, drop_chance in source_items.items():
                    if drop_chance <= 0:
                        continue
                    event_parts[item].append(presence * drop_chance)
                    add_candidate(
                        item, source_id=f"{kind.lower()}:{source_name}", source_key=source_name,
                        label=source_label, kind=kind, map_name=map_name, presence=presence,
                        selection=1.0, drop_chance=drop_chance, restrictions=restrictions,
                    )
                    item_placements[item].add((map_name, placement_id))

            ai_table = row.get("AISpawner", "")
            if ai_table and not node:
                alternatives = defaultdict(lambda: {"chance": 0.0, "labels": set()})
                table_rows = ai_rows.get(ai_table, [])
                for alternative, choice_chance in zip(table_rows, weighted_probabilities(table_rows)):
                    source = alternative.get("LootSource", "")
                    if not source or source == "Nothing" or choice_chance <= 0:
                        continue
                    alternatives[source]["chance"] += choice_chance
                    label = alternative.get("DisplayName") or alternative.get("ObjectName", "")
                    if label:
                        alternatives[source]["labels"].add(label)

                for item in all_items:
                    item_chances = {
                        source: get_source_items(source).get(item, 0.0)
                        for source in alternatives
                    }
                    event_chance = weighted_alternative_probability(
                        presence,
                        {source: values["chance"] for source, values in alternatives.items()},
                        item_chances,
                    )
                    if event_chance > 0:
                        event_parts[item].append(event_chance)
                        item_placements[item].add((map_name, placement_id))

                for source, values in alternatives.items():
                    labels = ", ".join(sorted(values["labels"])) or source
                    for item, drop_chance in get_source_items(source).items():
                        if drop_chance <= 0:
                            continue
                        add_candidate(
                            item, source_id="monster:" + source, source_key=source,
                            label=labels, kind="Monster", map_name=map_name,
                            presence=presence, selection=values["chance"],
                            drop_chance=drop_chance,
                        )

            grants = extra.get("grant_items", {}) or {}
            if presence > 0:
                grant_label = row.get("DisplayName") or row.get("OuterType") or outer_name
                for item, count in grants.items():
                    if number(count) <= 0:
                        continue
                    event_parts[item].append(presence)
                    add_candidate(
                        item, source_id="grant:" + (row.get("OuterType") or grant_label),
                        source_key=row.get("OuterType") or grant_label, label=grant_label,
                        kind="Direct grant", map_name=map_name, presence=presence,
                        selection=1.0, drop_chance=1.0,
                    )
                    item_placements[item].add((map_name, placement_id))

            for item, parts in event_parts.items():
                event_chance = probability(1.0 - math.prod(1.0 - probability(part) for part in parts))
                if event_chance > 0:
                    map_events[map_name][item].append(event_chance)

    records = []
    for inventory_row in inventory:
        item = inventory_row.get("ItemName", "")
        map_results = {}
        for map_name in MAPS:
            event_chances = map_events[map_name].get(item, [])
            map_results[map_name] = {
                "chance": aggregate_encounter_probability(event_chances),
                "expected": sum(event_chances),
            }
        best_map = max(MAPS, key=lambda map_name: map_results[map_name]["chance"])
        best_map_chance = map_results[best_map]["chance"]
        expected_matches = 1.0 / best_map_chance if best_map_chance > 0 else ""

        candidates = item_candidates.get(item, [])
        best_candidate = max(candidates, key=lambda candidate: candidate["effective"], default=None)
        record = {
            "ItemType": inventory_row.get("ItemType", ""),
            "ItemName": item,
            "DisplayName": inventory_row.get("DisplayName", ""),
            "Value": inventory_row.get("Value", ""),
            "Rarity": inventory_row.get("Rarity", "").replace("Rarity.", ""),
            "SourceCount": len(item_sources.get(item, set())),
            "PlacementCount": len(item_placements.get(item, set())),
            "SourceTypes": ", ".join(sorted(item_source_types.get(item, set()))),
            "BestSource": best_candidate["label"] if best_candidate else "",
            "BestSourceKey": best_candidate["source_key"] if best_candidate else "",
            "BestSourceType": best_candidate["kind"] if best_candidate else "",
            "BestSourceMap": best_candidate["map"] if best_candidate else "",
            "BestSourceRestrictions": best_candidate["restrictions"] if best_candidate else "",
            "BestSourceDropRatePercent": round(best_candidate["drop"] * 100.0, 6) if best_candidate else "",
            "BestSourceSpawnChancePercent": round(best_candidate["presence"] * 100.0, 6) if best_candidate else "",
            "BestEncounterDropChancePercent": round(best_candidate["effective"] * 100.0, 6) if best_candidate else "",
            "BestMap": best_map if best_map_chance > 0 else "",
            "BestMapAtLeastOneChancePercent": round(best_map_chance * 100.0, 6) if best_map_chance > 0 else "",
            "ExpectedMatchesPerDrop": round(expected_matches, 6) if expected_matches else "",
        }
        for map_name in MAPS:
            record[map_name.capitalize() + "AtLeastOneChancePercent"] = round(
                map_results[map_name]["chance"] * 100.0, 6
            )
            record[map_name.capitalize() + "ExpectedItemBearingEncountersPerMatch"] = round(
                map_results[map_name]["expected"], 6
            )
        records.append(record)

    return rarity_comparisons(records)


def write_report(records, output_path):
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=OUTPUT_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(records)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data", help="directory containing source CSVs")
    parser.add_argument("--output", type=Path, default=ROOT / "output" / "item_difficulty.csv")
    args = parser.parse_args()
    report = analyze_data(args.data_dir)
    write_report(report, args.output)
    print(f"Wrote {len(report)} inventory items to {args.output}")


if __name__ == "__main__":
    main()