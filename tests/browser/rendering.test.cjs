const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { mkdir } = require('node:fs/promises');
const { resolve } = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('vite');

let server, browser, origin;
before(async () => {
  server = await createServer({
    configFile: false, root: resolve(__dirname, '../..'), publicDir: 'public',
    logLevel: 'error', server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  await mkdir(resolve(__dirname, '../../test-results'), { recursive: true });
});
after(async () => { await browser?.close(); await server?.close(); });

for (const viewport of [{ width: 900, height: 600 }, { width: 390, height: 844 }]) {
  for (const material of ['none', 'plastic', 'metal', 'glass', 'wood']) {
    test(`${material} dice render and complete supplied rolls at ${viewport.width}px`, { timeout: 90_000 }, async () => {
      const page = await browser.newPage({ viewport, deviceScaleFactor: viewport.width < 500 ? 3 : 1 });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => {
        if (message.type() === 'error' || /THREE.*(?:deprecated|removed)|not a property of THREE/i.test(message.text())) {
          errors.push(message.text());
        }
      });
      page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
      try {
        await page.goto(`${origin}/tests/browser/index.html?material=${material}`);
        await page.evaluate(() => window.ready);
        const state = await page.evaluate(async () => {
          const result = await box.roll('4d20@1,7,13,20');
          const faces = box.diceList.map(die => die.getFaceValue().value);
          const gl = box.renderer.getContext();
          // Render immediately before reading: the default canvas does not
          // preserve its drawing buffer between animation frames.
          box.renderer.render(box.scene, box.camera);
          const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          let visible = 0, bright = 0, shadow = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 3] > 200) {
              visible++;
              if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 40) bright++;
            }
          }
          const comparison = new Uint8Array(pixels.length);
          box.desk.visible = false;
          box.renderer.render(box.scene, box.camera);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, comparison);
          for (let i = 3; i < pixels.length; i += 4) {
            if (pixels[i] > comparison[i] + 2 && comparison[i] < 200) shadow++;
          }
          box.desk.visible = true;

          // Isolate the environment: direct and hemisphere lights cannot mask
          // a missing reflection map in this check.
          const direct = box.lights.map(light => light.intensity), fill = box.light_amb.intensity;
          const environment = box.scene.environment;
          for (const light of box.lights) light.intensity = 0;
          box.light_amb.intensity = 0;
          box.renderer.render(box.scene, box.camera);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          box.scene.environment = null;
          // Dice materials hold their own reference to the environment.
          const materials = box.diceList.flatMap(die => die.material);
          const envMaps = materials.map(material => material.envMap);
          for (const material of materials) { material.envMap = null; material.needsUpdate = true; }
          box.renderer.render(box.scene, box.camera);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, comparison);
          let reflected = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            reflected += Math.max(0, pixels[i] + pixels[i + 1] + pixels[i + 2] - comparison[i] - comparison[i + 1] - comparison[i + 2]);
          }
          box.scene.environment = environment;
          materials.forEach((material, index) => { material.envMap = envMaps[index]; material.needsUpdate = true; });
          box.lights.forEach((light, index) => { light.intensity = direct[index]; });
          box.light_amb.intensity = fill;

          // Shadows must fall away from the light: measure how far the table
          // shadow sits from the dice that cast it, for two opposite lights.
          // Placed dice: thrown ones can land by an edge, where the canvas cuts
          // their shadow off and skews the measure.
          box.place([
            { type: 'd20', x: -0.35, y: 0.25, value: 1 }, { type: 'd20', x: 0.35, y: 0.25, value: 7 },
            { type: 'd20', x: -0.35, y: -0.25, value: 13 }, { type: 'd20', x: 0.35, y: -0.25, value: 20 },
          ]);
          const shadowOffset = azimuth => {
            box.setLightDirection({ azimuth, elevation: 35 });
            box.desk.visible = true;
            box.renderer.render(box.scene, box.camera);
            gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            box.desk.visible = false;
            box.renderer.render(box.scene, box.camera);
            gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, comparison);
            box.desk.visible = true;
            let weight = 0, shadowX = 0, dice = 0, diceX = 0;
            for (let i = 0; i < pixels.length; i += 4) {
              const x = (i / 4) % gl.drawingBufferWidth;
              const added = Math.max(0, pixels[i + 3] - comparison[i + 3]);
              weight += added; shadowX += added * x;
              if (comparison[i + 3] > 250) { dice++; diceX += x; }
            }
            return (shadowX / weight - diceX / dice) / gl.drawingBufferWidth;
          };
          const fromRight = shadowOffset(90), fromLeft = shadowOffset(270);

          // Hooks for apps: where a die is, which die is under a point, and its picture.
          const spot = box.getDieScreenPosition(0);
          const picked = box.pickDie(spot.x, spot.y);
          box.highlightDie(0, { glow: 2, color: '#ffd36b' });
          const picture = box.snapshotDie(0, { size: 64 });
          const drawn = picture.getContext('2d').getImageData(0, 0, 64, 64).data;
          let solid = 0, corners = 0;
          for (let i = 3; i < drawn.length; i += 4) if (drawn[i] > 200) solid++;
          for (const index of [0, 63, 64 * 63, 64 * 64 - 1]) corners += drawn[index * 4 + 3];
          box.highlightDie(0, null);
          const hooks = { picked, inside: spot.x > 0 && spot.y > 0 && spot.x < innerWidth && spot.y < innerHeight, solid, corners };

          // Every optional layer at once: each one compiles new shader code.
          const face = box.diceList[0].material[1];
          const relief = { normal: Boolean(face.normalMap), bump: Boolean(face.bumpMap), glowMask: Boolean(face.userData.glowMap) };
          const lit = () => {
            box.renderer.render(box.scene, box.camera);
            gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            let sum = 0;
            for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 3] > 250) sum += pixels[i] + pixels[i + 1] + pixels[i + 2];
            return sum;
          };
          const plain = lit();
          await box.updateConfig({ rim_intensity: 0.6, material_tuning: {
            glow: 2, clearcoat: 1, clearcoat_roughness: 0.2, iridescence: 1, anisotropy: 0.8, texture_depth: 2, sheen: 0.5,
          } });
          const layered = lit();
          const layerError = gl.getError();
          await box.updateConfig({ rim_intensity: 0, material_tuning: {} });
          const restored = lit();
          box.updateConfig({ light_direction: { azimuth: 315, elevation: 58 } });
          box.renderer.render(box.scene, box.camera);
          return {
            revision, values: result.sets[0].rolls.map(die => die.value),
            faces,
            visible, bright, glError: gl.getError(),
            shadow, reflected, fromRight, fromLeft, relief, hooks, plain, layered, layerError, restored, lights: box.lights.length, pixelRatio: box.renderer.getPixelRatio(),
            toneMapping: box.renderer.toneMapping,
            environment: Boolean(box.scene.environment),
            webglVersion: gl.getParameter(gl.VERSION),
            colorSpaces: box.diceList[0].geometry.groups.map(group => box.diceList[0].material[group.materialIndex].map.colorSpace),
          };
        });
        assert.equal(state.revision, '187');
        assert.match(state.webglVersion, /WebGL 2/);
        assert.deepEqual(state.values, [1, 7, 13, 20]);
        assert.deepEqual(state.faces, [1, 7, 13, 20]);
        assert.ok(state.visible > 1000, `dice must draw visible pixels: ${JSON.stringify(state)}`);
        assert.ok(state.bright / state.visible > 0.25, 'dice must remain illuminated');
        assert.equal(state.glError, 0);
        assert.equal(state.pixelRatio, viewport.width < 500 ? 2 : 1);
        assert.equal(state.environment, true);
        assert.equal(state.toneMapping, 7); // Three.js NeutralToneMapping.
        if (material !== 'none') assert.ok(state.reflected > 1000, 'studio environment must contribute reflected light');
        assert.ok(state.shadow > 100, 'grounded dice must draw soft shadow pixels');
        assert.equal(state.lights, viewport.width < 500 ? 3 : 5);
        assert.deepEqual(state.relief, { normal: true, bump: false, glowMask: true }, 'faces must carry a normal map and a glow mask');
        assert.equal(state.hooks.picked, 0, 'the point a die reports must pick that die');
        assert.equal(state.hooks.inside, true);
        assert.ok(state.hooks.solid > 64 * 64 * 0.4, `a die picture must show the die: ${state.hooks.solid}`);
        assert.equal(state.hooks.corners, 0, 'a die picture must have a see-through background');
        assert.equal(state.layerError, 0, 'the optional material layers must compile and draw');
        assert.ok(state.layered > state.plain * 1.02, `glow and rim light must add light: ${state.plain} -> ${state.layered}`);
        assert.ok(Math.abs(state.restored - state.plain) < state.plain * 0.005, 'dropping the tuning must restore the look');
        assert.ok(state.fromRight < -0.002, `a light on the right must throw shadows to the left: ${state.fromRight}`);
        assert.ok(state.fromLeft > 0.002, `a light on the left must throw shadows to the right: ${state.fromLeft}`);
        assert.ok(state.colorSpaces.every(colorSpace => colorSpace === 'srgb'));
        const followup = await page.evaluate(async () => {
          const added = await box.add('1d20@17');
          const rerolled = await box.reroll([0]);
          const next = await box.roll('2d20@20,1');
          return { added: added[0].value, rerolled: rerolled[0].value, next: next.total };
        });
        assert.equal(followup.added, 17);
        assert.ok(followup.rerolled >= 1 && followup.rerolled <= 20);
        assert.equal(followup.next, 21);
        await page.setViewportSize({ width: viewport.width + 40, height: viewport.height });
        await page.waitForFunction(() => box.renderer.domElement.width === Math.floor(window.innerWidth * box.renderer.getPixelRatio()));
        assert.deepEqual(errors, []);
      } finally {
        await page.screenshot({ path: resolve(__dirname, `../../test-results/${material}-${viewport.width}.png`) }).catch(() => {});
        await page.close();
      }
    });
  }
}

test('instant resting dice accept in-place light sweeps and subsequent add() rolls', { timeout: 90_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' || /THREE.*(?:deprecated|removed)|not a property of THREE/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  try {
    await page.goto(`${origin}/tests/browser/index.html?material=plastic`);
    await page.evaluate(() => window.ready);
    const result = await page.evaluate(async () => {
      const initial = await box.roll('3d20', { instant: true });
      const gl = box.renderer.getContext();
      box.renderer.render(box.scene, box.camera);
      const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let visible = 0;
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 200) visible++;

      const initialLights = [...box.lights];
      // Placed dice for the shadow measure: thrown ones can land by an edge,
      // where the canvas cuts their shadow off and skews it.
      box.place([
        { type: 'd20', x: -0.4, y: 0, value: 1 }, { type: 'd20', x: 0, y: 0, value: 7 },
        { type: 'd20', x: 0.4, y: 0, value: 13 },
      ]);
      const shadowOffset = azimuth => {
        box.setLightDirection({ azimuth, elevation: 35 });
        box.desk.visible = true;
        box.renderer.render(box.scene, box.camera);
        gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        box.desk.visible = false;
        const comparison = new Uint8Array(pixels.length);
        box.renderer.render(box.scene, box.camera);
        gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, comparison);
        box.desk.visible = true;
        let weight = 0, shadowX = 0, dice = 0, diceX = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const x = (i / 4) % gl.drawingBufferWidth;
          const added = Math.max(0, pixels[i + 3] - comparison[i + 3]);
          weight += added; shadowX += added * x;
          if (comparison[i + 3] > 250) { dice++; diceX += x; }
        }
        return (shadowX / weight - diceX / dice) / gl.drawingBufferWidth;
      };
      const fromRight = shadowOffset(90);
      const fromLeft = shadowOffset(270);
      const reusedLights = initialLights.length === box.lights.length && initialLights.every((l, i) => box.lights[i] === l);

      const added = await box.add('3d20');
      return {
        rollingAfterInstant: box.rolling,
        initialCount: initial.sets[0].rolls.length,
        visible,
        reusedLights,
        fromRight,
        fromLeft,
        addedCount: added.length,
        totalDice: box.diceList.length,
        glError: gl.getError(),
      };
    });
    assert.equal(result.rollingAfterInstant, false);
    assert.equal(result.initialCount, 3);
    assert.ok(result.visible > 1000, `instant resting dice must render visible pixels: ${result.visible}`);
    assert.equal(result.reusedLights, true, 'setLightDirection must preserve box.lights object identities');
    assert.ok(result.fromRight < -0.002, `light from right casts shadow left: ${result.fromRight}`);
    assert.ok(result.fromLeft > 0.002, `light from left casts shadow right: ${result.fromLeft}`);
    assert.equal(result.addedCount, 3);
    assert.equal(result.totalDice, 6);
    assert.equal(result.glError, 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('setLightPosition casts radial outward shadows from a local 3D light between placed dice', { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' || /THREE.*(?:deprecated|removed)|not a property of THREE/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  try {
    await page.goto(`${origin}/tests/browser/index.html?material=plastic`);
    await page.evaluate(() => window.ready);
    const result = await page.evaluate(() => {
      box.place([
        { type: 'd20', x: -0.45, y: 0, value: 14, rotation: 0 },
        { type: 'd20', x: 0.45, y: 0, value: 20, rotation: 0 },
      ]);
      box.setLightPosition({ x: 0.1, y: 0.05 });
      const initialSpots = [...box.lights];
      box.setLightPosition({ x: 0, y: 0 });
      const reusedSpotLights =
        initialSpots.length > 0 &&
        initialSpots.every((light, idx) => box.lights[idx] === light && light.isSpotLight);

      const gl = box.renderer.getContext();
      const width = gl.drawingBufferWidth;
      const withDesk = new Uint8Array(width * gl.drawingBufferHeight * 4);
      const diceOnly = new Uint8Array(withDesk.length);

      box.desk.visible = true;
      box.renderer.render(box.scene, box.camera);
      gl.readPixels(0, 0, width, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, withDesk);

      box.desk.visible = false;
      box.renderer.render(box.scene, box.camera);
      gl.readPixels(0, 0, width, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, diceOnly);
      box.desk.visible = true;

      let leftWeight = 0, leftShadowX = 0, leftDice = 0, leftDiceX = 0;
      let rightWeight = 0, rightShadowX = 0, rightDice = 0, rightDiceX = 0;
      const half = width / 2;
      for (let i = 0; i < withDesk.length; i += 4) {
        const x = (i / 4) % width;
        const added = Math.max(0, withDesk[i + 3] - diceOnly[i + 3]);
        const isDie = diceOnly[i + 3] > 250;
        if (x < half) {
          leftWeight += added; leftShadowX += added * x;
          if (isDie) { leftDice++; leftDiceX += x; }
        } else {
          rightWeight += added; rightShadowX += added * x;
          if (isDie) { rightDice++; rightDiceX += x; }
        }
      }

      return {
        reusedSpotLights,
        leftOffset: (leftShadowX / leftWeight - leftDiceX / leftDice) / width,
        rightOffset: (rightShadowX / rightWeight - rightDiceX / rightDice) / width,
        glError: gl.getError(),
      };
    });
    assert.equal(result.reusedSpotLights, true, 'setLightPosition must reuse SpotLight objects');
    assert.ok(result.leftOffset < -0.002, `center light must cast left die shadow outward left: ${result.leftOffset}`);
    assert.ok(result.rightOffset > 0.002, `center light must cast right die shadow outward right: ${result.rightOffset}`);
    assert.equal(result.glError, 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('dice keep their faces when the browser restores a lost graphics context', { timeout: 90_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (/INVALID|error/i.test(message.text())) errors.push(message.text()); });
  try {
    await page.goto(`${origin}/tests/browser/index.html?material=plastic`);
    await page.evaluate(() => window.ready);
    const result = await page.evaluate(async () => {
      box.place([{ type: 'd20', x: 0, y: 0, value: 20 }]);
      const gl = box.renderer.getContext();
      const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      // The mean colour of the die: black faces would drag it down.
      const look = () => {
        box.renderer.render(box.scene, box.camera);
        gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let n = 0, r = 0, g = 0, b = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] < 250) continue;
          n++; r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2];
        }
        return { n, r: r / n, g: g / n, b: b / n };
      };
      const before = look();
      const die = box.diceList[0];
      const face = die.material[die.geometry.groups[0].materialIndex].map; // a face that is drawn
      const freed = face.image.width === 0;
      const lose = gl.getExtension('WEBGL_lose_context');
      const canvas = box.renderer.domElement;
      await new Promise(resolve => { canvas.addEventListener('webglcontextlost', resolve, { once: true }); lose.loseContext(); });
      // A restore asked for in the same breath as the loss is ignored.
      await new Promise(resolve => setTimeout(resolve, 100));
      await new Promise(resolve => { canvas.addEventListener('webglcontextrestored', resolve, { once: true }); lose.restoreContext(); });
      // Drawn again and uploaded by the restore itself, so already freed again.
      const freedAgain = face.image.width === 0;
      const after = look();
      return { before, after, freed, freedAgain, glError: gl.getError() };
    });
    assert.equal(result.freed, true, 'the face canvas is freed once uploaded');
    assert.equal(result.freedAgain, true, 'a restored context draws the face again, uploads it, and frees it again');
    assert.ok(result.after.n > 1000, 'the die is drawn after the restore');
    for (const channel of ['r', 'g', 'b']) {
      assert.ok(Math.abs(result.after[channel] - result.before[channel]) < 6,
        `the die looks the same after the restore: ${JSON.stringify(result)}`);
    }
    assert.equal(result.glError, 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
