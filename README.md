# Hunger Maps

- https://mattw.io/hunger-maps/

A map tool focused on fast map knowledge ideal for use while live in a match.

- Interactive 2D maps with loot, NPC, and creature locations
- Hand-drawn overlays showing terrain, cave, and dungeon layouts
- Easy to read icons with color variants
  - Hunger
    - Bloats - Green
    - Minibosses - Deep Red
    - Special - Purple
  - Loot
    - Darker the lower the spawn chance
    - Golder the higher the average value
  - Traps
    - Louder sound traps in red
    - Explosive and bleed traps in red
    - Poison traps in green
    - Everything else is gray
  - Quest
    - Main quests in bright green
    - Daily, weekly, and monthly quests in teal
  - Professions
    - Every gathering resource has its relevant profession icon
- Hand drawn Chateau map
- Secondary icons indicating what doors and containers are locked
- As well as additional filters for loot rarity, average value, height, and more

Run `python fmodel_json2.py` after exporting the FModel source data to generate the map and
vendor CSVs plus `output/item_difficulty.csv` and `output/recipe_difficulty.csv`. To run either
report separately, use `python item_difficulty.py --data-dir <csv-directory> --output <csv-path>` or
`python recipe_difficulty.py --data-dir <csv-directory> --output-dir <report-directory>`; both
default to the existing `data/` and `output/` folders.