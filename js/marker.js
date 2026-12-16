import {textures} from "textures";
import * as data from "data";
import {controls} from "dom";
import {chanceIsAllowed} from "./filter-state.mjs";
import {visibleLootItems} from "./loot-preview.mjs";
import {markerGesture} from "./marker-gesture.mjs";

const debug = new URLSearchParams(window.location.search).has("debug");

let stickyMarker = null;
let justTapped = false;

const tableRowsCache = new WeakMap();
const reducedAiTables = {};

export function closeTooltip() {
    stickyMarker = null;
    const tooltipEl = document.getElementById('tooltip');
    tooltipEl.classList.remove('pinned');
    tooltipEl.style.display = 'none';
}

function isSidebarOpen() {
    return document.getElementById('sidebar')?.classList.contains('show') ?? false;
}

function pointerTarget(event) {
    return document.elementFromPoint(event.clientX, event.clientY);
}

function isPointerOverCanvas(event) {
    const canvas = document.querySelector("#view-container > canvas");
    return Boolean(canvas && pointerTarget(event) === canvas);
}

function isPointerOverTooltip(event, tooltipEl) {
    return tooltipEl.contains(pointerTarget(event));
}

document.addEventListener("pointermove", event => {
    if (event.pointerType !== "mouse" || stickyMarker) return;
    const tooltipEl = document.getElementById("tooltip");
    if ((Boolean(event.buttons) || !isPointerOverCanvas(event) || isSidebarOpen()) && !isPointerOverTooltip(event, tooltipEl)) {
        tooltipEl.style.display = "none";
    }
});

let tooltipRect = null;

function positionTooltip(tooltipEl, clientX, clientY, measure = true) {
    if (measure || !tooltipRect) {
        tooltipEl.style.display = 'block';
        tooltipEl.style.left = '0px';
        tooltipEl.style.top = '0px';
        tooltipRect = tooltipEl.getBoundingClientRect();
    }
    const rect = tooltipRect;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = clientX + 15;
    let top = clientY - 15;
    if (left + rect.width > vw - 8) left = clientX - rect.width - 15;
    if (top + rect.height > vh - 8) top = clientY - rect.height + 15;
    tooltipEl.style.left = Math.max(8, left) + 'px';
    tooltipEl.style.top = Math.max(8, top) + 'px';
}

document.addEventListener('pointerup', e => {
    if (!justTapped && stickyMarker) {
        const tooltipEl = document.getElementById('tooltip');
        if (!tooltipEl.contains(e.target)) {
            closeTooltip();
        }
    }
    justTapped = false;
});

function refreshMonsterLootSubtable(subtable) {
    const button = subtable.querySelector("[data-toggle-loot]");
    const expanded = button?.getAttribute("aria-expanded") === "true";
    const items = [...subtable.querySelectorAll(".loot-subtable-item")];
    const matchesSearch = items.map(item => item.querySelector("[data-item]")?.style.display !== "none");
    const visibleItems = visibleLootItems(matchesSearch, expanded);
    items.forEach((item, index) => item.hidden = !visibleItems[index]);

    if (button) {
        const hiddenCount = Math.max(0, matchesSearch.filter(Boolean).length - 3);
        button.closest(".loot-subtable-control").hidden = hiddenCount === 0;
        button.textContent = expanded ? "Hide extra loot" : `Show ${hiddenCount} more`;
    }
}

function refreshMonsterLootControls(tooltipEl) {
    const subtables = [...tooltipEl.querySelectorAll(".loot-subtable-row")];
    subtables.forEach(refreshMonsterLootSubtable);

    const allExpanded = subtables.every(subtable => {
        const button = subtable.querySelector("[data-toggle-loot]");
        return !button || button.getAttribute("aria-expanded") === "true";
    });
    const allButton = tooltipEl.querySelector("[data-toggle-all-loot]");
    if (allButton) {
        const hasOverflow = subtables.some(subtable => {
            const button = subtable.querySelector("[data-toggle-loot]");
            return button && !button.closest(".loot-subtable-control").hidden;
        });
        allButton.closest(".loot-subtable-all-control").hidden = !hasOverflow;
        allButton.setAttribute("aria-expanded", String(allExpanded));
        allButton.textContent = allExpanded ? "Hide all monster loot" : "Show all monster loot";
    }
}

document.addEventListener("click", event => {
    const tooltipEl = document.getElementById("tooltip");
    const toggleAll = event.target.closest("[data-toggle-all-loot]");
    const toggle = event.target.closest("[data-toggle-loot]");
    if (!tooltipEl.contains(event.target) || (!toggleAll && !toggle)) return;

    if (toggleAll) {
        const buttons = [...tooltipEl.querySelectorAll("[data-toggle-loot]")];
        const expand = buttons.some(button => button.getAttribute("aria-expanded") !== "true");
        buttons.forEach(button => button.setAttribute("aria-expanded", String(expand)));
    } else {
        const subtable = toggle.closest(".loot-subtable-row");
        if (!subtable) return;
        toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
    }
    refreshMonsterLootControls(tooltipEl);
});

function encodeHTML(str) {
    if (!str) return ""
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return str.replace(/[&<>"']/g, function(m) { return map[m]; });
}

class Marker {
    constructor(row) {
        this.#row = row;
        this.#init();
    }

    // Raw data from CSV file
    #row;
    #readable = {};
    #descriptors = [];
    #loot_table_lookup = false;
    #table;
    // Estimated average copper this marker yields, by source. Calculated once at init
    // so it can be styled, classified and filtered on without building a tooltip.
    #estValue = {resource: 0, grants: 0, loot: 0, total: 0};
    #texture = textures.uncommon;
    #container = new PIXI.Container();
    #sprite = new PIXI.Sprite(this.#texture);
    #class = "other";

    // Styles that get changed by filters to set back to default
    #tint = 0xFFFFFF;
    #zIndex = 0;

    get row() {
        return this.#row;
    }

    get texture() {
        return textures[this.#row.texture];
    }

    get descriptors() {
        return this.#descriptors.join(" ").toLowerCase();
    }

    get tableData() {
        this.#lookupTable();
        return this.#table;
    }

    searchableLootValues(rangeIndex) {
        const tableData = this.tableData;
        if (!tableData) return [];

        const values = [];
        const addSearchValues = (row, sourceName) => {
            if (!chanceIsAllowed(this.#containerPercent(sourceName, row), rangeIndex)) return;
            values.push(row["ObjectName"]);
            const item = data.ITEMS[row["ObjectName"]];
            if (item) values.push(item["DisplayName"], item["ItemName"]);
        };

        tableData.forEach(row => {
            if (!this.#row.AISpawner) addSearchValues(row, this.#tableSource);
            const subTable = data.LOOT_SOURCE_TABLES[row["LootSource"]];
            subTable?.forEach(subRow => addSearchValues(subRow, row["LootSource"]));
        });
        return values;
    }

    // Loot source the table data was built from, if it came from one (for roll counts)
    get #tableSource() {
        const tableData = this.tableData;
        return tableData && tableData === data.LOOT_SOURCE_TABLES[this.#row.LootSource] ? this.#row.LootSource : null;
    }

    // Estimated average copper value of everything this marker yields
    get estValue() {
        return this.#estValue.total;
    }

    // Same estimate split by source: {resource, grants, loot, total}
    get estValues() {
        return {...this.#estValue};
    }

    get container() {
        return this.#container;
    }

    get sprite() {
        return this.#sprite;
    }

    get readable() {
        return this.#readable;
    }

    get class() {
        return this.#class;
    }

    get originalTint() {
        return this.#tint;
    }

    get originalZIndex() {
        return this.#zIndex;
    }

    #lookupTable() {
        if (this.#loot_table_lookup) return;
        const lootSource = this.#row.LootSource;
        const sources = lootSource && data.LOOT_SOURCE_TABLES[lootSource];
        const table = lootSource && data.LOOT_TABLES[lootSource];
        const item = lootSource && data.ITEMS[lootSource]
        if (sources) {
            this.#table = sources
        } else if (table) {
            this.#table = table;
        } else if (item) {
            this.#table = [{
                TableName: lootSource,
                Weight: 100,
                WeightSum: 100,
                WeightPercent: 100,
                ObjectName: lootSource,
            }]
        }
        if (this.#row.AISpawner) {
            const spawnerTable = data.AI_TABLES[this.#row.AISpawner];
            if (reducedAiTables[this.#row.AISpawner]) {
                this.#table = reducedAiTables[this.#row.AISpawner];
            } else if (spawnerTable) {
                this.#table = spawnerTable;
                const reduced = {}
                spawnerTable.forEach(entry => {
                    let key = entry.DisplayName + entry.LootSource;
                    if (!reduced[key]) reduced[key] = {};
                    reduced[key]["TableName"] = entry.TableName;
                    reduced[key]["ObjectName"] = entry.ObjectName;
                    reduced[key]["Weight"] = (Number(reduced[key]["Weight"]) || 0) + Number(entry.Weight);
                    reduced[key]["WeightSum"] = Number(entry.WeightSum);
                    reduced[key]["WeightPercent"] = 100 * (Number(reduced[key]["Weight"]) || 0) / Number(entry.WeightSum);
                    reduced[key]["DisplayName"] = entry.DisplayName;
                    reduced[key]["LootSource"] = entry.LootSource;
                })
                this.#table = reducedAiTables[this.#row.AISpawner] = [...Object.values(reduced)];
            }
        }
        if (this.#row.CsvJson?.vendor_data) {
            this.#table = data.VENDOR_DATA[this.#row.CsvJson.vendor_data];
        }
        this.#loot_table_lookup = true;
    }

    tooltipFilter() {
        const query = controls.searchBox.value.trim().toLowerCase();
        const tooltipEl = document.getElementById("tooltip");
        if (controls.filterChanceItems.checked && query) {
            const rangeIndex = controls.chanceRange.value;
            tooltipEl.querySelectorAll(".filterable[data-item]").forEach(el => {
                const item = data.ITEMS[el.dataset.item];
                const itemName = item?.DisplayName || item?.ItemName || el.dataset.item;
                if (!String(itemName).toLowerCase().includes(query)
                    || !chanceIsAllowed(el.dataset.percent, rangeIndex)) {
                    el.style.display = "none";
                }
            });
        }
        refreshMonsterLootControls(tooltipEl);
    }

    #makeReadable(text) {
        return text
            .replaceAll(/.*\.LIT_/g, "")
            .replaceAll(/[\W_]/g, " ") // Special chars to spaces
            .replaceAll(/([a-z])([A-Z])/g, "$1 $2") // Spaces between camel case words
            .replaceAll(/\b(C|C LI|BP|SM|DA|PG|SC|LIT|ID|Item|Loose)\b/g, "") // Remove prefix/suffix chars
            .replaceAll(/Chateau .*/g, "")
            .replaceAll(/Scav /g, "Scavenger ")
            .replaceAll(/Nat /g, "Naturalist ")
            .replaceAll(/Con /g, "Conservator ")
            .replaceAll(/Spawn Miniboss/g, "Miniboss")
            .trim();
    }

    reposition() {
        this.#applyTransforms();
    }

    #applyTransforms() {
        const rotation = parseFloat(document.getElementById("rotation").value) || 0;
        const scale = parseFloat(document.getElementById("scale").value) || 1;
        const offsetX = parseFloat(document.getElementById("offsetX").value) || 0;
        const offsetY = parseFloat(document.getElementById("offsetY").value) || 0;

        const rawX = this.#row.X;
        const rawY = this.#row.Y;
        const rawZ = this.#row.Z;

        const angleDeg = rotation || 0;
        const angleRad = angleDeg * Math.PI / 180;
        const nx = rawX * Math.cos(angleRad) - rawY * Math.sin(angleRad);
        const ny = rawX * Math.sin(angleRad) + rawY * Math.cos(angleRad);

        this.#sprite.x = nx * scale + offsetX;
        this.#sprite.y = ny * scale + offsetY;
        this.#sprite.z = rawZ * scale;
    }

    #init() {
        const sprite = this.#sprite;
        sprite._type = "marker";
        sprite._marker = this;
        sprite.anchor.set(0.5); // Center on X,Y
        sprite.zIndex = 0;
        this.#applyTransforms()

        this.#container.addChild(sprite);

        this.#readable.name = this.#makeReadable(this.#row.OuterType || "");
        this.#readable.mesh = this.#makeReadable(this.#row.OuterName || "");

        if (this.#row.OuterType.includes("Door_Cage")) {
            this.#row.DisplayName = "Cage Door";
        } else if (this.#row.OuterType.includes("Trapdoor")) {
            this.#row.DisplayName = "Trapdoor";
        } else if (this.#row.OuterType.includes("Door")) {
            this.#row.DisplayName = "Door";
        } else if (this.#row.OuterType.includes("Window")) {
            this.#row.DisplayName = "Window";
        } else if (this.#row.OuterType.includes("SoundTrap_Corpse")) {
            this.#row.DisplayName = "Sound Trap (Corpse)";
        } else if (this.#row.OuterType.includes("SoundTrap_Crow")) {
            this.#row.DisplayName = "Sound Trap (Crow)";
        } else if (this.#row.OuterType.includes("SoundTrap_Ground_Glass")) {
            this.#row.DisplayName = "Sound Trap (Glass)";
        }  else if (this.#row.OuterType.includes("SoundTrap_Ground_Pottery")) {
            this.#row.DisplayName = "Sound Trap (Pottery)";
        } else if (this.#row.OuterType.includes("Trap_Ground_Bleed")) {
            this.#row.DisplayName = "Trap (Caltrops, Bleed)";
        } else if (this.#row.OuterType.includes("Trap_Ground_ExplosiveBleed")) {
            this.#row.DisplayName = "Trap (Tripwire, Explosive, Bleed)";
        } else if (this.#row.OuterType.includes("Trap_Ground_Explosive")) {
            this.#row.DisplayName = "Trap (Tripwire, Explosive)";
        } else if (this.#row.OuterType.includes("Trap_Ground_Poison")) {
            this.#row.DisplayName = "Trap (Pressure, Poison)";
        }
        if (this.#row.OuterType.includes("Gate_A")) {
            this.#row.DisplayName = "Gate (to " + this.#row.CsvJson.area_name + ")";
        }
        let aiSpawner = this.#row.AISpawner;
        if (aiSpawner) {
            this.#row.AISpawner2 = this.#makeReadable(aiSpawner.replace(/DA_AISpawner_(\w+)/g, "$1"));
        }
        if (this.#row?.CsvJson?.node_tag) {
            const resource = data.RESOURCE_NODES[this.#row.CsvJson.node_tag];
            if (resource) {
                this.#row.DisplayName = resource.DisplayName;
                this.#row.SpawnChance = resource.SpawnChance;
                this.#row.ChanceType = "Resource"
            }
        }

        if (this.#row.OuterType.includes("Unlocked")) {
            this.#row.DisplayName += " (Unlocked)";
        }

        this.#readable.displayName = this.#row.DisplayName || this.#row.AISpawner2 || this.#makeReadable(this.#row.LootSource) || this.#makeReadable(this.#row.OuterType)
        if (["StaticMesh"].includes(this.#row.OuterType)) {
            this.#readable.displayName = this.#row.OuterName;
        }

        this.#estValue = this.#calculateEstValue();

        this.#classify();

        if (this.#row.StackMoved) {
            //this.#tint = 0x0000FF;
            this.#descriptors.push("stacked");
        }

        const brightnessFactor = Math.min(1.0, (Number(this.#row.SpawnChance || '100') + 15) / 100);
        if (brightnessFactor < 1.0) {
            const t = this.#tint;
            const r = Math.round(((t >> 16) & 0xFF) * brightnessFactor);
            const g = Math.round(((t >> 8) & 0xFF) * brightnessFactor);
            const b = Math.round((t & 0xFF) * brightnessFactor);
            this.#tint = (r << 16) | (g << 8) | b;
        }

        sprite.tint = this.#tint;
        sprite.zIndex = this.#zIndex;
        this.#container.zIndex = this.#zIndex;

        const tooltipEl = document.getElementById('tooltip');
        const copyDetails = `${this.#row.OuterType}'${this.#row.OuterName}'`;

        sprite.interactive = true;
        sprite.eventMode = "static";
        sprite.cursor = "pointer";

        sprite.on("pointerover", e => {
            if (e.pointerType !== 'mouse' || stickyMarker) return;
            if (Boolean(e.buttons) || markerGesture.isSuppressingHover()) {
                tooltipEl.style.display = 'none';
                return;
            }
            if (isSidebarOpen() || !isPointerOverCanvas(e)) {
                if (!isPointerOverTooltip(e, tooltipEl)) tooltipEl.style.display = 'none';
                return;
            }
            tooltipEl.innerHTML = this.#tooltipText();
            this.tooltipFilter()
            positionTooltip(tooltipEl, e.clientX, e.clientY);
        });
        sprite.on("pointermove", e => {
            if (e.pointerType !== 'mouse' || stickyMarker) return;
            if (Boolean(e.buttons) || markerGesture.isSuppressingHover()) {
                tooltipEl.style.display = 'none';
                return;
            }
            if (isSidebarOpen() || !isPointerOverCanvas(e)) {
                if (!isPointerOverTooltip(e, tooltipEl)) tooltipEl.style.display = 'none';
                return;
            }
            if (tooltipEl.style.display === 'block') positionTooltip(tooltipEl, e.clientX, e.clientY, false);
        });
        sprite.on("pointerout", e => {
            if (e.pointerType !== 'mouse' || stickyMarker || isPointerOverTooltip(e, tooltipEl)) return;
            tooltipEl.style.display = 'none';
        });

        let lastTapTime = 0;
        const doubleTapDelay = 300;
        sprite.on("pointertap", e => {
            if (!markerGesture.consumeTap(e.pointerId)) {
                lastTapTime = 0;
                return;
            }
            justTapped = true;
            const now = performance.now();
            if (now - lastTapTime <= doubleTapDelay) {
                navigator.clipboard.writeText(copyDetails);
                lastTapTime = 0;
            } else {
                lastTapTime = now;
            }
            if (stickyMarker === this) {
                closeTooltip();
            } else {
                stickyMarker = this;
                tooltipEl.classList.add('pinned');
                tooltipEl.innerHTML = this.#tooltipText();
                this.tooltipFilter()
                positionTooltip(tooltipEl, e.clientX, e.clientY);
            }
        });
    }

    #itemAvgValue(itemId, percent) {
        const item = data.ITEMS[itemId];
        if (!item || !Number.isFinite(percent) || !percent) return 0;
        return (percent / 100) * (Number(item.Value) || 0) * ((Number(item.LootGenMax) || 1));
    }

    #calculateEstValue() {
        const estValue = {resource: 0, grants: 0, loot: 0, total: 0};

        const resource = data.RESOURCE_NODES[this.#row?.CsvJson?.node_tag];
        if (resource) {
            estValue.resource = this.#itemAvgValue(resource.Item, 100);
        }
        if (this.#row?.CsvJson?.grant_items) {
            estValue.grants = Object.keys(this.#row.CsvJson.grant_items)
                .reduce((sum, itemId) => sum + this.#itemAvgValue(itemId, 100), 0);
        }
        const tableData = this.tableData;
        if (tableData) {
            const tableSource = this.#tableSource;
            let loot = 0;
            tableData.forEach(row => {
                loot += this.#itemAvgValue(row["ObjectName"], this.#containerPercent(tableSource, row));
                const subTable = data.LOOT_SOURCE_TABLES[row["LootSource"]];
                if (subTable) {
                    const subLoot = subTable.reduce((sum, row2) => sum + this.#itemAvgValue(row2["ObjectName"], this.#containerPercent(row["LootSource"], row2)), 0);
                    loot += subLoot * (Number(row["WeightPercent"]) || 0) / 100;
                }
            })
            estValue.loot = loot;
        }

        estValue.total = estValue.resource + estValue.grants + estValue.loot;
        return estValue;
    }

    // Chance an entry appears at least once per container; a single roll's chance if the table has no loot source
    #containerPercent(sourceName, row) {
        return (sourceName && data.containerChances(sourceName))?.get(row["ObjectName"]) ?? Number(row["WeightPercent"]);
    }

    #itemValue(itemId) {
        const item = data.ITEMS[itemId];
        if (!item) return null;
        const value = Number(item.Value) || 0;
        if (!value) return null;
        return value * (Number(item.LootGenMax) || 1);
    }

    formatCoins(copperValue) {
        const copper = Math.trunc(copperValue);
        const silver = Math.trunc(copper / 100);
        const gold = Math.trunc(silver / 100);

        if (copper === 0 && copperValue > 0) {
            return `<span class="coin copper">&lt;1 <img src="img/Currency_CopperCoin.png" alt="C" width="16" height="16" loading="lazy"/></span>`;
        }

        return `<span class="coin gold" ${gold > 0 ? "" : "style='display:none;'"}>${gold} <img src="img/Currency_GoldCoin.png" alt="G" width="16" height="16" loading="lazy"/></span>` +
                `<span class="coin silver" ${(silver  % 100) > 0 && gold < 5 ? "" : "style='display:none;'"}>${silver % 100} <img src="img/Currency_SilverCoin.png" alt="S" width="16" height="16" loading="lazy"/></span>` +
                `<span class="coin copper" ${(copper % 100) > 0 && gold < 2 ? "" : "style='display:none;'"}>${copper % 100} <img src="img/Currency_CopperCoin.png" alt="C" width="16" height="16" loading="lazy"/></span>`;
    }

    #percentColor(percent) {
        const ratio = 100 / Number(percent);
        if (isNaN(ratio) || !isFinite(ratio)) return "rgb(0, 0, 0)";
        if (ratio === 1) return "rgb(175, 238, 238)"; // Always
        if (ratio >= 8192) return "rgb(181 0 0)"; // Extremely rare
        if (ratio >= 1024) return "rgb(255, 98, 98)"; // Very rare
        if (ratio >= 128) return "rgb(255, 134, 60)"; // Rare
        if (ratio >= 32) return "rgb(255, 237, 76)"; // Uncommon
        return "rgb(86, 225, 86)"; // Common
    }

    #readableNumber(n) {
        if (n < 100) {
            const s = n.toFixed(n < 10 ? 2 : 1);
            return s.replace(/\.?0+$/, "");
        }
        if (n < 10000) return Math.trunc(n).toLocaleString();
        if (n < 1000000) return this.#formatSuffix(n, 1000, "k");
        if (n < 1000000000) return this.#formatSuffix(n, 1000000, "m");
        return this.#formatSuffix(n, 1000000000, "b");
    }

    #formatSuffix(n, div, suffix) {
        const v = n / div;
        const whole = Number.isInteger(v);
        return whole ? `${v}${suffix}` : `${v.toFixed(1)}${suffix}`;
    }

    #chanceText(percent) {
        return percent === 100 ? "Always" : Number(percent) === 0 ? "Never" : Number.isFinite(Number(percent)) ? `1/${this.#readableNumber(100 / Number(percent))}` : Number(percent);
    }

    // percent is the chance per roll, containerPercent the chance per container when the roll count is known
    #itemLine(percent, itemHtml, value, containerPercent = percent) {
        let multiplier = 1;
        // Rough estimate for vendor markup multiplier. Could not find data confirming.
        // Measured from TT3 shop prices from videos/screenshots vs item value from the game data.
        // However, the multiplier appears to vary a lot (x5 - x4) and it is unknown how much reputation affects it.
        if (this.#class === "npc") multiplier = 4.277
        value = value * multiplier;
        const percentTitle = containerPercent === percent
            ? `${Number(percent)}`
            : `Per roll: ${this.#chanceText(percent)} (${Number(percent)}%)\nPer container: ${this.#chanceText(containerPercent)} (${Number(containerPercent)}%)`;
        const percentHtml = percent === null || percent === undefined || percent === ""
            ? ""
            : `<span class="loot-percent" title='${percentTitle}' style="color:${this.#percentColor(containerPercent)}">${this.#chanceText(containerPercent)}</span>`;
        const valueHtml = value === null || value === undefined
            ? ""
            : `<span class="loot-value" title="Total: ${Number(value).toLocaleString()}\nWeighted: ${Number(value * (Number(containerPercent) / 100)).toLocaleString()}">${this.formatCoins(value)}</span>`;
        return `<div class="loot-row">${percentHtml}<span class="loot-item">${itemHtml}</span>${valueHtml}</div>`;
    }

    #formatItem(itemId, tableName) {
        const item = data.ITEMS[itemId];
        const notes = [];
        if (!item) {
            if (tableName && debug) notes.push(tableName);
            return `<span class="name">${encodeHTML(itemId)}</span>${this.#formatNotes(notes)}`;
        }
        const min = Number(item.LootGenMin) || 1
        const max = Number(item.LootGenMax) || 1
        if (min > 1 || max > 1) notes.push(`(${min}-${max} items)`);
        if (tableName && debug) notes.push(tableName);
        return `<span class="item ${item?.Rarity?.replaceAll('.', ' ')}"><img alt="Icon" src="items/${item.Icon || "Placeholder"}.png" height="30" loading="lazy"><span class="name">${encodeHTML(item.DisplayName)}</span></span>${this.#formatNotes(notes)}`
    }

    #formatNotes(notes) {
        return notes.length ? ` <small class="text-muted">${notes.join(" ")}</small>` : "";
    }

    #valueRow(label, copperValue) {
        return `<tr><td><strong>${label}</strong></td><td>${this.#itemLine(null, "", copperValue)}</td></tr>`;
    }

    #itemRow(label, itemId) {
        return `<tr><td><strong>${label}</strong></td><td>${this.#itemLine(null, this.#formatItem(itemId), this.#itemValue(itemId))}</td></tr>`;
    }

    #formatLootEntry(row, sourceName) {
        const percent = Number(row["WeightPercent"]);
        const tableName = row["TableName"]?.replace("DA_AISpawner_", "");
        const objectName = row["ObjectName"];
        if (data.ITEMS[objectName]) {
            return this.#itemLine(percent, this.#formatItem(objectName, tableName), this.#itemValue(objectName), this.#containerPercent(sourceName, row));
        }
        let name = `<span class="name">${encodeHTML(objectName || "")}</span>`;
        if (row["DisplayName"]) {
            name = `<span title="${row["Rarity"] || objectName}" class="name ${row["Rarity"]?.replaceAll(".", " ") || ""}">${encodeHTML(row["DisplayName"])}</span>`;
        }
        return this.#itemLine(percent, `${name}${this.#formatNotes([row["LootSource"] || tableName].filter(Boolean))}`, null);
    }

    #tableRows(tableData) {
        let cached = tableRowsCache.get(tableData);
        if (!cached) tableRowsCache.set(tableData, cached = {});
        const key = this.#class === "npc" ? "npc" : "other";
        const tableSource = this.#tableSource;
        return cached[key] ??= tableData.map(row => {
            const subTableData = data.LOOT_SOURCE_TABLES[row["LootSource"]];
            const hasSubTable = Boolean(subTableData);
            const isMonsterSubtable = this.#row.AISpawner && hasSubTable;
            let html = `<tr><td colspan="2" class="${data.AI_TABLES[row["TableName"]] ? "" : "filterable"}" data-item="${row["ObjectName"]}" data-percent="${this.#containerPercent(tableSource, row)}">${this.#formatLootEntry(row, tableSource)}</td></tr>`;

            if (subTableData) {
                const subrows = subTableData.map((row2, index) =>
                    `<tr${isMonsterSubtable ? ' class="loot-subtable-item"' : ""}${isMonsterSubtable && index >= 3 ? " hidden" : ""}><td colspan="2" class="filterable" data-item="${row2["ObjectName"]}" data-percent="${this.#containerPercent(row["LootSource"], row2)}">${this.#formatLootEntry(row2, row["LootSource"])}</td></tr>`);
                const toggle = isMonsterSubtable && subTableData.length > 3
                    ? `<tr class="loot-subtable-control"><td colspan="2"><button type="button" class="loot-toggle-link" data-toggle-loot aria-expanded="false">Show ${subTableData.length - 3} more</button></td></tr>`
                    : "";
                const subtableClass = isMonsterSubtable ? ' class="loot-subtable-row"' : "";
                html += `<tr${subtableClass}><td colspan="2" class="loot-subtable"><table class="marker-info-table table table-sm table-striped mb-0">${subrows.join("")}${toggle}</table></td></tr>`;
            }
            return html;
        }).join("");
    }

    #tooltipText() {
        let rows = []
        // rows.push(`<tr><td><strong>Type</strong></td><td>${this.#row["OuterType"]}</td></tr>`)
        rows.push(`<tr><td style="text-wrap:nowrap"><strong>Height (Z)</strong></td><td style="width: 100%;">${this.sprite.z.toFixed(2)}</td></tr>`)
        // rows.push(`<tr><td><strong>Tags</strong></td><td>${[this.#class, ...this.#descriptors].join(", ")}</td></tr>`)
        if (this.#row.SpawnChance) {
            rows.push(`<tr><td><strong>Spawn Chance</strong></td><td>${this.#row.SpawnChance}% (${this.#row.ChanceType})</td></tr>`)
        }
        if (this.#row?.CsvJson?.health) {
            rows.push(`<tr><td><strong>Health</strong></td><td>${this.#row.CsvJson.health}</td></tr>`)
        }
        if (this.#row?.CsvJson?.keyed) {
            rows.push(this.#itemRow("Locked", this.#row.CsvJson.keyed))
        }
        if (this.#row?.CsvJson?.required_quests) {
            rows.push(`<tr><td><strong>Requirements</strong></td><td>${this.#row.CsvJson.required_quests.join("<br>")}</td></tr>`)
        }
        const lootSource = this.#row.LootSource;
        if (lootSource) {
            const lootSourceMap = data.LOOT_SOURCES[lootSource]?.[0];
            if (lootSourceMap) {
                rows.push(`<tr><td><strong>LootSource</strong></td><td>${lootSource} → ${lootSourceMap["LootTable"]} (${lootSourceMap["MinEntries"]} - ${lootSourceMap["MaxEntries"]} items)</td></tr>`)
            } else {
                rows.push(`<tr><td><strong>LootSource</strong></td><td>${lootSource}</td></tr>`)
            }
        }
        if (this.#row?.CsvJson?.visible === "False") {
            rows.push(`<tr><td><strong>Visible</strong></td><td>${this.#row?.CsvJson?.visible}</td></tr>`)
        }
        if (this.#row?.CsvJson?.node_tag) {
            const resource = data.RESOURCE_NODES[this.#row.CsvJson.node_tag];
            if (resource) {
                rows.push(`<tr><td><strong>Required Level</strong></td><td>${resource.RequiredLevel}</td></tr>`)
                rows.push(this.#itemRow("Resource", resource.Item))
            }
        }
        if (this.#row?.CsvJson?.quest_id) {
            const matches = this.#row.CsvJson.quest_id.match(/Quest\.(.*)\.([A-Z]+)(\d+)/);
            let parts = [matches[1]]
            let p2 = matches[2];
            if (p2 === "Q") {
                parts.push("Main Quest");
            } else if (p2 === "DQ") {
                parts.push("Daily Quest");
            }  else if (p2 === "WQ") {
                parts.push("Weekly Quest");
            } else if (p2 === "MQ") {
                parts.push("Monthly Quest");
            } else {
                parts.push(p2);
            }
            parts.push("#" + matches[3]);
            rows.push(`<tr><td><strong>Quest</strong></td><td>${parts.join(" ")}</td></tr>`)
        } else if (this.#row?.CsvJson?.quest_giver) {
            rows.push(`<tr><td><strong>Quest Giver</strong></td><td>${this.#row.CsvJson.quest_giver}</td></tr>`)
        }
        if (this.#row?.CsvJson?.interaction) {
            rows.push(`<tr><td><strong>Interaction</strong></td><td>${this.#row.CsvJson.interaction}</td></tr>`)
        } else if (this.#row?.CsvJson?.instruction) {
            rows.push(`<tr><td><strong>Instructions</strong></td><td>${this.#row.CsvJson.instruction}</td></tr>`)
        }
        if (this.#row?.CsvJson?.grant_items) {
            Object.keys(this.#row.CsvJson.grant_items).forEach(key => {
                rows.push(this.#itemRow("Grants", key))
            })
        }
        if (this.#row.AISpawner) {
            rows.push(`<tr><td><strong>AISpawner</strong></td><td>${this.#row.AISpawner}</td></tr>`)
        }
        const tableData = this.tableData;
        if (tableData) {
            if (this.#class === "npc") {
                rows.push(`<tr><td style="text-wrap:nowrap"><strong>Est. Markup</strong></td><td>x4.2</td></tr>`)
            }
            if (this.#row.AISpawner && tableData.some(row => data.LOOT_SOURCE_TABLES[row["LootSource"]]?.length > 3)) {
                rows.push('<tr class="loot-subtable-all-control"><td colspan="2"><button type="button" class="loot-toggle-link" data-toggle-all-loot aria-expanded="false">Show all monster loot</button></td></tr>');
            }
            rows.push(this.#tableRows(tableData));
        }
        if (this.estValue) {
            rows.push(this.#valueRow("Est. Avg. Value", this.estValue))
        }
        const hasItems = rows.some(row => row.includes('class="loot-row"'));
        const longList = hasItems && (tableData?.length || 0) > 20;
        return `<div class="marker-tooltip${hasItems ? " has-items" : ""}${longList ? " long-list" : ""}"><h5>${this.#readable.displayName}</h5><div class="table-responsive" style="max-height: 300px"><table class="marker-info-table table table-sm table-striped mb-0">${rows.join("")}</table></div></div>`
    }

    #classify() {
        const sprite = this.#sprite;
        const display_lower = this.#readable.displayName.toLowerCase();

        if (this.#row?.CsvJson?.keyed) {
            let keyTexture = textures.key_special;
            if (this.#row.CsvJson.keyed.includes("Bronze")) keyTexture = textures.key_bronze;
            if (this.#row.CsvJson.keyed.includes("Silver")) keyTexture = textures.key_silver;
            if (this.#row.CsvJson.keyed.includes("Gold")) keyTexture = textures.key_gold;
            const child = new PIXI.Sprite(keyTexture);
            child._type = "marker";
            child.anchor.set(0.5);
            child.x = sprite.x;
            child.y = sprite.y;
            child.zIndex = 1000;
            child._screenSize = 48
            this.#container.addChild(child);

            this.#descriptors.push("locked");
        }

        if (this.#row.OuterType.includes("Hub_C") || this.#row.OuterType.includes("Chateau_C")) {
            if (this.#row.OuterType.includes("Door") || this.#row.OuterType.includes("Window")
                || this.#row.OuterType.includes("BP_MX") || this.#row.OuterType.startsWith("PG_")
                || this.#row.OuterType.startsWith("Light")) {
                this.#class = "other";
            } else {
                this.#class = "npc";
                sprite.texture = textures.npcGeneric;
                if (!this.#row.OuterType.includes("Hub")) {
                    this.#tint = 0xFFD800;
                } else {
                    this.#descriptors.push("vendor")
                }
                this.#zIndex = 100;
            }
        }

        if (this.#row.OuterType.startsWith("C_") && controls.mapSelect.value === "map00") {
            this.#class = "other";
            return
        }

        for (const substr of Object.keys(data.chateauProfessionNodes)) {
            if (this.#row.OuterType.startsWith(substr)) {
                sprite.texture = textures[data.chateauProfessionNodes[substr]];
                this.#zIndex = 50;
                this.#descriptors.push("profession");
                this.#class = "environment";
            }
        }

        for (const substr of data.looseItems) {
            if (this.#row.OuterType.match(substr) || this.#row.OuterName.match(substr)) {
                this.#class = "loose";
                sprite.texture = textures.itemBag;
                this.#tint = 0xFFFFFF;
                this.#zIndex = 60;

                // Greater than 5 silver mark as good
                if (this.estValue > 500) {
                    this.#tint = 0xFFF0B2;
                    this.#zIndex = 100;
                    this.#descriptors.push("good");
                }
                if (this.estValue > 1500) {
                    this.#tint = 0xFFD800;
                    this.#zIndex = 110;
                    this.#descriptors.push("great");
                }
                return;
            }
        }

        if (controls.mapSelect.value !== "map00") {
            for (const substr of data.environment) {
                if (this.#row.OuterType.match(substr) || this.#row.OuterName.match(substr)) {
                    this.#class = "environment";
                    sprite.texture = textures.uncommon;

                    if (this.#row.CsvJson?.health) {
                        this.#tint = 0x00D8FF
                        this.#descriptors.push("breakable")
                    }

                    if (this.#row.OuterType.includes("Lift") || this.#row.OuterType.toLowerCase().includes("door") || this.#row.OuterType.includes("Gate_A0")) {
                        sprite.texture = textures.door;
                    } else if (this.#row.OuterType.includes("Window")) {
                        sprite.texture = textures.window;
                    }

                    if (this.#row?.CsvJson?.harvestable_by) {
                        this.#descriptors.push("profession");
                        if (this.#row.CsvJson.harvestable_by.includes("Conservator")) sprite.texture = textures.profConservator;
                        else if (this.#row.CsvJson.harvestable_by.includes("Naturalist")) sprite.texture = textures.profNaturalist;
                        else if (this.#row.CsvJson.harvestable_by.includes("Scavenger")) sprite.texture = textures.profScavenger;
                    }

                    if (this.#row.OuterType.includes("DiscoverableLocationVolume")) {
                        this.#descriptors.push("location")
                        sprite.texture = textures.pingGeneric;
                        this.#tint = 0xff7c7c;
                        this.#zIndex = 200;
                    }

                    if (this.#row.OuterType.toLowerCase().includes("soundtrap")) {
                        sprite.texture = textures.sound;
                        this.#tint = 0xff0000;
                        if (this.#row.OuterType.includes("Crow") || this.#row.OuterType.includes("Glass")
                            || this.#row.OuterType.includes("Pottery"))
                            this.#tint = 0x888888;
                        this.#zIndex = 50;
                    } else if (this.#row.OuterType.includes("Trap") && !this.#row.OuterType.includes("Trapdoor")) {
                        sprite.texture = textures.grenade;
                        if (this.#row.OuterType.includes("Ground_Bleed")) sprite.texture = textures.caltrops;
                        this.#tint = 0xff0000;
                        if (this.#row.OuterType.includes("Poison")) this.#tint = 0x00ff00
                        this.#zIndex = 50;
                    }

                    if (this.#row.OuterName.includes("StairIntegrated")) {
                        sprite.texture = textures.stairs;
                    } else if (this.#row.OuterName.includes("Lantern")) {
                        sprite.texture = textures.lantern;
                    }

                    return;
                }
            }
        } else {
            if (this.#row.OuterType.includes("Gate")) {
                this.#class = "environment";
                sprite.texture = textures.padlock;
                this.#tint = 0xff7c7c;
                this.#zIndex = 50;
            }
        }

        if (this.#row.LootSource) {
            this.#class = "container";
            sprite.texture = textures.pingGeneric;
            this.#zIndex = 50;

            if (display_lower.includes("coop")) {
                sprite.texture = textures.egg;
                this.tint = 0xffffff;
            } else if (display_lower.includes("kindling")) {
                sprite.texture = textures.kindling;
            } else if (display_lower.includes("ash") || display_lower.includes("stove")) {
                sprite.texture = textures.charcoal;
            }

            // Greater than 5 silver mark as good
            if (this.estValue > 500) {
                this.#zIndex = 100;
                this.#descriptors.push("good");
            }
            if (this.estValue > 1500) {
                this.#tint = 0xFFD800;
                this.#zIndex = 110;
                this.#descriptors.push("great");
            }

            return;
        }

        for (const substr of data.spawns) {
            if (this.#row.OuterType.match(substr) || this.#row.OuterName.match(substr)) {
                this.#class = "spawns";

                if (this.#row.OuterType.includes("RaidSpawn")) {
                    sprite.texture = textures.social;
                    this.#tint = 0xff00ff;
                    this.zIndex = 200;
                } else if (this.#row.OuterType.includes("Dirigible")) {
                    sprite.texture = textures.extract;
                    this.zIndex = 200;
                }
                return;
            }
        }
        for (const substr of data.creatures) {
            if (this.#row.OuterType.match(substr) || this.#row.OuterName.match(substr)) {
                this.#class = "creature";
                sprite.texture = textures.monster;
                this.#tint = 0xFFA2A2
                this.#zIndex = 50;
                if (display_lower.includes("boss")) this.#tint = 0xFF0000
                if (display_lower.includes("farmer") ||
                    display_lower.includes("physician") ||
                    display_lower.includes("high class")) this.#tint = 0xD67FFF
                if (display_lower.includes("bloat") && !display_lower.includes("no bloat")) this.#tint = 0x00ff00
                return;
            }
        }
        if (this.#row.CsvJson?.quest_id) {
            this.#class = "quest";
            sprite.texture = textures.quest;
            this.#tint = 0x00ff00;
            this.#zIndex = 200;
            this.#descriptors.push("quest");
            if (this.#row.CsvJson?.quest_id) {
                const matches = this.#row.CsvJson.quest_id.match(/Quest\.(.*)\.([A-Z]+)(\d+)/);
                const questType = matches[2];
                if (questType === "DQ") {
                    this.#tint = 0x68D9FE
                } else if (questType === "WQ") {
                    this.#tint = 0x68D9FE
                } else if (questType === "MQ") {
                    this.#tint = 0x68D9FE
                }
            }
            return;
        }
    }


}

export default Marker