import * as data from "data";
import {spawns} from "data";
import * as pixi from "pixi";
import {app, mapOverlaySprite, mapSprite, markerSprites, world} from "pixi";
import {controls, dom_ready, elements, refreshLabels} from "dom";
import {loadTexture} from "textures";
import {
    createSelectionMemory,
    meetsMinimumValue,
    rememberSelection,
    restoreSelection
} from "./filter-state.mjs";

(async function () {
    'use strict';

    const debug = new URLSearchParams(window.location.search).has("debug");
    const filterSelections = createSelectionMemory();
    const markerSearchCache = new WeakMap();
    let searchTimeout = null;

    function normalizeSearchFields(fields) {
        return fields.map(field => String(field ?? "").toLowerCase());
    }

    function markerSearchFields(marker) {
        let cached = markerSearchCache.get(marker);
        if (cached) return cached;

        const row = marker.row;
        const values = [marker.readable.displayName, row.OuterType, marker.class, marker.descriptors];
        if (row.SpawnChance) values.push(row.SpawnChance + " (" + row.ChanceType + ")");
        if (row.LootSource) values.push(row.LootSource);
        if (row.AISpawner) values.push(row.AISpawner);
        data.AI_TABLES[row.AISpawner]?.forEach(creature => {
            values.push(creature.DisplayName, creature.ObjectName);
        });

        if (row.CsvJson?.node_tag) {
            const resource = data.RESOURCE_NODES[row.CsvJson.node_tag];
            if (resource) {
                values.push(resource.Item);
                const item = data.ITEMS[resource.Item];
                if (item) values.push(item["DisplayName"]);
            }
        }

        if (row.CsvJson?.health) values.push(row.CsvJson.health);
        if (row.CsvJson?.keyed) values.push(row.CsvJson.keyed);
        if (row.CsvJson?.instruction) values.push(row.CsvJson.instruction);
        if (row.CsvJson?.grant_items) {
            Object.keys(row.CsvJson.grant_items).forEach(itemId => {
                values.push(itemId);
                const item = data.ITEMS[itemId];
                if (item) values.push(item["DisplayName"]);
            });
        }

        cached = {fields: normalizeSearchFields(values), lootFields: new Map()};
        markerSearchCache.set(marker, cached);
        return cached;
    }

    function markerLootSearchFields(marker, rangeIndex, cached) {
        if (cached.lootFields.has(rangeIndex)) return cached.lootFields.get(rangeIndex);

        const values = [];
        const tableData = marker.tableData;
        if (tableData) {
            const rangeValue = [1 / 32, 1 / 128, 1 / 1024, 1 / 8192, 1 / Infinity][rangeIndex];
            tableData.forEach(loot => {
                const realTable = data.LOOT_SOURCE_TABLES[loot["LootSource"]];
                if (realTable) {
                    realTable.forEach(row => {
                        if (Number(row["WeightPercent"]) / 100 >= rangeValue) {
                            values.push(row["ObjectName"]);
                            const item = data.ITEMS[row["ObjectName"]];
                            if (item) values.push(item["DisplayName"]);
                        }
                    });
                }
                if (!marker.row.AISpawner && Number(loot["WeightPercent"]) / 100 >= rangeValue) {
                    values.push(loot["ObjectName"]);
                    const item = data.ITEMS[loot["ObjectName"]];
                    if (item) values.push(item["DisplayName"]);
                }
            });
        }
        marker.searchableLootValues(rangeIndex).forEach(value => values.push(value));

        const fields = normalizeSearchFields(values);
        cached.lootFields.set(rangeIndex, fields);
        return fields;
    }

    try {
        await dom_ready();
    } catch (e) {
        console.error("Failed to initialize:", e);
        throw e;
    }

    controls.mapSelect.addEventListener("change", () => loadMapAndPreset(controls.mapSelect.value));

    const filterSelects = [
        ["npc", controls.npcSelect],
        ["lootSource", controls.lootSourceSelect],
        ["loose", controls.looseSelect],
        ["environment", controls.envSelect],
        ["creature", controls.creatureSelect],
        ["quest", controls.questSelect],
        ["spawns", controls.spawnsSelect],
        ["other", controls.otherSelect]
    ];
    filterSelects.forEach(([key, select]) => select.on("change", () => {
        rememberSelection(filterSelections, key, select.getValue(), Object.keys(select.options));
        applySearchImmediately();
    }));

    controls.zoomIn.addEventListener("click", pixi.zoomIn);
    controls.zoomOut.addEventListener("click", pixi.zoomOut);
    controls.resetMapView.addEventListener("click", pixi.fitMapSpriteToCanvas);
    controls.sidebarToggle.addEventListener("click", () => {
        const collapsed = document.getElementById("appLayout").classList.toggle("sidebar-collapsed");
        const label = collapsed ? "Show filters sidebar" : "Hide filters sidebar";
        controls.sidebarToggle.setAttribute("aria-label", label);
        controls.sidebarToggle.setAttribute("title", label);
        controls.sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
    });
    controls.filterMinimumValue.addEventListener("change", () => {
        controls.minimumValue.disabled = !controls.filterMinimumValue.checked;
        applySearchImmediately();
    });
    controls.minimumValue.addEventListener("input", applySearchImmediately);

    controls.mapSelect.dispatchEvent(new Event('change'));

    controls.showOverlay.addEventListener("change", () => {
        mapOverlaySprite.visible = controls.showOverlay.checked;
        pixi.render();
    })

    async function loadMapTextures(mapId, preset) {
        const [texture, overlay] = await Promise.all([loadTexture(preset.texture), loadTexture(preset.overlay)]);
        mapSprite.texture = texture;
        mapOverlaySprite.texture = overlay;
        pixi.render();
    }

    async function loadMapAndPreset(mapId) {
        cancelScheduledSearch();
        pixi.clearMarkers();
        const preset = data.presets[mapId];
        document.getElementById('map-banner').style.backgroundImage = `url('${preset.thumbnail}')`;
        mapSprite.texture = null;
        mapOverlaySprite.texture = null;
        loadMapTextures(mapId, preset);
        pixi.fitMapSpriteToCanvas();

        document.getElementById("scale").value = preset.scale;
        document.getElementById("offsetX").value = preset.offsetX;
        document.getElementById("offsetY").value = preset.offsetY;
        document.getElementById("rotation").value = preset.rotation;

        preset.data().forEach(marker => world.addChild(marker.container));
        pixi.scaleMarkersToZoom();

        const sprites = pixi.markerSprites();
        const markers = sprites.map(sprite => sprite._marker).filter(m => m);

        let minZ = Infinity;
        let maxZ = -Infinity;

        markers.filter(marker => marker.class && !(marker.class === "other" || marker.class === "environment")).forEach(marker => {
            minZ = Math.min(minZ, marker.row.Z);
            maxZ = Math.max(maxZ, marker.row.Z);
        })

        controls.sliderHeight.min = minZ.toFixed(2);
        controls.sliderHeight.max = maxZ.toFixed(2) - 300;

        function applySavedSelection(ts, selectionKey, options) {
            const selection = restoreSelection(filterSelections, selectionKey, options);
            ts.setValue(selection, true);
            rememberSelection(filterSelections, selectionKey, selection, options);
        }

        function loadMultiselectF(ts, selectionKey, keyFunc, textFunc) {
            const options = [];
            markers.forEach(marker => {
                const key = keyFunc(marker);
                if (key && !options.includes(key)) options.push(key);
            });
            ts.clear(true);
            ts.clearOptions();
            options.sort().forEach(opt => ts.addOption({
                value: opt,
                text: textFunc ? textFunc(opt) : opt
            }));
            applySavedSelection(ts, selectionKey, options);
        }

        function loadMultiselectClass(ts, selectionKey, classType, textFunc) {
            const options = [];
            markers.forEach(marker => {
                const displayName = marker.readable.displayName;
                if (marker.class === classType && !options.includes(displayName)) {
                    options.push(displayName);
                }
            });
            ts.clear(true);
            ts.clearOptions();
            options.sort().forEach(opt => ts.addOption({
                value: opt,
                text: textFunc ? textFunc(opt) : opt
            }));
            applySavedSelection(ts, selectionKey, options);
        }

        loadMultiselectF(controls.lootSourceSelect, "lootSource", marker => {
            if (!(marker.row.LootSource || "container" === marker.class)) return;
            if ("loose" === marker.class) return;
            return marker.row.LootSource
        }, lootTable => {
            const largest = markers
                .filter(marker => marker.row.LootSource === lootTable)
                .sort((a, b) => (Number(b.estValue) || 0) - (Number(a.estValue) || 0))[0];
            if (largest && largest.estValue) {
                return `<span class="text">${lootTable}</span> <small class="text-muted">Avg: ${largest.formatCoins(largest.estValue)}</small>`;
            } else {
                return lootTable;
            }
        });

        loadMultiselectClass(controls.npcSelect, "npc", "npc");
        //loadMultiselectClass(controls.lootSelect, "container");
        const displayNameAvgText = displayName => {
            const largest = markers
                .filter(marker => marker.readable.displayName === displayName)
                .sort((a, b) => (Number(b.estValue) || 0) - (Number(a.estValue) || 0))[0];
            if (largest && largest.estValue) {
                return `<span class="text">${displayName}</span> <small class="text-muted">Avg: ${largest.formatCoins(largest.estValue)}</small>`;
            } else {
                return displayName;
            }
        };
        loadMultiselectClass(controls.looseSelect, "loose", "loose", displayNameAvgText);
        loadMultiselectClass(controls.creatureSelect, "creature", "creature", displayNameAvgText);
        loadMultiselectClass(controls.envSelect, "environment", "environment");
        loadMultiselectClass(controls.questSelect, "quest", "quest");
        loadMultiselectClass(controls.spawnsSelect, "spawns", "spawns");
        loadMultiselectClass(controls.otherSelect, "other", "other");

        //controls.creatureSelect.setValue(['Miniboss', 'Miniboss 01b', "Bloats", "Dreg Horde"], true);
        refreshLabels();

        [controls.npcSelect, controls.lootSourceSelect, controls.looseSelect, controls.envSelect,
            controls.creatureSelect, controls.questSelect, controls.spawnsSelect, controls.otherSelect
        ].forEach(ts => {
            ts.input.closest('.col-lg-12').hidden = Object.keys(ts.options).length === 0 || (ts === controls.otherSelect && !debug);
        });

        applySearchImmediately();
    }

    function cancelScheduledSearch() {
        clearTimeout(searchTimeout);
        searchTimeout = null;
    }

    function scheduleSearch() {
        cancelScheduledSearch();
        searchTimeout = setTimeout(() => {
            searchTimeout = null;
            applySearch();
        }, 150);
    }

    function applySearchImmediately() {
        cancelScheduledSearch();
        return applySearch();
    }

    function applySearch() {
        const sprites = markerSprites();
        const query = String(controls.searchBox.value || "").trim().toLowerCase();
        const searchLoot = controls.includeChanceItems.checked;
        const rangeIndex = controls.chanceRange.value;

        sprites.forEach(sprite => {
            const marker = sprite._marker;
            if (!marker) {
                return;
            }

            let matchesQuery = true;
            if (query) {
                const cached = markerSearchFields(marker);
                matchesQuery = cached.fields.some(field => field.includes(query));
                if (!matchesQuery && searchLoot) {
                    matchesQuery = markerLootSearchFields(marker, rangeIndex, cached)
                        .some(field => field.includes(query));
                }
            }
            const match = matchesQuery
                && meetsMinimumValue(marker.estValue, controls.minimumValue.value, controls.filterMinimumValue.checked);

            if (match) {
                sprite.tint = marker.originalTint;
                sprite.parent.zIndex = marker.originalZIndex;
                sprite.parent.alpha = 1.0;
                sprite.parent.visible = true;
            } else {
                sprite.parent.visible = false;
            }
        });

        const npcs = controls.npcSelect.getValue();
        const lootSources = controls.lootSourceSelect.getValue();
        //const containers = controls.lootSelect.getValue();
        const loose = controls.looseSelect.getValue();
        const creature = controls.creatureSelect.getValue();
        const environment = controls.envSelect.getValue();
        const quest = controls.questSelect.getValue();
        const spawns = controls.spawnsSelect.getValue();
        const other = controls.otherSelect.getValue();

        sprites.filter(m => m._marker).forEach(sprite => {
            if (!sprite.parent.visible) {
                return;
            }

            const marker = sprite._marker;
            if (marker.class === "npc") {
                sprite.parent.visible = npcs.includes(marker.readable.displayName);
            }
            if (marker.row.LootSource) {
                sprite.parent.visible = lootSources.includes(marker.row.LootSource);
            }
            if (marker.class === "loose") {
                sprite.parent.visible = loose.includes(marker.readable.displayName);
            }
            if (marker.class === "creature") {
                sprite.parent.visible = creature.includes(marker.readable.displayName);
            }
            if (marker.class === "environment") {
                sprite.parent.visible = environment.includes(marker.readable.displayName);
            }
            if (marker.class === "quest") {
                sprite.parent.visible = quest.includes(marker.readable.displayName);
            }
            if (marker.class === "spawns") {
                sprite.parent.visible = spawns.includes(marker.readable.displayName);
            }
            if (marker.class === "other") {
                sprite.parent.visible = debug && other.includes(marker.readable.displayName);
            }
        })

        const step = 300;
        const heightEnabled = controls.enableHeightFilter.checked;
        const zValue = Number(controls.sliderHeight.value);
        if (heightEnabled) {
            sprites.filter(m => m._marker).forEach(sprite => {
                const marker = sprite._marker;
                if (sprite.visible && !isNaN(marker.row.Z)) {
                    const inRange = Number(marker.row.Z) > zValue && Number(marker.row.Z) < (zValue + step);
                    if (inRange) {
                        sprite.tint = marker.originalTint;
                        sprite.parent.zIndex = marker.originalZIndex;
                        sprite.parent.alpha = 1.0;
                    } else {
                        sprite.tint = 0x808080;
                        sprite.parent.zIndex -= 1000;
                        sprite.parent.alpha = 0.2;
                    }
                }
            })
        }

        pixi.sortSprites();
    }

    controls.searchBox.addEventListener("input", scheduleSearch);
    controls.includeChanceItems.addEventListener("change", applySearchImmediately);
    controls.filterChanceItems.addEventListener("change", applySearchImmediately);
    controls.chanceRange.addEventListener("input", () => {
        updateChanceText();
        applySearchImmediately();
    });
    const chanceText = ["Common ≥ 1/32", "Uncommon ≥ 1/128", "Rare ≥ 1/1,024", "Very Rare ≥ 1/8,192", "Everything"]
    const updateChanceText = () => elements.divChanceRange.innerHTML = chanceText[controls.chanceRange.value]
    updateChanceText()
    controls.enableHeightFilter.addEventListener("change", applySearchImmediately);
    controls.sliderHeight.addEventListener("input", applySearchImmediately);
    [controls.inputScale, controls.inputOffsetX, controls.inputOffsetY, controls.inputRotation].forEach(control => {
        control.addEventListener("input", () => pixi.markerSprites()
            .forEach(markerSprite => markerSprite._marker.reposition()))
    })
}());
