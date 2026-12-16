export function visibleLootItems(matchesSearch, expanded, previewCount = 3) {
    let visibleCount = 0;
    return matchesSearch.map(matches => {
        if (!matches) return false;
        if (expanded || visibleCount < previewCount) {
            visibleCount++;
            return true;
        }
        return false;
    });
}