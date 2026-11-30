importScripts("./occt-import-js.js");

let importerPromise = null;

self.onmessage = async ({ data }) => {
    const { id, buffers } = data;
    try {
        importerPromise ??= occtimportjs();
        const importer = await importerPromise;
        let vertices = 0, triangles = 0;
        const transfers = [];
        const meshes = buffers.map(bytes => {
            const result = importer.ReadStepFile(bytes, { linearDeflection: 0.002 });
            if (!result.success || !result.meshes.length) throw new Error("The STEP model could not be read.");
            return result.meshes.map(mesh => {
                vertices += mesh.attributes.position.array.length / 3;
                triangles += mesh.index.array.length / 3;
                if (vertices > 750000 || triangles > 1000000) throw new Error("The STEP model is too complex to preview.");
                const position = Float32Array.from(mesh.attributes.position.array);
                const normal = mesh.attributes.normal ? Float32Array.from(mesh.attributes.normal.array) : null;
                const index = Uint32Array.from(mesh.index.array);
                transfers.push(position.buffer, index.buffer);
                if (normal) transfers.push(normal.buffer);
                return { position, normal, index, color: mesh.color };
            });
        });
        self.postMessage({ id, meshes }, transfers);
    } catch (error) {
        self.postMessage({ id, error: error.message || "The STEP model could not be read." });
    }
};
