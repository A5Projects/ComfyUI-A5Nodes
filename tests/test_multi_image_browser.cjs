// Set COMFY_TEST_URL to an isolated CPU ComfyUI server running this pack.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

async function checkThumbnailControls(page) {
    const scale = () => page.evaluate(() => testApp.canvas.ds.scale);
    const initialPose = await page.evaluate(() => ({
        scale: testApp.canvas.ds.scale, offset: Array.from(testApp.canvas.ds.offset),
    }));
    const resetPose = () => page.evaluate(pose => {
        testApp.canvas.ds.scale = pose.scale;
        testApp.canvas.ds.offset = pose.offset.slice();
        testApp.graph.setDirtyCanvas(true, true);
    }, initialPose);
    const wheel = async delta => {
        const before = await scale();
        await page.mouse.wheel(0, delta);
        await page.waitForFunction(before => testApp.canvas.ds.scale !== before, before, { timeout: 5000 });
        return scale();
    };
    // Compare with a real wheel event on the exposed canvas to catch double zoom.
    await page.mouse.move(1100, 750);
    const canvasZoom = await wheel(-120);
    await resetPose();
    for (const index of [0, 1]) {
        const preview = page.locator(`.a5-multi-tile[data-slot="${index}"]:visible .a5-multi-preview`);
        await preview.hover();
        assert.equal(await wheel(-120), canvasZoom, 'Filled and empty previews follow native canvas zoom');
        await preview.hover();
        assert.ok(await wheel(120) < canvasZoom, 'Zoom out works over a preview');
        await resetPose();
    }

    const filenames = await page.evaluate(() => multiFixtures);
    const saved = await page.evaluate(() => JSON.parse(testWidget.value));
    const selector = page.getByRole('button', { name: 'Choose existing image 2', exact: true });
    await selector.click();
    const dialog = page.locator('dialog:visible');
    const search = dialog.getByRole('searchbox');
    await search.fill(filenames[1].toUpperCase());
    const result = dialog.getByRole('button', { name: filenames[1], exact: true });
    await result.waitFor();
    await result.locator('img').evaluate(image => image.decode());
    assert.equal(await dialog.locator('.a5-multi-choice').count(), 1);
    const before = await scale();
    await search.hover();
    await page.mouse.wheel(0, -120);
    await result.click();
    assert.equal(await scale(), before, 'Wheel over the picker leaves the canvas in place');
    const expected = structuredClone(saved);
    expected.slots[1].file = filenames[1];
    assert.deepEqual(await page.evaluate(() => JSON.parse(testWidget.value)), expected);
    await selector.click();
    await dialog.getByRole('button', { name: 'Empty slot', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(testWidget.value)), saved);
}

async function checkExternalInputs(page, vue) {
    const setup = await page.evaluate(() => {
        const node = testNode;
        node.pos = [520, 100];
        const source = LiteGraph.createNode('LoadImage');
        source.pos = [100, 100];
        testApp.graph.add(source);
        source.widgets.find(widget => widget.name === 'image').value = multiFixtures[0];
        const saved = testWidget.value;
        for (let index = 0; index < 6; index++) source.connect(0, node, node.inputs.findIndex(input => input.name === `image_${index + 1}`));
        const sink = LiteGraph.createNode('SaveImage');
        sink.pos = [950, 100];
        testApp.graph.add(sink);
        node.connect(0, sink, 0);
        window.overrideSource = source;
        window.overrideSink = sink;
        return { saved, labels: node.inputs.filter(input => input.type === 'IMAGE').map(input => input.label), outputLink: node.outputs[0].links[0] };
    });
    const overridden = page.locator('.a5-multi-tile.is-overridden:visible');
    await page.waitForFunction(() => document.querySelectorAll('.a5-multi-tile.is-overridden').length === 6);
    assert.equal(await overridden.count(), 6);
    assert.deepEqual(setup.labels, ['1', '2', '3', '4', '5', '6']);
    assert.equal(await page.evaluate(() => testWidget.value), setup.saved, 'connecting inputs leaves stored filenames intact');
    const appearance = await page.locator('.a5-multi-tile[data-slot="0"] img').evaluate(image => ({
        opacity: Number(getComputedStyle(image).opacity), filter: getComputedStyle(image).filter,
        src: image.src, tooltip: image.parentElement.title,
    }));
    assert.ok(appearance.opacity <= 0.35);
    assert.ok(appearance.filter.includes('grayscale'));
    assert.match(appearance.src, /a5-context-menu/);
    assert.match(appearance.tooltip, /bypassed/, 'existing bypass still applies to a connected input');
    await page.getByRole('checkbox', { name: 'Enable image 6', exact: true }).uncheck();
    assert.equal(await page.locator('.a5-multi-tile[data-slot="5"].is-overridden.is-bypassed').count(), 1);
    assert.equal(await page.evaluate(() => testNode.outputs[5].label), '6 · bypass');

    // A duplicate keeps independent internal selections; original connections stay attached.
    const cloned = await page.evaluate(() => {
        const clone = testNode.clone();
        testApp.graph.add(clone);
        const result = { inputs: clone.inputs.filter(input => input.type === 'IMAGE').length, value: clone.widgets.find(widget => widget.name === 'state').value };
        testApp.graph.remove(clone);
        return result;
    });
    assert.equal(cloned.inputs, 6);
    assert.equal(cloned.value, await page.evaluate(() => testWidget.value));

    // Save/reload includes input wires, stored images, checkboxes, and output wires.
    const savedWorkflow = await page.evaluate(() => ({ graph: testApp.graph.serialize(),
        nodeId: testNode.id, sourceId: overrideSource.id, value: testWidget.value }));
    await page.evaluate(async saved => {
        await testApp.loadGraphData(saved.graph);
        window.testNode = testApp.graph.getNodeById(saved.nodeId);
        window.testWidget = testNode.widgets.find(widget => widget.name === 'state');
        window.overrideSource = testApp.graph.getNodeById(saved.sourceId);
    }, savedWorkflow);
    await page.waitForFunction(() => document.querySelectorAll('.a5-multi-tile.is-overridden').length === 6);
    assert.equal(await page.evaluate(() => testWidget.value), savedWorkflow.value);
    assert.equal(await page.evaluate(() => testNode.outputs[0].links[0]), setup.outputLink);

    // Switching node renderers restores the same connection markers and checkboxes.
    await page.evaluate(async vue => { await testApp.ui.settings.setSettingValue('Comfy.VueNodes.Enabled', !vue); }, vue);
    await page.waitForFunction(() => document.querySelectorAll('.a5-multi-tile.is-overridden').length === 6);
    await page.evaluate(async vue => { await testApp.ui.settings.setSettingValue('Comfy.VueNodes.Enabled', vue); }, vue);
    await page.waitForFunction(() => document.querySelectorAll('.a5-multi-tile.is-overridden').length === 6);
    if (process.env.MULTI_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.MULTI_SCREENSHOT_DIR}/external-inputs-${vue ? 'nodes2' : 'classic'}.png` });
    }
    await page.evaluate(() => {
        for (let index = 0; index < 6; index++) testNode.disconnectInput(testNode.inputs.findIndex(input => input.name === `image_${index + 1}`));
    });
    await page.waitForFunction(() => !document.querySelector('.a5-multi-tile.is-overridden'));
    assert.equal(await page.evaluate(() => testWidget.value), savedWorkflow.value, 'disconnect restores stored images without rewriting them');
    assert.equal(await page.evaluate(() => testNode.outputs[0].links[0]), setup.outputLink);

    // Simulate an older saved workflow that explicitly serialized no image inputs.
    const legacy = await page.evaluate(() => {
        const graph = testApp.graph.serialize();
        const savedNode = graph.nodes.find(node => String(node.id) === String(testNode.id));
        savedNode.inputs = [];
        return { graph, nodeId: testNode.id };
    });
    await page.evaluate(async legacy => {
        await testApp.loadGraphData(legacy.graph);
        window.testNode = testApp.graph.getNodeById(legacy.nodeId);
        window.testWidget = testNode.widgets.find(widget => widget.name === 'state');
    }, legacy);
    assert.equal(await page.evaluate(() => testNode.inputs.filter(input => input.type === 'IMAGE').length), 6);
    assert.equal(await page.evaluate(() => testWidget.value), savedWorkflow.value);
    assert.equal(await page.evaluate(() => testNode.outputs[0].links[0]), setup.outputLink);
    console.log(`${vue ? 'Nodes 2.0' : 'Classic'}: six override sockets, dimmed stored previews, bypass, disconnect, duplication, reload, renderer switching and old workflow migration passed.`);
}

(async () => {
    assert.ok(process.env.COMFY_TEST_URL, 'An isolated ComfyUI test URL is required.');
    const browser = await chromium.launch({ headless: true,
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
            ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
    try {
        const context = await browser.newContext({ viewport: { width: 1400, height: 1050 },
            permissions: ['clipboard-read', 'clipboard-write'] });
        const page = await context.newPage();
        const errors = [];
        let filePickers = 0;
        page.on('pageerror', error => errors.push(error.message));
        page.on('filechooser', () => filePickers++);
        await page.goto(process.env.COMFY_TEST_URL);
        await page.waitForFunction(() => window.comfyAPI?.app?.app?.graph
            && window.LiteGraph?.registered_node_types.A5MultiImageLoad);
        await page.waitForLoadState('networkidle');
        // Upload deterministic fixtures, without depending on the user's images.
        await page.evaluate(async () => {
            const canvas = document.createElement('canvas');
            canvas.width = 71; canvas.height = 43;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#8d32cf'; ctx.fillRect(0, 0, 71, 43);
            ctx.fillStyle = '#e4a015'; ctx.fillRect(10, 8, 30, 20);
            window.multiFixtures = [];
            for (const [type, extension] of [['image/png', 'png'], ['image/jpeg', 'jpg']]) {
                const blob = await new Promise(resolve => canvas.toBlob(resolve, type));
                const body = new FormData();
                body.append('image', blob, `a5-context-menu.${extension}`);
                body.append('type', 'input');
                const result = await (await fetch('/upload/image', { method: 'POST', body })).json();
                multiFixtures.push(result.name);
            }
        });
        for (const vue of [false, true]) {
            await page.evaluate(async vue => {
                const { app, ComfyApp } = await import('/scripts/app.js');
                window.testApp = app; window.testComfyApp = ComfyApp;
                await app.ui.settings.setSettingValue('Comfy.VueNodes.Enabled', vue);
                app.graph.clear();
                app.canvas.ds.scale = 0.85; app.canvas.ds.offset = [0, 0];
                const node = LiteGraph.createNode('A5MultiImageLoad');
                node.pos = [200, 100]; app.graph.add(node); node.setSize([300, 620]);
                const widget = node.widgets.find(w => w.name === 'state');
                const state = JSON.parse(widget.value);
                state.slots[0].file = multiFixtures[vue ? 1 : 0];
                state.slots[0].enabled = false;
                state.resize = true;
                widget.value = JSON.stringify(state);
                window.testNode = node; window.testWidget = widget;
                app.graph.setDirtyCanvas(true, true);
            }, vue);
            const slot = index => page.locator(`.a5-multi-tile[data-slot="${index}"]:visible`);
            await slot(0).waitFor();
            await page.waitForFunction(() => document.querySelector('.a5-multi-tile img')?.naturalWidth === 71);
            await checkThumbnailControls(page);
            await slot(0).click({ button: 'right' });
            const menu = page.getByRole('menu', { name: 'Image 1 actions', exact: true });
            await menu.waitFor();
            await page.getByRole('menuitem', { name: 'Copy image', exact: true }).click();
            await page.waitForFunction(() => document.querySelector('.a5-multi-status').textContent.includes('copied to clipboard'));
            const copiedSize = await page.evaluate(async () => {
                const item = (await navigator.clipboard.read())[0];
                const blob = await item.getType('image/png');
                const bitmap = await createImageBitmap(blob);
                const result = [bitmap.width, bitmap.height]; bitmap.close(); return result;
            });
            assert.deepEqual(copiedSize, [71, 43], 'Copy preserves original size with reference resize enabled');

            await slot(1).click({ button: 'right' });
            assert.ok(await page.getByRole('menuitem', { name: 'Copy image', exact: true }).isDisabled());
            await page.getByRole('menuitem', { name: 'Paste image', exact: true }).click();
            await page.waitForFunction(() => JSON.parse(testWidget.value).slots[1].file !== ''
                && document.querySelector('.a5-multi').getAttribute('aria-busy') === 'false');
            assert.equal(filePickers, 0, 'Right-click paste into empty slot must not open the file picker');
            assert.equal(await page.locator('dialog:visible').count(), 0);
            assert.equal(await page.evaluate(() => JSON.parse(testWidget.value).slots[0].enabled), false);

            await slot(2).click({ button: 'right' });
            await page.keyboard.press('Escape');
            await page.keyboard.press('Control+v');
            await page.waitForFunction(() => JSON.parse(testWidget.value).slots[2].file !== '');
            assert.equal(filePickers, 0, 'Right-click/Escape allows native Ctrl+V into an empty slot');

            await slot(0).click({ button: 'right' });
            await page.getByRole('menuitem', { name: 'Copy (Clipspace)', exact: true }).click();
            const clip = await page.evaluate(() => {
                const loader = LiteGraph.createNode('LoadImage');
                testApp.graph.add(loader);
                testComfyApp.pasteFromClipspace(loader);
                const result = { file: loader.widgets.find(w => w.name === 'image').value,
                    images: testComfyApp.clipspace.images, count: testComfyApp.clipspace.imgs.length,
                    selectedIndex: testComfyApp.clipspace.selectedIndex };
                // Copy back through the real core loader for the reverse direction.
                testComfyApp.copyToClipspace(loader);
                testApp.graph.remove(loader);
                return result;
            });
            const sourceFile = await page.evaluate(() => JSON.parse(testWidget.value).slots[0].file);
            assert.equal(clip.file.replace(/ \[input\]$/, ''), sourceFile);
            assert.equal(clip.images[0].filename, sourceFile);
            assert.equal(clip.count, 1); assert.equal(clip.selectedIndex, 0);

            const beforeClipPaste = await page.evaluate(() => JSON.parse(testWidget.value));
            for (const target of [3, 2]) {
                await slot(target).click({ button: 'right' });
                await page.getByRole('menuitem', { name: 'Paste (Clipspace)', exact: true }).click();
                const pasted = await page.evaluate(() => JSON.parse(testWidget.value));
                const expected = structuredClone(beforeClipPaste);
                expected.slots[3].file = sourceFile;
                if (target === 2) expected.slots[2].file = sourceFile;
                assert.deepEqual(pasted, expected, 'Clipspace paste changes only the selected empty/populated slot');
            }
            assert.equal(filePickers, 0, 'Clipspace paste does not open a file picker');
            assert.equal(await page.locator('dialog:visible').count(), 0);
            await page.evaluate(() => { testComfyApp.clipspace = null; });
            await slot(4).click({ button: 'right' });
            assert.ok(await page.getByRole('menuitem', { name: 'Paste (Clipspace)', exact: true }).isDisabled());
            await page.keyboard.press('Escape');

            await slot(3).click({ button: 'right' });
            await page.mouse.click(1150, 800);
            assert.equal(await page.locator('.a5-multi-image-menu').count(), 0, 'Outside click dismisses');
            await slot(0).click({ button: 'right' });
            if (process.env.MULTI_SCREENSHOT_DIR) {
                await page.screenshot({ path: `${process.env.MULTI_SCREENSHOT_DIR}/context-menu-${vue ? 'nodes2' : 'classic'}.png` });
            }
            await page.keyboard.press('Escape');
            await checkExternalInputs(page, vue);
            await page.evaluate(() => testApp.graph.remove(testNode));
            assert.equal(await page.locator('.a5-multi-image-menu').count(), 0, 'Removing node cleans up menu');
            console.log(`${vue ? 'Nodes 2.0' : 'Classic'}: PNG/JPEG copy, empty-slot paste, Ctrl+V, Clipspace copy/paste interoperability and menu lifecycle passed.`);
        }
        assert.deepEqual(errors, [], 'No browser errors');
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
