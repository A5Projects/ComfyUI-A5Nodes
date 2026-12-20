import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Exercise the real event/upload handlers without a running ComfyUI server.
class Element {
    constructor(tag) {
        this.tagName = tag; this.children = []; this.listeners = new Map();
        this.attributes = {}; this.dataset = {}; this.style = {}; this.className = "";
        this.offsetWidth = 172; this.offsetHeight = 120;
        this.value = ""; this.naturalWidth = 0; this.hidden = false;
        this.classList = {
            contains: name => this.className.split(" ").includes(name),
            toggle: (name, enabled) => {
                const names = new Set(this.className.split(" ").filter(Boolean));
                if (enabled ?? !names.has(name)) names.add(name); else names.delete(name);
                this.className = [...names].join(" ");
            },
            add: name => this.classList.toggle(name, true),
            remove: name => this.classList.toggle(name, false),
        };
    }
    append(...children) { children.forEach(c => { c.parent = this; this.children.push(c); }); }
    replaceChildren(...children) { this.children.forEach(c => { c.parent = null; }); this.children = []; this.append(...children); }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(name, callback, options = {}) {
        const callbacks = this.listeners.get(name) ?? [];
        callbacks.push(callback); this.listeners.set(name, callbacks);
        options.signal?.addEventListener("abort", () => this.listeners.set(name,
            (this.listeners.get(name) ?? []).filter(listener => listener !== callback)), { once: true });
    }
    dispatch(name, detail = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...detail };
        for (const callback of this.listeners.get(name) ?? []) callback(event);
        return event;
    }
    click() { if (!this.disabled) this.dispatch("click"); }
    focus() { document.activeElement = this; this.dispatch("focusin"); }
    closest(selector) { return this.classList.contains(selector.slice(1)) ? this : this.parent?.closest(selector); }
    querySelectorAll(selector) { return this.children.flatMap(c => [ ...((selector.startsWith(".") ? c.classList.contains(selector.slice(1)) : c.tagName === selector) ? [c] : []), ...c.querySelectorAll(selector)]); }
    contains(item) { return item === this || this.children.some(child => child.contains(item)); }
    getBoundingClientRect() { return { left: 20, top: 30 }; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
    get isConnected() { return !!this.parent; }
    showModal() {}
    close() { this.dispatch("close"); }
}
globalThis.Element = Element;
globalThis.document = Object.assign(new Element("document"), { head: new Element("head"), body: new Element("body"),
    createElement: tag => new Element(tag), createTextNode: text => Object.assign(new Element("text"), { textContent: text }),
    getElementById: id => document.head.children.find(c => c.id === id),
});
globalThis.window = Object.assign(new Element("window"), { innerWidth: 800, innerHeight: 600 });
globalThis.Image = class extends Element { constructor() { super("img"); } };
let clipboardItems = [], clipboardReadError, clipboardWriteError, clipboardReadGate;
const clipboardWrites = [], viewRequests = [];
Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: {
    async read() { if (clipboardReadGate) await clipboardReadGate; if (clipboardReadError) throw clipboardReadError; return clipboardItems; },
    async write(items) { if (clipboardWriteError) throw clipboardWriteError; clipboardWrites.push(await items[0].data["image/png"]); },
} });
globalThis.ClipboardItem = class { constructor(data) { this.data = data; } };
globalThis.__multiComfyApp = { copyToClipspace() {}, clipspace_invalidate_handler() {} };
globalThis.location = { origin: "http://localhost:8188", href: "http://localhost:8188/" };
let extension, failName, holdUpload;
let choices = ["A.png", "Z.png", "a.png"], failChoices = false, choiceRequests = 0;
const requests = [];
globalThis.__multiApp = { registerExtension: value => { extension = value; } };
globalThis.__multiApi = {
    apiURL: path => path,
    async fetchApi(path, options) {
        if (path.startsWith("/view?")) {
            viewRequests.push(path);
            return { ok: true, blob: async () => new Blob(["original PNG pixels"], { type: "image/png" }) };
        }
        if (path === "/object_info/LoadImage") {
            choiceRequests++;
            return { ok: !failChoices, status: 503,
                json: async () => ({ LoadImage: { input: { required: { image: [choices] } } } }) };
        }
        assert.equal(path, "/upload/image");
        const file = options.body.get("image");
        requests.push(file.name);
        if (holdUpload) await holdUpload;
        return { ok: file.name !== failName, status: 500,
            json: async () => ({ name: file.name, type: "input", subfolder: "uploads" }) };
    },
};
const stateSource = await readFile(new URL("../web/multi_image_state.js", import.meta.url), "utf8");
const dataURL = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const stateURL = dataURL(stateSource);
const { defaultState } = await import(stateURL);
const sourceURL = new URL("../web/a5_multi_image_load.js", import.meta.url);
let source = await readFile(sourceURL, "utf8");
source = source.replace('import { app, ComfyApp } from "../../scripts/app.js";', 'const app = globalThis.__multiApp; const ComfyApp = globalThis.__multiComfyApp;')
    .replace('import { api } from "../../scripts/api.js";', 'const api = globalThis.__multiApi;')
    .replace('"./multi_image_state.js"', JSON.stringify(stateURL))
    .replaceAll("import.meta.url", JSON.stringify(sourceURL.href));
await import(dataURL(source));

function makeNode(state = defaultState()) {
    const node = { comfyClass: "A5MultiImageLoad", inputs: [],
        outputs: Array.from({ length: 7 }, () => ({ links: [42] })),
        addInput(name, type) { const input = { name, type, link: null }; this.inputs.push(input); return input; },
        onConnectionsChange() { return "previous connection callback"; },
        graph: { beforeChange() {}, afterChange() {} },
        addDOMWidget(name, type, root, options) {
            this.root = root;
            const widget = { name, type, options };
            Object.defineProperty(widget, "value", { get: options.getValue, set: options.setValue });
            return widget;
        },
    };
    const { widget } = extension.getCustomWidgets().A5_MULTI_IMAGE_STATE(node, "state", ["STRING", { default: JSON.stringify(state) }]);
    node.widget = widget;
    extension.nodeCreated(node);
    return node;
}
const read = node => JSON.parse(node.widget.value);
const tiles = node => node.root.querySelectorAll(".a5-multi-tile");
const extras = node => node.root.querySelectorAll(".a5-multi-extras")[0];
const file = name => new File(["image"], name, { type: "image/png" });
const dropEvent = (target, files) => ({ target, dataTransfer: { files, types: ["Files"], getData: () => "" } });
const settle = async node => {
    for (let i = 0; i < 100 && node.root.attributes["aria-busy"] === "true"; i++) await new Promise(setImmediate);
    assert.equal(node.root.attributes["aria-busy"], "false");
};

const unrelated = { name: "LoadImage", input: { required: { state: ["STRING"] } } };
extension.beforeRegisterNodeDef(null, unrelated);
assert.equal(unrelated.input.required.state[0], "STRING");

// Connections override only the reference UI; the saved file/state never changes.
const connectedState = defaultState();
connectedState.slots[0].file = "stored.png";
const connected = makeNode(connectedState);
const storedPreviewURL = tiles(connected)[0].querySelectorAll("img")[0].src;
const storedValue = connected.widget.value;
assert.deepEqual(connected.inputs.map(input => [input.name, input.type, input.label]),
    Array.from({ length: 6 }, (_, i) => [`image_${i + 1}`, "IMAGE", String(i + 1)]));
for (let index = 0; index < 6; index++) {
    connected.inputs[index].link = index;
    assert.equal(connected.onConnectionsChange(1, index, true), "previous connection callback");
    const tile = tiles(connected)[index];
    assert.ok(tile.classList.contains("is-overridden"));
    assert.equal(tile.querySelectorAll(".a5-multi-external")[0].hidden, false);
    assert.match(tile.querySelectorAll(".a5-multi-preview")[0].title, /external input/);
    assert.equal(connected.widget.value, storedValue, "connecting must not overwrite stored filenames or controls");
    connected.inputs[index].link = null;
    connected.onConnectionsChange(1, index, false);
    assert.equal(tile.classList.contains("is-overridden"), false);
    assert.equal(tile.querySelectorAll(".a5-multi-external")[0].hidden, true);
}
assert.equal(tiles(connected)[0].querySelectorAll("img")[0].src, storedPreviewURL);
connected.inputs[4].link = 22;
connected.onConnectionsChange(1, 4, true);
const connectedEnable = tiles(connected)[4].querySelectorAll("input")[0];
connectedEnable.checked = false; connectedEnable.dispatch("change");
assert.ok(tiles(connected)[4].classList.contains("is-bypassed"));
assert.ok(tiles(connected)[4].classList.contains("is-overridden"));
assert.equal(connected.outputs[4].label, "5 · bypass", "bypass labels also work when the stored slot is empty");
assert.deepEqual(connected.outputs[4].links, [42]);

class ConfiguredNode {
    onConfigure(saved) { this.inputs = structuredClone(saved.inputs); return "previous configure callback"; }
}
const ownDefinition = { name: "A5MultiImageLoad", input: { required: { state: ["STRING"] } } };
extension.beforeRegisterNodeDef(ConfiguredNode, ownDefinition);
assert.equal(ownDefinition.input.required.state[0], "A5_MULTI_IMAGE_STATE");
const savedState = connected.widget.value;
assert.equal(ConfiguredNode.prototype.onConfigure.call(connected, { inputs: [] }), "previous configure callback");
assert.equal(connected.inputs.length, 6, "old workflows with no inputs gain the six optional sockets");
assert.equal(connected.widget.value, savedState);
assert.equal(tiles(connected)[4].classList.contains("is-overridden"), false);
const savedInputs = structuredClone(connected.inputs);
savedInputs[0].link = 75;
ConfiguredNode.prototype.onConfigure.call(connected, { inputs: savedInputs });
assert.equal(connected.inputs.length, 6, "workflow loading must not duplicate existing sockets");
assert.equal(connected.inputs[0].link, 75);
assert.ok(tiles(connected)[0].classList.contains("is-overridden"));
assert.deepEqual(connected.outputs.map(output => output.links), Array.from({ length: 7 }, () => [42]));
connected.onRemoved();

// Navigation works directly from the filename row, without opening a dialog.
const navigationState = defaultState();
navigationState.slots[0] = { file: "A.png", enabled: false };
const navigation = makeNode(navigationState);
const arrows = tiles(navigation)[0].querySelectorAll(".a5-multi-step");
const nextImage = async () => { arrows[1].click(); await new Promise(setImmediate); };
const previousImage = async () => { arrows[0].click(); await new Promise(setImmediate); };
const dialogsBefore = document.body.children.length;
await nextImage();
assert.equal(read(navigation).slots[0].file, "Z.png", "retain normal loader order rather than locale sorting");
assert.equal(read(navigation).slots[0].enabled, false);
assert.deepEqual(navigation.outputs[0].links, [42]);
assert.deepEqual(read(navigation).slots.slice(1), navigationState.slots.slice(1));
await previousImage();
assert.equal(read(navigation).slots[0].file, "A.png");
await previousImage();
assert.equal(read(navigation).slots[0].file, "A.png", "stop at the beginning of the list");
const callsBefore = choiceRequests;
arrows[1].click(); arrows[1].click();
await new Promise(setImmediate);
assert.equal(choiceRequests, callsBefore + 1, "rapid clicks share the in-flight request");
assert.equal(read(navigation).slots[0].file, "a.png", "rapid clicks each advance the selection");
await nextImage();
assert.equal(read(navigation).slots[0].file, "a.png", "stop at the end without emptying the slot");
choices.push("new-upload.png");
await nextImage();
assert.equal(read(navigation).slots[0].file, "new-upload.png", "refresh choices to include new uploads");
assert.equal(document.body.children.length, dialogsBefore);
assert.match(tiles(navigation)[0].children[0].children[0].src, /new-upload.png/);
failChoices = true;
await previousImage();
assert.equal(read(navigation).slots[0].file, "new-upload.png");
assert.match(navigation.root.querySelectorAll(".a5-multi-status")[0].textContent, /503/);
failChoices = false;
choices = [];
const emptyNavigation = makeNode();
emptyNavigation.root.querySelectorAll(".a5-multi-step")[1].click();
await new Promise(setImmediate);
assert.deepEqual(read(emptyNavigation), defaultState(), "an empty server list is a safe no-op");

// Large folders open on the saved selection and search across every page.
choices = Array.from({ length: 61 }, (_, i) => `photo-${i}.png`);
const galleryState = defaultState();
galleryState.slots[2] = { file: "photo-60.png", enabled: false };
const galleryNode = makeNode(galleryState);
tiles(galleryNode)[2].querySelectorAll(".a5-multi-filename")[0].click();
await new Promise(setImmediate);
const picker = document.body.querySelectorAll("dialog")[0];
const cards = () => picker.querySelectorAll(".a5-multi-choice");
const pageButton = label => picker.querySelectorAll("button").find(b => b.attributes["aria-label"] === label);
assert.ok(cards().length < choices.length);
assert.equal(pageButton("photo-60.png").attributes["aria-pressed"], "true");
assert.ok(pageButton("Next page").disabled);
pageButton("Previous page").click();
assert.ok(!pageButton("Next page").disabled);
pageButton("Next page").click();
assert.ok(pageButton("photo-60.png"));
const filter = picker.querySelectorAll("input")[0];
filter.value = "PHOTO-1.PNG";
filter.dispatch("input");
assert.equal(cards().length, 1);
cards()[0].click();
assert.deepEqual(read(galleryNode).slots[2], { file: "photo-1.png", enabled: false });
choices = [];

// Empty and populated slots have their own menu, with no native menu/dialog.
const contextNode = makeNode();
const menu = () => document.body.querySelectorAll(".a5-multi-image-menu")[0];
const menuItem = label => menu().children.find(item => item.textContent === label);
let prevented = false, stopped = false;
tiles(contextNode)[3].dispatch("contextmenu", { clientX: 790, clientY: 590,
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
assert.ok(prevented && stopped);
assert.equal(menu().attributes["aria-label"], "Image 4 actions");
assert.equal(menu().style.left, "624px", "menu stays inside the viewport at any node zoom");
assert.equal(menuItem("Paste image").disabled, false);
assert.equal(menuItem("Copy image").disabled, true);
assert.equal(menuItem("Copy (Clipspace)").disabled, true);
assert.equal(menuItem("Paste (Clipspace)").disabled, true, "empty Clipspace cannot clear a slot");
assert.equal(document.body.querySelectorAll("dialog").length, 0);
clipboardItems = [{ types: ["text/html", "image/png"], getType: async () => file("clipboard.png") }];
let releaseRead;
clipboardReadGate = new Promise(resolve => { releaseRead = resolve; });
menuItem("Paste image").click();
assert.equal(menu(), undefined);
tiles(contextNode)[0].focus();
releaseRead(); await new Promise(setImmediate); await settle(contextNode); clipboardReadGate = null;
assert.equal(read(contextNode).slots[3].file, "uploads/pasted-image.png", "capture the clicked slot before clipboard permission/read awaits");
assert.equal(read(contextNode).slots[0].file, "");
assert.deepEqual(contextNode.outputs[3].links, [42]);

const beforeCopy = contextNode.widget.value;
tiles(contextNode)[3].dispatch("contextmenu");
menuItem("Copy image").click();
await new Promise(setImmediate);
assert.equal(await clipboardWrites.at(-1).text(), "original PNG pixels");
assert.match(viewRequests.at(-1), /filename=pasted-image.png.*subfolder=uploads/);
tiles(contextNode)[3].dispatch("contextmenu");
menuItem("Copy (Clipspace)").click();
assert.equal(__multiComfyApp.clipspace.imgs.length, 1);
assert.deepEqual(__multiComfyApp.clipspace.images, [{ filename: "pasted-image.png", subfolder: "uploads", type: "input" }]);
assert.equal(__multiComfyApp.clipspace.widgets[0].value, "uploads/pasted-image.png");
assert.equal(contextNode.widget.value, beforeCopy, "copy actions leave workflow state intact");

// Each slot pastes the selected Clipspace image without changing its neighbors or wiring.
const clipspaceState = defaultState();
clipspaceState.slots[3].enabled = false;
clipspaceState.extras = ["keep-extra.png"];
const clipspaceNode = makeNode(clipspaceState);
const uploadsBeforeClipspace = requests.length;
for (let index = 0; index < 6; index++) {
    const beforePaste = read(clipspaceNode);
    tiles(clipspaceNode)[index].dispatch("contextmenu");
    assert.equal(menuItem("Paste (Clipspace)").disabled, false, "paste works in empty slots");
    menuItem("Paste (Clipspace)").click();
    const expected = structuredClone(beforePaste);
    expected.slots[index].file = "uploads/pasted-image.png";
    assert.deepEqual(read(clipspaceNode), expected);
    assert.deepEqual(clipspaceNode.outputs[index].links, [42]);
}
__multiComfyApp.clipspace = { selectedIndex: 1, img_paste_mode: "all", images: [
    { filename: "first.png", type: "input" },
    { filename: "chosen.png", subfolder: "renders", type: "output" },
] };
tiles(clipspaceNode)[3].dispatch("contextmenu");
menuItem("Paste (Clipspace)").click();
assert.deepEqual(read(clipspaceNode).slots[3], { file: "renders/chosen.png [output]", enabled: false });
assert.equal(read(clipspaceNode).slots[4].file, "uploads/pasted-image.png", "per-slot paste uses one selected image even in Clipspace all mode");
assert.deepEqual(read(clipspaceNode).extras, ["keep-extra.png"]);
__multiComfyApp.clipspace = { selectedIndex: 1, imgs: [{ src: "/view?filename=first.png&type=input" },
    { src: "/view?filename=chosen%20preview.png&subfolder=previews&type=temp&preview=webp" }] };
tiles(clipspaceNode)[2].dispatch("contextmenu");
menuItem("Paste (Clipspace)").click();
assert.equal(read(clipspaceNode).slots[2].file, "previews/chosen preview.png [temp]");
__multiComfyApp.clipspace = { widgets: [{ name: "image", value: "pending-preview.png" }] };
tiles(clipspaceNode)[0].dispatch("contextmenu");
menuItem("Paste (Clipspace)").click();
assert.equal(read(clipspaceNode).slots[0].file, "pending-preview.png");
assert.equal(requests.length, uploadsBeforeClipspace, "Clipspace server references do not upload duplicate files");
const beforeEmptyClipspace = clipspaceNode.widget.value;
__multiComfyApp.clipspace = null;
tiles(clipspaceNode)[0].dispatch("contextmenu");
assert.equal(menuItem("Paste (Clipspace)").disabled, true);
menuItem("Paste (Clipspace)").click();
assert.equal(clipspaceNode.widget.value, beforeEmptyClipspace);
clipspaceNode.onRemoved();

// Escape restores slot focus for native Ctrl+V even when that slot is empty.
tiles(contextNode)[2].dispatch("contextmenu");
menu().dispatch("keydown", { key: "Escape" });
assert.equal(document.activeElement, tiles(contextNode)[2]);
contextNode.root.dispatch("paste", { clipboardData: { files: [file("empty-slot.png")] } });
await settle(contextNode);
assert.equal(read(contextNode).slots[2].file, "uploads/empty-slot.png");
clipboardReadError = new Error("Permission denied");
tiles(contextNode)[1].dispatch("contextmenu");
menuItem("Paste image").click(); await new Promise(setImmediate);
assert.equal(document.activeElement, tiles(contextNode)[1]);
assert.match(contextNode.root.querySelectorAll(".a5-multi-status")[0].textContent, /Permission denied.*Ctrl\+V/);
assert.equal(read(contextNode).slots[1].file, "");
clipboardReadError = null; clipboardItems = [];
tiles(contextNode)[1].dispatch("contextmenu");
menuItem("Paste image").click(); await new Promise(setImmediate);
assert.match(contextNode.root.querySelectorAll(".a5-multi-status")[0].textContent, /No image found/);

tiles(contextNode)[3].dispatch("contextmenu");
tiles(navigation)[0].dispatch("contextmenu");
assert.equal(document.body.querySelectorAll(".a5-multi-image-menu").length, 1);
document.dispatch("pointerdown", { target: document.body });
assert.equal(menu(), undefined);
const savedCopy = __multiComfyApp.copyToClipspace;
delete __multiComfyApp.copyToClipspace;
tiles(contextNode)[3].dispatch("contextmenu");
assert.equal(menuItem("Copy (Clipspace)"), undefined, "omit Clipspace on frontends without its API");
__multiComfyApp.copyToClipspace = savedCopy;
contextNode.onRemoved();
assert.equal(menu(), undefined, "node removal cleans up menu and global event listeners");
assert.equal(document.listeners.get("pointerdown").length, 0);

const node = makeNode();
await node.onDragDrop(dropEvent(tiles(node)[4], [file("a.png"), file("b.png"), file("c.png")]));
assert.deepEqual(read(node).slots.map(s => s.file), ["uploads/c.png", "", "", "", "uploads/a.png", "uploads/b.png"]);

// A partially failed multi-drop still replaces the targeted slot with the successful upload.
failName = "bad.png";
await node.onDragDrop(dropEvent(tiles(node)[4], [file("survives.png"), file("bad.png")]));
assert.equal(read(node).slots[4].file, "uploads/survives.png");
assert.equal(read(node).slots[5].file, "uploads/b.png", "failed uploads leave the remaining previews intact");
assert.equal(read(node).slots[1].file, "");
assert.match(node.root.querySelectorAll(".a5-multi-status")[0].textContent, /bad.png/);
failName = undefined;

// Fully occupied previews are replaced in drop order; only the seventh and later files overflow.
const filledState = defaultState();
filledState.slots.forEach((slot, index) => { slot.file = `old-${index}.png`; });
filledState.slots[4].enabled = false;
filledState.extras = ["existing-extra.png"];
const filled = makeNode(filledState);
const replacementFiles = Array.from({ length: 8 }, (_, index) => file(`new-${index}.png`));
await filled.onDragDrop(dropEvent(tiles(filled)[4], replacementFiles.slice(0, 3)));
assert.deepEqual(read(filled).slots.map(s => s.file), ["uploads/new-2.png", "old-1.png", "old-2.png", "old-3.png", "uploads/new-0.png", "uploads/new-1.png"]);
assert.deepEqual(read(filled).extras, ["existing-extra.png"]);
await filled.onDragDrop(dropEvent(tiles(filled)[4], replacementFiles));
assert.deepEqual(read(filled).slots.map(s => s.file), ["uploads/new-2.png", "uploads/new-3.png", "uploads/new-4.png", "uploads/new-5.png", "uploads/new-0.png", "uploads/new-1.png"]);
assert.deepEqual(read(filled).extras, ["existing-extra.png", "uploads/new-6.png", "uploads/new-7.png"]);
assert.equal(read(filled).slots[4].enabled, false);
assert.ok(filled.outputs.every(output => output.links[0] === 42), "all cables stay connected");
const beforeExtrasDrop = read(filled).slots;
await filled.onDragDrop(dropEvent(extras(filled), replacementFiles.slice(0, 2)));
assert.deepEqual(read(filled).slots, beforeExtrasDrop);
assert.deepEqual(read(filled).extras.slice(-2), ["uploads/new-0.png", "uploads/new-1.png"]);
filled.onRemoved();

// Clipboard dispatch captures the selected destination before async upload.
tiles(node)[2].dispatch("focusin");
assert.equal(node.pasteFiles([file("pasted.png")]), true);
extras(node).dispatch("focusin");
await settle(node);
assert.equal(read(node).slots[2].file, "uploads/pasted.png");
node.root.dispatch("paste", { clipboardData: { files: [file("duplicate.png"), file("duplicate.png")] } });
await settle(node);
assert.deepEqual(read(node).extras, ["uploads/duplicate.png", "uploads/duplicate.png"]);
assert.equal(node.pasteFiles([new File(["text"], "note.txt", { type: "text/plain" })]), false);

// Enqueue is blocked while uploads are in flight, then serialization resumes.
let release;
holdUpload = new Promise(resolve => { release = resolve; });
node.pasteFiles([file("pending.png")]);
assert.throws(() => node.widget.serializeValue(), /uploads to finish/);
release(); await settle(node); holdUpload = undefined;
assert.equal(read(node).extras.at(-1), "uploads/pending.png");
assert.equal(node.widget.serializeValue(), node.widget.value);

const duplicate = makeNode(read(node));
extras(duplicate).children.at(-1).click();
assert.equal(read(duplicate).extras.length, 0);
assert.equal(read(node).extras.length, 3);
const checkbox = tiles(duplicate)[0].children[1].children[0];
checkbox.checked = false; checkbox.dispatch("change");
assert.equal(read(duplicate).slots[0].enabled, false);
assert.equal(read(node).slots[0].enabled, true);
assert.deepEqual(duplicate.outputs[0].links, [42]);

const before = requests.length;
await node.onDragDrop({ target: extras(node), dataTransfer: { files: [], getData: () =>
    "http://localhost:8188/view?filename=existing.png&type=output&subfolder=test" } });
assert.equal(read(node).extras.at(-1), "test/existing.png [output]");
assert.equal(requests.length, before, "server-side preview drops reuse the existing file");
assert.equal(await node.onDragDrop({ target: extras(node), dataTransfer: { files: [], getData: () =>
    "https://unrelated.example/image.png" } }), false);

const snapshot = node.widget.value;
node.widget.value = "invalid state";
assert.equal(node.widget.value, "invalid state", "malformed workflow data is retained for recovery");
node.widget.value = snapshot;
assert.equal(node.widget.value, snapshot);
node.onRemoved();
console.log("Multi-image frontend: targeted drops, partial failures, paste routing, upload gating, duplicate isolation, clearing, wiring and saved state passed.");
