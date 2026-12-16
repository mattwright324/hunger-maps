"""Estimate how hard each crafting recipe is to learn and to supply with materials.

Reads the CSVs in data/ and writes output/recipe_difficulty.csv.

Effort is counted in matches; hours also include CHATEAU_MINUTES between matches. A match
is one map where every placement spawns (or not) once, and there is time for
SEARCHES_PER_MATCH searches (containers, kills or node harvests) and room for BAG_SLOTS stacks.
To collect an amount of an item over m matches, the best sources are searched first, each at
most m times its presence per match. The answer is the smallest m where the searches fit in
the time and the stacks fit in the bag.

Locked containers also cost a key per opening, priced as the searches it takes to find one.
Gold (vendor prices) is converted to matches using a typical match's coin: the average loot
value per unlocked search times SEARCHES_PER_MATCH.

Vendors are only used for materials that can't be looted or crafted: stock is random and
limited, and at the gold conversion rate nearly every buyable material would look free.
"""
import argparse
import csv
import json
import math
import os

ARGUMENT_PARSER = argparse.ArgumentParser(description=__doc__)
ARGUMENT_PARSER.add_argument("--data-dir", default="data/", help="directory containing source CSVs")
ARGUMENT_PARSER.add_argument("--output-dir", default="output/", help="directory for the report CSV")
ARGUMENTS, _ = ARGUMENT_PARSER.parse_known_args()

DATA_FOLDER = os.path.join(ARGUMENTS.data_dir, "")
OUTPUT_FOLDER = os.path.join(ARGUMENTS.output_dir, "")
MAPS = ["map01", "map02", "map03"]

MINUTES_PER_MATCH = 30
CHATEAU_MINUTES = 15  # Between matches: crafting at stations, NPCs and queueing
SEARCHES_PER_MINUTE = 2.5  # Estimate, including travel and fights
SEARCHES_PER_MATCH = MINUTES_PER_MATCH * SEARCHES_PER_MINUTE
BAG_SLOTS = 18
# Upper bound of matches for ratings 1-5. A recipe is learned once, materials are needed every craft.
RECIPE_RATING_BOUNDS = [1, 10, 100, 1000]
MATERIAL_RATING_BOUNDS = [0.1, 1, 10, 100]

def read_csv(name):
    with open(os.path.join(DATA_FOLDER, name), newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))

def num(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default

def fraction(row):
    """Exact Weight / WeightSum; WeightPercent is rounded to 4 decimals."""
    weight_sum = num(row["WeightSum"])
    return num(row["Weight"]) / weight_sum if weight_sum else num(row["WeightPercent"]) / 100

### Loading

ITEMS = {row["ItemName"]: row for row in read_csv("inventory_items.csv")}

def display(item):
    return (ITEMS.get(item) or {}).get("DisplayName") or item

def value(item):
    return num((ITEMS.get(item) or {}).get("Value"))

def stack_size(item):
    """Average quantity of one loot drop."""
    row = ITEMS.get(item) or {}
    low = num(row.get("LootGenMin"), 0) or num(row.get("LootGenMax"), 1)
    high = num(row.get("LootGenMax"), 0) or low
    return (low + high) / 2

def max_stack(item):
    """Units per bag slot; items without MaxStackSize take a slot each."""
    return num((ITEMS.get(item) or {}).get("MaxStackSize"), 1) or 1

LOOT_TABLES = {}
for row in read_csv("loot_tables.csv"):
    p = fraction(row)
    if p and row["ObjectName"] != "Nothing":
        LOOT_TABLES.setdefault(row["TableName"], []).append((row["ObjectName"], p))

def source_yields(rows):
    """Expected units of each item per search of a loot source.

    Rolls average (MinEntries + MaxEntries) / 2. AlwaysSpawn tables take one roll each, the
    remaining rolls pick a table by weight."""
    rolls = (num(rows[0]["MinEntries"], 1) + max(num(rows[0]["MinEntries"], 1), num(rows[0]["MaxEntries"], 1))) / 2
    always = [row for row in rows if row["AlwaysSpawn"] == "True"]
    random_rolls = max(0.0, rolls - len(always))
    yields = {}
    for row in rows:
        picks = 1 if row in always else random_rolls * fraction(row)
        for item, p in LOOT_TABLES.get(row["TableName"], []):
            yields[item] = yields.get(item, 0) + picks * p * stack_size(item)
    return yields

source_rows = {}
for row in read_csv("loot_sources.csv"):
    if row["TableName"]:
        source_rows.setdefault(row["SourceName"], []).append(row)
SOURCE_YIELDS = {name: source_yields(rows) for name, rows in source_rows.items()}

AI_TABLES = {}
for row in read_csv("ai_tables.csv"):
    if row["LootSource"]:
        AI_TABLES.setdefault(row["TableName"], []).append((row["LootSource"], row["DisplayName"] or row["ObjectName"], fraction(row)))

RESOURCE_NODES = {row["ResourceKey"]: row for row in read_csv("resource_nodes.csv")}

VENDORS = {}
for row in read_csv("vendor_data.csv"):
    best = VENDORS.get(row["ObjectName"])
    if not best or fraction(row) > best[1]:
        VENDORS[row["ObjectName"]] = (row["TableName"], fraction(row))

GRANTED = {row["RecipeName"]: row for row in read_csv("profession_rewards.csv")}

RECIPES = {}
for row in read_csv("recipe_materials.csv"):
    recipe = RECIPES.setdefault(row["RecipeName"], {"item": row["ItemName"], "materials": []})
    recipe["materials"].append((row["Material"], num(row["Amount"])))
RECIPES_FOR = {}
for name, recipe in RECIPES.items():
    RECIPES_FOR.setdefault(recipe["item"], []).append(name)

RECIPE_LEVELS = {}
for row in read_csv("recipe_items.csv"):
    RECIPE_LEVELS[row["ItemName"]] = (row["Profession"].replace("Profession.", ""), row["Level"])

### Placements: how often each source spawns per match and what one search yields

PLACED = {map_name: {} for map_name in MAPS}  # map -> source key -> expected placements per match
YIELDS = {}  # source key -> {item: units per search}
LABELS = {}  # source key -> readable name
LOCKS = {}   # source key -> key item needed to open it

def place(map_name, key, label, presence, yields, lock=None):
    if presence <= 0 or not yields:
        return
    if lock:
        key += "|" + lock
        label += f" ({display(lock)})"
        LOCKS[key] = lock
    PLACED[map_name][key] = PLACED[map_name].get(key, 0) + presence
    YIELDS[key] = yields
    LABELS[key] = label

for map_name in MAPS:
    for row in read_csv(f"{map_name}_components.csv"):
        extra = json.loads(row["JSON"] or "{}")
        node = RESOURCE_NODES.get(extra.get("node_tag"))
        presence = num(row["Chance"], 100) / 100
        if node:
            level = int(num(node["RequiredLevel"]))
            gate = f" ({extra.get('harvestable_by', '').replace('Profession.', '')} {level})" if level > 1 else ""
            amount = (num(node["MinAmount"]) + num(node["MaxAmount"])) / 2
            place(map_name, "node:" + node["ResourceKey"], node["DisplayName"] + gate, num(node["SpawnChance"], 100) / 100, {node["Item"]: amount})
        elif row["LootSource"]:
            place(map_name, row["LootSource"], row["LootSource"], presence, SOURCE_YIELDS.get(row["LootSource"]), extra.get("keyed"))
        elif row["AISpawner"]:
            for loot_source, monster, p in AI_TABLES.get(row["AISpawner"], []):
                place(map_name, loot_source, monster, p, SOURCE_YIELDS.get(loot_source))
        if extra.get("grant_items"):
            place(map_name, "grant:" + row["OuterType"], row["DisplayName"] or row["OuterType"], presence,
                  {item: num(count) for item, count in extra["grant_items"].items()})

### Planning matches

INF = math.inf
SEARCH_COST = {}  # source key -> searches per opening, including the key

def sources_of(map_name, item):
    """[(units per search, searches per opening, source key)], best first."""
    sources = []
    for key, presence in PLACED[map_name].items():
        rate = YIELDS[key].get(item, 0)
        cost = SEARCH_COST.get(key, 1)
        if rate > 0 and cost < INF:
            sources.append((rate, cost, key))
    sources.sort(key=lambda source: source[0] / source[1], reverse=True)
    return sources

_sources_cache = {}

def cached_sources(map_name, item):
    key = (map_name, item)
    if key not in _sources_cache:
        _sources_cache[key] = sources_of(map_name, item)
    return _sources_cache[key]

def gather(map_name, item, amount, matches):
    """Searches to collect amount of item over a number of matches: (searches, [(source key, units)])"""
    searches, used = 0.0, []
    for rate, cost, key in cached_sources(map_name, item):
        units = min(amount, matches * PLACED[map_name][key] * rate)
        searches += units / rate * cost
        used.append((key, units))
        amount -= units
        if amount <= 1e-9:
            return searches, used
    return INF, used

def plan(map_name, needs):
    """Fewest matches on one map to collect needs {item: amount}: (matches, limited by)"""
    slots = sum(amount / max_stack(item) for item, amount in needs.items())

    def fits(matches):
        searches = sum(gather(map_name, item, amount, matches)[0] for item, amount in needs.items())
        return searches <= matches * SEARCHES_PER_MATCH and slots <= matches * BAG_SLOTS

    low, high = 1e-6, 1e7
    if not fits(high):
        return INF, ""
    for _ in range(40):
        middle = math.sqrt(low * high)
        low, high = (low, middle) if fits(middle) else (middle, high)
    return high, "bag" if slots >= high * BAG_SLOTS * 0.99 else "time"

_best_map_cache = {}

def best_map(item, amount):
    """(matches, map, limited by) for one item on its best map"""
    key = (item, amount)
    if key not in _best_map_cache:
        options = []
        for map_name in MAPS:
            matches, limit = plan(map_name, {item: amount})
            options.append((matches, map_name, limit))
        _best_map_cache[key] = min(options, key=lambda option: option[0])
    return _best_map_cache[key]

def plan_needs(needs):
    """Matches for a set of raw needs, each item farmed on its best map: (matches, limited by)"""
    by_map = {}
    for item, amount in needs.items():
        if amount > 0:
            by_map.setdefault(best_map(item, amount)[1], {})[item] = amount
    total, limits = 0.0, set()
    for map_name, map_needs in by_map.items():
        matches, limit = plan(map_name, map_needs)
        total += matches
        limits.add(limit)
    return total, "bag" if "bag" in limits else "time"

def top_sources(item, amount, count=3):
    matches, map_name, _ = best_map(item, amount)
    if matches == INF:
        return ""
    by_label = {}
    for key, units in gather(map_name, item, amount, matches)[1]:
        by_label[LABELS[key]] = by_label.get(LABELS[key], 0) + units
    total = sum(by_label.values()) or 1
    used = sorted(by_label.items(), key=lambda use: use[1], reverse=True)
    return f"{map_name}: " + ", ".join(f"{label} {units / total:.0%}" for label, units in used[:count] if units > 0)

# Keys are priced from unlocked sources only, then locked sources get the key's searches added
for key, lock in LOCKS.items():
    SEARCH_COST[key] = INF
for key, lock in LOCKS.items():
    matches = best_map(lock, 1)[0]
    SEARCH_COST[key] = 1 + matches * SEARCHES_PER_MATCH
_sources_cache.clear()
_best_map_cache.clear()

def coin_per_match():
    """Average loot value of an unlocked search, times the searches in a match."""
    coin, searches = 0.0, 0.0
    for placed in PLACED.values():
        for key, presence in placed.items():
            if key not in LOCKS:
                coin += presence * sum(rate * value(item) for item, rate in YIELDS[key].items())
                searches += presence
    return coin / searches * SEARCHES_PER_MATCH

COIN_PER_MATCH = coin_per_match()

### Costs

def recipe_profession(recipe):
    profession, level = RECIPE_LEVELS.get(RECIPES[recipe]["item"], ("?", "?"))
    return f"{profession} {level}"

def vendor_text(item):
    vendor, stock = VENDORS[item]
    return f"buy {vendor.replace('DA_', '')} for {value(item):.0f} ({stock:.2%} stock weight)"

def fmt_amount(amount):
    return f"{amount:g}"

_expand_cache = {}
_in_progress = set()

def expand(item, amount):
    """Cheapest way to get amount of item: (raw needs {item: amount}, coin, matches, description)"""
    key = (item, amount)
    if key in _expand_cache:
        return _expand_cache[key]
    if item in _in_progress:
        return {}, 0.0, INF, "cycle"
    _in_progress.add(item)

    options = []
    matches = best_map(item, amount)[0]
    if matches < INF:
        options.append(({item: amount}, 0.0, matches, f"loot {top_sources(item, amount)}"))
    for recipe in RECIPES_FOR.get(item, []):
        needs, coin, path = expand_recipe(recipe, amount)
        options.append((needs, coin, plan_needs(needs)[0] + coin / COIN_PER_MATCH, f"craft {recipe_profession(recipe)}: {path}"))
    if item in VENDORS and all(option[2] == INF for option in options):
        coin = amount * value(item)
        options.append(({}, coin, coin / COIN_PER_MATCH, vendor_text(item)))

    _in_progress.discard(item)
    best = min(options, default=({}, 0.0, INF, "unobtainable"), key=lambda option: option[2])
    _expand_cache[key] = best
    return best

def expand_recipe(recipe, crafts=1):
    """Raw needs for a number of crafts: (needs, coin, description)"""
    needs, coin, parts = {}, 0.0, []
    for material, amount in RECIPES[recipe]["materials"]:
        material_needs, material_coin, matches, how = expand(material, amount * crafts)
        if matches == INF:
            needs[material] = INF
        for item, units in material_needs.items():
            needs[item] = needs.get(item, 0) + units
        coin += material_coin
        parts.append(f"{fmt_amount(amount * crafts)}x {display(material)} ({how})")
    return needs, coin, "; ".join(parts)

def needs_matches(needs, coin, scale=1.0):
    if any(amount == INF for amount in needs.values()):
        return INF, ""
    matches, limit = plan_needs({item: amount * scale for item, amount in needs.items()})
    return matches + coin * scale / COIN_PER_MATCH, limit

def crafts_per_match(needs, coin):
    """How many crafts one match of farming supplies: (crafts, limited by)"""
    if needs_matches(needs, coin)[0] == INF:
        return 0.0, ""
    low, high = 1e-6, 1e6
    for _ in range(40):
        middle = math.sqrt(low * high)
        low, high = (middle, high) if needs_matches(needs, coin, middle)[0] <= 1 else (low, middle)
    return low, needs_matches(needs, coin, low)[1]

def recipe_cost(recipe):
    """Cheapest way to learn a recipe: (matches, description). Level band rewards cost 0."""
    if recipe in GRANTED:
        band = GRANTED[recipe]
        return 0.0, f"granted at {band['Profession'].replace('Profession.', '')} {band['MinLevel']}"
    options = []
    matches = best_map(recipe, 1)[0]
    if matches < INF:
        options.append((matches, f"loot {top_sources(recipe, 1)}"))
    if recipe in VENDORS:
        options.append((value(recipe) / COIN_PER_MATCH, vendor_text(recipe)))
    return min(options, default=(INF, "not found in loot or vendors"), key=lambda option: option[0])

def rating(matches, bounds):
    if matches == 0:
        return 0
    if matches == INF:
        return ""
    return 1 + sum(matches > bound for bound in bounds)

def fmt_number(number, digits=2):
    if number == INF:
        return ""
    return f"{number:.{digits}g}" if number < 1 else f"{number:.{digits + 1}g}" if number < 1000 else f"{number:.0f}"

def hours(matches):
    return matches * (MINUTES_PER_MATCH + CHATEAU_MINUTES) / 60

def main():
    ARGUMENT_PARSER.parse_args()
    os.makedirs(OUTPUT_FOLDER, exist_ok=True)
    rows = []
    for row in read_csv("recipe_items.csv"):
        recipe = next(iter(RECIPES_FOR.get(row["ItemName"], [])), None)
        if not recipe:
            continue
        learn_matches, learn_how = recipe_cost(recipe)
        needs, coin, material_how = expand_recipe(recipe)
        material_matches, _ = needs_matches(needs, coin)
        crafts, limit = crafts_per_match(needs, coin)
        profit = num(row["Profit"])
        profit_per_hour = crafts * profit / hours(1) if crafts else INF
        rows.append([row["Profession"], row["Level"], recipe, row["ItemName"], row["DisplayName"], row["Value"],
                     row["MaterialCost"], row["Profit"],
                     fmt_number(learn_matches), fmt_number(hours(learn_matches)), rating(learn_matches, RECIPE_RATING_BOUNDS), learn_how,
                     fmt_number(material_matches), rating(material_matches, MATERIAL_RATING_BOUNDS), fmt_number(crafts), limit,
                     "" if profit_per_hour == INF else f"{profit_per_hour:.0f}", material_how])

    output_csv = os.path.join(OUTPUT_FOLDER, "recipe_difficulty.csv")
    with open(output_csv, "w", newline="", encoding="utf-8") as csvfile:
        writer = csv.writer(csvfile)
        writer.writerow(["Profession", "Level", "RecipeName", "ItemName", "DisplayName", "Value", "MaterialCost", "Profit",
                         "RecipeMatches", "RecipeHours", "RecipeRating", "RecipeSource",
                         "MaterialMatches", "MaterialRating", "CraftsPerMatch", "LimitedBy", "ProfitPerHour", "MaterialPath"])
        writer.writerows(rows)
    print(f"Coin per match: {COIN_PER_MATCH:.0f}")
    print(f"Wrote {len(rows)} rows to {output_csv}")

if __name__ == "__main__":
    main()
