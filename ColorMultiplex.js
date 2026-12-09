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
     * Render a high-contrast 8-patch Optical Color Calibration Chart (2x4 grid):
     * Top row:    Red, Green, Blue, White
     * Bottom row: Cyan, Magenta, Yellow, Black
     * Allows the receiver camera to lock the exact display->camera 3x3 spectral crosstalk matrix.
     */
    function renderCalibrationChartRgba(size, options = {}) {
        const inverted = Boolean(options.inverted);
        const s = Math.max(128, Math.floor(size));
        const rgba = new Uint8ClampedArray(s * s * 4);

        const bgR = inverted ? 9 : 255;
        const bgG = inverted ? 9 : 255;
        const bgB = inverted ? 11 : 255;
        const hi = inverted ? 240 : 255;
        const lo = inverted ? 9 : 0;

        for (let p = 0; p < rgba.length; p += 4) {
            rgba[p] = bgR;
            rgba[p + 1] = bgG;
            rgba[p + 2] = bgB;
            rgba[p + 3] = 255;
        }

        const margin = Math.floor(s * 0.08);
        const gap = Math.max(8, Math.floor(s * 0.025));
        const cols = 4;
        const rows = 2;
        const headerReserve = Math.floor(s * 0.14);
        const footerReserve = Math.floor(s * 0.12);
        const gridW = s - margin * 2;
        const gridH = s - margin - headerReserve - footerReserve;
        const patchW = Math.floor((gridW - gap * (cols - 1)) / cols);
        const patchH = Math.floor((gridH - gap * (rows - 1)) / rows);

        const defs = [
            { label: 'R', rgb: [hi, lo, lo], textLight: true },
            { label: 'G', rgb: [lo, hi, lo], textLight: false },
            { label: 'B', rgb: [lo, lo, hi], textLight: true },
            { label: 'W', rgb: [hi, hi, hi], textLight: false },
            { label: 'C', rgb: [lo, hi, hi], textLight: false },
            { label: 'M', rgb: [hi, lo, hi], textLight: true },
            { label: 'Y', rgb: [hi, hi, lo], textLight: false },
            { label: 'K', rgb: [lo, lo, lo], textLight: true }
        ];

        const borderColor = inverted ? [90, 90, 100] : [180, 180, 190];
        const patches = [];

        for (let idx = 0; idx < defs.length; idx++) {
            const r = Math.floor(idx / cols);
            const c = idx % cols;
            const px0 = margin + c * (patchW + gap);
            const py0 = headerReserve + r * (patchH + gap);
            const [pr, pg, pb] = defs[idx].rgb;

            for (let dy = 0; dy < patchH; dy++) {
                const isBorderY = dy < 2 || dy >= patchH - 2;
                let dst = ((py0 + dy) * s + px0) * 4;
                for (let dx = 0; dx < patchW; dx++) {
                    const isBorder = isBorderY || dx < 2 || dx >= patchW - 2;
                    rgba[dst] = isBorder ? borderColor[0] : pr;
                    rgba[dst + 1] = isBorder ? borderColor[1] : pg;
                    rgba[dst + 2] = isBorder ? borderColor[2] : pb;
                    rgba[dst + 3] = 255;
                    dst += 4;
                }
            }

            patches.push({
                label: defs[idx].label,
                x: px0,
                y: py0,
                w: patchW,
                h: patchH,
                textLight: defs[idx].textLight
            });
        }

        return {
            data: rgba,
            width: s,
            height: s,
            inverted: inverted,
            patches: patches,
            headerY: Math.floor(headerReserve * 0.58),
            footerY: s - Math.floor(footerReserve * 0.48)
        };
    }

    /**
     * Build a validated, noise-safe 3x3 unmixing matrix from observed K, W, cR, cG, cB basis vectors.
     * Applies Tikhonov-style diagonal damping if the inverse matrix would over-amplify sensor noise.
     */
    function buildCalibratedInverse(K, W, cR, cG, cB) {
        const wr = Math.max(16, W[0] - K[0]);
        const wg = Math.max(16, W[1] - K[1]);
        const wb = Math.max(16, W[2] - K[2]);

        // Normalize columns by white span to inspect diagonal dominance & condition stability
        const M = [
            cR[0], cG[0], cB[0],
            cR[1], cG[1], cB[1],
            cR[2], cG[2], cB[2]
        ];

        // Compute per-channel diagonal purity (0..100 each) & overall channel separation score
        const toScore = (diag) => Math.max(0, Math.min(100, Math.round(((diag - 0.333) / 0.667) * 100)));
        const rDiag = cR[0] > 0 ? cR[0] / Math.max(1, Math.abs(cR[0]) + Math.abs(cR[1]) + Math.abs(cR[2])) : 0;
        const gDiag = cG[1] > 0 ? cG[1] / Math.max(1, Math.abs(cG[0]) + Math.abs(cG[1]) + Math.abs(cG[2])) : 0;
        const bDiag = cB[2] > 0 ? cB[2] / Math.max(1, Math.abs(cB[0]) + Math.abs(cB[1]) + Math.abs(cB[2])) : 0;
        const channelScores = {
            r: toScore(rDiag),
            g: toScore(gDiag),
            b: toScore(bDiag)
        };
        const rawPurity = (rDiag + gDiag + bDiag) / 3;
        // Ideal pure RGB has rawPurity = 1.0; uniform gray has 0.333
        const qualityScore = toScore(rawPurity);

        // Try exact inverse first; if off-diagonal gain would amplify noise > 3.6x, progressively blend M toward diag(M)
        let invM = null;
        const diagM = [
            Math.max(12, cR[0]), 0, 0,
            0, Math.max(12, cG[1]), 0,
            0, 0, Math.max(12, cB[2])
        ];
        const alphas = [0, 0.15, 0.35, 0.6, 1.0];
        for (let ai = 0; ai < alphas.length; ai++) {
            const a = alphas[ai];
            const blended = new Float32Array(9);
            for (let k = 0; k < 9; k++) {
                blended[k] = M[k] * (1 - a) + diagM[k] * a;
            }
            const cand = invert3x3(blended);
            if (!cand) continue;

            // Calibrate per-channel gain so white W maps cleanly to [1, 1, 1]
            const wOut = [
                cand[0] * wr + cand[1] * wg + cand[2] * wb,
                cand[3] * wr + cand[4] * wg + cand[5] * wb,
                cand[6] * wr + cand[7] * wg + cand[8] * wb
            ];
            let validScale = true;
            for (let row = 0; row < 3; row++) {
                if (!Number.isFinite(wOut[row]) || wOut[row] <= 0.18 || wOut[row] >= 5.5) {
                    validScale = false;
                    break;
                }
                const scale = 1 / wOut[row];
                cand[row * 3 + 0] *= scale;
                cand[row * 3 + 1] *= scale;
                cand[row * 3 + 2] *= scale;
            }
            if (!validScale) continue;

            // Check noise amplification norm: max_row sum_j |cand[i,j] * span_j|
            let maxGain = 0;
            for (let row = 0; row < 3; row++) {
                const rowGain = Math.abs(cand[row * 3 + 0]) * wr
                    + Math.abs(cand[row * 3 + 1]) * wg
                    + Math.abs(cand[row * 3 + 2]) * wb;
                if (rowGain > maxGain) maxGain = rowGain;
            }
            if (maxGain <= 3.8 || a === 1.0) {
                invM = cand;
                break;
            }
        }

        return { invMatrix: invM, qualityScore: qualityScore, channelScores: channelScores };
    }

    /**
     * Estimate camera black point, white point, and 3x3 spectral crosstalk matrix M
     * directly from the captured frame pixels (supports ROI / centerFraction to ignore room clutter!).
     */
    function estimateColorCalibration(rgba, width, height, options = {}) {
        let x0 = 0, y0 = 0, x1 = width, y1 = height;
        if (options.roi) {
            x0 = Math.max(0, Math.min(width - 1, Math.floor(options.roi.x)));
            y0 = Math.max(0, Math.min(height - 1, Math.floor(options.roi.y)));
            x1 = Math.max(x0 + 1, Math.min(width, Math.floor(options.roi.x + options.roi.w)));
            y1 = Math.max(y0 + 1, Math.min(height, Math.floor(options.roi.y + options.roi.h)));
        } else if (typeof options.centerFraction === 'number' && options.centerFraction > 0.1 && options.centerFraction < 1.0) {
            const frac = options.centerFraction;
            const rw = Math.max(16, Math.floor(width * frac));
            const rh = Math.max(16, Math.floor(height * frac));
            x0 = Math.floor((width - rw) / 2);
            y0 = Math.floor((height - rh) / 2);
            x1 = x0 + rw;
            y1 = y0 + rh;
        }

        const roiW = x1 - x0;
        const roiH = y1 - y0;
        const roiPixels = roiW * roiH;
        const stride = Math.max(1, Math.round(Math.sqrt(roiPixels / 5500)));

        let minLum = 1e9, maxLum = -1;
        let maxRScore = -1e9, maxGScore = -1e9, maxBScore = -1e9;
        let maxSat = 0;

        for (let y = y0; y < y1; y += stride) {
            const rowOff = y * width;
            for (let x = x0; x < x1; x += stride) {
                const idx = (rowOff + x) * 4;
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
        }

        const lumSpan = maxLum - minLum;
        const hasColorSignal = lumSpan >= 40 && maxSat >= 42 && maxRScore >= 24 && maxGScore >= 24 && maxBScore >= 24;
        if (!hasColorSignal) {
            return {
                hasColorSignal: false,
                black: [minLum, minLum, minLum],
                white: [maxLum, maxLum, maxLum],
                basis: null,
                invMatrix: null,
                qualityScore: 0,
                isDarkDominant: (minLum + maxLum) * 0.5 < 115
            };
        }

        const darkThresh = minLum + lumSpan * 0.10;
        const brightThresh = maxLum - lumSpan * 0.10;
        const rThresh = maxRScore * 0.76;
        const gThresh = maxGScore * 0.76;
        const bThresh = maxBScore * 0.76;

        const darkSum = [0, 0, 0];
        const brightSum = [0, 0, 0];
        let darkN = 0, brightN = 0;
        const rSum = [0, 0, 0], gSum = [0, 0, 0], bSum = [0, 0, 0];
        let rN = 0, gN = 0, bN = 0;
        let darkPixCount = 0;
        let sampleCount = 0;
        const midLum = (minLum + maxLum) * 0.5;

        for (let y = y0; y < y1; y += stride) {
            const rowOff = y * width;
            for (let x = x0; x < x1; x += stride) {
                const idx = (rowOff + x) * 4;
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
        }

        const K = darkN > 0 ? [darkSum[0] / darkN, darkSum[1] / darkN, darkSum[2] / darkN] : [minLum, minLum, minLum];
        const W = brightN > 0 ? [brightSum[0] / brightN, brightSum[1] / brightN, brightSum[2] / brightN] : [maxLum, maxLum, maxLum];

        if (rN === 0 || gN === 0 || bN === 0) {
            return {
                hasColorSignal: false,
                black: K,
                white: W,
                basis: null,
                invMatrix: null,
                qualityScore: 0,
                isDarkDominant: darkPixCount > sampleCount * 0.55
            };
        }

        const cR = [rSum[0] / rN - K[0], rSum[1] / rN - K[1], rSum[2] / rN - K[2]];
        const cG = [gSum[0] / gN - K[0], gSum[1] / gN - K[1], gSum[2] / gN - K[2]];
        const cB = [bSum[0] / bN - K[0], bSum[1] / bN - K[1], bSum[2] / bN - K[2]];

        const built = buildCalibratedInverse(K, W, cR, cG, cB);
        if (!built.invMatrix) {
            return {
                hasColorSignal: false,
                black: K,
                white: W,
                basis: null,
                invMatrix: null,
                qualityScore: 0,
                isDarkDominant: darkPixCount > sampleCount * 0.55
            };
        }

        return {
            hasColorSignal: true,
            black: K,
            white: W,
            basis: { cR, cG, cB },
            invMatrix: built.invMatrix,
            qualityScore: built.qualityScore,
            channelScores: built.channelScores,
            isDarkDominant: darkPixCount > sampleCount * 0.55,
            samples: { rN, gN, bN }
        };
    }

    /**
     * Merge multiple captured calibration frames (e.g. 10-15 frames aimed at the Calibration Chart)
     * into one flicker-immune, locked display->camera spectral calibration profile.
     */
    function mergeCalibrations(calList) {
        const valid = (Array.isArray(calList) ? calList : []).filter(c => c && c.hasColorSignal && c.basis);
        if (valid.length === 0) return null;

        const avg3 = (getter) => {
            const out = [0, 0, 0];
            for (let i = 0; i < valid.length; i++) {
                const v = getter(valid[i]);
                out[0] += v[0]; out[1] += v[1]; out[2] += v[2];
            }
            out[0] /= valid.length;
            out[1] /= valid.length;
            out[2] /= valid.length;
            return out;
        };

        const K = avg3(c => c.black);
        const W = avg3(c => c.white);
        const cR = avg3(c => c.basis.cR);
        const cG = avg3(c => c.basis.cG);
        const cB = avg3(c => c.basis.cB);
        const darkVotes = valid.filter(c => c.isDarkDominant).length;

        const built = buildCalibratedInverse(K, W, cR, cG, cB);
        if (!built.invMatrix) return null;

        return {
            hasColorSignal: true,
            locked: true,
            framesAveraged: valid.length,
            black: K,
            white: W,
            basis: { cR, cG, cB },
            invMatrix: built.invMatrix,
            qualityScore: built.qualityScore,
            channelScores: built.channelScores,
            isDarkDominant: darkVotes > valid.length * 0.5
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

    /**
     * Fast O(W*H) Integral-Image Local Illumination Flattening & Adaptive Contrast Rescue
     * for a single separated grayscale RGBA channel.
     * Cancels uneven room glare, screen viewing-angle vignetting, and low-contrast Blue/Red channels
     * so jsQR / BarcodeDetector can lock onto finder patterns cleanly.
     */
    function enhanceChannelForQr(rgba, width, height, options = {}) {
        const w = Math.max(1, Math.floor(width));
        const h = Math.max(1, Math.floor(height));
        const len = w * h * 4;
        const out = (options.reuseBuffer && options.reuseBuffer.length === len)
            ? options.reuseBuffer
            : new Uint8ClampedArray(len);
        const radius = Math.max(8, Math.min(40, Math.floor(options.radius || (Math.min(w, h) / 13))));
        const gain = Math.max(1.2, Math.min(5.0, Number(options.gain) || 2.8));

        // 2D summed-area table (stride = w + 1)
        const stride = w + 1;
        const sat = new Uint32Array(stride * (h + 1));
        for (let y = 0; y < h; y++) {
            let rowSum = 0;
            const satRow = (y + 1) * stride;
            const satPrev = y * stride;
            const pixRow = y * w;
            for (let x = 0; x < w; x++) {
                rowSum += rgba[(pixRow + x) * 4];
                sat[satRow + x + 1] = sat[satPrev + x + 1] + rowSum;
            }
        }

        for (let y = 0; y < h; y++) {
            const y0 = y > radius ? y - radius : 0;
            const y1 = (y + radius + 1) < h ? (y + radius + 1) : h;
            const dy = y1 - y0;
            const r0 = y0 * stride;
            const r1 = y1 * stride;
            const pixRow = y * w;

            for (let x = 0; x < w; x++) {
                const x0 = x > radius ? x - radius : 0;
                const x1 = (x + radius + 1) < w ? (x + radius + 1) : w;
                const area = dy * (x1 - x0);
                const sum = sat[r1 + x1] - sat[r0 + x1] - sat[r1 + x0] + sat[r0 + x0];
                const localMean = sum / area;

                const idx = (pixRow + x) * 4;
                const val = rgba[idx];
                let v = Math.round(128 + (val - localMean) * gain);
                if (v < 0) v = 0;
                else if (v > 255) v = 255;

                out[idx] = v;
                out[idx + 1] = v;
                out[idx + 2] = v;
                out[idx + 3] = 255;
            }
        }
        return out;
    }

    const ColorMultiplex = {
        invert3x3: invert3x3,
        composeRgbQrRgba: composeRgbQrRgba,
        renderCalibrationChartRgba: renderCalibrationChartRgba,
        estimateColorCalibration: estimateColorCalibration,
        mergeCalibrations: mergeCalibrations,
        extractRgbChannels: extractRgbChannels,
        enhanceChannelForQr: enhanceChannelForQr
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = ColorMultiplex;
    } else {
        globalScope.ColorMultiplex = ColorMultiplex;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
