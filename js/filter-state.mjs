const chanceThresholds = [3.125, 0.78125, 0.09765625, 0.01220703125, 0];

export function createSelectionMemory() {
    return new Map();
}

export function rememberSelection(memory, key, selection, options) {
    const available = [...new Set(options.map(String))];
    if (!available.length) return;

    const selected = new Set(selection.map(String));
    if (selected.size === 0) {
        memory.set(key, {mode: "none", selected: new Set(), options: new Set(available)});
        return;
    }
    if (available.every(option => selected.has(option))) {
        const knownOptions = new Set(memory.get(key)?.options || []);
        available.forEach(option => knownOptions.add(option));
        memory.set(key, {mode: "all", selected: new Set(knownOptions), options: knownOptions});
        return;
    }

    const previous = memory.get(key);
    const remembered = new Set(previous?.selected || []);
    selected.forEach(option => remembered.add(option));
    available.forEach(option => {
        if (!selected.has(option)) remembered.delete(option);
    });
    memory.set(key, {mode: "custom", selected: remembered, options: new Set(available)});
}

export function restoreSelection(memory, key, options, defaultAll = true) {
    const available = [...new Set(options.map(String))];
    const previous = memory.get(key);
    if (!previous) return defaultAll ? available : [];
    if (previous.mode === "all") return available;
    if (previous.mode === "none") return [];
    return available.filter(option => previous.selected.has(option));
}

export function matchesSearch(markerFields, lootFields, query, searchLoot = false) {
    const normalizedQuery = String(query || "").trim().toLowerCase();
    if (!normalizedQuery) return true;
    const fields = searchLoot ? [...markerFields, ...lootFields] : markerFields;
    return fields.some(field => String(field ?? "").toLowerCase().includes(normalizedQuery));
}

export function chanceIsAllowed(weightPercent, rangeIndex) {
    const weight = Number(weightPercent);
    const threshold = chanceThresholds[Number(rangeIndex)];
    return Number.isFinite(weight) && threshold !== undefined && weight >= threshold;
}

export function meetsMinimumValue(value, minimum, enabled = false) {
    if (!enabled) return true;
    const average = Number(value);
    const minimumText = String(minimum ?? "").trim();
    const threshold = Number(minimumText);
    return Number.isFinite(average) && average > 0 && minimumText !== "" && Number.isFinite(threshold) && average >= threshold;
}
