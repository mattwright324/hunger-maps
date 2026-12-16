const TAP_MOVEMENT_TOLERANCE = 8;

export function createMarkerGestureTracker(tolerance = TAP_MOVEMENT_TOLERANCE) {
    const activePointers = new Map();
    const completedPointers = new Map();
    const releasingPointers = new Map();

    function updateMovement(event, gesture) {
        const dx = event.clientX - gesture.startX;
        const dy = event.clientY - gesture.startY;
        if (Math.hypot(dx, dy) >= tolerance) gesture.canTap = false;
    }

    return {
        pointerDown(event, track = true) {
            for (const gesture of activePointers.values()) gesture.canTap = false;
            if (!track) return;

            completedPointers.delete(event.pointerId);
            releasingPointers.delete(event.pointerId);
            activePointers.set(event.pointerId, {
                startX: event.clientX,
                startY: event.clientY,
                canTap: activePointers.size === 0
            });
        },
        pointerMove(event) {
            const gesture = activePointers.get(event.pointerId);
            if (gesture) updateMovement(event, gesture);
        },
        pointerUp(event) {
            const gesture = activePointers.get(event.pointerId);
            if (!gesture) return false;

            updateMovement(event, gesture);
            activePointers.delete(event.pointerId);
            const canTap = gesture.canTap && activePointers.size === 0;
            const completion = {canTap};
            completedPointers.set(event.pointerId, completion);
            releasingPointers.set(event.pointerId, completion);
            setTimeout(() => {
                if (completedPointers.get(event.pointerId) === completion) {
                    completedPointers.delete(event.pointerId);
                }
                if (releasingPointers.get(event.pointerId) === completion) {
                    releasingPointers.delete(event.pointerId);
                }
            });
            return canTap;
        },
        pointerCancel(event) {
            activePointers.delete(event.pointerId);
            completedPointers.delete(event.pointerId);
            releasingPointers.delete(event.pointerId);
        },
        isActive(pointerId) {
            return activePointers.has(pointerId);
        },
        isSuppressingHover() {
            return activePointers.size > 0 || releasingPointers.size > 0;
        },
        consumeTap(pointerId) {
            const completion = completedPointers.get(pointerId);
            const canTap = completion?.canTap === true;
            if (completion) completedPointers.delete(pointerId);
            return canTap;
        }
    };
}

export const markerGesture = createMarkerGestureTracker();

export function registerMarkerGesturePointerUp(target, gesture = markerGesture) {
    target.addEventListener("pointerup", event => gesture.pointerUp(event), true);
}