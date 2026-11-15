import { app } from "../../scripts/app.js";

const NODE_ID = "A5Universal_latent_presets";
const WIDGET_ORDER = ["megapixels", "aspect_ratio", "latent_type", "width", "height", "invert", "batch_size"];
const ASPECT_LABELS = {
    "1:1": "1:1 (Square)", "16:9": "16:9 (Widescreen)",
    "21:9": "21:9 (Ultrawide)", "3:2": "3:2 (Photo)",
    "4:3": "4:3 (Standard)", "5:4": "5:4",
};
const PIN_KEY = "a5_latent_migrated_dimensions";

function hasPresetLink(inputs) {
    return inputs?.some((input) => input.name === "preset" && input.link != null);
}

function migrateConfig(config) {
    const named = config.widgets_values_named;
    const values = config.widgets_values;
    const preset = named?.preset ?? (Array.isArray(values) ? values[1] : undefined);
    const match = typeof preset === "string"
        ? /^(1|2|4)MP \| (1:1|16:9|21:9|3:2|4:3|5:4) \| (\d+) x (\d+)$/.exec(preset)
        : null;
    if (!match) return config;

    const oldNames = ["latent_type", "preset", "width", "height", "invert", "batch_size"];
    const old = { latent_type: "Flux 2", width: 0, height: 0, invert: false, batch_size: 1 };
    oldNames.forEach((name, index) => {
        if (values?.[index] !== undefined) old[name] = values[index];
    });
    Object.assign(old, named);
    const pins = {};
    if (!hasPresetLink(config.inputs)) {
        // Nominal MP presets did not always use today's area/ratio calculation.
        // Keep exact old dimensions until the user edits MPx or aspect ratio.
        for (const [name, size] of [["width", Number(match[3])], ["height", Number(match[4])]]) {
            if (!(Number(old[name]) > 0)) old[name] = pins[name] = size;
        }
    }
    const current = { ...old, megapixels: Number(match[1]), aspect_ratio: ASPECT_LABELS[match[2]] };
    const migratedValues = WIDGET_ORDER.map((name) => current[name]);
    if (hasPresetLink(config.inputs)) migratedValues.push(preset);
    const migratedNamed = { ...named, ...current };
    if (!hasPresetLink(config.inputs)) delete migratedNamed.preset;
    return {
        ...config,
        properties: { ...config.properties, [PIN_KEY]: pins },
        widgets_values: migratedValues,
        ...(named ? { widgets_values_named: migratedNamed } : {}),
    };
}

function widget(node, name) {
    return node.widgets?.find((item) => item.name === name);
}

function releaseMigratedDimensions(node) {
    const pins = node.properties?.[PIN_KEY];
    if (!pins) return;
    for (const side of ["width", "height"]) {
        const dimension = widget(node, side);
        if (pins[side] !== undefined && dimension?.value === pins[side]) dimension.value = 0;
    }
    delete node.properties[PIN_KEY];
}

function releasePinsForSizeLinks(node) {
    if (!node.__a5LatentConfiguring && node.inputs?.some((input) =>
        ["megapixels", "aspect_ratio"].includes(input.name) && input.link != null)) {
        releaseMigratedDimensions(node);
    }
}

function initializeUi(node) {
    const widgets = node.widgets ?? [];
    // Reorder only our named controls; retain any other extension's widgets.
    node.widgets = [
        ...WIDGET_ORDER.map((name) => widget(node, name)).filter(Boolean),
        ...widgets.filter((item) => !WIDGET_ORDER.includes(item.name)),
    ];
    const mp = widget(node, "megapixels");
    if (mp) Object.assign(mp.options ??= {}, { round: false, precision: 3 });
    const legacyIndex = node.inputs?.findIndex((input) => input.name === "preset");
    if (legacyIndex >= 0 && node.inputs[legacyIndex].link == null) node.removeInput(legacyIndex);
    releasePinsForSizeLinks(node);

    for (const name of ["megapixels", "aspect_ratio", "width", "height"]) {
        const item = widget(node, name);
        if (!item || item.__a5LatentCallback) continue;
        const original = item.callback;
        item.callback = function (...args) {
            if (!node.__a5LatentConfiguring) {
                const pins = node.properties?.[PIN_KEY];
                if (pins && (name === "megapixels" || name === "aspect_ratio")) {
                    releaseMigratedDimensions(node);
                } else if (pins) {
                    delete pins[name]; // Explicitly edited overrides belong to the user.
                }
            }
            const result = original?.apply(this, args);
            node.setDirtyCanvas?.(true, true);
            return result;
        };
        item.__a5LatentCallback = true;
    }
}

function ensureLinkedPresetWidget(node, config, nodeData) {
    if (!hasPresetLink(config.inputs) || widget(node, "preset")) return;
    // Old workflows can have a Primitive connected to the converted preset
    // combo. Keep its hidden backing widget for core widgetInputs handling.
    const values = nodeData.input.optional.preset[0];
    const legacy = node.addWidget("combo", "preset", values[0], () => {}, { values });
    legacy.type = "converted-widget";
    legacy.hidden = true;
    legacy.serialize = false;
    legacy.computeSize = () => [0, -4];
    legacy.serializeValue = () => hasPresetLink(node.inputs) ? legacy.value : undefined;
}

function restoreInputOrder(node, config, nodeData) {
    if (!Array.isArray(config.inputs)) return;
    // Core restores link slots by index. Keep the saved input order before
    // configuring, otherwise the former preset socket can become 'width'.
    for (const input of config.inputs) {
        if (node.inputs?.some((item) => item.name === input.name)) continue;
        const spec = nodeData.input.required?.[input.name] ?? nodeData.input.optional?.[input.name];
        if (spec) node.addInput(input.name, Array.isArray(spec[0]) ? "COMBO" : spec[0],
            input.widget ? { widget: { ...input.widget } } : {});
    }
    const inputs = node.inputs ?? [];
    const names = new Set(config.inputs.map((input) => input.name));
    node.inputs = [
        ...config.inputs.map((input) => inputs.find((item) => item.name === input.name)).filter(Boolean),
        ...inputs.filter((input) => !names.has(input.name)),
    ];
}

app.registerExtension({
    name: "A5.UniversalLatentPresets",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_ID) return;
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function (...args) {
            const result = created?.apply(this, args);
            initializeUi(this);
            return result;
        };
        const connectionsChanged = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function (...args) {
            const result = connectionsChanged?.apply(this, args);
            releasePinsForSizeLinks(this);
            return result;
        };
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (config, ...args) {
            const migrated = migrateConfig(config);
            ensureLinkedPresetWidget(this, migrated, nodeData);
            restoreInputOrder(this, migrated, nodeData);
            this.__a5LatentConfiguring = true;
            try {
                return configure.call(this, migrated, ...args);
            } finally {
                this.__a5LatentConfiguring = false;
                initializeUi(this);
            }
        };
    },
});
