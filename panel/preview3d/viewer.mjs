import {
    ACESFilmicToneMapping, AmbientLight, Box3, BufferGeometry, BufferAttribute, Color, CylinderGeometry,
    DirectionalLight, DoubleSide, Euler, ExtrudeGeometry, Group, HemisphereLight, MathUtils, Mesh,
    MeshBasicMaterial, MeshStandardMaterial, Path, PerspectiveCamera, PMREMGenerator, Raycaster, Scene,
    Shape, SRGBColorSpace, Vector2, Vector3, WebGLRenderer
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

let stepWorker = null;
let stepJobId = 0;

const BOARD_THICKNESS = 1.6;
const BOARD_TOP_Z = -0.02;
const BOARD_BOTTOM_Z = BOARD_TOP_Z - BOARD_THICKNESS;
const PAD_THICKNESS = 0.04;
const SILK_TOP_Z = 0.025;
const SILK_BOTTOM_Z = BOARD_BOTTOM_Z - 0.025;

function resetStepWorker() {
    if (stepWorker) {
        stepWorker.terminate();
        stepWorker = null;
    }
}

function readSteps(models, signal) {
    if (!models.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
        const id = ++stepJobId;
        const worker = stepWorker ?? (stepWorker = new Worker(new URL("./step-worker.js", import.meta.url)));
        const finish = (callback, value, terminate = false) => {
            signal.removeEventListener("abort", abort);
            worker.onmessage = null;
            worker.onerror = null;
            if (terminate) resetStepWorker();
            callback(value);
        };
        const abort = () => finish(reject, signal.reason, true);
        signal.addEventListener("abort", abort, { once: true });
        worker.onmessage = ({ data }) => {
            if (data.id !== id) return;
            data.error ? finish(reject, new Error(data.error)) : finish(resolve, data.meshes);
        };
        worker.onerror = () => finish(reject, new Error("Could not initialize the STEP viewer."), true);
        try {
            const buffers = models.map(model => Uint8Array.from(atob(model.data), char => char.charCodeAt(0)));
            worker.postMessage({ id, buffers }, buffers.map(buffer => buffer.buffer));
        } catch (error) {
            finish(reject, error);
        }
    });
}

function addStep(parent, meshes, descriptor) {
    const group = new Group();
    for (const { position, normal, index, color } of meshes) {
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(position, 3));
        geometry.setIndex(new BufferAttribute(index, 1));
        if (normal) geometry.setAttribute("normal", new BufferAttribute(normal, 3));
        else geometry.computeVertexNormals();
        const material = new MeshStandardMaterial({
            color: color ? new Color().setRGB(color[0], color[1], color[2], SRGBColorSpace) : new Color(0x7a8fa8),
            roughness: 0.45, metalness: 0.22
        });
        group.add(new Mesh(geometry, material));
    }
    group.rotation.copy(new Euler(...(descriptor.rotation || [0, 0, 0]).map(MathUtils.degToRad), "ZYX"));
    group.position.fromArray(descriptor.translation || [0, 0, 0]);
    parent.add(group);
}

function parseEasyEdaObj(text) {
    const materials = new Map();
    const lines = text.split(/\r?\n/);
    const geometryLines = [];
    let current = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith("newmtl ")) {
            current = { name: line.slice(7).trim(), kd: null, ks: null, d: 0 };
            continue;
        }
        if (current) {
            if (line === "endmtl") {
                const color = current.kd
                    ? new Color().setRGB(current.kd[0], current.kd[1], current.kd[2], SRGBColorSpace)
                    : new Color(0x7a8fa8);
                const spec = current.ks ? (current.ks[0] + current.ks[1] + current.ks[2]) / 3 : 0.15;
                const metallic = Math.min(0.8, Math.max(0.05, spec * 1.1));
                const opacity = current.d > 0.01 && current.d < 0.99 ? 1 - current.d : 1;
                materials.set(current.name, new MeshStandardMaterial({
                    color,
                    roughness: Math.max(0.22, 0.65 - metallic * 0.45),
                    metalness: metallic,
                    transparent: opacity < 1,
                    opacity,
                }));
                current = null;
            } else if (line.startsWith("Kd ")) {
                const rgb = line.slice(3).trim().split(/\s+/).map(Number);
                if (rgb.length >= 3 && rgb.every(Number.isFinite)) current.kd = rgb.slice(0, 3);
            } else if (line.startsWith("Ks ")) {
                const rgb = line.slice(3).trim().split(/\s+/).map(Number);
                if (rgb.length >= 3 && rgb.every(Number.isFinite)) current.ks = rgb.slice(0, 3);
            } else if (line.startsWith("d ")) {
                const alpha = Number(line.slice(2).trim());
                if (Number.isFinite(alpha)) current.d = alpha;
            }
            continue;
        }
        geometryLines.push(rawLine);
    }
    const object = new OBJLoader().parse(geometryLines.join("\n"));
    const fallback = new MeshStandardMaterial({ color: 0x8095ae, roughness: 0.62, metalness: 0.16 });
    const resolveMat = mat => (mat?.name && materials.get(mat.name)) || fallback;
    object.traverse(child => {
        if (!child.isMesh) return;
        const oldMats = Array.isArray(child.material) ? child.material : [child.material];
        child.material = Array.isArray(child.material) ? oldMats.map(resolveMat) : resolveMat(child.material);
        for (const old of oldMats) old?.dispose?.();
    });
    return object;
}

function addObj(parent, asset) {
    const object = parseEasyEdaObj(atob(asset.data));
    if (asset.normalize) {
        const wrapper = new Group();
        const rotation = asset.rotation || [0, 0, 0];
        const translation = asset.translation || [0, 0, 0];
        object.rotation.copy(new Euler(...rotation.map(MathUtils.degToRad), "ZYX"));
        wrapper.add(object);
        wrapper.updateMatrixWorld(true);
        const box = new Box3().setFromObject(wrapper);
        if (!box.isEmpty()) {
            const center = box.getCenter(new Vector3());
            object.position.set(
                translation[0] - center.x,
                translation[1] - center.y,
                translation[2] - box.min.z
            );
        }
        parent.add(wrapper);
    } else {
        object.rotation.x = Math.PI / 2;
        parent.add(object);
    }
}

function roundedRectShape(w, h, r) {
    const shape = new Shape();
    const hw = w / 2, hh = h / 2;
    const rad = Math.max(0, Math.min(r, hw - 1e-4, hh - 1e-4));
    if (rad <= 1e-4) {
        shape.moveTo(-hw, -hh);
        shape.lineTo(hw, -hh);
        shape.lineTo(hw, hh);
        shape.lineTo(-hw, hh);
        shape.closePath();
        return shape;
    }
    shape.moveTo(-hw + rad, -hh);
    shape.lineTo(hw - rad, -hh);
    shape.absarc(hw - rad, -hh + rad, rad, -Math.PI / 2, 0, false);
    shape.lineTo(hw, hh - rad);
    shape.absarc(hw - rad, hh - rad, rad, 0, Math.PI / 2, false);
    shape.lineTo(-hw + rad, hh);
    shape.absarc(-hw + rad, hh - rad, rad, Math.PI / 2, Math.PI, false);
    shape.lineTo(-hw, -hh + rad);
    shape.absarc(-hw + rad, -hh + rad, rad, Math.PI, Math.PI * 1.5, false);
    shape.closePath();
    return shape;
}

function stadiumPath(w, h, cx = 0, cy = 0, rotRad = 0) {
    const path = new Path();
    const r = Math.min(w, h) / 2;
    const steps = 16;
    const pts = [];
    if (Math.abs(w - h) < 1e-3) {
        for (let i = 0; i < steps; i++) {
            const a = (i / steps) * Math.PI * 2;
            pts.push([Math.cos(a) * r, Math.sin(a) * r]);
        }
    } else if (w > h) {
        const dx = (w - h) / 2;
        for (let i = 0; i <= steps / 2; i++) {
            const a = -Math.PI / 2 + (i / (steps / 2)) * Math.PI;
            pts.push([dx + Math.cos(a) * r, Math.sin(a) * r]);
        }
        for (let i = 0; i <= steps / 2; i++) {
            const a = Math.PI / 2 + (i / (steps / 2)) * Math.PI;
            pts.push([-dx + Math.cos(a) * r, Math.sin(a) * r]);
        }
    } else {
        const dy = (h - w) / 2;
        for (let i = 0; i <= steps / 2; i++) {
            const a = (i / (steps / 2)) * Math.PI;
            pts.push([Math.cos(a) * r, dy + Math.sin(a) * r]);
        }
        for (let i = 0; i <= steps / 2; i++) {
            const a = Math.PI + (i / (steps / 2)) * Math.PI;
            pts.push([Math.cos(a) * r, -dy + Math.sin(a) * r]);
        }
    }
    const cos = Math.cos(rotRad), sin = Math.sin(rotRad);
    pts.forEach(([px, py], index) => {
        const rx = cx + px * cos - py * sin;
        const ry = cy + px * sin + py * cos;
        if (index === 0) path.moveTo(rx, ry);
        else path.lineTo(rx, ry);
    });
    path.closePath();
    return path;
}

function pinTokens(value) {
    return String(value || "").toUpperCase().split(/[,/\s]+/).filter(Boolean);
}

function pinsMatch(a, b) {
    const sa = String(a || "").trim().toUpperCase();
    const sb = String(b || "").trim().toUpperCase();
    if (!sa || !sb) return false;
    if (sa === sb) return true;
    const ta = pinTokens(sa);
    const tb = pinTokens(sb);
    return ta.some(x => tb.includes(x));
}

function makePadShape(pad) {
    const w = Math.max(0.05, Number(pad.w) || 0);
    const h = Math.max(0.05, Number(pad.h) || 0);
    if (pad.shape === "polygon" && Array.isArray(pad.points) && pad.points.length >= 3) {
        const clean = [];
        for (const [px, py] of pad.points) {
            const lx = px - pad.x, ly = py - pad.y;
            const prev = clean[clean.length - 1];
            if (!prev || Math.hypot(lx - prev[0], ly - prev[1]) > 1e-4) clean.push([lx, ly]);
        }
        if (clean.length > 2 && Math.hypot(clean[0][0] - clean[clean.length - 1][0], clean[0][1] - clean[clean.length - 1][1]) <= 1e-4) {
            clean.pop();
        }
        if (clean.length >= 3) {
            const shape = new Shape();
            clean.forEach(([lx, ly], i) => (i === 0 ? shape.moveTo(lx, ly) : shape.lineTo(lx, ly)));
            shape.closePath();
            return shape;
        }
    }
    if (pad.shape === "ellipse") {
        const shape = new Shape();
        shape.absellipse(0, 0, w / 2, h / 2, 0, Math.PI * 2, false, 0);
        return shape;
    }
    if (pad.shape === "oval") {
        return roundedRectShape(w, h, Math.min(w, h) / 2);
    }
    if (pad.shape === "roundrect") {
        const r = Number(pad.radius) || Math.min(w, h) * 0.2;
        return roundedRectShape(w, h, r);
    }
    return roundedRectShape(w, h, Math.min(w, h) * 0.04);
}

function buildSilkscreenMesh(tracks, arcs, z, material) {
    const positions = [];
    const normals = [];
    const indices = [];
    const nz = z >= 0 ? 1 : -1;

    const pushTri = (ax, ay, bx, by, cx, cy) => {
        const base = positions.length / 3;
        positions.push(ax, ay, z, bx, by, z, cx, cy, z);
        normals.push(0, 0, nz, 0, 0, nz, 0, 0, nz);
        if (nz > 0) indices.push(base, base + 1, base + 2);
        else indices.push(base, base + 2, base + 1);
    };

    const addCap = (cx, cy, r) => {
        const segs = 8;
        for (let i = 0; i < segs; i++) {
            const a0 = (i / segs) * Math.PI * 2;
            const a1 = ((i + 1) / segs) * Math.PI * 2;
            pushTri(cx, cy, cx + Math.cos(a0) * r, cy + Math.sin(a0) * r, cx + Math.cos(a1) * r, cy + Math.sin(a1) * r);
        }
    };

    const addSegment = (x1, y1, x2, y2, halfW) => {
        const dx = x2 - x1, dy = y2 - y1;
        const len = Math.hypot(dx, dy);
        if (len < 1e-5) {
            addCap(x1, y1, halfW);
            return;
        }
        const nx = (-dy / len) * halfW;
        const ny = (dx / len) * halfW;
        pushTri(x1 + nx, y1 + ny, x1 - nx, y1 - ny, x2 - nx, y2 - ny);
        pushTri(x1 + nx, y1 + ny, x2 - nx, y2 - ny, x2 + nx, y2 + ny);
    };

    for (const track of tracks) {
        const pts = track.points;
        if (!Array.isArray(pts) || pts.length < 2) continue;
        const halfW = Math.max(0.05, Math.min(0.6, (Number(track.w) || 0.15) / 2));
        for (let i = 0; i < pts.length - 1; i++) {
            addSegment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], halfW);
            addCap(pts[i][0], pts[i][1], halfW);
        }
        addCap(pts[pts.length - 1][0], pts[pts.length - 1][1], halfW);
    }

    for (const arc of arcs) {
        const r = Number(arc.r) || 0;
        if (r <= 1e-3) continue;
        const halfW = Math.max(0.05, Math.min(0.6, (Number(arc.w) || 0.15) / 2));
        const start = Number(arc.start) || 0;
        let sweep = (Number(arc.end) || 360) - start;
        if (sweep <= 0) sweep += 360;
        const segs = Math.max(12, Math.min(48, Math.ceil((sweep / 360) * 36)));
        let prev = null;
        for (let i = 0; i <= segs; i++) {
            const a = MathUtils.degToRad(start + (sweep * i) / segs);
            const px = arc.x + Math.cos(a) * r;
            const py = arc.y + Math.sin(a) * r;
            if (prev) addSegment(prev[0], prev[1], px, py, halfW);
            prev = [px, py];
        }
    }

    if (!positions.length) return null;
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
    geometry.setIndex(indices);
    return new Mesh(geometry, material);
}

function buildFootprintGroup(footprint, cadBounds) {
    if (!footprint) return null;
    const pads = footprint.pads || [];
    const holes = footprint.holes || [];
    const tracks = footprint.tracks || [];
    const arcs = footprint.arcs || [];
    if (!pads.length && !holes.length && !tracks.length && !arcs.length) return null;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const expand = (x, y, pad = 0) => {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        minX = Math.min(minX, x - pad);
        maxX = Math.max(maxX, x + pad);
        minY = Math.min(minY, y - pad);
        maxY = Math.max(maxY, y + pad);
    };
    for (const p of pads) {
        const r = Math.hypot(p.w || 0, p.h || 0) / 2;
        expand(p.x, p.y, r);
        if (Array.isArray(p.points)) {
            for (const [px, py] of p.points) expand(px, py, 0.1);
        }
    }
    for (const h of holes) expand(h.x, h.y, (h.d || 0) / 2);
    for (const t of tracks) {
        for (const [px, py] of t.points || []) expand(px, py, (t.w || 0.15) / 2);
    }
    for (const a of arcs) expand(a.x, a.y, (a.r || 0) + (a.w || 0.15) / 2);
    if (cadBounds && !cadBounds.isEmpty()) {
        expand(cadBounds.min.x, cadBounds.min.y, 0);
        expand(cadBounds.max.x, cadBounds.max.y, 0);
    }
    if (!Number.isFinite(minX)) return null;

    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const margin = Math.max(1.2, Math.min(3.5, Math.max(spanX, spanY) * 0.18));
    const boardW = spanX + margin * 2;
    const boardH = spanY + margin * 2;
    const boardCx = (minX + maxX) / 2;
    const boardCy = (minY + maxY) / 2;
    const cornerR = Math.min(0.8, Math.min(boardW, boardH) * 0.08);

    const group = new Group();

    // Collect deduplicated drill holes for the PCB substrate cutout
    const boardHoles = [];
    const addBoardHole = (x, y, d, slot = 0, rot = 0, w = 0, h = 0) => {
        if (!(d > 0.08)) return;
        const lx = x - boardCx, ly = y - boardCy;
        const maxR = Math.max(d, slot) / 2;
        if (Math.abs(lx) + maxR >= boardW / 2 - 0.15 || Math.abs(ly) + maxR >= boardH / 2 - 0.15) return;
        for (const existing of boardHoles) {
            if (Math.hypot(existing.lx - lx, existing.ly - ly) < (existing.maxR + maxR) * 0.95) return;
        }
        boardHoles.push({ lx, ly, d, slot, rot, w, h, maxR });
    };
    for (const p of pads) {
        if ((p.hole || 0) > 0.08) addBoardHole(p.x, p.y, p.hole, p.slot || 0, p.rot || 0, p.w || 0, p.h || 0);
    }
    for (const h of holes) addBoardHole(h.x, h.y, h.d, 0, 0, h.d, h.d);

    // Build PCB board substrate with actual drilled holes
    const boardShape = roundedRectShape(boardW, boardH, cornerR);
    for (const bh of boardHoles) {
        const hw = bh.slot > bh.d ? (bh.w >= bh.h ? bh.slot : bh.d) : bh.d;
        const hh = bh.slot > bh.d ? (bh.w >= bh.h ? bh.d : bh.slot) : bh.d;
        boardShape.holes.push(stadiumPath(hw, hh, bh.lx, bh.ly, MathUtils.degToRad(bh.rot)));
    }
    const boardGeo = new ExtrudeGeometry(boardShape, { depth: BOARD_THICKNESS, bevelEnabled: false, curveSegments: 16 });
    const soldermaskMat = new MeshStandardMaterial({ color: 0x1b5e38, roughness: 0.48, metalness: 0.08 });
    const fr4EdgeMat = new MeshStandardMaterial({ color: 0x62744a, roughness: 0.72, metalness: 0.05 });
    const boardMesh = new Mesh(boardGeo, [soldermaskMat, fr4EdgeMat]);
    boardMesh.position.set(boardCx, boardCy, BOARD_BOTTOM_Z);
    boardMesh.renderOrder = 0;
    group.add(boardMesh);

    const setBoardOpacity = (value) => {
        const alpha = Math.max(0, Math.min(1, Number(value)));
        if (alpha <= 0.01) {
            boardMesh.visible = false;
            silkMat.color.setHex(0x475569);
            fabMat.color.setHex(0x64748b);
            return;
        }
        boardMesh.visible = true;
        silkMat.color.setHex(0xf2f4f7);
        fabMat.color.setHex(0xaab7c4);
        const isTranslucent = alpha < 0.99;
        for (const mat of [soldermaskMat, fr4EdgeMat]) {
            mat.transparent = isTranslucent;
            mat.opacity = isTranslucent ? alpha : 1;
            mat.depthWrite = !isTranslucent;
            mat.needsUpdate = true;
        }
    };

    // Copper pads (ENIG gold finish) & plated barrels
    const padMat = new MeshStandardMaterial({ color: 0xd9b35c, roughness: 0.28, metalness: 0.82 });
    const barrelMat = new MeshStandardMaterial({ color: 0xc99f47, roughness: 0.34, metalness: 0.8, side: DoubleSide });
    const hoverPadMat = new MeshBasicMaterial({ color: 0x00f0ff, toneMapped: false });
    const lockPadMat = new MeshBasicMaterial({ color: 0xffa600, toneMapped: false });
    const hoverBarrelMat = new MeshBasicMaterial({ color: 0x00f0ff, toneMapped: false, side: DoubleSide });
    const lockBarrelMat = new MeshBasicMaterial({ color: 0xffa600, toneMapped: false, side: DoubleSide });
    const padRecords = [];
    const padMeshes = [];
    const highlightGroup = new Group();
    highlightGroup.renderOrder = 6;
    group.add(highlightGroup);

    const makeRingBorderGeo = (pad, padShape, border, depth) => {
        const w = Math.max(0.05, Number(pad.w) || 0);
        const h = Math.max(0.05, Number(pad.h) || 0);
        const outer = makePadShape({
            ...pad,
            w: w + border * 2,
            h: h + border * 2,
            radius: pad.radius ? Number(pad.radius) + border : undefined,
            points: Array.isArray(pad.points) ? pad.points.map(([px, py]) => [
                pad.x + (px - pad.x) * (1 + border / Math.max(0.25, w / 2)),
                pad.y + (py - pad.y) * (1 + border / Math.max(0.25, h / 2)),
            ]) : undefined,
        });
        const innerPts = padShape.getPoints(16);
        if (innerPts.length >= 3) {
            const holePath = new Path();
            innerPts.forEach((pt, idx) => (idx === 0 ? holePath.moveTo(pt.x, pt.y) : holePath.lineTo(pt.x, pt.y)));
            holePath.closePath();
            outer.holes.push(holePath);
        }
        return new ExtrudeGeometry(outer, { depth, bevelEnabled: false, curveSegments: 16 });
    };

    for (const pad of pads) {
        const padNum = String(pad.num || "").trim();
        const hole = Number(pad.hole) || 0;
        const slot = Number(pad.slot) || 0;
        const baseShape = makePadShape(pad);
        const shape = makePadShape(pad);
        const rotRad = MathUtils.degToRad(pad.rot || 0);
        if (hole > 0.08) {
            const minDim = Math.min(pad.w || hole, pad.h || hole);
            if (hole < minDim - 0.04) {
                const hw = slot > hole ? (pad.w >= pad.h ? slot : hole) : hole;
                const hh = slot > hole ? (pad.w >= pad.h ? hole : slot) : hole;
                shape.holes.push(stadiumPath(hw, hh, 0, 0, 0));
            }
        }
        const padGeo = new ExtrudeGeometry(shape, { depth: PAD_THICKNESS, bevelEnabled: false, curveSegments: 16 });
        const meshes = [];
        const barrels = [];
        const placeRing = (zBase) => {
            const mesh = new Mesh(padGeo, padMat);
            mesh.position.set(pad.x, pad.y, zBase);
            mesh.rotation.z = rotRad;
            mesh.renderOrder = 2;
            mesh.userData.padNum = padNum;
            group.add(mesh);
            meshes.push(mesh);
            if (padNum) padMeshes.push(mesh);
        };
        if (pad.layer === "top" || pad.layer === "multi") placeRing(-0.005);
        if (pad.layer === "bottom" || pad.layer === "multi") placeRing(BOARD_BOTTOM_Z - PAD_THICKNESS + 0.005);

        if (pad.layer === "multi" && hole > 0.08 && pad.plated !== false && !(slot > hole + 0.05)) {
            const barrelGeo = new CylinderGeometry(hole / 2, hole / 2, BOARD_THICKNESS + PAD_THICKNESS, 18, 1, true);
            barrelGeo.rotateX(Math.PI / 2);
            const barrel = new Mesh(barrelGeo, barrelMat);
            barrel.position.set(pad.x, pad.y, (BOARD_TOP_Z + BOARD_BOTTOM_Z) / 2);
            barrel.renderOrder = 2;
            barrel.userData.padNum = padNum;
            group.add(barrel);
            barrels.push(barrel);
            if (padNum) padMeshes.push(barrel);
        }
        padRecords.push({ pad, padNum, baseShape, padGeo, rotRad, meshes, barrels });
    }

    const clearHighlightMeshes = () => {
        while (highlightGroup.children.length) {
            const child = highlightGroup.children.pop();
            child.geometry?.dispose?.();
            child.material?.dispose?.();
        }
    };

    const setHighlightedPin = (pinNum, locked = false) => {
        clearHighlightMeshes();
        const activePadMat = locked ? lockPadMat : hoverPadMat;
        const activeBarrelMat = locked ? lockBarrelMat : hoverBarrelMat;
        const coreColor = locked ? 0xff9f00 : 0x00e5ff;
        const ringColor = locked ? 0xffe600 : 0x00ffff;
        let matched = false;
        for (const rec of padRecords) {
            const hit = Boolean(pinNum && rec.padNum && pinsMatch(rec.padNum, pinNum));
            for (const m of rec.meshes) m.material = hit ? activePadMat : padMat;
            for (const b of rec.barrels) b.material = hit ? activeBarrelMat : barrelMat;
            if (hit) {
                matched = true;
                const minDim = Math.max(0.25, Math.min(rec.pad.w || 0.5, rec.pad.h || 0.5));
                const border = Math.max(0.16, Math.min(0.42, minDim * 0.34));
                const depth = Math.max(0.16, Math.min(0.34, minDim * 0.28));
                const zBase = rec.pad.layer === "bottom"
                    ? (BOARD_BOTTOM_Z - depth)
                    : -0.02;

                // Thick 3D neon border frame (visible from every angle and through opaque component bodies)
                const frameGeo = makeRingBorderGeo(rec.pad, rec.baseShape, border, depth);
                const frameMat = new MeshBasicMaterial({
                    color: ringColor,
                    toneMapped: false,
                    depthTest: false,
                    depthWrite: false,
                    transparent: true,
                    opacity: 0.94,
                });
                const frameMesh = new Mesh(frameGeo, frameMat);
                frameMesh.position.set(rec.pad.x, rec.pad.y, zBase);
                frameMesh.rotation.z = rec.rotRad;
                frameMesh.renderOrder = 8;

                // Vivid X-ray pad fill cap so hidden pads under IC packages glow unmistakably
                const xrayCapGeo = new ExtrudeGeometry(rec.baseShape, { depth: depth * 0.7, bevelEnabled: false, curveSegments: 16 });
                const xrayCapMat = new MeshBasicMaterial({
                    color: coreColor,
                    toneMapped: false,
                    depthTest: false,
                    depthWrite: false,
                    transparent: true,
                    opacity: 0.52,
                });
                const xrayCap = new Mesh(xrayCapGeo, xrayCapMat);
                xrayCap.position.set(rec.pad.x, rec.pad.y, zBase);
                xrayCap.rotation.z = rec.rotRad;
                xrayCap.renderOrder = 7;

                highlightGroup.add(xrayCap, frameMesh);
            }
        }
        return matched;
    };

    const disposeExtraMaterials = () => {
        clearHighlightMeshes();
        hoverPadMat.dispose();
        lockPadMat.dispose();
        hoverBarrelMat.dispose();
        lockBarrelMat.dispose();
    };

    // Silkscreen layers (renderOrder 3 so translucent PCB never tints silkscreen)
    const silkMat = new MeshStandardMaterial({ color: 0xf2f4f7, roughness: 0.55, metalness: 0.04 });
    const fabMat = new MeshStandardMaterial({ color: 0xaab7c4, roughness: 0.65, metalness: 0.04 });

    const topSilkTracks = tracks.filter(t => t.layer === "topSilk");
    const topSilkArcs = arcs.filter(a => a.layer === "topSilk");
    const topSilkMesh = buildSilkscreenMesh(topSilkTracks, topSilkArcs, SILK_TOP_Z, silkMat);
    if (topSilkMesh) { topSilkMesh.renderOrder = 3; group.add(topSilkMesh); }

    const bottomSilkTracks = tracks.filter(t => t.layer === "bottomSilk");
    const bottomSilkArcs = arcs.filter(a => a.layer === "bottomSilk");
    const bottomSilkMesh = buildSilkscreenMesh(bottomSilkTracks, bottomSilkArcs, SILK_BOTTOM_Z, silkMat);
    if (bottomSilkMesh) { bottomSilkMesh.renderOrder = 3; group.add(bottomSilkMesh); }

    const fabTracks = tracks.filter(t => t.layer === "fab");
    const fabArcs = arcs.filter(a => a.layer === "fab");
    const fabMesh = buildSilkscreenMesh(fabTracks, fabArcs, SILK_TOP_Z, fabMat);
    if (fabMesh) { fabMesh.renderOrder = 3; group.add(fabMesh); }

    return { group, setBoardOpacity, setHighlightedPin, padMeshes, disposeExtraMaterials };
}

export async function preloadSteps(payload, signal) {
    if (!payload || payload._stepMeshes) return;
    const steps = (payload.models || []).filter(model => model.format === "step");
    if (!steps.length) return;
    const meshes = await readSteps(steps, signal);
    signal.throwIfAborted();
    payload._stepMeshes = meshes;
}

export async function showModel(container, payload, signal, options = {}) {
    const steps = payload.models.filter(model => model.format === "step");
    const meshes = payload._stepMeshes || await readSteps(steps, signal);
    if (steps.length && !payload._stepMeshes) payload._stepMeshes = meshes;
    signal.throwIfAborted();

    const scene = new Scene();
    scene.background = new Color(0xf0f3f7);
    const root = new Group();
    const cadGroup = new Group();
    root.add(cadGroup);

    const disposeGroup = (group) => {
        const disposedGeos = new Set();
        const disposedMats = new Set();
        group.traverse(object => {
            if (object.geometry && !disposedGeos.has(object.geometry)) {
                disposedGeos.add(object.geometry);
                object.geometry.dispose();
            }
            const mats = Array.isArray(object.material) ? object.material : [object.material];
            for (const material of mats) {
                if (material && !disposedMats.has(material)) {
                    disposedMats.add(material);
                    material.dispose();
                }
            }
        });
    };

    let renderer, controls, resize, envTexture, footprintRef;
    let onContextMenu, onDblClick, onControlStart, onPointerMove, onPointerLeave, onPointerDown, onPointerUp;
    let animFrame = 0;
    let finishAnim = null;
    const cancelAnimation = () => {
        if (animFrame) {
            cancelAnimationFrame(animFrame);
            animFrame = 0;
        }
        if (finishAnim) {
            const done = finishAnim;
            finishAnim = null;
            done();
        }
    };
    const dispose = () => {
        cancelAnimation();
        resize?.disconnect();
        if (renderer?.domElement) {
            if (onContextMenu) renderer.domElement.removeEventListener("contextmenu", onContextMenu);
            if (onDblClick) renderer.domElement.removeEventListener("dblclick", onDblClick);
            if (onPointerMove) renderer.domElement.removeEventListener("pointermove", onPointerMove);
            if (onPointerLeave) renderer.domElement.removeEventListener("pointerleave", onPointerLeave);
            if (onPointerDown) renderer.domElement.removeEventListener("pointerdown", onPointerDown);
            if (onPointerUp) renderer.domElement.removeEventListener("pointerup", onPointerUp);
        }
        if (controls && onControlStart) controls.removeEventListener("start", onControlStart);
        controls?.dispose();
        footprintRef?.disposeExtraMaterials?.();
        disposeGroup(root);
        envTexture?.dispose();
        renderer?.dispose();
        renderer?.forceContextLoss();
        renderer?.domElement.remove();
    };
    try {
        for (let i = 0; i < steps.length; i++) addStep(cadGroup, meshes[i], steps[i]);
        for (const asset of payload.models.filter(model => model.format === "obj")) {
            addObj(cadGroup, asset);
        }
        const cadBounds = new Box3().setFromObject(cadGroup);
        const cadSize = cadBounds.getSize(new Vector3()).length();
        if (!Number.isFinite(cadSize) || cadSize <= 0) throw new Error("The 3D model contains no visible geometry.");

        const cadMaterialDefaults = new Map();
        cadGroup.traverse(object => {
            if (!object.isMesh) return;
            object.renderOrder = 4;
            const mats = Array.isArray(object.material) ? object.material : [object.material];
            for (const mat of mats) {
                if (mat && !cadMaterialDefaults.has(mat)) {
                    cadMaterialDefaults.set(mat, {
                        transparent: Boolean(mat.transparent),
                        opacity: typeof mat.opacity === "number" ? mat.opacity : 1,
                        depthWrite: mat.depthWrite !== false,
                    });
                }
            }
        });
        const applyComponentOpacity = (value) => {
            const alpha = Math.max(0, Math.min(1, Number(value)));
            if (alpha <= 0.01) {
                cadGroup.visible = false;
                return;
            }
            cadGroup.visible = true;
            const isTranslucent = alpha < 0.99;
            for (const [mat, orig] of cadMaterialDefaults) {
                if (isTranslucent) {
                    mat.transparent = true;
                    mat.opacity = Math.min(orig.opacity, alpha);
                    mat.depthWrite = false;
                } else {
                    mat.transparent = orig.transparent;
                    mat.opacity = orig.opacity;
                    mat.depthWrite = orig.depthWrite;
                }
                mat.needsUpdate = true;
            }
        };
        if (options.componentOpacity !== undefined) applyComponentOpacity(options.componentOpacity);

        const footprint = buildFootprintGroup(payload.footprint, cadBounds);
        footprintRef = footprint;
        const footprintGroup = footprint?.group || null;
        if (footprintGroup) {
            if (options.boardOpacity !== undefined) footprint.setBoardOpacity(options.boardOpacity);
            if (options.highlightedPin) footprint.setHighlightedPin(options.highlightedPin, Boolean(options.highlightedLocked));
            root.add(footprintGroup);
        }

        const totalBounds = new Box3().setFromObject(footprintGroup ? root : cadGroup);
        const size = totalBounds.getSize(new Vector3()).length();
        const focusCenter = cadBounds.getCenter(new Vector3());
        if (footprintGroup) {
            const fpCenter = totalBounds.getCenter(new Vector3());
            focusCenter.set(fpCenter.x, fpCenter.y, Math.max(0, focusCenter.z * 0.5));
        }
        root.position.sub(focusCenter);

        scene.add(root, new AmbientLight(0xffffff, 0.55), new HemisphereLight(0xffffff, 0xc8d2dc, 0.75));
        const keyLight = new DirectionalLight(0xffffff, 1.35);
        keyLight.position.set(1.6, -1.3, 2.4);
        const fillLight = new DirectionalLight(0xe6f0ff, 0.65);
        fillLight.position.set(-1.6, 1.4, -0.8);
        scene.add(keyLight, fillLight);

        const origin = new Vector3(0, 0, 0);
        const isoPos = new Vector3(0.95, -1.25, 1.05).normalize().multiplyScalar(size * 1.65);
        const topPos = new Vector3(0, -0.001, 1).normalize().multiplyScalar(size * 1.55);

        const camera = new PerspectiveCamera(38, 1, size / 1000, size * 100);
        camera.up.set(0, 0, 1);
        camera.position.copy(isoPos);
        renderer = new WebGLRenderer({ antialias: true });
        renderer.toneMapping = ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.08;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        const pmrem = new PMREMGenerator(renderer);
        const room = new RoomEnvironment();
        envTexture = pmrem.fromScene(room, 0.04).texture;
        scene.environment = envTexture;
        room.dispose();
        pmrem.dispose();
        renderer.domElement.setAttribute("aria-label", "Interactive 3D model. Left-drag to rotate, right-drag to pan, scroll to zoom, double-click to reset.");
        container.append(renderer.domElement);
        controls = new OrbitControls(camera, renderer.domElement);
        controls.enableRotate = true;
        controls.enableZoom = true;
        controls.enablePan = true;
        controls.screenSpacePanning = true;
        controls.zoomSpeed = 1.15;
        controls.panSpeed = 1.0;
        controls.minDistance = size * 0.12;
        controls.maxDistance = size * 12;
        controls.target.copy(origin);
        controls.update();
        controls.saveState();
        const render = () => renderer.render(scene, camera);

        const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
        const toSphericalZ = (offset) => {
            const r = Math.max(size * 0.05, offset.length());
            const polar = Math.acos(MathUtils.clamp(offset.z / r, -1, 1));
            const azim = Math.atan2(offset.y, offset.x);
            return { r, polar, azim };
        };
        const animateCamera = (endPos, endTarget, durationMs = 360) => {
            cancelAnimation();
            if (reducedMotion || durationMs <= 0) {
                controls.target.copy(endTarget);
                camera.position.copy(endPos);
                controls.update();
                render();
                return Promise.resolve();
            }
            const startTarget = controls.target.clone();
            const startS = toSphericalZ(camera.position.clone().sub(startTarget));
            const endS = toSphericalZ(endPos.clone().sub(endTarget));
            let dAzim = endS.azim - startS.azim;
            while (dAzim > Math.PI) dAzim -= Math.PI * 2;
            while (dAzim < -Math.PI) dAzim += Math.PI * 2;
            const t0 = performance.now();
            return new Promise(resolve => {
                finishAnim = resolve;
                const step = (now) => {
                    const p = Math.min(1, (now - t0) / durationMs);
                    const ease = 1 - Math.pow(1 - p, 3);
                    const r = MathUtils.lerp(startS.r, endS.r, ease);
                    const polar = MathUtils.lerp(startS.polar, endS.polar, ease);
                    const azim = startS.azim + dAzim * ease;
                    const sinP = Math.sin(polar);
                    controls.target.lerpVectors(startTarget, endTarget, ease);
                    camera.position.set(
                        controls.target.x + r * sinP * Math.cos(azim),
                        controls.target.y + r * sinP * Math.sin(azim),
                        controls.target.z + r * Math.cos(polar)
                    );
                    controls.update();
                    render();
                    if (p < 1) {
                        animFrame = requestAnimationFrame(step);
                    } else {
                        animFrame = 0;
                        const done = finishAnim;
                        finishAnim = null;
                        done?.();
                    }
                };
                animFrame = requestAnimationFrame(step);
            });
        };

        onControlStart = () => cancelAnimation();
        controls.addEventListener("start", onControlStart);
        onContextMenu = event => event.preventDefault();
        onDblClick = () => {
            animateCamera(isoPos, origin, 280);
        };
        const raycaster = new Raycaster();
        const pointerNdc = new Vector2();
        let lastHoveredPad = null;
        let clickStart = null;
        const pickPadNum = (event) => {
            if (!footprint?.padMeshes?.length) return null;
            const rect = renderer.domElement.getBoundingClientRect();
            if (!rect.width || !rect.height) return null;
            pointerNdc.set(
                ((event.clientX - rect.left) / rect.width) * 2 - 1,
                -((event.clientY - rect.top) / rect.height) * 2 + 1
            );
            raycaster.setFromCamera(pointerNdc, camera);
            const hits = raycaster.intersectObjects(footprint.padMeshes, false);
            return hits.length ? (hits[0].object.userData.padNum || null) : null;
        };
        onPointerMove = event => {
            if (event.buttons !== 0) return;
            const num = pickPadNum(event);
            renderer.domElement.style.cursor = num ? "pointer" : "";
            if (num !== lastHoveredPad) {
                lastHoveredPad = num;
                options.onPadHover?.(num);
            }
        };
        onPointerLeave = () => {
            renderer.domElement.style.cursor = "";
            if (lastHoveredPad !== null) {
                lastHoveredPad = null;
                options.onPadHover?.(null);
            }
        };
        onPointerDown = event => {
            if (event.button === 0) clickStart = { x: event.clientX, y: event.clientY };
        };
        onPointerUp = event => {
            if (event.button !== 0 || !clickStart) return;
            const moved = Math.hypot(event.clientX - clickStart.x, event.clientY - clickStart.y);
            clickStart = null;
            if (moved <= 4) {
                const num = pickPadNum(event);
                options.onPadClick?.(num);
            }
        };
        renderer.domElement.addEventListener("contextmenu", onContextMenu);
        renderer.domElement.addEventListener("dblclick", onDblClick);
        renderer.domElement.addEventListener("pointermove", onPointerMove);
        renderer.domElement.addEventListener("pointerleave", onPointerLeave);
        renderer.domElement.addEventListener("pointerdown", onPointerDown);
        renderer.domElement.addEventListener("pointerup", onPointerUp);
        const fit = () => {
            const width = container.clientWidth, height = container.clientHeight;
            if (!width || !height) return;
            camera.aspect = width / height;
            camera.updateProjectionMatrix();
            renderer.setSize(width, height, false);
            render();
        };
        controls.addEventListener("change", render);
        resize = new ResizeObserver(fit);
        resize.observe(container);
        if (options.animateFromTop !== false && !reducedMotion) {
            camera.position.copy(topPos);
            controls.target.copy(origin);
            controls.update();
            fit();
            animateCamera(isoPos, origin, 380);
        } else {
            fit();
        }
        return {
            dispose,
            hasFootprint: Boolean(footprint),
            setBoardOpacity(value) {
                if (!footprint) return;
                footprint.setBoardOpacity(value);
                render();
            },
            setComponentOpacity(value) {
                applyComponentOpacity(value);
                render();
            },
            setComponentVisible(visible) {
                applyComponentOpacity(visible ? 1 : 0);
                render();
            },
            setHighlightedPin(pinNum, locked = false) {
                if (!footprint) return false;
                const matched = footprint.setHighlightedPin(pinNum, locked);
                render();
                return matched;
            },
            animateToTop(durationMs = 260) {
                return animateCamera(topPos, origin, durationMs);
            },
        };
    } catch (error) {
        dispose();
        throw error;
    }
}
