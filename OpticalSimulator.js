/**
 * OpticalSimulator.js
 * Offline Optical Channel Simulator & Block-Size Sweep Optimizer.
 *
 * Simulates real-world display-to-camera degradations directly on RGBA pixel buffers:
 * - Perspective tilt / keystone distortion + hand-shake translation & rotation
 * - Optical defocus blur & directional motion blur
 * - Uneven illumination (vignetting + specular lamp glare + contrast compression)
 * - Camera sensor noise (ISO grain) + optional YUV 4:2:0 chroma subsampling blur
 *
 * Works identically in both browser ImageData canvases and Node.js unit tests (UMD).
 */
(function (globalScope) {
    'use strict';

    const PRESETS = {
        ideal: {
            id: 'ideal',
            label: '理想環境',
            blur: 0,
            tilt: 0,
            glare: 0,
            noise: 0,
            shake: 0,
            chromaSubsample: false
        },
        handheld: {
            id: 'handheld',
            label: '手持ち標準',
            blur: 0.9,
            tilt: 10,
            glare: 0.18,
            noise: 7,
            shake: 1.5,
            chromaSubsample: true
        },
        dim_room: {
            id: 'dim_room',
            label: '暗所ノイズ',
            blur: 1.1,
            tilt: 8,
            glare: 0.12,
            noise: 22,
            shake: 2.0,
            chromaSubsample: true
        },
        glare_angle: {
            id: 'glare_angle',
            label: '斜め+反射',
            blur: 1.0,
            tilt: 20,
            glare: 0.52,
            noise: 9,
            shake: 1.5,
            chromaSubsample: true
        },
        harsh_blur: {
            id: 'harsh_blur',
            label: 'ピンボケ過酷',
            blur: 2.3,
            tilt: 14,
            glare: 0.25,
            noise: 14,
            shake: 3.5,
            chromaSubsample: true
        }
    };

    function createPrng(seed) {
        let a = (seed >>> 0) || 0x12345678;
        return function () {
            a = (a + 0x6d2b79f5) >>> 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function clampByte(v) {
        return v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
    }

    /**
     * Step 1: Geometric projective tilt (keystone), slight rotation, and hand-shake shift
     * using bilinear interpolation.
     */
    function applyGeometricDistortion(src, width, height, params, rng) {
        const tiltDeg = Math.max(0, Math.min(35, Number(params.tilt) || 0));
        const shakePx = Math.max(0, Math.min(12, Number(params.shake) || 0));

        if (tiltDeg <= 0.1 && shakePx <= 0.1) {
            return new Uint8ClampedArray(src);
        }

        const dst = new Uint8ClampedArray(src.length);
        // Estimate outer border background color from corner pixel
        const bgR = src[0], bgG = src[1], bgB = src[2];

        const cx = width * 0.5;
        const cy = height * 0.5;

        // Randomize tilt direction slightly per frame for realistic hand movement
        const tiltRad = (tiltDeg * Math.PI) / 180;
        const angle = (rng() - 0.5) * Math.PI * 0.6;
        const tiltX = Math.sin(tiltRad) * Math.cos(angle) * 0.62;
        const tiltY = Math.sin(tiltRad) * Math.sin(angle) * 0.62;

        // Slight roll rotation proportional to tilt & hand shake
        const rollRad = ((rng() - 0.5) * (tiltDeg * 0.35 + shakePx * 1.4)) * (Math.PI / 180);
        const cosR = Math.cos(rollRad);
        const sinR = Math.sin(rollRad);

        // Shrink slightly so tilted corners remain inside frame without clipping finder patterns
        const fitScale = 1 + Math.abs(tiltX) * 0.42 + Math.abs(tiltY) * 0.42 + (shakePx / Math.max(100, width)) * 1.2;
        const shiftX = (rng() - 0.5) * shakePx * 2.0;
        const shiftY = (rng() - 0.5) * shakePx * 2.0;

        const invCx = 1 / Math.max(1, cx);
        const invCy = 1 / Math.max(1, cy);

        for (let y = 0; y < height; y++) {
            const ny = (y - cy + shiftY) * invCy;
            for (let x = 0; x < width; x++) {
                const nx = (x - cx + shiftX) * invCx;
                // Rotate in normalized coordinates
                const rx = (nx * cosR - ny * sinR) * fitScale;
                const ry = (nx * sinR + ny * cosR) * fitScale;

                // Perspective keystone division
                const denom = 1 + tiltX * rx + tiltY * ry;
                if (denom <= 0.15) {
                    const di = (y * width + x) * 4;
                    dst[di] = bgR; dst[di + 1] = bgG; dst[di + 2] = bgB; dst[di + 3] = 255;
                    continue;
                }
                const sx = (rx / denom) * cx + cx;
                const sy = (ry / denom) * cy + cy;

                const di = (y * width + x) * 4;
                if (sx < 0 || sy < 0 || sx >= width - 1 || sy >= height - 1) {
                    dst[di] = bgR;
                    dst[di + 1] = bgG;
                    dst[di + 2] = bgB;
                    dst[di + 3] = 255;
                    continue;
                }

                const x0 = sx | 0;
                const y0 = sy | 0;
                const fx = sx - x0;
                const fy = sy - y0;
                const ifx = 1 - fx;
                const ify = 1 - fy;

                const i00 = (y0 * width + x0) * 4;
                const i10 = i00 + 4;
                const i01 = i00 + width * 4;
                const i11 = i01 + 4;

                const w00 = ifx * ify;
                const w10 = fx * ify;
                const w01 = ifx * fy;
                const w11 = fx * fy;

                dst[di] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
                dst[di + 1] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
                dst[di + 2] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
                dst[di + 3] = 255;
            }
        }
        return dst;
    }

    /**
     * Step 2: Fast separable 2-pass blur (optical defocus + directional hand-shake motion blur).
     */
    function applySeparableBlur(rgba, width, height, radiusX, radiusY) {
        const rx = Math.max(0, Math.min(8, Number(radiusX) || 0));
        const ry = Math.max(0, Math.min(8, Number(radiusY) || 0));
        if (rx < 0.2 && ry < 0.2) return rgba;

        const buildKernel = (r) => {
            if (r < 0.2) return { half: 0, weights: [1] };
            const half = Math.max(1, Math.ceil(r * 1.5));
            const sigma = Math.max(0.35, r * 0.75);
            const inv2s2 = 1 / (2 * sigma * sigma);
            const weights = new Float32Array(half * 2 + 1);
            let sum = 0;
            for (let k = -half; k <= half; k++) {
                const w = Math.exp(-(k * k) * inv2s2);
                weights[k + half] = w;
                sum += w;
            }
            for (let i = 0; i < weights.length; i++) weights[i] /= sum;
            return { half, weights };
        };

        const kx = buildKernel(rx);
        const ky = buildKernel(ry);
        const tmp = new Uint8ClampedArray(rgba.length);
        const out = new Uint8ClampedArray(rgba.length);

        // Horizontal pass
        for (let y = 0; y < height; y++) {
            const row = y * width;
            for (let x = 0; x < width; x++) {
                let sr = 0, sg = 0, sb = 0;
                for (let k = -kx.half; k <= kx.half; k++) {
                    const sx = x + k < 0 ? 0 : (x + k >= width ? width - 1 : x + k);
                    const idx = (row + sx) * 4;
                    const w = kx.weights[k + kx.half];
                    sr += rgba[idx] * w;
                    sg += rgba[idx + 1] * w;
                    sb += rgba[idx + 2] * w;
                }
                const di = (row + x) * 4;
                tmp[di] = sr;
                tmp[di + 1] = sg;
                tmp[di + 2] = sb;
                tmp[di + 3] = 255;
            }
        }

        // Vertical pass
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                let sr = 0, sg = 0, sb = 0;
                for (let k = -ky.half; k <= ky.half; k++) {
                    const sy = y + k < 0 ? 0 : (y + k >= height ? height - 1 : y + k);
                    const idx = (sy * width + x) * 4;
                    const w = ky.weights[k + ky.half];
                    sr += tmp[idx] * w;
                    sg += tmp[idx + 1] * w;
                    sb += tmp[idx + 2] * w;
                }
                const di = (y * width + x) * 4;
                out[di] = sr;
                out[di + 1] = sg;
                out[di + 2] = sb;
                out[di + 3] = 255;
            }
        }
        return out;
    }

    /**
     * Optional Step 2.5: Simulate smartphone camera YUV 4:2:0 chroma subsampling (halves R/G/B spatial sharpness
     * while keeping luminance sharp — faithfully models real camera color bleed on RGB 3ch QRs!).
     */
    function applyChromaSubsampling420(rgba, width, height) {
        const out = new Uint8ClampedArray(rgba);
        for (let y = 0; y + 1 < height; y += 2) {
            for (let x = 0; x + 1 < width; x += 2) {
                const i00 = (y * width + x) * 4;
                const i10 = i00 + 4;
                const i01 = i00 + width * 4;
                const i11 = i01 + 4;
                const idxs = [i00, i10, i01, i11];

                let uSum = 0, vSum = 0;
                const yVals = [0, 0, 0, 0];
                for (let k = 0; k < 4; k++) {
                    const i = idxs[k];
                    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
                    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    yVals[k] = lum;
                    uSum += -0.168736 * r - 0.331264 * g + 0.5 * b;
                    vSum += 0.5 * r - 0.418688 * g - 0.081312 * b;
                }
                const u = uSum * 0.25;
                const v = vSum * 0.25;
                for (let k = 0; k < 4; k++) {
                    const i = idxs[k];
                    const lum = yVals[k];
                    out[i] = clampByte(lum + 1.402 * v);
                    out[i + 1] = clampByte(lum - 0.344136 * u - 0.714136 * v);
                    out[i + 2] = clampByte(lum + 1.772 * u);
                    out[i + 3] = 255;
                }
            }
        }
        return out;
    }

    /**
     * Step 3: Photometric degradation — uneven illumination (vignette + directional screen glare)
     * + camera black floor + sensor ISO noise.
     */
    function applyPhotometricDegradation(rgba, width, height, params, rng) {
        const glare = Math.max(0, Math.min(0.85, Number(params.glare) || 0));
        const noise = Math.max(0, Math.min(45, Number(params.noise) || 0));
        if (glare <= 0.005 && noise <= 0.1) return rgba;

        const out = new Uint8ClampedArray(rgba.length);
        // Randomize glare hotspot position slightly off-center (like overhead room lighting)
        const gx = width * (0.28 + rng() * 0.44);
        const gy = height * (0.22 + rng() * 0.44);
        const glareRadius2 = Math.pow(Math.max(width, height) * 0.38, 2);
        const cx = width * 0.5;
        const cy = height * 0.5;
        const maxDist2 = cx * cx + cy * cy;
        const vignetteStrength = glare * 0.45 + (noise / 45) * 0.25;
        // Slight LCD black-floor elevation + contrast compression under ambient light
        const blackLift = glare * 26 + noise * 0.35;
        const contrastScale = Math.max(0.55, 1 - glare * 0.22);

        for (let y = 0; y < height; y++) {
            const dyC = y - cy;
            const dyG = y - gy;
            const row = y * width;
            for (let x = 0; x < width; x++) {
                const dxC = x - cx;
                const dxG = x - gx;
                const distRatio = (dxC * dxC + dyC * dyC) / Math.max(1, maxDist2);
                const vig = 1 - vignetteStrength * distRatio;

                const glareSpot = glare > 0
                    ? Math.exp(-((dxG * dxG + dyG * dyG) / Math.max(1, glareRadius2))) * (glare * 175)
                    : 0;

                // Fast zero-mean approximate Gaussian noise via sum of 2 uniforms
                const n = noise > 0 ? ((rng() + rng() - 1) * noise * 1.9) : 0;

                const idx = (row + x) * 4;
                out[idx] = clampByte(rgba[idx] * contrastScale * vig + blackLift + glareSpot + n);
                out[idx + 1] = clampByte(rgba[idx + 1] * contrastScale * vig + blackLift + glareSpot + n);
                out[idx + 2] = clampByte(rgba[idx + 2] * contrastScale * vig + blackLift + glareSpot + n);
                out[idx + 3] = 255;
            }
        }
        return out;
    }

    /**
     * Run the full physical optical degradation pipeline on an RGBA QR frame.
     */
    function simulateOpticalCapture(srcRgba, width, height, options = {}) {
        const seed = options.seed !== undefined ? (options.seed >>> 0) : 1337;
        const rng = createPrng(seed);
        const blur = Math.max(0, Math.min(5, Number(options.blur) || 0));
        const shake = Math.max(0, Math.min(12, Number(options.shake) || 0));
        const tilt = Math.max(0, Math.min(35, Number(options.tilt) || 0));
        const glare = Math.max(0, Math.min(0.85, Number(options.glare) || 0));
        const noise = Math.max(0, Math.min(45, Number(options.noise) || 0));
        const chromaSubsample = Boolean(options.chromaSubsample);

        // 1. Geometric tilt + hand-shake offset
        let buf = applyGeometricDistortion(srcRgba, width, height, { tilt, shake }, rng);

        // 2. Optical defocus blur + anisotropic motion blur from hand shake
        const motionX = shake * (0.25 + rng() * 0.35);
        const motionY = shake * (0.10 + rng() * 0.25);
        buf = applySeparableBlur(buf, width, height, blur + motionX, blur + motionY);

        // 3. Optional YUV 4:2:0 chroma subsampling
        if (chromaSubsample) {
            buf = applyChromaSubsampling420(buf, width, height);
        }

        // 4. Vignette, specular glare, black-floor lift, and sensor ISO noise
        buf = applyPhotometricDegradation(buf, width, height, { glare, noise }, rng);

        return {
            data: buf,
            width: width,
            height: height
        };
    }

    /**
     * Rank block-size sweep results by effective goodput (blockSize * channels * fps * decodeRate),
     * preferring candidates with reliable recognition rate (>= 70%).
     */
    function rankBlockSizeResults(results, options = {}) {
        const fps = Math.max(1, Number(options.fps) || 5);
        const channels = Math.max(1, Number(options.channels) || 1);
        const minReliableRate = typeof options.minReliableRate === 'number' ? options.minReliableRate : 0.7;

        const enriched = (Array.isArray(results) ? results : []).map((r) => {
            const total = Math.max(1, Number(r.trials) || 1);
            const decoded = Math.max(0, Number(r.decoded) || 0);
            const rate = Math.min(1, decoded / total);
            const effectiveBps = Math.round(r.blockSize * channels * fps * rate);
            return {
                blockSize: r.blockSize,
                trials: total,
                decoded: decoded,
                rate: rate,
                ratePct: Math.round(rate * 100),
                avgDecodeMs: Number((r.avgDecodeMs || 0).toFixed(1)),
                effectiveBps: effectiveBps,
                reliable: rate >= minReliableRate
            };
        });

        const reliable = enriched.filter((e) => e.reliable);
        const pool = reliable.length > 0 ? reliable : enriched.filter((e) => e.rate > 0);
        let best = null;
        for (let i = 0; i < pool.length; i++) {
            const item = pool[i];
            if (
                !best
                || item.effectiveBps > best.effectiveBps
                || (item.effectiveBps === best.effectiveBps && item.rate > best.rate)
            ) {
                best = item;
            }
        }

        return {
            results: enriched,
            recommended: best,
            maxEffectiveBps: enriched.reduce((m, e) => Math.max(m, e.effectiveBps), 0)
        };
    }

    const OpticalSimulator = {
        PRESETS: PRESETS,
        simulateOpticalCapture: simulateOpticalCapture,
        rankBlockSizeResults: rankBlockSizeResults
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = OpticalSimulator;
    } else {
        globalScope.OpticalSimulator = OpticalSimulator;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
