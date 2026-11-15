import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const source = readFileSync(new URL("../web/a5_universal_latent_presets.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?$/gm, "");
const defaults = { latent_type: "Flux 2", width: 0, height: 0, invert: false, batch_size: 1,
    megapixels: 1, aspect_ratio: "1:1 (Square)" };
const oldLabel = "2MP | 16:9 | 1792 x 1024";

function harness() {
    let extension;
    vm.runInNewContext(source, { app: { registerExtension(value) { extension = value; } } });
    class Node {
        constructor() {
            this.properties = {};
            this.inputs = [{ name: "preset", type: "COMBO", link: null }];
            this.outputs = [{ name: "latent", type: "LATENT", links: [17] }];
            this.widgets = Object.entries(defaults).map(([name, value]) => ({ name, value, options: {} }));
            this.onNodeCreated();
        }
        removeInput(i) { this.inputs.splice(i, 1); }
        addInput(name, type, options = {}) { this.inputs.push({ name, type, link: null, ...options }); }
        addWidget(type, name, value, callback, options) {
            const widget = { type, name, value, callback, options };
            this.widgets.push(widget);
            return widget;
        }
        setDirtyCanvas() {}
        configure(config) {
            this.beforeConfigureInputs = Array.from(this.inputs, input => input.name);
            this.properties = structuredClone(config.properties ?? {});
            if (config.inputs) this.inputs = structuredClone(config.inputs);
            if (config.outputs) this.outputs = structuredClone(config.outputs);
            config.widgets_values?.forEach((value, index) => { if (this.widgets[index]) this.widgets[index].value = value; });
            Object.entries(config.widgets_values_named ?? {}).forEach(([name, value]) => {
                const w = this.widgets.find(w => w.name === name);
                if (w) w.value = value;
            });
        }
        serialize() {
            return structuredClone({ properties: this.properties, inputs: this.inputs,
                outputs: this.outputs, widgets_values: Array.from(this.widgets, w => w.value) });
        }
    }
    extension.beforeRegisterNodeDef(Node, { name: "A5Universal_latent_presets",
        input: { optional: { preset: [[oldLabel]] } } });
    const node = new Node();
    const widget = name => node.widgets.find(w => w.name === name);
    const set = (name, value) => { widget(name).value = value; widget(name).callback?.(value); };
    return { node, widget, set };
}

test("new controls are compact and have no legacy preset socket", () => {
    const { node, widget } = harness();
    assert.deepEqual(Array.from(node.widgets, w => w.name),
        ["megapixels", "aspect_ratio", "latent_type", "width", "height", "invert", "batch_size"]);
    assert.equal(node.inputs.length, 0);
    assert.equal(widget("megapixels").options.round, false);
    assert.equal(widget("megapixels").options.precision, 3);
});

test("old positional workflow keeps exact size, type, invert, batch, links and input object", () => {
    const { node, widget } = harness();
    const config = { properties: { unrelated: 42 }, widgets_values: ["Flux 2", oldLabel, 0, 0, true, 3],
        outputs: [{ name: "latent", type: "LATENT", links: [33] }] };
    const untouched = structuredClone(config);
    node.configure(config);
    assert.deepEqual(config, untouched);
    assert.equal(widget("megapixels").value, 2);
    assert.equal(widget("aspect_ratio").value, "16:9 (Widescreen)");
    assert.equal(widget("width").value, 1792);
    assert.equal(widget("height").value, 1024);
    assert.equal(widget("invert").value, true);
    assert.equal(widget("batch_size").value, 3);
    assert.equal(node.properties.unrelated, 42);
    assert.deepEqual(node.outputs[0].links, [33]);
});

test("migration roundtrip is idempotent and MP edits release automatic overrides", () => {
    const { node, widget, set } = harness();
    node.configure({ widgets_values: ["Flux 2", oldLabel, 0, 0, false, 1] });
    const saved = node.serialize();
    node.configure(saved);
    node.configure(node.serialize());
    assert.equal(widget("width").value, 1792);
    set("megapixels", 16);
    assert.equal(widget("width").value, 0);
    assert.equal(widget("height").value, 0);
    assert.equal(widget("megapixels").value, 16);
    assert.equal(node.properties.a5_latent_migrated_dimensions, undefined);
});

test("aspect edit preserves original and subsequently edited manual overrides", () => {
    const { node, widget, set } = harness();
    node.configure({ widgets_values: ["Flux 2", oldLabel, 640, 0, false, 1] });
    set("aspect_ratio", "1:1 (Square)");
    assert.equal(widget("width").value, 640);
    assert.equal(widget("height").value, 0);
    node.configure({ widgets_values: ["Flux 2", oldLabel, 0, 0, false, 1] });
    set("width", 512);
    set("megapixels", 8);
    assert.equal(widget("width").value, 512);
    assert.equal(widget("height").value, 0);
});

test("named legacy workflow migrates too", () => {
    const { node, widget } = harness();
    node.configure({ widgets_values_named: { latent_type: "HiDream-O1", preset: "4MP | 5:4 | 2240 x 1792",
        width: 0, height: 0, invert: true, batch_size: 2 } });
    assert.equal(widget("latent_type").value, "HiDream-O1");
    assert.equal(widget("aspect_ratio").value, "5:4");
    assert.equal(widget("width").value, 2240);
    assert.equal(widget("height").value, 1792);
    assert.equal(widget("batch_size").value, 2);
});

test("new workflow survives save and reload without migration", () => {
    const { node, widget, set } = harness();
    set("megapixels", 8.25);
    set("aspect_ratio", "3:2 (Photo)");
    node.configure(node.serialize());
    assert.equal(widget("megapixels").value, 8.25);
    assert.equal(widget("aspect_ratio").value, "3:2 (Photo)");
    assert.equal(widget("width").value, 0);
    assert.equal(node.widgets.length, 7);
});

test("wired legacy preset remains connected and is not pinned to one old size", () => {
    const { node, widget } = harness();
    node.configure({ inputs: [{ name: "preset", link: 9, widget: { name: "preset" } }],
        widgets_values: ["Flux 2", oldLabel, 0, 0, false, 1] });
    assert.equal(node.inputs[0].link, 9);
    assert.equal(widget("width").value, 0);
    assert.equal(widget("height").value, 0);
    assert.equal(widget("preset").hidden, true);
    assert.equal(widget("preset").serializeValue(), oldLabel);
    node.configure(node.serialize());
    assert.equal(widget("preset").serializeValue(), oldLabel);
    assert.equal(node.widgets.length, 8);
});

test("saved input slots are restored before core configures indexed links", () => {
    const { node } = harness();
    node.inputs = ["latent_type", "width", "height", "invert", "batch_size", "megapixels", "aspect_ratio"]
        .map(name => ({name, link: null}));
    const oldOrder = ["latent_type", "preset", "width", "height", "invert", "batch_size"];
    node.configure({ inputs: oldOrder.map((name, index) => ({name, link: index + 1})),
        widgets_values: ["Flux 2", oldLabel, 0, 0, false, 1] });
    assert.deepEqual(node.beforeConfigureInputs.slice(0, 6), oldOrder);
    assert.deepEqual(Array.from(node.inputs, input => [input.name, input.link]),
        oldOrder.map((name, index) => [name, index + 1]));
});

test("connecting a new size input also releases migrated automatic overrides", () => {
    const { node, widget } = harness();
    node.configure({ widgets_values: ["Flux 2", oldLabel, 640, 0, false, 1] });
    node.inputs.push({name: "megapixels", link: 15});
    node.onConnectionsChange();
    assert.equal(widget("width").value, 640);
    assert.equal(widget("height").value, 0);
});
