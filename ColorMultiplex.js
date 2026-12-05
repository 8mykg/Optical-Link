/**
 * ColorMultiplex.js
 * Experimental Physical-Layer RGB 3-Channel QR Multiplexing & Spectral Unmixing.
 *
 * Encodes 3 independent QR matrices (R, G, B channels) into a single visual QR frame:
 * - Light mode (Subtractive CMY on white):
 *     bit_R -> suppresses Red (Cyan), bit_G -> suppresses Green (Magenta), bit_B -> suppresses Blue (Yellow)
 *     All-1 finder patterns render as pure black on pure white.
 * - Dark mode (Additive RGB on obsidian):
 *     bit_R -> emits Red, bit_G -> emits Green, bit_B -> emits Blue
 *     All-1 finder patterns render as pure white on pure black.
 *
 * Receiver-side spectral unmixing:
 * - Automatically estimates camera black point, white point, and 3x3 chromatic crosstalk matrix M
 * - Analytically inverts M to cancel display->camera RGB filter leakage & auto white balance drift
 * - Outputs 3 crisp grayscale RGBA frames ready for jsQR / BarcodeDetector
 */
(function (globalScope) {
    'use strict';

    const DEBLOOM_LUT = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
        const n = i / 255;
        DEBLOOM_LUT[i] = Math.round((1 - (n * n)) * 255);
    }

    /**
     * Invert a 3x3 matrix stored as row-major 9-element array.
     * Returns null if singular (|det| < 1e-4).
     */
    function invert3x3(m) {
        const a = m[0], b = m[1], c = m[2];
        const d = m[3], e = m[4], f = m[5];
        const g = m[6], h = m[7], i = m[8];

        const A = e * i - f * h;
        const B = -(d * i - f * g);
        const C = d * h - e * g;
        const D = -(b * i - c * h);
        const E = a * i - c * g;
        const F = -(a * h - b * g);
        const G = b * f - c * e;
        const H = -(a * f - c * d);
        const I = a * e - b * d;

        const det = a * A + b * B + c * C;
        if (!Number.isFinite(det) || Math.abs(det) < 1e-4) {
            return null;
        }
        const invDet = 1 / det;
        return new Float32Array([
            A * invDet, D * invDet, G * invDet,
            B * invDet, E * invDet, H * invDet,
            C * invDet, F * invDet, I * invDet
        ]);
    }

    /**
     * Compose up to 3 QR matrices ({ count, bits }) into a single crisp RGBA buffer.
     * Supports both Light (subtractive CMY on white) and Dark (additive RGB on #09090b) modes.
     * Also draws a compact 5-swatch color reference strip along the bottom edge (outside quiet zone).
     */
    function composeRgbQrRgba(matrices, size, options = {}) {
        const inverted = Boolean(options.inverted);
        const includeCalBar = options.includeCalBar !== false;
        const m0 = matrices[0];
        const m1 = matrices[1] || m0;
        const m2 = matrices[2] || m0;

        const s = Math.max(64, Math.floor(size));
        const rgba = new Uint8ClampedArray(s * s * 4);

        // Background fill (pure white for CMY subtractive, obsidian #09090b for RGB additive)
        const bgR = inverted ? 9 : 255;
        const bgG = inverted ? 9 : 255;
        const bgB = inverted ? 11 : 255;
        // High-contrast active level (slightly toned in dark mode to reduce lens bloom)
        const hi = inverted ? 240 : 255;
        const lo = inverted ? 9 : 0;

        for (let p = 0; p < rgba.length; p += 4) {
            rgba[p] = bgR;
            rgba[p + 1] = bgG;
            rgba[p + 2] = bgB;
            rgba[p + 3] = 255;
        }

        const calReserve = includeCalBar ? Math.max(10, Math.floor(s * 0.032)) : 0;
        const quietZone = Math.max(10, Math.floor(s * 0.06));
        const maxCount = Math.max(m0.count, m1.count, m2.count);
        const availW = Math.max(32, s - quietZone * 2);
        const availH = Math.max(32, s - quietZone * 2 - calReserve);
        const innerSize = Math.min(availW, availH);

        const intMod = Math.floor(innerSize / maxCount);
        const drawnSize = intMod >= 2 ? (intMod * maxCount) : innerSize;
        const ox = Math.floor((s - drawnSize) / 2);
        const oy = Math.floor((s - calReserve - drawnSize) / 2);

        const sameCount = (m0.count === m1.count && m1.count === m2.count);

        if (sameCount && intMod >= 2) {
            const count = m0.count;
            const b0 = m0.bits;
            const b1 = m1.bits;
            const b2 = m2.bits;

            for (let r = 0; r < count; r++) {
                const rowOff = r * count;
                const py0 = oy + r * intMod;
                for (let c = 0; c < count; c++) {
                    const idx = rowOff + c;
                    const bitR = b0[idx];
                    const bitG = b1[idx];
                    const bitB = b2[idx];

                    let pr, pg, pb;
                    if (inverted) {
                        pr = bitR ? hi : lo;
                        pg = bitG ? hi : lo;
                        pb = bitB ? hi : lo;
                    } else {
                        pr = bitR ? lo : hi;
                        pg = bitG ? lo : hi;
                        pb = bitB ? lo : hi;
                    }

                    const px0 = ox + c * intMod;
                    for (let dy = 0; dy < intMod; dy++) {
                        let dst = ((py0 + dy) * s + px0) * 4;
                        for (let dx = 0; dx < intMod; dx++) {
                            rgba[dst] = pr;
                            rgba[dst + 1] = pg;
                            rgba[dst + 2] = pb;
                            dst += 4;
                        }
                    }
                }
            }
        } else {
            // Fallback when matrices differ in version/count: sample each channel independently into drawnSize
            const scale0 = m0.count / drawnSize;
            const scale1 = m1.count / drawnSize;
            const scale2 = m2.count / drawnSize;

            for (let dy = 0; dy < drawnSize; dy++) {
                const r0 = Math.min(m0.count - 1, Math.floor(dy * scale0)) * m0.count;
                const r1 = Math.min(m1.count - 1, Math.floor(dy * scale1)) * m1.count;
                const r2 = Math.min(m2.count - 1, Math.floor(dy * scale2)) * m2.count;
                const py = oy + dy;
                for (let dx = 0; dx < drawnSize; dx++) {
                    const bitR = m0.bits[r0 + Math.min(m0.count - 1, Math.floor(dx * scale0))];
                    const bitG = m1.bits[r1 + Math.min(m1.count - 1, Math.floor(dx * scale1))];
                    const bitB = m2.bits[r2 + Math.min(m2.count - 1, Math.floor(dx * scale2))];

                    const dst = (py * s + ox + dx) * 4;
                    if (inverted) {
                        rgba[dst] = bitR ? hi : lo;
                        rgba[dst + 1] = bitG ? hi : lo;
                        rgba[dst + 2] = bitB ? hi : lo;
                    } else {
                        rgba[dst] = bitR ? lo : hi;
                        rgba[dst + 1] = bitG ? lo : hi;
                        rgba[dst + 2] = bitB ? lo : hi;
                    }
                }
            }
        }

        // Compact 5-swatch reference strip along bottom edge (outside quiet zone)
        if (includeCalBar) {
            const barH = Math.max(4, Math.floor(calReserve * 0.45));
            const barY = s - barH - Math.max(3, Math.floor(calReserve * 0.25));
            const swatches = inverted
                ? [[hi, lo, lo], [lo, hi, lo], [lo, lo, hi], [hi, hi, hi], [lo, lo, lo]]
                : [[lo, hi, hi], [hi, lo, hi], [hi, hi, lo], [lo, lo, lo], [hi, hi, hi]];
            const swatchW = Math.max(12, Math.floor(drawnSize / 14));
            const gap = 4;
            const totalW = swatches.length * swatchW + (swatches.length - 1) * gap;
            const startX = Math.floor((s - totalW) / 2);

            for (let si = 0; si < swatches.length; si++) {
                const [sr, sg, sb] = swatches[si];
                const sx0 = startX + si * (swatchW + gap);
                for (let dy = 0; dy < barH; dy++) {
                    let dst = ((barY + dy) * s + sx0) * 4;
                    for (let dx = 0; dx < swatchW; dx++) {
                        rgba[dst] = sr;
                        rgba[dst + 1] = sg;
                        rgba[dst + 2] = sb;
                        dst += 4;
                    }
                }
            }
        }

        return {
            data: rgba,
            width: s,
            height: s,
            inverted: inverted,
            drawnSize: drawnSize
        };
    }

    /**
     * Blindly estimate camera black point, white point, and 3x3 spectral crosstalk matrix M
     * directly from the captured frame pixels (no fixed geometry assumptions required!).
     * Works for both CMY subtractive (light QR) and RGB additive (dark QR) palettes because
     * both palettes contain pure R, G, B chromatic extremes!
     */
    function estimateColorCalibration(rgba, width, height) {
        const totalPixels = width * height;
        const step = Math.max(1, Math.floor(totalPixels / 6000));

        // Track top-N extreme pixels for robust outlier-resistant black, white, R, G, B estimation
        const TOP_K = 12;
        const darkSum = [0, 0, 0];
        const brightSum = [0, 0, 0];

        // Simple streaming extrema with soft averaging via sorted buckets
        let minLum = 1e9, maxLum = -1;
        let maxRScore = -1e9, maxGScore = -1e9, maxBScore = -1e9;
        let maxSat = 0;

        // First quick pass: find global extrema scores
        for (let p = 0; p < totalPixels; p += step) {
            const idx = p * 4;
            const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum < minLum) minLum = lum;
            if (lum > maxLum) maxLum = lum;

            const rScore = r - Math.max(g, b);
            const gScore = g - Math.max(r, b);
            const bScore = b - Math.max(r, g);
            if (rScore > maxRScore) maxRScore = rScore;
            if (gScore > maxGScore) maxGScore = gScore;
            if (bScore > maxBScore) maxBScore = bScore;

            const sat = Math.max(r, g, b) - Math.min(r, g, b);
            if (sat > maxSat) maxSat = sat;
        }

        const lumSpan = maxLum - minLum;
        // Detect if scene actually contains saturated R, G, B color channels
        const hasColorSignal = lumSpan >= 40 && maxSat >= 42 && maxRScore >= 25 && maxGScore >= 25 && maxBScore >= 25;
        if (!hasColorSignal) {
            return {
                hasColorSignal: false,
                black: [minLum, minLum, minLum],
                white: [maxLum, maxLum, maxLum],
                invMatrix: null,
                isDarkDominant: (minLum + maxLum) * 0.5 < 115
            };
        }

        // Second pass: average pixels near the top of each basis cluster for noise immunity
        const darkThresh = minLum + lumSpan * 0.08;
        const brightThresh = maxLum - lumSpan * 0.08;
        const rThresh = maxRScore * 0.78;
        const gThresh = maxGScore * 0.78;
        const bThresh = maxBScore * 0.78;

        let darkN = 0, brightN = 0;
        let rSum = [0, 0, 0], rN = 0;
        let gSum = [0, 0, 0], gN = 0;
        let bSum = [0, 0, 0], bN = 0;
        let darkPixCount = 0;
        let sampleCount = 0;
        const midLum = (minLum + maxLum) * 0.5;

        for (let p = 0; p < totalPixels; p += step) {
            const idx = p * 4;
            const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            sampleCount += 1;
            if (lum < midLum) darkPixCount += 1;

            if (lum <= darkThresh) {
                darkSum[0] += r; darkSum[1] += g; darkSum[2] += b; darkN++;
            }
            if (lum >= brightThresh) {
                brightSum[0] += r; brightSum[1] += g; brightSum[2] += b; brightN++;
            }
            if ((r - Math.max(g, b)) >= rThresh) {
                rSum[0] += r; rSum[1] += g; rSum[2] += b; rN++;
            }
            if ((g - Math.max(r, b)) >= gThresh) {
                gSum[0] += r; gSum[1] += g; gSum[2] += b; gN++;
            }
            if ((b - Math.max(r, g)) >= bThresh) {
                bSum[0] += r; bSum[1] += g; bSum[2] += b; bN++;
            }
        }

        const K = darkN > 0 ? [darkSum[0] / darkN, darkSum[1] / darkN, darkSum[2] / darkN] : [minLum, minLum, minLum];
        const W = brightN > 0 ? [brightSum[0] / brightN, brightSum[1] / brightN, brightSum[2] / brightN] : [maxLum, maxLum, maxLum];

        if (rN === 0 || gN === 0 || bN === 0) {
            return { hasColorSignal: false, black: K, white: W, invMatrix: null, isDarkDominant: darkPixCount > sampleCount * 0.55 };
        }

        // Columns of M are the camera's observed response to pure screen Red, pure Green, pure Blue (above black K)
        const cR = [rSum[0] / rN - K[0], rSum[1] / rN - K[1], rSum[2] / rN - K[2]];
        const cG = [gSum[0] / gN - K[0], gSum[1] / gN - K[1], gSum[2] / gN - K[2]];
        const cB = [bSum[0] / bN - K[0], bSum[1] / bN - K[1], bSum[2] / bN - K[2]];

        // Normalize M so that M * [1, 1, 1]^T matches (W - K) if white balance drifted
        const M = [
            cR[0], cG[0], cB[0],
            cR[1], cG[1], cB[1],
            cR[2], cG[2], cB[2]
        ];
        const invM = invert3x3(M);
        if (!invM) {
            return { hasColorSignal: false, black: K, white: W, invMatrix: null, isDarkDominant: darkPixCount > sampleCount * 0.55 };
        }

        // Calibrate per-channel gain so white W maps cleanly to [1, 1, 1]
        const wr = W[0] - K[0], wg = W[1] - K[1], wb = W[2] - K[2];
        const wOut = [
            invM[0] * wr + invM[1] * wg + invM[2] * wb,
            invM[3] * wr + invM[4] * wg + invM[5] * wb,
            invM[6] * wr + invM[7] * wg + invM[8] * wb
        ];
        for (let row = 0; row < 3; row++) {
            const scale = (wOut[row] > 0.25 && wOut[row] < 4.0) ? (1 / wOut[row]) : 1;
            invM[row * 3 + 0] *= scale;
            invM[row * 3 + 1] *= scale;
            invM[row * 3 + 2] *= scale;
        }

        return {
            hasColorSignal: true,
            black: K,
            white: W,
            invMatrix: invM,
            isDarkDominant: darkPixCount > sampleCount * 0.55,
            samples: { rN, gN, bN, TOP_K }
        };
    }

    /**
     * Separate an RGB camera frame into 3 crisp grayscale RGBA buffers [chR, chG, chB]
     * suitable for standard monochrome QR decoders (jsQR / BarcodeDetector).
     *
     * - When `useUnmix` is true and calibration succeeds, applies exact 3x3 spectral unmixing
     *   to eliminate RGB camera crosstalk and auto white balance tint.
     * - Automatically outputs standard "black-modules-on-white-bg" polarity:
     *   - For light (CMY subtractive) QR: high channel value = white bg (255), low = dark module (0).
     *   - For dark (RGB additive) QR (`invertOutput = true`): flips & de-blooms so active color -> 0 (black module) and obsidian -> 255 (white bg)!
     */
    function extractRgbChannels(rgba, width, height, options = {}) {
        const len = width * height * 4;
        const reuseBuffers = Array.isArray(options.reuseBuffers) && options.reuseBuffers.length === 3
            && options.reuseBuffers[0].length === len
            ? options.reuseBuffers
            : [new Uint8ClampedArray(len), new Uint8ClampedArray(len), new Uint8ClampedArray(len)];

        const outR = reuseBuffers[0];
        const outG = reuseBuffers[1];
        const outB = reuseBuffers[2];

        const cal = options.calibration || estimateColorCalibration(rgba, width, height);
        const invertOutput = options.invertOutput !== undefined
            ? Boolean(options.invertOutput)
            : Boolean(cal.isDarkDominant);
        const useUnmix = options.useUnmix !== false && Boolean(cal.invMatrix);

        if (useUnmix) {
            const m = cal.invMatrix;
            const m00 = m[0], m01 = m[1], m02 = m[2];
            const m10 = m[3], m11 = m[4], m12 = m[5];
            const m20 = m[6], m21 = m[7], m22 = m[8];
            const kr = cal.black[0], kg = cal.black[1], kb = cal.black[2];

            for (let i = 0; i < len; i += 4) {
                const dr = rgba[i] - kr;
                const dg = rgba[i + 1] - kg;
                const db = rgba[i + 2] - kb;

                let vr = Math.round((m00 * dr + m01 * dg + m02 * db) * 255);
                let vg = Math.round((m10 * dr + m11 * dg + m12 * db) * 255);
                let vb = Math.round((m20 * dr + m21 * dg + m22 * db) * 255);

                if (vr < 0) vr = 0; else if (vr > 255) vr = 255;
                if (vg < 0) vg = 0; else if (vg > 255) vg = 255;
                if (vb < 0) vb = 0; else if (vb > 255) vb = 255;

                if (invertOutput) {
                    vr = DEBLOOM_LUT[vr];
                    vg = DEBLOOM_LUT[vg];
                    vb = DEBLOOM_LUT[vb];
                }

                outR[i] = vr; outR[i + 1] = vr; outR[i + 2] = vr; outR[i + 3] = 255;
                outG[i] = vg; outG[i + 1] = vg; outG[i + 2] = vg; outG[i + 3] = 255;
                outB[i] = vb; outB[i + 1] = vb; outB[i + 2] = vb; outB[i + 3] = 255;
            }
        } else {
            // Fast direct R/G/B channel extraction with per-channel contrast stretch
            const kr = cal.black ? cal.black[0] : 0;
            const kg = cal.black ? cal.black[1] : 0;
            const kb = cal.black ? cal.black[2] : 0;
            const sr = Math.max(32, (cal.white ? cal.white[0] : 255) - kr);
            const sg = Math.max(32, (cal.white ? cal.white[1] : 255) - kg);
            const sb = Math.max(32, (cal.white ? cal.white[2] : 255) - kb);
            const ir = 255 / sr, ig = 255 / sg, ib = 255 / sb;

            for (let i = 0; i < len; i += 4) {
                let vr = Math.round((rgba[i] - kr) * ir);
                let vg = Math.round((rgba[i + 1] - kg) * ig);
                let vb = Math.round((rgba[i + 2] - kb) * ib);

                if (vr < 0) vr = 0; else if (vr > 255) vr = 255;
                if (vg < 0) vg = 0; else if (vg > 255) vg = 255;
                if (vb < 0) vb = 0; else if (vb > 255) vb = 255;

                if (invertOutput) {
                    vr = DEBLOOM_LUT[vr];
                    vg = DEBLOOM_LUT[vg];
                    vb = DEBLOOM_LUT[vb];
                }

                outR[i] = vr; outR[i + 1] = vr; outR[i + 2] = vr; outR[i + 3] = 255;
                outG[i] = vg; outG[i + 1] = vg; outG[i + 2] = vg; outG[i + 3] = 255;
                outB[i] = vb; outB[i + 1] = vb; outB[i + 2] = vb; outB[i + 3] = 255;
            }
        }

        return {
            channels: [outR, outG, outB],
            calibration: cal,
            usedUnmix: useUnmix,
            invertedOutput: invertOutput
        };
    }

    const ColorMultiplex = {
        invert3x3: invert3x3,
        composeRgbQrRgba: composeRgbQrRgba,
        estimateColorCalibration: estimateColorCalibration,
        extractRgbChannels: extractRgbChannels
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = ColorMultiplex;
    } else {
        globalScope.ColorMultiplex = ColorMultiplex;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
