import {
    AmbientLight, Box3, BufferGeometry, BufferAttribute, Color, DirectionalLight, Euler,
    Group, MathUtils, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderer
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";

function readSteps(models, signal) {
    if (!models.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL("./step-worker.js", import.meta.url));
        const finish = (callback, value) => {
            signal.removeEventListener("abort", abort);
            worker.terminate();
            callback(value);
        };
        const abort = () => finish(reject, signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        worker.onmessage = ({ data }) => data.error
            ? finish(reject, new Error(data.error)) : finish(resolve, data.meshes);
        worker.onerror = () => finish(reject, new Error("Could not initialize the STEP viewer."));
        try {
            const bytes = models.map(model => Uint8Array.from(atob(model.data), char => char.charCodeAt(0)));
            worker.postMessage(bytes, bytes.map(buffer => buffer.buffer));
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
            color: color ? new Color(...color) : 0x8095ae, roughness: 0.62, metalness: 0.16
        });
        group.add(new Mesh(geometry, material));
    }
    group.rotation.copy(new Euler(...(descriptor.rotation || [0, 0, 0]).map(MathUtils.degToRad), "ZYX"));
    group.position.fromArray(descriptor.translation || [0, 0, 0]);
    parent.add(group);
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
    let renderer, controls, resize;
    const dispose = () => {
        resize?.disconnect();
        controls?.dispose();
        disposeModels();
        renderer?.dispose();
        renderer?.forceContextLoss();
        renderer?.domElement.remove();
    };
    try {
        for (let i = 0; i < steps.length; i++) addStep(model, meshes[i], steps[i]);
        for (const asset of payload.models.filter(model => model.format === "obj")) {
            const object = new OBJLoader().parse(atob(asset.data));
            object.rotation.x = Math.PI / 2;
            model.add(object);
        }
        const bounds = new Box3().setFromObject(model);
        const size = bounds.getSize(new Vector3()).length();
        if (!Number.isFinite(size) || size <= 0) throw new Error("The 3D model contains no visible geometry.");
        model.position.sub(bounds.getCenter(new Vector3()));
        scene.add(model, new AmbientLight(0xffffff, 1.7));
        const light = new DirectionalLight(0xffffff, 2.3);
        light.position.set(1, -1, 2);
        scene.add(light);

        const camera = new PerspectiveCamera(38, 1, size / 1000, size * 100);
        camera.up.set(0, 0, 1);
        camera.position.set(1, -1.3, 0.85).normalize().multiplyScalar(size * 1.8);
        renderer = new WebGLRenderer({ antialias: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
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
