import {
    ACESFilmicToneMapping, AmbientLight, Box3, BufferGeometry, BufferAttribute, Color, DirectionalLight,
    Euler, Group, HemisphereLight, MathUtils, Mesh, MeshStandardMaterial, PerspectiveCamera,
    PMREMGenerator, Scene, SRGBColorSpace, Vector3, WebGLRenderer
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

let stepWorker = null;
let stepJobId = 0;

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

export async function showModel(container, payload, signal) {
    const steps = payload.models.filter(model => model.format === "step");
    const meshes = await readSteps(steps, signal);
    signal.throwIfAborted();

    const scene = new Scene();
    scene.background = new Color(0x252729);
    const model = new Group();
    const disposeModels = () => model.traverse(object => {
        object.geometry?.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material?.dispose();
    });
    let renderer, controls, resize, envTexture;
    const dispose = () => {
        resize?.disconnect();
        controls?.dispose();
        disposeModels();
        envTexture?.dispose();
        renderer?.dispose();
        renderer?.forceContextLoss();
        renderer?.domElement.remove();
    };
    try {
        for (let i = 0; i < steps.length; i++) addStep(model, meshes[i], steps[i]);
        for (const asset of payload.models.filter(model => model.format === "obj")) {
            const object = parseEasyEdaObj(atob(asset.data));
            object.rotation.x = Math.PI / 2;
            model.add(object);
        }
        const bounds = new Box3().setFromObject(model);
        const size = bounds.getSize(new Vector3()).length();
        if (!Number.isFinite(size) || size <= 0) throw new Error("The 3D model contains no visible geometry.");
        model.position.sub(bounds.getCenter(new Vector3()));
        scene.add(model, new AmbientLight(0xffffff, 0.35), new HemisphereLight(0xffffff, 0x38424d, 0.55));
        const keyLight = new DirectionalLight(0xffffff, 1.45);
        keyLight.position.set(1.6, -1.3, 2.4);
        const fillLight = new DirectionalLight(0xdbe8ff, 0.55);
        fillLight.position.set(-1.6, 1.4, -0.8);
        scene.add(keyLight, fillLight);

        const camera = new PerspectiveCamera(38, 1, size / 1000, size * 100);
        camera.up.set(0, 0, 1);
        camera.position.set(1, -1.3, 0.85).normalize().multiplyScalar(size * 1.8);
        renderer = new WebGLRenderer({ antialias: true });
        renderer.toneMapping = ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        const pmrem = new PMREMGenerator(renderer);
        const room = new RoomEnvironment();
        envTexture = pmrem.fromScene(room, 0.04).texture;
        scene.environment = envTexture;
        room.dispose();
        pmrem.dispose();
        renderer.domElement.setAttribute("aria-label", "Interactive 3D model. Drag to rotate and scroll to zoom.");
        container.append(renderer.domElement);
        controls = new OrbitControls(camera, renderer.domElement);
        controls.enablePan = false;
        controls.minDistance = size * 0.15;
        controls.maxDistance = size * 10;
        const render = () => renderer.render(scene, camera);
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
        fit();
        return dispose;
    } catch (error) {
        dispose();
        throw error;
    }
}
