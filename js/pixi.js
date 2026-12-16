import {onTextureLoaded} from "textures";
import {markerGesture, registerMarkerGesturePointerUp} from "./marker-gesture.mjs";

registerMarkerGesturePointerUp(window, markerGesture);

let closeTooltip = () => {};
import('marker').then(m => { closeTooltip = m.closeTooltip; });

export const app = new PIXI.Application();
const viewContainer = document.getElementById("view-container");

await app.init({
    preference: "webgl",
    width: viewContainer.clientWidth,
    height: viewContainer.clientHeight,
    backgroundColor: 0x000000,
    antialias: false,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    powerPreference: "low-power",
});

app.ticker.stop();

app.render();

let _renderPending = false;

export function render() {
    if (_renderPending) return;
    _renderPending = true;
    requestAnimationFrame(() => {
        app.render();
        _renderPending = false;
    });
}

viewContainer.appendChild(app.canvas);

export const world = new PIXI.Container();

app.stage.addChild(world);

export const mapSquare = new PIXI.Graphics();
mapSquare.rect(0, 0, 4096, 4096);
mapSquare.fill(0x777777);
mapSquare.zIndex = -Infinity;
world.addChildAt(mapSquare, 0);

export const mapSprite = new PIXI.Sprite();
mapSprite._type = "map";
mapSprite.x = 0;
mapSprite.y = 0;
mapSprite.width = 4096;
mapSprite.height = 4096;
mapSprite.zIndex = -99999
world.addChildAt(mapSprite, 1);

fitMapSpriteToCanvas()
render();

export const mapOverlaySprite = new PIXI.Sprite();
mapOverlaySprite._type = "overlay";
mapOverlaySprite.x = 0;
mapOverlaySprite.y = -500;
mapOverlaySprite.width = 4096;
mapOverlaySprite.height = 4596;
mapOverlaySprite.zIndex = -9999
world.addChildAt(mapOverlaySprite, 2);

render();

export function markerSprites() {
    return world.children.flatMap(e => e.children).filter(c => c._type === "marker");
}

export function sortSprites() {
    world.children.filter(c => c._type === "marker").sort((a, b) => {
        const aIsNotGrey = a.tint !== 0x808080;
        const bIsNotGrey = b.tint !== 0x808080;

        return a.visible - b.visible ||
            aIsNotGrey - bIsNotGrey ||
            a.zIndex - b.zIndex ||
            a.z - b.z
    });
    render();
}

export function clearMarkers() {
    markerSprites().forEach(c => c.destroy());
    render();
}

export function fitMapSpriteToCanvas() {
    const canvasHeight = app.screen.height;
    const imageHeight = mapSprite.height;
    const scale = canvasHeight / imageHeight;
    world.scale.set(scale);
    world.x = (app.screen.width - mapSprite.width * scale) / 2;
    world.y = 0;
    scaleMarkersToZoom();
}

function zoomAt(px, py, factor) {
    const oldScale = world.scale.x || 1;
    const newScale = Math.min(32, Math.max(0.1, oldScale * factor));
    if (newScale === oldScale) return;

    const worldX = (px - world.x) / oldScale;
    const worldY = (py - world.y) / oldScale;
    world.scale.set(newScale);
    world.x = px - worldX * newScale;
    world.y = py - worldY * newScale;
    scaleMarkersToZoom();
}

export function zoomIn() {
    zoomAt(app.screen.width / 2, app.screen.height / 2, 1.2);
}

export function zoomOut() {
    zoomAt(app.screen.width / 2, app.screen.height / 2, 1 / 1.2);
}

function applyMarkerScale(worldScale, multiplier = 1, sprites = markerSprites()) {
    sprites.forEach(sprite => {
        const screenSize = sprite._screenSize || 24;
        const baseScale = (screenSize * multiplier) / sprite.texture.width;
        sprite.scale.set(baseScale / worldScale);
    })
}

export function scaleMarkersToZoom() {
    applyMarkerScale(world.scale.x);
    render();
}

let lastViewWidth = app.screen.width;
let lastViewHeight = app.screen.height;
new ResizeObserver(entries => {
    const {width, height} = entries[0].contentRect;
    if (!width || !height || (width === lastViewWidth && height === lastViewHeight)) return;

    const scale = world.scale.x || 1;
    const centerWorldX = (lastViewWidth / 2 - world.x) / scale;
    const centerWorldY = (lastViewHeight / 2 - world.y) / scale;
    app.renderer.resize(width, height);
    lastViewWidth = app.screen.width;
    lastViewHeight = app.screen.height;
    world.x = lastViewWidth / 2 - centerWorldX * scale;
    world.y = lastViewHeight / 2 - centerWorldY * scale;
    app.render();
}).observe(viewContainer);

onTextureLoaded((key, texture) => {
    const sprites = markerSprites().filter(sprite => sprite.texture === texture);
    if (!sprites.length) return;
    applyMarkerScale(world.scale.x, 1, sprites);
    render();
});

function setupPanZoom() {
    const touches = new Map();
    let lastDistance = null;
    let panAnchor = null;

    document.addEventListener("pointerdown", e => {
        const trackOnMap = e.target === app.canvas && !(e.pointerType === 'mouse' && e.button !== 0);
        markerGesture.pointerDown(e, trackOnMap);
        if (trackOnMap) {
            closeTooltip();
            app.canvas.setPointerCapture(e.pointerId);
        }
    }, true);
    document.addEventListener("pointermove", e => markerGesture.pointerMove(e), true);
    document.addEventListener("pointercancel", e => markerGesture.pointerCancel(e), true);

    app.canvas.addEventListener("pointerdown", e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        touches.set(e.pointerId, {x: e.clientX, y: e.clientY});
        closeTooltip();
        render();

        if (touches.size === 1) {
            const t = touches.values().next().value;
            panAnchor = {x: t.x, y: t.y};
        }

        if (touches.size === 2) {
            lastDistance = null;
            panAnchor = null;
        }
    });

    app.canvas.addEventListener("pointermove", e => {
        if (!touches.has(e.pointerId)) return;

        touches.set(e.pointerId, {x: e.clientX, y: e.clientY});
        render();

        // -----------------------------
        // PINCH ZOOM (exactly 2 touches)
        // -----------------------------
        if (touches.size === 2) {
            const pts = [...touches.values()];
            const p1 = pts[0];
            const p2 = pts[1];

            const dx = p2.x - p1.x;
            const dy = p2.y - p1.y;
            const distance = Math.sqrt(dx * dx + dy * dy);

            if (lastDistance !== null) {
                const scaleFactor = distance / lastDistance;

                const midX = (p1.x + p2.x) / 2;
                const midY = (p1.y + p2.y) / 2;

                const rect = app.canvas.getBoundingClientRect();
                const px = midX - rect.left;
                const py = midY - rect.top;

                zoomAt(px, py, scaleFactor);
            }

            lastDistance = distance;
            return; // IMPORTANT: do not pan during pinch
        }

        // -----------------------------
        // PAN (exactly 1 touch)
        // -----------------------------
        if (touches.size === 1) {
            const t = touches.values().next().value;

            if (panAnchor) {
                const dx = t.x - panAnchor.x;
                const dy = t.y - panAnchor.y;

                world.x += dx;
                world.y += dy;

                // update anchor
                panAnchor.x = t.x;
                panAnchor.y = t.y;
            }
        }
    });

    app.canvas.addEventListener("pointerup", e => {
        if (!touches.has(e.pointerId)) return;
        touches.delete(e.pointerId);
        render();

        if (touches.size < 2) {
            lastDistance = null;
        }

        if (touches.size === 1) {
            // Reset pan anchor to remaining finger
            const t = touches.values().next().value;
            panAnchor = {x: t.x, y: t.y};
        }

        if (touches.size === 0) {
            panAnchor = null;
        }
    });

    app.canvas.addEventListener("pointercancel", e => {
        if (!touches.has(e.pointerId)) return;
        touches.delete(e.pointerId);
        if (touches.size < 2) lastDistance = null;
        if (touches.size === 0) panAnchor = null;
        render();
    });

    // Desktop wheel zoom unchanged
    app.canvas.addEventListener("wheel", e => {
        e.preventDefault();
        const scaleBy = 1.2;
        const rect = app.canvas.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        zoomAt(px, py, e.deltaY > 0 ? 1 / scaleBy : scaleBy);
    }, {passive: false});
}

setupPanZoom();

export async function exportRegion({
       x = mapOverlaySprite.x,
       y = mapOverlaySprite.y,
       width = mapOverlaySprite.width,
       height = mapOverlaySprite.height,
       markerScale = 0.5,
       resolution = 1,
       quality = 0.92,
       background = app.renderer.background.color,
       antialias = false,
       filename,
} = {}) {
    if (!(width > 0) || !(height > 0)) {
        throw new Error(`exportRegion: width and height must be positive, got ${width}x${height}`);
    }

    // A single texture holds the whole export, so keep it inside what the GPU allows.
    const gl = app.renderer.gl;
    const maxTextureSize = gl ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : Infinity;
    const longestSide = Math.max(width, height) * resolution;
    if (longestSide > maxTextureSize) {
        const capped = Math.max(maxTextureSize / Math.max(width, height), 1 / Math.max(width, height));
        console.warn(`exportRegion: ${Math.round(longestSide)}px exceeds the max texture size `
            + `(${maxTextureSize}px), lowering resolution ${resolution} to ${capped}`);
        resolution = capped;
    }

    const frame = new PIXI.Rectangle(x, y, width, height);

    let canvas;
    applyMarkerScale(1, markerScale);
    try {
        canvas = app.renderer.extract.canvas({
            target: world,
            frame,
            resolution,
            antialias,
            // Normalized to an rgba array, a plain 0x000000 would be treated as transparent.
            clearColor: background == null ? [0, 0, 0, 0] : new PIXI.Color(background).toArray(),
        });
    } finally {
        // Put the markers back at whatever the user's zoom needs and repaint the view.
        scaleMarkersToZoom();
    }

    const blob = await new Promise((resolve, reject) => {
        canvas.toBlob(
            result => result ? resolve(result) : reject(new Error("exportRegion: canvas.toBlob() failed")),
            "image/webp",
            quality
        );
    });

    if (blob.type !== "image/webp") {
        console.warn(`exportRegion: browser encoded ${blob.type} instead of image/webp`);
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = filename || `map-export_${Math.round(x)}-${Math.round(y)}_${Math.round(width)}x${Math.round(height)}.webp`;
    link.href = url;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    return blob;
}

window.exportRegion = exportRegion;