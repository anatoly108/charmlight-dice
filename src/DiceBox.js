import * as THREE from "three"
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js"
import * as CANNON from "cannon-es"

import { DiceNotation } from './DiceNotation.js';
import { DiceFactory, dieFaces, mergeFaceGroups, cloneDieGeometry } from './DiceFactory.js';
import { DiceColors } from './DiceColors.js';
import { THEMES } from './const/themes.js';
// import CannonDebugger from 'cannon-es-debugger'

import { debounce } from "./helpers.js"

const defaultConfig = {
	assetPath: "./",
	framerate: (1/60),
	sounds: false,
	volume: 100,
	color_spotlight: 0xefdfd5,
	shadows: true,
	theme_surface:  "green-felt",
	sound_dieMaterial: 'plastic',
	theme_customColorset: null,
	theme_colorset: "white",
	theme_texture: "",
	theme_material: "glass",
	gravity_multiplier: 400,
	light_intensity: 0.7,
	// Where the key light sits. Degrees: azimuth 0 = top of the screen, 90 = right
	// (clockwise); elevation 90 = straight above. Also accepts a {x, y, z} vector
	// pointing from the table towards the light.
	light_direction: { azimuth: 315, elevation: 58 },
	// Optional local 3D spotlight target position in normalized table coordinates ({x, y, z?}).
	light_position: null,
	shadow_opacity: 0.5,
	shadow_color: 0x000000,
	shadow_softness: 1, // size of the light source: 0 = hard edges, 2 = very soft
	shadow_quality: "auto", // "auto" | "low" | "medium" | "high"
	edge_roundness: 1, // 0 = hard bevelled edges, 1 = soft, 2 = softer and wider
	// Fine-tuning of the dice surface, see "Material tuning" in the README.
	material_tuning: {},
	fill_intensity: 1, // soft light from all around: 0 = deep shadows on the dice, 2 = flat
	fill_color: 0xffffbb, // colour of that soft light
	// A second light from behind the dice, opposite the main one. It draws a
	// bright line along their far edges. 0 = off, 1 = as strong as the main light.
	rim_intensity: 0,
	rim_color: 0xdfe8ff,
	// Turn the studio reflections with the main light, so highlights and shadows agree.
	reflections_follow_light: true,
	// Surface relief from normal maps instead of bump maps. Applies to dice thrown afterwards.
	normal_maps: true,
	// Plays the throw faster or slower without changing where the dice land.
	roll_speed: 1,
	baseScale: 100,
	strength: 1,
	iterationLimit: 1000,
	onRollComplete: () => {},
	onRerollComplete: () => {},
	onAddDiceComplete: () => {},
	onRemoveDiceComplete: () => {},
}

const SHADOW_QUALITY = {
	low: { lights: 1, mapSize: 1024 },
	medium: { lights: 3, mapSize: 1024 },
	high: { lights: 5, mapSize: 2048 },
}
const LIGHT_KEYS = ['light_direction', 'light_position', 'light_intensity', 'color_spotlight', 'shadow_opacity', 'shadow_color', 'shadow_softness', 'shadow_quality', 'fill_intensity', 'fill_color', 'rim_intensity', 'rim_color', 'reflections_follow_light']
const MIN_LIGHT_ELEVATION = THREE.MathUtils.degToRad(15)
const RIM_ELEVATION = THREE.MathUtils.degToRad(25)
// Compass direction of the brightest side of the unturned studio room, measured
// from its reflection in a mirror ball.
const ENVIRONMENT_BRIGHT_AZIMUTH = THREE.MathUtils.degToRad(160)
// Half the angle the softbox covers in the sky at shadow_softness 1.
const SOFTBOX_ANGLE = 4
// Rough height of a resting die at the default baseScale of 100, used to size the shadow blur.
const DIE_HEIGHT = 150
// The softbox's lights each cast a copy of a die's shadow. Each copy is blurred by
// this share of the gap between neighbouring copies, so together they blend into
// one soft shadow instead of a stack of hard ones.
const SHADOW_BLEND = 0.6
// With a single light there are no copies: blur by this share of the softbox's penumbra.
const SHADOW_BLEND_SINGLE = 0.3

let contactShadowTexture, contactShadowGeometry

// Evenly spread points on a unit disk (sunflower pattern), first one centered.
function softboxSample(index, count) {
	if (count === 1) return { x: 0, y: 0 }
	const radius = Math.sqrt(index / (count - 1)), angle = index * 2.399963229728653
	return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }
}

function makeContactShadowTexture() {
	const size = 64, data = new Uint8Array(size * size * 4)
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const distance = Math.min(1, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / (size / 2))
			const falloff = (1 - distance * distance) ** 2
			data.set([255, 255, 255, Math.round(falloff * 255)], (y * size + x) * 4)
		}
	}
	const texture = new THREE.DataTexture(data, size, size)
	texture.magFilter = THREE.LinearFilter
	texture.minFilter = THREE.LinearFilter
	texture.needsUpdate = true
	return texture
}

// The stock shadow material multiplies the shadows of all lights, so a spot
// hidden from a single light of the cluster would go fully dark. Average them
// instead: darkness is the share of the softbox that is blocked.
function makeTableShadowMaterial() {
	const material = new THREE.ShadowMaterial()
	material.onBeforeCompile = shader => {
		shader.fragmentShader = shader.fragmentShader.replace('#include <shadowmask_pars_fragment>', `
			float getShadowMask() {
				float shadow = 1.0;
				#ifdef USE_SHADOWMAP
				#if ( NUM_DIR_LIGHT_SHADOWS + NUM_SPOT_LIGHT_SHADOWS ) > 0
				float lit = 0.0;
				#if NUM_DIR_LIGHT_SHADOWS > 0
				DirectionalLightShadow directionalLight;
				#pragma unroll_loop_start
				for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
					directionalLight = directionalLightShadows[ i ];
					lit += receiveShadow ? getShadow( directionalShadowMap[ i ], directionalLight.shadowMapSize, directionalLight.shadowIntensity, directionalLight.shadowBias, directionalLight.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
				}
				#pragma unroll_loop_end
				#endif
				#if NUM_SPOT_LIGHT_SHADOWS > 0
				SpotLightShadow spotLight;
				#pragma unroll_loop_start
				for ( int i = 0; i < NUM_SPOT_LIGHT_SHADOWS; i ++ ) {
					spotLight = spotLightShadows[ i ];
					lit += receiveShadow ? getShadow( spotShadowMap[ i ], spotLight.shadowMapSize, spotLight.shadowIntensity, spotLight.shadowBias, spotLight.shadowRadius, vSpotLightCoord[ i ] ) : 1.0;
				}
				#pragma unroll_loop_end
				#endif
				shadow = lit / float( NUM_DIR_LIGHT_SHADOWS + NUM_SPOT_LIGHT_SHADOWS );
				#endif
				#endif
				return shadow;
			}
		`)
	}
	material.customProgramCacheKey = () => 'charmlight-table-shadow'
	return material
}

class DiceBox {

	constructor(element_container, options = {}) {
		//private variables
		this.initialized = false
		this.container = document.querySelector(element_container);
		this.dimensions = new THREE.Vector2(this.container.clientWidth, this.container.clientHeight)
		this.adaptive_timestep = false;
		this.last_time = 0;
		this.running = false;
		this.rolling = false;
		this.threadid;

		this.display = {
			currentWidth: null,
			currentHeight: null,
			containerWidth: null,
			containerHeight: null,
			aspect: null,
			scale: null
		};

		this.cameraHeight = {
			max: null,
			close: null,
			medium: null,
			far: null
		};

		this.scene = new THREE.Scene();
		this.world = new CANNON.World();
		this.dice_body_material = new CANNON.Material();
		this.sounds_table = {};
		this.sounds_dice = [];
		this.lastSoundType = '';
		this.lastSoundStep = 0;
		this.lastSound = 0;
		this.iteration;
		this.renderer;
		this.barrier;
		this.camera;
		this.light;
		this.lights = [];
		this.light_amb;
		this.light_rim = null;
		this.desk;
		this.box_body = {};
		this.bodies = [];
		this.meshes = [];
		this.diceList = [];
		this.notationVectors = null
		this.dieIndex = 0

		//public variables
		// this.framerate = (1/60);
		// this.sounds = false;
		// this.volume = 100;
		// this.theme_surface = "green-felt"
		// this.sound_dieMaterial = 'plastic'
		this.soundDelay = 10; // time between sound effects in ms
		this.animstate = '';
		// this.tally = true;


		this.selector = {
			animate: true,
			rotate: true,
			intersected: null,
			dice: []
		};

		// this.colors = {
		// 	ambient:  0xf0f5fb,
		// 	spotlight: 0xefdfd5
		// };

		// this.shadows = true

		// merge this with default config and any options coming in
		Object.assign(this, defaultConfig, options)

		this.DiceColors = new DiceColors({assetPath: this.assetPath});
		this.DiceFactory = new DiceFactory({
			baseScale: this.baseScale,
			edgeRoundness: this.edge_roundness,
			materialTuning: this.material_tuning,
			normalMaps: this.normal_maps !== false
		});
		this.DiceFactory.setBumpMapping(true);

		// post config settings
		this.surface = THEMES[this.theme_surface].surface

	}


	enableShadows(){
		this.setShadows(true);
	}
	disableShadows() {
		this.setShadows(false);
	}

	setShadows(enabled) {
		this.shadows = Boolean(enabled);
		if (this.renderer) this.renderer.shadowMap.enabled = this.shadows;
		for (const light of this.lights) light.castShadow = this.shadows;
		if (this.desk) this.desk.receiveShadow = this.shadows;
		for (const dice of this.diceList) {
			dice.castShadow = this.shadows;
			dice.receiveShadow = this.shadows;
			// Shadow support is compiled into each material's shader.
			for (const material of [].concat(dice.material)) material.needsUpdate = true;
		}
		if (this.desk) this.desk.material.needsUpdate = true;
		if (this.renderer && this.camera) this.render();
	}

	// Aim the key light without awaiting updateConfig(), e.g. while dragging.
	setLightDirection(direction) {
		if (this.destroyed) return;
		this.light_direction = direction;
		this.light_position = null;
		if (this.canUpdateLightDirectionInPlace()) {
			this.positionLights();
		} else {
			this.setupLighting();
		}
		if (this.renderer && this.camera && !this.rolling) this.render();
	}

	// Place a local 3D key light over the table in normalized container coordinates ({x, y, z?}).
	setLightPosition(position) {
		if (this.destroyed) return;
		this.light_position = position || null;
		if (this.canUpdateLightDirectionInPlace()) {
			this.positionLights();
		} else {
			this.setupLighting();
		}
		if (this.renderer && this.camera && !this.rolling) this.render();
	}

	isPositionalLight() {
		return Boolean(this.light_position && typeof this.light_position === 'object');
	}

	getLightPosition() {
		const width = this.display.containerWidth || 1;
		const height = this.display.containerHeight || 1;
		const maxwidth = Math.max(width, height);
		const spec = this.light_position || {};
		let posX = (Number(spec.x) || 0) * width;
		let posY = (Number(spec.y) || 0) * height;
		const radius = Math.hypot(posX, posY);
		const maxRadius = maxwidth * 2.2;
		if (radius > maxRadius && radius > 1e-6) {
			const clampScale = maxRadius / radius;
			posX *= clampScale;
			posY *= clampScale;
		}
		const baseZ = spec.z !== undefined && Number.isFinite(Number(spec.z))
			? Math.max(240, Number(spec.z) * maxwidth)
			: Math.max(460, maxwidth * 0.62);
		const lampZ = Math.max(baseZ, Math.hypot(posX, posY) * Math.tan(MIN_LIGHT_ELEVATION));
		return new THREE.Vector3(posX, posY, lampZ);
	}

	// Unit vector from the table towards the key light.
	getLightDirection() {
		const direction = this.light_direction || {};
		const vector = new THREE.Vector3();
		if ('x' in direction || 'y' in direction || 'z' in direction) {
			vector.set(Number(direction.x) || 0, Number(direction.y) || 0, Number(direction.z) || 0);
		} else {
			const azimuth = THREE.MathUtils.degToRad(Number(direction.azimuth ?? 315) || 0);
			const elevation = THREE.MathUtils.degToRad(Number(direction.elevation ?? 58) || 0);
			vector.set(Math.cos(elevation) * Math.sin(azimuth), Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation));
		}
		if (vector.lengthSq() === 0) vector.set(0, 0, 1);
		vector.normalize();
		// The table only faces up: keep the light above it, and never so low
		// that shadows stretch across the whole board.
		const flat = Math.hypot(vector.x, vector.y);
		const elevation = THREE.MathUtils.clamp(Math.atan2(vector.z, flat), MIN_LIGHT_ELEVATION, Math.PI / 2);
		const scale = flat > 1e-6 ? Math.cos(elevation) / flat : 0;
		return vector.set(vector.x * scale, vector.y * scale, Math.sin(elevation));
	}

	getShadowQuality() {
		if (SHADOW_QUALITY[this.shadow_quality]) return SHADOW_QUALITY[this.shadow_quality];
		const small = Math.min(this.container.clientWidth, this.container.clientHeight) < 500;
		return small ? SHADOW_QUALITY.medium : SHADOW_QUALITY.high;
	}

	canUpdateLightDirectionInPlace() {
		const width = this.display.containerWidth, height = this.display.containerHeight;
		if (!(width > 0) || !(height > 0)) return false;
		const quality = this.getShadowQuality();
		const softness = Math.max(0, Number(this.shadow_softness) || 0);
		const count = softness > 0 ? quality.lights : 1;
		const hasRim = Math.max(0, Number(this.rim_intensity) || 0) > 0;
		return (
			this.lights.length === count &&
			this.lights[0]?.shadow?.mapSize?.x === quality.mapSize &&
			this.isPositionalLight() === Boolean(this.lights[0]?.isSpotLight) &&
			hasRim === Boolean(this.light_rim)
		);
	}

	// How much to blur each light's shadow, for a softbox `size` across (as a
	// length, or as an angle for distant lights) seen from the top of a die.
	shadowBlur(size, count) {
		if (count === 1) return size * SHADOW_BLEND_SINGLE;
		// Neighbouring lights on the softbox sit about this far apart.
		return size / Math.sqrt(count) * SHADOW_BLEND;
	}

	positionLights() {
		const width = this.display.containerWidth, height = this.display.containerHeight;
		const maxwidth = Math.max(width, height);
		const positional = this.isPositionalLight();
		const lampCenter = positional ? this.getLightPosition() : null;
		const direction = positional ? lampCenter.clone().normalize() : this.getLightDirection();
		const quality = this.getShadowQuality();
		const softness = Math.max(0, Number(this.shadow_softness) || 0);
		const spread = Math.tan(THREE.MathUtils.degToRad(SOFTBOX_ANGLE)) * softness;
		const count = this.lights.length;
		const dieHeight = DIE_HEIGHT * (Number(this.baseScale) || 100) / 100;

		// Everything that can cast or catch a shadow: the table plus thrown dice.
		const reach = maxwidth * 0.6;
		const corners = [];
		for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [0, reach]) {
			corners.push(new THREE.Vector3(x * width * 1.1, y * height * 1.1, z));
		}

		if (positional) {
			const targetCenter = new THREE.Vector3(0, 0, 0);
			const toTarget = targetCenter.clone().sub(lampCenter).normalize();
			const across = new THREE.Vector3(0, 0, 1).cross(toTarget);
			if (across.lengthSq() < 1e-8) across.set(1, 0, 0);
			across.normalize();
			const along = new THREE.Vector3().crossVectors(toTarget, across).normalize();
			const softboxRadius = spread * Math.min(lampCenter.length(), maxwidth * 1.1);
			const axis = new THREE.Vector3(), rel = new THREE.Vector3();

			for (let i = 0; i < count; i++) {
				const light = this.lights[i];
				const offset = softboxSample(i, count);
				light.position.copy(lampCenter)
					.addScaledVector(across, offset.x * softboxRadius)
					.addScaledVector(along, offset.y * softboxRadius);
				light.position.z = Math.max(220, light.position.z);
				light.target.position.copy(targetCenter);

				axis.copy(targetCenter).sub(light.position).normalize();
				let maxCornerAngle = 0;
				let minDepth = Infinity;
				let maxDepth = 0;
				for (const point of corners) {
					rel.copy(point).sub(light.position);
					const dist = rel.length();
					if (dist < 1e-6) continue;
					const depth = rel.dot(axis);
					if (depth < minDepth) minDepth = depth;
					if (depth > maxDepth) maxDepth = depth;
					const angle = Math.acos(THREE.MathUtils.clamp(depth / dist, -1, 1));
					if (angle > maxCornerAngle) maxCornerAngle = angle;
				}

				light.angle = THREE.MathUtils.clamp(maxCornerAngle + 0.14, 0.35, THREE.MathUtils.degToRad(80));
				light.penumbra = 0.12;
				light.decay = 0;
				light.distance = 0;

				const camera = light.shadow.camera;
				camera.near = Math.max(40, minDepth - maxwidth * 0.12);
				camera.far = Math.max(camera.near + 400, maxDepth + maxwidth * 0.25);
				camera.fov = THREE.MathUtils.radToDeg(2 * light.angle * light.shadow.focus);
				camera.updateProjectionMatrix();

				const lampDist = Math.max(1, targetCenter.distanceTo(light.position));
				const texel = (2 * lampDist * Math.tan(light.angle)) / quality.mapSize;
				// Lights spaced `spacing` apart, at `lampHeight` over the top of a die,
				// put the copies of its shadow this far apart on the table.
				const lampHeight = Math.max(dieHeight, light.position.z - dieHeight);
				const blur = this.shadowBlur(2 * softboxRadius, count) * dieHeight / lampHeight;
				light.shadow.radius = Math.max(1, blur / texel);
				light.shadow.normalBias = texel * 1.5;
			}
		} else {
			// Two axes across the face of the softbox.
			const across = new THREE.Vector3(0, 0, 1).cross(direction);
			if (across.lengthSq() < 1e-8) across.set(1, 0, 0);
			across.normalize();
			const along = new THREE.Vector3().crossVectors(direction, across);

			const view = new THREE.Matrix4(), corner = new THREE.Vector3();
			const origin = new THREE.Vector3();
			for (let i = 0; i < count; i++) {
				const light = this.lights[i];
				const offset = softboxSample(i, count);
				light.position.copy(direction)
					.addScaledVector(across, offset.x * spread)
					.addScaledVector(along, offset.y * spread)
					.normalize().multiplyScalar(maxwidth * 4);
				light.target.position.set(0, 0, 0);

				// Fit the shadow map tightly around the board as this light sees it.
				const camera = light.shadow.camera;
				view.lookAt(light.position, origin, camera.up).setPosition(light.position).invert();
				const min = new THREE.Vector3(Infinity, Infinity, Infinity), max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
				for (const point of corners) {
					corner.copy(point).applyMatrix4(view);
					min.min(corner);
					max.max(corner);
				}
				camera.left = min.x; camera.right = max.x;
				camera.bottom = min.y; camera.top = max.y;
				camera.near = Math.max(1, -max.z - maxwidth * 0.1);
				camera.far = -min.z + maxwidth * 0.1;
				camera.updateProjectionMatrix();

				const texel = Math.max(max.x - min.x, max.y - min.y) / quality.mapSize;
				// Directions `spread` apart put the copies of a die's shadow about this far
				// apart on the table; the lower the light, the further.
				const blur = this.shadowBlur(2 * spread, count) * dieHeight / Math.max(0.25, direction.z);
				light.shadow.radius = Math.max(1, blur / texel);
				light.shadow.normalBias = texel * 1.5;
			}
		}

		if (this.light_rim) {
			const flat = Math.hypot(direction.x, direction.y);
			const away = flat > 1e-6 ? { x: -direction.x / flat, y: -direction.y / flat } : { x: 0, y: -1 };
			this.light_rim.position.set(away.x * Math.cos(RIM_ELEVATION), away.y * Math.cos(RIM_ELEVATION), Math.sin(RIM_ELEVATION)).multiplyScalar(maxwidth * 4);
			this.light_rim.target.position.set(0, 0, 0);
		}

		// RoomEnvironment is Y-up; the dice board is Z-up. Turn the room so its
		// brightest side sits where the main light is: reflections then come from
		// the same side as the light that casts the shadows.
		const flatLength = Math.hypot(direction.x, direction.y);
		const turn = this.reflections_follow_light !== false && flatLength > 1e-6
			? ENVIRONMENT_BRIGHT_AZIMUTH - Math.atan2(direction.x, direction.y) : 0;
		this.scene.environmentRotation.set(Math.PI / 2, turn, 0);
		this.DiceFactory.setEnvironment(this.scene.environment, this.scene.environmentRotation, this.light_intensity);
		for (const dicemesh of this.diceList) {
			for (const material of [].concat(dicemesh.material)) this.DiceFactory.applyEnvironment(material);
		}
	}

	// Builds the key light as a small cluster of directional or spot lights spread
	// over an imaginary softbox. Their shadows overlap where a die touches the
	// table and fan out with height, like the shadow of an actual lamp.
	setupLighting() {
		for (const light of this.lights) {
			this.scene.remove(light.target);
			this.scene.remove(light);
			light.dispose();
		}
		if (this.light_amb) this.scene.remove(this.light_amb);
		if (this.light_rim) {
			this.scene.remove(this.light_rim.target);
			this.scene.remove(this.light_rim);
			this.light_rim.dispose();
			this.light_rim = null;
		}

		const quality = this.getShadowQuality();
		const softness = Math.max(0, Number(this.shadow_softness) || 0);
		const count = softness > 0 ? quality.lights : 1;
		const positional = this.isPositionalLight();

		this.lights = [];
		for (let i = 0; i < count; i++) {
			const light = positional
				? new THREE.SpotLight(this.color_spotlight, this.light_intensity * Math.PI / count, 0, Math.PI / 3, 0.12, 0)
				: new THREE.DirectionalLight(this.color_spotlight, this.light_intensity * Math.PI / count);
			light.castShadow = this.shadows;
			light.shadow.mapSize.set(quality.mapSize, quality.mapSize);
			light.shadow.bias = positional ? -0.0004 : -0.0002;
			this.scene.add(light.target);
			this.scene.add(light);
			this.lights.push(light);
		}
		this.light = this.lights[0];

		this.light_amb = new THREE.HemisphereLight( this.fill_color ?? 0xffffbb, 0x676771, this.light_intensity * Math.PI * 0.3 * Math.max(0, Number(this.fill_intensity ?? 1) || 0) );
		this.scene.add(this.light_amb);
		this.scene.environmentIntensity = this.light_intensity;

		// Rim light: low and directly opposite the main light. It casts no shadow.
		const rim = Math.max(0, Number(this.rim_intensity) || 0);
		if (rim > 0) {
			this.light_rim = new THREE.DirectionalLight(this.rim_color ?? 0xdfe8ff, this.light_intensity * Math.PI * rim);
			this.scene.add(this.light_rim.target);
			this.scene.add(this.light_rim);
		}

		this.positionLights();

		if (this.desk) {
			this.desk.material.color.set(this.shadow_color);
			this.desk.material.opacity = this.shadow_opacity;
		}
		this.updateContactShadows();
	}

	// A soft dark patch under each die: the light the die itself blocks from
	// reaching the table right next to it. It fades as the die lifts off.
	addContactShadow(dicemesh) {
		if (!contactShadowTexture) contactShadowTexture = makeContactShadowTexture();
		if (!contactShadowGeometry) contactShadowGeometry = new THREE.PlaneGeometry(1, 1);
		const material = new THREE.MeshBasicMaterial({
			map: contactShadowTexture, color: this.shadow_color, transparent: true,
			depthWrite: false, toneMapped: false, opacity: 0,
		});
		dicemesh.contactShadow = new THREE.Mesh(contactShadowGeometry, material);
		dicemesh.contactShadow.renderOrder = 1;
		this.scene.add(dicemesh.contactShadow);
	}

	// A die whose result was forced owns a copy of its type's geometry: free it
	// with the die. The shared geometry of the type stays.
	releaseDieGeometry(dicemesh) {
		if (dicemesh.geometry?.userData?.owned) dicemesh.geometry.dispose();
	}

	removeContactShadow(dicemesh) {
		if (!dicemesh.contactShadow) return;
		this.scene.remove(dicemesh.contactShadow);
		dicemesh.contactShadow.material.dispose();
		dicemesh.contactShadow = null;
	}

	updateContactShadows() {
		for (const dicemesh of this.diceList) {
			const patch = dicemesh.contactShadow;
			if (!patch) continue;
			if (!dicemesh.geometry.boundingSphere) dicemesh.geometry.computeBoundingSphere();
			const radius = dicemesh.geometry.boundingSphere.radius;
			// A resting die's center always sits below its radius.
			const lift = Math.max(0, dicemesh.position.z - radius) / radius;
			const fade = Math.max(0, 1 - lift / 1.5);
			patch.visible = this.shadows && fade > 0;
			patch.position.set(dicemesh.position.x, dicemesh.position.y, 0.5);
			patch.scale.setScalar(radius * (3 + lift));
			patch.material.color.set(this.shadow_color);
			patch.material.opacity = Math.min(1, this.shadow_opacity * 1.3) * fade * fade;
		}
	}

	// ---- Optional hooks for apps that decorate the dice (tooltips, effects, history) ----

	// Where a die sits on screen: its center and radius in CSS pixels, measured
	// from the top-left corner of the container.
	getDieScreenPosition(id) {
		const dicemesh = this.diceList[id];
		if (!dicemesh || !this.camera) return null;
		if (!dicemesh.geometry.boundingSphere) dicemesh.geometry.computeBoundingSphere();
		this.camera.updateMatrixWorld();
		const width = this.container.clientWidth, height = this.container.clientHeight;
		const center = dicemesh.position.clone().project(this.camera);
		const edge = dicemesh.position.clone();
		edge.x += dicemesh.geometry.boundingSphere.radius;
		edge.project(this.camera);
		return {
			x: (center.x + 1) / 2 * width,
			y: (1 - center.y) / 2 * height,
			radius: Math.abs(edge.x - center.x) / 2 * width,
		};
	}

	// The id of the die under a point (CSS pixels from the container's top-left),
	// or null. Use it for hover and tap.
	pickDie(x, y) {
		if (!this.camera || !this.diceList.length) return null;
		const pointer = new THREE.Vector2(
			x / this.container.clientWidth * 2 - 1,
			1 - y / this.container.clientHeight * 2,
		);
		this.camera.updateMatrixWorld();
		for (const dicemesh of this.diceList) dicemesh.updateMatrixWorld();
		const raycaster = new THREE.Raycaster();
		raycaster.setFromCamera(pointer, this.camera);
		const hit = raycaster.intersectObjects(this.diceList, false)[0];
		return hit ? this.diceList.indexOf(hit.object) : null;
	}

	// Lights up the number a die landed on. Pass { glow, color } to switch it on
	// (color defaults to the number colour) and null to switch it off. Cheap
	// enough to call every frame for a pulse.
	highlightDie(id, highlight = {}) {
		const dicemesh = this.diceList[id];
		if (!dicemesh) return;
		const materials = [].concat(dicemesh.material);
		const top = this.getTopFaceMaterial(dicemesh);
		for (const material of materials) {
			const next = highlight && (material === top || !top)
				? { glow: Math.max(0, Number(highlight.glow ?? 1.5) || 0), color: highlight.color }
				: null;
			if (!next && !material.userData.highlight) continue;
			material.userData.highlight = next;
			this.DiceFactory.applyMaterialTuning(material);
		}
		if (this.renderer && this.camera && !this.rolling) this.render();
	}

	// The material of the face that points up (down for a d4, whose result is
	// read along its base).
	getTopFaceMaterial(dicemesh) {
		if (dicemesh.shape === 'd4') return null;
		const up = new THREE.Vector3(0, 0, 1), normal = new THREE.Vector3();
		const normals = dicemesh.geometry.getAttribute('normal');
		let closest = null, closestAngle = Infinity;
		for (const group of dieFaces(dicemesh.geometry)) {
			if (group.materialIndex === 0) continue;
			const angle = normal.fromBufferAttribute(normals, group.start).applyQuaternion(dicemesh.quaternion).angleTo(up);
			if (angle < closestAngle) {
				closestAngle = angle;
				closest = group;
			}
		}
		return closest ? [].concat(dicemesh.material)[closest.materialIndex] : null;
	}

	// A picture of one die exactly as it lies, on a see-through background:
	// a canvas of size x size pixels. Use it to keep a rolled die around after
	// the table is cleared.
	snapshotDie(id, { size = 128, padding = 1.15, shadow = false } = {}) {
		const dicemesh = this.diceList[id];
		const position = this.getDieScreenPosition(id);
		if (!dicemesh || !position || !this.renderer) return null;
		this.updateContactShadows();
		const hidden = [];
		const hide = object => {
			if (object && object.visible) {
				object.visible = false;
				hidden.push(object);
			}
		};
		for (const other of this.diceList) {
			if (other !== dicemesh) hide(other);
			if (other !== dicemesh || !shadow) hide(other.contactShadow);
		}
		if (!shadow) hide(this.desk);
		this.renderer.render(this.scene, this.camera);

		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = size;
		const ratio = this.renderer.getPixelRatio(), half = position.radius * padding;
		// Copy before the browser clears the drawing buffer at the end of this task.
		canvas.getContext("2d").drawImage(this.renderer.domElement,
			(position.x - half) * ratio, (position.y - half) * ratio, half * 2 * ratio, half * 2 * ratio,
			0, 0, size, size);

		for (const object of hidden) object.visible = true;
		this.render();
		return canvas;
	}

	// Frees the WebGL context, GPU memory and listeners, and removes the canvas.
	// Call it when the dice leave the page; the instance cannot be used afterwards.
	// A roll that is still in the air never resolves.
	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.initialized = false;
		this.running = false;
		this.rolling = false;
		if (this.resizeHandler) window.removeEventListener("resize", this.resizeHandler);

		let dice;
		while (dice = this.diceList.pop()) {
			this.scene.remove(dice);
			this.removeContactShadow(dice);
			this.releaseDieGeometry(dice);
			if (dice.body) this.world.removeBody(dice.body);
			for (const material of [].concat(dice.material)) material.dispose();
		}
		this.DiceFactory.dispose();

		for (const light of this.lights) {
			this.scene.remove(light.target);
			this.scene.remove(light);
			light.dispose();
		}
		this.lights = [];
		this.light = null;
		if (this.light_amb) this.scene.remove(this.light_amb);
		if (this.light_rim) {
			this.scene.remove(this.light_rim.target);
			this.scene.remove(this.light_rim);
			this.light_rim.dispose();
			this.light_rim = null;
		}
		if (this.desk) {
			this.scene.remove(this.desk);
			this.desk.geometry.dispose();
			this.desk.material.dispose();
			this.desk = null;
		}
		this.scene.environment = null;
		if (this.environmentTarget) this.environmentTarget.dispose();
		this.environmentTarget = null;

		if (this.renderer) {
			this.renderer.domElement.removeEventListener?.('webglcontextrestored', this.onContextRestored);
			this.renderer.dispose();
			// Browsers only allow a handful of live WebGL contexts per page.
			this.renderer.forceContextLoss();
			this.renderer.domElement.remove();
		}
	}

	// Bakes the local studio softboxes the dice reflect; no remote environment
	// assets are needed. Done once, and again if the graphics context is restored.
	bakeEnvironment() {
		const environment = new RoomEnvironment();
		const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
		try {
			if (this.environmentTarget) this.environmentTarget.dispose();
			this.environmentTarget = pmremGenerator.fromScene(environment, 0.04);
			this.scene.environment = this.environmentTarget.texture;
		} finally {
			environment.dispose();
			pmremGenerator.dispose();
		}
	}

	render() {
		if (this.destroyed) return;
		this.updateContactShadows();
		this.renderer.render(this.scene, this.camera);
	}

	async initialize() {
		if (this.destroyed) throw new Error("This dice box was destroyed. Create a new one.")

		// this.cannonDebugger = new CannonDebugger(this.scene,this.world)
		this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
		this.container.appendChild(this.renderer.domElement);
		// three.js handles a restored context first (its listener came first), and
		// uploads the textures again on the next frame. What it can't restore is
		// made again for it: the face canvases (freed once uploaded) and the studio
		// reflections (baked on the GPU, so lost with the context).
		this.onContextRestored = () => {
			const textures = [];
			for (const cached of Object.values(this.DiceFactory.materials_cache)) textures.push(...Object.values(cached ?? {}));
			this.scene.traverse(object => {
				for (const material of [object.material].flat()) if (material) textures.push(...Object.values(material));
			});
			this.DiceFactory.restoreTextures(textures, this.renderer);
			// The old reflections' GPU objects went with the lost context: let it go
			// without disposing, which would delete objects the new context never had.
			this.environmentTarget = null;
			this.bakeEnvironment();
			this.positionLights();
		};
		this.renderer.domElement.addEventListener?.('webglcontextrestored', this.onContextRestored);
		this.renderer.shadowMap.enabled = this.shadows;
		this.renderer.shadowMap.type = THREE.PCFShadowMap;
		this.renderer.setClearColor(0x000000, 0);
		this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
		this.renderer.toneMapping = THREE.NeutralToneMapping;
		this.renderer.toneMappingExposure = 1;

		this.bakeEnvironment();
		// RoomEnvironment is Y-up; the dice board is Z-up.
		this.scene.environmentRotation.set(Math.PI / 2, 0, 0);

		this.setDimensions(this.dimensions);

		this.world.gravity.set(0, 0, -9.8 * this.gravity_multiplier);
		this.world.broadphase = new CANNON.NaiveBroadphase();
		this.world.solver.iterations = 14;
		this.world.allowSleep = true;

		// this.scene.add(new THREE.HemisphereLight( 0xffffbb, 0x676771, 1 ));

		this.makeWorldBox()
		
		this.resizeWorld()

		await this.loadTheme({
			colorset: this.theme_colorset,
			texture: this.theme_texture,
			material: this.theme_material
		})
		.catch(e=>{throw new Error("Unable to load theme")})

		if(this.sounds){
			await this.loadSounds()
			.catch(e=>{throw new Error("Unable to load sounds")})
		}

		// this.DiceFactory.setCubeMap(`./themes/${this.theme_surface}/`,THEMES[this.theme_surface].cubeMap)

		this.initialized = true

		this.render();
	}

	makeWorldBox(){
		if(Object.keys(this.box_body).length) {
			this.world.removeBody(this.box_body.desk)
			this.world.removeBody(this.box_body.topWall)
			this.world.removeBody(this.box_body.bottomWall)
			this.world.removeBody(this.box_body.leftWall)
			this.world.removeBody(this.box_body.rightWall)
		}

		const desk_body_material = new CANNON.Material();
		const barrier_body_material = new CANNON.Material();

		this.world.addContactMaterial(new CANNON.ContactMaterial( desk_body_material, this.dice_body_material, {mass:0,friction: 0.6, restitution: 0.5}));
		this.world.addContactMaterial(new CANNON.ContactMaterial( barrier_body_material, this.dice_body_material, {mass:0, friction: 0.6, restitution: 1.0}));
		this.world.addContactMaterial(new CANNON.ContactMaterial( this.dice_body_material, this.dice_body_material, {mass:0,friction: 0.6, restitution: 0.5}));

		this.box_body.desk = new CANNON.Body({allowSleep: false, mass: 0, shape: new CANNON.Plane(), material: desk_body_material})
		this.world.addBody(this.box_body.desk);
		
		this.box_body.topWall = new CANNON.Body({allowSleep: false, mass: 0, shape: new CANNON.Plane(), material: barrier_body_material});
		this.box_body.topWall.quaternion.setFromAxisAngle(new CANNON.Vec3(1, 0, 0), Math.PI / 2);
		this.box_body.topWall.position.set(0, this.display.containerHeight * 0.93, 0);
		this.world.addBody(this.box_body.topWall);

		this.box_body.bottomWall = new CANNON.Body({allowSleep: false, mass: 0, shape: new CANNON.Plane(), material: barrier_body_material});
		this.box_body.bottomWall.quaternion.setFromAxisAngle(new CANNON.Vec3(1, 0, 0), -Math.PI / 2);
		this.box_body.bottomWall.position.set(0, -this.display.containerHeight * 0.93, 0);
		this.world.addBody(this.box_body.bottomWall);

		this.box_body.leftWall = new CANNON.Body({allowSleep: false, mass: 0, shape: new CANNON.Plane(), material: barrier_body_material});
		this.box_body.leftWall.quaternion.setFromAxisAngle(new CANNON.Vec3(0, 1, 0), -Math.PI / 2);
		this.box_body.leftWall.position.set(this.display.containerWidth * 0.93, 0, 0);
		this.world.addBody(this.box_body.leftWall);

		this.box_body.rightWall = new CANNON.Body({allowSleep: false, mass: 0, shape: new CANNON.Plane(), material: barrier_body_material});
		this.box_body.rightWall.quaternion.setFromAxisAngle(new CANNON.Vec3(0, 1, 0), Math.PI / 2);
		this.box_body.rightWall.position.set(-this.display.containerWidth * 0.93, 0, 0);
		this.world.addBody(this.box_body.rightWall);
	}

	async loadTheme(themeConfig){
		let colorData
		if(this.theme_customColorset){
			colorData = await this.DiceColors.makeColorSet(this.theme_customColorset)
		} else {
			colorData = await this.DiceColors.getColorSet(themeConfig)
		}
		this.DiceFactory.applyColorSet(colorData)
		this.colorData = colorData
	}

	async loadSounds(){
		let surfaces = {
			felt: 7,
			wood_table: 7,
			wood_tray: 7,
			metal: 9
		}

		//TODO: add dice hit noises for other materials
		let dieMaterials = {
			coin: 6,
			metal: 12,
			plastic: 15,
			wood: 12
		}

		const hassound_dieMaterial = this.colorData.texture.material.match(/wood|metal/g)

		this.sound_dieMaterial = hassound_dieMaterial ? this.colorData.texture.material : "plastic"
		
		if(!this.sounds_table.hasOwnProperty(this.surface)){
			this.sounds_table[this.surface] = [];
			let numsounds = surfaces[this.surface]
			for (let s=1; s <= numsounds; ++s) {
				const clip = await this.loadAudio(this.assetPath + 'sounds/surfaces/surface_'+this.surface+s+'.mp3')
				this.sounds_table[this.surface].push(clip);
			}
		}
		// load the coin sounds for all sets
		if(!this.sounds_dice.hasOwnProperty('coin')){
			this.sounds_dice['coin'] = []
			let numsounds = dieMaterials['coin']
			for (let s=1; s <= numsounds; ++s) {
				const clip = await this.loadAudio(this.assetPath + 'sounds/dicehit/dicehit_coin'+s+'.mp3')
				this.sounds_dice['coin'].push(clip);
			}
		}
		if(!this.sounds_dice.hasOwnProperty(this.sound_dieMaterial)){
			this.sounds_dice[this.sound_dieMaterial] = []
			let numsounds = dieMaterials[this.sound_dieMaterial]
			for (let s=1; s <= numsounds; ++s) {
				const clip = await this.loadAudio(this.assetPath + 'sounds/dicehit/dicehit_'+this.sound_dieMaterial+s+'.mp3')
				this.sounds_dice[this.sound_dieMaterial].push(clip);
			}
		}
	}

	loadAudio(src){
		return new Promise((resolve, reject) => {
			let audio = new Audio()
			audio.oncanplaythrough = () => resolve(audio)
			audio.crossOrigin = "anonymous";
			audio.src = src
			audio.onerror = (error) => reject(error)
		}).catch(e => {
			console.error("Unable to load audio")
		})
	}

	async updateConfig(options = {}){
		Object.assign(this,options)
		// Only explicitly supplied theme fields trigger a reload. This preserves
		// a custom finish during unrelated updates and accepts null/empty resets.
		if ('theme_customColorset' in options) {
			this.theme_customColorset = options.theme_customColorset || null
		}
		if ('theme_colorset' in options || 'theme_texture' in options || 'theme_material' in options || 'theme_customColorset' in options){
			await this.loadTheme({
				colorset: this.theme_colorset,
				texture: this.theme_texture,
				material: this.theme_material
			})
		}

		if ('edge_roundness' in options) {
			// Applies to dice thrown from now on.
			this.DiceFactory.setEdgeRoundness(this.edge_roundness)
		}
		if ('normal_maps' in options) {
			this.DiceFactory.normalMaps = this.normal_maps !== false
		}
		if ('material_tuning' in options) {
			// Applies at once, also to dice already on the table.
			this.DiceFactory.setMaterialTuning(this.material_tuning)
			for (const dicemesh of this.diceList) {
				for (const material of [].concat(dicemesh.material)) this.DiceFactory.applyMaterialTuning(material)
			}
			if (this.renderer && this.camera) this.render()
		}
		if ('shadows' in options) {
			this.setShadows(options.shadows)
		}
		if (this.renderer && LIGHT_KEYS.some(key => key in options)) {
			this.setupLighting()
			this.render()
		}

		// Match initialize(): callers can await the impact clips being ready.
		if (options.sounds) {
			await this.loadSounds()
		}
	}

	setDimensions(dimensions) {
		this.display.currentWidth = this.container.clientWidth / 2;
		this.display.currentHeight = this.container.clientHeight / 2;
		if (dimensions) {
			this.display.containerWidth = dimensions.x;
			this.display.containerHeight = dimensions.y;
		} else {
			this.display.containerWidth = this.display.currentWidth;
			this.display.containerHeight = this.display.currentHeight;
		}
		this.display.aspect = Math.min(this.display.currentWidth / this.display.containerWidth, this.display.currentHeight / this.display.containerHeight);
		this.display.scale = Math.sqrt(this.display.containerWidth * this.display.containerWidth + this.display.containerHeight * this.display.containerHeight) / 13;

		this.makeWorldBox()

		this.renderer.setSize(this.display.currentWidth * 2, this.display.currentHeight * 2);

		this.cameraHeight.max = this.display.currentHeight / this.display.aspect / Math.tan(10 * Math.PI / 180);

		this.cameraHeight.medium = this.cameraHeight.max / 1.5;
		this.cameraHeight.far = this.cameraHeight.max;
		this.cameraHeight.close = this.cameraHeight.max / 2;

		if (this.camera) this.scene.remove(this.camera);
		this.camera = new THREE.PerspectiveCamera(20, this.display.currentWidth / this.display.currentHeight, 1, this.cameraHeight.max * 1.3);

		switch (this.animstate) {
			case 'selector':
				this.camera.position.z = this.selector.dice.length > 9 ? this.cameraHeight.far : (this.selector.dice.length < 6 ? this.cameraHeight.close : this.cameraHeight.medium);
				break;
			case 'throw': case 'afterthrow': default: this.camera.position.z = this.cameraHeight.far;

		}

		this.camera.lookAt(new THREE.Vector3(0,0,0));
		
		if (this.desk) {
			this.scene.remove(this.desk);
			this.desk.geometry.dispose();
			this.desk.material.dispose();
		}
		this.desk = new THREE.Mesh(new THREE.PlaneGeometry(this.display.containerWidth * 6, this.display.containerHeight * 6, 1, 1), makeTableShadowMaterial());
		this.desk.receiveShadow = this.shadows;
		this.scene.add(this.desk);

		this.setupLighting();

		this.render();
	}

	resizeWorld(){
		const resize = () => {
			const canvas = this.renderer.domElement;
			const width = this.container.clientWidth;
			const height = this.container.clientHeight;
			const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
			const ratioChanged = this.renderer.getPixelRatio() !== pixelRatio;
			if (ratioChanged) this.renderer.setPixelRatio(pixelRatio);
			const needResize = ratioChanged || canvas.width !== Math.floor(width * pixelRatio) || canvas.height !== Math.floor(height * pixelRatio);
			if (width > 0 && height > 0 && needResize) {
				this.setDimensions(new THREE.Vector2(this.container.clientWidth, this.container.clientHeight))
			}
			return needResize;
		}
		this.resizeHandler = debounce(resize)
		window.addEventListener("resize", this.resizeHandler)
	}

	vectorRand({x, y}) {
		let angle = Math.random() * Math.PI / 5 - Math.PI / 5 / 2;
		let vec = {
			x: x * Math.cos(angle) - y * Math.sin(angle),
			y: x * Math.sin(angle) + y * Math.cos(angle)
		};
		if (vec.x == 0) vec.x = 0.01;
		if (vec.y == 0) vec.y = 0.01;
		return vec;
	}

	//returns an array of vectordata objects
	getNotationVectors(notation, vector, boost, dist){

		let notationVectors = new DiceNotation(notation);

		for (let i in notationVectors.set) {

			const diceobj = this.DiceFactory.get(notationVectors.set[i].type);
			let numdice = notationVectors.set[i].num;
			let operator = notationVectors.set[i].op;
			let sid = notationVectors.set[i].sid;
			let gid = notationVectors.set[i].gid;
			let glvl = notationVectors.set[i].glvl;
			let func = notationVectors.set[i].func;
			let args = notationVectors.set[i].args;

			for(let k = 0; k < numdice; k++){

				let vec = this.vectorRand(vector);

				vec.x /= dist;
				vec.y /= dist;

				let pos = {
					x: this.display.containerWidth * (vec.x > 0 ? -1 : 1) * 0.9,
					y: this.display.containerHeight * (vec.y > 0 ? -1 : 1) * 0.9,
					z: Math.random() * 200 + 200
				};

				let projector = Math.abs(vec.x / vec.y);
				if (projector > 1.0) pos.y /= projector; else pos.x *= projector;

				let velvec = this.vectorRand(vector);
				velvec.x /= dist;
				velvec.y /= dist;
				let velocity, angle, axis;

				if (diceobj.shape != "d2") {

					velocity = { 
						x: velvec.x * boost, 
						y: velvec.y * boost, 
						z: -10
					};

					angle = {
						x: -(Math.random() * vec.y * 5 + diceobj.inertia * vec.y),
						y: Math.random() * vec.x * 5 + diceobj.inertia * vec.x,
						z: 0
					};

					axis = { 
						x: Math.random(), 
						y: Math.random(), 
						z: Math.random(), 
						a: Math.random()
					};
				} else {
					//coin flip
					velocity = { 
						x: velvec.x * boost / 10, 
						y: velvec.y * boost / 10, 
						z: 3000
					};

					angle = {
						x: 12 * diceobj.inertia,//-(Math.random() * velvec.y * 50 + diceobj.inertia * velvec.y ) ,
						y: 1 * diceobj.inertia,//Math.random() * velvec.x * 50 + diceobj.inertia * velvec.x ,
						z: 0
					};

					axis = { 
						x: 1,//Math.random(), 
						y: 1,//Math.random(), 
						z: Math.random(), 
						a: Math.random()
					};
				}

				notationVectors.vectors.push({ 
					index: this.dieIndex++,
					type: diceobj.type, 
					op: operator,
					sid: sid,  
					gid: gid, 
					glvl: glvl,
					func: func, 
					args: args, 
					pos: pos, 
					velocity: velocity, 
					angle: angle, 
					axis: axis
				});
			}            
		}

		return notationVectors;
	}

	// swaps dice faces to match desired result
	swapDiceFace(dicemesh, result){
		const diceobj = this.DiceFactory.get(dicemesh.notation.type);

		// flag this result as forced
		dicemesh.resultReason = 'forced'

		if (diceobj.shape == 'd4') {
			this.swapDiceFace_D4(dicemesh, result);
			return;
		}

		let values = diceobj.values;
		let value = parseInt(dicemesh.getLastValue().value);
		result = parseInt(result);
		
		if (dicemesh.notation.type == 'd10' && value == 0) value = 10;
		if (dicemesh.notation.type == 'd100' && value == 0) value = 100;
		if (dicemesh.notation.type == 'd100' && (value > 0 && value < 10)) value *= 10;

		if (dicemesh.notation.type == 'd10' && result == 0) result = 10;
		if (dicemesh.notation.type == 'd100' && result == 0) result = 100;
		if (dicemesh.notation.type == 'd100' && (result > 0 && result < 10)) result *= 10;

		let valueindex = diceobj.values.indexOf(value);
		let resultindex = diceobj.values.indexOf(result);

		if (valueindex < 0 || resultindex < 0) return;
		if (valueindex == resultindex) return;

		// find material index for corresponding value -> face and swap them
		// must clone the geom before modifying it
		let geom = cloneDieGeometry(dicemesh.geometry);
		const faces = dieFaces(geom);

		// find list of faces that use the matching material index for the given value/result
		let geomindex_value = [];
		let geomindex_result = [];

		// it's magic but not really
		// the mesh's materials start at index 2
		let magic = 2;
		// except on d10 meshes
		if (diceobj.shape == 'd10') magic = 1;

		let material_value, material_result = (resultindex+magic);

		//and D2 meshes have a lot more faces
		if(diceobj.shape != "d2"){
			material_value = (valueindex+magic);
			material_result = (resultindex+magic);
		} else {
			material_value = valueindex+1;
			material_result = resultindex+1;
		}

		//and probably some third rule eventually...

		// let normals = geom.getAttribute('normal').array;
		for (var i = 0, l = faces.length; i < l; ++i) {
			const face = faces[i];
			const matindex = face.materialIndex;

			if (matindex == material_value) {
				geomindex_value.push(i);
				continue;
			}
			if (matindex == material_result) {
				geomindex_result.push(i);
				continue;
			}
		}

		if (geomindex_value.length <= 0 || geomindex_result.length <= 0) return;

		//swap the materials
		for(let i = 0, l = geomindex_result.length; i < l; i++) {
			faces[geomindex_result[i]].materialIndex = material_value;
		}

		for(let i = 0, l = geomindex_value.length; i < l; i++) {
			faces[geomindex_value[i]].materialIndex = material_result;
		}

		dicemesh.geometry = mergeFaceGroups(geom);
		dicemesh.result = [];
	}

	swapDiceFace_D4(dicemesh, result) {
		const diceobj = this.DiceFactory.get(dicemesh.notation.type);
		let value = parseInt(dicemesh.getLastValue().value);
		result = parseInt(result);

		if (!(value >= 1 && value <= 4)) return;

		let num = result - value;
		let geom = cloneDieGeometry(dicemesh.geometry);
		const faces = dieFaces(geom);

		for (let i = 0, l = faces.length; i < l; ++i) {
			const face = faces[i];
			let matindex = face.materialIndex;
			if (matindex == 0) continue;
        
			matindex += num - 1;

			while (matindex > 4) matindex -= 4;
			while (matindex < 1) matindex += 4;

			face.materialIndex = matindex + 1;
		}
		if (num != 0) {
			if (num < 0) num += 4;
			dicemesh.material = this.DiceFactory.createMaterials(diceobj, 0, 0, false, num);
		}

		dicemesh.geometry = mergeFaceGroups(geom);
	}

	//spawns one dicemesh object from a single vectordata object
	spawnDice(vectordata, reset = false) {
		const {pos, axis, angle, velocity} = vectordata
		let dicemesh
		
		if(!reset) {
			dicemesh = this.DiceFactory.create(vectordata.type, this.colorData);
			if(!dicemesh) return;
			dicemesh.notation = vectordata;
			dicemesh.result = [];
			dicemesh.stopped = 0;
			dicemesh.castShadow = this.shadows;
			dicemesh.receiveShadow = this.shadows;
			this.scene.add(dicemesh);
			this.addContactShadow(dicemesh);
			this.diceList.push(dicemesh);
		} else {
			dicemesh = reset
			// dicemesh.result = [];
			dicemesh.stopped = 0;
			this.world.removeBody(dicemesh.body);
		}

		dicemesh.body = new CANNON.Body({allowSleep: true, sleepSpeedLimit: 75, sleepTimeLimit:0.9, mass: dicemesh.mass, shape: dicemesh.geometry.cannon_shape, material: this.dice_body_material});
		dicemesh.body.type = CANNON.Body.DYNAMIC;
		dicemesh.body.position.set(pos.x, pos.y, pos.z);
		dicemesh.body.quaternion.setFromAxisAngle(new CANNON.Vec3(axis.x, axis.y, axis.z), axis.a * Math.PI * 2);
		dicemesh.body.angularVelocity.set(angle.x, angle.y, angle.z);
		dicemesh.body.velocity.set(velocity.x, velocity.y, velocity.z);
		dicemesh.body.linearDamping = 0.1;
		dicemesh.body.angularDamping = 0.1;
		dicemesh.body.diceShape = dicemesh.shape;
		dicemesh.body.sleepState = 0;

		dicemesh.body.addEventListener('collide', this.eventCollide.bind(this));

		this.world.addBody(dicemesh.body);
	}

	eventCollide({body, target}) {

		// collision events happen simultaneously for both colliding bodies
		// all this sanity checking helps limits sounds being played

		// don't play sounds if we're simulating
		if (this.animstate == 'simulate') return;
		if (!this.sounds || !body) return;

		// let volume = parseInt(window.DiceFavorites.settings.volume.value) || 0;
		if (this.volume <= 0) return;

		let now = Date.now();
		let currentSoundType = (body.mass > 0) ? 'dice' : 'table';

		// the idea here is that a dice clack should never be skipped in favor of a table sound
		// if ((don't play sounds if we played one this world step, or there hasn't been enough delay) AND 'this sound IS NOT a dice clack') then 'skip it'
		if ((this.lastSoundStep == body.world.stepnumber || this.lastSound > now) && currentSoundType != 'dice') return;

		// also skip if it's too early and both last sound and this sound are the same
		if ((this.lastSoundStep == body.world.stepnumber || this.lastSound > now) && currentSoundType == 'dice' && this.lastSoundType == 'dice') return;

		if (body.mass > 0) { // dice to dice collision

			let speed = body.velocity.length();
			// also don't bother playing at low speeds
			if (speed < 250) return;

			let sound;

			// Sound banks may still be loading after a runtime configuration update.
			if(body.diceShape === "d2") {
				if (!this.sounds_dice['coin']?.length) return;
				sound = this.sounds_dice['coin'][Math.floor(Math.random() * this.sounds_dice['coin'].length)];
			}
			else {
				if (!this.sounds_dice[this.sound_dieMaterial]?.length) return;
				sound = this.sounds_dice[this.sound_dieMaterial][Math.floor(Math.random() * this.sounds_dice[this.sound_dieMaterial].length)];
			}
			if(sound){
				sound.volume = Math.min(speed / 8000, this.volume/100)
				sound.play().catch(error => {});
			}
			// if (isPlaying !== undefined) {
			// 	isPlaying.then(() => {
			// 		// Autoplay started!
			// 	}).catch(error => {
			// 		// Autoplay was prevented.
			// 		// console.warn('Sounds muted by autoplay')
			// 	});
			// }
			this.lastSoundType = 'dice';


		} else { // dice to table collision
			let speed = target.velocity.length();
			// also don't bother playing at low speeds
			if (speed < 250) return;

			let surface = this.surface;

			let soundlist = this.sounds_table[surface];
			if (!soundlist?.length) return;
			let sound = soundlist[Math.floor(Math.random() * soundlist.length)];
			if(sound){
				sound.volume = Math.min(speed / 8000, this.volume/100)
				sound.play().catch(error => {});
			}
			// if (isPlaying !== undefined) {
			// 	isPlaying.then(() => {
			// 		// Autoplay started!
			// 	}).catch(error => {
			// 		// Autoplay was prevented.
			// 		// console.warn('Sounds muted by autoplay')
			// 	});
			// }
			this.lastSoundType = 'table';
		}

		this.lastSoundStep = body.world.stepnumber;
		this.lastSound = now + this.soundDelay;
	}

	checkForRethrow(dicemesh) {
		// all dice in a set/dice group will have the same function and arguments due to sorting beforehand
		// this means the list passed in is the set of dice that need to be affected by this function
		let diceFunc = (dicemesh.notation.func) ? dicemesh.notation.func.toLowerCase() : '';
		// let funcdata = this.DiceFunctions.rethrowFunctions[diceFunc];
		let funcdata

		let reroll = false;
			
		if (diceFunc != '' && funcdata && funcdata.method) {
			diceFunc = dicemesh.notation.func.toLowerCase();
			let diceFuncArgs = dicemesh.notation.args || '';
			reroll = funcdata.method(dicemesh, diceFuncArgs);
		}

		return reroll;
	}

	throwFinished() {
		const forcedFinish = this.iteration > this.iterationLimit

		// cycle through diceList and if any dice are still awake then return false
		for (let i=0, len=this.diceList.length; i < len; ++i) {
			const dicemesh = this.diceList[i];
			const sleepState = CANNON.Body.SLEEPING

			if (dicemesh.body.sleepState < sleepState && !forcedFinish) {
				return false;
			}

			if (dicemesh.body.sleepState == sleepState || forcedFinish) {
				if(dicemesh.body.type === CANNON.Body.KINEMATIC){
					continue
				}

				let rethrow = false;

				//check for forced roll
				if (dicemesh.result.length == 0) {
					dicemesh.storeRolledValue(dicemesh.resultReason);
					rethrow = this.checkForRethrow(dicemesh);
				} else if (dicemesh.result.length > 0 && dicemesh.rerolling) {
					dicemesh.rerolling = false;
					dicemesh.storeRolledValue('reroll');
					rethrow = this.checkForRethrow(dicemesh);
				}

				if (rethrow) {
					dicemesh.rerolls += 1;
					dicemesh.rerolling = true;
					dicemesh.body.wakeUp();
					dicemesh.body.type = CANNON.Body.DYNAMIC;
					dicemesh.body.angularVelocity = new CANNON.Vec3(25, 25, 25);
					dicemesh.body.velocity = new CANNON.Vec3(0, 0, 3000);
					return false;
				}

				dicemesh.rerolling = false;
				dicemesh.body.type = CANNON.Body.KINEMATIC;
				
			}
		}
		return true;
	}

	simulateThrow() {
		this.animstate = 'simulate';
		this.iteration = 0;
		this.rolling = true;
		while (!this.throwFinished(true)) {
			++this.iteration;
			this.world.step(this.framerate);
		}
	}

	animateThrow(threadid, callback){
		this.animstate = 'throw';
		let time = Date.now();
		this.last_time = this.last_time || time - (this.framerate*1000);
		const speed = Math.max(0.1, Number(this.roll_speed) || 1);
		let time_diff = (time - this.last_time) / 1000;
		let neededSteps = Math.floor(time_diff * speed / this.framerate);

		// this.container.style.opacity = '1';

		for(let i = 0; i < neededSteps; i++) {
			++this.iteration;
			this.world.step(this.framerate);
			++this.steps;
			// Match simulateThrow() at every fixed physics step. A slow display
			// frame must not change sleep transitions or run beyond its result.
			if (this.throwFinished()) break;
		}

		// update physics interactions visually
		for (let i in this.scene.children) {
			let interact = this.scene.children[i];
			if (interact.body != undefined) {
				interact.position.copy(interact.body.position);
				interact.quaternion.copy(interact.body.quaternion);
			}
		}

		this.render();
		this.last_time = this.last_time + neededSteps*this.framerate*1000/speed;


		// roll finished
		if (this.running == threadid && this.throwFinished()) {
			this.running = false;
			this.rolling = false;
			if(callback) callback.call(this, this.notationVectors);
			
			this.running = Date.now();
			this.animateAfterThrow(this.running);
			return;
		}

		// roll not finished, keep animating
		if (this.running == threadid) {
			((animateCallback, tid, at, aftercall, vecs) => {
				if (!at && time_diff < this.framerate) {
					setTimeout(() => { requestAnimationFrame(() => { animateCallback.call(this, tid, aftercall, vecs); }) }, (this.framerate - time_diff) * 1000);
				} else {
					requestAnimationFrame(() => { animateCallback.call(this, tid, aftercall, vecs); });
				}
			}).bind(this)(this.animateThrow, threadid, this.adaptive_timestep, callback);
		}
	}

	animateAfterThrow(threadid) {
		this.animstate = 'afterthrow';
		let time = Date.now();
		let time_diff = (time - this.last_time) / 1000;
		if (time_diff > 3) time_diff = this.framerate;

		this.running = false;
		this.last_time = time;
		this.render();
		if (this.running == threadid) {
			((animateCallback, tid, at) => {
				if (!at && time_diff < this.framerate) {
					setTimeout(() => { requestAnimationFrame(() => { animateCallback.call(this, tid); }) }, (this.framerate - time_diff) * 1000);
				} else {
					requestAnimationFrame(() => { animateCallback.call(this, tid); });
				}
			}).bind(this)(this.animateAfterThrow, threadid, this.adaptive_timestep);
		}
	}

	startClickThrow(notation) {
		// if (this.rolling) return;
		if(this.rolling) {
			this.clearDice();
			this.rolling = false
		}

		let vector = { x: (Math.random() * 2 - 0.5) * this.display.currentWidth, y: -(Math.random() * 2 - 0.5) * this.display.currentHeight };
		let dist = Math.sqrt(vector.x * vector.x + vector.y * vector.y) + 100;
		let boost = (Math.random() + 3) * dist * this.strength;

		const notationVectors = this.getNotationVectors(notation, vector, boost, dist);

		return notationVectors
	}

	clearDice() {
		this.running = false;
		let dice;
		while (dice = this.diceList.pop()) {
			this.scene.remove(dice); 
			this.removeContactShadow(dice);
			this.releaseDieGeometry(dice);
			if (dice.body) this.world.removeBody(dice.body);
		}
		this.render();

		setTimeout(() => { this.render(); }, 100);
	}

	getDiceResults(id){
		if(id !== undefined){
			return {
				type: this.diceList[id].shape,
				sides: parseInt(this.diceList[id].shape.substring(1)),
				id,
				...this.diceList[id].result.at(-1)
			}
		}
		let counter = 0
		const modifier = this.notationVectors.constant ? parseInt(`${this.notationVectors.op}${this.notationVectors.constant}`) : 0
		let rollTotal = modifier
		const result = {
			notation: this.notationVectors.notation,
			sets: this.notationVectors.set.map(set => {
				const endCount = counter + set.num - 1
				let setTotal = 0
				const rolls = []
				for (let index = counter; index <= endCount; index++) {
					if(this.diceList[counter].result.at(-1).reason === "remove") {
						counter++
						continue
					}
					rolls.push({
						type: set.type,
						sides: parseInt(set.type.substring(1)),
						id: counter,
						...this.diceList[counter].result.at(-1)
					})
					setTotal += this.diceList[counter].result.at(-1).value
					counter++
				}
				const returnSet = {
					num: set.num,
					type: set.type,
					sides: parseInt(set.type.substring(1)),
					rolls,
					total: setTotal,
				}
				rollTotal += setTotal
				return returnSet
			}),
			modifier,
			total: rollTotal
		}
		return result
	}

	// Place settled dice deterministically on the table without physics simulation.
	place(placements = []) {
		this.clearDice();
		if (!Array.isArray(placements) || placements.length === 0) {
			this.rolling = false;
			this.running = false;
			this.animstate = 'afterthrow';
			if (this.renderer && this.camera) this.render();
			return [];
		}

		const width = this.display.containerWidth || 1;
		const height = this.display.containerHeight || 1;
		const zUp = new THREE.Vector3(0, 0, 1);
		const xAxis = new THREE.Vector3(1, 0, 0);
		const placedVectors = [];
		const sets = [];

		for (const spec of placements) {
			const type = spec?.type || 'd20';
			const diceobj = this.DiceFactory.get(type);
			const dicemesh = this.DiceFactory.create(type, this.colorData);
			if (!diceobj || !dicemesh) continue;

			const geom = dicemesh.geometry;
			const targetUp = new THREE.Vector3(0, 0, diceobj.shape === 'd4' ? -1 : 1);
			let targetMaterialIndex = null;

			if (spec?.value !== undefined && spec?.value !== null) {
				let desired = parseInt(spec.value, 10);
				if (type === 'd10' && desired === 0) desired = 10;
				if (type === 'd100' && desired === 0) desired = 100;
				if (type === 'd100' && desired > 0 && desired < 10) desired *= 10;

				if (diceobj.shape === 'd4') {
					targetMaterialIndex = desired;
				} else {
					const valueIndex = diceobj.values.indexOf(desired);
					if (valueIndex >= 0) {
						const magic = diceobj.shape === 'd2' || diceobj.shape === 'd10' ? 1 : 2;
						targetMaterialIndex = valueIndex + magic;
					}
				}
			}

			let faceGroup =
				targetMaterialIndex !== null
					? dieFaces(geom).find((group) => group.materialIndex === targetMaterialIndex)
					: null;
			if (!faceGroup) {
				faceGroup = dieFaces(geom).find((group) => group.materialIndex > 0) || dieFaces(geom)[0];
			}

			const normalsAttr = geom.getAttribute('normal');
			const posAttr = geom.getAttribute('position');
			const uvAttr = geom.getAttribute('uv');

			const qAlign = new THREE.Quaternion();
			if (faceGroup && normalsAttr) {
				const i0 = faceGroup.start;
				const faceNormal = new THREE.Vector3(
					normalsAttr.getX(i0),
					normalsAttr.getY(i0),
					normalsAttr.getZ(i0),
				).normalize();
				const dot = faceNormal.dot(targetUp);
				if (dot < -1 + 1e-6) {
					qAlign.setFromAxisAngle(xAxis, Math.PI);
				} else if (dot < 1 - 1e-6) {
					qAlign.setFromUnitVectors(faceNormal, targetUp);
				}

				if (uvAttr && posAttr && faceGroup.count >= 3) {
					const p0 = new THREE.Vector3().fromBufferAttribute(posAttr, i0);
					const p1 = new THREE.Vector3().fromBufferAttribute(posAttr, i0 + 1);
					const p2 = new THREE.Vector3().fromBufferAttribute(posAttr, i0 + 2);
					const e1 = p1.sub(p0);
					const e2 = p2.sub(p0);
					const du1 = uvAttr.getX(i0 + 1) - uvAttr.getX(i0);
					const dv1 = uvAttr.getY(i0 + 1) - uvAttr.getY(i0);
					const du2 = uvAttr.getX(i0 + 2) - uvAttr.getX(i0);
					const dv2 = uvAttr.getY(i0 + 2) - uvAttr.getY(i0);
					const det = du1 * dv2 - du2 * dv1;
					if (Math.abs(det) > 1e-8) {
						const bitangent = e2.multiplyScalar(du1).sub(e1.multiplyScalar(du2)).divideScalar(det);
						const worldBitangent = bitangent.applyQuaternion(qAlign);
						worldBitangent.z = 0;
						if (worldBitangent.lengthSq() > 1e-8) {
							const uprightAngle = Math.atan2(worldBitangent.x, worldBitangent.y);
							const qUpright = new THREE.Quaternion().setFromAxisAngle(zUp, uprightAngle);
							qAlign.premultiply(qUpright);
						}
					}
				}
			}

			const qSpin = new THREE.Quaternion().setFromAxisAngle(
				zUp,
				-THREE.MathUtils.degToRad(Number(spec?.rotation) || 0),
			);
			const quat = qSpin.multiply(qAlign);

			let minZ = Infinity;
			if (posAttr) {
				const vertex = new THREE.Vector3();
				for (let i = 0; i < posAttr.count; i++) {
					vertex.fromBufferAttribute(posAttr, i).applyQuaternion(quat);
					if (vertex.z < minZ) minZ = vertex.z;
				}
			}
			const posZ = Number.isFinite(minZ) ? -minZ : 0;
			const posX = THREE.MathUtils.clamp(Number(spec?.x) || 0, -0.9, 0.9) * width;
			const posY = THREE.MathUtils.clamp(Number(spec?.y) || 0, -0.9, 0.9) * height;

			const notationEntry = {
				index: this.dieIndex++,
				type: diceobj.type,
				op: '',
				sid: 0,
				gid: 0,
				glvl: 0,
				func: '',
				args: '',
			};
			dicemesh.notation = notationEntry;
			dicemesh.result = [];
			dicemesh.stopped = 0;
			dicemesh.resultReason = 'placed';
			dicemesh.castShadow = this.shadows;
			dicemesh.receiveShadow = this.shadows;

			const body = new CANNON.Body({
				allowSleep: true,
				mass: dicemesh.mass,
				shape: geom.cannon_shape,
				material: this.dice_body_material,
			});
			body.type = CANNON.Body.KINEMATIC;
			body.position.set(posX, posY, posZ);
			body.quaternion.set(quat.x, quat.y, quat.z, quat.w);
			body.diceShape = dicemesh.shape;
			body.sleep();
			this.world.addBody(body);

			dicemesh.body = body;
			dicemesh.position.set(posX, posY, posZ);
			dicemesh.quaternion.copy(quat);
			dicemesh.storeRolledValue('placed');

			this.scene.add(dicemesh);
			this.addContactShadow(dicemesh);
			this.diceList.push(dicemesh);
			placedVectors.push(notationEntry);

			const prevSet = sets[sets.length - 1];
			if (prevSet && prevSet.type === diceobj.type) {
				prevSet.num += 1;
			} else {
				sets.push({
					num: 1,
					type: diceobj.type,
					op: '',
					sid: sets.length,
					gid: 0,
					glvl: 0,
					func: '',
					args: '',
				});
			}
		}

		this.notationVectors = {
			notation: sets.map((set) => `${set.num}${set.type}`).join('+'),
			op: '',
			constant: 0,
			set: sets,
			totalDice: placedVectors.length,
			vectors: placedVectors,
		};

		this.rolling = false;
		this.running = false;
		this.animstate = 'afterthrow';
		if (this.renderer && this.camera) this.render();

		return this.diceList.map((_, id) => this.getDiceResults(id));
	}

	async roll(notationSting, options = {}){
		this.notationVectors = this.startClickThrow(notationSting)
		if(this.notationVectors){
			// const DL = this.diceList
			return new Promise((resolve,reject) => {
				this.rollDice(() => {
					const results = this.getDiceResults()
	
					// setting up a couple of ways to consume the final results
					// call onRollComplete 
					this.onRollComplete(results)
	
					// dispatch an event with the results object for other UI elements to listen for
					const event = new CustomEvent('rollComplete', {detail: results})
					document.dispatchEvent(event)
	
					resolve(results)
				}, options)
			})
		}
	}

	async reroll(diceIdArray) {
		this.rolling = true;
		this.running = Date.now();
		this.iteration = 0;
		this.last_time = 0; // fix the animation: starts from the beginning
		return new Promise((resolve,reject) => {
			diceIdArray.forEach(dieId => {
				const dicemesh = this.diceList[dieId]
				dicemesh.rerolls += 1;
				dicemesh.rerolling = true;
				dicemesh.body.wakeUp();
				dicemesh.body.type = CANNON.Body.DYNAMIC;
				dicemesh.body.angularVelocity = new CANNON.Vec3(25, 25, 25);
				dicemesh.body.velocity = new CANNON.Vec3(0, 0, 3000);
			})
			this.animateThrow(this.running, () => {
				const results = diceIdArray.map(dieId => this.getDiceResults(dieId))

				this.onRerollComplete(results)
				
				// dispatch an event with the results object for other UI elements to listen for
				const event = new CustomEvent('rerollComplete', {detail: results})
				document.dispatchEvent(event)

				resolve(results)
			})
		})
	}

	async add(notationSting){
		let dieCount = this.diceList.length
		if(!dieCount) return this.roll(notationSting)

		let addNotationVectors = this.startClickThrow(notationSting)
		let diceIdArray = []

		for (let i=0, len=addNotationVectors.vectors.length; i < len; ++i) {
			this.spawnDice(addNotationVectors.vectors[i]);
		}

		this.simulateThrow();
		this.steps = 0;
		this.iteration = 0;

		//reset dice vectors - for just the dice added
		for (let i=0, len=addNotationVectors.vectors.length; i < len; ++i) {
			const index = dieCount + i
			if (!this.diceList[index]) continue;

			//reset dice vectors
			this.spawnDice(addNotationVectors.vectors[i], this.diceList[index]);
			diceIdArray.push(index)
		}

		//check forced results, fix dice faces if necessary
		if (addNotationVectors.result && addNotationVectors.result.length > 0) {
			for (let i=0;i<addNotationVectors.result.length;i++) {
				const index = dieCount + i
				let dicemesh = this.diceList[index];
				if (!dicemesh) continue;
				if (dicemesh.getLastValue().value == addNotationVectors.result[i]) continue;
				this.swapDiceFace(dicemesh, addNotationVectors.result[i]);
			}
		}
		


		// let our vectors combine
		this.notationVectors = DiceNotation.mergeNotation(this.notationVectors, addNotationVectors)

		return new Promise((resolve,reject) => {
			const callback = () => {
				const results = diceIdArray.map(dieId => this.getDiceResults(dieId))
	
				// setting up a couple of ways to consume the dice added results
				// call onAddDiceComplete 
				this.onAddDiceComplete(results)
	
				// dispatch an event with the results object for other UI elements to listen for
				const event = new CustomEvent('addDiceComplete', {detail: results})
				document.dispatchEvent(event)
	
				resolve(results)
			}

			// animate the previously simulated roll
			this.rolling = true;
			this.running = Date.now();
			this.last_time = 0;
			this.animateThrow(this.running, callback);
		})
	}

	async remove(diceIdArray){
		
		return new Promise((resolve,reject) => {
			const results = []
			diceIdArray.forEach(dieId => {
				const mesh = this.diceList[dieId]
				if (mesh.body) this.world.removeBody(mesh.body);
				this.scene.remove(mesh);
				this.removeContactShadow(mesh);
				this.releaseDieGeometry(mesh);
				mesh.storeRolledValue('remove');
				results.push(this.getDiceResults(dieId))
			})

			this.render();

			this.onRemoveDiceComplete(results)

			// dispatch an event with the results object for other UI elements to listen for
			const event = new CustomEvent('removeDiceComplete', {detail: results})
			document.dispatchEvent(event)

			resolve(results)

		})
	}

	rollDice(callback, { instant = false } = {}){

		if (this.notationVectors.error) {
			callback.call(this);
			return;
		}

		// this.camera.position.z = this.cameraHeight.far;
		this.clearDice();

		for (let i=0, len=this.notationVectors.vectors.length; i < len; ++i) {
			this.spawnDice(this.notationVectors.vectors[i]);
		}
		this.simulateThrow();
		this.steps = 0;
		this.iteration = 0;

		if (instant) {
			for (let i = 0, len = this.diceList.length; i < len; ++i) {
				const dicemesh = this.diceList[i];
				if (!dicemesh || !dicemesh.body) continue;
				dicemesh.position.copy(dicemesh.body.position);
				dicemesh.quaternion.copy(dicemesh.body.quaternion);
			}

			if (this.notationVectors.result && this.notationVectors.result.length > 0) {
				for (let i = 0; i < this.notationVectors.result.length; i++) {
					const dicemesh = this.diceList[i];
					if (!dicemesh) continue;
					if (dicemesh.getLastValue().value == this.notationVectors.result[i]) continue;
					this.swapDiceFace(dicemesh, this.notationVectors.result[i]);
					dicemesh.result = [];
					dicemesh.storeRolledValue('forced');
				}
			}

			this.rolling = false;
			this.running = false;
			this.animstate = 'afterthrow';
			if (this.renderer && this.camera) this.render();
			callback.call(this, this.notationVectors);
			return;
		}

		for (let i=0, len=this.diceList.length; i < len; ++i) {
			if (!this.diceList[i]) continue;
			
			//reset dice vectors
			this.spawnDice(this.notationVectors.vectors[i],this.diceList[i]);
		}
		
		//check forced results, fix dice faces if necessary
		if (this.notationVectors.result && this.notationVectors.result.length > 0) {
			for (let i=0;i<this.notationVectors.result.length;i++) {
				let dicemesh = this.diceList[i];
				if (!dicemesh) continue;
				if (dicemesh.getLastValue().value == this.notationVectors.result[i]) continue;
				this.swapDiceFace(dicemesh, this.notationVectors.result[i]);
			}
		}

		// animate the previously simulated roll
		this.rolling = true;
		this.running = Date.now();
		this.last_time = 0;
		this.animateThrow(this.running, callback);

	}
}


export { DiceBox }
