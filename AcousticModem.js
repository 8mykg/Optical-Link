/**
 * AcousticModem.js
 * Experimental Web Audio / PCM Multi-Tone 16-FSK Acoustic Modem with
 * Alternating Clock-Pilot Synchronization, Compact Binary Fountain Framing,
 * and Speaker/Microphone Band SNR Calibration.
 *
 * Zero external dependencies; works identically in Browser Web Audio and Node.js tests (UMD).
 */
(function (globalScope) {
    'use strict';

    const FRAME_MAGIC_0 = 0x41; // 'A'
    const FRAME_MAGIC_1 = 0x46; // 'F'
    const HEADER_BYTES = 11;    // magic(2) + sidHash(2) + seq(2) + K(2) + totalBytes(2) + blockSize(1)
    const CRC_BYTES = 4;

    const BANDS = {
        audible: {
            id: 'audible',
            label: '可聴・安定 (1.3–4.6 kHz)',
            preamble: [1320, 4520],
            clock: [1500, 1660],
            dataBaseHz: 1880,
            dataStepHz: 160
        },
        midhigh: {
            id: 'midhigh',
            label: '中高域・控えめ (5.8–9.7 kHz)',
            preamble: [5840, 9680],
            clock: [6080, 6280],
            dataBaseHz: 6560,
            dataStepHz: 180
        },
        ultrasonic: {
            id: 'ultrasonic',
            label: '高域・静音 (13.3–17.2 kHz)',
            preamble: [13320, 17160],
            clock: [13580, 13780],
            dataBaseHz: 14060,
            dataStepHz: 180
        }
    };

    const SPEEDS = {
        longrange: { id: 'longrange', label: '遠距離・残響対策 (44ms / 短フレーム)', symbolMs: 44, blockSize: 16, guardTail: 0.22 },
        stable: { id: 'stable', label: '安定 (32ms/sym)', symbolMs: 32, blockSize: 24, guardTail: 0.14 },
        balanced: { id: 'balanced', label: '標準 (24ms/sym)', symbolMs: 24, blockSize: 24, guardTail: 0.08 },
        fast: { id: 'fast', label: '高速 (18ms/sym)', symbolMs: 18, blockSize: 24, guardTail: 0.0 }
    };

    // IEEE 802.3 CRC32 table
    const CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC32_TABLE[i] = c >>> 0;
    }

    function crc32Bytes(bytes, len) {
        const n = len !== undefined ? len : bytes.length;
        let crc = 0xffffffff;
        for (let i = 0; i < n; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    function createAcousticSessionId() {
        const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
        return 'ac' + hex;
    }

    function hashSessionId16(sessionId) {
        const s = String(sessionId || 'ac0000');
        const m = /^ac([0-9a-fA-F]{4})$/.exec(s);
        if (m) return parseInt(m[1], 16) & 0xffff;
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h ^ (h >>> 16)) & 0xffff;
    }

    function getBandConfig(bandId) {
        return BANDS[bandId] || BANDS.audible;
    }

    function getDataFrequencies(band) {
        const cfg = typeof band === 'string' ? getBandConfig(band) : band;
        const freqs = new Float64Array(16);
        for (let i = 0; i < 16; i++) {
            freqs[i] = cfg.dataBaseHz + i * cfg.dataStepHz;
        }
        return freqs;
    }

    /**
     * Pack a raw Fountain droplet (binary payload, no Base64 overhead) into a compact CRC32-checked frame.
     */
    function encodeAcousticDropletFrame(droplet) {
        const payload = droplet.payload instanceof Uint8Array
            ? droplet.payload
            : new Uint8Array(droplet.payload);
        const blockSize = payload.length;
        if (blockSize < 16 || blockSize > 255) {
            throw new Error(`Acoustic droplet blockSize must be 16..255 (got ${blockSize})`);
        }
        const totalBytes = Math.max(1, Math.min(65535, Number(droplet.totalBytes) || blockSize));
        const K = Math.max(1, Math.min(65535, Number(droplet.K) || 1));
        const seq = Math.max(0, Math.min(65535, Number(droplet.seq) || 0));
        const sidHash = typeof droplet.sidHash === 'number'
            ? (droplet.sidHash & 0xffff)
            : hashSessionId16(droplet.sessionId);

        const frame = new Uint8Array(HEADER_BYTES + blockSize + CRC_BYTES);
        frame[0] = FRAME_MAGIC_0;
        frame[1] = FRAME_MAGIC_1;
        frame[2] = (sidHash >>> 8) & 0xff;
        frame[3] = sidHash & 0xff;
        frame[4] = (seq >>> 8) & 0xff;
        frame[5] = seq & 0xff;
        frame[6] = (K >>> 8) & 0xff;
        frame[7] = K & 0xff;
        frame[8] = (totalBytes >>> 8) & 0xff;
        frame[9] = totalBytes & 0xff;
        frame[10] = blockSize & 0xff;
        frame.set(payload, HEADER_BYTES);

        const crc = crc32Bytes(frame, HEADER_BYTES + blockSize);
        const crcOff = HEADER_BYTES + blockSize;
        frame[crcOff] = (crc >>> 24) & 0xff;
        frame[crcOff + 1] = (crc >>> 16) & 0xff;
        frame[crcOff + 2] = (crc >>> 8) & 0xff;
        frame[crcOff + 3] = crc & 0xff;
        return frame;
    }

    /**
     * Validate and unpack a compact binary acoustic droplet frame.
     */
    function decodeAcousticDropletFrame(frameBytes) {
        const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
        if (bytes.length < HEADER_BYTES + 16 + CRC_BYTES) return null;
        if (bytes[0] !== FRAME_MAGIC_0 || bytes[1] !== FRAME_MAGIC_1) return null;

        const sidHash = (bytes[2] << 8) | bytes[3];
        const seq = (bytes[4] << 8) | bytes[5];
        const K = (bytes[6] << 8) | bytes[7];
        const totalBytes = (bytes[8] << 8) | bytes[9];
        const blockSize = bytes[10];

        const expectedLen = HEADER_BYTES + blockSize + CRC_BYTES;
        if (blockSize < 16 || bytes.length < expectedLen) return null;
        if (K < 1 || totalBytes < 1 || Math.ceil(totalBytes / blockSize) !== K) return null;

        const crcOff = HEADER_BYTES + blockSize;
        const expectedCrc = (
            ((bytes[crcOff] << 24) |
            (bytes[crcOff + 1] << 16) |
            (bytes[crcOff + 2] << 8) |
            bytes[crcOff + 3]) >>> 0
        );
        const actualCrc = crc32Bytes(bytes, crcOff);
        if (actualCrc !== expectedCrc) return null;

        return {
            sidHash: sidHash,
            sessionId: 'ac' + sidHash.toString(16).padStart(4, '0'),
            seq: seq,
            K: K,
            totalBytes: totalBytes,
            blockSize: blockSize,
            payload: bytes.slice(HEADER_BYTES, HEADER_BYTES + blockSize)
        };
    }

    // Precomputed Hann windows cached by sample length (-31 dB sidelobes vs -13 dB rectangular!)
    const HANN_CACHE = new Map();

    function getHannWindow(count) {
        let win = HANN_CACHE.get(count);
        if (win) return win;
        win = new Float32Array(count);
        const denom = Math.max(1, count - 1);
        for (let i = 0; i < count; i++) {
            win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
        }
        if (HANN_CACHE.size > 16) HANN_CACHE.clear();
        HANN_CACHE.set(count, win);
        return win;
    }

    /**
     * Hann-windowed Goertzel DFT magnitude-squared power at a single target frequency.
     * Dramatically reduces spectral leakage between adjacent 16-FSK tones in real rooms.
     */
    function goertzelPower(samples, offset, count, targetFreqHz, sampleRate) {
        if (count <= 0) return 0;
        const win = getHannWindow(count);
        const omega = (2 * Math.PI * targetFreqHz) / sampleRate;
        const coeff = 2 * Math.cos(omega);
        let s0 = 0;
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < count; i++) {
            s0 = samples[offset + i] * win[i] + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
        return power > 0 ? power / (count * count) : 0;
    }

    function synthesizeToneInto(out, offset, count, freq1, amp1, freq2, amp2, sampleRate, rampRatio) {
        const twoPiOverFs = (2 * Math.PI) / sampleRate;
        const ramp = Math.max(1, Math.floor(count * (rampRatio || 0.14)));
        for (let i = 0; i < count; i++) {
            let env = 1.0;
            if (i < ramp) {
                env = 0.5 * (1 - Math.cos((Math.PI * i) / ramp));
            } else if (i >= count - ramp) {
                env = 0.5 * (1 - Math.cos((Math.PI * (count - 1 - i)) / ramp));
            }
            let v = Math.sin(twoPiOverFs * freq1 * i) * amp1;
            if (freq2 > 0 && amp2 > 0) {
                v += Math.sin(twoPiOverFs * freq2 * i) * amp2;
            }
            out[offset + i] = v * env;
        }
    }

    /**
     * Modulate a binary frame into smooth click-free Float32 PCM samples using:
     * - 2 symbols of preamble[0] + 2 symbols of preamble[1] (frame start lock)
     * - 2 nibbles per byte (high nibble, then low nibble), each accompanied by
     *   an alternating clock pilot tone (clock[0] on even symbols, clock[1] on odd symbols)
     */
    function modulateFrameToPcm(frameBytes, options = {}) {
        const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
        const sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
        const band = getBandConfig(options.band || 'audible');
        const symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs) || 24));
        const gain = Math.max(0.05, Math.min(0.95, Number(options.gain) || 0.55));
        const leadSilenceMs = options.leadSilenceMs !== undefined ? Number(options.leadSilenceMs) : 40;
        const tailSilenceMs = options.tailSilenceMs !== undefined ? Number(options.tailSilenceMs) : 60;

        const symSamples = Math.max(64, Math.round((sampleRate * symbolMs) / 1000));
        const guardTailRatio = options.guardTail !== undefined
            ? Math.max(0, Math.min(0.35, Number(options.guardTail) || 0))
            : (symbolMs >= 40 ? 0.22 : (symbolMs >= 30 ? 0.14 : (symbolMs >= 22 ? 0.08 : 0)));
        const activeToneSamples = Math.max(48, Math.round(symSamples * (1 - guardTailRatio)));
        const leadSamples = Math.round((sampleRate * leadSilenceMs) / 1000);
        const tailSamples = Math.round((sampleRate * tailSilenceMs) / 1000);

        const dataFreqs = getDataFrequencies(band);
        const preambleSyms = 6; // 3x preamble[0], 3x preamble[1] for robust distant-room sync lock
        const dataSyms = bytes.length * 2;
        const totalSamples = leadSamples + (preambleSyms + dataSyms) * symSamples + tailSamples;
        const pcm = new Float32Array(totalSamples);

        let pos = leadSamples;
        // Preamble: 3 symbols of preamble[0], then 3 symbols of preamble[1]
        for (let p = 0; p < 3; p++) {
            synthesizeToneInto(pcm, pos, symSamples, band.preamble[0], gain * 0.92, 0, 0, sampleRate, 0.10);
            pos += symSamples;
        }
        for (let p = 0; p < 3; p++) {
            synthesizeToneInto(pcm, pos, symSamples, band.preamble[1], gain * 0.92, 0, 0, sampleRate, 0.10);
            pos += symSamples;
        }

        let symIndex = 0;
        for (let bi = 0; bi < bytes.length; bi++) {
            const b = bytes[bi];
            const hi = (b >>> 4) & 0x0f;
            const lo = b & 0x0f;

            const clkHi = band.clock[symIndex & 1];
            synthesizeToneInto(pcm, pos, activeToneSamples, dataFreqs[hi], gain * 0.72, clkHi, gain * 0.26, sampleRate, 0.12);
            pos += symSamples;
            symIndex++;

            const clkLo = band.clock[symIndex & 1];
            synthesizeToneInto(pcm, pos, activeToneSamples, dataFreqs[lo], gain * 0.72, clkLo, gain * 0.26, sampleRate, 0.12);
            pos += symSamples;
            symIndex++;
        }

        return {
            pcm: pcm,
            sampleRate: sampleRate,
            symbolSamples: symSamples,
            durationSec: totalSamples / sampleRate,
            band: band.id,
            symbolMs: symbolMs
        };
    }

    /**
     * Synthesize a 3-band stepped 16-tone calibration probe (~5.4 seconds):
     * - 0.45s quiet ambient floor reference
     * - 1.44s Audible band 16-tone stepped sweep (90ms/tone)
     * - 0.25s gap
     * - 1.44s Mid-High band 16-tone stepped sweep (6.5–9.3 kHz)
     * - 0.25s gap
     * - 1.44s Near-Ultrasonic band 16-tone stepped sweep (14.0–16.8 kHz)
     * - 0.25s quiet tail
     */
    function modulateCalibrationSweepPcm(options = {}) {
        const sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
        const gain = Math.max(0.05, Math.min(0.85, Number(options.gain) || 0.55));
        const seg = (sec) => Math.round(sampleRate * sec);

        const toneSamples = seg(0.09);
        const sQuiet1 = seg(0.45);
        const sGap = seg(0.25);
        const sQuiet2 = seg(0.25);

        const audFreqs = Array.from(getDataFrequencies(BANDS.audible));
        const midFreqs = Array.from(getDataFrequencies(BANDS.midhigh));
        const ultFreqs = Array.from(getDataFrequencies(BANDS.ultrasonic));
        const total = sQuiet1
            + (audFreqs.length * toneSamples) + sGap
            + (midFreqs.length * toneSamples) + sGap
            + (ultFreqs.length * toneSamples) + sQuiet2;
        const pcm = new Float32Array(total);

        let pos = sQuiet1;
        for (let i = 0; i < audFreqs.length; i++) {
            synthesizeToneInto(pcm, pos, toneSamples, audFreqs[i], gain * 0.85, 0, 0, sampleRate, 0.12);
            pos += toneSamples;
        }
        pos += sGap;
        for (let i = 0; i < midFreqs.length; i++) {
            synthesizeToneInto(pcm, pos, toneSamples, midFreqs[i], gain * 0.85, 0, 0, sampleRate, 0.12);
            pos += toneSamples;
        }
        pos += sGap;
        for (let i = 0; i < ultFreqs.length; i++) {
            synthesizeToneInto(pcm, pos, toneSamples, ultFreqs[i], gain * 0.85, 0, 0, sampleRate, 0.12);
            pos += toneSamples;
        }

        return {
            pcm: pcm,
            sampleRate: sampleRate,
            durationSec: total / sampleRate
        };
    }

    /**
     * Analyze recorded calibration PCM (typically 6 seconds) across all 3 bands (Audible / Mid-High / Ultrasonic):
     * - Per-band ambient noise floor (10th percentile)
     * - Per-band SNR (dB) and relative response vs Audible
     * - 16-tone equalization weights per band (`audibleEq`, `midhighEq`, `ultrasonicEq`)
     */
    function analyzeBandCalibration(pcmSamples, sampleRate) {
        const fs = Math.max(16000, Math.floor(Number(sampleRate) || 48000));
        const winSize = Math.max(256, Math.round(fs * 0.045));
        const step = Math.max(128, Math.floor(winSize * 0.5));
        const audFreqs = getDataFrequencies(BANDS.audible);
        const midFreqs = getDataFrequencies(BANDS.midhigh);
        const ultFreqs = getDataFrequencies(BANDS.ultrasonic);

        let sumSq = 0;
        for (let i = 0; i < pcmSamples.length; i++) {
            sumSq += pcmSamples[i] * pcmSamples[i];
        }
        const rms = Math.sqrt(sumSq / Math.max(1, pcmSamples.length));
        const rmsDb = Math.round(20 * Math.log10(Math.max(1e-6, rms)));

        const audToneMax = new Float64Array(16);
        const midToneMax = new Float64Array(16);
        const ultToneMax = new Float64Array(16);
        const audFrameMax = [];
        const midFrameMax = [];
        const ultFrameMax = [];

        for (let pos = 0; pos + winSize <= pcmSamples.length; pos += step) {
            let maxA = 0, maxM = 0, maxU = 0;
            for (let k = 0; k < 16; k++) {
                const pa = goertzelPower(pcmSamples, pos, winSize, audFreqs[k], fs);
                if (pa > audToneMax[k]) audToneMax[k] = pa;
                if (pa > maxA) maxA = pa;

                const pm = goertzelPower(pcmSamples, pos, winSize, midFreqs[k], fs);
                if (pm > midToneMax[k]) midToneMax[k] = pm;
                if (pm > maxM) maxM = pm;

                const pu = goertzelPower(pcmSamples, pos, winSize, ultFreqs[k], fs);
                if (pu > ultToneMax[k]) ultToneMax[k] = pu;
                if (pu > maxU) maxU = pu;
            }
            audFrameMax.push(maxA);
            midFrameMax.push(maxM);
            ultFrameMax.push(maxU);
        }

        const percentile = (arr, q) => {
            if (arr.length === 0) return 1e-11;
            const sorted = arr.slice().sort((a, b) => a - b);
            const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
            return Math.max(1e-11, sorted[idx]);
        };

        const audNoise = percentile(audFrameMax, 0.10);
        const audPeak = percentile(audFrameMax, 0.94);
        const midNoise = percentile(midFrameMax, 0.10);
        const midPeak = percentile(midFrameMax, 0.94);
        const ultNoise = percentile(ultFrameMax, 0.10);
        const ultPeak = percentile(ultFrameMax, 0.94);

        const audibleSnrDb = Math.max(0, Math.round(10 * Math.log10(audPeak / audNoise)));
        const midhighSnrDb = Math.max(0, Math.round(10 * Math.log10(midPeak / midNoise)));
        const ultrasonicSnrDb = Math.max(0, Math.round(10 * Math.log10(ultPeak / ultNoise)));
        const ultrasonicRelativeDb = Math.round(10 * Math.log10(ultPeak / Math.max(1e-11, audPeak)));

        const audibleOk = audibleSnrDb >= 8 && audPeak > 2e-8;
        const midhighOk = midhighSnrDb >= 8 && midPeak > 2e-8 && midPeak >= audPeak * 0.20;
        const ultrasonicOk = ultrasonicSnrDb >= 8 && ultPeak > 2e-8 && ultPeak >= audPeak * 0.15;

        let recommendedBand = 'audible';
        if (ultrasonicOk && ultrasonicSnrDb >= 14) {
            recommendedBand = 'ultrasonic';
        } else if (midhighOk && midhighSnrDb >= 14 && midPeak >= audPeak * 0.35) {
            recommendedBand = 'midhigh';
        } else if (audibleOk) {
            recommendedBand = 'audible';
        }

        const buildEq = (toneMaxArr, noiseVal) => {
            const eq = new Float32Array(16);
            const sorted = Array.from(toneMaxArr).sort((a, b) => a - b);
            const median = sorted[8] || 1e-9;
            if (median < noiseVal * 3) {
                eq.fill(1.0);
                return eq;
            }
            for (let k = 0; k < 16; k++) {
                const raw = median / Math.max(toneMaxArr[k], median * 0.28);
                eq[k] = Math.max(0.35, Math.min(3.5, raw));
            }
            return eq;
        };

        const audibleNoiseFloor = Math.max(1e-8, Math.min(2e-4, audNoise * 2.5));
        const midhighNoiseFloor = Math.max(1e-8, Math.min(2e-4, midNoise * 2.5));
        const ultrasonicNoiseFloor = Math.max(1e-8, Math.min(2e-4, ultNoise * 2.5));

        return {
            rmsDb: rmsDb,
            audibleSnrDb: audibleSnrDb,
            midhighSnrDb: midhighSnrDb,
            ultrasonicSnrDb: ultrasonicSnrDb,
            ultrasonicRelativeDb: ultrasonicRelativeDb,
            audibleOk: audibleOk,
            midhighOk: midhighOk,
            ultrasonicOk: ultrasonicOk,
            recommendedBand: recommendedBand,
            noiseFloor: recommendedBand === 'ultrasonic'
                ? ultrasonicNoiseFloor
                : (recommendedBand === 'midhigh' ? midhighNoiseFloor : audibleNoiseFloor),
            audibleNoiseFloor: audibleNoiseFloor,
            midhighNoiseFloor: midhighNoiseFloor,
            ultrasonicNoiseFloor: ultrasonicNoiseFloor,
            audibleEq: buildEq(audToneMax, audNoise),
            midhighEq: buildEq(midToneMax, midNoise),
            ultrasonicEq: buildEq(ultToneMax, ultNoise)
        };
    }

    /**
     * Streaming Acoustic 16-FSK Demodulator.
     * - Hann-windowed Goertzel bank (-31 dB sidelobes) + optional 16-tone room EQ compensation
     * - Self-adapting low-floor noise tracker (works down to -45 dB distant mic signals!)
     * - Reverb-tolerant 3+3 symbol preamble transition detector (never drops lock during crossfade)
     * - Alternating clock-pilot symbol edge tracking
     */
    class AcousticDemodulator {
        constructor(options = {}) {
            this.sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
            this.band = getBandConfig(options.band || 'audible');
            this.symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs) || 24));
            this.noiseFloor = Math.max(1e-8, Number(options.noiseFloor) || 3e-8);
            this.eqWeights = (options.eqWeights && options.eqWeights.length === 16)
                ? Float32Array.from(options.eqWeights)
                : new Float32Array(16).fill(1.0);
            this.onFrame = typeof options.onFrame === 'function' ? options.onFrame : null;
            this.dataFreqs = getDataFrequencies(this.band);
            this.symSamples = Math.max(64, Math.round((this.sampleRate * this.symbolMs) / 1000));
            this.reset();
        }

        configure(options = {}) {
            if (options.sampleRate) this.sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate)));
            if (options.band) {
                this.band = getBandConfig(options.band);
                this.dataFreqs = getDataFrequencies(this.band);
            }
            if (options.symbolMs) this.symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs)));
            if (options.noiseFloor !== undefined) this.noiseFloor = Math.max(1e-8, Number(options.noiseFloor));
            if (options.eqWeights && options.eqWeights.length === 16) {
                this.eqWeights = Float32Array.from(options.eqWeights);
            }
            this.symSamples = Math.max(64, Math.round((this.sampleRate * this.symbolMs) / 1000));
            this.reset();
        }

        reset() {
            this.buffer = new Float32Array(0);
            this.state = 'idle'; // 'idle' | 'preamble_a' | 'rx'
            this.rxNibbles = [];
            this.rxSoft = []; // Array<{ second: number, margin: number }>
            this.expectedBytes = null;
            this.decodedFrames = 0;
            this.rescuedFrames = 0;
            this.crcFailures = 0;
            this.lastSignalDb = -60;
            this.lastSnrDb = 0;
            this.lastActiveFreq = 0;
            this.preambleHoldCount = 0;
            this.preambleMissCount = 0;
            this.rxStartCursor = 0;
            this.ambientEma = Math.max(1e-8, this.noiseFloor * 0.25);
        }

        /**
         * Zero-overhead Soft-Decision CRC32 Rescue:
         * When 1 or 2 symbols in a frame are corrupted by room echo or a noise blip,
         * tests candidate swaps on the lowest-confidence nibbles (~60 checks < 0.08ms,
         * 32-bit CRC false-positive probability < 1.5e-8).
         */
        _decodeWithSoftRescue(nibbles, softInfo, expectedBytes) {
            const packAndCheck = (nibs) => {
                const raw = new Uint8Array(expectedBytes);
                for (let bi = 0; bi < expectedBytes; bi++) {
                    raw[bi] = (nibs[bi * 2] << 4) | nibs[bi * 2 + 1];
                }
                return decodeAcousticDropletFrame(raw);
            };

            const direct = packAndCheck(nibbles);
            if (direct) return { frame: direct, rescued: false };

            const work = nibbles.slice();
            const magicExpected = [
                (FRAME_MAGIC_0 >>> 4) & 0x0f,
                FRAME_MAGIC_0 & 0x0f,
                (FRAME_MAGIC_1 >>> 4) & 0x0f,
                FRAME_MAGIC_1 & 0x0f
            ];
            let magicFixed = 0;
            for (let m = 0; m < 4; m++) {
                if (work[m] !== magicExpected[m]) {
                    work[m] = magicExpected[m];
                    magicFixed++;
                }
            }
            if (magicFixed === 1) {
                const afterMagic = packAndCheck(work);
                if (afterMagic) return { frame: afterMagic, rescued: true };
            }

            // Rank all symbols by ascending confidence margin (weakest / most ambiguous first)
            const order = [];
            for (let i = 0; i < softInfo.length; i++) {
                order.push({ idx: i, margin: softInfo[i].margin, second: softInfo[i].second });
            }
            order.sort((a, b) => a.margin - b.margin);

            // Pass 1: Single-symbol flip to runner-up tone across top 8 weakest symbols
            const singleLimit = Math.min(8, order.length);
            for (let a = 0; a < singleLimit; a++) {
                const { idx, second } = order[a];
                const orig = work[idx];
                work[idx] = second;
                const cand = packAndCheck(work);
                if (cand) return { frame: cand, rescued: true };
                work[idx] = orig;
            }

            // Pass 2: Full 16-value sweep on top 3 weakest symbols (handles deep notch / burst hit)
            const fullLimit = Math.min(3, order.length);
            for (let a = 0; a < fullLimit; a++) {
                const { idx } = order[a];
                const orig = work[idx];
                for (let val = 0; val < 16; val++) {
                    if (val === orig) continue;
                    work[idx] = val;
                    const cand = packAndCheck(work);
                    if (cand) return { frame: cand, rescued: true };
                }
                work[idx] = orig;
            }

            // Pass 3: Simultaneous 2-symbol runner-up flips across top 5 weakest symbols (10 pairs)
            const pairLimit = Math.min(5, order.length);
            for (let a = 0; a < pairLimit; a++) {
                const ia = order[a].idx;
                const origA = work[ia];
                work[ia] = order[a].second;
                for (let b = a + 1; b < pairLimit; b++) {
                    const ib = order[b].idx;
                    const origB = work[ib];
                    work[ib] = order[b].second;
                    const cand = packAndCheck(work);
                    if (cand) return { frame: cand, rescued: true };
                    work[ib] = origB;
                }
                work[ia] = origA;
            }

            return null;
        }

        pushSamples(chunk) {
            if (!chunk || chunk.length === 0) return [];
            const incoming = chunk instanceof Float32Array ? chunk : new Float32Array(chunk);

            // Compute live input level
            let sq = 0;
            const stride = Math.max(1, Math.floor(incoming.length / 256));
            let n = 0;
            for (let i = 0; i < incoming.length; i += stride) {
                sq += incoming[i] * incoming[i];
                n++;
            }
            const rms = Math.sqrt(sq / Math.max(1, n));
            this.lastSignalDb = Math.round(20 * Math.log10(Math.max(1e-6, rms)));

            const merged = new Float32Array(this.buffer.length + incoming.length);
            merged.set(this.buffer, 0);
            merged.set(incoming, this.buffer.length);
            this.buffer = merged;

            const framesOut = [];
            const sym = this.symSamples;
            const scanStep = Math.max(16, Math.floor(sym / 4));
            const guardTail = this.symbolMs >= 40 ? 0.22 : (this.symbolMs >= 30 ? 0.14 : (this.symbolMs >= 22 ? 0.08 : 0));
            const coreStart = Math.floor(sym * 0.12);
            const coreLen = Math.max(32, Math.floor(sym * Math.max(0.56, 0.78 - guardTail)));
            let cursor = 0;

            while (true) {
                if (this.state === 'idle' || this.state === 'preamble_a') {
                    // Require 5 symbols of lookahead so fine-alignment NEVER gets clipped by a 2048-sample audio chunk boundary!
                    if (cursor + sym * 5 > this.buffer.length) break;

                    const p0 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.band.preamble[0], this.sampleRate);
                    const p1 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                    const pMid1 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.dataFreqs[4], this.sampleRate);
                    const pMid2 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.dataFreqs[11], this.sampleRate);
                    const pMid = (pMid1 + pMid2) * 0.5;

                    // Continuously track quiet ambient floor: ultra-sensitive in quiet rooms (-45dB) yet immune to false triggers in noisy rooms!
                    const localQuiet = Math.min(pMid1, pMid2);
                    if (localQuiet < this.ambientEma) {
                        this.ambientEma = this.ambientEma * 0.80 + localQuiet * 0.20;
                    } else {
                        this.ambientEma = this.ambientEma * 0.96 + localQuiet * 0.04;
                    }
                    const effectiveFloor = Math.max(1e-8, this.ambientEma * 4.0);

                    if (this.state === 'idle') {
                        if (p0 > effectiveFloor && p0 > p1 * 2.4 && p0 > pMid * 3.0) {
                            this.state = 'preamble_a';
                            this.preambleHoldCount = 1;
                            this.preambleMissCount = 0;
                            this.lastActiveFreq = this.band.preamble[0];
                        }
                        cursor += scanStep;
                    } else {
                        // Require >= 3 sustained preamble[0] hits before accepting preamble[1] (eliminates white-noise false locks!)
                        if (this.preambleHoldCount >= 3 && p1 > effectiveFloor && p1 > p0 * 1.5 && p1 > pMid * 2.2) {
                            // Wide ±1 symbol fine-alignment locking onto the exact 3-symbol preamble[1] + symbol-0 clock[0] boundary!
                            let bestOff = cursor;
                            let bestScore = -1;
                            const fineStep = Math.max(4, Math.floor(scanStep / 4));
                            const searchStart = Math.max(0, cursor - sym);
                            const searchEnd = Math.min(this.buffer.length - sym * 4, cursor + sym);
                            for (let off = searchStart; off <= searchEnd; off += fineStep) {
                                const a = goertzelPower(this.buffer, off + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const b = goertzelPower(this.buffer, off + sym + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const c = goertzelPower(this.buffer, off + sym * 2 + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const prevA = off >= sym
                                    ? goertzelPower(this.buffer, off - sym + coreStart, coreLen, this.band.preamble[0], this.sampleRate)
                                    : 0;
                                const postP1 = goertzelPower(this.buffer, off + sym * 3 + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const nextClk0 = goertzelPower(this.buffer, off + sym * 3 + coreStart, coreLen, this.band.clock[0], this.sampleRate);
                                const score = a + b + c + prevA * 0.65 + nextClk0 * 0.8 - postP1 * 0.8;
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestOff = off;
                                }
                            }
                            // Advance past all 3 symbols of preamble[1] right onto symbol 0 of data!
                            this.rxStartCursor = bestOff;
                            cursor = bestOff + sym * 3;
                            this.state = 'rx';
                            this.rxNibbles = [];
                            this.rxSoft = [];
                            this.expectedBytes = null;
                            this.lastActiveFreq = this.band.preamble[1];
                        } else if (p0 > effectiveFloor && p0 > pMid * 1.8) {
                            this.preambleHoldCount += 1;
                            this.preambleMissCount = 0;
                            if (this.preambleHoldCount > 32) {
                                this.state = 'idle';
                            }
                            cursor += scanStep;
                        } else {
                            // Crossfade / room reverb grace window: only wait if we already sustained preamble[0]
                            this.preambleMissCount += 1;
                            if (this.preambleHoldCount < 3 || this.preambleMissCount > 6) {
                                this.state = 'idle';
                            }
                            cursor += scanStep;
                        }
                    }
                } else if (this.state === 'rx') {
                    // Leave a small fine-tracking margin so we can re-center on clock pilot
                    const margin = Math.max(8, Math.floor(sym * 0.14));
                    if (cursor + sym + margin > this.buffer.length) break;

                    const symIdx = this.rxNibbles.length;
                    const expectedClk = this.band.clock[symIdx & 1];
                    const otherClk = this.band.clock[(symIdx & 1) ^ 1];

                    // Slight symbol-edge fine tracking using expected clock pilot energy
                    let bestShift = 0;
                    let bestClkScore = -1;
                    const shifts = [-margin, -Math.floor(margin / 2), 0, Math.floor(margin / 2), margin];
                    for (let si = 0; si < shifts.length; si++) {
                        const sh = shifts[si];
                        const pos = cursor + sh + coreStart;
                        if (pos < 0 || pos + coreLen > this.buffer.length) continue;
                        const cGood = goertzelPower(this.buffer, pos, coreLen, expectedClk, this.sampleRate);
                        const cBad = goertzelPower(this.buffer, pos, coreLen, otherClk, this.sampleRate);
                        const score = cGood - cBad * 0.5;
                        if (score > bestClkScore) {
                            bestClkScore = score;
                            bestShift = sh;
                        }
                    }

                    // Damp tracking correction to prevent jitter
                    const alignedPos = cursor + Math.round(bestShift * 0.45);
                    const evalStart = Math.max(0, alignedPos + coreStart);

                    // Measure all 16 data tones with optional room/speaker EQ compensation
                    let bestNib = 0;
                    let secondNib = 1;
                    let bestPower = -1;
                    let secondPower = 1e-12;
                    for (let k = 0; k < 16; k++) {
                        const rawP = goertzelPower(this.buffer, evalStart, coreLen, this.dataFreqs[k], this.sampleRate);
                        const p = rawP * this.eqWeights[k];
                        if (p > bestPower) {
                            secondPower = Math.max(secondPower, bestPower);
                            secondNib = bestNib;
                            bestPower = p;
                            bestNib = k;
                        } else if (p > secondPower) {
                            secondPower = p;
                            secondNib = k;
                        }
                    }

                    const ratio = Math.max(1e-12, bestPower) / Math.max(1e-12, secondPower);
                    this.lastSnrDb = Math.max(0, Math.round(10 * Math.log10(ratio)));
                    this.lastActiveFreq = this.dataFreqs[bestNib];
                    this.rxNibbles.push(bestNib);
                    this.rxSoft.push({ second: secondNib, margin: ratio });
                    cursor = Math.max(0, alignedPos + sym);

                    // Early-abort only if >= 2 of the 4 magic nibbles ("AF" = 4,1,4,6) fail
                    // (allows 1 reverb glitch on symbol 0..3 to still reach soft-decision rescue!)
                    if (this.rxNibbles.length === 4) {
                        const expectedMagic = [4, 1, 4, 6];
                        let matches = 0;
                        for (let m = 0; m < 4; m++) {
                            if (this.rxNibbles[m] === expectedMagic[m] || this.rxSoft[m].second === expectedMagic[m]) {
                                matches++;
                            }
                        }
                        if (matches < 3) {
                            this.state = 'idle';
                            this.rxNibbles = [];
                            this.rxSoft = [];
                            if (this.rxStartCursor + scanStep < cursor) {
                                cursor = this.rxStartCursor + scanStep;
                            }
                            continue;
                        }
                    }

                    // Once header (11 bytes = 22 nibbles) arrives, determine exact frame length
                    if (this.rxNibbles.length === HEADER_BYTES * 2) {
                        const blockSize = (this.rxNibbles[20] << 4) | this.rxNibbles[21];
                        if (blockSize < 16 || blockSize > 255) {
                            this.state = 'idle';
                            this.rxNibbles = [];
                            this.rxSoft = [];
                            continue;
                        }
                        this.expectedBytes = HEADER_BYTES + blockSize + CRC_BYTES;
                    }

                    // Complete frame collected! Run direct CRC32 + soft-decision 1-2 symbol erasure rescue!
                    if (this.expectedBytes !== null && this.rxNibbles.length >= this.expectedBytes * 2) {
                        const rescuedRes = this._decodeWithSoftRescue(this.rxNibbles, this.rxSoft, this.expectedBytes);
                        if (rescuedRes && rescuedRes.frame) {
                            this.decodedFrames += 1;
                            if (rescuedRes.rescued) this.rescuedFrames += 1;
                            framesOut.push(rescuedRes.frame);
                            if (this.onFrame) this.onFrame(rescuedRes.frame);
                        } else {
                            this.crcFailures += 1;
                        }
                        this.state = 'idle';
                        this.rxNibbles = [];
                        this.rxSoft = [];
                        this.expectedBytes = null;
                    }
                }
            }

            // Retain only unconsumed tail samples
            if (cursor > 0) {
                this.buffer = cursor >= this.buffer.length
                    ? new Float32Array(0)
                    : this.buffer.slice(cursor);
            } else if (this.buffer.length > this.sampleRate * 4) {
                // Safety cap in idle state
                this.buffer = this.buffer.slice(this.buffer.length - this.sampleRate);
            }

            return framesOut;
        }

        getStats() {
            return {
                state: this.state,
                decodedFrames: this.decodedFrames,
                rescuedFrames: this.rescuedFrames,
                crcFailures: this.crcFailures,
                signalDb: this.lastSignalDb,
                snrDb: this.lastSnrDb,
                activeFreqHz: this.lastActiveFreq,
                rxProgressNibbles: this.rxNibbles.length,
                expectedNibbles: this.expectedBytes ? this.expectedBytes * 2 : 0
            };
        }
    }

    const AcousticModem = {
        BANDS: BANDS,
        SPEEDS: SPEEDS,
        createAcousticSessionId: createAcousticSessionId,
        hashSessionId16: hashSessionId16,
        encodeAcousticDropletFrame: encodeAcousticDropletFrame,
        decodeAcousticDropletFrame: decodeAcousticDropletFrame,
        modulateFrameToPcm: modulateFrameToPcm,
        modulateCalibrationSweepPcm: modulateCalibrationSweepPcm,
        analyzeBandCalibration: analyzeBandCalibration,
        AcousticDemodulator: AcousticDemodulator
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = AcousticModem;
    } else {
        globalScope.AcousticModem = AcousticModem;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
